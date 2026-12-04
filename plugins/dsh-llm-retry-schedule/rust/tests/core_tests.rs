use dsh_llm_retry_schedule_core::{
    DEFAULT_CONFIG_PATH, DEFAULT_MAX_RETRIES, DEFAULT_RETRYABLE_CODES, DEFAULT_SCHEDULE,
    DecideRetryInput, GiveUpReason, MAX_SAFE_INTEGER, MAX_TIMER_DELAY_MS, RetryDecision,
    RetryEngine, RetryPolicyInput, compute_delay_ms, resolve_schedule,
};
use serde_json::json;

#[test]
fn defaults_match_spec_and_exact_ts_policy_key() {
    let resolved = resolve_schedule(None, DEFAULT_CONFIG_PATH).expect("default schedule");
    assert_eq!(resolved.max_retries, DEFAULT_MAX_RETRIES);
    assert_eq!(resolved.max_retries, 1000);
    assert_eq!(resolved.tiers, DEFAULT_SCHEDULE);
    assert_eq!(resolved.jitter_ratio, 0.0);
    assert_eq!(resolved.retryable_codes, None);
    assert_eq!(resolved.max_scheduled_delay_ms, 60_000.0);
    assert_eq!(
        resolved.policy_key,
        "[1000,[[1,5000],[5,10000],[20,60000]],null,0]"
    );
    assert_eq!(
        DEFAULT_RETRYABLE_CODES,
        &["EMPTY_RESPONSE", "INVALID_TOOL_ARGUMENTS", "RATE_LIMIT", "SERVER", "TIMEOUT", "TRANSPORT", "QUOTA"]
    );
}

#[test]
fn accepts_empty_object_and_valid_boundary_values() {
    let empty = resolve_schedule(Some(&json!({})), DEFAULT_CONFIG_PATH).expect("empty object");
    assert_eq!(empty, resolve_schedule(None, DEFAULT_CONFIG_PATH).expect("none"));

    let custom = resolve_schedule(
        Some(&json!({
            "maxRetries": 0,
            "schedule": [
                { "fromRetry": 1, "delayMs": 0.5 },
                { "fromRetry": 3, "delayMs": 2_147_483_647 }
            ],
            "retryableCodes": ["TIMEOUT", "SERVER"],
            "jitterRatio": 1.0
        })),
        DEFAULT_CONFIG_PATH,
    )
    .expect("boundary config");
    assert_eq!(custom.max_retries, 0);
    assert_eq!(custom.max_scheduled_delay_ms, MAX_TIMER_DELAY_MS);
    assert_eq!(
        custom.policy_key,
        "[0,[[1,0.5],[3,2147483647]],[\"SERVER\",\"TIMEOUT\"],1]"
    );

    let max_safe = resolve_schedule(
        Some(&json!({ "maxRetries": MAX_SAFE_INTEGER })),
        DEFAULT_CONFIG_PATH,
    )
    .expect("MAX_SAFE_INTEGER");
    assert_eq!(max_safe.max_retries, MAX_SAFE_INTEGER);
}

