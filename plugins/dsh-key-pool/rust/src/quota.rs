//! Quota/balance polling: opencode-go usage API, OpenDesign/SenseNova via browser CDP, agy CLI.

use std::collections::HashMap;
use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use tokio_tungstenite::tungstenite::Message;

use crate::engine::{CookieCache, Member, Router};
use crate::text::{clamp_pct, now_ms};

#[derive(Debug, Clone)]
pub enum UsageErr {
    Unavailable(String),
    Error(String),
}

impl UsageErr {
    pub fn message(&self) -> String {
        match self { UsageErr::Unavailable(m) | UsageErr::Error(m) => m.clone() }
    }
    pub fn is_unavailable(&self) -> bool { matches!(self, UsageErr::Unavailable(_)) }
}

fn num(v: Option<&Value>) -> Option<f64> {
    match v {
        Some(Value::Number(n)) => n.as_f64().filter(|x| x.is_finite()),
        Some(Value::String(s)) => s.parse::<f64>().ok().filter(|x| x.is_finite()),
        _ => None,
    }
}

pub fn usage_from_opencode(data: &Value, now: i64) -> Value {
    let u = data.get("usage").unwrap_or(data);
    let labels = [("rolling", "5 小时"), ("weekly", "本周"), ("monthly", "本月")];
    let mut windows = Vec::new();
    for (key, label) in labels {
        let Some(w) = u.get(key).filter(|w| w.is_object()) else { continue; };
        windows.push(json!({
            "key": key,
            "label": label,
            "usedPct": clamp_pct(num(w.get("percent"))),
            "resetsAt": w.get("resetsAt").or_else(|| w.get("resets_at")).filter(|v| !v.is_null()).cloned(),
            "status": w.get("status").filter(|v| !v.is_null()).cloned(),
        }));
    }
    if windows.is_empty() {
        return json!({"kind": "opencode-go", "status": "error", "at": now, "message": "响应里没有额度窗口"});
    }
    json!({"kind": "opencode-go", "status": "ok", "at": now, "plan": "Go", "windows": windows})
}

pub fn usage_from_open_design(data: &Value, now: i64) -> Value {
    let mut windows = Vec::new();
    if let Some(arr) = data.get("designPlanWindows").and_then(|w| w.as_array()) {
        for w in arr {
            let limit = num(w.get("limitCredits"));
            let remaining = num(w.get("remainingCredits"));
            let used_pct = match (limit, remaining) {
                (Some(l), Some(r)) if l > 0.0 => clamp_pct(Some((l - r) / l * 100.0)),
                _ => None,
            };
            let kind = w.get("kind").and_then(|k| k.as_str()).unwrap_or("window");
            let label = match kind { "5h" => "5 小时".to_string(), "7d" => "7 天".to_string(), other => other.to_string() };
            windows.push(json!({
                "key": w.get("kind").cloned().unwrap_or_else(|| json!("window")),
                "label": label,
                "usedPct": used_pct,
                "remaining": remaining,
                "limit": limit,
                "unit": "credits",
                "resetsAt": w.get("resetsAt").or_else(|| w.get("resets_at")).filter(|v| !v.is_null()).cloned(),
            }));
        }
    }
    let balance_usd = num(data.get("wallet").and_then(|w| w.get("balanceUsd")));
    let balance = balance_usd.map(|b| json!({"amount": b, "currency": "USD", "label": "钱包"}));
    if windows.is_empty() && balance.is_none() {
        return json!({"kind": "opendesign", "status": "error", "at": now, "message": "响应里没有额度窗口"});
    }
    let tier = data.get("plan").and_then(|p| p.get("tier")).and_then(|t| t.as_str()).map(|s| s.to_uppercase());
    json!({"kind": "opendesign", "status": "ok", "at": now, "plan": tier, "windows": windows, "balance": balance})
}

