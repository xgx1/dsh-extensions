//! Browser login-state checks and automatic relogin (spawns the existing dsh-login.mjs helper).

use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::Duration;

use serde_json::{json, Value};

use crate::engine::{Router, State};
use crate::quota::clear_cookie_cache_for;
use crate::text::{fmt_duration, iso_of, now_ms};

enum CheckOutcome {
    Result { ok: bool, online: Option<bool>, reason: String, error: String },
    Error(String),
}

fn last_json_line(stdout: &str) -> Option<Value> {
    for line in stdout.trim().lines().rev() {
        if let Ok(v) = serde_json::from_str::<Value>(line.trim()) { return Some(v); }
    }
    None
}

async fn run_login_check_script(router: &Router, member_id: &str) -> CheckOutcome {
    let fut = tokio::process::Command::new(&router.paths.node_bin)
        .arg(&router.paths.login_script)
        .args(["--member", member_id, "--check"])
        .output();
    let out = match tokio::time::timeout(Duration::from_millis(45_000), fut).await {
        Ok(Ok(o)) => o,
        Ok(Err(e)) => return CheckOutcome::Error(format!("{e}")),
        Err(_) => return CheckOutcome::Error("timeout".to_string()),
    };
    let stdout = String::from_utf8_lossy(&out.stdout).to_string();
    let stderr = String::from_utf8_lossy(&out.stderr).to_string();
    if let Some(v) = last_json_line(&stdout) {
        if v.get("check").and_then(|x| x.as_bool()) == Some(true)
            && v.get("ok").and_then(|x| x.as_bool()) == Some(true)
            && v.get("online").map(|x| x.is_boolean()).unwrap_or(false)
        {
            return CheckOutcome::Result {
                ok: true,
                online: v.get("online").and_then(|x| x.as_bool()),
                reason: v.get("reason").and_then(|x| x.as_str()).unwrap_or("").to_string(),
                error: String::new(),
            };
        }
        if let Some(err) = v.get("error").and_then(|x| x.as_str()).filter(|s| !s.is_empty()) {
            return CheckOutcome::Result { ok: false, online: None, reason: String::new(), error: err.chars().take(220).collect() };
        }
    }
    let raw = stderr.trim().lines().last().map(|s| s.to_string()).filter(|s| !s.is_empty())
        .unwrap_or_else(|| "检查脚本失败".to_string());
    CheckOutcome::Result { ok: false, online: None, reason: String::new(), error: raw.chars().take(220).collect() }
}

async fn run_login_script(router: &Router, member_id: &str) -> (bool, Option<String>) {
    let fut = tokio::process::Command::new(&router.paths.node_bin)
        .arg(&router.paths.login_script)
        .args(["--member", member_id])
        .output();
    match tokio::time::timeout(Duration::from_millis(120_000), fut).await {
        Ok(Ok(o)) => {
            let stdout = String::from_utf8_lossy(&o.stdout).to_string();
            let stderr = String::from_utf8_lossy(&o.stderr).to_string();
            let parsed = last_json_line(&stdout);
            let ok = o.status.success() && parsed.as_ref().and_then(|v| v.get("ok")).and_then(|x| x.as_bool()) != Some(false);
            let reason = parsed.and_then(|v| v.get("error").and_then(|x| x.as_str()).map(|s| s.to_string()))
                .or_else(|| stderr.trim().lines().last().map(|s| s.to_string()).filter(|s| !s.is_empty()));
            (ok, reason)
        }
        Ok(Err(e)) => (false, Some(format!("{e}"))),
        Err(_) => (false, Some("登录脚本超时".to_string())),
    }
}

pub fn login_reason_message(reason: &str) -> String {
    match reason {
        "no_session" => "浏览器未登录（没有登录态）".to_string(),
        "expired" => "登录态已失效".to_string(),
        "login_page" => "被跳转到登录页".to_string(),
        "wrong_account" => "登录浏览器里的账号与配置邮箱不一致".to_string(),
        other => {
            if other.is_empty() { "登录态无效".to_string() }
            else { format!("登录态无效（{}）", other.chars().take(80).collect::<String>()) }
        }
    }
}

