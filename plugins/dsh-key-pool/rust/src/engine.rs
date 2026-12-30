//! Router state machine: pools/members/models, picking, pins, cooldowns, snapshots, persistence.

use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicI64, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use serde_json::{json, Value};

use crate::config::{Cfg, MemberCfg, ModelCfg, Paths, QuarantineEntry};
use crate::image::ImageShrinker;
use crate::text::{
    clamp_pct, cooldown_for, fmt_duration, is_quota_exhausted, iso_of, now_ms, parse_opencode_billing,
    reset_at_from, retry_after_ms, usage_reset_hint, QUOTA_COOL_1_MS, QUOTA_COOL_2_MS, MS_DAY, MS_HOUR,
};
use crate::usage::UsageLedger;

pub const PIN_MAX: usize = 5000;
pub const NET_RETRIES: i64 = 4;
pub const NET_INPLACE_RETRIES: i64 = 2;
pub const NET_BACKOFF_MS: i64 = 250;

#[derive(Clone, Debug)]
pub struct Member {
    pub cfg: MemberCfg,
    pub pool_id: String,
    pub key: Option<String>,
    pub inflight: i64,
    pub cooldown_until: i64,
    pub hold_until: i64,
    pub last_error: Option<String>,
    pub last_ok_at: i64,
    pub last_probe_at: i64,
    pub served: u64,
    pub net_fails: bool,
    pub quota_strikes: i64,
    pub fail_strikes: i64,
    pub timeout_strikes: i64,
    pub error_total: u64,
    pub last_error_at: i64,
    pub spent: f64,
    pub billing: Option<Value>,
    pub usage: Option<Value>,
    pub workspace_cache: Option<(String, i64)>,
    pub login_enabled: bool,
    pub login_state: String,
    pub login_checking: bool,
    pub login_error: Option<String>,
    pub last_login_attempt_at: i64,
    pub last_login_ok_at: i64,
    pub last_login_online_at: i64,
    pub last_login_check_at: i64,
    pub auto_login_blocked_until: i64,
    pub login_notify_episode: bool,
}

impl Member {
    pub fn has_auth(&self) -> bool { self.cfg.no_auth || self.key.as_ref().map(|k| !k.is_empty()).unwrap_or(false) }
    pub fn cap(&self) -> i64 { self.cfg.max_concurrent.unwrap_or(5) }
    pub fn usage_kind(&self) -> &'static str {
        if let Some(k) = self.cfg.usage_kind.as_deref() {
            return match k {
                "opencode-go" => "opencode-go",
                "opendesign" => "opendesign",
                "sensenova" => "sensenova",
                "agy-cli" => "agy-cli",
                "chatgpt-codex" => "chatgpt-codex",
                _ => "none",
            };
        }
        let u = self.cfg.base_url.as_deref().unwrap_or("");
        if u.contains("opencode.ai") { "opencode-go" }
        else if u.contains("open-design.ai") { "opendesign" }
        else if u.contains("sensenova.cn") { "sensenova" }
        else { "none" }
    }
    pub fn login_email(&self, creds: &HashMap<String, String>) -> Option<String> {
        let l = self.cfg.login.as_ref()?;
        l.email.clone().or_else(|| l.email_ref.as_ref().and_then(|r| creds.get(r).cloned()))
    }
}

#[derive(Clone, Debug)]
pub struct Pool {
    pub id: String,
    pub label: String,
    pub max_concurrent: Option<i64>,
    pub inflight: i64,
    pub members: Vec<Member>,
}

impl Pool {
    pub fn max_concurrent_eff(&self) -> i64 { self.max_concurrent.unwrap_or(i64::MAX) }
}

#[derive(Clone, Debug)]
pub struct Model {
    pub cfg: ModelCfg,
    pub inflight: i64,
    pub max_concurrent: Option<i64>,
    pub effort_logged: bool,
}

impl Model {
    pub fn sticky(&self) -> bool { self.cfg.sticky }
    pub fn priority(&self) -> bool { self.cfg.priority }
    pub fn max_concurrent_eff(&self) -> i64 { self.max_concurrent.unwrap_or(i64::MAX) }
}

#[derive(Clone, Debug)]
pub struct Pin {
    pub sid: i64,
    pub pool_id: String,
    pub member_id: String,
}

#[derive(Default)]
pub struct State {
    pub pools: Vec<Pool>,
    pub models: Vec<Model>,
    pub pins: Vec<Pin>,
    pub borrow_streak: HashMap<i64, (String, i64)>,
    pub quarantine_models: Vec<QuarantineEntry>,
    pub quarantine_members: Vec<QuarantineEntry>,
}

#[derive(Clone)]
pub struct CookieCache {
    pub at: i64,
    pub cookies: Vec<Value>,
    pub error: Option<String>,
}