pub fn usage_from_sensenova(data: &Value, now: i64) -> Value {
    let mut windows = Vec::new();
    let pools = data.get("pools").and_then(|p| p.as_array())
        .or_else(|| data.get("data").and_then(|d| d.get("pools")).and_then(|p| p.as_array()));
    if let Some(pools) = pools {
        for p in pools {
            let pt = p.get("pool_type").and_then(|x| x.as_str());
            let name = p.get("name").and_then(|x| x.as_str()).map(|s| s.to_string()).unwrap_or_else(|| match pt {
                Some("default") => "通用积分池".to_string(),
                Some("dedicated") => "专属积分池".to_string(),
                _ => "积分池".to_string(),
            });
            let push_window = |windows: &mut Vec<Value>, label: &str, w: &Value| {
                let remaining = num(w.get("remaining")).or_else(|| num(w.get("remaining_credits"))).or_else(|| num(w.get("credits_remaining")));
                let limit = num(w.get("limit")).or_else(|| num(w.get("total"))).or_else(|| num(w.get("credits_limit")));
                let used_pct = match (remaining, limit) {
                    (Some(r), Some(l)) if l > 0.0 => clamp_pct(Some((l - r) / l * 100.0)),
                    _ => None,
                };
                let full_label = if label.is_empty() { name.clone() } else { format!("{name} · {label}") };
                windows.push(json!({
                    "key": format!("{name}:{label}"),
                    "label": full_label,
                    "poolType": p.get("pool_type").filter(|v| !v.is_null()).cloned(),
                    "usedPct": used_pct,
                    "remaining": remaining,
                    "limit": limit,
                    "unit": "积分",
                    "resetsAt": w.get("resets_at").or_else(|| w.get("reset_at")).or_else(|| w.get("resetsAt")).filter(|v| !v.is_null()).cloned(),
                }));
            };
            let w5 = p.get("window_5h").or_else(|| p.get("window5h")).or_else(|| p.get("window_5_h"));
            let w7 = p.get("window_7d").or_else(|| p.get("window7d")).or_else(|| p.get("window_7_d"));
            if let Some(w) = w5 { push_window(&mut windows, "5 小时", w); }
            if let Some(w) = w7 { push_window(&mut windows, "7 天", w); }
            if w5.is_none() && w7.is_none() && (p.get("remaining").map(|v| !v.is_null()).unwrap_or(false) || p.get("limit").map(|v| !v.is_null()).unwrap_or(false)) {
                push_window(&mut windows, "", p);
            }
        }
    }
    if windows.is_empty() {
        return json!({"kind": "sensenova", "status": "error", "at": now, "message": "响应里没有积分池窗口"});
    }
    json!({"kind": "sensenova", "status": "ok", "at": now, "windows": windows})
}

pub fn usage_from_agy(data: &Value, now: i64) -> Value {
    let groups = data.get("command").and_then(|c| c.get("data")).and_then(|d| d.get("groups"))
        .or_else(|| data.get("groups")).and_then(|g| g.as_array()).cloned().unwrap_or_default();
    let group_label = |name: &str| -> String {
        let s = name.trim();
        let low = s.to_lowercase();
        if low.starts_with("gemini") { return "Gemini".to_string(); }
        if low.contains("claude") && low.contains("gpt") { return "Claude / GPT".to_string(); }
        let trimmed = s.trim_end_matches(" models").trim_end_matches(" model").trim();
        if trimmed.is_empty() { "Antigravity".to_string() } else { trimmed.to_string() }
    };
    let window_label = |w: &str| -> String {
        match w { "weekly" => "本周".to_string(), "5h" => "5 小时".to_string(), other => if other.is_empty() { "窗口".to_string() } else { other.to_string() } }
    };
    let mut windows = Vec::new();
    for g in &groups {
        let Some(buckets) = g.get("buckets").and_then(|b| b.as_array()) else { continue; };
        let gname = g.get("name").and_then(|n| n.as_str()).unwrap_or("agy");
        for b in buckets {
            let frac = num(b.get("remaining_fraction"));
            let used = frac.map(|f| clamp_pct(Some((1.0 - f) * 100.0)).unwrap_or(0.0));
            let w = b.get("window").and_then(|w| w.as_str()).unwrap_or("");
            let fallback_win = if w.is_empty() { windows.len().to_string() } else { w.to_string() };
            let key = b.get("id").and_then(|i| i.as_str()).map(|s| s.to_string())
                .unwrap_or_else(|| format!("{}:{}", gname, fallback_win));
            windows.push(json!({
                "key": key,
                "label": format!("{} · {}", group_label(gname), window_label(w)),
                "usedPct": used,
                "resetsAt": b.get("reset_time").filter(|v| !v.is_null()).cloned(),
            }));
        }
    }
    if windows.is_empty() {
        return json!({"kind": "agy-cli", "status": "error", "at": now, "message": "agy usage 响应里没有额度窗口"});
    }
    json!({"kind": "agy-cli", "status": "ok", "at": now, "windows": windows})
}

async fn get_json(router: &Router, url: &str, headers: Vec<(&str, String)>, timeout_ms: u64) -> (u16, String, String, Option<Value>) {
    let mut req = router.upstream.get(url);
    for (k, v) in headers { req = req.header(k, v); }
    let res = match tokio::time::timeout(Duration::from_millis(timeout_ms), req.send()).await {
        Ok(Ok(r)) => r,
        Ok(Err(e)) => return (0, String::new(), format!("{e}"), None),
        Err(_) => return (0, String::new(), "timeout".to_string(), None),
    };
    let status = res.status().as_u16();
    let final_url = res.url().to_string();
    let text = res.text().await.unwrap_or_default();
    let data = serde_json::from_str::<Value>(&text).ok();
    (status, final_url, text, data)
}

