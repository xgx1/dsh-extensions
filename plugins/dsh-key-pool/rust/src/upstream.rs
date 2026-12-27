//! Upstream forwarding: attempt(), forward(), forward_inner() and the retry loop.

use std::collections::HashSet;
use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::Duration;

use reqwest::header::{HeaderMap, HeaderName, HeaderValue};
use serde_json::{json, Value};

use crate::engine::{
    note_usage_chunk, usable, Member, Model, Pick, ReleaseGuard, Router, NET_BACKOFF_MS,
    NET_INPLACE_RETRIES, NET_RETRIES,
};
use crate::text::{
    fmt_duration, is_first_turn_body, is_tpm_exhausted, now_ms, request_has_tool_history,
    request_media_modalities, sanitize_request_body, session_key, should_switch, MS_DAY, MS_HOUR,
};
use crate::usage::UsageTap;

#[derive(Debug)]
pub enum AttemptError {
    Timeout,
    Network(String),
}

pub struct ForwardMetrics {
    pub key_switched: bool,
    pub model_switched: bool,
}

pub enum ReplyBody {
    Text { status: u16, headers: Vec<(String, String)>, body: String },
    Upstream { status: u16, headers: Vec<(String, String)>, response: reqwest::Response, member_idx: (usize, usize), pool_id: String, model: String, tap: UsageTap, first_turn: bool, first_turn_opt: Option<bool> },
}

pub struct ForwardResult {
    pub error: Option<String>,
    pub tried: usize,
    pub net_failures: i64,
    pub timeouts: i64,
    pub reply: Option<ReplyBody>,
    pub release: Option<ReleaseGuard>,
    pub member_idx: Option<(usize, usize)>,
    pub member_id: Option<String>,
    pub model_id: String,
    pub key_switched: bool,
    pub model_switched: bool,
}

impl ForwardResult {
    fn err(error: &str, tried: usize, net_failures: i64, timeouts: i64, model_id: &str) -> Self {
        ForwardResult {
            error: Some(error.to_string()), tried, net_failures, timeouts, reply: None, release: None,
            member_idx: None, member_id: None, model_id: model_id.to_string(), key_switched: false, model_switched: false,
        }
    }
}

pub struct AttemptSpec {
    pub base_url: String,
    pub model: Option<String>,
    pub key: Option<String>,
    pub has_auth: bool,
    pub omit_auth: bool,
    pub headers: Vec<(String, String)>,
    pub drop_body: Vec<String>,
    pub extra_body: Option<Value>,
    pub reasoning_effort: Option<String>,
    pub reasoning_param: Option<String>,
    pub max_tokens: Option<i64>,
}

impl AttemptSpec {
    pub fn from_member(m: &Member) -> Self {
        AttemptSpec {
            base_url: m.cfg.base_url.clone().unwrap_or_default(),
            model: m.cfg.model.clone(),
            key: m.key.clone(),
            has_auth: m.has_auth(),
            omit_auth: m.cfg.omit_auth,
            headers: m.cfg.headers.clone(),
            drop_body: m.cfg.drop_body.clone(),
            extra_body: m.cfg.extra_body.clone(),
            reasoning_effort: m.cfg.reasoning_effort.clone(),
            reasoning_param: m.cfg.reasoning_param.clone(),
            max_tokens: m.cfg.max_tokens,
        }
    }
}

fn base36(mut n: u64) -> String {
    if n == 0 { return "0".to_string(); }
    let digits = b"0123456789abcdefghijklmnopqrstuvwxyz";
    let mut out = Vec::new();
    while n > 0 { out.push(digits[(n % 36) as usize]); n /= 36; }
    out.reverse();
    String::from_utf8(out).unwrap_or_else(|_| "0".to_string())
}

fn drop_header(name: &str) -> bool {
    matches!(name, "host" | "content-length" | "connection" | "accept-encoding" | "authorization" | "transfer-encoding")
}