fn login_members(st: &State) -> Vec<(usize, usize, String)> {
    let mut out = Vec::new();
    for (pi, p) in st.pools.iter().enumerate() {
        for (mi, m) in p.members.iter().enumerate() {
            if m.login_enabled { out.push((pi, mi, m.cfg.id.clone())); }
        }
    }
    out
}

fn member_label(st: &State, m_idx: (usize, usize)) -> String {
    let m = st.member(m_idx);
    m.cfg.label.clone().unwrap_or_else(|| m.cfg.id.clone())
}

fn notify_login_failure(router: &Router, m_idx: (usize, usize)) {
    let (episode, label, reason) = {
        let mut st = router.state.lock().unwrap();
        let m = st.member_mut(m_idx);
        if m.login_notify_episode { return; }
        m.login_notify_episode = true;
        (
            m.login_notify_episode,
            m.cfg.label.clone().unwrap_or_else(|| m.cfg.id.clone()),
            m.login_error.clone().unwrap_or_else(|| "未知原因".to_string()),
        )
    };
    let _ = episode;
    let id = { let st = router.state.lock().unwrap(); st.member(m_idx).cfg.id.clone() };
    let reason = reason.split_whitespace().collect::<Vec<_>>().join(" ");
    let reason: String = reason.chars().take(180).collect();
    let text = format!("账号「{label}」自动重登失败：{reason}");
    router.log(&format!("notify auto-relogin failure: {id}"));
    if !router.cfg.desktop_notify || std::env::var("AUTO_ROUTER_DISABLE_NOTIFY").map(|v| v == "1").unwrap_or(false) { return; }
    let cmd = &router.paths.notify_cmd;
    if !std::path::Path::new(cmd).exists() {
        router.log(&format!("notify skipped: missing {cmd}"));
        return;
    }
    if let Err(e) = std::process::Command::new(cmd).args(["--notice", &text, "--seconds", "12"]).stdout(std::process::Stdio::null()).stderr(std::process::Stdio::null()).spawn() {
        router.log(&format!("notify failed: {}", e.to_string().chars().take(160).collect::<String>()));
    }
}

pub fn is_relogin_running(router: &Router, member_id: &str) -> bool {
    let locks = router.login_locks.lock().unwrap();
    match locks.get(member_id) {
        Some(l) => l.try_lock().is_err(),
        None => false,
    }
}

/// tryRelogin port. Serialized per member with an async mutex.
pub async fn try_relogin(router: Arc<Router>, m_idx: (usize, usize), force: bool) -> bool {
    let member_id = { let st = router.state.lock().unwrap(); st.member(m_idx).cfg.id.clone() };
    let lock = {
        let mut locks = router.login_locks.lock().unwrap();
        locks.entry(member_id.clone()).or_insert_with(|| Arc::new(tokio::sync::Mutex::new(()))).clone()
    };
    let _guard = lock.lock().await;
    try_relogin_inner(router, m_idx, force).await
}

