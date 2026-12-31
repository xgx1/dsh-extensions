//! Exact 26 HTTP routes under `/plugins/dsh-task-manager` with strict method,
//! body-size (413), content-type (415), JSON validation (400), and `Cache-Control: no-store`.

use crate::models::{
    DecisionRiskLevel, ErrorCode, ModelRoutingConfig, OrchestratorError, RunMode, SidebarDoneState,
    TaskAttachment, now_ms,
};
use crate::store::DeviceStatusRow;
use crate::orchestrator::{CreateTaskInput, GraphActionInput, ManualGuideInput, TaskManagerEngine};
use crate::v3_engine::{
    CreatePendingDecisionInput, CreateRequirementInput, ModeUpdateInput, ResolveDecisionItem,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::BTreeMap;

pub const MAX_BODY_BYTES: usize = 512 * 1024;

const ROUTES: [&str; 33] = [
    "/plugins/dsh-task-manager/state",
    "/plugins/dsh-task-manager/context",
    "/plugins/dsh-task-manager/dispatch",
    "/plugins/dsh-task-manager/tasks",
    "/plugins/dsh-task-manager/start",
    "/plugins/dsh-task-manager/answer",
    "/plugins/dsh-task-manager/status",
    "/plugins/dsh-task-manager/resume-paused",
    "/plugins/dsh-task-manager/retry-failed",
    "/plugins/dsh-task-manager/graph/action",
    "/plugins/dsh-task-manager/routing",
    "/plugins/dsh-task-manager/sidebar-done",
    "/plugins/dsh-task-manager/trigger",
    "/plugins/dsh-task-manager/reconcile",
    "/plugins/dsh-task-manager/guide/launch",
    "/plugins/dsh-task-manager/mode",
    "/plugins/dsh-task-manager/decisions",
    "/plugins/dsh-task-manager/acceptance/batch",
    "/plugins/dsh-task-manager/worktree/merge-preview",
    "/plugins/dsh-task-manager/worktree/merge",
    "/plugins/dsh-task-manager/owner/rollover",
    "/plugins/dsh-task-manager/structure-review",
    "/plugins/dsh-task-manager/evidence",
    "/plugins/dsh-task-manager/self-check",
    "/plugins/dsh-task-manager/stuck-notify",
    "/plugins/dsh-task-manager/requirements",
    "/plugins/dsh-task-manager/alerts",
    "/plugins/dsh-task-manager/alerts/ack",
    "/plugins/dsh-task-manager/alerts/ack-all",
    "/plugins/dsh-task-manager/alerts/snooze",
    "/plugins/dsh-task-manager/alerts/config",
    "/plugins/dsh-task-manager/alerts/wait-on",
    "/plugins/dsh-task-manager/device-status",
];

pub fn route_paths() -> Vec<String> {
    ROUTES.iter().map(|s| (*s).to_string()).collect()
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HttpRequest {
    pub method: String,
    pub path: String,
    #[serde(default)]
    pub query: String,
    #[serde(default)]
    pub body: String,
    #[serde(default)]
    pub content_type: Option<String>,
    #[serde(default)]
    pub body_too_large: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HttpResponse {
    pub status: u16,
    pub headers: BTreeMap<String, String>,
    pub body: String,
}

fn base_headers() -> BTreeMap<String, String> {
    let mut h = BTreeMap::new();
    h.insert(
        "content-type".into(),
        "application/json; charset=utf-8".into(),
    );
    h.insert("cache-control".into(), "no-store".into());
    h
}

fn json_response(status: u16, payload: &impl Serialize) -> HttpResponse {
    let body = serde_json::to_string(payload).unwrap_or_else(|e| {
        json!({ "error": format!("serialization error: {e}"), "code": "INTERNAL_ERROR" })
            .to_string()
    });
    HttpResponse {
        status,
        headers: base_headers(),
        body,
    }
}

fn error_response(status: u16, code: &str, message: impl Into<String>) -> HttpResponse {
    json_response(status, &json!({ "error": message.into(), "code": code }))
}

fn orch_error_response(err: OrchestratorError) -> HttpResponse {
    error_response(err.code.http_status(), err.code.as_str(), err.message)
}

fn method_not_allowed(allow: &str) -> HttpResponse {
    let mut res = error_response(
        405,
        "METHOD_NOT_ALLOWED",
        format!("method not allowed; allowed: {allow}"),
    );
    res.headers.insert("allow".into(), allow.into());
    res
}

fn is_json_content_type(raw: &str) -> bool {
    let media = raw
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    media == "application/json" || media.ends_with("+json")
}

fn normalize_path(path: &str) -> &str {
    let without_query = path.split('?').next().unwrap_or(path);
    if without_query.len() > 1 {
        without_query.trim_end_matches('/')
    } else {
        without_query
    }
}

fn parse_json_body<T: for<'de> Deserialize<'de>>(raw: &str) -> Result<T, HttpResponse> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(error_response(
            400,
            "INVALID_INPUT",
            "request body must be a JSON object",
        ));
    }
    let val: Value = serde_json::from_str(trimmed)
        .map_err(|e| error_response(400, "INVALID_INPUT", format!("invalid JSON body: {e}")))?;
    if !val.is_object() {
        return Err(error_response(
            400,
            "INVALID_INPUT",
            "request body must be a JSON object",
        ));
    }
    serde_json::from_value(val)
        .map_err(|e| error_response(400, "INVALID_INPUT", format!("invalid request fields: {e}")))
}

fn parse_optional_json_body<T: Default + for<'de> Deserialize<'de>>(
    raw: &str,
) -> Result<T, HttpResponse> {
    if raw.trim().is_empty() {
        return Ok(T::default());
    }
    parse_json_body(raw)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct DispatchBody {
    text: String,
    #[serde(default)]
    project: Option<String>,
    #[serde(default)]
    source: Option<String>,
    #[serde(default)]
    attachments: Vec<TaskAttachment>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CreateTaskBody {
    #[serde(default)]
    title: Option<String>,
    content: String,
    project: String,
    #[serde(default)]
    attachments: Vec<TaskAttachment>,
    #[serde(default)]
    run_mode: Option<RunMode>,
    #[serde(default)]
    needs_review: Option<bool>,
    #[serde(default)]
    goal_id: Option<String>,
    #[serde(default)]
    batch: Option<String>,
    #[serde(default)]
    depends_on: Vec<String>,
    #[serde(default)]
    model: Option<String>,
    #[serde(default)]
    skip_test: Option<bool>,
    #[serde(default)]
    start_now: Option<bool>,
    #[serde(default)]
    draft: bool,
    #[serde(default)]
    skip_review: Option<bool>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct StartBody {
    task_id: String,
    #[serde(default)]
    run_mode: Option<RunMode>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AnswerBody {
    task_id: String,
    question_id: String,
    text: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct StatusBody {
    task_id: String,
    action: String,
    #[serde(default)]
    reason: Option<String>,
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ResumePausedBody {
    #[serde(default)]
    project: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SidebarDoneBody {
    shown: Vec<String>,
    unread: Vec<String>,
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ReconcileBody {
    #[serde(default)]
    idle_ms: Option<i64>,
    #[serde(default)]
    limit: Option<usize>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct GuideLaunchBody {
    project: String,
    /// 验收圈文档的一键启动；批量验收通过的任务卡改用 `taskId`。
    #[serde(default)]
    gate_id: String,
    #[serde(default)]
    task_id: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct DecisionsPostBody {
    #[serde(default)]
    action: Option<String>,
    #[serde(default)]
    items: Vec<ResolveDecisionItem>,
    #[serde(default)]
    project: Option<String>,
    #[serde(default)]
    task_id: Option<String>,
    #[serde(default)]
    question: Option<String>,
    #[serde(default)]
    purpose: Option<String>,
    #[serde(default)]
    recommended_default: Option<String>,
    #[serde(default)]
    risk_level: Option<DecisionRiskLevel>,
    #[serde(default)]
    blocking: bool,
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct AcceptanceBatchPostBody {
    #[serde(default)]
    action: Option<String>,
    #[serde(default)]
    project: Option<String>,
    #[serde(default)]
    slot_hour: Option<u8>,
    #[serde(default)]
    batch_id: Option<String>,
    #[serde(default)]
    task_id: Option<String>,
    /// verdict=pass 时随卡提交的人工测试文档（与工具参数同一套结构）。
    #[serde(default)]
    manual_guide: Option<ManualGuideInput>,
    #[serde(default)]
    passed: Option<bool>,
    #[serde(default)]
    note: Option<String>,
    #[serde(default)]
    reason: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct TaskIdBody {
    task_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ProjectOnlyBody {
    project: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SelfCheckBody {
    task_id: String,
    exit_code: i32,
    #[serde(default)]
    commands: Vec<String>,
    #[serde(default)]
    summary: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct StuckNotifyBody {
    task_id: String,
    why_stuck: String,
    problem_purpose: String,
    #[serde(default)]
    decision_options: Vec<String>,
    recommended_choice: String,
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct AlertAckBody {
    #[serde(default)]
    key: String,
    #[serde(default)]
    by: Option<String>,
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct AlertAckAllBody {
    #[serde(default)]
    by: Option<String>,
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct AlertSnoozeBody {
    #[serde(default)]
    key: String,
    #[serde(default)]
    minutes: Option<u32>,
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct AlertWaitOnBody {
    #[serde(default)]
    task_id: String,
    #[serde(default)]
    wait_on: Option<crate::models::DeviceWait>,
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct DeviceStatusBody {
    #[serde(default)]
    project: String,
    #[serde(default)]
    task_id: Option<String>,
    #[serde(default)]
    device_id: String,
    #[serde(default)]
    online: bool,
    #[serde(default)]
    note: Option<String>,
}

fn query_param(query: &str, key: &str) -> Option<String> {
    for pair in query.split('&') {
        if let Some((k, v)) = pair.split_once('=')
            && k == key
        {
            let trimmed = v.trim();
            if !trimmed.is_empty() {
                return Some(trimmed.replace("%2F", "/").replace("%2f", "/"));
            }
        }
    }
    None
}

/// Route and handle one HTTP request forwarded from the TS boundary.
pub async fn handle_http(engine: &TaskManagerEngine, req: HttpRequest) -> HttpResponse {
    let path = normalize_path(&req.path);
    let method = req.method.trim().to_ascii_uppercase();

    let allowed = match path {
        "/plugins/dsh-task-manager/state"
        | "/plugins/dsh-task-manager/context"
        | "/plugins/dsh-task-manager/evidence"
        | "/plugins/dsh-task-manager/alerts" => "GET",
        "/plugins/dsh-task-manager/dispatch"
        | "/plugins/dsh-task-manager/tasks"
        | "/plugins/dsh-task-manager/start"
        | "/plugins/dsh-task-manager/answer"
        | "/plugins/dsh-task-manager/status"
        | "/plugins/dsh-task-manager/resume-paused"
        | "/plugins/dsh-task-manager/retry-failed"
        | "/plugins/dsh-task-manager/graph/action"
        | "/plugins/dsh-task-manager/guide/launch"
        | "/plugins/dsh-task-manager/trigger"
        | "/plugins/dsh-task-manager/reconcile"
        | "/plugins/dsh-task-manager/worktree/merge-preview"
        | "/plugins/dsh-task-manager/worktree/merge"
        | "/plugins/dsh-task-manager/owner/rollover"
        | "/plugins/dsh-task-manager/self-check"
        | "/plugins/dsh-task-manager/stuck-notify"
        | "/plugins/dsh-task-manager/requirements"
        | "/plugins/dsh-task-manager/alerts/ack"
        | "/plugins/dsh-task-manager/alerts/ack-all"
        | "/plugins/dsh-task-manager/alerts/snooze"
        | "/plugins/dsh-task-manager/alerts/wait-on"
        | "/plugins/dsh-task-manager/device-status" => "POST",
        "/plugins/dsh-task-manager/alerts/config" => "GET, PUT",
        "/plugins/dsh-task-manager/mode"
        | "/plugins/dsh-task-manager/decisions"
        | "/plugins/dsh-task-manager/acceptance/batch"
        | "/plugins/dsh-task-manager/structure-review" => "GET, POST",
        "/plugins/dsh-task-manager/sidebar-done" | "/plugins/dsh-task-manager/routing" => {
            "GET, PUT"
        }
        _ => return error_response(404, "NOT_FOUND", format!("unknown route: {path}")),
    };

    let method_ok = allowed.split(',').map(str::trim).any(|m| m == method);
    if !method_ok {
        return method_not_allowed(allowed);
    }

    if req.body_too_large || req.body.len() > MAX_BODY_BYTES {
        return error_response(413, "PAYLOAD_TOO_LARGE", "request body exceeds 512 KiB");
    }

    if matches!(method.as_str(), "POST" | "PUT")
        && let Some(ct) = req
            .content_type
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        && !is_json_content_type(ct)
    {
        return error_response(
            415,
            "UNSUPPORTED_MEDIA_TYPE",
            format!("unsupported Content-Type {ct:?}; expected application/json"),
        );
    }

    match (method.as_str(), path) {
        ("GET", "/plugins/dsh-task-manager/state") => match engine.state_snapshot().await {
            Ok(snap) => json_response(200, &snap),
            Err(e) => orch_error_response(e),
        },
        ("GET", "/plugins/dsh-task-manager/context") => match engine.context_info().await {
            Ok(ctx) => json_response(200, &ctx),
            Err(e) => orch_error_response(e),
        },

        ("POST", "/plugins/dsh-task-manager/dispatch") => {
            let body: DispatchBody = match parse_json_body(&req.body) {
                Ok(b) => b,
                Err(res) => return res,
            };
            match engine
                .assign_to_console(
                    &body.text,
                    body.project.as_deref(),
                    body.source.as_deref(),
                    &body.attachments,
                )
                .await
            {
                Ok(out) => json_response(200, &out),
                Err(e) => orch_error_response(e),
            }
        }
        ("POST", "/plugins/dsh-task-manager/tasks") => {
            let body: CreateTaskBody = match parse_json_body(&req.body) {
                Ok(b) => b,
                Err(res) => return res,
            };
            match engine
                .create_task(
                    CreateTaskInput {
                        title: body.title,
                        content: body.content,
                        project: body.project,
                        attachments: body.attachments,
                        run_mode: body.run_mode,
                        needs_review: body.needs_review,
                        goal_id: body.goal_id,
                        batch: body.batch,
                        depends_on: body.depends_on,
                        model: body.model,
                        skip_test: body.skip_test,
                        start_now: if body.draft { false } else { body.start_now.unwrap_or(false) },
                        source: None,
                        skip_review: body.skip_review,
                    },
                    None,
                )
                .await
            {
                Ok(task) => json_response(201, &task),
                Err(e) => orch_error_response(e),
            }
        }
        ("POST", "/plugins/dsh-task-manager/start") => {
            let body: StartBody = match parse_json_body(&req.body) {
                Ok(b) => b,
                Err(res) => return res,
            };
            match engine.start_execution(&body.task_id, body.run_mode).await {
                Ok(out) => json_response(200, &out),
                Err(e) => orch_error_response(e),
            }
        }
        ("POST", "/plugins/dsh-task-manager/answer") => {
            let body: AnswerBody = match parse_json_body(&req.body) {
                Ok(b) => b,
                Err(res) => return res,
            };
            match engine
                .answer_question(&body.task_id, &body.question_id, &body.text)
                .await
            {
                Ok(out) => json_response(200, &out),
                Err(e) => orch_error_response(e),
            }
        }
        ("POST", "/plugins/dsh-task-manager/status") => {
            let body: StatusBody = match parse_json_body(&req.body) {
                Ok(b) => b,
                Err(res) => return res,
            };
            match engine
                .update_status(&body.task_id, &body.action, body.reason.as_deref())
                .await
            {
                Ok(out) => json_response(200, &out),
                Err(e) => orch_error_response(e),
            }
        }
        ("POST", "/plugins/dsh-task-manager/resume-paused") => {
            let body: ResumePausedBody = match parse_json_body(&req.body) {
                Ok(b) => b,
                Err(res) => return res,
            };
            match engine.resume_all_paused(body.project.as_deref()).await {
                Ok(out) => json_response(200, &out),
                Err(e) => orch_error_response(e),
            }
        }
        ("POST", "/plugins/dsh-task-manager/retry-failed") => {
            let body: ResumePausedBody = match parse_json_body(&req.body) {
                Ok(b) => b,
                Err(res) => return res,
            };
            match engine.retry_all_failed(body.project.as_deref()).await {
                Ok(out) => json_response(200, &out),
                Err(e) => orch_error_response(e),
            }
        }
        ("POST", "/plugins/dsh-task-manager/graph/action") => {
            let body: GraphActionInput = match parse_json_body(&req.body) {
                Ok(b) => b,
                Err(res) => return res,
            };
            match engine.handle_graph_action(body).await {
                Ok(out) => json_response(200, &out),
                Err(e) => orch_error_response(e),
            }
        }
        ("GET", "/plugins/dsh-task-manager/routing") => match engine.get_routing_view().await {
            Ok(view) => json_response(200, &view),
            Err(e) => orch_error_response(e),
        },
        ("PUT", "/plugins/dsh-task-manager/routing") => {
            let body: ModelRoutingConfig = match parse_json_body(&req.body) {
                Ok(b) => b,
                Err(res) => return res,
            };
            match engine.save_routing_checked(body).await {
                Ok(saved) => {
                    let warnings = engine
                        .get_routing_view()
                        .await
                        .map(|view| view.warnings)
                        .unwrap_or_default();
                    json_response(
                        200,
                        &json!({ "ok": true, "routing": saved, "warnings": warnings }),
                    )
                }
                Err(e) => orch_error_response(e),
            }
        }
        ("GET", "/plugins/dsh-task-manager/sidebar-done") => match engine.get_sidebar_done() {
            Ok(sd) => json_response(200, &sd),
            Err(e) => orch_error_response(e),
        },
        ("PUT", "/plugins/dsh-task-manager/sidebar-done") => {
            let body: SidebarDoneBody = match parse_json_body(&req.body) {
                Ok(b) => b,
                Err(res) => return res,
            };
            match engine.put_sidebar_done(SidebarDoneState {
                shown: body.shown,
                unread: body.unread,
            }) {
                Ok(()) => json_response(200, &json!({ "ok": true })),
                Err(e) => orch_error_response(e),
            }
        }
        ("POST", "/plugins/dsh-task-manager/trigger") => {
            let body: DispatchBody = match parse_json_body(&req.body) {
                Ok(b) => b,
                Err(res) => return res,
            };
            match engine
                .ingest_trigger(&body.text, body.project.as_deref(), body.source.as_deref())
                .await
            {
                Ok(out) => json_response(200, &out),
                Err(e) => orch_error_response(e),
            }
        }
        ("POST", "/plugins/dsh-task-manager/reconcile") => {
            let body: ReconcileBody = match parse_optional_json_body(&req.body) {
                Ok(b) => b,
                Err(res) => return res,
            };
            match engine.reconcile(body.idle_ms, body.limit).await {
                Ok(out) => json_response(200, &out),
                Err(e) => orch_error_response(e),
            }
        }
        ("POST", "/plugins/dsh-task-manager/guide/launch") => {
            let body: GuideLaunchBody = match parse_json_body(&req.body) {
                Ok(b) => b,
                Err(res) => return res,
            };
            let launched = match body.task_id.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                Some(task_id) => engine.launch_task_guide(&body.project, task_id).await,
                None => engine
                    .launch_acceptance_guide(&body.project, &body.gate_id)
                    .await,
            };
            match launched {
                Ok(out) => json_response(200, &out),
                Err(e) => orch_error_response(e),
            }
        }
        ("GET", "/plugins/dsh-task-manager/mode") => {
            let view = engine.current_system_mode_view();
            json_response(200, &view)
        }
        ("POST", "/plugins/dsh-task-manager/mode") => {
            let body: ModeUpdateInput = match parse_optional_json_body(&req.body) {
                Ok(b) => b,
                Err(res) => return res,
            };
            match engine.update_or_cycle_system_mode(body) {
                Ok(view) => json_response(200, &view),
                Err(e) => orch_error_response(e),
            }
        }
        ("GET", "/plugins/dsh-task-manager/decisions") => {
            let proj = query_param(&req.query, "project");
            let pending = engine
                .store
                .list_pending_decisions(proj.as_deref(), false)
                .unwrap_or_default();
            let audit = engine.store.list_decision_audits(100).unwrap_or_default();
            json_response(
                200,
                &json!({
                    "pendingDecisions": pending,
                    "decisions": audit,
                }),
            )
        }
        ("POST", "/plugins/dsh-task-manager/decisions") => {
            let body: DecisionsPostBody = match parse_json_body(&req.body) {
                Ok(b) => b,
                Err(res) => return res,
            };
            let act = body
                .action
                .as_deref()
                .map(|s| s.trim().to_ascii_lowercase());
            if act.as_deref() == Some("create") {
                let input = CreatePendingDecisionInput {
                    project: body.project.unwrap_or_default(),
                    task_id: body.task_id.unwrap_or_default(),
                    question: body.question.unwrap_or_default(),
                    purpose: body.purpose.unwrap_or_default(),
                    recommended_default: body.recommended_default.unwrap_or_default(),
                    risk_level: body.risk_level,
                    blocking: body.blocking,
                };
                return match engine.record_pending_decision(input).await {
                    Ok(created) => json_response(201, &created),
                    Err(e) => orch_error_response(e),
                };
            }
            if !body.items.is_empty() {
                match engine.resolve_pending_decisions(body.items).await {
                    Ok(out) => json_response(200, &out),
                    Err(e) => orch_error_response(e),
                }
            } else {
                error_response(
                    400,
                    "INVALID_INPUT",
                    "decisions POST requires either action='create' or non-empty items[]",
                )
            }
        }
        ("GET", "/plugins/dsh-task-manager/acceptance/batch") => {
            let batches = engine.store.list_acceptance_batches(50).unwrap_or_default();
            let mode = engine.current_system_mode_view();
            let tasks = engine.store.list_tasks().unwrap_or_default();
            let waiting_ai: Vec<_> = tasks
                .iter()
                .filter(|t| {
                    t.workflow_stage == Some(crate::models::TaskWorkflowStage::WaitingAiAcceptance)
                })
                .cloned()
                .collect();
            let human_checklist: Vec<_> = tasks
                .iter()
                .filter(|t| {
                    !t.locked_done
                        && (matches!(
                            t.workflow_stage,
                            Some(crate::models::TaskWorkflowStage::WaitingHumanAcceptance)
                                | Some(crate::models::TaskWorkflowStage::VerifiedUnmerged)
                        ) || (t.status == crate::models::Status::Done && !t.acknowledged))
                })
                .cloned()
                .collect();
            json_response(
                200,
                &json!({
                    "slots": mode.acceptance_slots,
                    "nextSlot": mode.next_acceptance_slot,
                    "batches": batches,
                    "waitingAiAcceptance": waiting_ai,
                    "humanChecklist": human_checklist,
                }),
            )
        }
        ("POST", "/plugins/dsh-task-manager/acceptance/batch") => {
            let body: AcceptanceBatchPostBody = match parse_optional_json_body(&req.body) {
                Ok(b) => b,
                Err(res) => return res,
            };
            match body
                .action
                .as_deref()
                .unwrap_or("trigger")
                .trim()
                .to_ascii_lowercase()
                .as_str()
            {
                "trigger" => match engine
                    .trigger_batch_acceptance(body.project.as_deref(), body.slot_hour, "manual")
                    .await
                {
                    Ok(out) => json_response(200, &out),
                    Err(e) => orch_error_response(e),
                },
                "verdict" => {
                    let Some(tid) = body.task_id.as_deref() else {
                        return error_response(400, "INVALID_INPUT", "taskId is required");
                    };
                    let Some(passed) = body.passed else {
                        return error_response(400, "INVALID_INPUT", "passed boolean is required");
                    };
                    match engine
                        .submit_batch_task_verdict(
                            body.batch_id.as_deref(),
                            tid,
                            passed,
                            body.note
                                .as_deref()
                                .or(body.reason.as_deref())
                                .unwrap_or(""),
                            body.manual_guide.map(|g| g.into_guide()),
                        )
                        .await
                    {
                        Ok(out) => json_response(200, &out),
                        Err(e) => orch_error_response(e),
                    }
                }
                "human_checkoff" | "checkoff" => {
                    let Some(tid) = body.task_id.as_deref() else {
                        return error_response(400, "INVALID_INPUT", "taskId is required");
                    };
                    match engine.human_checkoff_task(tid, body.note.as_deref()).await {
                        Ok(task) => json_response(200, &json!({ "ok": true, "task": task })),
                        Err(e) => orch_error_response(e),
                    }
                }
                "human_reject" | "reject" => {
                    let Some(tid) = body.task_id.as_deref() else {
                        return error_response(400, "INVALID_INPUT", "taskId is required");
                    };
                    let reason = body
                        .reason
                        .as_deref()
                        .or(body.note.as_deref())
                        .unwrap_or("");
                    match engine.human_reject_task(tid, reason).await {
                        Ok(out) => json_response(200, &out),
                        Err(e) => orch_error_response(e),
                    }
                }
                "create_rework" | "rework" => {
                    let Some(tid) = body.task_id.as_deref() else {
                        return error_response(400, "INVALID_INPUT", "taskId is required");
                    };
                    let reason = body
                        .reason
                        .as_deref()
                        .or(body.note.as_deref())
                        .unwrap_or("");
                    match engine.create_rework_task(tid, reason).await {
                        Ok(task) => json_response(201, &json!({ "ok": true, "task": task })),
                        Err(e) => orch_error_response(e),
                    }
                }
                other => error_response(
                    400,
                    "INVALID_INPUT",
                    format!("unknown acceptance/batch action {other:?}"),
                ),
            }
        }
        ("POST", "/plugins/dsh-task-manager/worktree/merge-preview") => {
            let body: TaskIdBody = match parse_json_body(&req.body) {
                Ok(b) => b,
                Err(res) => return res,
            };
            match engine.worktree_merge_preview(&body.task_id).await {
                Ok(out) => json_response(200, &out),
                Err(e) => orch_error_response(e),
            }
        }
        ("POST", "/plugins/dsh-task-manager/worktree/merge") => {
            let body: TaskIdBody = match parse_json_body(&req.body) {
                Ok(b) => b,
                Err(res) => return res,
            };
            match engine.worktree_human_merge(&body.task_id).await {
                Ok(out) => json_response(200, &out),
                Err(e) => orch_error_response(e),
            }
        }
        ("POST", "/plugins/dsh-task-manager/owner/rollover") => {
            let body: ProjectOnlyBody = match parse_json_body(&req.body) {
                Ok(b) => b,
                Err(res) => return res,
            };
            match engine.rollover_owner_session(&body.project).await {
                Ok(out) => json_response(200, &out),
                Err(e) => orch_error_response(e),
            }
        }
        ("GET", "/plugins/dsh-task-manager/structure-review") => {
            let Some(proj) = query_param(&req.query, "project") else {
                return error_response(400, "INVALID_INPUT", "project query param is required");
            };
            match engine.run_structure_review(&proj) {
                Ok(out) => json_response(200, &out),
                Err(e) => orch_error_response(e),
            }
        }
        ("POST", "/plugins/dsh-task-manager/structure-review") => {
            let body: ProjectOnlyBody = match parse_json_body(&req.body) {
                Ok(b) => b,
                Err(res) => return res,
            };
            match engine.run_structure_review(&body.project) {
                Ok(out) => json_response(200, &out),
                Err(e) => orch_error_response(e),
            }
        }
        ("GET", "/plugins/dsh-task-manager/evidence") => {
            let Some(tid) = query_param(&req.query, "taskId") else {
                return error_response(400, "INVALID_INPUT", "taskId query param is required");
            };
            match engine.list_task_evidence(&tid) {
                Ok(items) => json_response(200, &json!({ "taskId": tid, "evidence": items })),
                Err(e) => orch_error_response(e),
            }
        }
        ("POST", "/plugins/dsh-task-manager/self-check") => {
            let body: SelfCheckBody = match parse_json_body(&req.body) {
                Ok(b) => b,
                Err(res) => return res,
            };
            match engine
                .submit_self_check_gate(&body.task_id, body.exit_code, body.commands, body.summary)
                .await
            {
                Ok(task) => json_response(200, &json!({ "ok": true, "task": task })),
                Err(e) => orch_error_response(e),
            }
        }
        ("POST", "/plugins/dsh-task-manager/stuck-notify") => {
            let body: StuckNotifyBody = match parse_json_body(&req.body) {
                Ok(b) => b,
                Err(res) => return res,
            };
            match engine.raise_stuck_alert(
                &body.task_id,
                body.why_stuck,
                body.problem_purpose,
                body.decision_options,
                body.recommended_choice,
            ) {
                Ok(task) => json_response(200, &json!({ "ok": true, "task": task })),
                Err(e) => orch_error_response(e),
            }
        }
        ("POST", "/plugins/dsh-task-manager/requirements") => {
            let body: CreateRequirementInput = match parse_json_body(&req.body) {
                Ok(b) => b,
                Err(res) => return res,
            };
            match engine.create_requirement_group(body) {
                Ok(req_group) => json_response(201, &req_group),
                Err(e) => orch_error_response(e),
            }
        }
        ("GET", "/plugins/dsh-task-manager/alerts") => match engine.alerts_view().await {
            Ok(view) => json_response(200, &view),
            Err(e) => orch_error_response(e),
        },
        ("POST", "/plugins/dsh-task-manager/alerts/ack") => {
            let body: AlertAckBody = match parse_json_body(&req.body) {
                Ok(b) => b,
                Err(res) => return res,
            };
            match engine.ack_alert(&body.key, body.by.as_deref()) {
                Ok(acked) => json_response(200, &json!({ "ok": true, "acked": acked })),
                Err(e) => orch_error_response(e),
            }
        }
        ("POST", "/plugins/dsh-task-manager/alerts/ack-all") => {
            let body: AlertAckAllBody = match parse_optional_json_body(&req.body) {
                Ok(b) => b,
                Err(res) => return res,
            };
            match engine.ack_all_alerts(body.by.as_deref()).await {
                Ok(acked) => json_response(200, &json!({ "ok": true, "acked": acked })),
                Err(e) => orch_error_response(e),
            }
        }
        ("POST", "/plugins/dsh-task-manager/alerts/snooze") => {
            let body: AlertSnoozeBody = match parse_json_body(&req.body) {
                Ok(b) => b,
                Err(res) => return res,
            };
            match engine
                .snooze_alert(&body.key, body.minutes.unwrap_or(30))
                .await
            {
                Ok(snoozed) => json_response(200, &json!({ "ok": true, "snoozed": snoozed })),
                Err(e) => orch_error_response(e),
            }
        }
        ("GET", "/plugins/dsh-task-manager/alerts/config") => match engine.notify_config() {
            Ok(cfg) => json_response(200, &cfg),
            Err(e) => orch_error_response(e),
        },
        ("PUT", "/plugins/dsh-task-manager/alerts/config") => {
            let cfg: crate::alerts::NotifyConfig = match parse_json_body(&req.body) {
                Ok(b) => b,
                Err(res) => return res,
            };
            match engine.save_notify_config(&cfg) {
                Ok(saved) => json_response(200, &saved),
                Err(e) => orch_error_response(e),
            }
        }
        ("POST", "/plugins/dsh-task-manager/alerts/wait-on") => {
            let body: AlertWaitOnBody = match parse_json_body(&req.body) {
                Ok(b) => b,
                Err(res) => return res,
            };
            match engine.set_task_wait_on(&body.task_id, body.wait_on) {
                Ok(task) => json_response(200, &json!({ "ok": true, "task": task })),
                Err(e) => orch_error_response(e),
            }
        }
        ("POST", "/plugins/dsh-task-manager/device-status") => {
            let body: DeviceStatusBody = match parse_json_body(&req.body) {
                Ok(b) => b,
                Err(res) => return res,
            };
            if body.project.trim().is_empty() || body.device_id.trim().is_empty() {
                return error_response(400, "INVALID_INPUT", "project and deviceId are required");
            }
            match engine.record_device_status(&DeviceStatusRow {
                device_id: body.device_id.trim().to_string(),
                project: body.project.trim().to_string(),
                task_id: body.task_id,
                online: body.online,
                note: body.note,
                updated_at: now_ms(),
            }) {
                Ok(()) => json_response(200, &json!({ "ok": true })),
                Err(e) => orch_error_response(e),
            }
        }
        _ => orch_error_response(OrchestratorError::new(
            ErrorCode::InternalError,
            "unhandled route dispatch",
        )),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::bridge::{
        BoxFuture, CreateSessionRequest, CreateSessionResponse, DeliverMessageRequest,
        DeliverMessageResponse, DeliveryTransport, EnsureWorkspaceSeatRequest, HostBridge,
        ProbeSessionResponse,
    };
    use crate::models::Result as OrchResult;
    use crate::orchestrator::EngineConfig;
    use crate::resume::StoredHeader;
    use crate::store::Store;
    use crate::workspaces::RawWorkspace;
    use std::sync::Arc;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use tempfile::TempDir;

    struct StubBridge(AtomicUsize);

    impl HostBridge for StubBridge {
        fn create_session(
            &self,
            _req: CreateSessionRequest,
        ) -> BoxFuture<'_, OrchResult<CreateSessionResponse>> {
            Box::pin(async move {
                let n = self.0.fetch_add(1, Ordering::Relaxed) + 1;
                Ok(CreateSessionResponse {
                    session_id: format!("h-{n}"),
                })
            })
        }
        fn deliver_message(
            &self,
            _req: DeliverMessageRequest,
        ) -> BoxFuture<'_, OrchResult<DeliverMessageResponse>> {
            Box::pin(async move {
                Ok(DeliverMessageResponse {
                    transport: DeliveryTransport::Live,
                })
            })
        }
        fn probe_session(
            &self,
            _session_id: String,
        ) -> BoxFuture<'_, OrchResult<ProbeSessionResponse>> {
            Box::pin(async move { Ok(ProbeSessionResponse::default()) })
        }
        fn list_workspaces(&self) -> BoxFuture<'_, OrchResult<Vec<RawWorkspace>>> {
            Box::pin(async move { Ok(Vec::new()) })
        }
        fn ensure_workspace_seat(
            &self,
            _req: EnsureWorkspaceSeatRequest,
        ) -> BoxFuture<'_, OrchResult<()>> {
            Box::pin(async move { Ok(()) })
        }
        fn list_stored_sessions(&self) -> BoxFuture<'_, OrchResult<Vec<StoredHeader>>> {
            Box::pin(async move { Ok(Vec::new()) })
        }
        fn list_archived_sessions(&self) -> BoxFuture<'_, OrchResult<Vec<String>>> {
            Box::pin(async move { Ok(Vec::new()) })
        }
        fn get_goal_phase(&self, _session_id: String) -> BoxFuture<'_, OrchResult<Option<String>>> {
            Box::pin(async move { Ok(None) })
        }
    }

    fn req(method: &str, path: &str, body: &str) -> HttpRequest {
        HttpRequest {
            method: method.into(),
            path: path.into(),
            query: String::new(),
            body: body.into(),
            content_type: Some("application/json; charset=utf-8".into()),
            body_too_large: false,
        }
    }

    #[tokio::test]
    async fn enforces_405_413_415_400_404_and_no_store_headers() {
        let tmp = TempDir::new().unwrap();
        let store = Arc::new(Store::open(tmp.path().join("state")).unwrap());
        let engine = TaskManagerEngine::new(
            store,
            Arc::new(StubBridge(AtomicUsize::new(0))),
            EngineConfig {
                process_cwd: tmp.path().to_path_buf(),
                home_dir: None,
            },
        );

        assert_eq!(route_paths().len(), 33);

        // guide/launch on a project without a manual guide -> 404
        let r_launch = handle_http(
            &engine,
            req(
                "POST",
                "/plugins/dsh-task-manager/guide/launch",
                r#"{"project":"/nope","gateId":"g"}"#,
            ),
        )
        .await;
        assert_eq!(r_launch.status, 404);
        // 批量验收通过的任务卡（带人工测试文档）：guide/launch 按 taskId 执行启动命令。
        let mut task = crate::models::TaskRecord {
            id: "t-guide-launch".into(),
            title: "带文档的任务".into(),
            content: "x".into(),
            project: tmp.path().to_string_lossy().to_string(),
            directory: tmp.path().to_string_lossy().to_string(),
            ..Default::default()
        };
        task.manual_guide = Some(crate::models::ManualAcceptanceGuide {
            launch: vec!["echo launch-ok".into()],
            device_notes: String::new(),
            features: vec![crate::models::FeaturePoint {
                name: "示例功能".into(),
                how_to_test: "点一下示例按钮".into(),
                expected: "页面出现「示例」".into(),
            }],
            reading_list: vec![crate::models::ReadingItem {
                title: "说明".into(),
                location: "README.md".into(),
                focus: "核对示例按钮".into(),
            }],
            pass_criteria: vec!["点示例按钮后页面出现「示例」字样".into()],
            changed_files: "README.md".into(),
            not_done: "无".into(),
            startup: None,
            running_services: None,
            restart_guide: None,
            user_steps: None,
            updated_at: 1,
        });
        engine.store.upsert_task(&task).unwrap();
        let r_task_launch = handle_http(
            &engine,
            req(
                "POST",
                "/plugins/dsh-task-manager/guide/launch",
                &format!(
                    r#"{{"project":"{}","taskId":"t-guide-launch"}}"#,
                    tmp.path().to_string_lossy()
                ),
            ),
        )
        .await;
        assert_eq!(r_task_launch.status, 200);
        let body = &r_task_launch.body;
        assert!(body.contains("launch-ok"), "unexpected body: {body}");
        // 没有人工测试文档的任务 -> 404（不崩、不误跑命令）
        let r_task_missing = handle_http(
            &engine,
            req(
                "POST",
                "/plugins/dsh-task-manager/guide/launch",
                &format!(
                    r#"{{"project":"{}","taskId":"nope"}}"#,
                    tmp.path().to_string_lossy()
                ),
            ),
        )
        .await;
        assert_eq!(r_task_missing.status, 404);

        // 404 unknown
        let r404 = handle_http(&engine, req("GET", "/plugins/dsh-task-manager/nope", "")).await;
        assert_eq!(r404.status, 404);
        assert_eq!(
            r404.headers.get("cache-control").map(String::as_str),
            Some("no-store")
        );

        // 405 + Allow
        let r405 = handle_http(
            &engine,
            req("POST", "/plugins/dsh-task-manager/state", "{}"),
        )
        .await;
        assert_eq!(r405.status, 405);
        assert_eq!(r405.headers.get("allow").map(String::as_str), Some("GET"));

        let r405_sd = handle_http(
            &engine,
            req("DELETE", "/plugins/dsh-task-manager/sidebar-done", ""),
        )
        .await;
        assert_eq!(r405_sd.status, 405);
        assert_eq!(
            r405_sd.headers.get("allow").map(String::as_str),
            Some("GET, PUT")
        );

        // 413 bodyTooLarge flag and >512 KiB body
        let mut big_flag = req("POST", "/plugins/dsh-task-manager/dispatch", "{}");
        big_flag.body_too_large = true;
        assert_eq!(handle_http(&engine, big_flag).await.status, 413);

        let big_body = "x".repeat(MAX_BODY_BYTES + 1);
        assert_eq!(
            handle_http(
                &engine,
                req("POST", "/plugins/dsh-task-manager/dispatch", &big_body)
            )
            .await
            .status,
            413
        );

        // 415 explicit non-JSON Content-Type on POST/PUT
        let mut bad_ct = req(
            "POST",
            "/plugins/dsh-task-manager/dispatch",
            r#"{"text":"hi"}"#,
        );
        bad_ct.content_type = Some("text/plain".into());
        assert_eq!(handle_http(&engine, bad_ct).await.status, 415);

        // 400 malformed JSON
        assert_eq!(
            handle_http(
                &engine,
                req("POST", "/plugins/dsh-task-manager/tasks", "{bad")
            )
            .await
            .status,
            400
        );
    }

    #[tokio::test]
    async fn exercises_all_10_routes_end_to_end() {
        let tmp = TempDir::new().unwrap();
        let store = Arc::new(Store::open(tmp.path().join("state")).unwrap());
        let engine = TaskManagerEngine::new(
            store,
            Arc::new(StubBridge(AtomicUsize::new(0))),
            EngineConfig {
                process_cwd: tmp.path().to_path_buf(),
                home_dir: None,
            },
        );
        let proj = tmp.path().join("proj").to_string_lossy().to_string();

        assert_eq!(
            handle_http(&engine, req("GET", "/plugins/dsh-task-manager/state", ""))
                .await
                .status,
            200
        );
        assert_eq!(
            handle_http(&engine, req("GET", "/plugins/dsh-task-manager/context", ""))
                .await
                .status,
            200
        );
        let plain_dispatch = handle_http(
            &engine,
            req(
                "POST",
                "/plugins/dsh-task-manager/dispatch",
                r#"{"text":"派发测试"}"#,
            ),
        )
        .await;
        assert_eq!(plain_dispatch.status, 200);
        let plain_dispatch_val: Value = serde_json::from_str(&plain_dispatch.body).unwrap();
        assert!(
            plain_dispatch_val.get("dispatchId").is_none(),
            "无附件派发不应产生 dispatchId"
        );
        assert_eq!(
            handle_http(
                &engine,
                req(
                    "POST",
                    "/plugins/dsh-task-manager/trigger",
                    r#"{"text":"触发测试","source":"hook"}"#
                )
            )
            .await
            .status,
            200
        );

        let create_body = json!({ "content": "做验收", "project": proj }).to_string();
        let created = handle_http(
            &engine,
            req("POST", "/plugins/dsh-task-manager/tasks", &create_body),
        )
        .await;
        assert_eq!(created.status, 201);
        let created_val: Value = serde_json::from_str(&created.body).unwrap();
        let tid = created_val["id"].as_str().unwrap().to_string();

        let start_res = handle_http(
            &engine,
            req(
                "POST",
                "/plugins/dsh-task-manager/start",
                &json!({ "taskId": tid }).to_string(),
            ),
        )
        .await;
        assert_eq!(start_res.status, 200);

        // Delete on running returns 409 TASK_RUNNING
        let del_running = handle_http(
            &engine,
            req(
                "POST",
                "/plugins/dsh-task-manager/status",
                &json!({ "taskId": tid, "action": "delete" }).to_string(),
            ),
        )
        .await;
        assert_eq!(del_running.status, 409);

        // Bulk retry failed accepts an optional project filter
        let retry_failed = handle_http(
            &engine,
            req(
                "POST",
                "/plugins/dsh-task-manager/retry-failed",
                r#"{"project":"/nope"}"#,
            ),
        )
        .await;
        assert_eq!(retry_failed.status, 200);
        assert!(retry_failed.body.contains("\"retried\":[]"));

        // Add question via engine, then answer via HTTP
        let (_, q) = engine
            .add_question(&tid, "确认？", None, false)
            .await
            .unwrap();
        let ans_res = handle_http(
            &engine,
            req(
                "POST",
                "/plugins/dsh-task-manager/answer",
                &json!({ "taskId": tid, "questionId": q.id, "text": "确认" }).to_string(),
            ),
        )
        .await;
        assert_eq!(ans_res.status, 200);

        // Sidebar done PUT + GET
        let put_sd = handle_http(
            &engine,
            req(
                "PUT",
                "/plugins/dsh-task-manager/sidebar-done",
                r#"{"shown":["s1"],"unread":["s1"]}"#,
            ),
        )
        .await;
        assert_eq!(put_sd.status, 200);
        let get_sd = handle_http(
            &engine,
            req("GET", "/plugins/dsh-task-manager/sidebar-done", ""),
        )
        .await;
        assert_eq!(get_sd.status, 200);
        assert!(get_sd.body.contains("s1"));

        // Reconcile accepts empty body without Content-Type
        let mut rec = req("POST", "/plugins/dsh-task-manager/reconcile", "");
        rec.content_type = None;
        assert_eq!(handle_http(&engine, rec).await.status, 200);
    }

    #[tokio::test]
    async fn create_task_accepts_attachments_and_rejects_invalid_ones() {
        let tmp = TempDir::new().unwrap();
        let store = Arc::new(Store::open(tmp.path().join("state")).unwrap());
        let engine = TaskManagerEngine::new(
            store,
            Arc::new(StubBridge(AtomicUsize::new(0))),
            EngineConfig {
                process_cwd: tmp.path().to_path_buf(),
                home_dir: None,
            },
        );
        let proj = tmp.path().join("proj").to_string_lossy().to_string();
        let hex = "a".repeat(64);
        let valid = json!({
            "content": "带附件任务",
            "project": proj,
            "attachments": [
                {
                    "kind": "image",
                    "attachment": {
                        "attachmentId": format!("sha256:{hex}"),
                        "mediaType": "image/png",
                        "bytes": 1234,
                        "width": 640,
                        "height": 480,
                        "name": "shot.png"
                    },
                    "addedAt": 100
                },
                {
                    "kind": "file",
                    "attachment": {
                        "attachmentId": format!("sha256:{}", "b".repeat(64)),
                        "name": "demo.mp4",
                        "bytes": 52_428_800
                    }
                }
            ]
        })
        .to_string();
        let created = handle_http(
            &engine,
            req("POST", "/plugins/dsh-task-manager/tasks", &valid),
        )
        .await;
        assert_eq!(created.status, 201);
        let body: Value = serde_json::from_str(&created.body).unwrap();
        assert_eq!(body["attachments"].as_array().unwrap().len(), 2);
        assert_eq!(body["attachments"][0]["kind"], "image");
        assert_eq!(body["attachments"][1]["attachment"]["name"], "demo.mp4");

        let bad = json!({
            "content": "坏附件任务",
            "project": proj,
            "attachments": [{ "kind": "file", "attachment": { "attachmentId": "bad", "name": "x.bin", "bytes": 1 } }]
        })
        .to_string();
        let rejected = handle_http(
            &engine,
            req("POST", "/plugins/dsh-task-manager/tasks", &bad),
        )
        .await;
        assert_eq!(rejected.status, 400);
        let err_body: Value = serde_json::from_str(&rejected.body).unwrap();
        assert_eq!(err_body["code"], "INVALID_INPUT");

        let dispatch_body = json!({
            "text": "派发带附件任务",
            "attachments": [
                {
                    "kind": "file",
                    "attachment": {
                        "attachmentId": format!("sha256:{}", "c".repeat(64)),
                        "name": "clip.mp4",
                        "bytes": 1024
                    }
                }
            ]
        })
        .to_string();
        let dispatched = handle_http(
            &engine,
            req("POST", "/plugins/dsh-task-manager/dispatch", &dispatch_body),
        )
        .await;
        assert_eq!(dispatched.status, 200);
        let dispatch_result: Value = serde_json::from_str(&dispatched.body).unwrap();
        assert!(
            dispatch_result["dispatchId"]
                .as_str()
                .unwrap()
                .starts_with("dsp-")
        );

        let bad_dispatch = json!({
            "text": "坏附件派发",
            "attachments": [{ "kind": "file", "attachment": { "attachmentId": "bad", "name": "x.bin", "bytes": 1 } }]
        })
        .to_string();
        let rejected_dispatch = handle_http(
            &engine,
            req("POST", "/plugins/dsh-task-manager/dispatch", &bad_dispatch),
        )
        .await;
        assert_eq!(rejected_dispatch.status, 400);
    }
}