fn build_headers(inbound: &HeaderMap, spec: &AttemptSpec) -> HeaderMap {
    let mut out = HeaderMap::new();
    for (k, v) in inbound.iter() {
        let name = k.as_str();
        if drop_header(name) { continue; }
        out.insert(k.clone(), v.clone());
    }
    out.insert("content-type", HeaderValue::from_static("application/json"));
    if spec.has_auth && !spec.omit_auth {
        let token = spec.key.clone().filter(|k| !k.is_empty()).unwrap_or_else(|| "anonymous".to_string());
        if let Ok(v) = HeaderValue::from_str(&format!("Bearer {token}")) { out.insert("authorization", v); }
    }
    for (k, v) in &spec.headers {
        if let (Ok(n), Ok(val)) = (HeaderName::from_bytes(k.to_lowercase().as_bytes()), HeaderValue::from_str(v)) {
            out.insert(n, val);
        }
    }
    out
}

fn build_payload(body: &Value, spec: &AttemptSpec, model_def: Option<&Model>, model_id: &str) -> Value {
    let mut payload = body.clone();
    let model_used = spec.model.clone().unwrap_or_else(|| model_id.to_string());
    if let Some(obj) = payload.as_object_mut() {
        obj.insert("model".to_string(), Value::String(model_used));
        for k in &spec.drop_body { obj.remove(k); }
        let effort = spec.reasoning_effort.clone().or_else(|| model_def.and_then(|m| m.cfg.force_reasoning_effort.clone()));
        if let Some(eff) = effort {
            if !eff.is_empty() {
                let key = spec.reasoning_param.clone().unwrap_or_else(|| "reasoning_effort".to_string());
                obj.insert(key, Value::String(eff));
            }
        }
        let out_cap = spec.max_tokens.or_else(|| model_def.and_then(|m| m.cfg.max_tokens));
        if let Some(cap) = out_cap {
            for field in ["max_tokens", "max_completion_tokens"] {
                if let Some(Value::Number(n)) = obj.get(field) {
                    if n.as_f64().unwrap_or(0.0) > cap as f64 { obj.insert(field.to_string(), json!(cap)); }
                }
            }
        }
        if let Some(Value::Object(extra)) = &spec.extra_body {
            for (k, v) in extra { obj.insert(k.clone(), v.clone()); }
        }
    }
    payload
}

/// One upstream /chat/completions attempt. Timeout applies to waiting for response headers.
pub async fn attempt(
    client: &reqwest::Client,
    spec: &AttemptSpec,
    body: &Value,
    inbound: &HeaderMap,
    model_def: Option<&Model>,
    model_id: &str,
    timeout_ms: i64,
) -> Result<reqwest::Response, AttemptError> {
    let url = format!("{}/chat/completions", spec.base_url.trim_end_matches('/'));
    let headers = build_headers(inbound, spec);
    let payload = build_payload(body, spec, model_def, model_id);
    let body_text = serde_json::to_string(&payload).unwrap_or_else(|_| "{}".to_string());
    let fut = client.post(&url).headers(headers).body(body_text).send();
    let res = if timeout_ms > 0 {
        match tokio::time::timeout(Duration::from_millis(timeout_ms as u64), fut).await {
            Ok(r) => r.map_err(|e| AttemptError::Network(format!("{e}")))?,
            Err(_) => return Err(AttemptError::Timeout),
        }
    } else {
        fut.await.map_err(|e| AttemptError::Network(format!("{e}")))?
    };
    Ok(res)
}

fn member_ctx(pool_id: &str, member_id: &str, model: Option<&str>) -> Value {
    json!({ "poolId": pool_id, "memberId": member_id, "model": model })
}

fn truncate_chars(s: &str, max: usize) -> String {
    s.chars().take(max).collect()
}

pub fn classify_forward_failure(reason: &str, tried: usize, net_failures: i64, timeouts: i64) -> String {
    if timeouts > 0 && net_failures == 0 { return "timeout".to_string(); }
    if net_failures >= NET_RETRIES || net_failures > tried as i64 { return "network".to_string(); }
    if tried > 0 { return "exhausted".to_string(); }
    if net_failures > 0 { return "network".to_string(); }
    if timeouts > 0 { return "timeout".to_string(); }
    reason.to_string()
}

