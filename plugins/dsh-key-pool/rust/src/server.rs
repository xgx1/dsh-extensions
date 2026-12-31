//! HTTP server: routes, dashboard, streaming passthrough.

use std::pin::Pin;
use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::task::{Context, Poll};

use axum::body::Body;
use axum::extract::{Request, State};
use axum::response::Response;
use axum::routing::any;
use axum::Router as AxumRouter;
use bytes::Bytes;
use futures_util::Stream;
use serde_json::{json, Value};

use crate::dashboard::{usage_html, PAGE};
use crate::engine::{ReleaseGuard, Router};
use crate::image::image_payload_stats;
use crate::login::{is_relogin_running, start_login_check_all, try_relogin};
use crate::text::{fmt_duration, now_ms};
use crate::upstream::{forward, probe_all, record_chunk_billing, ReplyBody};
use crate::usage::UsageTap;

fn with_cors(mut resp: Response) -> Response {
    resp.headers_mut().insert("access-control-allow-origin", axum::http::HeaderValue::from_static("*"));
    resp
}

fn json_resp(status: u16, body: &Value) -> Response {
    with_cors(
        Response::builder()
            .status(status)
            .header("content-type", "application/json; charset=utf-8")
            .body(Body::from(serde_json::to_string(body).unwrap_or_else(|_| "{}".to_string())))
            .unwrap(),
    )
}

fn raw_resp(status: u16, headers: &[(String, String)], body: Body) -> Response {
    let mut b = Response::builder().status(status);
    for (k, v) in headers {
        if let (Ok(name), Ok(val)) = (axum::http::HeaderName::from_bytes(k.to_lowercase().as_bytes()), axum::http::HeaderValue::from_str(v)) {
            b = b.header(name, val);
        }
    }
    with_cors(b.body(body).unwrap())
}

fn err_resp(status: u16, message: &str) -> Response {
    json_resp(status, &json!({"error": {"message": message, "type": "auto_router_error", "code": status}}))
}

fn percent_decode(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out = Vec::new();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let Ok(v) = u8::from_str_radix(&s[i + 1..i + 3], 16) { out.push(v); i += 3; continue; }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).to_string()
}

fn query_param(query: &str, key: &str) -> Option<String> {
    for p in query.split('&') {
        let (k, v) = p.split_once('=').unwrap_or((p, ""));
        if k == key { return Some(percent_decode(v)); }
    }
    None
}

fn read_json_body(bytes: &[u8]) -> Result<Value, (u16, String)> {
    let raw = String::from_utf8_lossy(bytes);
    if raw.trim().is_empty() { return Ok(json!({})); }
    match serde_json::from_str::<Value>(&raw) {
        Ok(v) => {
            if v.is_object() { Ok(v) } else { Err((400, "请求体必须是 JSON 对象".to_string())) }
        }
        Err(_) => Err((400, "invalid json".to_string())),
    }
}

struct TapStream {
    inner: Pin<Box<dyn Stream<Item = Result<Bytes, reqwest::Error>> + Send>>,
    router: Arc<Router>,
    member_idx: (usize, usize),
    pool_id: String,
    member_id: String,
    member_model: String,
    tap: UsageTap,
    first_turn: bool,
    last_chunk_at: i64,
    release: Option<ReleaseGuard>,
    finished: bool,
}

impl TapStream {
    fn finish(&mut self, record: bool) {
        if self.finished { return; }
        self.finished = true;
        if let Some(used) = self.tap.finish() {
            if record && self.router.telemetry {
                let ctx = json!({
                    "poolId": self.pool_id, "memberId": self.member_id, "model": self.member_model,
                    "firstTurn": self.first_turn,
                });
                self.router.ledger.record_usage(&used, now_ms(), &ctx);
            }
            self.router.log(&format!(
                "usage {} in={} out={} cacheRead={} cacheWrite={}{}",
                self.member_id, used.input, used.output, used.cache_read, used.cache_write,
                if used.cache_reported { "" } else { " nocachefield" }
            ));
        }
        drop(self.release.take());
    }
}