pub struct Router {
    pub cfg: Cfg,
    pub paths: Paths,
    pub creds: HashMap<String, String>,
    pub state: Mutex<State>,
    pub ledger: Arc<UsageLedger>,
    pub shrinker: Option<Arc<ImageShrinker>>,
    pub upstream: reqwest::Client,
    pub local: reqwest::Client,
    pub next_probe_at: AtomicI64,
    pub next_usage_at: AtomicI64,
    pub next_login_check_at: AtomicI64,
    pub checking_all: AtomicBool,
    pub bg_seq: AtomicU64,
    pub state_dirty: AtomicBool,
    pub pins_dirty: AtomicBool,
    pub telemetry: bool,
    pub state_enabled: bool,
    pub cancel: tokio_util::sync::CancellationToken,
    pub cookie_cache: Mutex<HashMap<u16, CookieCache>>,
    pub login_locks: Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
    pub login_check_locks: Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
    pub session_active: AtomicU64,
}

impl State {
    pub fn find_member(&self, id: &str) -> Option<(usize, usize)> {
        for (pi, p) in self.pools.iter().enumerate() {
            if let Some(mi) = p.members.iter().position(|m| m.cfg.id == id) { return Some((pi, mi)); }
        }
        None
    }
    pub fn find_model(&self, id: &str) -> Option<usize> {
        self.models.iter().position(|m| m.cfg.id == id)
    }
    pub fn member(&self, idx: (usize, usize)) -> &Member { &self.pools[idx.0].members[idx.1] }
    pub fn member_mut(&mut self, idx: (usize, usize)) -> &mut Member { &mut self.pools[idx.0].members[idx.1] }
    pub fn pin_of(&self, sid: i64) -> Option<&Pin> { self.pins.iter().find(|p| p.sid == sid) }
    pub fn all_members(&self) -> impl Iterator<Item = &Member> { self.pools.iter().flat_map(|p| p.members.iter()) }
    pub fn member_ids(&self) -> Vec<String> { self.all_members().map(|m| m.cfg.id.clone()).collect() }
}

#[derive(Debug, Clone)]
pub enum Pick {
    Member { pool_idx: usize, member_idx: usize },
    Reason(&'static str),
}

impl Pick {
    pub fn is_member(&self) -> bool { matches!(self, Pick::Member { .. }) }
    pub fn reason(&self) -> &'static str { match self { Pick::Member { .. } => "ok", Pick::Reason(r) => r } }
}

fn has_auth(m: &Member) -> bool { m.has_auth() }
pub fn usable(pool: &Pool, m: &Member, now: i64) -> bool {
    has_auth(m) && m.cooldown_until <= now && m.inflight < m.cap() && pool.inflight < pool.max_concurrent_eff()
}

impl State {
    /// Session-key picker (pickAny port). exclude is a set of member ids already tried.
    pub fn pick_any(&mut self, model_id: &str, sid: Option<i64>, exclude: &HashSet<String>, reject_tool_history: bool, required_media: &[&str]) -> Pick {
        let Some(def_idx) = self.find_model(model_id) else { return Pick::Reason("unknown-model"); };
        let (model_pools, priority, sticky, model_busy) = {
            let def = &self.models[def_idx];
            (def.cfg.pools.clone(), def.priority(), def.sticky(), def.inflight >= def.max_concurrent_eff())
        };
        if model_busy { return Pick::Reason("model-busy"); }
        let pool_indices: Vec<usize> = model_pools.iter().filter_map(|id| self.pools.iter().position(|p| &p.id == id)).collect();
        let now = now_ms();
        let member_allowed = |m: &Member| -> bool {
            !(reject_tool_history && m.cfg.reject_tool_history) && crate::text::member_supports_media(m.cfg.input.as_ref(), required_media)
        };
        if sticky {
            if let Some(sid) = sid {
                if let Some(pin) = self.pins.iter().find(|p| p.sid == sid).cloned() {
                    if let Some(pi) = pool_indices.iter().copied().find(|&pi| self.pools[pi].id == pin.pool_id) {
                        if let Some(mi) = self.pools[pi].members.iter().position(|m| m.cfg.id == pin.member_id) {
                            let m = &self.pools[pi].members[mi];
                            let free = member_allowed(m) && !exclude.contains(&m.cfg.id) && usable(&self.pools[pi], m, now);
                            if free {
                                // move pin to most-recent
                                if let Some(pos) = self.pins.iter().position(|p| p.sid == sid) {
                                    let p = self.pins.remove(pos);
                                    self.pins.push(p);
                                }
                                return Pick::Member { pool_idx: pi, member_idx: mi };
                            }
                        }
                    }
                }
            }
        }
        let mut best: Option<(usize, usize, i32, f64, f64)> = None;
        for &pi in &pool_indices {
            let members_len = self.pools[pi].members.len();
            for mi in 0..members_len {
                let (ok, idle, load, tie) = {
                    let pool = &self.pools[pi];
                    let m = &pool.members[mi];
                    let free = member_allowed(m) && !exclude.contains(&m.cfg.id) && usable(pool, m, now);
                    if !free { continue; }
                    let idle = if m.inflight == 0 { 0 } else { 1 };
                    (true, idle, m.inflight as f64 / m.cap() as f64, m.served as f64 / m.cap() as f64)
                };
                if !ok { continue; }
                let better = match &best {
                    None => true,
                    Some((_, _, bidle, bload, btie)) => idle < *bidle
                        || (idle == *bidle && (load < *bload || (load == *bload && tie < *btie))),
                };
                if better { best = Some((pi, mi, idle, load, tie)); }
            }
            if priority && best.is_some() { break; }
        }
        if let Some((pi, mi, _, _, _)) = best {
            return Pick::Member { pool_idx: pi, member_idx: mi };
        }
        let has_untried = pool_indices.iter().any(|&pi| {
            let pool = &self.pools[pi];
            pool.members.iter().any(|m| {
                has_auth(m) && m.cooldown_until <= now + 3000 && member_allowed(m) && !exclude.contains(&m.cfg.id)
            })
        });
        Pick::Reason(if has_untried { "all-busy" } else { "exhausted" })
    }