pub async fn forward(router: Arc<Router>, raw_body: Value, inbound: HeaderMap) -> ForwardResult {
    let first_turn = is_first_turn_body(&raw_body);
    let model_id = raw_body.get("model").and_then(|m| m.as_str()).unwrap_or("").to_string();
    let mut metrics = ForwardMetrics { key_switched: false, model_switched: false };
    let mut retry_no = 0i64;
    let max = router.cfg.retry_max;
    let delay_ms = router.cfg.retry_delay_ms;
    let mut out = loop {
        let r = forward_inner(router.clone(), raw_body.clone(), inbound.clone(), &mut metrics).await;
        if r.error.as_deref() == Some("unknown-model") || r.error.is_none() || retry_no >= max { break r; }
        let err = r.error.clone().unwrap_or_default();
        router.log(&format!(
            "retry-forward model={} after {} wait {} ({}/{})",
            raw_body.get("model").and_then(|m| m.as_str()).unwrap_or("-"), err, fmt_duration(delay_ms), retry_no + 1, max
        ));
        tokio::time::sleep(Duration::from_millis(delay_ms.max(0) as u64)).await;
        retry_no += 1;
    };
    if router.telemetry {
        let failed = out.error.is_some() || matches!(out.reply.as_ref(), Some(ReplyBody::Text { status, .. }) if *status >= 400)
            || matches!(out.reply.as_ref(), Some(ReplyBody::Upstream { status, .. }) if *status >= 400);
        router.ledger.record_request(&json!({
            "failed": failed,
            "keySwitched": metrics.key_switched,
            "modelSwitched": metrics.model_switched,
            "firstTurn": first_turn,
        }), now_ms());
    }
    out.key_switched = metrics.key_switched;
    out.model_switched = metrics.model_switched;
    out.model_id = model_id;
    out
}

