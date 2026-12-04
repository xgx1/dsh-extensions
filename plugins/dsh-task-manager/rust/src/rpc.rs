use crate::bridge::{
    BoxFuture, CreateSessionRequest, CreateSessionResponse, DeliverMessageRequest,
    DeliverMessageResponse, EnsureWorkspaceSeatRequest, HostBridge, ModelCatalogEntry,
    ProbeSessionResponse, RawSessionRow, RawWorkspaceRow, SelectModelRequest,
    SubagentFollowupRequest, SubagentStartRequest, SubagentStartResponse, host_err,
};
use crate::models::{ErrorCode, OrchestratorError, Result};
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

    /// Return a handle sharing the same transport with a custom callback timeout.
    #[cfg(test)]
    pub(crate) fn with_timeout(&self, timeout: Duration) -> Self {
        Self {
            inner: Arc::clone(&self.inner),
            timeout,
        }
    }

    #[cfg(test)]
    pub(crate) fn timeout(&self) -> Duration {
        self.timeout
    }

    #[cfg(test)]
    pub(crate) fn pending_count(&self) -> usize {
        self.inner
            .state
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .waiters
            .len()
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
            // Register waiter before sending so an immediate host_res cannot race ahead.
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
                // Dropping guard removes the pending entry immediately.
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

    /// Wake all pending host callbacks and release the client's writer sender.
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

/// `HostBridge` implementation backed by `RpcClient` (`host_req` / `host_res`).
#[derive(Clone)]
pub struct RpcHostBridge {
    client: RpcClient,
}

impl RpcHostBridge {
    pub(crate) fn new(client: RpcClient) -> Self {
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
struct ModelsResponse {
    models: Vec<ModelCatalogEntry>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WorkspacesResponse {
    workspaces: Vec<RawWorkspaceRow>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SessionsResponse {
    sessions: Vec<RawSessionRow>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SessionCwdResponse {
    #[serde(default)]
    cwd: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ManagedSnapshotResponse {
    #[serde(default)]
    snapshot: Option<Value>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SessionEventsResponse {
    events: Vec<Value>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct LiveAgentResponse {
    live: bool,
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

    fn select_model(&self, req: SelectModelRequest) -> BoxFuture<'_, Result<()>> {
        Box::pin(async move {
            let _: IgnoredAny = self.client.call_host("selectModel", &req).await?;
            Ok(())
        })
    }

    fn list_model_catalog(&self) -> BoxFuture<'_, Result<Vec<ModelCatalogEntry>>> {
        Box::pin(async move {
            let res: ModelsResponse = self.client.call_host("listModelCatalog", &json!({})).await?;
            Ok(res.models)
        })
    }

    fn ensure_workspace_seat(&self, req: EnsureWorkspaceSeatRequest) -> BoxFuture<'_, Result<()>> {
        Box::pin(async move {
            let _: IgnoredAny = self.client.call_host("ensureWorkspaceSeat", &req).await?;
            Ok(())
        })
    }

    fn list_workspaces(&self) -> BoxFuture<'_, Result<Vec<RawWorkspaceRow>>> {
        Box::pin(async move {
            let res: WorkspacesResponse =
                self.client.call_host("listWorkspaces", &json!({})).await?;
            Ok(res.workspaces)
        })
    }

    fn list_sessions(&self) -> BoxFuture<'_, Result<Vec<RawSessionRow>>> {
        Box::pin(async move {
            let res: SessionsResponse = self.client.call_host("listSessions", &json!({})).await?;
            Ok(res.sessions)
        })
    }

    fn get_session_cwd(&self, session_id: String) -> BoxFuture<'_, Result<Option<String>>> {
        Box::pin(async move {
            let res: SessionCwdResponse = self
                .client
                .call_host("getSessionCwd", &SessionIdParams { session_id })
                .await?;
            Ok(res.cwd)
        })
    }

    fn read_managed_snapshot(&self) -> BoxFuture<'_, Result<Option<Value>>> {
        Box::pin(async move {
            let res: ManagedSnapshotResponse = self
                .client
                .call_host("readManagedSnapshot", &json!({}))
                .await?;
            Ok(res.snapshot)
        })
    }

    fn read_session_events(&self, session_id: String) -> BoxFuture<'_, Result<Vec<Value>>> {
        Box::pin(async move {
            let res: SessionEventsResponse = self
                .client
                .call_host("readSessionEvents", &SessionIdParams { session_id })
                .await?;
            Ok(res.events)
        })
    }

    fn subagent_start(
        &self,
        req: SubagentStartRequest,
    ) -> BoxFuture<'_, Result<SubagentStartResponse>> {
        Box::pin(async move { self.client.call_host("subagentStart", &req).await })
    }

    fn subagent_followup(&self, req: SubagentFollowupRequest) -> BoxFuture<'_, Result<()>> {
        Box::pin(async move {
            let _: IgnoredAny = self.client.call_host("subagentFollowup", &req).await?;
            Ok(())
        })
    }

    fn has_live_agent(&self, session_id: String) -> BoxFuture<'_, Result<bool>> {
        Box::pin(async move {
            let res: LiveAgentResponse = self
                .client
                .call_host("hasLiveAgent", &SessionIdParams { session_id })
                .await?;
            Ok(res.live)
        })
    }
}

