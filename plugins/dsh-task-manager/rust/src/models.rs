use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::collections::{BTreeMap, HashSet};
use std::fmt;
use thiserror::Error;

/// Maximum valid JS Date epoch ms (+/- 8.64e15).
pub const MAX_EPOCH_MS: i64 = 8_640_000_000_000_000;
pub const MIN_EPOCH_MS: i64 = -8_640_000_000_000_000;

/// Mandatory test skills for waiting-check manual verification.
pub const TEST_SKILLS: [&str; 2] = [
    "write-manual-test-doc",
    "verification-before-completion",
];

/// Preset identifiers aligned with DSH profile cordis.patch.toml.
pub const GLOBAL_MANAGER_PRESET: &str = "task-console-global";
pub const PROJECT_MANAGER_PRESET: &str = "task-console-project";
pub const DEFAULT_EXEC_PRESET: &str = "task-exec";

/// All 11 management-side tools (complete list, fixing C9).
pub const MANAGEMENT_TOOL_NAMES: [&str; 11] = [
    "task_assign",
    "task_create",
    "task_set_status",
    "task_list",
    "task_nudge",
    "task_console_state",
    "task_dispatch_project",
    "task_project_sources",
    "task_question",
    "task_next_step",
    "task_start_execution",
];

/// Captain/execution-side tools.
pub const EXEC_TOOL_NAMES: [&str; 3] = [
    "task_claim",
    "task_report",
    "task_test_doc",
];

pub const ALL_TOOL_NAMES: [&str; 14] = [
    "task_console_state",
    "task_dispatch_project",
    "task_project_sources",
    "task_question",
    "task_next_step",
    "task_start_execution",
    "task_assign",
    "task_create",
    "task_set_status",
    "task_list",
    "task_nudge",
    "task_claim",
    "task_report",
    "task_test_doc",
];

pub fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum Status {
    #[serde(rename = "not-started")]
    NotStarted,
    #[serde(rename = "in-progress")]
    InProgress,
    #[serde(rename = "waiting-reply")]
    WaitingReply,
    #[serde(rename = "problem")]
    Problem,
    #[serde(rename = "waiting-check")]
    WaitingCheck,
    #[serde(rename = "done")]
    Done,
}

impl Status {
    pub const ALL: [Status; 6] = [
        Status::NotStarted,
        Status::InProgress,
        Status::WaitingReply,
        Status::Problem,
        Status::WaitingCheck,
        Status::Done,
    ];

    pub fn as_str(self) -> &'static str {
        match self {
            Status::NotStarted => "not-started",
            Status::InProgress => "in-progress",
            Status::WaitingReply => "waiting-reply",
            Status::Problem => "problem",
            Status::WaitingCheck => "waiting-check",
            Status::Done => "done",
        }
    }

    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "not-started" => Some(Status::NotStarted),
            "in-progress" => Some(Status::InProgress),
            "waiting-reply" => Some(Status::WaitingReply),
            "problem" => Some(Status::Problem),
            "waiting-check" => Some(Status::WaitingCheck),
            "done" => Some(Status::Done),
            _ => None,
        }
    }
}

impl fmt::Display for Status {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum RunMode {
    #[serde(rename = "cwd")]
    Cwd,
    #[serde(rename = "new-worktree")]
    NewWorktree,
    #[serde(rename = "existing-worktree")]
    ExistingWorktree,
}

impl RunMode {
    pub fn as_str(self) -> &'static str {
        match self {
            RunMode::Cwd => "cwd",
            RunMode::NewWorktree => "new-worktree",
            RunMode::ExistingWorktree => "existing-worktree",
        }
    }

    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "cwd" => Some(RunMode::Cwd),
            "new-worktree" => Some(RunMode::NewWorktree),
            "existing-worktree" => Some(RunMode::ExistingWorktree),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
pub enum TaskSituation {
    #[serde(rename = "simple")]
    Simple,
    #[serde(rename = "complex")]
    Complex,
    #[serde(rename = "long-running")]
    LongRunning,
}

impl TaskSituation {
    pub const ALL: [TaskSituation; 3] = [
        TaskSituation::Simple,
        TaskSituation::Complex,
        TaskSituation::LongRunning,
    ];