    /// Distance in ms until a slot may free up; 0 = one is free now; i64::MAX = running/full.
    pub fn earliest_free_in(&self, model_id: &str, exclude: &HashSet<String>, required_media: &[&str]) -> i64 {
        let Some(def_idx) = self.find_model(model_id) else { return i64::MAX; };
        let def = &self.models[def_idx];
        let now = now_ms();
        let mut min = i64::MAX;
        for pid in &def.cfg.pools {
            let Some(pool) = self.pools.iter().find(|p| &p.id == pid) else { continue };
            for m in &pool.members {
                if !has_auth(m) || exclude.contains(&m.cfg.id)
                    || !crate::text::member_supports_media(m.cfg.input.as_ref(), required_media) { continue; }
                if usable(pool, m, now) { return 0; }
                if m.cooldown_until > now { min = min.min(m.cooldown_until - now); }
            }
        }
        min
    }

    pub fn pool_for_model(&self, model_id: &str) -> Vec<usize> {
        let Some(def_idx) = self.find_model(model_id) else { return Vec::new(); };
        let pools = self.models[def_idx].cfg.pools.clone();
        pools.iter().filter_map(|id| self.pools.iter().position(|p| &p.id == id)).collect()
    }

    pub fn pin_session(&mut self, def_idx: usize, sid: Option<i64>, pool_idx: usize, member_idx: usize, now: i64, repin_threshold: i64, pin_keep_cool_ms: i64) -> bool {
        let sticky = self.models[def_idx].sticky();
        let Some(sid) = sid else { return false; };
        if !sticky { return false; }
        let pool_id = self.pools[pool_idx].id.clone();
        let member_id = self.pools[pool_idx].members[member_idx].cfg.id.clone();
        let model_pools = self.models[def_idx].cfg.pools.clone();
        if let Some(cur) = self.pins.iter().find(|p| p.sid == sid).cloned() {
            if cur.pool_id == pool_id && cur.member_id == member_id {
                self.borrow_streak.remove(&sid);
                return false;
            }
            let cur_ok = if let Some((cpi, cmi)) = self.find_member(&cur.member_id) {
                let cm = &self.pools[cpi].members[cmi];
                cm.has_auth() && cm.cooldown_until - now <= pin_keep_cool_ms && model_pools.contains(&cur.pool_id)
            } else { false };
            if cur_ok {
                let prev = self.borrow_streak.get(&sid).cloned();
                let count = match prev { Some((pm, c)) if pm == member_id => c + 1, _ => 1 };
                if count < repin_threshold {
                    self.borrow_streak.insert(sid, (member_id, count));
                    return false;
                }
                self.borrow_streak.remove(&sid);
            } else {
                self.borrow_streak.remove(&sid);
            }
        }
        if let Some(pos) = self.pins.iter().position(|p| p.sid == sid) { self.pins.remove(pos); }
        self.pins.push(Pin { sid, pool_id, member_id });
        if self.pins.len() > PIN_MAX { self.pins.remove(0); }
        true
    }

    pub fn prune_pins_for_member(&mut self, member_id: &str, now: i64, force: bool, pin_keep_cool_ms: i64) -> bool {
        let within = self.find_member(member_id).map(|idx| {
            let m = self.member(idx);
            m.cooldown_until - now <= pin_keep_cool_ms
        }).unwrap_or(false);
        if !force && within { return false; }
        let before = self.pins.len();
        self.pins.retain(|p| p.member_id != member_id);
        before != self.pins.len()
    }