struct CdpClient {
    ws: tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>,
    seq: u64,
}

impl CdpClient {
    async fn send(&mut self, method: &str, params: Value, session_id: Option<&str>) -> Result<Value, String> {
        self.seq += 1;
        let id = self.seq;
        let msg = match session_id {
            Some(sid) => json!({"id": id, "method": method, "params": params, "sessionId": sid}),
            None => json!({"id": id, "method": method, "params": params}),
        };
        self.ws.send(Message::Text(msg.to_string().into())).await.map_err(|e| format!("{e}"))?;
        let deadline = tokio::time::Instant::now() + Duration::from_millis(8_000);
        loop {
            let next = tokio::time::timeout_at(deadline, self.ws.next()).await.map_err(|_| format!("CDP {method} 超时"))?;
            let Some(item) = next else { return Err("浏览器调试连接已关闭".to_string()); };
            let msg = item.map_err(|_| "浏览器调试连接已关闭".to_string())?;
            let text = match msg { Message::Text(t) => t.to_string(), Message::Binary(b) => String::from_utf8_lossy(&b).to_string(), Message::Close(_) => return Err("浏览器调试连接已关闭".to_string()), _ => continue };
            let Ok(parsed) = serde_json::from_str::<Value>(&text) else { continue; };
            if parsed.get("id").and_then(|v| v.as_u64()) != Some(id) { continue; }
            if let Some(err) = parsed.get("error") {
                return Err(err.get("message").and_then(|m| m.as_str()).unwrap_or("CDP 调用失败").to_string());
            }
            return Ok(parsed.get("result").cloned().unwrap_or(Value::Null));
        }
    }
    async fn close(&mut self) {
        let _ = self.ws.close(None).await;
    }
}

async fn open_browser_cdp(router: &Router, port: u16) -> Result<CdpClient, UsageErr> {
    let url = format!("http://127.0.0.1:{port}/json/version");
    let res = match tokio::time::timeout(Duration::from_millis(3000), router.local.get(&url).send()).await {
        Ok(Ok(r)) => r,
        _ => return Err(UsageErr::Unavailable(format!("连不上浏览器调试端口 {port}（登录浏览器未启动？systemctl --user status dsh-login-*）"))),
    };
    if !res.status().is_success() {
        return Err(UsageErr::Unavailable(format!("浏览器调试端口 {port} 返回 HTTP {}", res.status().as_u16())));
    }
    let data: Value = res.json().await.unwrap_or(Value::Null);
    let ws_url = data.get("webSocketDebuggerUrl").and_then(|v| v.as_str()).unwrap_or("").to_string();
    if ws_url.is_empty() {
        return Err(UsageErr::Unavailable(format!("浏览器调试端口 {port} 没返回 WebSocket 地址")));
    }
    let connect = tokio::time::timeout(Duration::from_millis(5000), tokio_tungstenite::connect_async(&ws_url)).await;
    match connect {
        Ok(Ok((ws, _))) => Ok(CdpClient { ws, seq: 0 }),
        _ => Err(UsageErr::Unavailable(format!("连不上浏览器调试端口 {port}"))),
    }
}

async fn read_cdp_cookies(router: &Router, port: u16) -> Result<Vec<Value>, UsageErr> {
    let mut cdp = open_browser_cdp(router, port).await?;
    let result = cdp.send("Storage.getCookies", json!({}), None).await;
    cdp.close().await;
    let result = result.map_err(UsageErr::Unavailable)?;
    Ok(result.get("cookies").and_then(|c| c.as_array()).cloned().unwrap_or_default())
}