fn encode_frame(frame: &RpcFrame) -> std::result::Result<String, serde_json::Error> {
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
                                let _ = tokio::time::timeout(
                                    config.shutdown_grace,
                                    tx.send(line),
                                )
                                .await;
                            }
                            close_reason = "rpc server shutting down";
                            break;
                        }

                        // Reap finished tasks so JoinSet stays bounded on long-lived servers.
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
                            let mut inner = AbortOnDrop(tokio::spawn(async move {
                                handler(method, params).await
                            }));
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
    use std::sync::atomic::AtomicUsize;
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader, ReadHalf, WriteHalf, duplex};
    use tokio::sync::Notify;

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
    async fn bidirectional_nested_create_session_round_trip() {
        let (peer_io, server_io) = duplex(64 * 1024);
        let (server_r, server_w) = tokio::io::split(server_io);
        let (peer_r, mut peer_w) = tokio::io::split(peer_io);
        let mut peer_r = BufReader::new(peer_r);

        let server = tokio::spawn(serve_stdio(server_r, server_w, |bridge| {
            Arc::new(move |method, params| {
                let bridge = Arc::clone(&bridge);
                Box::pin(async move {
                    assert_eq!(method, "dispatchTask");
                    let cwd = params["cwd"].as_str().unwrap().to_string();
                    let created = bridge
                        .create_session(CreateSessionRequest {
                            session_id: Some("req-sid".into()),
                            cwd,
                            agent_preset: "task-exec".into(),
                        })
                        .await?;
                    Ok(json!({ "createdSessionId": created.session_id }))
                })
            })
        }));

        send_frame(
            &mut peer_w,
            &RpcFrame::Req {
                id: 7,
                method: "dispatchTask".into(),
                params: json!({ "cwd": "/tmp/demo" }),
            },
        )
        .await;

        let host_req = recv_frame(&mut peer_r).await;
        let host_id = match host_req {
            RpcFrame::HostReq { id, method, params } => {
                assert_eq!(method, "createSession");
                assert_eq!(params["sessionId"], "req-sid");
                assert_eq!(params["cwd"], "/tmp/demo");
                assert_eq!(params["agentPreset"], "task-exec");
                id
            }
            other => panic!("expected host_req, got {other:?}"),
        };

        send_frame(
            &mut peer_w,
            &RpcFrame::HostRes {
                id: host_id,
                result: Some(json!({ "sessionId": "session-created-1" })),
                error: None,
            },
        )
        .await;

        let res = recv_frame(&mut peer_r).await;
        match res {
            RpcFrame::Res { id, result, error } => {
                assert_eq!(id, 7);
                assert!(error.is_none());
                assert_eq!(result.unwrap()["createdSessionId"], "session-created-1");
            }
            other => panic!("expected res, got {other:?}"),
        }

        send_frame(
            &mut peer_w,
            &RpcFrame::Req {
                id: 8,
                method: "shutdown".into(),
                params: json!({}),
            },
        )
        .await;
        let shutdown_res = recv_frame(&mut peer_r).await;
        assert!(matches!(
            shutdown_res,
            RpcFrame::Res { id: 8, result: Some(_), error: None }
        ));
        server.await.unwrap().unwrap();
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn all_14_host_bridge_methods_wire_contract() {
        let (peer_io, server_io) = duplex(128 * 1024);
        let (server_r, server_w) = tokio::io::split(server_io);
        let (peer_r, mut peer_w) = tokio::io::split(peer_io);
        let mut peer_r = BufReader::new(peer_r);

        let server = tokio::spawn(serve_stdio(server_r, server_w, |bridge| {
            Arc::new(move |method, _params| {
                let bridge = Arc::clone(&bridge);
                Box::pin(async move {
                    assert_eq!(method, "exerciseAll");
                    let c = bridge
                        .create_session(CreateSessionRequest {
                            session_id: None,
                            cwd: "/repo".into(),
                            agent_preset: "task-exec".into(),
                        })
                        .await?;
                    assert_eq!(c.session_id, "s-1");

                    let d = bridge
                        .deliver_message(DeliverMessageRequest {
                            session_id: "s-1".into(),
                            text: "hello".into(),
                            source: MessageSourceKind::TaskManager,
                        })
                        .await?;
                    assert_eq!(d.transport, DeliveryTransport::Live);

                    let p = bridge.probe_session("s-1".into()).await?;
                    assert!(p.live);
                    assert_eq!(p.last_activity_ms, Some(12345));

                    bridge
                        .select_model(SelectModelRequest {
                            session_id: "s-1".into(),
                            provider: "p".into(),
                            model: "m".into(),
                        })
                        .await?;

                    let models = bridge.list_model_catalog().await?;
                    assert_eq!(models.len(), 1);
                    assert_eq!(models[0].route, "p/m");

                    bridge
                        .ensure_workspace_seat(EnsureWorkspaceSeatRequest {
                            path: "/repo".into(),
                            title: "Repo".into(),
                            session_ids: vec!["s-1".into()],
                        })
                        .await?;

                    let workspaces = bridge.list_workspaces().await?;
                    assert_eq!(workspaces.len(), 1);
                    assert_eq!(workspaces[0].path.as_deref(), Some("/repo"));

                    let sessions = bridge.list_sessions().await?;
                    assert_eq!(sessions.len(), 1);
                    assert_eq!(sessions[0].id, "s-1");

                    let cwd = bridge.get_session_cwd("s-1".into()).await?;
                    assert_eq!(cwd.as_deref(), Some("/repo"));

                    let snap = bridge.read_managed_snapshot().await?;
                    assert_eq!(snap, Some(json!({ "tasks": [] })));

                    let events = bridge.read_session_events("s-1".into()).await?;
                    assert_eq!(events, vec![json!({ "kind": "msg" })]);

                    let sub = bridge
                        .subagent_start(SubagentStartRequest {
                            manager_session_id: "mgr-1".into(),
                            prompt: "audit".into(),
                            persona: "reviewer".into(),
                            deny_tools: vec!["bash".into()],
                            child_id: None,
                            label: None,
                        })
                        .await?;
                    assert_eq!(sub.session_id, "sub-1");

                    bridge
                        .subagent_followup(SubagentFollowupRequest {
                            manager_session_id: "mgr-1".into(),
                            session_id: "sub-1".into(),
                            text: "continue".into(),
                        })
                        .await?;

                    let live = bridge.has_live_agent("s-1".into()).await?;
                    assert!(live);

                    Ok(json!({ "ok": true }))
                })
            })
        }));

        send_frame(
            &mut peer_w,
            &RpcFrame::Req {
                id: 1,
                method: "exerciseAll".into(),
                params: json!({}),
            },
        )
        .await;

        let mut seen_methods = Vec::new();
        loop {
            match recv_frame(&mut peer_r).await {
                RpcFrame::HostReq { id, method, params } => {
                    seen_methods.push(method.clone());
                    let result = match method.as_str() {
                        "createSession" => {
                            assert_eq!(params["cwd"], "/repo");
                            assert!(params.get("sessionId").is_none());
                            json!({ "sessionId": "s-1" })
                        }
                        "deliverMessage" => {
                            assert_eq!(params["source"], "task-manager");
                            json!({ "transport": "live" })
                        }
                        "probeSession" => {
                            assert_eq!(params, json!({ "sessionId": "s-1" }));
                            json!({ "live": true, "lastActivityMs": 12345 })
                        }
                        "selectModel" => {
                            assert_eq!(params["provider"], "p");
                            assert_eq!(params["model"], "m");
                            Value::Null
                        }
                        "listModelCatalog" => {
                            assert_eq!(params, json!({}));
                            json!({ "models": [{ "route": "p/m", "name": "M" }] })
                        }
                        "ensureWorkspaceSeat" => {
                            assert_eq!(params["sessionIds"], json!(["s-1"]));
                            json!({})
                        }
                        "listWorkspaces" => {
                            assert_eq!(params, json!({}));
                            json!({ "workspaces": [{ "path": "/repo", "title": "Repo" }] })
                        }
                        "listSessions" => {
                            assert_eq!(params, json!({}));
                            json!({ "sessions": [{ "id": "s-1", "cwd": "/repo" }] })
                        }
                        "getSessionCwd" => {
                            assert_eq!(params, json!({ "sessionId": "s-1" }));
                            json!({ "cwd": "/repo" })
                        }
                        "readManagedSnapshot" => {
                            assert_eq!(params, json!({}));
                            json!({ "snapshot": { "tasks": [] } })
                        }
                        "readSessionEvents" => {
                            assert_eq!(params, json!({ "sessionId": "s-1" }));
                            json!({ "events": [{ "kind": "msg" }] })
                        }
                        "subagentStart" => {
                            assert_eq!(params["managerSessionId"], "mgr-1");
                            assert_eq!(params["denyTools"], json!(["bash"]));
                            json!({ "sessionId": "sub-1" })
                        }
                        "subagentFollowup" => {
                            assert_eq!(params["sessionId"], "sub-1");
                            json!({ "ok": true })
                        }
                        "hasLiveAgent" => {
                            assert_eq!(params, json!({ "sessionId": "s-1" }));
                            json!({ "live": true })
                        }
                        other => panic!("unexpected host_req method: {other}"),
                    };
                    send_frame(
                        &mut peer_w,
                        &RpcFrame::HostRes {
                            id,
                            result: Some(result),
                            error: None,
                        },
                    )
                    .await;
                }
                RpcFrame::Res { id, result, error } => {
                    assert_eq!(id, 1);
                    assert!(error.is_none());
                    assert_eq!(result.unwrap()["ok"], true);
                    break;
                }
                other => panic!("unexpected frame: {other:?}"),
            }
        }
        assert_eq!(seen_methods.len(), 14);
        drop(peer_w);
        drop(peer_r);
        server.await.unwrap().unwrap();
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn twenty_concurrent_requests_interleaved_callbacks_no_crosstalk() {
        const N: u64 = 20;
        let (peer_io, server_io) = duplex(256 * 1024);
        let (server_r, server_w) = tokio::io::split(server_io);
        let (peer_r, mut peer_w) = tokio::io::split(peer_io);
        let mut peer_r = BufReader::new(peer_r);

        let server = tokio::spawn(serve_stdio(server_r, server_w, |bridge| {
            Arc::new(move |method, params| {
                let bridge = Arc::clone(&bridge);
                Box::pin(async move {
                    assert_eq!(method, "parallelWork");
                    let idx = params["idx"].as_u64().unwrap();
                    let sid = format!("sess-{idx}");
                    let probe = bridge.probe_session(sid.clone()).await?;
                    let cwd = bridge.get_session_cwd(sid.clone()).await?;
                    Ok(json!({
                        "idx": idx,
                        "live": probe.live,
                        "activity": probe.last_activity_ms,
                        "cwd": cwd,
                    }))
                })
            })
        }));

        for i in 1..=N {
            send_frame(
                &mut peer_w,
                &RpcFrame::Req {
                    id: i,
                    method: "parallelWork".into(),
                    params: json!({ "idx": i }),
                },
            )
            .await;
        }

        let mut pending_batch: Vec<(u64, String, Value)> = Vec::new();
        let mut results: HashMap<u64, Value> = HashMap::new();
        let mut host_reqs_seen = 0usize;

        while results.len() < N as usize {
            match recv_frame(&mut peer_r).await {
                RpcFrame::HostReq { id, method, params } => {
                    host_reqs_seen += 1;
                    pending_batch.push((id, method, params));
                    // Batch and reply in reverse order to stress out-of-order multiplexing.
                    if pending_batch.len() == N as usize {
                        while let Some((hid, hmethod, hparams)) = pending_batch.pop() {
                            let sid = hparams["sessionId"].as_str().unwrap();
                            let idx: u64 = sid.strip_prefix("sess-").unwrap().parse().unwrap();
                            let payload = match hmethod.as_str() {
                                "probeSession" => json!({
                                    "live": idx.is_multiple_of(2),
                                    "lastActivityMs": (idx * 100) as i64,
                                }),
                                "getSessionCwd" => json!({
                                    "cwd": format!("/ws/{idx}"),
                                }),
                                other => panic!("unexpected host method {other}"),
                            };
                            send_frame(
                                &mut peer_w,
                                &RpcFrame::HostRes {
                                    id: hid,
                                    result: Some(payload),
                                    error: None,
                                },
                            )
                            .await;
                        }
                    }
                }
                RpcFrame::Res { id, result, error } => {
                    assert!(error.is_none(), "req {id} failed: {error:?}");
                    results.insert(id, result.unwrap());
                }
                other => panic!("unexpected frame: {other:?}"),
            }
        }

        assert_eq!(host_reqs_seen, (N * 2) as usize);
        for i in 1..=N {
            let val = results.get(&i).unwrap();
            assert_eq!(val["idx"], i);
            assert_eq!(val["live"], i.is_multiple_of(2));
            assert_eq!(val["activity"], i * 100);
            assert_eq!(val["cwd"], format!("/ws/{i}"));
        }

        drop(peer_w);
        drop(peer_r);
        server.await.unwrap().unwrap();
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn host_error_codes_map_accurately_to_orchestrator_error() {
        let cases: &[(Option<&str>, ErrorCode, u16)] = &[
            (Some("TASK_NOT_FOUND"), ErrorCode::TaskNotFound, 404),
            (Some("NOT_CAPTAIN"), ErrorCode::NotCaptain, 403),
            (Some("INVALID_STATUS"), ErrorCode::InvalidStatus, 400),
            (Some("INVALID_INPUT"), ErrorCode::InvalidInput, 400),
            (Some("NOT_DISPATCHED"), ErrorCode::NotDispatched, 409),
            (Some("MANAGER_AGENT_REQUIRED"), ErrorCode::ManagerAgentRequired, 409),
            (Some("DELIVERY_UNAVAILABLE"), ErrorCode::DeliveryUnavailable, 409),
            (Some("CREATION_FAILED"), ErrorCode::CreationFailed, 502),
            (Some("TASK_IN_PROGRESS"), ErrorCode::TaskInProgress, 409),
            (Some("UNKNOWN_CODE"), ErrorCode::DeliveryUnavailable, 409),
            (None, ErrorCode::DeliveryUnavailable, 409),
        ];

        let (peer_io, server_io) = duplex(64 * 1024);
        let (server_r, server_w) = tokio::io::split(server_io);
        let (peer_r, mut peer_w) = tokio::io::split(peer_io);
        let mut peer_r = BufReader::new(peer_r);

        let server = tokio::spawn(serve_stdio(server_r, server_w, |bridge| {
            Arc::new(move |_method, params| {
                let bridge = Arc::clone(&bridge);
                Box::pin(async move {
                    let sid = params["sessionId"].as_str().unwrap().to_string();
                    let _ = bridge.has_live_agent(sid).await?;
                    Ok(json!({}))
                })
            })
        }));

        for (idx, (wire_code, expected_code, expected_status)) in cases.iter().enumerate() {
            let req_id = (idx + 1) as u64;
            let label = wire_code.unwrap_or("NONE");
            send_frame(
                &mut peer_w,
                &RpcFrame::Req {
                    id: req_id,
                    method: "check".into(),
                    params: json!({ "sessionId": label }),
                },
            )
            .await;

            let host_id = match recv_frame(&mut peer_r).await {
                RpcFrame::HostReq { id, method, .. } => {
                    assert_eq!(method, "hasLiveAgent");
                    id
                }
                other => panic!("expected host_req, got {other:?}"),
            };

            send_frame(
                &mut peer_w,
                &RpcFrame::HostRes {
                    id: host_id,
                    result: None,
                    error: Some(RpcError {
                        code: wire_code.map(str::to_string),
                        message: format!("boom:{label}"),
                        status: None,
                    }),
                },
            )
            .await;

            match recv_frame(&mut peer_r).await {
                RpcFrame::Res {
                    id,
                    result: None,
                    error: Some(err),
                } => {
                    assert_eq!(id, req_id);
                    assert_eq!(err.code.as_deref(), Some(expected_code.as_str()));
                    assert_eq!(err.status, Some(*expected_status));
                    assert_eq!(err.message, format!("boom:{label}"));
                }
                other => panic!("expected error res, got {other:?}"),
            }
        }

        drop(peer_w);
        drop(peer_r);
        server.await.unwrap().unwrap();
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn host_call_timeout_cleans_pending_and_returns_delivery_unavailable() {
        let (peer_io, server_io) = duplex(64 * 1024);
        let (server_r, server_w) = tokio::io::split(server_io);
        let (peer_r, mut peer_w) = tokio::io::split(peer_io);
        let mut peer_r = BufReader::new(peer_r);

        let cfg = RpcServerConfig {
            host_timeout: Duration::from_millis(60),
            ..RpcServerConfig::default()
        };

        let server = tokio::spawn(serve_stdio_with_config(server_r, server_w, cfg, |bridge| {
            Arc::new(move |method, _params| {
                let bridge = Arc::clone(&bridge);
                Box::pin(async move {
                    if method == "willTimeout" {
                        let _ = bridge.probe_session("slow".into()).await?;
                    }
                    Ok(json!({ "ok": true }))
                })
            })
        }));

        send_frame(
            &mut peer_w,
            &RpcFrame::Req {
                id: 1,
                method: "willTimeout".into(),
                params: json!({}),
            },
        )
        .await;

        let timed_out_host_id = match recv_frame(&mut peer_r).await {
            RpcFrame::HostReq { id, method, .. } => {
                assert_eq!(method, "probeSession");
                id
            }
            other => panic!("expected host_req, got {other:?}"),
        };

        match recv_frame(&mut peer_r).await {
            RpcFrame::Res {
                id: 1,
                result: None,
                error: Some(err),
            } => {
                assert_eq!(err.code.as_deref(), Some("DELIVERY_UNAVAILABLE"));
                assert_eq!(err.status, Some(409));
                assert!(err.message.contains("timed out"));
            }
            other => panic!("expected timeout error res, got {other:?}"),
        }

        // Late host_res for expired id is ignored harmlessly and server stays healthy.
        send_frame(
            &mut peer_w,
            &RpcFrame::HostRes {
                id: timed_out_host_id,
                result: Some(json!({ "live": true })),
                error: None,
            },
        )
        .await;
        send_frame(
            &mut peer_w,
            &RpcFrame::Req {
                id: 2,
                method: "ping".into(),
                params: json!({}),
            },
        )
        .await;
        match recv_frame(&mut peer_r).await {
            RpcFrame::Res {
                id: 2,
                result: Some(v),
                error: None,
            } => assert_eq!(v["ok"], true),
            other => panic!("expected ping res, got {other:?}"),
        }

        drop(peer_w);
        drop(peer_r);
        server.await.unwrap().unwrap();
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn shutdown_wakes_pending_host_callbacks_and_exits_cleanly() {
        let (peer_io, server_io) = duplex(64 * 1024);
        let (server_r, server_w) = tokio::io::split(server_io);
        let (peer_r, mut peer_w) = tokio::io::split(peer_io);
        let mut peer_r = BufReader::new(peer_r);

        let woke = Arc::new(Notify::new());
        let woke_code = Arc::new(Mutex::new(None::<ErrorCode>));
        let woke_cb = Arc::clone(&woke);
        let woke_code_cb = Arc::clone(&woke_code);

        let server = tokio::spawn(serve_stdio(server_r, server_w, |bridge| {
            Arc::new(move |_method, _params| {
                let bridge = Arc::clone(&bridge);
                let woke_cb = Arc::clone(&woke_cb);
                let woke_code_cb = Arc::clone(&woke_code_cb);
                Box::pin(async move {
                    let err = bridge.list_sessions().await.unwrap_err();
                    *woke_code_cb.lock().unwrap() = Some(err.code);
                    woke_cb.notify_one();
                    Err(err)
                })
            })
        }));

        send_frame(
            &mut peer_w,
            &RpcFrame::Req {
                id: 10,
                method: "blockOnHost".into(),
                params: json!({}),
            },
        )
        .await;

        // Wait until the handler has actually issued host_req and is suspended.
        let host_req = recv_frame(&mut peer_r).await;
        assert!(matches!(host_req, RpcFrame::HostReq { .. }));

        send_frame(
            &mut peer_w,
            &RpcFrame::Req {
                id: 99,
                method: "shutdown".into(),
                params: json!({}),
            },
        )
        .await;

        tokio::time::timeout(Duration::from_secs(2), woke.notified())
            .await
            .expect("shutdown should wake suspended host callback immediately");
        assert_eq!(*woke_code.lock().unwrap(), Some(ErrorCode::DeliveryUnavailable));

        let mut saw_shutdown_ok = false;
        for _ in 0..2 {
            match recv_frame(&mut peer_r).await {
                RpcFrame::Res {
                    id: 99,
                    result: Some(v),
                    error: None,
                } => {
                    assert_eq!(v["ok"], true);
                    saw_shutdown_ok = true;
                }
                RpcFrame::Res {
                    id: 10,
                    result: None,
                    error: Some(err),
                } => {
                    assert_eq!(err.code.as_deref(), Some("DELIVERY_UNAVAILABLE"));
                }
                other => panic!("unexpected frame during shutdown: {other:?}"),
            }
        }
        assert!(saw_shutdown_ok);

        tokio::time::timeout(Duration::from_secs(2), server)
            .await
            .expect("server should exit promptly on shutdown")
            .unwrap()
            .unwrap();
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn eof_wakes_pending_host_callbacks_and_exits_cleanly() {
        let (peer_io, server_io) = duplex(64 * 1024);
        let (server_r, server_w) = tokio::io::split(server_io);
        let (peer_r, mut peer_w) = tokio::io::split(peer_io);
        let mut peer_r = BufReader::new(peer_r);

        let woke = Arc::new(Notify::new());
        let woke_count = Arc::new(AtomicUsize::new(0));
        let woke_cb = Arc::clone(&woke);
        let woke_count_cb = Arc::clone(&woke_count);

        // Hold an external bridge clone to verify writer shutdown cannot deadlock on leaked Arc.
        let external_bridge: Arc<Mutex<Option<Arc<dyn HostBridge>>>> = Arc::new(Mutex::new(None));
        let external_bridge_capture = Arc::clone(&external_bridge);

        let server = tokio::spawn(serve_stdio(server_r, server_w, move |bridge| {
            *external_bridge_capture.lock().unwrap() = Some(Arc::clone(&bridge));
            Arc::new(move |_method, _params| {
                let bridge = Arc::clone(&bridge);
                let woke_cb = Arc::clone(&woke_cb);
                let woke_count_cb = Arc::clone(&woke_count_cb);
                Box::pin(async move {
                    let err = bridge.read_managed_snapshot().await.unwrap_err();
                    assert_eq!(err.code, ErrorCode::DeliveryUnavailable);
                    woke_count_cb.fetch_add(1, Ordering::SeqCst);
                    woke_cb.notify_one();
                    Err(err)
                })
            })
        }));

        send_frame(
            &mut peer_w,
            &RpcFrame::Req {
                id: 1,
                method: "hangOnHost".into(),
                params: json!({}),
            },
        )
        .await;

        let host_req = recv_frame(&mut peer_r).await;
        assert!(matches!(host_req, RpcFrame::HostReq { .. }));

        // Close both halves of the peer stream abruptly (EOF + broken write pipe).
        drop(peer_w);
        drop(peer_r);

        tokio::time::timeout(Duration::from_secs(2), woke.notified())
            .await
            .expect("EOF should wake pending host callback immediately");
        assert_eq!(woke_count.load(Ordering::SeqCst), 1);

        tokio::time::timeout(Duration::from_secs(2), server)
            .await
            .expect("EOF should shut down server without deadlocking")
            .unwrap()
            .unwrap();

        // Subsequent calls on the retained bridge clone fail immediately instead of hanging.
        let retained = external_bridge.lock().unwrap().take().unwrap();
        let err = retained.list_workspaces().await.unwrap_err();
        assert_eq!(err.code, ErrorCode::DeliveryUnavailable);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn malformed_and_oversized_lines_do_not_crash_server() {
        let (peer_io, server_io) = duplex(64 * 1024);
        let (server_r, server_w) = tokio::io::split(server_io);
        let (peer_r, mut peer_w) = tokio::io::split(peer_io);
        let mut peer_r = BufReader::new(peer_r);

        let cfg = RpcServerConfig {
            max_line_bytes: 256,
            ..RpcServerConfig::default()
        };

        let server = tokio::spawn(serve_stdio_with_config(server_r, server_w, cfg, |_bridge| {
            Arc::new(move |method, params| {
                Box::pin(async move { Ok(json!({ "echoMethod": method, "echoParams": params })) })
            })
        }));

        // Mix malformed JSON, invalid UTF-8, blank lines, unknown frames, and oversized line.
        peer_w.write_all(b"not-valid-json\n").await.unwrap();
        peer_w.write_all(b"\n   \r\n").await.unwrap();
        peer_w.write_all(&[0xff, 0xfe, b'\n']).await.unwrap();
        peer_w
            .write_all(b"{\"type\":\"unknown\",\"id\":1}\n")
            .await
            .unwrap();
        peer_w
            .write_all(b"{\"type\":\"res\",\"id\":99,\"result\":{}}\n")
            .await
            .unwrap();
        let oversized = encode_frame(&RpcFrame::Req {
            id: 5,
            method: "x".into(),
            params: json!({ "pad": "a".repeat(1024) }),
        })
        .unwrap();
        peer_w.write_all(oversized.as_bytes()).await.unwrap();
        peer_w.flush().await.unwrap();

        // Valid request after all garbage must still be served normally.
        send_frame(
            &mut peer_w,
            &RpcFrame::Req {
                id: 42,
                method: "alive".into(),
                params: json!({ "n": 1 }),
            },
        )
        .await;

        match recv_frame(&mut peer_r).await {
            RpcFrame::Res {
                id: 42,
                result: Some(v),
                error: None,
            } => {
                assert_eq!(v["echoMethod"], "alive");
                assert_eq!(v["echoParams"]["n"], 1);
            }
            other => panic!("expected alive res, got {other:?}"),
        }

        drop(peer_w);
        drop(peer_r);
        server.await.unwrap().unwrap();
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn dropped_call_host_future_cleans_up_pending_entry() {
        let (tx, mut rx) = mpsc::channel::<String>(8);
        let client = RpcClient::new(tx, Duration::from_secs(30));
        let custom = client.with_timeout(Duration::from_millis(50));
        assert_eq!(custom.timeout(), Duration::from_millis(50));

        {
            let params = json!({ "sessionId": "x" });
            let call_fut = client.call_host::<_, Value>("probeSession", &params);
            tokio::pin!(call_fut);

            tokio::select! {
                _ = &mut call_fut => panic!("call_fut should not complete without response"),
                line = rx.recv() => {
                    assert!(line.is_some());
                    assert_eq!(client.pending_count(), 1);
                }
            }
        }
        assert_eq!(client.pending_count(), 0);
        // Dropping writer receiver fails send immediately and still cleans pending entry.
        drop(rx);
        let err = client
            .call_host::<_, Value>("probeSession", &json!({ "sessionId": "y" }))
            .await
            .unwrap_err();
        assert_eq!(err.code, ErrorCode::DeliveryUnavailable);
        assert_eq!(client.pending_count(), 0);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn shutdown_aborts_stuck_in_flight_handler_after_grace_period() {
        let (peer_io, server_io) = duplex(64 * 1024);
        let (server_r, server_w) = tokio::io::split(server_io);
        let (peer_r, mut peer_w) = tokio::io::split(peer_io);
        let mut peer_r = BufReader::new(peer_r);

        let started = Arc::new(Notify::new());
        let started_cb = Arc::clone(&started);
        let cfg = RpcServerConfig {
            shutdown_grace: Duration::from_millis(80),
            ..RpcServerConfig::default()
        };

        let server = tokio::spawn(serve_stdio_with_config(server_r, server_w, cfg, |_bridge| {
            Arc::new(move |_method, _params| {
                let started_cb = Arc::clone(&started_cb);
                Box::pin(async move {
                    started_cb.notify_one();
                    tokio::time::sleep(Duration::from_secs(60)).await;
                    Ok(json!({}))
                })
            })
        }));

        send_frame(
            &mut peer_w,
            &RpcFrame::Req {
                id: 1,
                method: "stuck".into(),
                params: json!({}),
            },
        )
        .await;
        started.notified().await;

        send_frame(
            &mut peer_w,
            &RpcFrame::Req {
                id: 2,
                method: "shutdown".into(),
                params: json!({}),
            },
        )
        .await;

        match recv_frame(&mut peer_r).await {
            RpcFrame::Res {
                id: 2,
                result: Some(v),
                error: None,
            } => assert_eq!(v["ok"], true),
            other => panic!("expected shutdown ok res, got {other:?}"),
        }

        tokio::time::timeout(Duration::from_secs(2), server)
            .await
            .expect("shutdown should abort stuck task after grace")
            .unwrap()
            .unwrap();
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn panicking_handler_emits_internal_error_instead_of_hanging() {
        let (peer_io, server_io) = duplex(64 * 1024);
        let (server_r, server_w) = tokio::io::split(server_io);
        let (peer_r, mut peer_w) = tokio::io::split(peer_io);
        let mut peer_r = BufReader::new(peer_r);

        let server = tokio::spawn(serve_stdio(server_r, server_w, |_bridge| {
            Arc::new(move |method, _params| {
                if method == "boom-sync" {
                    panic!("sync boom");
                }
                Box::pin(async move {
                    if method == "boom-async" {
                        panic!("async boom");
                    }
                    Ok(json!({ "ok": true }))
                })
            })
        }));

        send_frame(
            &mut peer_w,
            &RpcFrame::Req { id: 1, method: "boom-sync".into(), params: json!({}) },
        )
        .await;
        match tokio::time::timeout(Duration::from_secs(2), recv_frame(&mut peer_r))
            .await
            .expect("sync panic must not hang")
        {
            RpcFrame::Res { id: 1, result: None, error: Some(err) } => {
                assert_eq!(err.code.as_deref(), Some("INTERNAL_ERROR"));
                assert_eq!(err.status, Some(500));
            }
            other => panic!("expected INTERNAL_ERROR for sync panic, got {other:?}"),
        }

        send_frame(
            &mut peer_w,
            &RpcFrame::Req { id: 2, method: "boom-async".into(), params: json!({}) },
        )
        .await;
        match tokio::time::timeout(Duration::from_secs(2), recv_frame(&mut peer_r))
            .await
            .expect("async panic must not hang")
        {
            RpcFrame::Res { id: 2, result: None, error: Some(err) } => {
                assert_eq!(err.code.as_deref(), Some("INTERNAL_ERROR"));
                assert_eq!(err.status, Some(500));
            }
            other => panic!("expected INTERNAL_ERROR for async panic, got {other:?}"),
        }

        send_frame(
            &mut peer_w,
            &RpcFrame::Req { id: 3, method: "ping".into(), params: json!({}) },
        )
        .await;
        match recv_frame(&mut peer_r).await {
            RpcFrame::Res { id: 3, result: Some(v), error: None } => assert_eq!(v["ok"], true),
            other => panic!("server must keep serving after handler panic, got {other:?}"),
        }

        drop(peer_w);
        drop(peer_r);
        server.await.unwrap().unwrap();
    }
}
