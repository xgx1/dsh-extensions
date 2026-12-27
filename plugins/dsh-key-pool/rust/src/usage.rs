//! Token usage ledger + SSE usage tap ported from auto-router-usage.mjs.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use chrono::{Datelike, Local, TimeZone};
use serde_json::{json, Map, Value};

use crate::text::iso_of;

const HOUR_MS: i64 = 3_600_000;
const DAY_MS: i64 = 24 * HOUR_MS;
const KEEP_DAYS: i64 = 120;
const KEEP_DETAIL_HOURS: i64 = 72;
const DAILY_CHART_DAYS: i64 = 30;

pub const STAT_KEYS: [&str; 19] = [
    "input", "output", "cacheRead", "cacheWrite", "cacheReportedInput", "cacheReportedResponses",
    "cacheMissingResponses", "firstTurnRequests", "firstTurnInput", "firstTurnCacheRead",
    "continuationRequests", "continuationInput", "continuationCacheRead", "requests",
    "failedRequests", "keySwitches", "modelSwitches", "upstreamAttempts", "upstreamFailures",
];

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct NormalizedUsage {
    pub input: i64,
    pub output: i64,
    pub cache_read: i64,
    pub cache_write: i64,
    pub total: i64,
    pub cache_reported: bool,
}

fn as_num(v: Option<&Value>) -> f64 {
    match v {
        Some(Value::Number(n)) => n.as_f64().unwrap_or(0.0),
        Some(Value::String(s)) => s.parse::<f64>().unwrap_or(0.0),
        _ => 0.0,
    }
}
fn pos(v: Option<&Value>) -> f64 {
    let n = as_num(v);
    if n.is_finite() && n > 0.0 { n } else { 0.0 }
}
fn numeric_field(v: Option<&Value>) -> Option<f64> {
    match v {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) if s.is_empty() => None,
        other => {
            let n = as_num(other);
            if n.is_finite() && n >= 0.0 { Some(n) } else { None }
        }
    }
}

pub fn normalize_usage(usage: &Value) -> Option<NormalizedUsage> {
    if !usage.is_object() { return None; }
    let mut input = pos(
        usage.get("prompt_tokens").or_else(|| usage.get("input_tokens"))
            .or_else(|| usage.get("promptTokens")).or_else(|| usage.get("inputTokens")),
    );
    let output = pos(
        usage.get("completion_tokens").or_else(|| usage.get("output_tokens"))
            .or_else(|| usage.get("completionTokens")).or_else(|| usage.get("outputTokens")),
    );
    let cache_read_vals = [
        usage.get("prompt_tokens_details").and_then(|d| d.get("cached_tokens")),
        usage.get("input_tokens_details").and_then(|d| d.get("cached_tokens")),
        usage.get("cache_read_input_tokens"),
        usage.get("prompt_cache_hit_tokens"),
        usage.get("cached_tokens"),
        usage.get("cacheReadTokens"),
        usage.get("cache_read_tokens"),
        usage.get("cache_hit_tokens"),
    ];
    let cache_write_vals = [
        usage.get("cache_creation_input_tokens"),
        usage.get("cache_write_tokens"),
        usage.get("cacheWriteTokens"),
        usage.get("cache_creation_tokens"),
    ];
    let first_num = |vals: &[Option<&Value>]| -> f64 {
        for v in vals {
            if let Some(x) = v {
                let n = pos(Some(*x));
                if n > 0.0 { return n; }
            }
        }
        0.0
    };
    let cache_read = first_num(&cache_read_vals);
    let cache_write = first_num(&cache_write_vals);
    let cache_reported = cache_read_vals.iter().any(|v| numeric_field(*v).is_some())
        || cache_write_vals.iter().any(|v| numeric_field(*v).is_some());
    let anthropic_style = matches!(usage.get("cache_read_input_tokens"), Some(v) if !v.is_null())
        || matches!(usage.get("cache_creation_input_tokens"), Some(v) if !v.is_null());
    if anthropic_style { input += cache_read + cache_write; }
    if input == 0.0 && cache_read > 0.0 { input = cache_read; }
    if input == 0.0 && output == 0.0 {
        let total_only = pos(usage.get("total_tokens").or_else(|| usage.get("totalTokens")));
        if total_only == 0.0 { return None; }
        return Some(NormalizedUsage { input: 0, output: 0, cache_read: 0, cache_write: 0, total: total_only.round() as i64, cache_reported });
    }
    let total = (input + output).round() as i64;
    if total == 0 { return None; }
    Some(NormalizedUsage {
        input: input.round() as i64,
        output: output.round() as i64,
        cache_read: cache_read.round() as i64,
        cache_write: cache_write.round() as i64,
        total,
        cache_reported,
    })
}