#[test]
fn rejects_all_invalid_configs() {
    let invalid_cases = vec![
        ("null config", json!(null)),
        ("array config", json!([])),
        ("string config", json!("[object Map]")),
        ("number config", json!(42)),
        ("bool config", json!(true)),
        ("unknown top-level key", json!({ "nope": 1 })),
        ("negative maxRetries", json!({ "maxRetries": -1 })),
        ("fractional maxRetries", json!({ "maxRetries": 1.5 })),
        ("null maxRetries", json!({ "maxRetries": null })),
        ("string maxRetries", json!({ "maxRetries": "5" })),
        ("maxRetries above MAX_SAFE_INTEGER", json!({ "maxRetries": MAX_SAFE_INTEGER + 1 })),
        ("empty schedule", json!({ "schedule": [] })),
        ("non-array schedule", json!({ "schedule": {} })),
        ("null schedule", json!({ "schedule": null })),
        ("non-object tier", json!({ "schedule": ["[object Date]"] })),
        ("tier not starting at 1", json!({ "schedule": [{ "fromRetry": 2, "delayMs": 100 }] })),
        ("zero fromRetry", json!({ "schedule": [{ "fromRetry": 0, "delayMs": 100 }] })),
        ("fractional fromRetry", json!({ "schedule": [{ "fromRetry": 1.5, "delayMs": 100 }] })),
        ("equal fromRetry tiers", json!({ "schedule": [{ "fromRetry": 1, "delayMs": 100 }, { "fromRetry": 1, "delayMs": 200 }] })),
        ("descending tiers", json!({ "schedule": [{ "fromRetry": 1, "delayMs": 100 }, { "fromRetry": 3, "delayMs": 200 }, { "fromRetry": 2, "delayMs": 300 }] })),
        ("zero delayMs", json!({ "schedule": [{ "fromRetry": 1, "delayMs": 0 }] })),
        ("negative delayMs", json!({ "schedule": [{ "fromRetry": 1, "delayMs": -10 }] })),
        ("null delayMs (non-finite)", json!({ "schedule": [{ "fromRetry": 1, "delayMs": null }] })),
        ("delayMs above 2^31-1", json!({ "schedule": [{ "fromRetry": 1, "delayMs": 2_147_483_648_u64 }] })),
        ("unknown tier key", json!({ "schedule": [{ "fromRetry": 1, "delayMs": 100, "extra": true }] })),
        ("empty retryableCodes", json!({ "retryableCodes": [] })),
        ("null retryableCodes", json!({ "retryableCodes": null })),
        ("empty code string", json!({ "retryableCodes": [""] })),
        ("non-string code", json!({ "retryableCodes": [123] })),
        ("duplicate codes", json!({ "retryableCodes": ["SERVER", "SERVER"] })),
        ("negative jitterRatio", json!({ "jitterRatio": -0.1 })),
        ("jitterRatio above 1", json!({ "jitterRatio": 1.5 })),
        ("null jitterRatio", json!({ "jitterRatio": null })),
    ];

    for (label, cfg) in invalid_cases {
        assert!(
            resolve_schedule(Some(&cfg), DEFAULT_CONFIG_PATH).is_err(),
            "expected rejection for {label}: {cfg}"
        );
    }
}

#[test]
fn policy_key_distinguishes_configs_and_sorts_codes() {
    let def = resolve_schedule(None, DEFAULT_CONFIG_PATH).expect("def");
    let fewer = resolve_schedule(Some(&json!({ "maxRetries": 5 })), DEFAULT_CONFIG_PATH).expect("fewer");
    let a = resolve_schedule(Some(&json!({ "retryableCodes": ["SERVER", "TIMEOUT"] })), DEFAULT_CONFIG_PATH).expect("a");
    let a_swapped = resolve_schedule(Some(&json!({ "retryableCodes": ["TIMEOUT", "SERVER"] })), DEFAULT_CONFIG_PATH).expect("a_swapped");
    let b = resolve_schedule(Some(&json!({ "retryableCodes": ["AUTH"] })), DEFAULT_CONFIG_PATH).expect("b");

    assert_ne!(def.policy_key, fewer.policy_key);
    assert_ne!(def.policy_key, a.policy_key);
    assert_ne!(a.policy_key, b.policy_key);
    assert_eq!(a.policy_key, a_swapped.policy_key);
}

