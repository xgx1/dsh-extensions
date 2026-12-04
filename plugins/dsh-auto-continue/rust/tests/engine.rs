use std::io::{self, BufRead, Read, Write};
use std::process::{Command, Stdio};

use dsh_auto_continue_core::{
    Action, AutoContinueConfig, AutoContinueEngine, DEFAULT_MAX_CONTINUES, DEFAULT_PROMPT,
    LineRead, MAX_CONTINUES_CAP, MAX_LINE_BYTES, read_bounded_line, resolve_config, step,
};
use serde_json::{Value, json};

const BIN: &str = env!("CARGO_BIN_EXE_dsh-auto-continue-core");

#[test]
fn resolve_config_defaults_and_valid_overrides() {
    assert_eq!(
        resolve_config(&json!({})).unwrap(),
        AutoContinueConfig {
            enabled: true,
            max_continues: DEFAULT_MAX_CONTINUES,
            prompt: DEFAULT_PROMPT.to_string(),
        }
    );
    assert_eq!(
        resolve_config(&json!({ "enabled": false, "maxContinues": 0, "prompt": "Keep going" })).unwrap(),
        AutoContinueConfig {
            enabled: false,
            max_continues: 0,
            prompt: "Keep going".to_string(),
        }
    );
    assert_eq!(
        resolve_config(&json!({ "maxContinues": MAX_CONTINUES_CAP })).unwrap().max_continues,
        50
    );
}

#[test]
fn resolve_config_rejects_invalid_shapes_and_values() {
    let invalid_cases = [
        json!(null),
        json!("bad"),
        json!([]),
        json!(123),
        json!(true),
        json!({ "unknownKey": true }),
        json!({ "enabled": "false" }),
        json!({ "enabled": null }),
        json!({ "maxContinues": -1 }),
        json!({ "maxContinues": 2.5 }),
        json!({ "maxContinues": 2.0 }),
        json!({ "maxContinues": MAX_CONTINUES_CAP + 1 }),
        json!({ "maxContinues": "5" }),
        json!({ "maxContinues": null }),
        json!({ "prompt": "" }),
        json!({ "prompt": "   " }),
        json!({ "prompt": 123 }),
        json!({ "prompt": null }),
    ];
    for case in invalid_cases {
        assert!(resolve_config(&case).is_err(), "expected error for {case}");
    }
}

#[test]
fn engine_enforces_cap_and_resets_on_non_max_tokens() {
    let mut engine = AutoContinueEngine::new();
    engine.configure(&json!({ "maxContinues": 2, "prompt": "Go on" })).unwrap();

    assert_eq!(
        engine.on_turn_end("s1", None, "max-tokens", Some("idle")).unwrap(),
        Action::Followup { prompt: "Go on".to_string(), count: Some(1) }
    );
    assert_eq!(
        engine.on_turn_end("s1", None, "max-tokens", Some("idle")).unwrap(),
        Action::Followup { prompt: "Go on".to_string(), count: Some(2) }
    );
    assert_eq!(
        engine.on_turn_end("s1", None, "max-tokens", Some("idle")).unwrap(),
        Action::None { reason: Some("max-continues") }
    );

    // Any non-max-tokens turn resets consecutive counter.
    assert_eq!(
        engine.on_turn_end("s1", None, "completed", Some("idle")).unwrap(),
        Action::None { reason: Some("reset") }
    );
    assert_eq!(
        engine.on_turn_end("s1", None, "max-tokens", Some("idle")).unwrap(),
        Action::Followup { prompt: "Go on".to_string(), count: Some(1) }
    );
}

#[test]
fn engine_honors_zero_cap_and_disabled() {
    let mut engine = AutoContinueEngine::new();
    engine.configure(&json!({ "maxContinues": 0 })).unwrap();
    assert_eq!(
        engine.on_turn_end("s1", None, "max-tokens", Some("idle")).unwrap(),
        Action::None { reason: Some("max-continues") }
    );

    engine.configure(&json!({ "enabled": false, "maxContinues": 5 })).unwrap();
    assert_eq!(
        engine.on_turn_end("s1", None, "max-tokens", Some("idle")).unwrap(),
        Action::None { reason: Some("disabled") }
    );
}