async fn read_cdp_local_storage_value(router: &Router, origin: &str, probe_url: &str, key: &str, port: u16) -> Result<String, UsageErr> {
    let mut cdp = open_browser_cdp(router, port).await?;
    let mut created_id: Option<String> = None;
    let out = async {
        let targets = cdp.send("Target.getTargets", json!({}), None).await?;
        let existing = targets.get("targetInfos").and_then(|t| t.as_array())
            .and_then(|arr| arr.iter().find(|t| {
                t.get("type").and_then(|x| x.as_str()) == Some("page")
                    && t.get("url").and_then(|u| u.as_str()).map(|u| u.starts_with(&format!("{origin}/"))).unwrap_or(false)
            }))
            .and_then(|t| t.get("targetId")).and_then(|x| x.as_str()).map(|s| s.to_string());
        let target_id = match existing {
            Some(id) => id,
            None => {
                let created = cdp.send("Target.createTarget", json!({"url": "about:blank", "background": true}), None).await?;
                let id = created.get("targetId").and_then(|x| x.as_str()).unwrap_or("").to_string();
                created_id = Some(id.clone());
                id
            }
        };
        let attached = cdp.send("Target.attachToTarget", json!({"targetId": target_id, "flatten": true}), None).await?;
        let session_id = attached.get("sessionId").and_then(|x| x.as_str()).unwrap_or("").to_string();
        if created_id.is_some() {
            let _ = cdp.send("Page.enable", json!({}), Some(&session_id)).await;
            let _ = cdp.send("Page.navigate", json!({"url": probe_url}), Some(&session_id)).await;
            let deadline = tokio::time::Instant::now() + Duration::from_millis(5000);
            let mut reached = false;
            while tokio::time::Instant::now() < deadline {
                tokio::time::sleep(Duration::from_millis(150)).await;
                if let Ok(loc) = cdp.send("Runtime.evaluate", json!({"expression": "location.origin", "returnByValue": true}), Some(&session_id)).await {
                    if loc.pointer("/result/value").and_then(|v| v.as_str()) == Some(origin) { reached = true; break; }
                }
            }
            if !reached { return Err(format!("读浏览器 localStorage 失败：页面未打开 {origin}")); }
        }
        let expr = format!("localStorage.getItem({})", serde_json::to_string(key).unwrap_or_else(|_| "\"\"".to_string()));
        let r = cdp.send("Runtime.evaluate", json!({"expression": expr, "returnByValue": true}), Some(&session_id)).await?;
        let val = r.pointer("/result/value").and_then(|v| v.as_str()).unwrap_or("").to_string();
        Ok::<String, String>(val)
    }.await;
    if let Some(id) = created_id {
        let _ = cdp.send("Target.closeTarget", json!({"targetId": id}), None).await;
    }
    cdp.close().await;
    out.map_err(UsageErr::Unavailable)
}

fn cookie_header_for(cookies: &[Value], host: &str) -> String {
    let now = now_ms() as f64 / 1000.0;
    cookies.iter().filter(|c| {
        let d_raw = c.get("domain").and_then(|x| x.as_str()).unwrap_or("");
        let d = d_raw.trim_start_matches('.');
        let host_ok = host == d || host.ends_with(&format!(".{d}"));
        let session = c.get("session").and_then(|x| x.as_bool()).unwrap_or(false);
        let expires = c.get("expires").and_then(|x| x.as_f64()).unwrap_or(0.0);
        let live = session || expires <= 0.0 || expires > now;
        host_ok && live && !d.is_empty()
    }).map(|c| format!("{}={}", c.get("name").and_then(|x| x.as_str()).unwrap_or(""), c.get("value").and_then(|x| x.as_str()).unwrap_or(""))).collect::<Vec<_>>().join("; ")
}

async fn browser_cookies(router: &Router, port: u16, force: bool) -> Result<Vec<Value>, UsageErr> {
    let now = now_ms();
    if !force {
        let cache = router.cookie_cache.lock().unwrap().get(&port).cloned();
        if let Some(c) = cache {
            if now - c.at < 60_000 {
                if let Some(e) = c.error { return Err(UsageErr::Unavailable(e)); }
                return Ok(c.cookies);
            }
        }
    }
    match read_cdp_cookies(router, port).await {
        Ok(cookies) => {
            router.cookie_cache.lock().unwrap().insert(port, CookieCache { at: now_ms(), cookies: cookies.clone(), error: None });
            Ok(cookies)
        }
        Err(e) => {
            router.cookie_cache.lock().unwrap().insert(port, CookieCache { at: now_ms(), cookies: Vec::new(), error: Some(e.message()) });
            Err(e)
        }
    }
}

async fn read_opencode_usage(router: &Router, m: &Member) -> Result<Value, UsageErr> {
    let base = m.cfg.base_url.clone().unwrap_or_default();
    let trimmed = base.trim_end_matches('/');
    let url = m.cfg.usage_url.clone().unwrap_or_else(|| {
        let stripped = trimmed.strip_suffix("/openai/v1").unwrap_or(trimmed);
        format!("{stripped}/v1/usage")
    });
    let mut last_err = UsageErr::Error("usage failed".to_string());
    for i in 0..3 {
        let key = m.key.clone().unwrap_or_default();
        let (status, _url, text, data) = get_json(router, &url, vec![("authorization", format!("Bearer {key}")), ("accept", "application/json".to_string())], 15_000).await;
        if status == 200 && data.is_some() {
            return Ok(usage_from_opencode(data.as_ref().unwrap(), now_ms()));
        }
        let no_retry = status != 0;
        last_err = UsageErr::Error(format!("usage {status} {}", text.chars().take(100).collect::<String>()));
        if no_retry || i == 2 { break; }
        tokio::time::sleep(Duration::from_millis(500 * (i as u64 + 1))).await;
    }
    Err(last_err)
}