#[derive(Debug, Default)]
pub struct UsageTap {
    buf: String,
    saw_sse: bool,
    last: Option<NormalizedUsage>,
}

impl UsageTap {
    pub fn new(content_type: &str) -> Self {
        UsageTap { buf: String::new(), saw_sse: content_type.to_lowercase().contains("text/event-stream"), last: None }
    }
    fn consider(&mut self, obj: &Value) {
        for u in [obj.get("usage"), obj.get("message").and_then(|m| m.get("usage")), obj.get("data").and_then(|d| d.get("usage"))] {
            if let Some(u) = u { if let Some(t) = normalize_usage(u) { self.last = Some(t); } }
        }
    }
    fn absorb_line(&mut self, raw: &str) {
        let mut s = raw.trim().to_string();
        if s.is_empty() || s.starts_with(':') || s.starts_with("event:") || s.starts_with("id:") || s.starts_with("retry:") { return; }
        if let Some(rest) = s.strip_prefix("data:") {
            self.saw_sse = true;
            s = rest.trim().to_string();
        }
        if s.is_empty() || s == "[DONE]" || !s.starts_with('{') { return; }
        if let Ok(obj) = serde_json::from_str::<Value>(&s) { self.consider(&obj); }
    }
    pub fn push(&mut self, chunk: &[u8]) {
        if chunk.is_empty() { return; }
        let text = String::from_utf8_lossy(chunk);
        if text.is_empty() { return; }
        self.buf.push_str(&text);
        if self.saw_sse || self.buf.starts_with("data:") || self.buf.contains("\ndata:") {
            while let Some(idx) = self.buf.find('\n') {
                let line: String = self.buf.drain(..=idx).collect();
                self.absorb_line(line.trim_end_matches('\n'));
            }
            if self.buf.len() > 1_000_000 { self.buf.clear(); }
        } else if self.buf.len() > 8_000_000 {
            let cut = self.buf.len() - 1_000_000;
            self.buf = self.buf[cut..].to_string();
        }
    }
    pub fn finish(&mut self) -> Option<NormalizedUsage> {
        let s = self.buf.trim().to_string();
        self.buf.clear();
        if !s.is_empty() {
            if s.starts_with("data:") || !s.starts_with('{') {
                self.absorb_line(&s);
            } else if let Ok(v) = serde_json::from_str::<Value>(&s) {
                self.consider(&v);
            } else {
                self.absorb_line(&s);
            }
        }
        self.last
    }
    pub fn last(&self) -> Option<NormalizedUsage> { self.last }
}

#[derive(Debug, Clone, Default)]
struct Stat {
    f: [i64; 19],
}
const SI_INPUT: usize = 0;
const SI_OUTPUT: usize = 1;
const SI_CACHE_READ: usize = 2;
const SI_CACHE_WRITE: usize = 3;
const SI_CACHE_REPORTED_INPUT: usize = 4;
const SI_CACHE_REPORTED_RESP: usize = 5;
const SI_CACHE_MISSING_RESP: usize = 6;
const SI_FIRST_REQ: usize = 7;
const SI_FIRST_INPUT: usize = 8;
const SI_FIRST_CACHE_READ: usize = 9;
const SI_CONT_REQ: usize = 10;
const SI_CONT_INPUT: usize = 11;
const SI_CONT_CACHE_READ: usize = 12;
const SI_REQUESTS: usize = 13;
const SI_FAILED: usize = 14;
const SI_KEY_SWITCHES: usize = 15;
const SI_MODEL_SWITCHES: usize = 16;
const SI_UPSTREAM_ATTEMPTS: usize = 17;
const SI_UPSTREAM_FAILURES: usize = 18;

impl Stat {
    fn add_json(&mut self, v: &Value) {
        for (i, k) in STAT_KEYS.iter().enumerate() {
            self.f[i] += pos(v.get(*k)).round() as i64;
        }
    }
    fn compact(&self) -> Value {
        let mut o = Map::new();
        for (i, k) in STAT_KEYS.iter().enumerate() {
            if self.f[i] > 0 { o.insert((*k).to_string(), json!(self.f[i])); }
        }
        Value::Object(o)
    }
}

