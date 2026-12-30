//! Pure text / classification helpers ported from auto-router.mjs.

use once_cell::sync::Lazy;
use regex::Regex;
use serde_json::Value;

pub const MS_HOUR: i64 = 3_600_000;
pub const MS_DAY: i64 = 86_400_000;
pub const QUOTA_COOL_1_MS: i64 = 3 * MS_HOUR;
pub const QUOTA_COOL_2_MS: i64 = 3 * MS_DAY;

static RE_QUOTA: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?i)quota|exhaust|insufficient[_\s-]?balance|overdue|freeusagelimit|tier_limit_exceeded|free-models-per-day|(?:usage|credit|daily|monthly|weekly|plan|spending)[_\s-]?limit|billing").unwrap());
static RE_RATE_WINDOW: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?i)(?:^|[^a-z])(?:tpm|rpm|tpd|rpd|per[ _-]?minute|rate[ _-]?limit)(?:[^a-z]|$)").unwrap());
static RE_LONG_WINDOW: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?i)free-models-per-day|(?:^|[^a-z])(?:per[ _-]?(?:day|week|month)|daily|weekly|monthly|perday)(?:[^a-z]|$)|/\s*(?:day|week|month)\b").unwrap());
static RE_PROVIDER_400: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?i)degraded function|missing(?: a)? thought[ _-]?signature|inference request is invalid|rejected for security reasons|inappropriate input/output|content safety|content filter").unwrap());
static RE_QUOTA_422: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?i)(?:key|account|daily|monthly|weekly|usage|credit|quota|plan|billing)[ _-]?limit|(?:quota|credits?)[ _-]?(?:exceeded|exhausted)|insufficient[ _-]?(?:quota|credits?|balance)").unwrap());
static RE_403_SWITCH: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?i)quota|limit|exhaust|overdue|balance|cloudflare|access denied|<!doctype html").unwrap());
static RE_422_SWITCH: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?i)content safety|content filter|moderation|safety|policy").unwrap());
static RE_DURATION: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?i)(\d+(?:\.\d+)?)\s*(ms|milliseconds?|secs?|seconds?|s|mins?|minutes?|m|hrs?|hours?|h|days?|d|weeks?|w)\b").unwrap());
static RE_RESET_FIELD: Lazy<Regex> = Lazy::new(|| Regex::new(r#"(?i)"(?:reset_at|resets_at|resetAt|resetsAt|reset_time|resetTime)"\s*:\s*(?:"([^"]+)"|(-?\d+(?:\.\d+)?))"#).unwrap());
static RE_RETRY_DELAY: Lazy<Regex> = Lazy::new(|| Regex::new(r#"(?i)"retryDelay"\s*:\s*"([0-9]+(?:\.[0-9]+)?)s""#).unwrap());
static RE_PHRASE: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?i)\b(?:resets?|reset)\s+(?:in|after)\s+([0-9][0-9a-z.,\s-]{0,80})").unwrap());
static RE_ENV_OV: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?is)<openviking-context[\s\S]*?</openviking-context>").unwrap());
static RE_SYS_REM: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?is)<system-reminder>[\s\S]*?</system-reminder>").unwrap());
static RE_RUNTIME_CTX: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?is)<runtime_context>[\s\S]*?</runtime_context>").unwrap());
static RE_LIST_COST: Lazy<Regex> = Lazy::new(|| Regex::new(r#""list_cost":([0-9.eE+-]+)"#).unwrap());
static RE_ALLOWANCE: Lazy<Regex> = Lazy::new(|| Regex::new(r#""allowance":([0-9.eE+-]+)"#).unwrap());
static RE_SOURCE: Lazy<Regex> = Lazy::new(|| Regex::new(r#""billing_source":"([^"]+)""#).unwrap());

pub fn is_quota_exhausted(status: u16, text: &str) -> bool {
    if status == 402 { return true; }
    let long = RE_LONG_WINDOW.is_match(text);
    if status == 422 { return RE_QUOTA_422.is_match(text) || long; }
    if status != 429 && status != 403 { return false; }
    if !long && !RE_QUOTA.is_match(text) { return false; }
    long || !RE_RATE_WINDOW.is_match(text)
}

pub fn is_tpm_exhausted(status: u16, text: &str) -> bool {
    if status != 429 { return false; }
    let Ok(v) = serde_json::from_str::<Value>(text) else { return false; };
    let err = match v.get("error") { Some(e) if e.is_object() => e, _ => return false };
    let msg = err.get("message").and_then(|m| m.as_str()).unwrap_or("").to_string();
    let typ = err.get("type").map(|m| match m { Value::String(s) => s.clone(), other => other.to_string() }).unwrap_or_default();
    let code = err.get("code").map(|m| match m { Value::String(s) => s.clone(), other => other.to_string() }).unwrap_or_default();
    if typ == "quota_exceeded_error" && code == "8" && msg.to_lowercase().contains("tpm") { return true; }
    code.contains("EndpointTPMExceeded")
}

pub fn parse_duration_ms(text: &str) -> Option<i64> {
    let mut total = 0f64;
    let mut found = false;
    for c in RE_DURATION.captures_iter(text) {
        let n: f64 = c[1].parse().ok()?;
        let u = c[2].to_lowercase();
        let f = if u.starts_with("ms") || u.starts_with("milli") { 1.0 }
            else if u.starts_with('s') { 1000.0 }
            else if u.starts_with('m') { 60_000.0 }
            else if u.starts_with('h') { 3_600_000.0 }
            else if u.starts_with('d') { 86_400_000.0 }
            else { 7.0 * 86_400_000.0 };
        total += n * f;
        found = true;
    }
    if found { Some(total as i64) } else { None }
}

pub fn parse_js_date(raw: &str) -> Option<i64> {
    let s = raw.trim();
    if let Ok(dt) = chrono::DateTime::parse_from_rfc3339(s) { return Some(dt.timestamp_millis()); }
    for fmt in ["%Y-%m-%d %H:%M:%S%.f%:z", "%Y-%m-%dT%H:%M:%S%.f%:z", "%Y-%m-%d %H:%M:%S"] {
        if let Ok(dt) = chrono::NaiveDateTime::parse_from_str(s, fmt) {
            if let Some(dt) = dt.and_local_timezone(chrono::Local).single() {
                return Some(dt.timestamp_millis());
            }
        }
    }
    if let Ok(d) = chrono::NaiveDate::parse_from_str(s, "%Y-%m-%d") {
        return d.and_hms_opt(0, 0, 0).map(|dt| dt.and_local_timezone(chrono::Local).single().map(|x| x.timestamp_millis()).unwrap_or(dt.and_utc().timestamp_millis()));
    }
    None
}

/// Reset hint from upstream error text, returned as a duration in ms from now.
pub fn reset_at_from(text: &str, now: i64) -> Option<i64> {
    if let Some(c) = RE_RESET_FIELD.captures(text) {
        let val = c.get(1).or_else(|| c.get(2)).map(|m| m.as_str().trim()).unwrap_or("");
        let at = if val.parse::<f64>().is_ok() {
            let n: f64 = val.parse().unwrap();
            if n >= 1e12 { Some(n) } else if n >= 1e9 { Some(n * 1000.0) } else { None }
        } else { parse_js_date(val).map(|v| v as f64) };
        if let Some(at) = at { return Some((at as i64 - now).max(1_000)); }
    }
    if let Some(c) = RE_RETRY_DELAY.captures(text) {
        if let Ok(d) = c[1].parse::<f64>() { if d > 0.0 { return Some(((d * 1000.0) as i64).max(1_000)); } }
    }
    if let Some(c) = RE_PHRASE.captures(text) {
        if let Some(ms) = parse_duration_ms(&c[1]) { if ms > 0 { return Some(ms.max(1_000)); } }
    }
    None
}

/// Prefer the reset time of a collected quota window matching the error period.
pub fn usage_reset_hint(usage: Option<&Value>, text: &str, now: i64) -> Option<i64> {
    let windows = usage.and_then(|u| u.get("windows")).and_then(|w| w.as_array()).cloned().unwrap_or_default();
    if windows.is_empty() { return None; }
    let raw = text.to_lowercase();
    let re_weekly = Regex::new(r"\bweekly\b|\bweeks?\b|\bper[ _-]?week\b|每周|本周").unwrap();
    let re_monthly = Regex::new(r"\bmonthly\b|\bmonths?\b|\bper[ _-]?month\b|每月|本月").unwrap();
    let re_daily = Regex::new(r"\bdaily\b|\bdays?\b|\bper[ _-]?day\b|每日|每天").unwrap();
    let re_rolling = Regex::new(r"\brolling\b|\b5[ _-]?h(?:our)?s?\b|5\s*小时").unwrap();
    let wanted = if re_weekly.is_match(&raw) { Some("weekly") }
        else if re_monthly.is_match(&raw) { Some("monthly") }
        else if re_daily.is_match(&raw) { Some("daily") }
        else if re_rolling.is_match(&raw) { Some("rolling") }
        else { None };
    let re_week_key = Regex::new(r"(?i)week|周").unwrap();
    let re_month_key = Regex::new(r"(?i)month|月").unwrap();
    let re_day_key = Regex::new(r"(?i)day|日").unwrap();
    let re_roll_key = Regex::new(r"(?i)5h|5\s*小时").unwrap();
    let period_match = |w: &Value| -> bool {
        let key = w.get("key").and_then(|v| v.as_str()).unwrap_or("").to_lowercase();
        let label = w.get("label").and_then(|v| v.as_str()).unwrap_or("");
        let both = format!("{key} {label}");
        match wanted {
            Some("weekly") => key == "weekly" || key == "7d" || re_week_key.is_match(&both),
            Some("monthly") => key == "monthly" || key == "30d" || re_month_key.is_match(&both),
            Some("daily") => key == "daily" || key == "24h" || re_day_key.is_match(&both),
            Some("rolling") => key == "rolling" || key == "5h" || re_roll_key.is_match(&both),
            _ => false,
        }
    };
    let re_flagged = Regex::new(r"(?i)rate[ _-]?limit|exhaust|limit|耗尽").unwrap();
    let flagged = |w: &Value| -> bool {
        re_flagged.is_match(w.get("status").and_then(|v| v.as_str()).unwrap_or(""))
    };
    let mut pick: Option<Value> = None;
    if wanted.is_some() {
        let same: Vec<&Value> = windows.iter().filter(|w| period_match(w)).collect();
        pick = same.iter().copied().find(|w| flagged(w)).or_else(|| same.first().copied()).cloned();
    }
    if pick.is_none() {
        let flagged_all: Vec<&Value> = windows.iter().filter(|w| flagged(w)).collect();
        if flagged_all.len() == 1 { pick = Some(flagged_all[0].clone()); }
    }
    let pick = pick?;
    let at_raw = pick.get("resetsAt").or_else(|| pick.get("resets_at")).and_then(|v| v.as_str())?;
    let at = parse_js_date(at_raw)?;
    let ms = at - now;
    if ms > 1_000 { Some(ms) } else { None }
}

pub fn cooldown_for(status: u16, retry_after: Option<i64>, default_ms: i64) -> i64 {
    let ra = retry_after.unwrap_or(0);
    if status == 401 { return ra.max(3_600_000); }
    if status == 524 || status >= 500 { return ra.max(300_000); }
    retry_after.unwrap_or(default_ms)
}

pub fn retry_after_ms(header_value: Option<&str>, max_ms: i64, now: i64) -> Option<i64> {
    let h = header_value?.trim();
    if h.is_empty() { return None; }
    if let Ok(secs) = h.parse::<f64>() {
        if secs.is_finite() && secs > 0.0 { return Some(((secs * 1000.0) as i64).min(max_ms)); }
    }
    parse_js_date(h).map(|at| (at - now).max(1_000).min(max_ms))
}

pub fn should_switch(status: u16, text: &str) -> bool {
    if is_quota_exhausted(status, text) { return true; }
    if status == 400 && RE_PROVIDER_400.is_match(text) { return true; }
    if status == 429 || status == 402 || status == 408 { return true; }
    if status == 403 && RE_403_SWITCH.is_match(text) { return true; }
    if status == 401 { return true; }
    if status == 422 && RE_422_SWITCH.is_match(text) { return true; }
    if status == 524 || status >= 500 { return true; }
    false
}

pub fn hash_session_str(s: &str) -> i64 {
    let mut h: i32 = 0;
    for c in s.encode_utf16() {
        h = h.wrapping_mul(31).wrapping_add(c as i32);
    }
    (h as i64).abs()
}

pub fn strip_injected_envelope(text: &str) -> String {
    let a = RE_ENV_OV.replace_all(text, "");
    let b = RE_SYS_REM.replace_all(&a, "");
    let c = RE_RUNTIME_CTX.replace_all(&b, "");
    c.trim().to_string()
}

/// Session fingerprint: explicit X-DSH-Session-Id / x-session-id header, else first substantive user message.
fn content_text(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        Value::Array(parts) => {
            let texts: Vec<&str> = parts.iter().filter_map(|p| p.get("text").and_then(|t| t.as_str())).collect();
            if texts.is_empty() { serde_json::to_string(v).unwrap_or_default() } else { texts.join("\n") }
        }
        Value::Object(o) => o.get("text").and_then(|t| t.as_str()).map(str::to_string)
            .unwrap_or_else(|| serde_json::to_string(v).unwrap_or_default()),
        other => serde_json::to_string(other).unwrap_or_default(),
    }
}

pub fn session_key(body: &Value, explicit_header: Option<&str>) -> Option<i64> {
    if let Some(h) = explicit_header {
        if !h.trim().is_empty() { return Some(hash_session_str(&format!("hdr:{}", h.trim()))); }
    }
    let msgs = body.get("messages")?.as_array()?;
    if msgs.is_empty() { return None; }
    // 只取正文文本再剥注入壳：DSH 把 OpenViking 注入单独作为 parts 数组的 user 消息，
    // 剥掉标签后 JSON 壳（[{"type":"text","text":""}]）还在，会让所有会话撞到同一个 sid。
    let mut saw_user = false;
    for m in msgs {
        if m.get("role").and_then(|r| r.as_str()) != Some("user") { continue; }
        saw_user = true;
        let raw = m.get("content").map(content_text).unwrap_or_default();
        let stripped = strip_injected_envelope(&raw);
        if !stripped.is_empty() { return Some(hash_session_str(&stripped)); }
    }
    // 全是空注入壳时不回退到壳文本（否则又是全局同值），让请求按容量分配；没有 user 消息时才用首条消息兜底。
    if saw_user { return None; }
    let anchor = msgs.first().and_then(|m| m.get("content")).map(content_text).unwrap_or_default();
    Some(hash_session_str(&anchor))
}

pub fn is_first_turn_body(body: &Value) -> bool {
    match body.get("messages").and_then(|m| m.as_array()) {
        Some(msgs) => msgs.len() <= 1,
        None => true,
    }
}

pub fn request_has_tool_history(body: &Value) -> bool {
    let Some(msgs) = body.get("messages").and_then(|m| m.as_array()) else { return false; };
    msgs.iter().any(|m| {
        let role = m.get("role").and_then(|r| r.as_str()).unwrap_or("");
        if role == "tool" || role == "function" { return true; }
        if m.get("tool_calls").and_then(|t| t.as_array()).map(|a| !a.is_empty()).unwrap_or(false) { return true; }
        if m.get("function_call").map(|v| !v.is_null()).unwrap_or(false) { return true; }
        if let Some(parts) = m.get("content").and_then(|c| c.as_array()) {
            return parts.iter().any(|p| {
                let t = p.get("type").and_then(|t| t.as_str()).unwrap_or("");
                t == "tool_use" || t == "tool_result"
            });
        }
        false
    })
}

pub fn request_media_modalities(body: &Value) -> Vec<&'static str> {
    let mut audio = false;
    let mut video = false;
    if let Some(msgs) = body.get("messages").and_then(|m| m.as_array()) {
        for msg in msgs {
            if let Some(parts) = msg.get("content").and_then(|c| c.as_array()) {
                for part in parts {
                    match part.get("type").and_then(|t| t.as_str()).unwrap_or("") {
                        "input_audio" | "audio" | "audio_url" => audio = true,
                        "video_url" | "video" | "input_video" => video = true,
                        _ => {}
                    }
                }
            }
        }
    }
    let mut out = Vec::new();
    if audio { out.push("audio"); }
    if video { out.push("video"); }
    out
}

pub fn member_supports_media(input: Option<&Vec<String>>, required: &[&str]) -> bool {
    if required.is_empty() { return true; }
    let inputs = match input { Some(v) => v, None => return false };
    required.iter().all(|m| inputs.iter().any(|x| x == m))
}

/// Strip literal NULs recursively from request JSON (lone UTF-16 surrogates cannot exist in Rust strings).
pub fn sanitize_request_body(body: &Value) -> (Value, usize) {
    let mut nuls = 0usize;
    fn walk(v: &Value, nuls: &mut usize) -> Value {
        match v {
            Value::String(s) => {
                if s.contains('\0') {
                    *nuls += s.matches('\0').count();
                    Value::String(s.replace('\0', ""))
                } else { Value::String(s.clone()) }
            }
            Value::Array(a) => Value::Array(a.iter().map(|x| walk(x, nuls)).collect()),
            Value::Object(o) => {
                let mut m = serde_json::Map::new();
                for (k, val) in o {
                    let nk = if k.contains('\0') { *nuls += k.matches('\0').count(); k.replace('\0', "") } else { k.clone() };
                    m.insert(nk, walk(val, nuls));
                }
                Value::Object(m)
            }
            other => other.clone(),
        }
    }
    let out = walk(body, &mut nuls);
    (out, nuls)
}

pub fn clamp_pct(n: Option<f64>) -> Option<f64> {
    n.filter(|x| x.is_finite()).map(|x| x.clamp(0.0, 100.0))
}

pub fn fmt_duration(ms: i64) -> String {
    let s = (ms.max(0) as f64 / 1000.0).round().max(1.0) as i64;
    if s < 60 { format!("{s}s") }
    else if s < 3600 { format!("{}m", (s as f64 / 60.0).round() as i64) }
    else if s < 86400 { format!("{}h", (s as f64 / 3600.0).round() as i64) }
    else { format!("{}d", (s as f64 / 86400.0).round() as i64) }
}

pub fn iso_of(ms: i64) -> Option<String> {
    if ms <= 0 { return None; }
    chrono::DateTime::from_timestamp_millis(ms).map(|d| d.to_rfc3339_opts(chrono::SecondsFormat::Millis, true))
}

pub fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

/// Parse opencode usage metadata embedded in SSE chunks.
pub fn parse_opencode_billing(chunk: &str) -> Option<(Option<String>, f64, Option<f64>)> {
    if !chunk.contains("\"opencode\"") { return None; }
    let cost: f64 = RE_LIST_COST.captures(chunk)?.get(1)?.as_str().parse().ok()?;
    if !cost.is_finite() { return None; }
    let source = RE_SOURCE.captures(chunk).and_then(|c| c.get(1)).map(|m| m.as_str().to_string());
    let allowance = RE_ALLOWANCE.captures(chunk).and_then(|c| c.get(1).and_then(|m| m.as_str().parse::<f64>().ok()));
    Some((source, cost, allowance))
}