#[test]
fn compute_delay_steps_and_clamps_jitter_and_timer_bound() {
    let def = resolve_schedule(None, DEFAULT_CONFIG_PATH).expect("def");
    assert_eq!(compute_delay_ms(&def, 1, Some(0.5)), 5_000.0);
    assert_eq!(compute_delay_ms(&def, 4, Some(0.5)), 5_000.0);
    assert_eq!(compute_delay_ms(&def, 5, Some(0.5)), 10_000.0);
    assert_eq!(compute_delay_ms(&def, 19, Some(0.5)), 10_000.0);
    assert_eq!(compute_delay_ms(&def, 20, Some(0.5)), 60_000.0);
    assert_eq!(compute_delay_ms(&def, 1000, Some(0.5)), 60_000.0);

    let jittered = resolve_schedule(Some(&json!({ "jitterRatio": 0.5 })), DEFAULT_CONFIG_PATH).expect("jittered");
    assert_eq!(compute_delay_ms(&jittered, 1, Some(0.0)), 2_500.0);
    assert_eq!(compute_delay_ms(&jittered, 1, Some(1.0)), 7_500.0);
    assert_eq!(compute_delay_ms(&jittered, 1, Some(-10.0)), 2_500.0);
    assert_eq!(compute_delay_ms(&jittered, 1, Some(10.0)), 7_500.0);
    assert_eq!(compute_delay_ms(&jittered, 1, Some(f64::NAN)), 5_000.0);
    assert_eq!(compute_delay_ms(&jittered, 1, Some(f64::INFINITY)), 5_000.0);
    assert_eq!(compute_delay_ms(&jittered, 1, None), 5_000.0);

    let full_jitter = resolve_schedule(Some(&json!({ "jitterRatio": 1.0 })), DEFAULT_CONFIG_PATH).expect("full");
    assert_eq!(compute_delay_ms(&full_jitter, 1, Some(-1.0)), 0.0);

    let max_delay = resolve_schedule(
        Some(&json!({ "jitterRatio": 1.0, "schedule": [{ "fromRetry": 1, "delayMs": 2_147_483_647 }] })),
        DEFAULT_CONFIG_PATH,
    )
    .expect("max_delay");
    assert_eq!(compute_delay_ms(&max_delay, 1, Some(1.0)), MAX_TIMER_DELAY_MS);
}

#[test]
fn engine_steps_21_retries_isolates_proto_keys_and_clears_sessions() {
    let mut engine = RetryEngine::new();
    let mut delays = Vec::new();
    let mut retry_ids = Vec::new();

    for expected_retry in 1..=21_u64 {
        let decision = engine
            .decide_retry(DecideRetryInput {
                session_id: "session-1".to_owned(),
                provider: "provider-a".to_owned(),
                turn: 1,
                step: 1,
                failure: json!({ "code": "SERVER", "message": "boom", "status": 503 }),
                retry_policy: None,
                random_unit: Some(0.5),
            })
            .expect("decide_retry");
        match decision {
            RetryDecision::Retry(outcome) => {
                assert_eq!(outcome.retry, expected_retry);
                assert_eq!(outcome.max_retries, 1000);
                assert_eq!(outcome.retry_event_data.mode, "normal");
                assert_eq!(outcome.retry_event_data.failure["status"], 503);
                assert_eq!(outcome.retry_started_event_data.retry_id, outcome.retry_id);
                assert_eq!(outcome.retry_started_event_data.retry, expected_retry);
                delays.push(outcome.delay_ms);
                retry_ids.push(outcome.retry_id);
            }
            RetryDecision::GiveUp { .. } => panic!("expected retry"),
        }
    }

    assert_eq!(&delays[0..4], &[5_000.0; 4]);
    assert_eq!(&delays[4..19], &[10_000.0; 15]);
    assert_eq!(&delays[19..21], &[60_000.0; 2]);
    assert!(retry_ids.iter().all(|id| id == &retry_ids[0]));

    // Prototype-like keys stay isolated across sessions and providers.
    let proto_decision = engine
        .decide_retry(DecideRetryInput {
            session_id: "__proto__".to_owned(),
            provider: "__proto__".to_owned(),
            turn: 2,
            step: 3,
            failure: json!({ "code": "INVALID_TOOL_ARGUMENTS", "message": "bad json" }),
            retry_policy: None,
            random_unit: Some(0.5),
        })
        .expect("proto retry");
    let RetryDecision::Retry(proto_outcome) = proto_decision else {
        panic!("expected retry for INVALID_TOOL_ARGUMENTS");
    };
    assert_eq!(proto_outcome.retry, 1);
    assert_ne!(proto_outcome.retry_id, retry_ids[0]);

    // Clearing session-1 does not clear __proto__.
    engine.clear_session("session-1");
    assert_eq!(engine.retries_so_far("session-1", "provider-a"), 0);
    assert_eq!(engine.retries_so_far("__proto__", "__proto__"), 1);

    engine.clear_all();
    assert_eq!(engine.retries_so_far("__proto__", "__proto__"), 0);
}