#[derive(Debug, Clone, Default)]
struct Detail {
    input: i64, output: i64, cache_read: i64, cache_write: i64,
    cache_reported_input: i64, cache_reported_responses: i64, cache_missing_responses: i64,
    requests: i64, attempts: i64, failed_attempts: i64, net_errors: i64, timeouts: i64,
    other_failures: i64, switches: i64, by_status: BTreeMap<String, i64>,
}

impl Detail {
    fn to_json(&self) -> Map<String, Value> {
        let mut o = Map::new();
        o.insert("input".into(), json!(self.input));
        o.insert("output".into(), json!(self.output));
        o.insert("cacheRead".into(), json!(self.cache_read));
        o.insert("cacheWrite".into(), json!(self.cache_write));
        o.insert("cacheReportedInput".into(), json!(self.cache_reported_input));
        o.insert("cacheReportedResponses".into(), json!(self.cache_reported_responses));
        o.insert("cacheMissingResponses".into(), json!(self.cache_missing_responses));
        o.insert("requests".into(), json!(self.requests));
        o.insert("attempts".into(), json!(self.attempts));
        o.insert("failedAttempts".into(), json!(self.failed_attempts));
        o.insert("netErrors".into(), json!(self.net_errors));
        o.insert("timeouts".into(), json!(self.timeouts));
        o.insert("otherFailures".into(), json!(self.other_failures));
        o.insert("switches".into(), json!(self.switches));
        let mut st = Map::new();
        for (k, v) in &self.by_status { st.insert(k.clone(), json!(v)); }
        o.insert("byStatus".into(), Value::Object(st));
        o
    }
    fn add_json(&mut self, v: &Value) {
        self.input += pos(v.get("input")).round() as i64;
        self.output += pos(v.get("output")).round() as i64;
        self.cache_read += pos(v.get("cacheRead")).round() as i64;
        self.cache_write += pos(v.get("cacheWrite")).round() as i64;
        self.cache_reported_input += pos(v.get("cacheReportedInput")).round() as i64;
        self.cache_reported_responses += pos(v.get("cacheReportedResponses")).round() as i64;
        self.cache_missing_responses += pos(v.get("cacheMissingResponses")).round() as i64;
        self.requests += pos(v.get("requests")).round() as i64;
        self.attempts += pos(v.get("attempts")).round() as i64;
        self.failed_attempts += pos(v.get("failedAttempts")).round() as i64;
        self.net_errors += pos(v.get("netErrors")).round() as i64;
        self.timeouts += pos(v.get("timeouts")).round() as i64;
        self.other_failures += pos(v.get("otherFailures")).round() as i64;
        self.switches += pos(v.get("switches")).round() as i64;
        if let Some(bs) = v.get("byStatus").and_then(|b| b.as_object()) {
            for (k, c) in bs {
                let n = pos(Some(c)).round() as i64;
                if n > 0 { *self.by_status.entry(k.clone()).or_insert(0) += n; }
            }
        }
    }
    fn compact(&self) -> Option<Value> {
        let mut o = Map::new();
        for (k, v) in self.to_json() {
            if k == "byStatus" { continue; }
            if let Some(n) = v.as_i64() { if n > 0 { o.insert(k, json!(n)); } }
        }
        let mut st = Map::new();
        for (k, v) in &self.by_status { if *v > 0 { st.insert(k.clone(), json!(v)); } }
        if !st.is_empty() { o.insert("byStatus".into(), Value::Object(st)); }
        if o.is_empty() { None } else { Some(Value::Object(o)) }
    }
}

#[derive(Debug, Default, Clone)]
struct DetailHour {
    pools: BTreeMap<String, Detail>,
    members: BTreeMap<String, Detail>,
    models: BTreeMap<String, Detail>,
}

impl DetailHour {
    fn group_mut(&mut self, kind: &str) -> Option<&mut BTreeMap<String, Detail>> {
        match kind { "pools" => Some(&mut self.pools), "members" => Some(&mut self.members), "models" => Some(&mut self.models), _ => None }
    }
}