#[test]
fn engine_skips_non_root_origins_and_missing_agent() {
    let mut engine = AutoContinueEngine::new();
    engine.configure(&json!({ "maxContinues": 1 })).unwrap();

    assert_eq!(
        engine.on_turn_end("sub-1", Some("subagent"), "max-tokens", Some("idle")).unwrap(),
        Action::None { reason: Some("non-root") }
    );
    assert_eq!(
        engine.on_turn_end("side-1", Some("side"), "max-tokens", Some("idle")).unwrap(),
        Action::None { reason: Some("non-root") }
    );

    // Missing agent does not consume budget.
    assert_eq!(
        engine.on_turn_end("s1", None, "max-tokens", None).unwrap(),
        Action::None { reason: Some("no-agent") }
    );
    assert_eq!(
        engine.on_turn_end("s1", None, "max-tokens", Some("idle")).unwrap(),
        Action::Followup { prompt: "Continue".to_string(), count: Some(1) }
    );
}

#[test]
fn engine_defers_while_running_delivers_on_idle_and_preempts_on_turn_start() {
    let mut engine = AutoContinueEngine::new();
    engine.configure(&json!({ "maxContinues": 2, "prompt": "More" })).unwrap();

    // Deferred delivery flow.
    assert_eq!(
        engine.on_turn_end("s1", None, "max-tokens", Some("running")).unwrap(),
        Action::Defer { count: 1 }
    );
    assert_eq!(
        engine.on_agent_status("s1", "running").unwrap(),
        Action::None { reason: None }
    );
    assert_eq!(
        engine.on_agent_status("s1", "idle").unwrap(),
        Action::Followup { prompt: "More".to_string(), count: Some(1) }
    );
    // Second idle does not re-deliver.
    assert_eq!(
        engine.on_agent_status("s1", "idle").unwrap(),
        Action::None { reason: None }
    );

    // Preemption by turn/start cancels pending and restores reserved budget.
    assert_eq!(
        engine.on_turn_end("s2", None, "max-tokens", Some("running")).unwrap(),
        Action::Defer { count: 1 }
    );
    assert_eq!(
        engine.on_turn_start("s2").unwrap(),
        Action::None { reason: None }
    );
    assert_eq!(
        engine.on_agent_status("s2", "idle").unwrap(),
        Action::None { reason: None }
    );
    // Because preemption restored budget, s2 still gets 2 continuations.
    assert_eq!(
        engine.on_turn_end("s2", None, "max-tokens", Some("idle")).unwrap(),
        Action::Followup { prompt: "More".to_string(), count: Some(1) }
    );
    assert_eq!(
        engine.on_turn_end("s2", None, "max-tokens", Some("idle")).unwrap(),
        Action::Followup { prompt: "More".to_string(), count: Some(2) }
    );
}

#[test]
fn engine_disposal_rollback_and_reset() {
    let mut engine = AutoContinueEngine::new();
    engine.configure(&json!({ "maxContinues": 1 })).unwrap();

    engine.on_turn_end("s1", None, "max-tokens", Some("idle")).unwrap();
    engine.on_turn_end("s2", None, "max-tokens", Some("idle")).unwrap();

    // Rollback frees s1 budget.
    engine.on_followup_failed("s1").unwrap();
    assert_eq!(
        engine.on_turn_end("s1", None, "max-tokens", Some("idle")).unwrap(),
        Action::Followup { prompt: "Continue".to_string(), count: Some(1) }
    );

    // Dispose s1 clears only s1.
    engine.on_session_disposed("s1").unwrap();
    assert_eq!(
        engine.on_turn_end("s1", None, "max-tokens", Some("idle")).unwrap(),
        Action::Followup { prompt: "Continue".to_string(), count: Some(1) }
    );
    assert_eq!(
        engine.on_turn_end("s2", None, "max-tokens", Some("idle")).unwrap(),
        Action::None { reason: Some("max-continues") }
    );

    // Reset clears all sessions but keeps config.
    engine.reset();
    assert_eq!(engine.config().max_continues, 1);
    assert_eq!(
        engine.on_turn_end("s2", None, "max-tokens", Some("idle")).unwrap(),
        Action::Followup { prompt: "Continue".to_string(), count: Some(1) }
    );
}