    pub fn clear_member_failures(&mut self, idx: (usize, usize), now: i64) -> bool {
        let m = self.member_mut(idx);
        let dirty = m.quota_strikes != 0 || m.fail_strikes != 0 || m.timeout_strikes != 0 || m.net_fails
            || m.last_error.is_some() || m.cooldown_until > 0;
        m.last_error = None;
        m.quota_strikes = 0;
        m.fail_strikes = 0;
        m.timeout_strikes = 0;
        m.net_fails = false;
        m.cooldown_until = if m.hold_until > now { m.hold_until } else { 0 };
        dirty
    }

    pub fn reset_member_failures(&mut self, idx: (usize, usize), now: i64) -> bool {
        let d = self.clear_member_failures(idx, now);
        self.member_mut(idx).last_error_at = 0;
        d
    }

    /// Quota / failure cooldown application (applyFailureCooldown port). Returns cooldown ms.
    pub fn apply_failure_cooldown(&mut self, idx: (usize, usize), status: u16, text: &str, retry_after: Option<i64>, now: i64, default_cooldown_ms: i64) -> i64 {
        let hold = { let m = self.member(idx); if m.hold_until > now { m.hold_until } else { 0 } };
        if is_quota_exhausted(status, text) {
            if self.member(idx).cooldown_until > now { return self.member(idx).cooldown_until - now; }
            let usage_clone = self.member(idx).usage.clone();
            let m = self.member_mut(idx);
            m.quota_strikes += 1;
            let usage_reset = usage_reset_hint(usage_clone.as_ref(), text, now);
            let exact = usage_reset.unwrap_or_else(|| {
                reset_at_from(text, now).unwrap_or(0).max(retry_after.unwrap_or(0))
            });
            let cd = if exact > 0 { exact } else if m.quota_strikes >= 2 { QUOTA_COOL_2_MS } else { QUOTA_COOL_1_MS };
            m.cooldown_until = hold.max(now + cd);
            return cd;
        }
        let base = cooldown_for(status, retry_after, default_cooldown_ms);
        let m = self.member_mut(idx);
        m.fail_strikes += 1;
        m.error_total += 1;
        m.last_error_at = now;
        let exp = 2f64.powi(m.fail_strikes.saturating_sub(1).min(4) as i32);
        let cd = (base as f64 * exp).min(3_600_000.0) as i64;
        m.cooldown_until = hold.max(now + cd);
        cd
    }

    pub fn note_timeout(&mut self, idx: (usize, usize), why: &str, now: i64, cfg: &Cfg) -> i64 {
        let m = self.member_mut(idx);
        m.timeout_strikes += 1;
        m.last_error = Some(format!("timeout {why}"));
        m.last_error_at = now;
        let cd = if m.timeout_strikes >= cfg.timeout_hard_strikes {
            cfg.timeout_hard_cool_ms
        } else {
            let exp = 2f64.powi(m.timeout_strikes.saturating_sub(1).min(10) as i32);
            ((cfg.timeout_cool_ms as f64 * exp) as i64).min(cfg.timeout_cool_max_ms)
        };
        m.cooldown_until = m.cooldown_until.max(now + cd);
        cd
    }

    pub fn note_net_error(&mut self, idx: (usize, usize), code: &str, now: i64) -> String {
        let m = self.member_mut(idx);
        let c: String = code.chars().take(300).collect();
        m.last_error = Some(c.clone());
        m.error_total += 1;
        m.last_error_at = now;
        c
    }

    pub fn should_skip_probe(m: &Member, now: i64) -> bool {
        m.cooldown_until > now && (m.quota_strikes > 0 || m.hold_until > now)
    }
    pub fn should_force_probe(m: &Member, now: i64, include_cooling: bool) -> bool {
        include_cooling && m.cooldown_until > now && !(m.hold_until > now) && m.quota_strikes > 0
    }
}

pub fn router_state_snapshot(state: &State, now: i64) -> Value {
    let mut members = serde_json::Map::new();
    for m in state.all_members() {
        let rec = json!({
            "cooldownUntil": if m.cooldown_until > now { m.cooldown_until } else { 0 },
            "quotaStrikes": m.quota_strikes.max(0),
            "failStrikes": m.fail_strikes.max(0),
            "timeoutStrikes": m.timeout_strikes.max(0),
            "errorTotal": m.error_total.max(0),
            "lastError": m.last_error.as_ref().map(|s| s.chars().take(300).collect::<String>()),
            "lastErrorAt": m.last_error_at.max(0),
        });
        let has_any = rec.get("cooldownUntil").and_then(|v| v.as_i64()).unwrap_or(0) > 0
            || m.quota_strikes != 0 || m.fail_strikes != 0 || m.timeout_strikes != 0
            || m.last_error.is_some() || m.error_total != 0;
        if has_any { members.insert(m.cfg.id.clone(), rec); }
    }
    json!({ "version": 1, "savedAt": iso_of(now), "members": Value::Object(members) })
}

fn atomic_write_0600(path: &Path, content: &str) -> std::io::Result<()> {
    if let Some(dir) = path.parent() { let _ = std::fs::create_dir_all(dir); }
    let tmp = format!("{}.{}.tmp", path.display(), std::process::id());
    std::fs::write(&tmp, content)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o600));
    }
    std::fs::rename(&tmp, path)
}