fn local_dt(ms: i64) -> chrono::DateTime<Local> {
    Local.timestamp_millis_opt(ms).single().unwrap_or_else(Local::now)
}
fn start_of_hour(ms: i64) -> i64 { ms.div_euclid(HOUR_MS) * HOUR_MS }
fn local_midnight(year: i32, month: u32, day: u32) -> Option<i64> {
    let naive = chrono::NaiveDate::from_ymd_opt(year, month, day)?.and_hms_opt(0, 0, 0)?;
    Local.from_local_datetime(&naive).single().map(|d| d.timestamp_millis())
}
fn start_of_day(ms: i64) -> i64 {
    let d = local_dt(ms);
    local_midnight(d.year(), d.month(), d.day()).unwrap_or(ms)
}
fn add_days(ms: i64, delta: i64) -> i64 {
    let d = local_dt(ms);
    let date = d.date_naive() + chrono::Duration::days(delta);
    local_midnight(date.year(), date.month(), date.day()).unwrap_or(ms)
}
fn start_of_month(ms: i64) -> i64 {
    let d = local_dt(ms);
    local_midnight(d.year(), d.month(), 1).unwrap_or(ms)
}
fn start_of_prev_month(ms: i64) -> i64 {
    let d = local_dt(ms);
    let (y, m) = if d.month() == 1 { (d.year() - 1, 12) } else { (d.year(), d.month() - 1) };
    local_midnight(y, m, 1).unwrap_or(ms)
}
fn start_of_next_month(ms: i64) -> i64 {
    let d = local_dt(ms);
    let (y, m) = if d.month() == 12 { (d.year() + 1, 1) } else { (d.year(), d.month() + 1) };
    local_midnight(y, m, 1).unwrap_or(ms)
}
fn local_date_key(ms: i64) -> String {
    let d = local_dt(ms);
    format!("{:04}-{:02}-{:02}", d.year(), d.month(), d.day())
}
fn rate_or_null(n: i64, d: i64) -> Value {
    if d > 0 { json!((n as f64 / d as f64).clamp(0.0, 1.0)) } else { Value::Null }
}

fn metric_view(s: &Stat) -> Map<String, Value> {
    let mut m = Map::new();
    let f = |i: usize| s.f[i];
    m.insert("inputTokens".into(), json!(f(SI_INPUT)));
    m.insert("outputTokens".into(), json!(f(SI_OUTPUT)));
    m.insert("cacheReadTokens".into(), json!(f(SI_CACHE_READ)));
    m.insert("cacheWriteTokens".into(), json!(f(SI_CACHE_WRITE)));
    m.insert("cacheHitRate".into(), rate_or_null(f(SI_CACHE_READ), f(SI_INPUT)));
    m.insert("cacheReportedInput".into(), json!(f(SI_CACHE_REPORTED_INPUT)));
    m.insert("cacheReportedHitRate".into(), rate_or_null(f(SI_CACHE_READ), f(SI_CACHE_REPORTED_INPUT)));
    m.insert("cacheReportedResponses".into(), json!(f(SI_CACHE_REPORTED_RESP)));
    m.insert("cacheMissingResponses".into(), json!(f(SI_CACHE_MISSING_RESP)));
    m.insert("cacheReportedRate".into(), rate_or_null(f(SI_CACHE_REPORTED_RESP), f(SI_CACHE_REPORTED_RESP) + f(SI_CACHE_MISSING_RESP)));
    m.insert("firstTurnRequests".into(), json!(f(SI_FIRST_REQ)));
    m.insert("firstTurnInputTokens".into(), json!(f(SI_FIRST_INPUT)));
    m.insert("firstTurnCacheReadTokens".into(), json!(f(SI_FIRST_CACHE_READ)));
    m.insert("firstTurnCacheHitRate".into(), rate_or_null(f(SI_FIRST_CACHE_READ), f(SI_FIRST_INPUT)));
    m.insert("continuationRequests".into(), json!(f(SI_CONT_REQ)));
    m.insert("continuationInputTokens".into(), json!(f(SI_CONT_INPUT)));
    m.insert("continuationCacheReadTokens".into(), json!(f(SI_CONT_CACHE_READ)));
    m.insert("continuationCacheHitRate".into(), rate_or_null(f(SI_CONT_CACHE_READ), f(SI_CONT_INPUT)));
    m.insert("firstTurnShare".into(), rate_or_null(f(SI_FIRST_REQ), f(SI_FIRST_REQ) + f(SI_CONT_REQ)));
    m.insert("requests".into(), json!(f(SI_REQUESTS)));
    m.insert("failedRequests".into(), json!(f(SI_FAILED)));
    m.insert("accessFailureRate".into(), rate_or_null(f(SI_FAILED), f(SI_REQUESTS)));
    m.insert("keySwitches".into(), json!(f(SI_KEY_SWITCHES)));
    m.insert("keySwitchRate".into(), rate_or_null(f(SI_KEY_SWITCHES), f(SI_REQUESTS)));
    m.insert("modelSwitches".into(), json!(f(SI_MODEL_SWITCHES)));
    m.insert("modelSwitchRate".into(), rate_or_null(f(SI_MODEL_SWITCHES), f(SI_REQUESTS)));
    m.insert("upstreamAttempts".into(), json!(f(SI_UPSTREAM_ATTEMPTS)));
    m.insert("upstreamFailures".into(), json!(f(SI_UPSTREAM_FAILURES)));
    m.insert("upstreamFailureRate".into(), rate_or_null(f(SI_UPSTREAM_FAILURES), f(SI_UPSTREAM_ATTEMPTS)));
    m
}