async fn try_relogin_inner(router: Arc<Router>, m_idx: (usize, usize), force: bool) -> bool {
    let (enabled, kind, now, blocked_until) = {
        let st = router.state.lock().unwrap();
        let m = st.member(m_idx);
        (
            m.login_enabled,
            m.cfg.login.as_ref().map(|l| l.kind.clone()).unwrap_or_default(),
            now_ms(),
            m.auto_login_blocked_until,
        )
    };
    if !enabled { return false; }
    if !router.paths.login_script.exists() {
        let mut st = router.state.lock().unwrap();
        let m = st.member_mut(m_idx);
        m.login_state = "login_failed".to_string();
        m.login_error = Some("缺少 bin/dsh-login.mjs".to_string());
        return false;
    }
    if !force && now < blocked_until { return false; }
    let member_id = { let mut st = router.state.lock().unwrap(); let m = st.member_mut(m_idx); m.last_login_attempt_at = now_ms(); m.login_state = "logging_in".to_string(); m.login_error = None; m.cfg.id.clone() };
    router.log(&format!("login {} attempt ({}{})", member_id, kind, if force { ", manual" } else { "" }));
    let (ok, reason) = run_login_script(&router, &member_id).await;
    if ok {
        let now = now_ms();
        let port = {
            let mut st = router.state.lock().unwrap();
            let m = st.member_mut(m_idx);
            m.last_login_ok_at = now;
            m.last_login_online_at = now;
            m.login_error = None;
            m.login_state = "online".to_string();
            m.login_notify_episode = false;
            m.auto_login_blocked_until = 0;
            m.workspace_cache = None;
            m.cfg.browser_port
        };
        if let Some(p) = port { clear_cookie_cache_for(&router, p); }
        router.log(&format!("login {member_id} ok"));
        return true;
    }
    let error: String = reason.unwrap_or_else(|| "登录失败".to_string()).chars().take(200).collect();
    {
        let mut st = router.state.lock().unwrap();
        let m = st.member_mut(m_idx);
        m.login_error = Some(error.clone());
        m.login_state = "login_failed".to_string();
        m.auto_login_blocked_until = now_ms() + router.cfg.login_failure_cooldown_ms;
    }
    router.log(&format!("login {member_id} failed: {error}"));
    if !force { notify_login_failure(&router, m_idx); }
    false
}

pub async fn check_login_one(router: Arc<Router>, m_idx: (usize, usize)) -> Value {
    let (enabled, member_id) = {
        let st = router.state.lock().unwrap();
        let m = st.member(m_idx);
        (m.login_enabled, m.cfg.id.clone())
    };
    if !enabled { return json!({"online": null, "notApplicable": true}); }
    let lock = {
        let mut locks = router.login_check_locks.lock().unwrap();
        locks.entry(member_id.clone()).or_insert_with(|| Arc::new(tokio::sync::Mutex::new(()))).clone()
    };
    let _guard = lock.lock().await;
    {
        let mut st = router.state.lock().unwrap();
        st.member_mut(m_idx).login_checking = true;
    }
    let started_at = now_ms();
    let outcome = run_login_check_script(&router, &member_id).await;
    let result = match outcome {
        CheckOutcome::Error(err) => {
            let mut st = router.state.lock().unwrap();
            let m = st.member_mut(m_idx);
            m.last_login_check_at = now_ms();
            m.login_state = "unknown".to_string();
            m.login_error = Some(format!("登录巡检失败：{}", err.chars().take(200).collect::<String>().replace('\n', " ")));
            router.log(&format!("login-check {} threw: {}", member_id, err.chars().take(120).collect::<String>()));
            json!({"online": null, "error": err})
        }
        CheckOutcome::Result { ok, online, reason, error } => {
            if ok && online == Some(true) {
                let mut st = router.state.lock().unwrap();
                let (state_now, raced) = {
                    let m = st.member(m_idx);
                    (m.login_state.clone(), m.last_login_ok_at >= started_at)
                };
                let m = st.member_mut(m_idx);
                m.last_login_check_at = now_ms();
                if state_now == "logging_in" || raced {
                    let online_now = m.login_state == "online";
                    return json!({"online": online_now, "racedLogin": true});
                }
                m.login_state = "online".to_string();
                m.login_error = None;
                m.login_notify_episode = false;
                m.auto_login_blocked_until = 0;
                m.last_login_online_at = now_ms();
                router.log(&format!("login-check {member_id} online"));
                json!({"online": true})
            } else if ok && online == Some(false) {
                let msg = login_reason_message(&reason);
                let blocked;
                {
                    let mut st = router.state.lock().unwrap();
                    let now = now_ms();
                    let m = st.member_mut(m_idx);
                    m.last_login_check_at = now;
                    blocked = now < m.auto_login_blocked_until;
                    if !blocked || m.login_error.is_none() { m.login_error = Some(msg.clone()); }
                    m.login_state = "offline".to_string();
                }
                router.log(&format!("login-check {member_id} offline ({})", if reason.is_empty() { "unknown" } else { &reason }));
                let okr = try_relogin(router.clone(), m_idx, false).await;
                if !okr {
                    let mut st = router.state.lock().unwrap();
                    let m = st.member_mut(m_idx);
                    if m.login_state == "offline" {
                        m.login_state = "login_failed".to_string();
                        if m.login_error.is_none() { m.login_error = Some(msg); }
                    }
                }
                let online_now = { let st = router.state.lock().unwrap(); st.member(m_idx).login_state == "online" };
                json!({"online": online_now, "offline": true})
            } else {
                let err_text = error.chars().take(120).collect::<String>();
                let mut st = router.state.lock().unwrap();
                let m = st.member_mut(m_idx);
                m.last_login_check_at = now_ms();
                m.login_state = "unknown".to_string();
                m.login_error = Some(format!("登录巡检失败：{}", if error.is_empty() { "未知错误" } else { &err_text }));
                router.log(&format!("login-check {member_id} error: {}", if error.is_empty() { "unknown" } else { &err_text }));
                json!({"online": null, "error": if error.is_empty() { "未知错误".to_string() } else { error }})
            }
        }
    };
    {
        let mut st = router.state.lock().unwrap();
        st.member_mut(m_idx).login_checking = false;
    }
    result
}

