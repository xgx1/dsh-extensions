use crate::models::{OrchestratorError, Result};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::future::Future;
use std::pin::Pin;

pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateSessionRequest {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    pub cwd: String,
    pub agent_preset: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateSessionResponse {
    pub session_id: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum MessageSourceKind {
    #[serde(rename = "user")]
    User,
    #[serde(rename = "task-manager")]
    TaskManager,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeliverMessageRequest {
    pub session_id: String,
    pub text: String,
    pub source: MessageSourceKind,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum DeliveryTransport {
    #[serde(rename = "live")]
    Live,
    #[serde(rename = "resumed")]
    Resumed,
}

impl DeliveryTransport {
    pub fn as_str(self) -> &'static str {
        match self {
            DeliveryTransport::Live => "live",
            DeliveryTransport::Resumed => "resumed",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeliverMessageResponse {
    pub transport: DeliveryTransport,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProbeSessionResponse {
    pub live: bool,
    #[serde(default)]
    pub last_activity_ms: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SelectModelRequest {
    pub session_id: String,
    pub provider: String,
    pub model: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelCatalogEntry {
    pub route: String,
    pub name: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EnsureWorkspaceSeatRequest {
    pub path: String,
    pub title: String,
    pub session_ids: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RawWorkspaceRow {
    #[serde(default)]
    pub path: Option<String>,
    #[serde(default)]
    pub title: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RawSessionRow {
    pub id: String,
    #[serde(default)]
    pub cwd: Option<String>,
    #[serde(default)]
    pub created_at: Option<i64>,
    #[serde(default)]
    pub origin: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SubagentStartRequest {
    pub manager_session_id: String,
    pub prompt: String,
    pub persona: String,
    pub deny_tools: Vec<String>,
    /// Pre-reserved durable child id (the captain registry entry already holds it).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub child_id: Option<String>,
    /// Optional human-readable label for the spawned subagent session.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SubagentStartResponse {
    pub session_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SubagentFollowupRequest {
    pub manager_session_id: String,
    pub session_id: String,
    pub text: String,
}

/// Minimal async DSH host boundary: every DSH-specific ctx.* interaction crosses here.
pub trait HostBridge: Send + Sync {
    fn create_session(&self, req: CreateSessionRequest) -> BoxFuture<'_, Result<CreateSessionResponse>>;
    fn deliver_message(&self, req: DeliverMessageRequest) -> BoxFuture<'_, Result<DeliverMessageResponse>>;
    fn probe_session(&self, session_id: String) -> BoxFuture<'_, Result<ProbeSessionResponse>>;
    fn select_model(&self, req: SelectModelRequest) -> BoxFuture<'_, Result<()>>;
    fn list_model_catalog(&self) -> BoxFuture<'_, Result<Vec<ModelCatalogEntry>>>;
    fn ensure_workspace_seat(&self, req: EnsureWorkspaceSeatRequest) -> BoxFuture<'_, Result<()>>;
    fn list_workspaces(&self) -> BoxFuture<'_, Result<Vec<RawWorkspaceRow>>>;
    fn list_sessions(&self) -> BoxFuture<'_, Result<Vec<RawSessionRow>>>;
    fn get_session_cwd(&self, session_id: String) -> BoxFuture<'_, Result<Option<String>>>;
    fn read_managed_snapshot(&self) -> BoxFuture<'_, Result<Option<Value>>>;
    fn read_session_events(&self, session_id: String) -> BoxFuture<'_, Result<Vec<Value>>>;
    fn subagent_start(&self, req: SubagentStartRequest) -> BoxFuture<'_, Result<SubagentStartResponse>>;
    fn subagent_followup(&self, req: SubagentFollowupRequest) -> BoxFuture<'_, Result<()>>;
    fn has_live_agent(&self, session_id: String) -> BoxFuture<'_, Result<bool>>;
}

/// Helper error mapper from JSON-RPC host callback error.
pub fn host_err(code: Option<&str>, msg: impl Into<String>) -> OrchestratorError {
    use crate::models::ErrorCode;
    let parsed = match code {
        Some("TASK_NOT_FOUND") => ErrorCode::TaskNotFound,
        Some("NOT_CAPTAIN") => ErrorCode::NotCaptain,
        Some("INVALID_STATUS") => ErrorCode::InvalidStatus,
        Some("INVALID_INPUT") => ErrorCode::InvalidInput,
        Some("NOT_DISPATCHED") => ErrorCode::NotDispatched,
        Some("MANAGER_AGENT_REQUIRED") => ErrorCode::ManagerAgentRequired,
        Some("DELIVERY_UNAVAILABLE") => ErrorCode::DeliveryUnavailable,
        Some("CREATION_FAILED") => ErrorCode::CreationFailed,
        Some("TASK_IN_PROGRESS") => ErrorCode::TaskInProgress,
        _ => ErrorCode::DeliveryUnavailable,
    };
    OrchestratorError::new(parsed, msg)
}