async fn forward_inner(router: Arc<Router>, raw_body: Value, mut inbound: HeaderMap, metrics: &mut ForwardMetrics) -> ForwardResult {
    let model_id = raw_body.get("model").and_then(|m| m.as_str()).unwrap_or("").to_string();
    let def_idx = {
        let st = router.state.lock().unwrap();
        st.find_model(&model_id)
    };
    let Some(def_idx) = def_idx else { return ForwardResult::err("unknown-model", 0, 0, 0, &model_id); };

    let (body, nuls) = sanitize_request_body(&raw_body);
    let has_tool_history = request_has_tool_history(&body);
    let required_media = request_media_modalities(&body);
    if !required_media.is_empty() {
        router.log(&format!("media-req {} {}", model_id, {
            let mut s = required_media.clone(); s.sort(); s.join("+")
        }));
    }
    if nuls > 0 { router.log(&format!("sanitize model={} nuls={}", model_id, nuls)); }

    let (sticky, fixed_session, force_effort, pools_cfg) = {
        let mut st = router.state.lock().unwrap();
        let def = &mut st.models[def_idx];
        if let Some(eff) = def.cfg.force_reasoning_effort.clone() {
            if !eff.is_empty() && !def.effort_logged {
                def.effort_logged = true;
                router.log(&format!("effort-pin {} -> reasoning_effort={}", def.cfg.id, eff));
            }
        }
        (def.sticky(), def.cfg.fixed_session, def.cfg.force_reasoning_effort.clone(), def.cfg.pools.clone())
    };
    let _ = force_effort;
    let prefer: Option<i64> = if fixed_session {
        Some(-1)
    } else if sticky {
        let explicit = inbound.get("x-dsh-session-id").or_else(|| inbound.get("x-session-id")).and_then(|v| v.to_str().ok());
        session_key(&body, explicit)
    } else {
        None
    };
    let session_header = if sticky {
        format!("ses_ar_{}", base36(prefer.unwrap_or(0).max(0) as u64))
    } else {
        let n = router.bg_seq.fetch_add(1, Ordering::Relaxed) + 1;
        format!("ses_ar_bg_{}", base36(n))
    };
    if let Ok(v) = HeaderValue::from_str(&session_header) {
        inbound.insert(HeaderName::from_static("x-opencode-session"), v);
    }

    let deadline = now_ms() + router.cfg.wait_ms;
    let mut tried: HashSet<String> = HashSet::new();
    let model_pools = pools_cfg;
    let total_members: usize = {
        let st = router.state.lock().unwrap();
        model_pools.iter().filter_map(|id| st.pools.iter().find(|p| &p.id == id)).map(|p| p.members.len()).sum()
    };
    let max_tries = (total_members.max(1) as i64) + NET_RETRIES;
    let mut net_failures: i64 = 0;
    let mut timeouts: i64 = 0;
    let mut prev_key: Option<(String, String)> = None;
    let mut skip_member: Option<String> = None;
    let mut retry_same: Option<(usize, usize)> = None;

    for i in 0..max_tries {
        let mut hit = pick_for_attempt(&router, def_idx, &model_id, prefer, &tried, &mut retry_same, &skip_member, has_tool_history, &required_media);
        while !hit.is_member() && hit.reason() != "unknown-model" && now_ms() < deadline {
            let soon = {
                let st = router.state.lock().unwrap();
                st.earliest_free_in(&model_id, &tried, &required_media)
            };
            if hit.reason() == "exhausted" && soon > deadline - now_ms() { break; }
            let wait = soon.min(250).max(50).min(250);
            tokio::time::sleep(Duration::from_millis(wait as u64)).await;
            hit = pick_for_attempt(&router, def_idx, &model_id, prefer, &tried, &mut retry_same, &skip_member, has_tool_history, &required_media);
        }
        let (pool_idx, member_idx) = match hit {
            Pick::Member { pool_idx, member_idx } => (pool_idx, member_idx),
            Pick::Reason(reason) => {
                let err = classify_forward_failure(reason, tried.len(), net_failures, timeouts);
                return ForwardResult::err(&err, tried.len(), net_failures, timeouts, &model_id);
            }
        };
        let m_idx = (pool_idx, member_idx);
        let (member_id, member_pool_id, member_model, member_key) = {
            let st = router.state.lock().unwrap();
            let m = st.member(m_idx);
            (m.cfg.id.clone(), m.pool_id.clone(), m.cfg.model.clone().unwrap_or_else(|| model_id.clone()), m.key.clone().unwrap_or_else(|| m.cfg.id.clone()))
        };
        let cur_key = member_key;
        let cur_model = member_model.clone();
        if let Some((pk, pm)) = &prev_key {
            if *pk != cur_key { metrics.key_switched = true; }
            if *pm != cur_model { metrics.model_switched = true; }
        }
        prev_key = Some((cur_key, cur_model));

        let started_at = now_ms();
        {
            let mut st = router.state.lock().unwrap();
            let m = st.member_mut(m_idx);
            m.inflight += 1;
            m.served += 1;
            st.pools[pool_idx].inflight += 1;
            st.models[def_idx].inflight += 1;
        }
        let release = ReleaseGuard::new(router.clone(), pool_idx, member_idx, def_idx, model_id.clone());

        let attempt_timeout = if body.get("stream").and_then(|s| s.as_bool()) == Some(true) && router.cfg.stream_request_timeout_ms > 0 {
            router.cfg.stream_request_timeout_ms
        } else { router.cfg.request_timeout_ms };
        let spec = { let st = router.state.lock().unwrap(); AttemptSpec::from_member(st.member(m_idx)) };
        let model_def = { let st = router.state.lock().unwrap(); st.models[def_idx].clone() };

        let res = attempt(&router.upstream, &spec, &body, &inbound, Some(&model_def), &model_id, attempt_timeout).await;
        match res {
            Ok(resp) => {
                let status = resp.status().as_u16();
                if router.telemetry {
                    router.ledger.record_upstream_attempt(&json!({
                        "failed": !(200..300).contains(&status), "status": status,
                        "poolId": member_pool_id, "memberId": member_id, "model": member_model,
                    }), now_ms());
                }
                if (200..300).contains(&status) {
                    {
                        let mut st = router.state.lock().unwrap();
                        st.member_mut(m_idx).last_ok_at = now_ms();
                        if st.clear_member_failures(m_idx, now_ms()) { router.mark_state_dirty(); }
                        if st.pin_session(def_idx, prefer, pool_idx, member_idx, now_ms(), router.cfg.repin_borrow_threshold, router.cfg.pin_keep_cool_ms) {
                            router.mark_pins_dirty();
                        }
                    }
                    let content_type = resp.headers().get("content-type").and_then(|v| v.to_str().ok()).unwrap_or("").to_string();
                    let mut headers = vec![("content-type".to_string(), if content_type.is_empty() { "application/json".to_string() } else { content_type.clone() })];
                    if let Some(rid) = resp.headers().get("x-request-id").and_then(|v| v.to_str().ok()) {
                        headers.push(("x-request-id".to_string(), rid.to_string()));
                    }
                    let tap = UsageTap::new(&content_type);
                    let first_turn = is_first_turn_body(&body);
                    return ForwardResult {
                        error: None, tried: tried.len(), net_failures, timeouts,
                        reply: Some(ReplyBody::Upstream {
                            status, headers, response: resp, member_idx: m_idx,
                            pool_id: member_pool_id, model: member_model,
                            tap, first_turn, first_turn_opt: Some(first_turn),
                        }),
                        release: Some(release), member_idx: Some(m_idx), member_id: Some(member_id),
                        model_id: model_id.clone(), key_switched: metrics.key_switched, model_switched: metrics.model_switched,
                    };
                }
                let mut resp = resp;
                let ra_headers = crate::engine::parse_retry_after(Some(resp.headers()), 600_000, now_ms());
                let mut text = resp.text().await.unwrap_or_default();
                // SenseNova TPM bucket exhausted: retry in place, then passthrough.
                if is_tpm_exhausted(status, &text) {
                    let mut retries = 0i64;
                    {
                        let mut st = router.state.lock().unwrap();
                        st.member_mut(m_idx).last_error = Some(truncate_chars(&format!("{status} {text}"), 244));
                    }
                    let mut cur_status = status;
                    while retries < router.cfg.tpm_max_retries {
                        retries += 1;
                        router.log(&format!("tpm-retry {} wait {} ({}/{})", member_id, fmt_duration(router.cfg.tpm_retry_delay_ms), retries, router.cfg.tpm_max_retries));
                        tokio::time::sleep(Duration::from_millis(router.cfg.tpm_retry_delay_ms.max(0) as u64)).await;
                        match attempt(&router.upstream, &spec, &body, &inbound, Some(&model_def), &model_id, attempt_timeout).await {
                            Ok(r2) => {
                                cur_status = r2.status().as_u16();
                                if (200..300).contains(&cur_status) {
                                    {
                                        let mut st = router.state.lock().unwrap();
                                        st.member_mut(m_idx).last_ok_at = now_ms();
                                        if st.clear_member_failures(m_idx, now_ms()) { router.mark_state_dirty(); }
                                        if st.pin_session(def_idx, prefer, pool_idx, member_idx, now_ms(), router.cfg.repin_borrow_threshold, router.cfg.pin_keep_cool_ms) { router.mark_pins_dirty(); }
                                    }
                                    let content_type = r2.headers().get("content-type").and_then(|v| v.to_str().ok()).unwrap_or("").to_string();
                                    let mut headers = vec![("content-type".to_string(), if content_type.is_empty() { "application/json".to_string() } else { content_type.clone() })];
                                    if let Some(rid) = r2.headers().get("x-request-id").and_then(|v| v.to_str().ok()) { headers.push(("x-request-id".to_string(), rid.to_string())); }
                                    let tap = UsageTap::new(&content_type);
                                    let first_turn = is_first_turn_body(&body);
                                    return ForwardResult {
                                        error: None, tried: tried.len(), net_failures, timeouts,
                                        reply: Some(ReplyBody::Upstream { status: cur_status, headers, response: r2, member_idx: m_idx, pool_id: member_pool_id, model: member_model, tap, first_turn, first_turn_opt: Some(first_turn) }),
                                        release: Some(release), member_idx: Some(m_idx), member_id: Some(member_id),
                                        model_id: model_id.clone(), key_switched: metrics.key_switched, model_switched: metrics.model_switched,
                                    };
                                }
                                text = r2.text().await.unwrap_or_default();
                                if !is_tpm_exhausted(cur_status, &text) { break; }
                                {
                                    let mut st = router.state.lock().unwrap();
                                    st.member_mut(m_idx).last_error = Some(truncate_chars(&format!("{cur_status} {text}"), 244));
                                }
                            }
                            Err(_) => break,
                        }
                    }
                    if is_tpm_exhausted(cur_status, &text) {
                        {
                            let mut st = router.state.lock().unwrap();
                            st.member_mut(m_idx).last_error = Some(truncate_chars(&format!("{cur_status} {text}"), 244));
                        }
                        router.mark_state_dirty();
                        router.log(&format!("tpm-giveup {} after {} retries -> {} passthrough", member_id, retries, cur_status));
                        return ForwardResult {
                            error: None, tried: tried.len(), net_failures, timeouts,
                            reply: Some(ReplyBody::Text { status: cur_status, headers: vec![("content-type".to_string(), "application/json".to_string())], body: text }),
                            release: Some(release), member_idx: Some(m_idx), member_id: Some(member_id),
                            model_id: model_id.clone(), key_switched: metrics.key_switched, model_switched: metrics.model_switched,
                        };
                    }
                }
                {
                    let mut st = router.state.lock().unwrap();
                    st.member_mut(m_idx).last_error = Some(truncate_chars(&format!("{status} {text}"), 244));
                }
                router.mark_state_dirty();
                if !should_switch(status, &text) {
                    router.log(&format!("passthrough {} -> {} {}", member_id, status, truncate_chars(&text.split_whitespace().collect::<Vec<_>>().join(" "), 200)));
                    return ForwardResult {
                        error: None, tried: tried.len(), net_failures, timeouts,
                        reply: Some(ReplyBody::Text { status, headers: vec![("content-type".to_string(), "application/json".to_string())], body: text }),
                        release: Some(release), member_idx: Some(m_idx), member_id: Some(member_id),
                        model_id: model_id.clone(), key_switched: metrics.key_switched, model_switched: metrics.model_switched,
                    };
                }
                let cd = {
                    let mut st = router.state.lock().unwrap();
                    let cd = st.apply_failure_cooldown(m_idx, status, &text, ra_headers, now_ms(), router.cfg.cooldown_ms);
                    let pruned = st.prune_pins_for_member(&member_id, now_ms(), false, router.cfg.pin_keep_cool_ms);
                    (cd, pruned, st.member(m_idx).quota_strikes)
                };
                router.mark_state_dirty();
                if cd.1 { router.mark_pins_dirty(); }
                if router.telemetry {
                    router.ledger.record_switch(&json!({"poolId": member_pool_id, "memberId": member_id, "model": member_model}), now_ms());
                }
                tried.insert(member_id.clone());
                drop(release);
                let quota_tag = if crate::text::is_quota_exhausted(status, &text) { format!(" (quota#{})", cd.2) } else { String::new() };
                router.log(&format!("switch {} -> {} cool {}{}", member_id, status, fmt_duration(cd.0), quota_tag));
            }
            Err(AttemptError::Timeout) => {
                drop(release);
                if router.telemetry {
                    router.ledger.record_upstream_attempt(&json!({
                        "failed": true, "outcome": "timeout", "poolId": member_pool_id, "memberId": member_id, "model": member_model,
                    }), now_ms());
                }
                let cd = { let mut st = router.state.lock().unwrap(); st.note_timeout(m_idx, &fmt_duration(attempt_timeout), now_ms(), &router.cfg) };
                router.mark_state_dirty();
                tried.insert(member_id.clone());
                {
                    let mut st = router.state.lock().unwrap();
                    if st.prune_pins_for_member(&member_id, now_ms(), true, router.cfg.pin_keep_cool_ms) { router.mark_pins_dirty(); }
                }
                timeouts += 1;
                if router.telemetry {
                    router.ledger.record_switch(&json!({"poolId": member_pool_id, "memberId": member_id, "model": member_model}), now_ms());
                }
                router.log(&format!("switch {} -> timeout cool {} ({})", member_id, fmt_duration(cd), fmt_duration(attempt_timeout)));
                let _ = i;
            }
            Err(AttemptError::Network(msg)) => {
                drop(release);
                if router.telemetry {
                    router.ledger.record_upstream_attempt(&json!({
                        "failed": true, "outcome": "network", "poolId": member_pool_id, "memberId": member_id, "model": member_model,
                    }), now_ms());
                }
                net_failures += 1;
                let code = { let mut st = router.state.lock().unwrap(); st.note_net_error(m_idx, &msg, now_ms()) };
                router.mark_state_dirty();
                if net_failures <= NET_INPLACE_RETRIES {
                    retry_same = Some(m_idx);
                    router.log(&format!("retry {} in-place ({}/{}): {}", member_id, net_failures, NET_INPLACE_RETRIES, code));
                } else {
                    skip_member = Some(member_id.clone());
                    {
                        let mut st = router.state.lock().unwrap();
                        if let Some(sid) = prefer { if st.pin_of(sid).map(|p| p.member_id == member_id).unwrap_or(false) { st.pins.retain(|p| p.sid != sid); router.mark_pins_dirty(); } }
                    }
                    router.log(&format!("switch {} -> net-error retry ({}/{}): {}", member_id, net_failures, NET_RETRIES, code));
                }
                if net_failures >= NET_RETRIES { break; }
                if i + 1 < max_tries {
                    tokio::time::sleep(Duration::from_millis((NET_BACKOFF_MS * net_failures).min(2_000).max(0) as u64)).await;
                }
            }
        }
    }
    let err = classify_forward_failure("exhausted", tried.len(), net_failures, timeouts);
    ForwardResult::err(&err, tried.len(), net_failures, timeouts, &model_id)
}