#[test]
fn engine_enforces_effective_codes_max_retries_always_mode_and_retry_after() {
    let mut engine = RetryEngine::new();
    engine.configure(Some(&json!({ "maxRetries": 0 })), None).expect("max 0");
    let give_up = engine
        .decide_retry(DecideRetryInput {
            session_id: "s1".to_owned(),
            provider: "p1".to_owned(),
            turn: 1,
            step: 1,
            failure: json!({ "code": "SERVER", "message": "err" }),
            retry_policy: Some(RetryPolicyInput {
                mode: Some("always".to_owned()),
                retryable_codes: None,
            }),
            random_unit: Some(0.5),
        })
        .expect("give up");
    assert_eq!(
        give_up,
        RetryDecision::GiveUp {
            reason: GiveUpReason::BudgetExhausted,
            max_retries: 0,
            code: "SERVER".to_owned(),
        }
    );

    // Always mode falls back to default codes (rejects AUTH, accepts SERVER up to maxRetries).
    engine.configure(Some(&json!({ "maxRetries": 2 })), None).expect("max 2");
    let always = Some(RetryPolicyInput {
        mode: Some("always".to_owned()),
        retryable_codes: None,
    });
    let auth_give_up = engine
        .decide_retry(DecideRetryInput {
            session_id: "s1".to_owned(),
            provider: "p1".to_owned(),
            turn: 1,
            step: 1,
            failure: json!({ "code": "AUTH", "message": "unauthorized" }),
            retry_policy: always.clone(),
            random_unit: Some(0.5),
        })
        .expect("auth give up");
    assert!(matches!(auth_give_up, RetryDecision::GiveUp { reason: GiveUpReason::NonRetryable, .. }));

    // Provider Retry-After within max_scheduled_delay (60s) wins; above 60s falls back to schedule.
    let r1 = engine
        .decide_retry(DecideRetryInput {
            session_id: "s1".to_owned(),
            provider: "p1".to_owned(),
            turn: 1,
            step: 1,
            failure: json!({ "code": "RATE_LIMIT", "message": "slow", "providerRetryAfterMs": 12_000 }),
            retry_policy: always.clone(),
            random_unit: Some(0.5),
        })
        .expect("r1");
    assert!(matches!(r1, RetryDecision::Retry(ref o) if o.delay_ms == 12_000.0 && o.retry == 1));

    let r2 = engine
        .decide_retry(DecideRetryInput {
            session_id: "s1".to_owned(),
            provider: "p1".to_owned(),
            turn: 1,
            step: 1,
            failure: json!({ "code": "RATE_LIMIT", "message": "slow", "providerRetryAfterMs": 90_000 }),
            retry_policy: always.clone(),
            random_unit: Some(0.5),
        })
        .expect("r2");
    assert!(matches!(r2, RetryDecision::Retry(ref o) if o.delay_ms == 5_000.0 && o.retry == 2));

    let r3 = engine
        .decide_retry(DecideRetryInput {
            session_id: "s1".to_owned(),
            provider: "p1".to_owned(),
            turn: 1,
            step: 1,
            failure: json!({ "code": "RATE_LIMIT", "message": "slow" }),
            retry_policy: always,
            random_unit: Some(0.5),
        })
        .expect("r3");
    assert!(matches!(r3, RetryDecision::GiveUp { reason: GiveUpReason::BudgetExhausted, .. }));

    // Explicit config retryableCodes overrides normal provider policy.
    engine.configure(Some(&json!({ "retryableCodes": ["AUTH"] })), None).expect("custom codes");
    let normal_policy = Some(RetryPolicyInput {
        mode: Some("normal".to_owned()),
        retryable_codes: Some(vec!["SERVER".to_owned()]),
    });
    assert!(engine.is_code_retryable("AUTH", normal_policy.as_ref()));
    assert!(!engine.is_code_retryable("SERVER", normal_policy.as_ref()));

    // Invalid configure preserves previously installed schedule.
    assert!(engine.configure(Some(&json!({ "maxRetries": -5 })), None).is_err());
    assert_eq!(engine.schedule().retryable_codes, Some(vec!["AUTH".to_owned()]));
}
#[test]
fn read_bounded_line_handles_exact_limit_overflow_crlf_eof_and_utf8() {
    use std::io::Cursor;
    use dsh_llm_retry_schedule_core::{LineRead, read_bounded_line};

    let mut exact = Cursor::new(b"abcd\nabc\r\ntail".to_vec());
    assert_eq!(read_bounded_line(&mut exact, 4).expect("exact"), LineRead::Line("abcd".to_owned()));
    assert_eq!(read_bounded_line(&mut exact, 4).expect("crlf"), LineRead::Line("abc".to_owned()));
    assert_eq!(read_bounded_line(&mut exact, 4).expect("tail"), LineRead::Line("tail".to_owned()));
    assert_eq!(read_bounded_line(&mut exact, 4).expect("eof"), LineRead::Eof);

    let mut over = Cursor::new(b"abcde\nok\n".to_vec());
    assert_eq!(read_bounded_line(&mut over, 4).expect("too long"), LineRead::TooLong);
    assert_eq!(read_bounded_line(&mut over, 4).expect("ok"), LineRead::Line("ok".to_owned()));

    let mut bad_utf8 = Cursor::new(vec![0xff, 0xfe, b'\n']);
    assert_eq!(read_bounded_line(&mut bad_utf8, 16).expect("utf8"), LineRead::InvalidUtf8);
}