fn detail_view(d: &Detail) -> Value {
    let mut m = d.to_json();
    m.insert("cacheHitRate".into(), rate_or_null(d.cache_read, d.input));
    m.insert("cacheReportedRate".into(), rate_or_null(d.cache_reported_responses, d.cache_reported_responses + d.cache_missing_responses));
    m.insert("cacheReportedHitRate".into(), rate_or_null(d.cache_read, d.cache_reported_input));
    m.insert("failureRate".into(), rate_or_null(d.failed_attempts, d.attempts));
    Value::Object(m)
}

fn detail_map_view(group: &BTreeMap<String, Detail>) -> Value {
    let mut m = Map::new();
    for (id, d) in group { m.insert(id.clone(), detail_view(d)); }
    Value::Object(m)
}

fn detail_context(event: &Value) -> Vec<(&'static str, String)> {
    let mut ctx = Vec::new();
    let get = |k: &str| event.get(k).and_then(|v| v.as_str()).map(|s| s.to_string()).filter(|s| !s.is_empty());
    if let Some(v) = get("poolId") { ctx.push(("pools", v)); }
    if let Some(v) = get("memberId") { ctx.push(("members", v)); }
    if let Some(v) = get("model") { ctx.push(("models", v)); }
    ctx
}

#[derive(Default)]
struct LedgerInner {
    hours: BTreeMap<i64, i64>,
    stats: BTreeMap<i64, Stat>,
    breakdown: BTreeMap<i64, DetailHour>,
    tracking_since: Option<i64>,
    dirty: bool,
    warned: bool,
}

impl LedgerInner {
    fn detail_hour(&mut self, key: i64) -> &mut DetailHour {
        self.breakdown.entry(key).or_default()
    }
    fn coverage_start(&self) -> Option<i64> {
        let earliest = self.hours.keys().next().copied();
        match (earliest, self.tracking_since) {
            (None, since) => since,
            (Some(e), None) => Some(e),
            (Some(e), Some(s)) => if s <= e + HOUR_MS { Some(s) } else { Some(e) },
        }
    }
    fn prune(&mut self, now: i64) {
        let cutoff = start_of_day(now) - KEEP_DAYS * DAY_MS;
        self.hours.retain(|k, _| *k >= cutoff);
        self.stats.retain(|k, _| *k >= cutoff);
        let detail_cutoff = start_of_hour(now) - KEEP_DETAIL_HOURS * HOUR_MS;
        self.breakdown.retain(|k, _| *k >= detail_cutoff);
    }
    fn detail_range(&self, lo: i64, hi: i64) -> DetailHour {
        let mut out = DetailHour::default();
        for (key, h) in &self.breakdown {
            if *key < lo || *key >= hi { continue; }
            for (id, d) in &h.pools { out.pools.entry(id.clone()).or_default().add_json(&detail_view(d)); }
            for (id, d) in &h.members { out.members.entry(id.clone()).or_default().add_json(&detail_view(d)); }
            for (id, d) in &h.models { out.models.entry(id.clone()).or_default().add_json(&detail_view(d)); }
        }
        out
    }
    fn sum_range(&self, lo: i64, hi: i64) -> i64 {
        self.hours.iter().filter(|(k, _)| **k >= lo && **k < hi).map(|(_, v)| *v).sum()
    }
    fn range_stats(&self, lo: i64, hi: i64) -> Stat {
        let mut s = Stat::default();
        for (k, st) in &self.stats {
            if *k < lo || *k >= hi { continue; }
            for i in 0..STAT_KEYS.len() { s.f[i] += st.f[i]; }
        }
        s
    }
    fn stat_at(&mut self, ts: i64) -> &mut Stat {
        self.stats.entry(start_of_hour(ts)).or_default()
    }
    fn touched(&mut self, ts: i64) {
        if self.tracking_since.map(|s| ts < s).unwrap_or(true) { self.tracking_since = Some(ts); }
        self.dirty = true;
    }
    fn persist(&mut self, file: &Path, now: i64) {
        if !self.dirty { return; }
        self.dirty = false;
        self.prune(now);
        let mut hours = Map::new();
        for (k, v) in &self.hours { hours.insert(k.to_string(), json!(v)); }
        let mut stats = Map::new();
        for (k, s) in &self.stats {
            let c = s.compact();
            if c.as_object().map(|o| !o.is_empty()).unwrap_or(false) { stats.insert(k.to_string(), c); }
        }
        let mut breakdown = Map::new();
        for (k, h) in &self.breakdown {
            let mut groups = Map::new();
            for (kind, map) in [("pools", &h.pools), ("members", &h.members), ("models", &h.models)] {
                let mut gm = Map::new();
                for (id, d) in map { if let Some(c) = d.compact() { gm.insert(id.clone(), c); } }
                if !gm.is_empty() { groups.insert(kind.to_string(), Value::Object(gm)); }
            }
            if !groups.is_empty() { breakdown.insert(k.to_string(), Value::Object(groups)); }
        }
        let out = json!({
            "version": 3,
            "trackingSince": self.tracking_since.and_then(iso_of),
            "updatedAt": iso_of(now),
            "hours": Value::Object(hours),
            "stats": Value::Object(stats),
            "breakdown": Value::Object(breakdown),
        });
        if let Some(dir) = file.parent() { let _ = std::fs::create_dir_all(dir); }
        let tmp = PathBuf::from(format!("{}.tmp-{}", file.display(), std::process::id()));
        match std::fs::write(&tmp, format!("{}\n", out)) {
            Ok(_) => {
                if let Err(e) = std::fs::rename(&tmp, file) {
                    self.dirty = true;
                    if !self.warned { self.warned = true; eprintln!("[auto-router] usage ledger write failed ({}): {e}", file.display()); }
                }
            }
            Err(e) => {
                self.dirty = true;
                if !self.warned { self.warned = true; eprintln!("[auto-router] usage ledger write failed ({}): {e}", file.display()); }
            }
        }
    }
}

