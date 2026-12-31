//! Bidirectional NDJSON-RPC stdio transport, 8-callback `RpcHostBridge`,
//! and the 11-method Node -> Rust RPC dispatcher (contracts.md Sections 5-6).

use crate::bridge::{
    BoxFuture, CreateSessionRequest, CreateSessionResponse, DeliverMessageRequest,
    DeliverMessageResponse, EnsureWorkspaceSeatRequest, HostBridge, ProbeSessionResponse, host_err,
};
use crate::http::{self, HttpRequest};
use crate::models::{ErrorCode, OrchestratorError, Result, ToolRole, VERSION};
use crate::orchestrator::TaskManagerEngine;
use crate::resume::{LiveAgent, StoredHeader};
use crate::tools;
use crate::workspaces::RawWorkspace;
use serde::de::{DeserializeOwned, IgnoredAny};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use std::collections::HashMap;
use std::io::{self, ErrorKind};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::io::{AsyncBufRead, AsyncBufReadExt, AsyncRead, AsyncWrite, AsyncWriteExt, BufReader};
use tokio::sync::{mpsc, oneshot};
use tokio::task::JoinSet;

/// Default per-call timeout for Rust -> Node host callbacks.
pub const DEFAULT_HOST_TIMEOUT: Duration = Duration::from_secs(120);

/// Default maximum bytes allowed for a single inbound NDJSON line (16 MiB).
pub const MAX_LINE_BYTES: usize = 16 * 1024 * 1024;

/// Default grace window for in-flight handlers during shutdown/EOF.
pub const DEFAULT_SHUTDOWN_GRACE: Duration = Duration::from_secs(2);

const WRITE_CHANNEL_CAPACITY: usize = 1024;

/// Async request dispatcher for inbound Node -> Rust RPC requests.
pub type RequestHandler =
    Arc<dyn Fn(String, Value) -> BoxFuture<'static, Result<Value>> + Send + Sync>;

#[derive(Debug, Clone, Copy)]
pub struct RpcServerConfig {
    pub host_timeout: Duration,
    pub max_line_bytes: usize,
    pub shutdown_grace: Duration,
}