pub fn schedule_login_check(router: &Router, delay_ms: i64) {
    if !router.cfg.login_check_enabled { return; }
    let has_login = { let st = router.state.lock().unwrap(); !login_members(&st).is_empty() };
    if !has_login { router.next_login_check_at.store(0, Ordering::Relaxed); return; }
    router.next_login_check_at.store(now_ms() + delay_ms.max(1_000), Ordering::Relaxed);
}

/// Start an all-account login check; returns immediately (202 semantics).
pub fn start_login_check_all(router: Arc<Router>, manual: bool) -> Value {
    let targets = { let st = router.state.lock().unwrap(); login_members(&st) };
    let member_ids: Vec<String> = targets.iter().map(|(_, _, id)| id.clone()).collect();
    if targets.is_empty() {
        return json!({"accepted": true, "alreadyRunning": false, "memberIds": member_ids});
    }
    if router.checking_all.swap(true, Ordering::SeqCst) {
        return json!({"accepted": true, "alreadyRunning": true, "memberIds": member_ids});
    }
    router.next_login_check_at.store(0, Ordering::Relaxed);
    let r = router.clone();
    tokio::spawn(async move {
        let t0 = now_ms();
        r.log(&format!("login-check all start ({} accounts{})", targets.len(), if manual { ", manual" } else { "" }));
        let mut jobs = Vec::new();
        for (pi, mi, _id) in targets.clone() {
            let rr = r.clone();
            jobs.push(async move { check_login_one(rr, (pi, mi)).await; });
        }
        futures_util::future::join_all(jobs).await;
        let (online, bad) = {
            let st = r.state.lock().unwrap();
            let online = targets.iter().filter(|(pi, mi, _)| st.member((*pi, *mi)).login_state == "online").count();
            let bad: Vec<String> = targets.iter().filter_map(|(pi, mi, _)| {
                let m = st.member((*pi, *mi));
                if m.login_state != "online" { Some(format!("{}={}", m.cfg.id, m.login_state)) } else { None }
            }).collect();
            (online, bad)
        };
        let bad_suffix = if bad.is_empty() { String::new() } else { format!(", {}", bad.join(",")) };
        r.log(&format!("login-check all done in {}ms: {}/{} online{}", now_ms() - t0, online, targets.len(), bad_suffix));
        r.checking_all.store(false, Ordering::SeqCst);
        schedule_login_check(&r, r.cfg.login_check_ms);
    });
    json!({"accepted": true, "alreadyRunning": false, "memberIds": member_ids})
}

pub fn accounts_snapshot_unused(_: &State) {}

pub fn _fmt(ms: i64) -> String { fmt_duration(ms) }
pub fn _iso(ms: i64) -> Option<String> { iso_of(ms) }
pub fn _label(st: &State, idx: (usize, usize)) -> String { member_label(st, idx) }