pub struct UsageLedger {
    file: Option<PathBuf>,
    inner: Mutex<LedgerInner>,
}

impl UsageLedger {
    pub fn new(file: Option<PathBuf>) -> Self {
        let mut inner = LedgerInner::default();
        if let Some(path) = &file {
            if let Ok(text) = std::fs::read_to_string(path) {
                match serde_json::from_str::<Value>(&text) {
                    Ok(data) if data.is_object() => {
                        let ts = match data.get("trackingSince") {
                            Some(Value::Number(n)) => n.as_f64().map(|f| f as i64),
                            Some(Value::String(s)) => crate::text::parse_js_date(s),
                            _ => None,
                        };
                        inner.tracking_since = ts.filter(|t| *t > 0);
                        if let Some(obj) = data.get("hours").and_then(|h| h.as_object()) {
                            for (k, v) in obj {
                                if let Ok(key) = k.parse::<i64>() {
                                    let val = pos(Some(v));
                                    if val > 0.0 { *inner.hours.entry(key).or_insert(0) += val as i64; }
                                }
                            }
                        }
                        if let Some(obj) = data.get("stats").and_then(|s| s.as_object()) {
                            for (k, v) in obj {
                                if let Ok(key) = k.parse::<i64>() {
                                    if v.is_object() { inner.stats.entry(key).or_default().add_json(v); }
                                }
                            }
                        }
                        if let Some(obj) = data.get("breakdown").and_then(|b| b.as_object()) {
                            for (k, v) in obj {
                                if let Ok(key) = k.parse::<i64>() {
                                    if !v.is_object() { continue; }
                                    let hour = inner.breakdown.entry(key).or_default();
                                    for kind in ["pools", "members", "models"] {
                                        if let Some(group) = v.get(kind).and_then(|g| g.as_object()) {
                                            let target = match kind { "pools" => &mut hour.pools, "members" => &mut hour.members, _ => &mut hour.models };
                                            for (id, raw) in group {
                                                if raw.is_object() { target.entry(id.clone()).or_default().add_json(&detail_view(&detail_from_json(raw))); }
                                            }
                                        }
                                    }
                                }
                            }
                        }
                        let cov = inner.coverage_start();
                        inner.tracking_since = cov;
                    }
                    _ => {}
                }
            }
        }
        UsageLedger { file, inner: Mutex::new(inner) }
    }