async fn open_design_workspace_for(router: &Router, m: &Member, jar: &str, force: bool) -> Result<(String, Option<(String, i64)>), UsageErr> {
    if let Some(ws) = m.cfg.workspace_id.clone() { return Ok((ws, m.workspace_cache.clone())); }
    if !force {
        if let Some((id, at)) = &m.workspace_cache {
            if now_ms() - *at < 600_000 { return Ok((id.clone(), m.workspace_cache.clone())); }
        }
    }
    let api = "https://amr-api.open-design.ai";
    let headers = vec![("cookie", jar.to_string()), ("accept", "application/json".to_string()), ("origin", "https://open-design.ai".to_string())];
    let (status, _, text, data) = get_json(router, &format!("{api}/api/v1/workspaces"), headers.clone(), 15_000).await;
    if status == 401 || status == 403 { return Err(UsageErr::Unavailable("OpenDesign 登录态失效，请在浏览器重新登录".to_string())); }
    if !(200..300).contains(&status) { return Err(UsageErr::Error(format!("workspaces {status} {}", text.chars().take(80).collect::<String>()))); }
    let items = data.as_ref().and_then(|d| d.get("items")).and_then(|i| i.as_array()).cloned().unwrap_or_default();
    for w in items {
        let Some(wid) = w.get("workspaceId").and_then(|x| x.as_str()) else { continue; };
        let (ks, _, _kt, kd) = get_json(router, &format!("{api}/api/v1/workspaces/{}/runtime-api-keys", urlencode(wid)), headers.clone(), 15_000).await;
        if !(200..300).contains(&ks) { continue; }
        let keys = kd.and_then(|d| d.get("keys").cloned()).and_then(|k| k.as_array().cloned()).unwrap_or_default();
        let mkey = m.key.clone().unwrap_or_default();
        let hit = keys.iter().any(|k| {
            let prefix = k.get("keyPrefix").and_then(|x| x.as_str()).unwrap_or("");
            !prefix.is_empty() && !mkey.is_empty() && mkey.starts_with(prefix)
        });
        if hit { return Ok((wid.to_string(), Some((wid.to_string(), now_ms())))); }
    }
    Err(UsageErr::Unavailable("浏览器登录的 OpenDesign 账号里没有匹配这把 key 的订阅（属于其他账号时需登录那个账号一次）".to_string()))
}

fn urlencode(s: &str) -> String {
    s.chars().map(|c| match c {
        'A'..='Z' | 'a'..='z' | '0'..='9' | '-' | '_' | '.' | '~' => c.to_string(),
        other => format!("%{:02X}", other as u32 & 0xff),
    }).collect()
}

async fn read_open_design_usage(router: &Router, m: &Member) -> Result<(Value, Option<(String, i64)>), UsageErr> {
    let api = "https://amr-api.open-design.ai";
    if let Some(l) = &m.cfg.login {
        if l.kind == "opendesign-google" && m.login_email(&router.creds).unwrap_or_default().trim().is_empty() {
            return Err(UsageErr::Unavailable("OpenDesign 账号尚未配置登录凭据（需要该 key 所属账号的 Google 登录）".to_string()));
        }
    }
    let port = m.cfg.browser_port.unwrap_or(router.cfg.browser_cdp_port);
    let mut cookies = browser_cookies(router, port, false).await?;
    let mut jar = cookie_header_for(&cookies, "amr-api.open-design.ai");
    if jar.is_empty() { return Err(UsageErr::Unavailable("浏览器没有 OpenDesign 登录态".to_string())); }
    let (mut ws_id, mut ws_cache) = open_design_workspace_for(router, m, &jar, false).await?;
    let header = |jar: &str| vec![("cookie", jar.to_string()), ("accept", "application/json".to_string()), ("origin", "https://open-design.ai".to_string())];
    let mut r = get_json(router, &format!("{api}/api/v1/workspaces/{}/billing/snapshot", urlencode(&ws_id)), header(&jar), 15_000).await;
    if r.0 == 401 || r.0 == 403 {
        router.cookie_cache.lock().unwrap().remove(&port);
        ws_cache = None;
        cookies = browser_cookies(router, port, true).await?;
        jar = cookie_header_for(&cookies, "amr-api.open-design.ai");
        if jar.is_empty() { return Err(UsageErr::Unavailable("浏览器没有 OpenDesign 登录态".to_string())); }
        let (id, cache) = open_design_workspace_for(router, m, &jar, true).await?;
        ws_id = id;
        ws_cache = cache;
        r = get_json(router, &format!("{api}/api/v1/workspaces/{}/billing/snapshot", urlencode(&ws_id)), header(&jar), 15_000).await;
        if r.0 == 401 || r.0 == 403 { return Err(UsageErr::Unavailable("OpenDesign 登录态失效，请在浏览器重新登录".to_string())); }
    }
    if !(200..300).contains(&r.0) || r.3.is_none() {
        return Err(UsageErr::Error(format!("billing/snapshot {} {}", r.0, r.2.chars().take(100).collect::<String>())));
    }
    Ok((usage_from_open_design(r.3.as_ref().unwrap(), now_ms()), ws_cache))
}