#[allow(clippy::too_many_arguments)]
fn pick_for_attempt(
    router: &Arc<Router>,
    def_idx: usize,
    model_id: &str,
    prefer: Option<i64>,
    tried: &HashSet<String>,
    retry_same: &mut Option<(usize, usize)>,
    skip_member: &Option<String>,
    has_tool_history: bool,
    required_media: &[&str],
) -> Pick {
    if let Some(m_idx) = retry_same.take() {
        let mut st = router.state.lock().unwrap();
        let (id, ok, usable_ok) = {
            let pool = &st.pools[m_idx.0];
            let m = &pool.members[m_idx.1];
            let id = m.cfg.id.clone();
            let reject = has_tool_history && m.cfg.reject_tool_history;
            let media = crate::text::member_supports_media(m.cfg.input.as_ref(), required_media);
            let u = usable(pool, m, now_ms());
            (id, !reject && media, u)
        };
        if ok && usable_ok && !tried.contains(&id) {
            return Pick::Member { pool_idx: m_idx.0, member_idx: m_idx.1 };
        }
        let _ = def_idx;
    }
    let skip = skip_member.clone();
    let use_skip = match &skip { Some(id) => !tried.contains(id), None => false };
    let mut st = router.state.lock().unwrap();
    if !use_skip {
        return st.pick_any(model_id, prefer, tried, has_tool_history, required_media);
    }
    let mut ex = tried.clone();
    if let Some(id) = skip { ex.insert(id); }
    let alt = st.pick_any(model_id, prefer, &ex, has_tool_history, required_media);
    match &alt {
        Pick::Member { .. } => alt,
        Pick::Reason(r) if *r == "unknown-model" || *r == "model-busy" => alt,
        _ => st.pick_any(model_id, prefer, tried, has_tool_history, required_media),
    }
}