impl Stream for TapStream {
    type Item = Result<Bytes, std::io::Error>;
    fn poll_next(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<Self::Item>> {
        let this = self.get_mut();
        match this.inner.as_mut().poll_next(cx) {
            Poll::Ready(Some(Ok(chunk))) => {
                this.last_chunk_at = now_ms();
                record_chunk_billing(&this.router, this.member_idx, &chunk);
                this.tap.push(&chunk);
                Poll::Ready(Some(Ok(chunk)))
            }
            Poll::Ready(Some(Err(e))) => {
                let code = e.to_string();
                {
                    let mut st = this.router.state.lock().unwrap();
                    st.note_net_error(this.member_idx, &code, now_ms());
                }
                this.router.mark_state_dirty();
                this.router.log(&format!("stream-error {}: {}", this.member_id, code.chars().take(200).collect::<String>()));
                this.finish(false);
                Poll::Ready(None)
            }
            Poll::Ready(None) => {
                this.finish(true);
                Poll::Ready(None)
            }
            Poll::Pending => Poll::Pending,
        }
    }
}

impl Drop for TapStream {
    fn drop(&mut self) {
        if self.finished { return; }
        let idle = now_ms() - self.last_chunk_at;
        self.finish(true);
        if idle >= self.router.cfg.abort_slow_ms {
            let cd = {
                let mut st = self.router.state.lock().unwrap();
                let cd = st.note_timeout(self.member_idx, &format!("stalled {}", fmt_duration(idle)), now_ms(), &self.router.cfg);
                let pruned = st.prune_pins_for_member(&self.member_id, now_ms(), true, self.router.cfg.pin_keep_cool_ms);
                (cd, pruned)
            };
            self.router.mark_state_dirty();
            if cd.1 { self.router.mark_pins_dirty(); }
            if self.router.telemetry {
                self.router.ledger.record_switch(&json!({"poolId": self.pool_id, "memberId": self.member_id, "model": self.member_model}), now_ms());
            }
            self.router.log(&format!("switch {} -> stream-stall cool {} ({})", self.member_id, fmt_duration(cd.0), fmt_duration(idle)));
        }
    }
}

pub async fn serve(router: Arc<Router>) -> std::io::Result<()> {
    let app = AxumRouter::new().fallback(any(handle)).with_state(router.clone());
    let addr = format!("{}:{}", router.cfg.host, router.cfg.port);
    let listener = tokio::net::TcpListener::bind(&addr).await?;
    {
        let st = router.state.lock().unwrap();
        let pools_str: Vec<String> = st.pools.iter().map(|p| format!("{}({})", p.id, p.members.len())).collect();
        let total = st.all_members().count();
        let keys = st.all_members().filter(|m| m.key.as_ref().map(|k| !k.is_empty()).unwrap_or(false)).count();
        let listening = format!("listening on http://{}:{} | pools={} | keys={}/{}", router.cfg.host, router.cfg.port, pools_str.join(","), keys, total);
        router.log(&listening);
    }
    let cancel = router.cancel.clone();
    axum::serve(listener, app).with_graceful_shutdown(async move { cancel.cancelled().await }).await
}

async fn handle(State(router): State<Arc<Router>>, req: Request) -> Response {
    let (parts, body) = req.into_parts();
    let method = parts.method.as_str().to_string();
    let path = parts.uri.path().to_string();
    let query = parts.uri.query().unwrap_or("").to_string();
    let headers = parts.headers.clone();
    let is_chat = method == "POST" && (path == "/chat/completions" || path.ends_with("/chat/completions"));
    let limit: usize = if is_chat { 128 * 1024 * 1024 } else { 64 * 1024 };
    let body_bytes = match axum::body::to_bytes(body, limit).await {
        Ok(b) => b,
        Err(_) => return err_resp(413, "请求体过大"),
    };

    if method == "GET" && (path == "/" || path == "/index.html") {
        return with_cors(Response::builder().status(200).header("content-type", "text/html; charset=utf-8").body(Body::from(PAGE.to_string())).unwrap());
    }
    if method == "GET" && (path == "/status" || path == "/healthz") {
        return json_resp(200, &router.snapshot(now_ms()));
    }
    if method == "GET" && path == "/api/accounts" {
        return json_resp(200, &router.accounts_snapshot(now_ms()));
    }
    if method == "POST" && path == "/api/login/check" {
        if !content_type_is_json(&headers) { return err_resp(415, "Content-Type 必须是 application/json"); }
        if let Err((st, msg)) = read_json_body(&body_bytes) { return err_resp(st, &msg); }
        return json_resp(202, &start_login_check_all(router.clone(), true));
    }
    if method == "POST" && path.starts_with("/api/accounts/") && path.ends_with("/relogin") {
        if !content_type_is_json(&headers) { return err_resp(415, "Content-Type 必须是 application/json"); }
        if let Err((st, msg)) = read_json_body(&body_bytes) { return err_resp(st, &msg); }
        let id = percent_decode(path.trim_start_matches("/api/accounts/").trim_end_matches("/relogin"));
        let found = { let st = router.state.lock().unwrap(); st.find_member(&id).map(|idx| (idx, st.member(idx).login_enabled)) };
        let Some((idx, login_enabled)) = found else { return err_resp(404, &format!("账号不存在：{id}")); };
        if !login_enabled { return err_resp(400, "该账号只有 API Key，没有网页登录态"); }
        let already = is_relogin_running(&router, &id);
        let r = router.clone();
        let id2 = id.clone();
        tokio::spawn(async move {
            if !try_relogin(r.clone(), idx, true).await {
                r.log(&format!("relogin {id2} failed"));
            }
        });
        return json_resp(202, &json!({"accepted": true, "alreadyRunning": already, "memberId": id}));
    }
    if method == "GET" && path.trim_end_matches('/') == "/v1/models" {
        let data: Vec<Value> = router.cfg.models.iter().map(|m| json!({"id": m.id, "object": "model", "owned_by": "auto-router"})).collect();
        return json_resp(200, &json!({"object": "list", "data": data}));
    }
    if is_chat {
        let body: Value = match serde_json::from_str::<Value>(&String::from_utf8_lossy(&body_bytes)) {
            Ok(v) => v,
            Err(_) => return err_resp(400, "invalid json"),
        };
        let mut body = body;
        if let Err(message) = crate::media::prepare(&mut body).await {
            return err_resp(422, message);
        }
        let (_, before_b64) = image_payload_stats(&body);
        if let Some(sh) = router.shrinker.clone() {
            if before_b64 > sh.budget_base64_bytes() {
                let model_log = body.get("model").and_then(|m| m.as_str()).unwrap_or("-").to_string();
                let moved = std::mem::replace(&mut body, Value::Null);
                let res = tokio::task::spawn_blocking(move || {
                    let mut moved = moved;
                    let report = sh.shrink(&mut moved);
                    (moved, report)
                }).await;
                match res {
                    Ok((b, report)) => {
                        body = b;
                        router.log(&format!(
                            "image-shrink model={} imgs={} b64={}->{} reencoded={} cached={} skipped={} ms={}",
                            model_log, report.count, report.before_base64_bytes, report.after_base64_bytes,
                            report.replaced, report.cached, report.skipped, report.ms
                        ));
                    }
                    Err(_) => return err_resp(500, "image shrink failed"),
                }
            }
        }
        let (imgs_after, b64_after) = image_payload_stats(&body);
        let msg_count = body.get("messages").and_then(|m| m.as_array()).map(|a| a.len()).unwrap_or(0);
        let effort = body.get("reasoning_effort").and_then(|v| v.as_str())
            .or_else(|| body.get("reasoning").and_then(|r| r.get("effort")).and_then(|v| v.as_str()))
            .unwrap_or("-");
        router.log(&format!(
            "req model={} stream={} reasoning_effort={} thinking={} max_tokens={} msgs={} bytes={} imgs={} imgB64={}",
            body.get("model").and_then(|v| v.as_str()).unwrap_or("-"),
            body.get("stream").map(|v| v.to_string()).unwrap_or_else(|| "-".to_string()),
            effort,
            body.get("thinking").map(|v| v.to_string()).unwrap_or_else(|| "-".to_string()),
            body.get("max_tokens").map(|v| v.to_string()).unwrap_or_else(|| "-".to_string()),
            msg_count, body_bytes.len(), imgs_after, b64_after
        ));
        let model_show = body.get("model").and_then(|m| m.as_str()).unwrap_or("").to_string();
        let out = forward(router.clone(), body, headers).await;
        if let Some(err) = &out.error {
            let tried = out.tried;
            let net_failures = out.net_failures;
            let timeouts = out.timeouts;
            if err == "unknown-model" { return err_resp(404, &format!("no route for model {model_show}")); }
            if err == "network" {
                router.log(&format!("502 upstream-network model={model_show} tried={tried} netFailures={net_failures}"));
                return err_resp(502, "上游连接失败（网络错误，已自动重试），请稍后重试");
            }
            if err == "timeout" {
                router.log(&format!("504 upstream-timeout model={model_show} tried={tried} timeouts={timeouts}"));
                return err_resp(504, "上游响应超时（已自动换号重试），请稍后重试");
            }
            let pool_state: Vec<String> = {
                let st = router.state.lock().unwrap();
                st.pools.iter().map(|p| format!("{} {}/{}", p.id, p.inflight, if p.max_concurrent == Some(i64::MAX) { "Infinity".to_string() } else { p.max_concurrent.unwrap_or(i64::MAX).to_string() })).collect()
            };
            router.log(&format!("429 {err} model={model_show} tried={tried} netFailures={net_failures} {}", pool_state.join(" ")));
            return err_resp(429, "现在 API Key 吃紧：池内并发或额度已满，稍后重试");
        }
        let mut out = out;
        let release = out.release.take();
        match out.reply.take() {
            Some(ReplyBody::Text { status, headers, body }) => {
                drop(release);
                let mut hdrs = headers;
                if !hdrs.iter().any(|(k, _)| k.eq_ignore_ascii_case("content-type")) {
                    hdrs.push(("content-type".to_string(), "application/json; charset=utf-8".to_string()));
                }
                return raw_resp(status, &hdrs, Body::from(body));
            }
            Some(ReplyBody::Upstream { status, headers, response, member_idx, pool_id, model, tap, first_turn, .. }) => {
                let member_id = out.member_id.clone().unwrap_or_default();
                let stream = TapStream {
                    inner: Box::pin(response.bytes_stream()),
                    router: router.clone(),
                    member_idx,
                    pool_id,
                    member_id,
                    member_model: model,
                    tap,
                    first_turn,
                    last_chunk_at: now_ms(),
                    release,
                    finished: false,
                };
                let body = Body::from_stream(stream);
                return raw_resp(status, &headers, body);
            }
            None => {
                drop(release);
                return err_resp(502, "上游没有返回响应");
            }
        }
    }
    if method == "POST" && path == "/api/probe" {
        let include = query_param(&query, "includeCooling").as_deref() == Some("1") || query_param(&query, "all").as_deref() == Some("1");
        let result = probe_all(router.clone(), include).await;
        return json_resp(200, &json!({"ok": true, "includeCooling": include, "probed": result["probed"], "cooling": result["cooling"]}));
    }
    if method == "POST" && path == "/api/reset" {
        let member_id = query_param(&query, "member");
        let pool_id = query_param(&query, "pool");
        let targets: Vec<((usize, usize), String)> = {
            let st = router.state.lock().unwrap();
            let mut out = Vec::new();
            for (pi, p) in st.pools.iter().enumerate() {
                for (mi, m) in p.members.iter().enumerate() {
                    let hit = match (&member_id, &pool_id) {
                        (Some(mid), _) => &m.cfg.id == mid,
                        (None, Some(pid)) => &p.id == pid,
                        (None, None) => true,
                    };
                    if hit { out.push(((pi, mi), m.cfg.id.clone())); }
                }
            }
            out
        };
        if targets.is_empty() {
            let msg = if let Some(mid) = member_id { format!("账号不存在：{mid}") } else { format!("池不存在：{}", pool_id.unwrap_or_default()) };
            return err_resp(404, &msg);
        }
        let now = now_ms();
        let mut held = Vec::new();
        {
            let mut st = router.state.lock().unwrap();
            for (idx, id) in &targets {
                st.reset_member_failures(*idx, now);
                if st.member(*idx).hold_until > now { held.push(id.clone()); }
            }
        }
        router.save_router_state(now);
        let label = member_id.or(pool_id).unwrap_or_else(|| "all".to_string());
        let held_part = if held.is_empty() { String::new() } else { format!(" held={}", held.join(",")) };
        router.log(&format!("manual-reset-via-api targets={label} n={}{}", targets.len(), held_part));
        return json_resp(200, &json!({"message": "Cooldowns reset", "reset": targets.len(), "held": held}));
    }
    err_resp(404, "not found")
}

fn content_type_is_json(headers: &axum::http::HeaderMap) -> bool {
    headers.get("content-type").and_then(|v| v.to_str().ok()).map(|ct| ct.to_lowercase().starts_with("application/json")).unwrap_or(false)
}

pub fn _unused_dashboard_usage(m: &Value) -> String { usage_html(m) }
pub fn _unused_order() -> Ordering { Ordering::Relaxed }