    pub fn file(&self) -> Option<&Path> { self.file.as_deref() }

    pub fn record_usage(&self, tokens: &NormalizedUsage, at_ms: i64, context: &Value) {
        let mut inner = self.inner.lock().unwrap();
        let total = tokens.total.max(0);
        if total <= 0 { return; }
        let key = start_of_hour(at_ms);
        *inner.hours.entry(key).or_insert(0) += total;
        let reported = tokens.cache_reported;
        let first_turn = context.get("firstTurn").and_then(|v| v.as_bool());
        {
            let s = inner.stat_at(at_ms);
            s.f[SI_INPUT] += tokens.input;
            s.f[SI_OUTPUT] += tokens.output;
            s.f[SI_CACHE_READ] += tokens.cache_read;
            s.f[SI_CACHE_WRITE] += tokens.cache_write;
            if reported {
                s.f[SI_CACHE_REPORTED_RESP] += 1;
                s.f[SI_CACHE_REPORTED_INPUT] += tokens.input;
            } else {
                s.f[SI_CACHE_MISSING_RESP] += 1;
            }
            match first_turn {
                Some(true) => { s.f[SI_FIRST_INPUT] += tokens.input; s.f[SI_FIRST_CACHE_READ] += tokens.cache_read; }
                Some(false) => { s.f[SI_CONT_INPUT] += tokens.input; s.f[SI_CONT_CACHE_READ] += tokens.cache_read; }
                None => {}
            }
        }
        let ctx = detail_context(context);
        if !ctx.is_empty() {
            let hour = inner.detail_hour(start_of_hour(at_ms));
            for (kind, id) in ctx {
                if let Some(group) = hour.group_mut(kind) {
                    let d = group.entry(id).or_default();
                    d.input += tokens.input;
                    d.output += tokens.output;
                    d.cache_read += tokens.cache_read;
                    d.cache_write += tokens.cache_write;
                    d.requests += 1;
                    if reported { d.cache_reported_responses += 1; d.cache_reported_input += tokens.input; }
                    else { d.cache_missing_responses += 1; }
                }
            }
        }
        inner.touched(at_ms);
    }

    pub fn record_request(&self, event: &Value, at_ms: i64) {
        let mut inner = self.inner.lock().unwrap();
        let first_turn = event.get("firstTurn").and_then(|v| v.as_bool());
        {
            let s = inner.stat_at(at_ms);
            s.f[SI_REQUESTS] += 1;
            match first_turn {
                Some(true) => s.f[SI_FIRST_REQ] += 1,
                Some(false) => s.f[SI_CONT_REQ] += 1,
                None => {}
            }
            if event.get("failed").and_then(|v| v.as_bool()).unwrap_or(false) { s.f[SI_FAILED] += 1; }
            if event.get("keySwitched").and_then(|v| v.as_bool()).unwrap_or(false) { s.f[SI_KEY_SWITCHES] += 1; }
            if event.get("modelSwitched").and_then(|v| v.as_bool()).unwrap_or(false) { s.f[SI_MODEL_SWITCHES] += 1; }
        }
        inner.touched(at_ms);
    }

    pub fn record_upstream_attempt(&self, event: &Value, at_ms: i64) {
        let mut inner = self.inner.lock().unwrap();
        let failed = event.get("failed").and_then(|v| v.as_bool()).unwrap_or(false);
        {
            let s = inner.stat_at(at_ms);
            s.f[SI_UPSTREAM_ATTEMPTS] += 1;
            if failed { s.f[SI_UPSTREAM_FAILURES] += 1; }
        }
        let ctx = detail_context(event);
        if !ctx.is_empty() {
            let status = event.get("status").and_then(|v| v.as_i64());
            let kind = event.get("outcome").or_else(|| event.get("kind")).and_then(|v| v.as_str()).unwrap_or("");
            let hour = inner.detail_hour(start_of_hour(at_ms));
            for (group_kind, id) in ctx {
                if let Some(group) = hour.group_mut(group_kind) {
                    let d = group.entry(id).or_default();
                    d.attempts += 1;
                    if !failed { continue; }
                    d.failed_attempts += 1;
                    if let Some(st) = status {
                        if (100..600).contains(&st) { *d.by_status.entry(st.to_string()).or_insert(0) += 1; }
                        else if kind == "timeout" { d.timeouts += 1; }
                        else if kind == "network" { d.net_errors += 1; }
                        else { d.other_failures += 1; }
                    } else if kind == "timeout" { d.timeouts += 1; }
                    else if kind == "network" { d.net_errors += 1; }
                    else { d.other_failures += 1; }
                }
            }
        }
        inner.touched(at_ms);
    }