async fn read_sensenova_usage(router: &Router, m: &Member) -> Result<Value, UsageErr> {
    let port = m.cfg.browser_port.unwrap_or(router.cfg.browser_cdp_port);
    let token = read_cdp_local_storage_value(router, "https://platform.sensenova.cn", "https://platform.sensenova.cn/robots.txt", "access_token", port).await?;
    let mut cookie = String::new();
    if token.is_empty() {
        let cookies = browser_cookies(router, port, false).await?;
        cookie = cookie_header_for(&cookies, "platform.sensenova.cn");
    }
    if token.is_empty() && cookie.is_empty() {
        return Err(UsageErr::Unavailable("浏览器未登录 SenseNova（在 platform.sensenova.cn 登录一次即可）".to_string()));
    }
    let mut headers = vec![
        ("accept", "application/json".to_string()),
        ("origin", "https://platform.sensenova.cn".to_string()),
        ("referer", "https://platform.sensenova.cn/".to_string()),
    ];
    if !token.is_empty() { headers.push(("authorization", format!("Bearer {token}"))); }
    if !cookie.is_empty() { headers.push(("cookie", cookie)); }
    let (status, url, text, data) = get_json(router, "https://platform.sensenova.cn/lite/console/v1/tokenplan/pool-usage", headers, 15_000).await;
    if status == 401 || status == 403 || url.contains("/login") {
        router.cookie_cache.lock().unwrap().remove(&port);
        return Err(UsageErr::Unavailable(if !token.is_empty() { "SenseNova 登录态已失效（在浏览器重新登录一次）" } else { "浏览器未登录 SenseNova（在 platform.sensenova.cn 登录一次即可）" }.to_string()));
    }
    if !(200..300).contains(&status) || data.is_none() {
        if text.to_lowercase().contains("<html") {
            return Err(UsageErr::Unavailable("浏览器未登录 SenseNova（在 platform.sensenova.cn 登录一次即可）".to_string()));
        }
        return Err(UsageErr::Error(format!("pool-usage {status} {}", text.chars().take(100).collect::<String>())));
    }
    Ok(usage_from_sensenova(data.as_ref().unwrap(), now_ms()))
}

async fn read_agy_usage(router: &Router) -> Result<Value, UsageErr> {
    let bin = &router.paths.agy_bin;
    let fut = tokio::process::Command::new(bin).args(["usage", "--json"]).output();
    let out = match tokio::time::timeout(Duration::from_millis(45_000), fut).await {
        Ok(Ok(o)) => o,
        Ok(Err(e)) => return Err(UsageErr::Unavailable(format!("agy CLI 读取失败：{}", e.to_string().chars().take(180).collect::<String>()))),
        Err(_) => return Err(UsageErr::Unavailable("agy CLI 读取失败：timeout".to_string())),
    };
    if !out.status.success() {
        let detail = String::from_utf8_lossy(&out.stderr).trim().lines().last().unwrap_or("未知错误").to_string();
        return Err(UsageErr::Unavailable(format!("agy CLI 读取失败：{}", detail.chars().take(180).collect::<String>())));
    }
    let stdout = String::from_utf8_lossy(&out.stdout).trim().to_string();
    let data: Value = serde_json::from_str(&stdout).map_err(|_| UsageErr::Unavailable(format!("agy usage 输出不是 JSON：{}", stdout.chars().take(120).collect::<String>())))?;
    if let Some(st) = data.get("status").and_then(|s| s.as_str()) {
        if st != "SUCCESS" { return Err(UsageErr::Unavailable(format!("agy CLI 未登录或额度读取失败（{st}）"))); }
    }
    if data.pointer("/command/data/groups").is_none() {
        return Err(UsageErr::Unavailable("agy usage 响应里没有额度分组".to_string()));
    }
    Ok(usage_from_agy(&data, now_ms()))
}