impl Default for RpcServerConfig {
    fn default() -> Self {
        Self {
            host_timeout: DEFAULT_HOST_TIMEOUT,
            max_line_bytes: MAX_LINE_BYTES,
            shutdown_grace: DEFAULT_SHUTDOWN_GRACE,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RpcError {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub code: Option<String>,
    #[serde(default)]
    pub message: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<u16>,
}

impl RpcError {
    pub fn from_orchestrator(err: &OrchestratorError) -> Self {
        Self {
            code: Some(err.code.as_str().to_string()),
            message: err.message.clone(),
            status: Some(err.code.http_status()),
        }
    }

    fn into_orchestrator(self) -> OrchestratorError {
        let msg = if self.message.is_empty() {
            self.code
                .as_deref()
                .unwrap_or("host callback failed")
                .to_string()
        } else {
            self.message
        };
        host_err(self.code.as_deref(), msg)
    }
}

fn default_params() -> Value {
    Value::Object(Map::new())
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type")]
pub enum RpcFrame {
    #[serde(rename = "req")]
    Req {
        id: u64,
        method: String,
        #[serde(default = "default_params")]
        params: Value,
    },
    #[serde(rename = "res")]
    Res {
        id: u64,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        result: Option<Value>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        error: Option<RpcError>,
    },
    #[serde(rename = "host_req")]
    HostReq {
        id: u64,
        method: String,
        params: Value,
    },
    #[serde(rename = "host_res")]
    HostRes {
        id: u64,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        result: Option<Value>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        error: Option<RpcError>,
    },
}

struct PendingState {
    closed: bool,
    closed_reason: Option<String>,
    tx: Option<mpsc::Sender<String>>,
    waiters: HashMap<u64, oneshot::Sender<Result<Value>>>,
}

struct RpcClientInner {
    next_id: AtomicU64,
    state: Mutex<PendingState>,
}

struct PendingGuard<'a> {
    inner: &'a RpcClientInner,
    id: u64,
    armed: bool,
}

impl Drop for PendingGuard<'_> {
    fn drop(&mut self) {
        if self.armed {
            let mut state = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
            state.waiters.remove(&self.id);
        }
    }
}

/// Cloneable client handle for issuing Rust -> Node `host_req` callbacks.
#[derive(Clone)]
pub struct RpcClient {
    inner: Arc<RpcClientInner>,
    timeout: Duration,
}

impl RpcClient {
    fn new(tx: mpsc::Sender<String>, timeout: Duration) -> Self {
        Self {
            inner: Arc::new(RpcClientInner {
                next_id: AtomicU64::new(1),
                state: Mutex::new(PendingState {
                    closed: false,
                    closed_reason: None,
                    tx: Some(tx),
                    waiters: HashMap::new(),
                }),
            }),
            timeout,
        }
    }

    /// Issue a `host_req` callback and await its matching `host_res`.
    pub async fn call_host<P: Serialize, R: DeserializeOwned>(
        &self,
        method: &str,
        params: &P,
    ) -> Result<R> {
        let params_val = serde_json::to_value(params).map_err(|e| {
            OrchestratorError::new(
                ErrorCode::InvalidInput,
                format!("failed to serialize host_req params for {method}: {e}"),
            )
        })?;
        let id = self.inner.next_id.fetch_add(1, Ordering::Relaxed);
        let line = encode_frame(&RpcFrame::HostReq {
            id,
            method: method.to_string(),
            params: params_val,
        })
        .map_err(|e| {
            OrchestratorError::new(
                ErrorCode::InternalError,
                format!("failed to encode host_req frame for {method}: {e}"),
            )
        })?;

        let (resp_tx, resp_rx) = oneshot::channel();
        let tx = {
            let mut state = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
            if state.closed {
                let reason = state
                    .closed_reason
                    .as_deref()
                    .unwrap_or("rpc transport closed");
                return Err(OrchestratorError::new(
                    ErrorCode::DeliveryUnavailable,
                    format!("host_req {method} failed: {reason}"),
                ));
            }
            let Some(tx) = state.tx.clone() else {
                return Err(OrchestratorError::new(
                    ErrorCode::DeliveryUnavailable,
                    format!("host_req {method} failed: rpc writer closed"),
                ));
            };
            state.waiters.insert(id, resp_tx);
            tx
        };

        let mut guard = PendingGuard {
            inner: &self.inner,
            id,
            armed: true,
        };

        let call_fut = async {
            tx.send(line).await.map_err(|_| {
                OrchestratorError::new(
                    ErrorCode::DeliveryUnavailable,
                    format!("host_req {method} failed: rpc writer channel closed"),
                )
            })?;
            resp_rx.await.map_err(|_| {
                OrchestratorError::new(
                    ErrorCode::DeliveryUnavailable,
                    format!("host_req {method} failed: host response channel closed"),
                )
            })?
        };

        let raw = match tokio::time::timeout(self.timeout, call_fut).await {
            Ok(Ok(val)) => {
                guard.armed = false;
                val
            }
            Ok(Err(err)) => return Err(err),
            Err(_) => {
                return Err(OrchestratorError::new(
                    ErrorCode::DeliveryUnavailable,
                    format!(
                        "host_req {method} (id={id}) timed out after {}ms",
                        self.timeout.as_millis()
                    ),
                ));
            }
        };

        serde_json::from_value(raw).map_err(|e| {
            OrchestratorError::new(
                ErrorCode::DeliveryUnavailable,
                format!("invalid host_res payload for {method}: {e}"),
            )
        })
    }

    fn resolve_host_res(&self, id: u64, outcome: Result<Value>) {
        let waiter = {
            let mut state = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
            state.waiters.remove(&id)
        };
        match waiter {
            Some(tx) => {
                let _ = tx.send(outcome);
            }
            None => {
                eprintln!("[rpc] ignoring host_res for unknown or expired id={id}");
            }
        }
    }

    fn close_pending(&self, reason: impl Into<String>) {
        let reason = reason.into();
        let waiters = {
            let mut state = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
            state.closed = true;
            if state.closed_reason.is_none() {
                state.closed_reason = Some(reason.clone());
            }
            state.tx.take();
            std::mem::take(&mut state.waiters)
        };
        for (_, tx) in waiters {
            let _ = tx.send(Err(OrchestratorError::new(
                ErrorCode::DeliveryUnavailable,
                reason.clone(),
            )));
        }
    }
}

/// 8-callback `HostBridge` backed by `RpcClient`.
#[derive(Clone)]
pub struct RpcHostBridge {
    client: RpcClient,
}

impl RpcHostBridge {
    fn new(client: RpcClient) -> Self {
        Self { client }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct SessionIdParams {
    session_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WorkspacesResponse {
    #[serde(default)]
    workspaces: Vec<RawWorkspace>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredSessionsResponse {
    #[serde(default)]
    sessions: Vec<StoredHeader>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ArchivedSessionsResponse {
    #[serde(default)]
    ids: Vec<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct GoalPhaseResponse {
    #[serde(default)]
    phase: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct TimelineProgressParams {
    session_ids: Vec<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct TimelineProgressResponse {
    #[serde(default)]
    summaries: std::collections::BTreeMap<String, crate::models::TimelineSessionSummary>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct SelectModelParams {
    session_id: String,
    provider: String,
    model: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ModelCatalogResponse {
    #[serde(default)]
    models: Vec<crate::models::ModelCatalogEntry>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SelectModelResponse {
    #[serde(default)]
    ok: bool,
    #[serde(default)]
    error: Option<String>,
}

impl HostBridge for RpcHostBridge {
    fn create_session(
        &self,
        req: CreateSessionRequest,
    ) -> BoxFuture<'_, Result<CreateSessionResponse>> {
        Box::pin(async move { self.client.call_host("createSession", &req).await })
    }

    fn deliver_message(
        &self,
        req: DeliverMessageRequest,
    ) -> BoxFuture<'_, Result<DeliverMessageResponse>> {
        Box::pin(async move { self.client.call_host("deliverMessage", &req).await })
    }

    fn probe_session(&self, session_id: String) -> BoxFuture<'_, Result<ProbeSessionResponse>> {
        Box::pin(async move {
            self.client
                .call_host("probeSession", &SessionIdParams { session_id })
                .await
        })
    }

    fn list_workspaces(&self) -> BoxFuture<'_, Result<Vec<RawWorkspace>>> {
        Box::pin(async move {
            let res: WorkspacesResponse =
                self.client.call_host("listWorkspaces", &json!({})).await?;
            Ok(res.workspaces)
        })
    }

    fn ensure_workspace_seat(&self, req: EnsureWorkspaceSeatRequest) -> BoxFuture<'_, Result<()>> {
        Box::pin(async move {
            let _: IgnoredAny = self.client.call_host("ensureWorkspaceSeat", &req).await?;
            Ok(())
        })
    }

    fn list_stored_sessions(&self) -> BoxFuture<'_, Result<Vec<StoredHeader>>> {
        Box::pin(async move {
            let res: StoredSessionsResponse = self
                .client
                .call_host("listStoredSessions", &json!({}))
                .await?;
            Ok(res.sessions)
        })
    }

    fn list_archived_sessions(&self) -> BoxFuture<'_, Result<Vec<String>>> {
        Box::pin(async move {
            let res: ArchivedSessionsResponse = self
                .client
                .call_host("listArchivedSessions", &json!({}))
                .await?;
            Ok(res.ids)
        })
    }

    fn get_goal_phase(&self, session_id: String) -> BoxFuture<'_, Result<Option<String>>> {
        Box::pin(async move {
            let res: GoalPhaseResponse = self
                .client
                .call_host("getGoalPhase", &SessionIdParams { session_id })
                .await?;
            Ok(res.phase)
        })
    }

    fn read_timeline_progress(
        &self,
        session_ids: Vec<String>,
    ) -> BoxFuture<
        '_,
        Result<std::collections::BTreeMap<String, crate::models::TimelineSessionSummary>>,
    > {
        Box::pin(async move {
            if session_ids.is_empty() {
                return Ok(std::collections::BTreeMap::new());
            }
            let res: TimelineProgressResponse = self
                .client
                .call_host(
                    "readTimelineProgress",
                    &TimelineProgressParams { session_ids },
                )
                .await?;
            Ok(res.summaries)
        })
    }

    fn select_model(
        &self,
        session_id: String,
        provider: String,
        model: String,
    ) -> BoxFuture<'_, Result<()>> {
        Box::pin(async move {
            let res: SelectModelResponse = self
                .client
                .call_host(
                    "selectModel",
                    &SelectModelParams {
                        session_id,
                        provider,
                        model,
                    },
                )
                .await?;
            if !res.ok {
                return Err(OrchestratorError::new(
                    ErrorCode::InternalError,
                    res.error
                        .unwrap_or_else(|| "the host refused to apply the model".into()),
                ));
            }
            Ok(())
        })
    }

    fn list_model_catalog(&self) -> BoxFuture<'_, Result<Vec<crate::models::ModelCatalogEntry>>> {
        Box::pin(async move {
            let res: ModelCatalogResponse = self
                .client
                .call_host("listModelCatalog", &json!({}))
                .await?;
            Ok(res.models)
        })
    }
}

// --- 11-Method RPC Dispatcher (contracts.md Section 5) ---

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ToolSpecsParams {
    #[serde(default)]
    role: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ToolCallParams {
    name: String,
    #[serde(default = "default_params")]
    args: Value,
    #[serde(default)]
    caller_session_id: Option<String>,
    #[serde(default)]
    role: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ResumeEventParams {
    session_id: String,
    #[serde(default)]
    origin: Option<String>,
    event_type: String,
    #[serde(default)]
    reason: Option<Value>,
    #[serde(default)]
    reply_text: Option<String>,
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ResumeSweepParams {
    #[serde(default)]
    headers: Option<Vec<StoredHeader>>,
    #[serde(default)]
    archived_ids: Vec<String>,
    #[serde(default)]
    live_ids: Vec<String>,
    #[serde(default)]
    live_agents: Vec<LiveAgent>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ResumeDropParams {
    session_id: String,
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ResumeClassifyErrorParams {
    #[serde(default)]
    code: Option<String>,
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    message: Option<String>,
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ResumeCheckGoalParams {
    #[serde(default)]
    phase: Option<String>,
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ResumeCheckLiveParams {
    #[serde(default)]
    status: Option<String>,
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct TaskAttachmentRefParams {
    #[serde(default)]
    task_id: String,
    #[serde(default, alias = "id")]
    attachment_id: String,
}

fn parse_role(raw: Option<&str>) -> Result<ToolRole> {
    match raw.map(str::trim).filter(|s| !s.is_empty()) {
        None => Ok(ToolRole::General),
        Some(s) => ToolRole::parse(s).ok_or_else(|| {
            OrchestratorError::new(ErrorCode::InvalidInput, format!("invalid tool role: {s}"))
        }),
    }
}

fn parse_params<T: DeserializeOwned>(method: &str, params: Value) -> Result<T> {
    let normalized = if params.is_null() { json!({}) } else { params };
    serde_json::from_value(normalized).map_err(|e| {
        OrchestratorError::new(
            ErrorCode::InvalidInput,
            format!("invalid params for {method}: {e}"),
        )
    })
}

/// Dispatch one Node -> Rust RPC method against `engine`.
pub async fn dispatch_rpc(
    engine: &TaskManagerEngine,
    method: &str,
    params: Value,
) -> Result<Value> {
    let internal =
        |e: serde_json::Error| OrchestratorError::new(ErrorCode::InternalError, e.to_string());
    match method {
        "engine.ping" => Ok(json!({ "ok": true, "version": VERSION })),
        "tool.specs" => {
            let p: ToolSpecsParams = parse_params(method, params)?;
            let role = parse_role(p.role.as_deref())?;
            serde_json::to_value(tools::specs(role)).map_err(internal)
        }
        "tool.call" => {
            let p: ToolCallParams = parse_params(method, params)?;
            if p.name.trim().is_empty() {
                return Err(OrchestratorError::new(
                    ErrorCode::InvalidInput,
                    "tool.call requires name",
                ));
            }
            let role = parse_role(p.role.as_deref())?;
            let caller = p
                .caller_session_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty());
            let out = tools::call(engine, &p.name, p.args, caller, role).await?;
            serde_json::to_value(out).map_err(internal)
        }
        "http.routes" => Ok(json!({ "routes": http::route_paths() })),
        "http.handle" => {
            let req: HttpRequest = parse_params(method, params)?;
            let res = http::handle_http(engine, req).await;
            serde_json::to_value(res).map_err(internal)
        }
        "task.question_answer" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Query { task_id: String, question_id: String }
            let query: Query = parse_params(method, params)?;
            let task = engine.store.get_task(&query.task_id)?.ok_or_else(|| {
                OrchestratorError::new(ErrorCode::TaskNotFound, "task no longer exists")
            })?;
            let question = task.questions.iter().find(|q| q.id == query.question_id).ok_or_else(|| {
                OrchestratorError::new(ErrorCode::QuestionNotFound, "question no longer exists")
            })?;
            let Some(answer) = &question.answer else { return Ok(Value::Null) };
            if engine.pending_answers(&task, false)? { return Ok(Value::Null); }
            Ok(json!({ "text": answer.text, "question": question, "task": task }))
        }
        "task.attachment_ref" => {
            let p: TaskAttachmentRefParams = parse_params(method, params)?;
            let attachment = engine.attachment_ref(&p.task_id, &p.attachment_id)?;
            Ok(json!({ "attachment": attachment }))
        }
        "resume.event" => {
            let p: ResumeEventParams = parse_params(method, params)?;
            let origin = p.origin.as_deref().map(str::trim).filter(|s| !s.is_empty());
            let decision = engine
                .record_session_event(
                    &p.session_id,
                    origin,
                    &p.event_type,
                    p.reason.as_ref(),
                    p.reply_text.as_deref(),
                )
                .await?;
            Ok(json!({ "decision": decision }))
        }
        "resume.sweep_select" => {
            let p: ResumeSweepParams = parse_params(method, params)?;
            let sel = engine.sweep_select(
                p.headers.as_deref(),
                &p.archived_ids,
                &p.live_ids,
                &p.live_agents,
            )?;
            serde_json::to_value(sel).map_err(internal)
        }
        "resume.drop" => {
            let p: ResumeDropParams = parse_params(method, params)?;
            engine.drop_turn(&p.session_id)?;
            Ok(json!({ "ok": true }))
        }
        "resume.classify_error" => {
            let p: ResumeClassifyErrorParams = parse_params(method, params)?;
            let writer_held =
                engine.classify_error(p.code.as_deref(), p.name.as_deref(), p.message.as_deref());
            Ok(json!({ "writerHeld": writer_held }))
        }
        "resume.check_goal" => {
            let p: ResumeCheckGoalParams = parse_params(method, params)?;
            let blocks = engine.check_goal(p.phase.as_deref());
            Ok(json!({ "blocks": blocks }))
        }
        "resume.check_live" => {
            let p: ResumeCheckLiveParams = parse_params(method, params)?;
            let needs_resume = engine.check_live(p.status.as_deref());
            Ok(json!({ "needsResume": needs_resume }))
        }
        other => Err(OrchestratorError::new(
            ErrorCode::InvalidInput,
            format!("unknown RPC method: {other}"),
        )),
    }
}

// --- NDJSON Framing & Server Loop ---

pub fn encode_frame(frame: &RpcFrame) -> serde_json::Result<String> {
    let mut line = serde_json::to_string(frame)?;
    line.push('\n');
    Ok(line)
}

enum BoundedLine {
    Eof,
    Line(Vec<u8>),
    TooLong,
}

async fn read_line_bounded<R: AsyncBufRead + Unpin>(
    reader: &mut R,
    max_bytes: usize,
) -> io::Result<BoundedLine> {
    let mut buf = Vec::new();
    let mut exceeded = false;
    loop {
        let available = reader.fill_buf().await?;
        if available.is_empty() {
            if exceeded {
                return Ok(BoundedLine::TooLong);
            }
            if buf.is_empty() {
                return Ok(BoundedLine::Eof);
            }
            return Ok(BoundedLine::Line(buf));
        }
        if let Some(pos) = available.iter().position(|&b| b == b'\n') {
            if !exceeded {
                let chunk = &available[..pos];
                if buf.len().saturating_add(chunk.len()) > max_bytes {
                    exceeded = true;
                    buf.clear();
                } else {
                    buf.extend_from_slice(chunk);
                }
            }
            reader.consume(pos + 1);
            return Ok(if exceeded {
                BoundedLine::TooLong
            } else {
                BoundedLine::Line(buf)
            });
        }
        let len = available.len();
        if !exceeded {
            if buf.len().saturating_add(len) > max_bytes {
                exceeded = true;
                buf.clear();
                buf.shrink_to_fit();
            } else {
                buf.extend_from_slice(available);
            }
        }
        reader.consume(len);
    }
}

fn spawn_writer<W>(
    mut writer: W,
    mut rx: mpsc::Receiver<String>,
    client: RpcClient,
) -> tokio::task::JoinHandle<io::Result<()>>
where
    W: AsyncWrite + Unpin + Send + 'static,
{
    tokio::spawn(async move {
        while let Some(line) = rx.recv().await {
            if let Err(err) = async {
                writer.write_all(line.as_bytes()).await?;
                writer.flush().await
            }
            .await
            {
                client.close_pending(format!("rpc writer failed: {err}"));
                return Err(err);
            }
        }
        let _ = writer.flush().await;
        Ok(())
    })
}

async fn drain_in_flight(in_flight: &mut JoinSet<()>, grace: Duration) {
    if in_flight.is_empty() {
        return;
    }
    let wait_all = async {
        while let Some(res) = in_flight.join_next().await {
            if let Err(err) = res
                && err.is_panic()
            {
                eprintln!("[rpc] handler task panicked: {err}");
            }
        }
    };
    if tokio::time::timeout(grace, wait_all).await.is_err() {
        in_flight.shutdown().await;
    }
}

/// Run bidirectional NDJSON-RPC loop over arbitrary async reader/writer streams.
pub async fn serve_stdio<R, W>(
    reader: R,
    writer: W,
    make_handler: impl FnOnce(Arc<dyn HostBridge>) -> RequestHandler,
) -> io::Result<()>
where
    R: AsyncRead + Unpin,
    W: AsyncWrite + Unpin + Send + 'static,
{
    serve_stdio_with_config(reader, writer, RpcServerConfig::default(), make_handler).await
}

/// Configurable variant of [`serve_stdio`] for custom timeout/line-limit/shutdown-grace.
pub async fn serve_stdio_with_config<R, W>(
    reader: R,
    writer: W,
    config: RpcServerConfig,
    make_handler: impl FnOnce(Arc<dyn HostBridge>) -> RequestHandler,
) -> io::Result<()>
where
    R: AsyncRead + Unpin,
    W: AsyncWrite + Unpin + Send + 'static,
{
    let (tx, rx) = mpsc::channel::<String>(WRITE_CHANNEL_CAPACITY);
    let client = RpcClient::new(tx.clone(), config.host_timeout);
    let bridge: Arc<dyn HostBridge> = Arc::new(RpcHostBridge::new(client.clone()));
    let handler = make_handler(bridge);
    let writer_handle = spawn_writer(writer, rx, client.clone());

    let mut buf_reader = BufReader::new(reader);
    let mut in_flight: JoinSet<()> = JoinSet::new();
    let mut read_err: Option<io::Error> = None;
    let mut close_reason = "rpc reader reached EOF";

    loop {
        match read_line_bounded(&mut buf_reader, config.max_line_bytes).await {
            Ok(BoundedLine::Eof) => break,
            Ok(BoundedLine::TooLong) => {
                eprintln!(
                    "[rpc] ignoring inbound line exceeding {} bytes",
                    config.max_line_bytes
                );
                continue;
            }
            Err(err) => {
                read_err = Some(err);
                close_reason = "rpc reader failed";
                break;
            }
            Ok(BoundedLine::Line(raw)) => {
                let text = match String::from_utf8(raw) {
                    Ok(s) => s,
                    Err(err) => {
                        eprintln!("[rpc] ignoring non-UTF-8 inbound line: {err}");
                        continue;
                    }
                };
                let trimmed = text.trim();
                if trimmed.is_empty() {
                    continue;
                }
                let frame: RpcFrame = match serde_json::from_str(trimmed) {
                    Ok(frame) => frame,
                    Err(err) => {
                        eprintln!("[rpc] ignoring malformed inbound JSON frame: {err}");
                        continue;
                    }
                };

                match frame {
                    RpcFrame::HostRes { id, result, error } => {
                        let outcome = match error {
                            Some(err) => Err(err.into_orchestrator()),
                            None => Ok(result.unwrap_or(Value::Null)),
                        };
                        client.resolve_host_res(id, outcome);
                    }
                    RpcFrame::Req { id, method, params } => {
                        if method == "shutdown" {
                            if let Ok(line) = encode_frame(&RpcFrame::Res {
                                id,
                                result: Some(json!({ "ok": true })),
                                error: None,
                            }) {
                                let _ = tokio::time::timeout(config.shutdown_grace, tx.send(line))
                                    .await;
                            }
                            close_reason = "rpc server shutting down";
                            break;
                        }

                        while let Some(res) = in_flight.try_join_next() {
                            if let Err(err) = res
                                && err.is_panic()
                            {
                                eprintln!("[rpc] handler task panicked: {err}");
                            }
                        }

                        let handler = Arc::clone(&handler);
                        let res_tx = tx.clone();
                        in_flight.spawn(async move {
                            struct AbortOnDrop<T>(tokio::task::JoinHandle<T>);
                            impl<T> Drop for AbortOnDrop<T> {
                                fn drop(&mut self) {
                                    self.0.abort();
                                }
                            }
                            let mut inner =
                                AbortOnDrop(tokio::spawn(
                                    async move { handler(method, params).await },
                                ));
                            let outcome = match (&mut inner.0).await {
                                Ok(res) => res,
                                Err(join_err) => {
                                    let msg = if join_err.is_panic() {
                                        eprintln!("[rpc] handler panicked for id={id}: {join_err}");
                                        format!("internal handler panic: {join_err}")
                                    } else {
                                        format!("internal handler cancelled: {join_err}")
                                    };
                                    Err(OrchestratorError::new(ErrorCode::InternalError, msg))
                                }
                            };
                            let frame = match outcome {
                                Ok(val) => RpcFrame::Res {
                                    id,
                                    result: Some(val),
                                    error: None,
                                },
                                Err(err) => RpcFrame::Res {
                                    id,
                                    result: None,
                                    error: Some(RpcError::from_orchestrator(&err)),
                                },
                            };
                            match encode_frame(&frame) {
                                Ok(line) => {
                                    let _ = res_tx.send(line).await;
                                }
                                Err(err) => {
                                    eprintln!("[rpc] failed to encode res id={id}: {err}");
                                }
                            }
                        });
                    }
                    RpcFrame::Res { id, .. } => {
                        eprintln!("[rpc] ignoring unexpected inbound res frame id={id}");
                    }
                    RpcFrame::HostReq { id, method, .. } => {
                        eprintln!(
                            "[rpc] ignoring unexpected inbound host_req id={id} method={method}"
                        );
                    }
                }
            }
        }
    }

    client.close_pending(close_reason);
    drain_in_flight(&mut in_flight, config.shutdown_grace).await;
    drop(handler);
    drop(tx);

    let write_res = match writer_handle.await {
        Ok(res) => res,
        Err(err) => Err(io::Error::other(format!("rpc writer task failed: {err}"))),
    };

    if let Some(err) = read_err {
        return Err(err);
    }
    match write_res {
        Ok(()) => Ok(()),
        Err(err)
            if matches!(
                err.kind(),
                ErrorKind::BrokenPipe | ErrorKind::ConnectionReset | ErrorKind::UnexpectedEof
            ) =>
        {
            Ok(())
        }
        Err(err) => Err(err),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::bridge::{DeliveryTransport, MessageSourceKind};
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader, ReadHalf, WriteHalf, duplex};

    async fn send_frame(w: &mut WriteHalf<tokio::io::DuplexStream>, frame: &RpcFrame) {
        let line = encode_frame(frame).unwrap();
        w.write_all(line.as_bytes()).await.unwrap();
        w.flush().await.unwrap();
    }

    async fn recv_frame(r: &mut BufReader<ReadHalf<tokio::io::DuplexStream>>) -> RpcFrame {
        let mut line = String::new();
        let n = r.read_line(&mut line).await.unwrap();
        assert!(n > 0, "unexpected EOF while waiting for RPC frame");
        serde_json::from_str(line.trim()).unwrap()
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn bidirectional_roundtrip_all_8_host_callbacks_and_panic_safety() {
        let (peer_io, server_io) = duplex(64 * 1024);
        let (server_r, server_w) = tokio::io::split(server_io);
        let (peer_r, mut peer_w) = tokio::io::split(peer_io);
        let mut peer_r = BufReader::new(peer_r);

        let server = tokio::spawn(serve_stdio(server_r, server_w, |bridge| {
            Arc::new(move |method, _params| {
                let bridge = Arc::clone(&bridge);
                Box::pin(async move {
                    if method == "boom" {
                        panic!("intentional test panic");
                    }
                    let s = bridge
                        .create_session(CreateSessionRequest {
                            cwd: "/repo".into(),
                            agent_preset: "task-exec".into(),
                        })
                        .await?;
                    let d = bridge
                        .deliver_message(DeliverMessageRequest {
                            session_id: s.session_id.clone(),
                            text: "hi".into(),
                            source: MessageSourceKind::TaskManager,
                            attachments: Vec::new(),
                        })
                        .await?;
                    let p = bridge.probe_session(s.session_id.clone()).await?;
                    let ws = bridge.list_workspaces().await?;
                    bridge
                        .ensure_workspace_seat(EnsureWorkspaceSeatRequest {
                            path: "/repo".into(),
                            title: Some("repo".into()),
                            session_ids: vec![s.session_id.clone()],
                        })
                        .await?;
                    let stored = bridge.list_stored_sessions().await?;
                    let archived = bridge.list_archived_sessions().await?;
                    let phase = bridge.get_goal_phase(s.session_id.clone()).await?;
                    Ok(json!({
                        "sid": s.session_id,
                        "transport": d.transport,
                        "live": p.live,
                        "wsCount": ws.len(),
                        "storedCount": stored.len(),
                        "archivedCount": archived.len(),
                        "phase": phase,
                    }))
                })
            })
        }));

        // Trigger panic first and verify server stays alive.
        send_frame(
            &mut peer_w,
            &RpcFrame::Req {
                id: 1,
                method: "boom".into(),
                params: json!({}),
            },
        )
        .await;
        match recv_frame(&mut peer_r).await {
            RpcFrame::Res {
                id: 1,
                error: Some(err),
                ..
            } => assert_eq!(err.code.as_deref(), Some("INTERNAL_ERROR")),
            other => panic!("expected error res, got {other:?}"),
        }

        // Exercise all 8 host callbacks in sequence.
        send_frame(
            &mut peer_w,
            &RpcFrame::Req {
                id: 2,
                method: "all8".into(),
                params: json!({}),
            },
        )
        .await;
        let expected = [
            ("createSession", json!({ "sessionId": "s-1" })),
            ("deliverMessage", json!({ "transport": "live" })),
            (
                "probeSession",
                json!({ "live": true, "status": "running", "lastActivityMs": 1234 }),
            ),
            (
                "listWorkspaces",
                json!({ "workspaces": [{ "path": "/repo", "title": "repo" }] }),
            ),
            ("ensureWorkspaceSeat", json!({})),
            (
                "listStoredSessions",
                json!({ "sessions": [{ "id": "s-1" }] }),
            ),
            ("listArchivedSessions", json!({ "ids": ["old-1"] })),
            ("getGoalPhase", json!({ "phase": "active" })),
        ];
        for (expected_method, reply) in expected {
            match recv_frame(&mut peer_r).await {
                RpcFrame::HostReq { id, method, .. } => {
                    assert_eq!(method, expected_method);
                    send_frame(
                        &mut peer_w,
                        &RpcFrame::HostRes {
                            id,
                            result: Some(reply),
                            error: None,
                        },
                    )
                    .await;
                }
                other => panic!("expected host_req {expected_method}, got {other:?}"),
            }
        }
        match recv_frame(&mut peer_r).await {
            RpcFrame::Res {
                id: 2,
                result: Some(val),
                error: None,
            } => {
                assert_eq!(val["sid"], "s-1");
                assert_eq!(val["transport"], DeliveryTransport::Live.as_str());
                assert_eq!(val["live"], true);
                assert_eq!(val["wsCount"], 1);
                assert_eq!(val["storedCount"], 1);
                assert_eq!(val["archivedCount"], 1);
                assert_eq!(val["phase"], "active");
            }
            other => panic!("expected res id=2, got {other:?}"),
        }

        // Malformed line is ignored, then clean shutdown exits.
        peer_w.write_all(b"not-json\n").await.unwrap();
        send_frame(
            &mut peer_w,
            &RpcFrame::Req {
                id: 3,
                method: "shutdown".into(),
                params: json!({}),
            },
        )
        .await;
        assert!(matches!(
            recv_frame(&mut peer_r).await,
            RpcFrame::Res {
                id: 3,
                result: Some(_),
                error: None
            }
        ));
        server.await.unwrap().unwrap();
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn host_callback_timeout_surfaces_delivery_unavailable() {
        let (peer_io, server_io) = duplex(16 * 1024);
        let (server_r, server_w) = tokio::io::split(server_io);
        let (peer_r, mut peer_w) = tokio::io::split(peer_io);
        let mut peer_r = BufReader::new(peer_r);

        let cfg = RpcServerConfig {
            host_timeout: Duration::from_millis(50),
            ..RpcServerConfig::default()
        };
        let server = tokio::spawn(serve_stdio_with_config(server_r, server_w, cfg, |bridge| {
            Arc::new(move |_method, _params| {
                let bridge = Arc::clone(&bridge);
                Box::pin(async move {
                    let _ = bridge.list_workspaces().await?;
                    Ok(json!({}))
                })
            })
        }));

        send_frame(
            &mut peer_w,
            &RpcFrame::Req {
                id: 1,
                method: "slow".into(),
                params: json!({}),
            },
        )
        .await;
        assert!(matches!(
            recv_frame(&mut peer_r).await,
            RpcFrame::HostReq { .. }
        ));
        match recv_frame(&mut peer_r).await {
            RpcFrame::Res {
                id: 1,
                error: Some(err),
                ..
            } => {
                assert_eq!(err.code.as_deref(), Some("DELIVERY_UNAVAILABLE"));
            }
            other => panic!("expected timeout error, got {other:?}"),
        }
        peer_w.shutdown().await.unwrap();
        drop(peer_w);
        drop(peer_r);
        server.await.unwrap().unwrap();
    }
}