    pub fn record_switch(&self, event: &Value, at_ms: i64) {
        let mut inner = self.inner.lock().unwrap();
        let ctx = detail_context(event);
        if ctx.is_empty() { return; }
        let hour = inner.detail_hour(start_of_hour(at_ms));
        for (kind, id) in ctx {
            if let Some(group) = hour.group_mut(kind) { group.entry(id).or_default().switches += 1; }
        }
        inner.touched(at_ms);
    }

    pub fn summary(&self, at_ms: i64) -> Value {
        let inner = self.inner.lock().unwrap();
        let hour_key = start_of_hour(at_ms);
        let day_start = start_of_day(at_ms);
        let cover = inner.coverage_start();
        let today = inner.sum_range(day_start, day_start + DAY_MS);
        let yesterday_start = add_days(day_start, -1);
        let yesterday = inner.sum_range(yesterday_start, day_start);
        let day_cover_start = cover.map(|c| c.max(day_start).min(at_ms)).unwrap_or(day_start);
        let elapsed = (at_ms - day_cover_start).clamp(60_000, DAY_MS);
        let today_forecast = if today > 0 { (today as f64 * DAY_MS as f64 / elapsed as f64).round() as i64 } else { 0 };
        let month_start = start_of_month(at_ms);
        let month_end = start_of_next_month(at_ms);
        let prev_month_start = start_of_prev_month(at_ms);
        let month = inner.sum_range(month_start, month_end);
        let month_len = month_end - month_start;
        let month_cover_start = cover.map(|c| c.max(month_start).min(at_ms)).unwrap_or(month_start);
        let month_elapsed = (at_ms - month_cover_start).clamp(60_000, month_len.max(60_000));
        let month_forecast = if month > 0 { (month as f64 * month_len as f64 / month_elapsed as f64).round() as i64 } else { 0 };
        let covers_prev = cover.map(|c| c <= prev_month_start).unwrap_or(false);
        let prev_month = if covers_prev { Some(inner.sum_range(prev_month_start, month_start)) } else { None };
        let tracking_day_start = cover.map(start_of_day);
        let mut daily = Vec::new();
        for i in (0..=DAILY_CHART_DAYS - 1).rev() {
            let d_start = start_of_day(add_days(day_start, -i));
            let d_end = add_days(d_start, 1);
            let tokens = match tracking_day_start {
                Some(ts) if d_start >= ts => Some(inner.sum_range(d_start, d_end)),
                _ => None,
            };
            daily.push(json!({ "date": local_date_key(d_start), "tokens": tokens }));
        }
        let detail_block = |lo: i64, hi: i64, with_breakdown: bool| -> Map<String, Value> {
            let mut m = metric_view(&inner.range_stats(lo, hi));
            if with_breakdown {
                let dr = inner.detail_range(lo, hi);
                m.insert("byPool".into(), detail_map_view(&dr.pools));
                m.insert("byMember".into(), detail_map_view(&dr.members));
                m.insert("byModel".into(), detail_map_view(&dr.models));
            }
            m
        };
        json!({
            "at": iso_of(at_ms),
            "unit": "tokens",
            "hour": inner.hours.get(&hour_key).copied().unwrap_or(0),
            "prevHour": inner.hours.get(&(hour_key - HOUR_MS)).copied().unwrap_or(0),
            "today": today,
            "todayForecast": today_forecast,
            "yesterday": yesterday,
            "month": month,
            "prevMonth": prev_month,
            "monthForecast": month_forecast,
            "daily": daily,
            "trackingSince": cover.and_then(iso_of),
            "metrics": {
                "hour": Value::Object(detail_block(hour_key, hour_key + HOUR_MS, true)),
                "prevHour": Value::Object(detail_block(hour_key - HOUR_MS, hour_key, true)),
                "today": Value::Object(detail_block(day_start, day_start + DAY_MS, false)),
                "month": Value::Object(detail_block(month_start, month_end, false)),
            }
        })
    }

    pub fn flush(&self) {
        let Some(file) = &self.file else { return; };
        let mut inner = self.inner.lock().unwrap();
        inner.persist(file, crate::text::now_ms());
    }
}

fn detail_from_json(raw: &Value) -> Detail {
    let mut d = Detail::default();
    d.add_json(raw);
    d
}
