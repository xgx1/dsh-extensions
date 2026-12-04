//! Orchestration contract types (frozen: http_router / tools_api / main compile against these).

use crate::bridge::{DeliveryTransport, ModelCatalogEntry};
use crate::models::*;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CreateTaskInput {
    #[serde(default)]
    pub title: Option<String>,
    pub content: String,
    #[serde(default)]
    pub run_mode: Option<RunMode>,
    #[serde(default)]
    pub directory: Option<String>,
    #[serde(default)]
    pub worktree_branch: Option<String>,
    #[serde(default)]
    pub needs_final_review: Option<bool>,
    /// raw string; validated against TaskSituation (invalid => INVALID_INPUT).
    #[serde(default)]
    pub situation: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct StateSnapshot {
    pub tasks: Vec<TaskRecord>,
    pub projects: Vec<ProjectSummary>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ConsoleDispatchResult {
    pub manager_session_id: String,
    pub delivered: DeliveryTransport,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DispatchProjectInput {
    pub text: String,
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub project: Option<String>,
    #[serde(default)]
    pub sources: Option<Vec<String>>,
    #[serde(default)]
    pub situation: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ProjectDispatchResult {
    pub task_id: String,
    pub project: String,
    pub manager_session_id: String,
    pub delivered: DeliveryTransport,
    pub reused: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ProjectSourcesResult {
    pub project: String,
    pub sources: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AnswerResult {
    pub task: TaskRecord,
    pub question: TaskQuestion,
    /// "live" | "resumed" | "none"
    pub delivered: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct StartExecutionResult {
    pub task_id: String,
    pub session_id: String,
    pub status: Status,
    pub directory: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub worktree_branch: Option<String>,
    pub reused_session: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AssignResult {
    pub task_id: String,
    pub category: String,
    pub captain_session_id: String,
    pub dispatch_round: u64,
    pub created: bool,
    pub charter: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct NudgeResult {
    pub task_id: String,
    pub last_nudge_at: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ReplyResult {
    pub task_id: String,
    pub delivery: DeliveryTransport,
    pub at: i64,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ReconcileReport {
    /// true when another reconcile was already running (single-flight).
    pub skipped: bool,
    pub examined: usize,
    pub to_waiting_check: usize,
    pub retried: usize,
    pub blocked: usize,
    pub left: usize,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SettingsResponse {
    pub settings: TaskSettings,
    pub models: Vec<ModelCatalogEntry>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ManagedReplyResult {
    pub manager_session_id: String,
    pub transport: DeliveryTransport,
}