#[test]
fn step_validates_protocol_errors_and_omitted_configure() {
    let mut engine = AutoContinueEngine::new();
    let ok_default = step(&mut engine, r#"{"cmd":"configure"}"#);
    assert!(!ok_default.exit);
    let v: Value = serde_json::from_str(&ok_default.response).unwrap();
    assert_eq!(v, json!({ "ok": true, "config": { "enabled": true, "maxContinues": 5, "prompt": "Continue" } }));

    let bad_json = step(&mut engine, "{not json");
    let v: Value = serde_json::from_str(&bad_json.response).unwrap();
    assert_eq!(v["ok"], false);

    let bad_status = step(&mut engine, r#"{"cmd":"on_agent_status","sessionId":"s1","status":"bogus"}"#);
    let v: Value = serde_json::from_str(&bad_status.response).unwrap();
    assert_eq!(v["ok"], false);

    let bad_field = step(&mut engine, r#"{"cmd":"reset","extra":1}"#);
    let v: Value = serde_json::from_str(&bad_field.response).unwrap();
    assert_eq!(v["ok"], false);

    let empty_id = step(&mut engine, r#"{"cmd":"on_turn_start","sessionId":"   "}"#);
    let v: Value = serde_json::from_str(&empty_id.response).unwrap();
    assert_eq!(v["ok"], false);

    let close = step(&mut engine, r#"{"cmd":"close"}"#);
    assert!(close.exit);
    let v: Value = serde_json::from_str(&close.response).unwrap();
    assert_eq!(v, json!({ "ok": true }));
}

#[test]
fn engine_non_max_tokens_and_disable_clear_pending_and_cap_50_works() {
    let mut engine = AutoContinueEngine::new();
    engine.configure(&json!({ "maxContinues": MAX_CONTINUES_CAP })).unwrap();

    // Non-max-tokens turn/end clears pending deferred continuation too.
    assert_eq!(
        engine.on_turn_end("s1", None, "max-tokens", Some("running")).unwrap(),
        Action::Defer { count: 1 }
    );
    assert_eq!(
        engine.on_turn_end("s1", None, "aborted", Some("running")).unwrap(),
        Action::None { reason: Some("reset") }
    );
    assert_eq!(
        engine.on_agent_status("s1", "idle").unwrap(),
        Action::None { reason: None }
    );

    // Exact cap 50 boundary.
    for i in 1..=MAX_CONTINUES_CAP {
        assert_eq!(
            engine.on_turn_end("s-cap", None, "max-tokens", Some("idle")).unwrap(),
            Action::Followup { prompt: "Continue".to_string(), count: Some(i) }
        );
    }
    assert_eq!(
        engine.on_turn_end("s-cap", None, "max-tokens", Some("idle")).unwrap(),
        Action::None { reason: Some("max-continues") }
    );

    // Disabling via configure clears prior pending and counts.
    engine.on_turn_end("s2", None, "max-tokens", Some("running")).unwrap();
    engine.configure(&json!({ "enabled": false })).unwrap();
    engine.configure(&json!({ "enabled": true, "maxContinues": 1 })).unwrap();
    assert_eq!(
        engine.on_agent_status("s2", "idle").unwrap(),
        Action::None { reason: None }
    );
    assert_eq!(
        engine.on_turn_end("s-cap", None, "max-tokens", Some("idle")).unwrap(),
        Action::Followup { prompt: "Continue".to_string(), count: Some(1) }
    );
}

#[test]
fn read_bounded_line_enforces_cap_utf8_and_io_errors() {
    let input = b"hello\r\n0123456789abcdef\nok\n";
    let mut cursor = io::Cursor::new(&input[..]);
    assert_eq!(read_bounded_line(&mut cursor, 8).unwrap(), LineRead::Line("hello".to_string()));
    assert_eq!(read_bounded_line(&mut cursor, 8).unwrap(), LineRead::TooLong);
    assert_eq!(read_bounded_line(&mut cursor, 8).unwrap(), LineRead::Line("ok".to_string()));
    assert_eq!(read_bounded_line(&mut cursor, 8).unwrap(), LineRead::Eof);

    let bad_utf8 = b"\xff\xfe\nok\n";
    let mut cursor = io::Cursor::new(&bad_utf8[..]);
    assert_eq!(read_bounded_line(&mut cursor, 16).unwrap(), LineRead::InvalidUtf8);
    assert_eq!(read_bounded_line(&mut cursor, 16).unwrap(), LineRead::Line("ok".to_string()));

    struct FailingReader;
    impl Read for FailingReader {
        fn read(&mut self, _buf: &mut [u8]) -> io::Result<usize> {
            Err(io::Error::other("simulated read failure"))
        }
    }
    impl BufRead for FailingReader {
        fn fill_buf(&mut self) -> io::Result<&[u8]> {
            Err(io::Error::other("simulated fill_buf failure"))
        }
        fn consume(&mut self, _amt: usize) {}
    }
    let mut failing = FailingReader;
    assert!(read_bounded_line(&mut failing, 64).is_err());
}

#[test]
fn binary_unexpected_arg_exits_2_on_stderr_only() {
    let output = Command::new(BIN).arg("--extra").output().expect("spawn binary");
    assert_eq!(output.status.code(), Some(2));
    assert!(output.stdout.is_empty());
    assert!(String::from_utf8_lossy(&output.stderr).contains("usage:"));
}

#[test]
fn binary_clean_eof_exits_0() {
    let mut child = Command::new(BIN)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn binary");
    drop(child.stdin.take());
    let output = child.wait_with_output().expect("wait");
    assert_eq!(output.status.code(), Some(0));
    assert!(output.stdout.is_empty());
    assert!(output.stderr.is_empty());
}

#[test]
fn binary_full_ndjson_session_and_close_exit_0() {
    let mut child = Command::new(BIN)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn binary");

    let script = [
        r#"{"cmd":"configure","config":{"maxContinues":2,"prompt":"Keep writing"}}"#,
        r#"{"cmd":"on_turn_end","sessionId":"s1","reasonKind":"max-tokens","agentStatus":"running"}"#,
        r#"{"cmd":"on_agent_status","sessionId":"s1","status":"idle"}"#,
        r#"{"cmd":"on_turn_end","sessionId":"s1","reasonKind":"max-tokens","agentStatus":"running"}"#,
        r#"{"cmd":"on_turn_start","sessionId":"s1"}"#,
        r#"{"cmd":"on_agent_status","sessionId":"s1","status":"idle"}"#,
        r#"{"cmd":"on_turn_end","sessionId":"sub","origin":"subagent","reasonKind":"max-tokens","agentStatus":"idle"}"#,
        r#"{"cmd":"on_session_disposed","sessionId":"s1"}"#,
        r#"{"cmd":"reset"}"#,
        r#"{"cmd":"close"}"#,
    ];
    {
        let mut stdin = child.stdin.take().expect("stdin");
        for line in script {
            writeln!(stdin, "{line}").expect("write line");
        }
    }

    let output = child.wait_with_output().expect("wait");
    assert_eq!(output.status.code(), Some(0));
    assert!(output.stderr.is_empty(), "unexpected stderr: {}", String::from_utf8_lossy(&output.stderr));

    let stdout = String::from_utf8(output.stdout).expect("utf8 stdout");
    let replies: Vec<Value> = stdout
        .lines()
        .map(|line| serde_json::from_str(line).expect("valid json reply"))
        .collect();
    assert_eq!(replies.len(), script.len());
    assert_eq!(replies[0], json!({ "ok": true, "config": { "enabled": true, "maxContinues": 2, "prompt": "Keep writing" } }));
    assert_eq!(replies[1], json!({ "ok": true, "action": "defer", "count": 1 }));
    assert_eq!(replies[2], json!({ "ok": true, "action": "followup", "prompt": "Keep writing", "count": 1 }));
    assert_eq!(replies[3], json!({ "ok": true, "action": "defer", "count": 2 }));
    assert_eq!(replies[4], json!({ "ok": true, "action": "none" }));
    assert_eq!(replies[5], json!({ "ok": true, "action": "none" }));
    assert_eq!(replies[6], json!({ "ok": true, "action": "none", "reason": "non-root" }));
    assert_eq!(replies[7], json!({ "ok": true }));
    assert_eq!(replies[8], json!({ "ok": true }));
    assert_eq!(replies[9], json!({ "ok": true }));
}

#[test]
fn binary_enforces_1mib_line_cap_and_recovers_for_next_command() {
    let mut child = Command::new(BIN)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn binary");

    {
        let mut stdin = child.stdin.take().expect("stdin");
        let huge = vec![b'a'; MAX_LINE_BYTES + 64];
        stdin.write_all(&huge).expect("write oversized payload");
        stdin.write_all(b"\n").expect("write newline");
        stdin.write_all(b"\xff\xfe\n").expect("write bad utf8");
        stdin.write_all(b"{\"cmd\":\"close\"}\n").expect("write close");
    }

    let output = child.wait_with_output().expect("wait");
    assert_eq!(output.status.code(), Some(0));
    assert!(output.stderr.is_empty());
    let stdout = String::from_utf8(output.stdout).expect("utf8 stdout");
    let replies: Vec<Value> = stdout
        .lines()
        .map(|l| serde_json::from_str(l).expect("json"))
        .collect();
    assert_eq!(replies.len(), 3);
    assert_eq!(replies[0]["ok"], false);
    assert!(replies[0]["error"].as_str().unwrap().contains("1048576"));
    assert_eq!(replies[1]["ok"], false);
    assert!(replies[1]["error"].as_str().unwrap().contains("utf-8"));
    assert_eq!(replies[2], json!({ "ok": true }));
}