    pub fn as_str(self) -> &'static str {
        match self {
            TaskSituation::Simple => "simple",
            TaskSituation::Complex => "complex",
            TaskSituation::LongRunning => "long-running",
        }
    }

    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "simple" => Some(TaskSituation::Simple),
            "complex" => Some(TaskSituation::Complex),
            "long-running" => Some(TaskSituation::LongRunning),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskSettings {
    #[serde(default)]
    pub allowed_models: Vec<String>,
    #[serde(default)]
    pub situation_models: BTreeMap<TaskSituation, String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskReport {
    pub text: String,
    pub at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub evidence: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<Status>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum TestDocOrigin {
    #[serde(rename = "generated")]
    Generated,
    #[serde(rename = "session")]
    Session,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskTestDoc {
    pub text: String,
    pub at: i64,
    pub origin: TestDocOrigin,
    /// Rendered safe HTML attached at response time (not required on disk).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub html: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TextStamp {
    pub text: String,
    pub at: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskQuestion {
    pub id: String,
    pub text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub recommendation: Option<String>,
    pub at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub answer: Option<TextStamp>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum DecidedBy {
    #[serde(rename = "project-manager")]
    ProjectManager,
    #[serde(rename = "human")]
    Human,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskNextStep {
    pub id: String,
    pub text: String,
    pub decided_by: DecidedBy,
    pub at: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConversationSummary {
    pub id: String,
    pub short_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cwd: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub created_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub origin: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskRecord {
    pub id: String,
    pub title: String,
    pub content: String,
    pub status: Status,
    pub run_mode: RunMode,
    pub directory: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub situation: Option<TaskSituation>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub worktree_branch: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub merge_commit: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub merge_error: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auto_retries: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub conversations: Option<Vec<ConversationSummary>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub category: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub captain_session_id: Option<String>,
    #[serde(default)]
    pub dispatch_round: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub report: Option<TaskReport>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub test_doc: Option<TaskTestDoc>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub test_started_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub execution_started_at: Option<i64>,
    #[serde(default)]
    pub needs_final_review: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_nudge_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_reply: Option<TextStamp>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub console_session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sources: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub questions: Option<Vec<TaskQuestion>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_steps: Option<Vec<TaskNextStep>>,
    pub created_at: i64,
    pub updated_at: i64,
    /// Preserve legacy/unknown keys round-trip without losing data.
    #[serde(flatten, default)]
    pub extra: BTreeMap<String, Value>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CaptainRecord {
    pub charter: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    pub created_at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_dispatch_at: Option<i64>,
}

pub type CaptainRegistryData = BTreeMap<String, CaptainRecord>;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CaptainSummary {
    pub category: String,
    pub charter: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    pub created_at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_dispatch_at: Option<i64>,
    pub task_count: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConsoleManagerRecord {
    pub session_id: String,
    pub created_at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_used_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sources: Option<Vec<String>>,
    /// Legacy console.json round-trip: manager lives in this cwd.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cwd: Option<String>,
    /// Legacy console.json round-trip: manager preset id.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preset: Option<String>,
    /// Legacy console.json round-trip: last touch timestamp.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub updated_at: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConsoleState {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub global: Option<ConsoleManagerRecord>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub projects: Option<BTreeMap<String, ConsoleManagerRecord>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeRow {
    pub path: String,
    pub branch: Option<String>,
    pub is_current: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceEntry {
    pub title: String,
    pub path: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceBrief {
    pub title: String,
    pub path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub purpose: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ContextInfo {
    pub current_dir: String,
    pub repo_root: Option<String>,
    pub workspaces: Vec<WorkspaceEntry>,
    pub worktrees: Vec<WorktreeRow>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectSummary {
    pub project: String,
    pub total: usize,
    pub active: usize,
    pub open_questions: usize,
    pub waiting_check: usize,
    pub problem: usize,
    pub done: usize,
    pub latest_updated_at: i64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum ErrorCode {
    #[serde(rename = "TASK_NOT_FOUND")]
    TaskNotFound,
    #[serde(rename = "NOT_CAPTAIN")]
    NotCaptain,
    #[serde(rename = "INVALID_STATUS")]
    InvalidStatus,
    #[serde(rename = "INVALID_INPUT")]
    InvalidInput,
    #[serde(rename = "NOT_DISPATCHED")]
    NotDispatched,
    #[serde(rename = "MANAGER_AGENT_REQUIRED")]
    ManagerAgentRequired,
    #[serde(rename = "DELIVERY_UNAVAILABLE")]
    DeliveryUnavailable,
    #[serde(rename = "CREATION_FAILED")]
    CreationFailed,
    #[serde(rename = "TASK_IN_PROGRESS")]
    TaskInProgress,
    #[serde(rename = "METHOD_NOT_ALLOWED")]
    MethodNotAllowed,
    #[serde(rename = "PAYLOAD_TOO_LARGE")]
    PayloadTooLarge,
    #[serde(rename = "INTERNAL_ERROR")]
    InternalError,
}

impl ErrorCode {
    pub fn as_str(self) -> &'static str {
        match self {
            ErrorCode::TaskNotFound => "TASK_NOT_FOUND",
            ErrorCode::NotCaptain => "NOT_CAPTAIN",
            ErrorCode::InvalidStatus => "INVALID_STATUS",
            ErrorCode::InvalidInput => "INVALID_INPUT",
            ErrorCode::NotDispatched => "NOT_DISPATCHED",
            ErrorCode::ManagerAgentRequired => "MANAGER_AGENT_REQUIRED",
            ErrorCode::DeliveryUnavailable => "DELIVERY_UNAVAILABLE",
            ErrorCode::CreationFailed => "CREATION_FAILED",
            ErrorCode::TaskInProgress => "TASK_IN_PROGRESS",
            ErrorCode::MethodNotAllowed => "METHOD_NOT_ALLOWED",
            ErrorCode::PayloadTooLarge => "PAYLOAD_TOO_LARGE",
            ErrorCode::InternalError => "INTERNAL_ERROR",
        }
    }

    pub fn http_status(self) -> u16 {
        match self {
            ErrorCode::TaskNotFound => 404,
            ErrorCode::NotCaptain => 403,
            ErrorCode::InvalidStatus | ErrorCode::InvalidInput => 400,
            ErrorCode::NotDispatched
            | ErrorCode::ManagerAgentRequired
            | ErrorCode::DeliveryUnavailable
            | ErrorCode::TaskInProgress => 409,
            ErrorCode::CreationFailed => 502,
            ErrorCode::MethodNotAllowed => 405,
            ErrorCode::PayloadTooLarge => 413,
            ErrorCode::InternalError => 500,
        }
    }
}

#[derive(Debug, Error, Clone)]
#[error("{message}")]
pub struct OrchestratorError {
    pub code: ErrorCode,
    pub message: String,
}

impl OrchestratorError {
    pub fn new(code: ErrorCode, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }
}

pub type Result<T> = std::result::Result<T, OrchestratorError>;

pub fn is_valid_epoch(n: i64) -> bool {
    (0..=MAX_EPOCH_MS).contains(&n)
}

fn as_optional_string(v: Option<&Value>) -> Option<String> {
    v.and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
}

fn as_optional_epoch(v: Option<&Value>) -> Option<i64> {
    let n = v?.as_f64()?;
    if !n.is_finite() || n < 0.0 || n > MAX_EPOCH_MS as f64 {
        return None;
    }
    Some(n.trunc() as i64)
}

fn as_safe_count(v: Option<&Value>) -> Option<u64> {
    let n = v?.as_f64()?;
    if !n.is_finite() || n < 0.0 || n.fract() != 0.0 || n > (u64::MAX as f64) {
        return None;
    }
    Some(n as u64)
}

pub fn as_model_route(v: &str) -> Option<String> {
    let route = v.trim();
    let (provider, model) = route.split_once('/')?;
    if provider.is_empty() || model.is_empty() {
        return None;
    }
    if provider.chars().any(char::is_whitespace) || model.chars().any(char::is_whitespace) {
        return None;
    }
    Some(route.to_string())
}

pub fn normalize_settings(raw: &Value) -> TaskSettings {
    let Some(obj) = raw.as_object() else {
        return TaskSettings::default();
    };
    let mut seen = HashSet::new();
    let mut allowed_models = Vec::new();
    if let Some(arr) = obj.get("allowedModels").and_then(Value::as_array) {
        for item in arr {
            if let Some(s) = item.as_str()
                && let Some(route) = as_model_route(s)
                && seen.insert(route.clone())
            {
                allowed_models.push(route);
            }
        }
    }
    let mut situation_models = BTreeMap::new();
    if let Some(map) = obj.get("situationModels").and_then(Value::as_object) {
        for situation in TaskSituation::ALL {
            if let Some(raw_route) = map.get(situation.as_str()).and_then(Value::as_str)
                && let Some(route) = as_model_route(raw_route)
                && seen.contains(&route)
            {
                situation_models.insert(situation, route);
            }
        }
    }
    TaskSettings {
        allowed_models,
        situation_models,
    }
}

pub fn normalize_report(raw: Option<&Value>) -> Option<TaskReport> {
    let obj = raw?.as_object()?;
    let text = obj.get("text")?.as_str()?.to_string();
    let at = as_optional_epoch(obj.get("at"))?;
    let evidence = match obj.get("evidence") {
        Some(Value::Array(arr)) => {
            let items: Vec<String> = arr
                .iter()
                .filter_map(Value::as_str)
                .filter(|s| !s.is_empty())
                .map(ToString::to_string)
                .collect();
            if items.is_empty() { None } else { Some(items) }
        }
        Some(Value::String(s)) if !s.is_empty() => Some(vec![s.clone()]),
        _ => None,
    };
    let status = obj
        .get("status")
        .and_then(Value::as_str)
        .and_then(Status::parse);
    Some(TaskReport {
        text,
        at,
        evidence,
        status,
    })
}

pub fn normalize_test_doc(raw: Option<&Value>) -> Option<TaskTestDoc> {
    let obj = raw?.as_object()?;
    let text = obj.get("text")?.as_str()?;
    if text.trim().is_empty() {
        return None;
    }
    let at = as_optional_epoch(obj.get("at"))?;
    let origin = match obj.get("origin").and_then(Value::as_str) {
        Some("generated") => TestDocOrigin::Generated,
        Some("session") => TestDocOrigin::Session,
        _ => return None,
    };
    Some(TaskTestDoc {
        text: text.to_string(),
        at,
        origin,
        html: None,
    })
}

fn normalize_text_stamp(raw: Option<&Value>) -> Option<TextStamp> {
    let obj = raw?.as_object()?;
    let text = obj.get("text")?.as_str()?.to_string();
    let at = as_optional_epoch(obj.get("at"))?;
    Some(TextStamp { text, at })
}

fn normalize_questions(raw: Option<&Value>) -> Option<Vec<TaskQuestion>> {
    let arr = raw?.as_array()?;
    let out: Vec<TaskQuestion> = arr
        .iter()
        .filter_map(|v| {
            let obj = v.as_object()?;
            let id = as_optional_string(obj.get("id"))?;
            let text = as_optional_string(obj.get("text"))?;
            let at = as_optional_epoch(obj.get("at"))?;
            let recommendation = as_optional_string(obj.get("recommendation"));
            let answer = normalize_text_stamp(obj.get("answer"));
            Some(TaskQuestion {
                id,
                text,
                recommendation,
                at,
                answer,
            })
        })
        .collect();
    if out.is_empty() { None } else { Some(out) }
}

fn normalize_next_steps(raw: Option<&Value>) -> Option<Vec<TaskNextStep>> {
    let arr = raw?.as_array()?;
    let out: Vec<TaskNextStep> = arr
        .iter()
        .filter_map(|v| {
            let obj = v.as_object()?;
            let id = as_optional_string(obj.get("id"))?;
            let text = as_optional_string(obj.get("text"))?;
            let at = as_optional_epoch(obj.get("at"))?;
            let decided_by = match obj.get("decidedBy").and_then(Value::as_str) {
                Some("human") => DecidedBy::Human,
                Some("project-manager") => DecidedBy::ProjectManager,
                _ => return None,
            };
            Some(TaskNextStep {
                id,
                text,
                decided_by,
                at,
            })
        })
        .collect();
    if out.is_empty() { None } else { Some(out) }
}

fn normalize_conversations(raw: Option<&Value>) -> Option<Vec<ConversationSummary>> {
    let arr = raw?.as_array()?;
    let out: Vec<ConversationSummary> = arr
        .iter()
        .filter_map(|v| {
            let obj = v.as_object()?;
            let id = as_optional_string(obj.get("id"))?;
            let short_id = as_optional_string(obj.get("shortId"))
                .unwrap_or_else(|| id.chars().take(8).collect());
            Some(ConversationSummary {
                id,
                short_id,
                cwd: as_optional_string(obj.get("cwd")),
                created_at: as_optional_epoch(obj.get("createdAt")),
                origin: as_optional_string(obj.get("origin")),
            })
        })
        .collect();
    Some(out)
}

/// Derive a clean title from content when title is omitted or blank (single source of truth).
pub fn auto_title(content: &str) -> String {
    let first_line = content
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty())
        .unwrap_or("");
    let cleaned = first_line
        .trim_start_matches(['#', '*', '-', '>', ' '])
        .trim();
    if cleaned.is_empty() {
        return "Untitled".to_string();
    }
    let mut chars = cleaned.chars();
    let prefix: String = chars.by_ref().take(60).collect();
    if chars.next().is_some() {
        format!("{prefix}…")
    } else {
        prefix
    }
}

/// Known top-level keys of TaskRecord so `extra` retains only genuine unknown legacy keys.
const KNOWN_TASK_KEYS: &[&str] = &[
    "id",
    "title",
    "content",
    "status",
    "runMode",
    "directory",
    "situation",
    "worktreeBranch",
    "mergeCommit",
    "mergeError",
    "autoRetries",
    "conversations",
    "category",
    "captainSessionId",
    "dispatchRound",
    "report",
    "testDoc",
    "testStartedAt",
    "executionStartedAt",
    "needsFinalReview",
    "lastNudgeAt",
    "lastReply",
    "consoleSessionId",
    "project",
    "sources",
    "questions",
    "nextSteps",
    "createdAt",
    "updatedAt",
];

/// Normalize raw JSON task record: validates required fields, drops malformed optional fields,
/// fills defaults for orchestration fields, and preserves unknown legacy keys (fixes C6/backend).
pub fn normalize_task(raw: &Value) -> Option<TaskRecord> {
    let obj = raw.as_object()?;
    let id = as_optional_string(obj.get("id"))?;
    let content = obj.get("content").and_then(Value::as_str).unwrap_or("").to_string();
    let title = obj
        .get("title")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
        .unwrap_or_else(|| auto_title(&content));
    let status = obj
        .get("status")
        .and_then(Value::as_str)
        .and_then(Status::parse)
        .unwrap_or(Status::NotStarted);
    let run_mode = obj
        .get("runMode")
        .and_then(Value::as_str)
        .and_then(RunMode::parse)
        .unwrap_or(RunMode::Cwd);
    let directory = obj
        .get("directory")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let created_at = as_optional_epoch(obj.get("createdAt")).unwrap_or(0);
    let updated_at = as_optional_epoch(obj.get("updatedAt")).unwrap_or(created_at);

    let sources = obj
        .get("sources")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToString::to_string)
                .collect::<Vec<_>>()
        })
        .filter(|v| !v.is_empty());

    let mut extra = BTreeMap::new();
    for (k, v) in obj {
        if !KNOWN_TASK_KEYS.contains(&k.as_str()) {
            extra.insert(k.clone(), v.clone());
        }
    }

    Some(TaskRecord {
        id,
        title,
        content,
        status,
        run_mode,
        directory,
        situation: obj
            .get("situation")
            .and_then(Value::as_str)
            .and_then(TaskSituation::parse),
        worktree_branch: as_optional_string(obj.get("worktreeBranch")),
        merge_commit: as_optional_string(obj.get("mergeCommit")),
        merge_error: as_optional_string(obj.get("mergeError")),
        auto_retries: as_safe_count(obj.get("autoRetries")),
        conversations: normalize_conversations(obj.get("conversations")),
        category: as_optional_string(obj.get("category")),
        captain_session_id: as_optional_string(obj.get("captainSessionId")),
        dispatch_round: as_safe_count(obj.get("dispatchRound")).unwrap_or(0),
        report: normalize_report(obj.get("report")),
        test_doc: normalize_test_doc(obj.get("testDoc")),
        test_started_at: as_optional_epoch(obj.get("testStartedAt")),
        execution_started_at: as_optional_epoch(obj.get("executionStartedAt")),
        needs_final_review: obj
            .get("needsFinalReview")
            .and_then(Value::as_bool)
            .unwrap_or(false),
        last_nudge_at: as_optional_epoch(obj.get("lastNudgeAt")),
        last_reply: normalize_text_stamp(obj.get("lastReply")),
        console_session_id: as_optional_string(obj.get("consoleSessionId")),
        project: as_optional_string(obj.get("project")),
        sources,
        questions: normalize_questions(obj.get("questions")),
        next_steps: normalize_next_steps(obj.get("nextSteps")),
        created_at,
        updated_at,
        extra,
    })
}

pub fn normalize_captain_entry(raw: &Value) -> Option<CaptainRecord> {
    let obj = raw.as_object()?;
    let charter = obj.get("charter")?.as_str()?.to_string();
    let created_at = as_optional_epoch(obj.get("createdAt")).unwrap_or(0);
    let session_id = as_optional_string(obj.get("sessionId"));
    let last_dispatch_at = as_optional_epoch(obj.get("lastDispatchAt"));
    Some(CaptainRecord {
        charter,
        session_id,
        created_at,
        last_dispatch_at,
    })
}

pub fn normalize_console_manager(raw: &Value) -> Option<ConsoleManagerRecord> {
    let obj = raw.as_object()?;
    let session_id = as_optional_string(obj.get("sessionId"))?;
    let created_at = as_optional_epoch(obj.get("createdAt")).unwrap_or(0);
    let last_used_at = as_optional_epoch(obj.get("lastUsedAt"));
    let sources = obj
        .get("sources")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToString::to_string)
                .collect::<Vec<_>>()
        })
        .filter(|v| !v.is_empty());
    Some(ConsoleManagerRecord {
        session_id,
        created_at,
        last_used_at,
        sources,
        cwd: obj
            .get("cwd")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string),
        preset: obj
            .get("preset")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string),
        updated_at: as_optional_epoch(obj.get("updatedAt")),
    })
}

pub fn normalize_console_state(raw: &Value) -> ConsoleState {
    let Some(obj) = raw.as_object() else {
        return ConsoleState::default();
    };
    let global = obj.get("global").and_then(normalize_console_manager);
    let mut projects = BTreeMap::new();
    if let Some(map) = obj.get("projects").and_then(Value::as_object) {
        for (k, v) in map {
            if k == "__proto__" || k == "constructor" || k == "prototype" {
                continue;
            }
            if let Some(rec) = normalize_console_manager(v) {
                projects.insert(k.clone(), rec);
            }
        }
    }
    ConsoleState {
        global,
        projects: if projects.is_empty() {
            None
        } else {
            Some(projects)
        },
    }
}

/// Apply a captain/execution report to a task with final-review clamping.
pub fn apply_report_to_task(
    task: &mut TaskRecord,
    status: Status,
    text: String,
    evidence: Option<Vec<String>>,
    at: i64,
) -> (Status, bool) {
    apply_report_to_task_with_clamp(task, status, text, evidence, at, true)
}

/// Apply a report to a task, optionally clamping `done` -> `waiting-check` when `needs_final_review` is set.
pub fn apply_report_to_task_with_clamp(
    task: &mut TaskRecord,
    status: Status,
    text: String,
    evidence: Option<Vec<String>>,
    at: i64,
    clamp_final_review: bool,
) -> (Status, bool) {
    let clamped = clamp_final_review && task.needs_final_review && status == Status::Done;
    let effective = if clamped { Status::WaitingCheck } else { status };
    let clean_evidence = evidence.and_then(|v| {
        let filtered: Vec<String> = v
            .into_iter()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .collect();
        if filtered.is_empty() { None } else { Some(filtered) }
    });
    task.status = effective;
    task.report = Some(TaskReport {
        text,
        at,
        evidence: clean_evidence,
        status: Some(effective),
    });
    task.updated_at = at;
    (effective, clamped)
}

/// Find the first unanswered question on a task.
pub fn first_open_question(task: &TaskRecord) -> Option<&TaskQuestion> {
    task.questions
        .as_deref()?
        .iter()
        .find(|q| q.answer.is_none())
}

/// Answer one open question on a task; omitted/blank question_id targets first open question (fixes C4).
pub fn apply_answer_to_task(
    task: &mut TaskRecord,
    question_id: Option<&str>,
    answer_text: &str,
    at: i64,
) -> Result<TaskQuestion> {
    let trimmed = answer_text.trim();
    if trimmed.is_empty() {
        return Err(OrchestratorError::new(
            ErrorCode::InvalidInput,
            "answer text must not be empty",
        ));
    }
    let qid = question_id.map(str::trim).filter(|s| !s.is_empty());
    let questions = task.questions.as_mut().ok_or_else(|| {
        OrchestratorError::new(ErrorCode::InvalidInput, "the task has no question to answer")
    })?;
    let target = match qid {
        None => questions.iter_mut().find(|q| q.answer.is_none()),
        Some(id) => questions.iter_mut().find(|q| q.id == id),
    }
    .ok_or_else(|| {
        OrchestratorError::new(ErrorCode::InvalidInput, "the task has no question to answer")
    })?;
    if target.answer.is_some() {
        return Err(OrchestratorError::new(
            ErrorCode::InvalidInput,
            format!("question {} is already answered", target.id),
        ));
    }
    target.answer = Some(TextStamp {
        text: trimmed.to_string(),
        at,
    });
    let answered = target.clone();
    let still_open = questions.iter().any(|q| q.answer.is_none());
    task.last_reply = Some(TextStamp {
        text: trimmed.to_string(),
        at,
    });
    if !still_open && task.status == Status::WaitingReply {
        task.status = Status::InProgress;
    }
    task.updated_at = at;
    Ok(answered)
}

/// Aggregate project summaries directly from tasks (single source of truth for GUI).
pub fn summarize_projects(tasks: &[TaskRecord]) -> Vec<ProjectSummary> {
    let mut map: BTreeMap<String, ProjectSummary> = BTreeMap::new();
    for task in tasks {
        let key = task
            .project
            .as_deref()
            .filter(|s| !s.is_empty())
            .unwrap_or(&task.directory)
            .to_string();
        let entry = map.entry(key.clone()).or_insert(ProjectSummary {
            project: key,
            total: 0,
            active: 0,
            open_questions: 0,
            waiting_check: 0,
            problem: 0,
            done: 0,
            latest_updated_at: 0,
        });
        entry.total += 1;
        if task.status != Status::Done {
            entry.active += 1;
        }
        match task.status {
            Status::WaitingCheck => entry.waiting_check += 1,
            Status::Problem => entry.problem += 1,
            Status::Done => entry.done += 1,
            _ => {}
        }
        if let Some(qs) = &task.questions {
            entry.open_questions += qs.iter().filter(|q| q.answer.is_none()).count();
        }
        if task.updated_at > entry.latest_updated_at {
            entry.latest_updated_at = task.updated_at;
        }
    }
    let mut rows: Vec<ProjectSummary> = map.into_values().collect();
    rows.sort_by(|a, b| {
        b.latest_updated_at
            .cmp(&a.latest_updated_at)
            .then_with(|| a.project.cmp(&b.project))
    });
    rows
}

/// Helper to parse a JSON map cleanly.
pub fn json_object(v: Value) -> Result<Map<String, Value>> {
    match v {
        Value::Object(m) => Ok(m),
        _ => Err(OrchestratorError::new(
            ErrorCode::InvalidInput,
            "body must be a JSON object",
        )),
    }
}