impl State {
    pub fn apply_member_state_record(&mut self, id: &str, rec: &Value, now: i64) -> bool {
        let Some(idx) = self.find_member(id) else { return false; };
        let saved = rec.get("cooldownUntil").and_then(|v| v.as_f64()).map(|f| f as i64).filter(|n| *n > now).unwrap_or(0);
        let m = self.member_mut(idx);
        m.cooldown_until = if m.hold_until > now { m.hold_until } else { 0 }.max(saved);
        m.quota_strikes = rec.get("quotaStrikes").and_then(|v| v.as_f64()).unwrap_or(0.0).max(0.0).floor() as i64;
        m.fail_strikes = rec.get("failStrikes").and_then(|v| v.as_f64()).unwrap_or(0.0).max(0.0).floor() as i64;
        m.timeout_strikes = rec.get("timeoutStrikes").and_then(|v| v.as_f64()).unwrap_or(0.0).max(0.0).floor() as i64;
        m.error_total = rec.get("errorTotal").and_then(|v| v.as_f64()).unwrap_or(0.0).max(0.0).floor() as u64;
        if let Some(e) = rec.get("lastError").and_then(|v| v.as_str()) {
            if !e.is_empty() { m.last_error = Some(e.chars().take(300).collect()); }
        }
        if let Some(at) = rec.get("lastErrorAt").and_then(|v| v.as_f64()) { if at > 0.0 { m.last_error_at = at as i64; } }
        true
    }

    pub fn load_router_state(&mut self, path: &Path, now: i64) -> usize {
        let Ok(text) = std::fs::read_to_string(path) else { return 0; };
        let Ok(raw) = serde_json::from_str::<Value>(&text) else { return 0; };
        if raw.get("version").and_then(|v| v.as_i64()) != Some(1) { return 0; }
        let Some(members) = raw.get("members").and_then(|m| m.as_object()) else { return 0; };
        let mut n = 0;
        let entries: Vec<(String, Value)> = members.iter().map(|(k, v)| (k.clone(), v.clone())).collect();
        for (id, rec) in entries {
            if rec.is_object() && self.apply_member_state_record(&id, &rec, now) { n += 1; }
        }
        n
    }

    pub fn load_pins(&mut self, path: &Path, now: i64) -> usize {
        let mut n = 0;
        let Ok(text) = std::fs::read_to_string(path) else { return 0; };
        let Ok(raw) = serde_json::from_str::<Value>(&text) else { return 0; };
        let Some(pins) = raw.get("pins").and_then(|p| p.as_object()) else { return 0; };
        let entries: Vec<(String, Value)> = pins.iter().map(|(k, v)| (k.clone(), v.clone())).collect();
        for (sid_str, v) in entries {
            let Ok(sid) = sid_str.parse::<i64>() else { continue; };
            let (pool_id, member_id) = if let Some(a) = v.as_array() {
                (a.first().and_then(|x| x.as_str()).unwrap_or("").to_string(), a.get(1).and_then(|x| x.as_str()).unwrap_or("").to_string())
            } else {
                (v.get("poolId").and_then(|x| x.as_str()).unwrap_or("").to_string(), v.get("memberId").and_then(|x| x.as_str()).unwrap_or("").to_string())
            };
            let Some((pi, mi)) = self.find_member(&member_id) else { continue; };
            if self.pools[pi].id != pool_id { continue; }
            if self.pools[pi].members[mi].cooldown_until <= now {
                self.pins.push(Pin { sid, pool_id, member_id });
                n += 1;
            }
        }
        n
    }

    pub fn pins_snapshot(&self, now: i64) -> Value {
        let mut pins = serde_json::Map::new();
        for p in &self.pins { pins.insert(p.sid.to_string(), json!([p.pool_id, p.member_id])); }
        json!({ "version": 1, "updatedAt": iso_of(now), "pins": Value::Object(pins) })
    }
}