/// Read the openai-codex OAuth payload (access/accountId/expires) from the DSH credentials YAML.
fn read_codex_credentials(path: &std::path::Path) -> Option<(String, String, i64)> {
    let content = std::fs::read_to_string(path).ok()?;
    let (mut in_record, mut record_indent) = (false, 0usize);
    let (mut in_payload, mut payload_indent) = (false, 0usize);
    let (mut access, mut account_id, mut expires) = (String::new(), String::new(), 0i64);
    for raw in content.lines() {
        let trimmed = raw.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') { continue; }
        let indent = raw.len() - raw.trim_start().len();
        if !in_record {
            if trimmed.starts_with("llm-pi-ai/openai-codex:") { in_record = true; record_indent = indent; }
            continue;
        }
        if indent <= record_indent { break; }
        if !in_payload {
            if trimmed == "payload:" { in_payload = true; payload_indent = indent; }
            continue;
        }
        if indent <= payload_indent { in_payload = false; continue; }
        let unquote = |v: &str| v.trim().trim_matches('"').trim_matches('\'').to_string();
        if let Some(v) = trimmed.strip_prefix("access:") { access = unquote(v); }
        else if let Some(v) = trimmed.strip_prefix("accountId:") { account_id = unquote(v); }
        else if let Some(v) = trimmed.strip_prefix("expires:") { expires = unquote(v).parse().unwrap_or(0); }
    }
    if access.is_empty() { None } else { Some((access, account_id, expires)) }
}

pub fn usage_from_chatgpt(data: &Value, now: i64) -> Value {
    let window_label = |secs: i64| -> String {
        if secs > 0 && secs % 86_400 == 0 { format!("{} 天", secs / 86_400) }
        else if secs > 0 && secs % 3_600 == 0 { format!("{} 小时", secs / 3_600) }
        else if secs > 0 { format!("{} 分钟", (secs / 60).max(1)) }
        else { "窗口".to_string() }
    };
    let mut windows = Vec::new();
    if let Some(rl) = data.get("rate_limit") {
        for (key, fallback) in [("primary_window", "主窗口"), ("secondary_window", "次窗口")] {
            let Some(w) = rl.get(key).filter(|w| w.is_object()) else { continue; };
            let secs = num(w.get("limit_window_seconds")).unwrap_or(0.0) as i64;
            windows.push(json!({
                "key": key,
                "label": if secs > 0 { window_label(secs) } else { fallback.to_string() },
                "usedPct": clamp_pct(num(w.get("used_percent"))),
                "resetsAt": w.get("reset_at").filter(|v| !v.is_null()).cloned(),
            }));
        }
    }
    if windows.is_empty() {
        return json!({"kind": "chatgpt-codex", "status": "error", "at": now, "message": "响应里没有额度窗口"});
    }
    let plan = data.get("plan_type").and_then(|p| p.as_str()).filter(|s| !s.is_empty()).map(|s| s.to_string());
    let balance = data.get("credits").and_then(|c| {
        let has = c.get("has_credits").and_then(|b| b.as_bool()).unwrap_or(false);
        match (has, num(c.get("balance"))) {
            (true, Some(a)) => Some(json!({"amount": a, "currency": "USD", "label": "Credits"})),
            _ => None,
        }
    });
    json!({"kind": "chatgpt-codex", "status": "ok", "at": now, "plan": plan, "windows": windows, "balance": balance})
}

async fn read_chatgpt_usage(router: &Router) -> Result<Value, UsageErr> {
    let Some((access, account_id, expires)) = read_codex_credentials(&router.paths.credentials_path) else {
        return Err(UsageErr::Unavailable("未找到 ChatGPT Codex 登录凭据（在 DSH 里登录 openai-codex 一次）".to_string()));
    };
    if expires > 0 && expires < now_ms() {
        return Err(UsageErr::Unavailable("ChatGPT 登录态已过期（在 DSH 里用一次 openai-codex 刷新）".to_string()));
    }
    let headers = vec![
        ("authorization", format!("Bearer {access}")),
        ("chatgpt-account-id", account_id),
        ("accept", "application/json".to_string()),
        ("user-agent", "codex-cli/0.0.0".to_string()),
    ];
    let (status, _url, text, data) = get_json(router, "https://chatgpt.com/backend-api/wham/usage", headers, 15_000).await;
    if status == 401 || status == 403 {
        return Err(UsageErr::Unavailable("ChatGPT 登录态已过期（在 DSH 里用一次 openai-codex 刷新）".to_string()));
    }
    if !(200..300).contains(&status) || data.is_none() {
        return Err(UsageErr::Error(format!("wham/usage {status} {}", text.chars().take(100).collect::<String>())));
    }
    Ok(usage_from_chatgpt(data.as_ref().unwrap(), now_ms()))
}

