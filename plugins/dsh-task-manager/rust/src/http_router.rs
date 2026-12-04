//! HTTP route layer: the 18 `/plugins/dsh-task-manager/*` routes as a pure function of
//! (request) -> (response); the TS glue only forwards bytes.
#![allow(dead_code)]

use crate::models::*;
use crate::orchestrator::*;
use serde::{Deserialize, Serialize};
use serde_json::Value;

/// Plugin route prefix (fixed by the host mount point).
pub const BASE: &str = "/plugins/dsh-task-manager";
/// Mirrors the legacy `readJsonBody` cap (1 MB).
pub const MAX_BODY_BYTES: usize = 1_000_000;

/// The exact route suffixes this router answers (the TS side prepends BASE).
pub const ROUTE_SUFFIXES: [&str; 18] = [
    "/context",
    "/state",
    "/console",
    "/dispatch",
    "/answer",
    "/start-execution",
    "/create",
    "/set-status",
    "/delete",
    "/settings",
    "/reconcile",
    "/managed",
    "/managed-reply",
    "/managed-report",
    "/captains",
    "/assign",
    "/reply",
    "/report",
];

/// Full paths (with BASE) for HTTP route registration.
pub fn route_paths() -> Vec<String> {
    ROUTE_SUFFIXES.iter().map(|suffix| format!("{BASE}{suffix}")).collect()
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HttpRequest {
    pub method: String,
    /// Path WITHOUT query, e.g. "/plugins/dsh-task-manager/state".
    pub path: String,
    /// Raw query string without the leading '?'.
    #[serde(default)]
    pub query: String,
    #[serde(default)]
    pub accept: Option<String>,
    /// UTF-8 request body text ("" when none).
    #[serde(default)]
    pub body: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HttpResponse {
    pub status: u16,
    pub content_type: String,
    pub body: String,
    /// Extra response headers (e.g. content-disposition).
    pub headers: Vec<(String, String)>,
}

impl HttpResponse {
    pub fn json(status: u16, value: Value) -> Self {
        Self {
            status,
            content_type: "application/json; charset=utf-8".to_string(),
            body: serde_json::to_string(&value).unwrap_or_else(|_| "{}".to_string()),
            headers: vec![("cache-control".to_string(), "no-store".to_string())],
        }
    }

    pub fn raw(status: u16, content_type: &str, body: String) -> Self {
        Self {
            status,
            content_type: content_type.to_string(),
            body,
            headers: vec![("cache-control".to_string(), "no-store".to_string())],
        }
    }
}

fn ok<T: Serialize>(value: T) -> HttpResponse {
    HttpResponse::json(200, serde_json::to_value(value).unwrap_or(Value::Null))
}

fn fail(e: &OrchestratorError) -> HttpResponse {
    HttpResponse::json(
        e.code.http_status(),
        serde_json::json!({ "error": e.message, "code": e.code.as_str() }),
    )
}

fn bad(message: &str) -> HttpResponse {
    HttpResponse::json(
        400,
        serde_json::json!({ "error": message, "code": "INVALID_INPUT" }),
    )
}

fn req_str(body: &Value, key: &str) -> Option<String> {
    body.get(key)
    .and_then(Value::as_str)
    .map(str::trim)
    .filter(|s| !s.is_empty())
    .map(ToString::to_string)
}

fn string_array(body: &Value, key: &str) -> Option<Vec<String>> {
    let items: Vec<String> = body
        .get(key)?
        .as_array()?
        .iter()
        .filter_map(Value::as_str)
        .map(ToString::to_string)
        .collect();
    (!items.is_empty()).then_some(items)
}

fn query_param(req: &HttpRequest, key: &str) -> Option<String> {
    url::form_urlencoded::parse(req.query.as_bytes())
        .find(|(k, _)| k == key)
        .map(|(_, v)| v.into_owned())
        .filter(|v| !v.is_empty())
}

fn route_suffix(path: &str) -> String {
    let plain = path.split('?').next().unwrap_or("");
    let plain = plain.strip_suffix('/').filter(|s| !s.is_empty()).unwrap_or(plain);
    plain
        .strip_prefix(BASE)
        .unwrap_or(plain)
        .to_string()
}

fn allowed_methods(route: &str) -> Option<&'static [&'static str]> {
    match route {
        "/context" | "/state" | "/console" | "/managed" | "/managed-report" => Some(&["GET"]),
        "/dispatch"
        | "/answer"
        | "/start-execution"
        | "/create"
        | "/set-status"
        | "/delete"
        | "/reconcile"
        | "/managed-reply"
        | "/assign"
        | "/reply" => Some(&["POST"]),
        "/settings" | "/report" => Some(&["GET", "POST"]),
        "/captains" => Some(&["GET", "PUT"]),
        _ => None,
    }
}

fn method_not_allowed(allowed: &[&str]) -> HttpResponse {
    let mut res = HttpResponse::json(
        405,
        serde_json::json!({ "error": "method not allowed", "code": "METHOD_NOT_ALLOWED" }),
    );
    res.headers.push(("allow".to_string(), allowed.join(", ")));
    res
}

pub async fn handle_http(engine: &TaskManagerEngine, req: HttpRequest) -> HttpResponse {
    let route = route_suffix(&req.path);
    let method = req.method.to_ascii_uppercase();
    let Some(allowed) = allowed_methods(route.as_str()) else {
        return HttpResponse::json(
            404,
            serde_json::json!({ "error": format!("no route {route}"), "code": "TASK_NOT_FOUND" }),
        );
    };
    if !allowed.contains(&method.as_str()) {
        return method_not_allowed(allowed);
    }
    // GET never parses a request body; write methods parse JSON objects (empty => `{}`).
    let body: Value = if method == "GET" || req.body.trim().is_empty() {
        Value::Object(Default::default())
    } else if req.body.len() > MAX_BODY_BYTES {
        return HttpResponse::json(
            413,
            serde_json::json!({ "error": "request body is too large", "code": "PAYLOAD_TOO_LARGE" }),
        );
    } else {
        match serde_json::from_str::<Value>(&req.body) {
            Ok(Value::Object(map)) => Value::Object(map),
            Ok(_) => return bad("body must be a JSON object"),
            Err(_) => {
                return HttpResponse::json(
                    400,
                    serde_json::json!({ "error": "invalid JSON body", "code": "INVALID_INPUT" }),
                )
            }
        }
    };
    match route.as_str() {
        "/context" => match engine
            .context_info(query_param(&req, "sessionId").as_deref())
            .await
        {
            Ok(ctx) => ok(ctx),
            Err(e) => fail(&e),
        },
        "/state" => match engine.state_snapshot().await {
            Ok(snapshot) => ok(serde_json::json!({
                "tasks": snapshot.tasks,
                "projects": snapshot.projects,
            })),
            Err(e) => fail(&e),
        },
        "/console" => match engine.console_state() {
            Ok(state) => ok(serde_json::json!({ "console": state })),
            Err(e) => fail(&e),
        },
        "/dispatch" => {
            let text = req_str(&body, "text").unwrap_or_default();
            let cwd = req_str(&body, "cwd");
            let sources = string_array(&body, "sources");
            match engine.assign_to_console(&text, cwd.as_deref(), sources).await {
                Ok(r) => ok(r),
                Err(e) => fail(&e),
            }
        }
        "/answer" => {
            let task_id = req_str(&body, "taskId").unwrap_or_default();
            let text = req_str(&body, "text").unwrap_or_default();
            let question_id = req_str(&body, "questionId");
            match engine
                .answer_question(&task_id, question_id.as_deref(), &text, None)
                .await
            {
                Ok(r) => ok(r),
                Err(e) => fail(&e),
            }
        }
        "/start-execution" => {
            let task_id = req_str(&body, "taskId").unwrap_or_default();
            let preset = req_str(&body, "agentPreset");
            match engine.start_execution(&task_id, preset.as_deref()).await {
                Ok(r) => ok(r),
                Err(e) => fail(&e),
            }
        }
        "/create" => {
            let Some(run_mode) = req_str(&body, "runMode").and_then(|s| RunMode::parse(&s)) else {
                return bad("runMode must be cwd, new-worktree, or existing-worktree");
            };
            let mut directory = req_str(&body, "directory").or_else(|| req_str(&body, "worktreePath"));
            if directory.is_none()
                && let Some(sid) = req_str(&body, "sessionId")
            {
                directory = engine
                    .bridge
                    .get_session_cwd(sid)
                    .await
                    .ok()
                    .flatten()
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty());
            }
            let input = CreateTaskInput {
                title: req_str(&body, "title"),
                content: body
                    .get("content")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string(),
                run_mode: Some(run_mode),
                directory,
                worktree_branch: req_str(&body, "worktreeBranch"),
                needs_final_review: body.get("needsFinalReview").and_then(Value::as_bool),
                situation: req_str(&body, "situation"),
            };
            match engine.create_task(input).await {
                Ok(t) => ok(t),
                Err(e) => fail(&e),
            }
        }
        "/set-status" => {
            let id = req_str(&body, "id").unwrap_or_default();
            let Some(status) = req_str(&body, "status").and_then(|s| Status::parse(&s)) else {
                return bad("id and a valid status are required");
            };
            if id.is_empty() {
                return bad("id and a valid status are required");
            }
            match engine.set_status(&id, status, None).await {
                Ok(t) => ok(t),
                Err(e) => fail(&e),
            }
        }
        "/delete" => {
            let id = req_str(&body, "id").unwrap_or_default();
            if id.is_empty() {
                return bad("id is required");
            }
            match engine.delete_task(&id).await {
                Ok(task_id) => ok(serde_json::json!({ "taskId": task_id })),
                Err(e) => fail(&e),
            }
        }
        "/settings" => {
            if method == "GET" {
                match engine.settings_with_catalog().await {
                    Ok(r) => ok(r),
                    Err(e) => fail(&e),
                }
            } else {
                match engine.save_settings(&body) {
                    Ok(settings) => ok(serde_json::json!({ "settings": settings })),
                    Err(e) => fail(&e),
                }
            }
        }
        "/reconcile" => match engine.reconcile(None, None).await {
            Ok(r) => ok(r),
            Err(e) => fail(&e),
        },
        "/managed" => match engine.managed_view().await {
            Ok(v) => ok(v),
            Err(e) => fail(&e),
        },
        "/managed-reply" => {
            let manager = req_str(&body, "managerSessionId").unwrap_or_default();
            let text = req_str(&body, "text").unwrap_or_default();
            if manager.is_empty() || text.is_empty() {
                return bad("managerSessionId and text are required");
            }
            match engine.managed_reply(&manager, &text).await {
                Ok(r) => ok(r),
                Err(e) => fail(&e),
            }
        }
        "/managed-report" => {
            let worker = query_param(&req, "workerSessionId").unwrap_or_default();
            let manager = query_param(&req, "managerSessionId").unwrap_or_default();
            if worker.is_empty() || manager.is_empty() {
                return bad("workerSessionId and managerSessionId are required");
            }
            let wants_html = req.accept.as_deref().unwrap_or("").contains("text/html");
            match engine.managed_report(&manager, &worker, wants_html).await {
                Ok((content_type, body)) => HttpResponse::raw(200, &content_type, body),
                Err(e) => fail(&e),
            }
        }
        "/captains" => {
            if method == "PUT" {
                let category = req_str(&body, "category").unwrap_or_default();
                if category.is_empty() {
                    return bad("category is required");
                }
                let charter = body.get("charter").and_then(Value::as_str).unwrap_or("").to_string();
                // Parity with the legacy route: the edited record carries its category key.
                return match engine.set_charter(&category, &charter) {
                    Ok(record) => ok(serde_json::json!({
                        "category": category.trim(),
                        "charter": record.charter,
                        "createdAt": record.created_at,
                    })),
                    Err(e) => fail(&e),
                };
            }
            match engine.captains() {
                Ok(captains) => ok(serde_json::json!({ "captains": captains })),
                Err(e) => fail(&e),
            }
        }
        "/assign" => {
            let task_id = req_str(&body, "taskId").unwrap_or_default();
            let category = req_str(&body, "category").unwrap_or_default();
            if task_id.is_empty() || category.is_empty() {
                return bad("taskId and category are required");
            }
            let charter = body.get("charter").and_then(Value::as_str).map(ToString::to_string);
            let manager = req_str(&body, "managerSessionId");
            match engine
                .assign(&task_id, &category, charter.as_deref(), manager.as_deref())
                .await
            {
                Ok(r) => ok(r),
                Err(e) => fail(&e),
            }
        }
        "/reply" => {
            let task_id = req_str(&body, "taskId").unwrap_or_default();
            let text = body.get("text").and_then(Value::as_str).unwrap_or("").to_string();
            if task_id.is_empty() || text.trim().is_empty() {
                return bad("taskId and text are required");
            }
            let manager = req_str(&body, "managerSessionId");
            match engine.reply(&task_id, &text, manager.as_deref()).await {
                Ok(r) => ok(r),
                Err(e) => fail(&e),
            }
        }
        "/report" => {
            if method == "GET" {
                let task_id = query_param(&req, "taskId").unwrap_or_default();
                let found = match engine.load_task(&task_id) {
                    Ok(t) => t,
                    Err(e) => return fail(&e),
                };
                if req.accept.as_deref().unwrap_or("").contains("text/html") {
                    return HttpResponse::raw(
                        200,
                        "text/html; charset=utf-8",
                        crate::render::build_report_html(&found),
                    );
                }
                let mut res = HttpResponse::raw(
                    200,
                    "text/markdown; charset=utf-8",
                    crate::render::build_report_markdown(&found),
                );
                res.headers.push((
                    "content-disposition".to_string(),
                    "inline; filename=\"task-report.md\"".to_string(),
                ));
                return res;
            }
            let task_id = req_str(&body, "taskId").unwrap_or_default();
            let status_opt = req_str(&body, "status").and_then(|s| Status::parse(&s));
            let Some(status) = status_opt else {
                return bad("taskId and status are required");
            };
            if task_id.is_empty() {
                return bad("taskId and status are required");
            }
            let text = body.get("text").and_then(Value::as_str).unwrap_or("").to_string();
            let evidence = string_array(&body, "evidence");
            match engine.apply_report_human(&task_id, status, &text, evidence).await {
                Ok(t) => ok(t),
                Err(e) => fail(&e),
            }
        }
        other => HttpResponse::json(
            404,
            serde_json::json!({ "error": format!("no route {other}"), "code": "TASK_NOT_FOUND" }),
        ),
    }
}