impl Router {
    pub fn new(cfg: Cfg, paths: Paths, creds: HashMap<String, String>, ledger: Arc<UsageLedger>, shrinker: Option<Arc<ImageShrinker>>, telemetry: bool, state_enabled: bool) -> Arc<Self> {
        let now = now_ms();
        let pools: Vec<Pool> = cfg.pools.iter().map(|pc| {
            let members = pc.members.iter().map(|mc| {
                let hold = mc.unlock_at.unwrap_or(0);
                Member {
                    pool_id: pc.id.clone(),
                    key: mc.key.clone(),
                    cfg: mc.clone(),
                    inflight: 0,
                    cooldown_until: hold,
                    hold_until: hold,
                    last_error: None,
                    last_ok_at: 0,
                    last_probe_at: 0,
                    served: 0,
                    net_fails: false,
                    quota_strikes: 0,
                    fail_strikes: 0,
                    timeout_strikes: 0,
                    error_total: 0,
                    last_error_at: 0,
                    spent: 0.0,
                    billing: None,
                    usage: None,
                    workspace_cache: None,
                    login_enabled: mc.login_enabled,
                    login_state: if mc.login_enabled { "unknown".to_string() } else { "not_applicable".to_string() },
                    login_checking: false,
                    login_error: None,
                    last_login_attempt_at: 0,
                    last_login_ok_at: 0,
                    last_login_online_at: 0,
                    last_login_check_at: 0,
                    auto_login_blocked_until: 0,
                    login_notify_episode: false,
                }
            }).collect();
            Pool { id: pc.id.clone(), label: pc.label.clone().unwrap_or_else(|| pc.id.clone()), max_concurrent: pc.max_concurrent, inflight: 0, members }
        }).collect();
        let models: Vec<Model> = cfg.models.iter().map(|mc| {
            Model { cfg: mc.clone(), inflight: 0, max_concurrent: mc.max_concurrent, effort_logged: false }
        }).collect();
        let state = State {
            pools,
            models,
            pins: Vec::new(),
            borrow_streak: HashMap::new(),
            quarantine_models: cfg.quarantine_models.clone(),
            quarantine_members: cfg.quarantine_members.clone(),
        };
        let upstream = build_upstream_client();
        let local = reqwest::Client::builder().no_proxy().build().unwrap_or_else(|_| reqwest::Client::new());
        let router = Arc::new(Router {
            cfg,
            paths,
            creds,
            state: Mutex::new(state),
            ledger,
            shrinker,
            upstream,
            local,
            next_probe_at: AtomicI64::new(now + 3_000),
            next_usage_at: AtomicI64::new(now + 5_000),
            next_login_check_at: AtomicI64::new(0),
            checking_all: AtomicBool::new(false),
            bg_seq: AtomicU64::new(0),
            state_dirty: AtomicBool::new(false),
            pins_dirty: AtomicBool::new(false),
            telemetry,
            state_enabled,
            cancel: tokio_util::sync::CancellationToken::new(),
            cookie_cache: Mutex::new(HashMap::new()),
            login_locks: Mutex::new(HashMap::new()),
            login_check_locks: Mutex::new(HashMap::new()),
            session_active: AtomicU64::new(0),
        });
        if state_enabled {
            let n = router.state.lock().unwrap().load_router_state(&router.paths.state_path, now);
            if n > 0 { router.log(&format!("state restored: {} member(s) from {}", n, router.paths.state_path.display())); }
            let np = router.state.lock().unwrap().load_pins(&router.paths.pins_path, now);
            router.log(&format!("pins loaded: {np}"));
        }
        router
    }

    pub fn log(&self, msg: &str) {
        println!("[auto-router] {msg}");
    }

    pub fn mark_state_dirty(&self) { if self.state_enabled { self.state_dirty.store(true, Ordering::Relaxed); } }
    pub fn mark_pins_dirty(&self) { if self.state_enabled { self.pins_dirty.store(true, Ordering::Relaxed); } }

    pub fn save_router_state(&self, now: i64) -> bool {
        if !self.state_enabled { return false; }
        self.state_dirty.store(false, Ordering::Relaxed);
        let snap = { let st = self.state.lock().unwrap(); router_state_snapshot(&st, now) };
        match atomic_write_0600(&self.paths.state_path, &serde_json::to_string(&snap).unwrap_or_default()) {
            Ok(_) => true,
            Err(e) => { self.log(&format!("state save failed: {e}")); false }
        }
    }

    pub fn save_pins(&self, now: i64) -> bool {
        if !self.state_enabled { return false; }
        self.pins_dirty.store(false, Ordering::Relaxed);
        let snap = { let st = self.state.lock().unwrap(); st.pins_snapshot(now) };
        match atomic_write_0600(&self.paths.pins_path, &serde_json::to_string(&snap).unwrap_or_default()) {
            Ok(_) => true,
            Err(e) => { self.log(&format!("pins save failed: {e}")); false }
        }
    }

    /// Usage reset hint helper for engine code.
    pub fn usage_reset_hint_for(m: &Member, text: &str, now: i64) -> Option<i64> {
        usage_reset_hint(m.usage.as_ref(), text, now)
    }