/// Parse opencode billing chunk and record into state for a member idx.
pub fn record_chunk_billing(router: &Router, member_idx: (usize, usize), chunk: &[u8]) {
    let mut st = router.state.lock().unwrap();
    if let Some((pool_idx, member_idx_inner)) = Some(member_idx) {
        let m = st.pools[pool_idx].members.get_mut(member_idx_inner);
        if let Some(m) = m {
            let mut clone = m.clone();
            note_usage_chunk(&mut clone, chunk, now_ms());
            m.spent = clone.spent;
            m.billing = clone.billing;
        }
    }
}

async fn probe_one(router: Arc<Router>, m_idx: (usize, usize), member: Member) {
    let spec = AttemptSpec::from_member(&member);
    let body = json!({"messages": [{"role": "user", "content": "ping"}], "max_tokens": 8, "stream": false});
    let mut inbound = HeaderMap::new();
    if let Ok(v) = HeaderValue::from_str(&format!("ses_ar_probe_{}", member.cfg.id)) {
        inbound.insert(HeaderName::from_static("x-opencode-session"), v);
    }
    let member_id = member.cfg.id.clone();
    let ctx = json!({"poolId": member.pool_id, "memberId": member_id, "model": member.cfg.model});
    match attempt(&router.upstream, &spec, &body, &inbound, None, "", 30_000).await {
        Ok(resp) => {
            let status = resp.status().as_u16();
            let now = now_ms();
            {
                let mut st = router.state.lock().unwrap();
                st.member_mut(m_idx).last_probe_at = now;
                if (200..300).contains(&status) {
                    if st.clear_member_failures(m_idx, now) { router.mark_state_dirty(); }
                }
            }
            if (200..300).contains(&status) {
                let data: Option<Value> = resp.json().await.ok();
                if let Some(data) = data {
                    if let Some(used) = crate::usage::normalize_usage(data.get("usage").unwrap_or(&Value::Null)) {
                        if router.telemetry {
                            router.ledger.record_usage(&used, now_ms(), &ctx);
                        }
                    }
                    if let Some(bill) = data.pointer("/usage/opencode") {
                        let cost = bill.get("list_cost").and_then(|v| v.as_f64());
                        let mut st = router.state.lock().unwrap();
                        let m = st.member_mut(m_idx);
                        m.billing = Some(json!({
                            "source": bill.get("billing_source"),
                            "cost": bill.get("list_cost"),
                            "allowance": bill.get("allowance"),
                            "at": now_ms(),
                        }));
                        if let Some(c) = cost { if c.is_finite() { m.spent += c; } }
                    }
                }
            } else {
                let ra_headers = crate::engine::parse_retry_after(Some(resp.headers()), 600_000, now_ms());
                let text = resp.text().await.unwrap_or_default();
                let clipped: String = format!("{status} {text}").chars().take(244).collect();
                {
                    let mut st = router.state.lock().unwrap();
                    st.member_mut(m_idx).last_error = Some(clipped);
                }
                router.mark_state_dirty();
                if crate::text::is_tpm_exhausted(status, &text) {
                    router.log(&format!("probe {member_id} -> {status} tpm (no cooldown)"));
                } else if should_switch(status, &text) {
                    let cd = {
                        let mut st = router.state.lock().unwrap();
                        let cd = st.apply_failure_cooldown(m_idx, status, &text, ra_headers, now_ms(), router.cfg.cooldown_ms);
                        let pruned = st.prune_pins_for_member(&member_id, now_ms(), false, router.cfg.pin_keep_cool_ms);
                        (cd, pruned, st.member(m_idx).quota_strikes)
                    };
                    if cd.1 { router.mark_pins_dirty(); }
                    let tag = if crate::text::is_quota_exhausted(status, &text) { format!(" (quota#{})", cd.2) } else { String::new() };
                    router.log(&format!("probe {member_id} -> {status} cool {}{}", fmt_duration(cd.0), tag));
                }
            }
        }
        Err(e) => {
            let msg = match e { AttemptError::Timeout => "upstream timeout".to_string(), AttemptError::Network(m) => m };
            let clipped: String = msg.chars().take(244).collect();
            {
                let mut st = router.state.lock().unwrap();
                st.member_mut(m_idx).last_error = Some(clipped);
            }
            router.mark_state_dirty();
        }
    }
}

