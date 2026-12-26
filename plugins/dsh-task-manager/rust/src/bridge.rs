//! Async DSH host boundary: exact 8 callbacks defined in contracts.md Section 6.

use crate::models::{
    ErrorCode, ModelCatalogEntry, OrchestratorError, Result, TaskAttachment, TimelineSessionSummary,
};
use crate::resume::StoredHeader;
use crate::workspaces::RawWorkspace;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::future::Future;
use std::pin::Pin;

pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateSessionRequest {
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
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub attachments: Vec<TaskAttachment>,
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

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProbeSessionResponse {
    pub live: bool,
    #[serde(default)]
    pub status: Option<String>,
    #[serde(default)]
    pub last_activity_ms: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EnsureWorkspaceSeatRequest {
    pub path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    pub session_ids: Vec<String>,
}

/// Minimal 8-callback DSH host boundary.
pub trait HostBridge: Send + Sync {
    fn create_session(
        &self,
        req: CreateSessionRequest,
    ) -> BoxFuture<'_, Result<CreateSessionResponse>>;
    fn deliver_message(
        &self,
        req: DeliverMessageRequest,
    ) -> BoxFuture<'_, Result<DeliverMessageResponse>>;
    fn probe_session(&self, session_id: String) -> BoxFuture<'_, Result<ProbeSessionResponse>>;
    fn list_workspaces(&self) -> BoxFuture<'_, Result<Vec<RawWorkspace>>>;
    fn ensure_workspace_seat(&self, req: EnsureWorkspaceSeatRequest) -> BoxFuture<'_, Result<()>>;
    fn list_stored_sessions(&self) -> BoxFuture<'_, Result<Vec<StoredHeader>>>;
    fn list_archived_sessions(&self) -> BoxFuture<'_, Result<Vec<String>>>;
    fn get_goal_phase(&self, session_id: String) -> BoxFuture<'_, Result<Option<String>>>;
    /// Optional read-only hook into official `@deepseek-ai/dsh-timeline` live progress.
    fn read_timeline_progress(
        &self,
        _session_ids: Vec<String>,
    ) -> BoxFuture<'_, Result<BTreeMap<String, TimelineSessionSummary>>> {
        Box::pin(async move { Ok(BTreeMap::new()) })
    }
    /// Optional hook to switch a session's active LLM model via `sessionController.selectModel`.
    fn select_model(
        &self,
        _session_id: String,
        _provider: String,
        _model: String,
    ) -> BoxFuture<'_, Result<()>> {
        Box::pin(async move { Ok(()) })
    }
    /// Optional hook to fetch available models from `sessionController.modelCatalog`.
    fn list_model_catalog(&self) -> BoxFuture<'_, Result<Vec<ModelCatalogEntry>>> {
        Box::pin(async move { Ok(Vec::new()) })
    }
}

/// Map a JSON-RPC host callback error code to an [`OrchestratorError`].
pub fn host_err(code: Option<&str>, msg: impl Into<String>) -> OrchestratorError {
    OrchestratorError::new(ErrorCode::from_host_code(code), msg)
}