pub async fn read_usage_for(router: &Router, m: &Member, kind: &str) -> Result<(Value, Option<(String, i64)>), UsageErr> {
    match kind {
        "opencode-go" => Ok((read_opencode_usage(router, m).await?, None)),
        "opendesign" => read_open_design_usage(router, m).await,
        "odedign" => Ok((Value::Null, None)),
        "agy-cli" => Ok((read_agy_usage(router).await?, None)),
        "sensenova" => Ok((read_sensenova_usage(router, m).await?, None)),
        "chatgpt-codex" => Ok((read_chatgpt_usage(router).await?, None)),
        _ => Ok((Value::Null, None)),
    }
}

/// Collect quota/balance for one member; never fails forwarding path.
pub async fn collect_usage(router: Arc<Router>, m_idx: (usize, usize)) {
    let (member, kind) = {
        let st = router.state.lock().unwrap();
        let m = st.member(m_idx);
        (m.clone(), m.usage_kind())
    };
    if kind == "none" { return; }
    let first = read_usage_for(&router, &member, kind).await;
    let mut final_res: Result<(Value, Option<(String, i64)>), UsageErr> = first;
    if let Err(e) = &final_res {
        if is_auth_failure(e) && member.cfg.login.as_ref().map(|l| !l.kind.is_empty() && l.kind != "none").unwrap_or(false) {
            if crate::login::try_relogin(router.clone(), m_idx, false).await {
                let m2 = { let st = router.state.lock().unwrap(); st.member(m_idx).clone() };
                final_res = read_usage_for(&router, &m2, kind).await;
            }
        }
    }
    let now = now_ms();
    let mut st = router.state.lock().unwrap();
    let Some(m) = st.pools.get_mut(m_idx.0).and_then(|p| p.members.get_mut(m_idx.1)) else { return; };
    match final_res {
        Ok((usage, ws_cache)) => {
            m.usage = Some(usage);
            if let Some(c) = ws_cache { m.workspace_cache = Some(c); }
            if m.login_enabled && m.login_state != "logging_in" && !m.login_checking {
                m.login_state = "online".to_string();
                m.login_error = None;
                m.login_notify_episode = false;
                m.auto_login_blocked_until = 0;
                m.last_login_online_at = now;
            } else if m.login_error.is_some() {
                m.login_error = None;
            }
        }
        Err(e) => {
            let suffix = match &m.login_error {
                Some(le) if !e.message().contains("自动重登失败") => format!("（自动重登失败：{le}）"),
                _ => String::new(),
            };
            let message: String = format!("{}{}", e.message(), suffix).chars().take(300).collect();
            m.usage = Some(json!({
                "kind": kind,
                "status": if e.is_unavailable() { "unavailable" } else { "error" },
                "at": now,
                "message": message,
            }));
        }
    }
}

pub fn is_auth_failure(e: &UsageErr) -> bool {
    if !e.is_unavailable() { return false; }
    let msg = e.message();
    msg.contains("登录态") || msg.contains("未登录") || msg.contains("没有匹配这把 key")
}

pub async fn usage_all(router: Arc<Router>) {
    if !router.cfg.usage_enabled { return; }
    let targets: Vec<(usize, usize)> = {
        let st = router.state.lock().unwrap();
        let mut out = Vec::new();
        for (pi, p) in st.pools.iter().enumerate() {
            for (mi, m) in p.members.iter().enumerate() {
                if (m.key.is_some() || m.cfg.usage_only) && m.usage_kind() != "none" { out.push((pi, mi)); }
            }
        }
        out
    };
    let mut futures = Vec::new();
    for idx in targets { let r = router.clone(); futures.push(async move { collect_usage(r, idx).await; }); }
    futures_util::future::join_all(futures).await;
    let (ok, bad, hard_err) = {
        let st = router.state.lock().unwrap();
        let mut ok = 0;
        let mut bad = Vec::new();
        let mut hard = false;
        for m in st.all_members() {
            if let Some(u) = &m.usage {
                let status = u.get("status").and_then(|s| s.as_str()).unwrap_or("");
                if status == "ok" { ok += 1; } else { bad.push(m.cfg.id.clone()); }
                if status == "error" { hard = true; }
            }
        }
        (ok, bad, hard)
    };
    let next = if hard_err { router.cfg.usage_poll_ms.min(60_000) } else { router.cfg.usage_poll_ms };
    router.next_usage_at.store(now_ms() + next, Ordering::Relaxed);
    let bad_suffix = if bad.is_empty() { String::new() } else { format!(", unavailable/error: {}", bad.join(",")) };
    router.log(&format!("usage done: {ok} ok{bad_suffix}"));
}

pub fn clear_cookie_cache_for(router: &Router, port: u16) {
    router.cookie_cache.lock().unwrap().remove(&port);
}

pub fn cookie_cache_clear_all(router: &Router) {
    router.cookie_cache.lock().unwrap().clear();
}

pub type _CookieMap = HashMap<u16, CookieCache>;