    pub fn snapshot(&self, now: i64) -> Value {
        let st = self.state.lock().unwrap();
        let probe_in = self.next_probe_at.load(Ordering::Relaxed);
        let usage_in = self.next_usage_at.load(Ordering::Relaxed);
        let login_in = self.next_login_check_at.load(Ordering::Relaxed);
        let pools: Vec<Value> = st.pools.iter().map(|p| {
            let members: Vec<Value> = p.members.iter().map(|m| {
                let usage_only = m.cfg.usage_only;
                json!({
                    "id": m.cfg.id,
                    "label": m.cfg.label.clone().unwrap_or_else(|| m.cfg.id.clone()),
                    "model": m.cfg.model,
                    "input": m.cfg.input,
                    "served": m.served,
                    "inflight": m.inflight,
                    "maxConcurrent": m.cap(),
                    "usageOnly": usage_only,
                    "cooldownMs": (m.cooldown_until - now).max(0),
                    "unlockAt": if m.hold_until > 0 { iso_of(m.hold_until) } else { None },
                    "quotaStrikes": m.quota_strikes,
                    "failStrikes": m.fail_strikes,
                    "errorTotal": m.error_total,
                    "lastErrorAt": iso_of(m.last_error_at),
                    "keyLoaded": m.has_auth(),
                    "noAuth": m.cfg.no_auth,
                    "aaScore": m.cfg.aa_score,
                    "contextWindow": m.cfg.context_window,
                    "lastOkAt": iso_of(m.last_ok_at),
                    "lastProbeAt": iso_of(m.last_probe_at),
                    "lastError": m.last_error,
                    "spent": m.spent,
                    "billing": m.billing,
                    "usage": m.usage,
                    "usageKind": m.usage_kind(),
                    "loginError": m.login_error,
                    "lastLoginAt": iso_of(m.last_login_ok_at),
                    "loginEnabled": m.login_enabled,
                    "loginState": m.login_state,
                    "checking": m.login_checking,
                    "lastLoginCheckAt": iso_of(m.last_login_check_at),
                    "lastLoginOnlineAt": iso_of(m.last_login_online_at),
                    "lastLoginAttemptAt": iso_of(m.last_login_attempt_at),
                })
            }).collect();
            let usage_only_pool = !p.members.is_empty() && p.members.iter().all(|m| m.cfg.usage_only);
            json!({
                "id": p.id,
                "label": p.label,
                "inflight": p.inflight,
                "maxConcurrent": if p.max_concurrent == Some(i64::MAX) { None } else { p.max_concurrent },
                "usageOnly": usage_only_pool,
                "members": members,
            })
        }).collect();
        let models: Vec<Value> = st.models.iter().map(|m| {
            json!({
                "id": m.cfg.id,
                "name": m.cfg.name.clone().unwrap_or_else(|| m.cfg.id.clone()),
                "pools": m.cfg.pools,
                "inflight": m.inflight,
                "maxConcurrent": if m.max_concurrent == Some(i64::MAX) { None } else { m.max_concurrent },
                "priority": m.priority(),
                "sticky": m.sticky(),
                "fixedSession": m.cfg.fixed_session,
                "contextWindow": m.cfg.context_window,
                "maxTokens": m.cfg.max_tokens,
                "forceReasoningEffort": m.cfg.force_reasoning_effort,
            })
        }).collect();
        let quarantine = json!({
            "models": st.quarantine_models.iter().map(|q| json!({"id": q.id, "reason": q.reason})).collect::<Vec<_>>(),
            "members": st.quarantine_members.iter().map(|q| json!({"id": q.id, "reason": q.reason})).collect::<Vec<_>>(),
        });
        json!({
            "at": iso_of(now),
            "quarantine": quarantine,
            "probeInMs": if probe_in > now { probe_in - now } else { 0 },
            "usageInMs": if usage_in > now { usage_in - now } else { 0 },
            "usageSummary": self.ledger.summary(now),
            "loginCheckInMs": if login_in > now { login_in - now } else { 0 },
            "nextLoginCheckAt": if login_in != 0 { iso_of(login_in) } else { None },
            "checkingAll": self.checking_all.load(Ordering::Relaxed),
            "pools": pools,
            "models": models,
        })
    }