pub async fn probe_all(router: Arc<Router>, include_cooling: bool) -> Value {
    let t0 = now_ms();
    let now = now_ms();
    let targets: Vec<((usize, usize), Member)> = {
        let st = router.state.lock().unwrap();
        let mut out = Vec::new();
        for (pi, p) in st.pools.iter().enumerate() {
            for (mi, m) in p.members.iter().enumerate() {
                if !m.has_auth() { continue; }
                let forced = crate::engine::State::should_force_probe(m, now, include_cooling);
                if !forced && crate::engine::State::should_skip_probe(m, now) { continue; }
                out.push(((pi, mi), m.clone()));
            }
        }
        out
    };
    let probed = targets.len();
    let mut jobs = Vec::new();
    for (idx, member) in targets {
        let r = router.clone();
        jobs.push(async move { probe_one(r, idx, member).await; });
    }
    futures_util::future::join_all(jobs).await;
    router.next_probe_at.fetch_max(now_ms() + router.cfg.probe_interval_ms, Ordering::Relaxed);
    router.next_probe_at.store(now_ms() + router.cfg.probe_interval_ms, Ordering::Relaxed);
    let cooling = { let st = router.state.lock().unwrap(); st.all_members().filter(|m| m.cooldown_until > now_ms()).count() };
    router.log(&format!("probe done in {}ms; probed={}; {} cooling", now_ms() - t0, probed, cooling));
    json!({"probed": probed, "cooling": cooling})
}

pub const _UNUSED: (i64, i64) = (MS_HOUR, MS_DAY);