#[test]
fn policy_key_normalizes_negative_zero_and_sorts_utf16() {
    use dsh_llm_retry_schedule_core::{ScheduleTier, build_policy_key};
    let tiers = [ScheduleTier { from_retry: 1, delay_ms: 5_000.0 }];
    let key = build_policy_key(10, &tiers, None, -0.0);
    assert_eq!(key, "[10,[[1,5000]],null,0]");

    // U+E000 (UTF-16 0xE000) sorts AFTER U+10000 (UTF-16 surrogate 0xD800 0xDC00) in JS.
    let codes = vec!["\u{E000}".to_owned(), "\u{10000}".to_owned()];
    let key_utf16 = build_policy_key(1, &tiers, Some(&codes), 0.0);
    assert_eq!(key_utf16, "[1,[[1,5000]],[\"\u{10000}\",\"\u{E000}\"],0]");
}

#[test]
fn engine_handles_retry_after_boundaries_empty_normal_codes_and_bad_failure() {
    let mut engine = RetryEngine::new();

    // Normal provider policy with empty retryableCodes declines even SERVER.
    let empty_normal = Some(RetryPolicyInput {
        mode: Some("normal".to_owned()),
        retryable_codes: Some(vec![]),
    });
    assert!(!engine.is_code_retryable("SERVER", empty_normal.as_ref()));

    // Exact max_scheduled_delay (60_000) is honored; 0, negative, null, string are ignored.
    for (retry_after, expected_delay) in [
        (json!(60_000), 60_000.0),
        (json!(0), 5_000.0),
        (json!(-500), 5_000.0),
        (json!(null), 5_000.0),
        (json!("12000"), 5_000.0),
    ] {
        engine.clear_all();
        let decision = engine
            .decide_retry(DecideRetryInput {
                session_id: "s".to_owned(),
                provider: "p".to_owned(),
                turn: 1,
                step: 1,
                failure: json!({ "code": "RATE_LIMIT", "message": "x", "providerRetryAfterMs": retry_after }),
                retry_policy: None,
                random_unit: Some(0.5),
            })
            .expect("decide");
        let RetryDecision::Retry(outcome) = decision else {
            panic!("expected retry");
        };
        assert_eq!(outcome.delay_ms, expected_delay);
    }

    // Non-object failure and missing/non-string code are rejected.
    for bad_failure in [json!(null), json!([]), json!({}), json!({ "code": 123 })] {
        let res = engine.decide_retry(DecideRetryInput {
            session_id: "s".to_owned(),
            provider: "p".to_owned(),
            turn: 1,
            step: 1,
            failure: bad_failure,
            retry_policy: None,
            random_unit: Some(0.5),
        });
        assert!(res.is_err());
    }
}