    pub fn accounts_snapshot(&self, now: i64) -> Value {
        let st = self.state.lock().unwrap();
        let accounts: Vec<Value> = st.all_members().map(|m| {
            let pool = st.pools.iter().find(|p| p.id == m.pool_id);
            json!({
                "id": m.cfg.id,
                "label": m.cfg.label.clone().unwrap_or_else(|| m.cfg.id.clone()),
                "poolId": m.pool_id,
                "poolLabel": pool.map(|p| p.label.clone()).unwrap_or_else(|| m.pool_id.clone()),
                "loginEnabled": m.login_enabled,
                "loginKind": if m.login_enabled { m.cfg.login.as_ref().map(|l| l.kind.clone()) } else { None },
                "loginState": m.login_state,
                "checking": m.login_checking,
                "lastLoginCheckAt": iso_of(m.last_login_check_at),
                "lastLoginOnlineAt": iso_of(m.last_login_online_at),
                "lastLoginOkAt": iso_of(m.last_login_ok_at),
                "lastLoginAttemptAt": iso_of(m.last_login_attempt_at),
                "loginError": m.login_error,
                "apiProbe": {
                    "lastOkAt": iso_of(m.last_ok_at),
                    "lastProbeAt": iso_of(m.last_probe_at),
                    "lastError": m.last_error,
                    "cooldownMs": (m.cooldown_until - now).max(0),
                },
                "usageStatus": m.usage.as_ref().and_then(|u| u.get("status")).cloned(),
                "usageMessage": m.usage.as_ref().and_then(|u| u.get("message")).cloned(),
            })
        }).collect();
        let next_login_check = {
            let v = self.next_login_check_at.load(Ordering::Relaxed);
            if v != 0 { iso_of(v) } else { None }
        };
        json!({
            "at": iso_of(now),
            "loginCheckIntervalMs": self.cfg.login_check_ms,
            "nextLoginCheckAt": next_login_check,
            "checkingAll": self.checking_all.load(Ordering::Relaxed),
            "accounts": accounts,
        })
    }
}

/// RAII lease on a member/pool/model concurrency slot; dropping it releases the slot.
pub struct ReleaseGuard {
    router: Arc<Router>,
    pool_idx: usize,
    member_idx: usize,
    model_idx: usize,
    model_id: String,
    started_at: i64,
    released: bool,
}

impl ReleaseGuard {
    pub fn new(router: Arc<Router>, pool_idx: usize, member_idx: usize, model_idx: usize, model_id: String) -> Self {
        ReleaseGuard { router, pool_idx, member_idx, model_idx, model_id, started_at: now_ms(), released: false }
    }
    pub fn release(&mut self) {
        if self.released { return; }
        self.released = true;
        let age = now_ms() - self.started_at;
        let (member_id, should_log) = {
            let mut st = self.router.state.lock().unwrap();
            let m = &mut st.pools[self.pool_idx].members[self.member_idx];
            m.inflight = (m.inflight - 1).max(0);
            let mid = m.cfg.id.clone();
            st.pools[self.pool_idx].inflight = (st.pools[self.pool_idx].inflight - 1).max(0);
            st.models[self.model_idx].inflight = (st.models[self.model_idx].inflight - 1).max(0);
            (mid, age >= self.router.cfg.slow_log_ms)
        };
        if should_log && self.router.cfg.slow_log_ms > 0 {
            self.router.log(&format!("slow {} {} model={}", member_id, fmt_duration(age), self.model_id));
        }
    }
}

impl Drop for ReleaseGuard {
    fn drop(&mut self) { self.release(); }
}

pub fn build_upstream_client() -> reqwest::Client {
    // reqwest honours HTTP(S)_PROXY / ALL_PROXY / NO_PROXY from the environment; force HTTP/1.1 like the old undici agent.
    let mut b = reqwest::Client::builder()
        .connect_timeout(std::time::Duration::from_millis(20_000))
        .pool_idle_timeout(std::time::Duration::from_secs(60))
        .pool_max_idle_per_host(128);
    #[cfg(feature = "unused")]
    { let _ = &mut b; }
    b = b.http1_only();
    b.build().unwrap_or_else(|_| reqwest::Client::new())
}

pub fn parse_retry_after(res_headers: Option<&reqwest::header::HeaderMap>, max_ms: i64, now: i64) -> Option<i64> {
    let value = res_headers?.get("retry-after").and_then(|v| v.to_str().ok());
    retry_after_ms(value, max_ms, now)
}

pub fn fmt_usage_report_placeholder() {}

/// Parse opencode billing chunk into a member (used by stream and probe paths).
pub fn note_usage_chunk(m: &mut Member, chunk: &[u8], now: i64) {
    let text = String::from_utf8_lossy(chunk);
    if let Some((source, cost, allowance)) = parse_opencode_billing(&text) {
        m.spent += cost;
        m.billing = Some(json!({ "source": source, "cost": cost, "allowance": allowance, "at": now }));
    }
}

/// Clamp helpers used by quota parsers.
pub fn pct_from_remaining(remaining: Option<f64>, limit: Option<f64>) -> Option<f64> {
    let (r, l) = (remaining?, limit?);
    if l > 0.0 && r.is_finite() && l.is_finite() { clamp_pct(Some((l - r) / l * 100.0)) } else { None }
}
