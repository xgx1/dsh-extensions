//! Domain models, errors, presets, and validation invariants for dsh-task-manager v0.8.

use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashSet};
use std::fmt;
use thiserror::Error;

pub const VERSION: &str = "0.8.0";
pub const GLOBAL_MANAGER_PRESET: &str = "task-console-global";
pub const PROJECT_MANAGER_PRESET: &str = "task-console-project";
pub const EXEC_PRESET: &str = "task-exec";
pub const MAX_AUTO_RETRIES: u32 = 3;
pub const MAX_CONCURRENT_PER_PROJECT: usize = 3;
pub const MAX_SIDEBAR_IDS: usize = 500;
pub const MAX_SESSION_ID_CHARS: usize = 256;
/// 结构审视 hold 时长：新任务先审视、后启动，到期自动放行（毫秒）。
/// 单任务卡片允许挂载的附件数量上限（与 DSH 单消息图片上限对齐）。
pub const MAX_TASK_ATTACHMENTS: usize = 20;
/// 附件展示名最大字符数（与 attachment-local 的 255 字节叶名清洗保守对齐）。
pub const MAX_TASK_ATTACHMENT_NAME_CHARS: usize = 255;
/// 图片通道接受的 4 种栅格图媒体类型（与 DSH attachment 服务一致）。
pub const TASK_IMAGE_MEDIA_TYPES: [&str; 4] =
    ["image/png", "image/jpeg", "image/webp", "image/gif"];

pub fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Status {
    #[default]
    Queued,
    Running,
    Waiting,
    Paused,
    Done,
    Failed,
}

impl Status {
    pub fn as_str(self) -> &'static str {
        match self {
            Status::Queued => "queued",
            Status::Running => "running",
            Status::Waiting => "waiting",
            Status::Paused => "paused",
            Status::Done => "done",
            Status::Failed => "failed",
        }
    }

    pub fn parse(s: &str) -> Option<Self> {
        match s.trim() {
            "queued" => Some(Status::Queued),
            "running" => Some(Status::Running),
            "waiting" => Some(Status::Waiting),
            "paused" => Some(Status::Paused),
            "done" => Some(Status::Done),
            "failed" => Some(Status::Failed),
            _ => None,
        }
    }
}

impl fmt::Display for Status {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

/// 排队优先级：P0 最高，P3 最低；None 表示未显式设置（排在显式优先级之后）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Priority {
    P0,
    P1,
    P2,
    P3,
}

impl Priority {
    /// 排序键：P0=0 … P3=3；未设置排在最后。
    pub fn rank(self) -> u8 {
        match self {
            Priority::P0 => 0,
            Priority::P1 => 1,
            Priority::P2 => 2,
            Priority::P3 => 3,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Priority::P0 => "P0",
            Priority::P1 => "P1",
            Priority::P2 => "P2",
            Priority::P3 => "P3",
        }
    }
}

/// 未显式设置优先级的任务排在最后（P0–P3 之后）。
pub fn priority_rank(priority: Option<Priority>) -> u8 {
    priority.map(Priority::rank).unwrap_or(4)
}

fn is_zero_i32(v: &i32) -> bool {
    *v == 0
}

fn is_zero_usize(v: &usize) -> bool {
    *v == 0
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum RunMode {
    #[default]
    Cwd,
    Worktree,
}

impl RunMode {
    pub fn as_str(self) -> &'static str {
        match self {
            RunMode::Cwd => "cwd",
            RunMode::Worktree => "worktree",
        }
    }

    pub fn parse(s: &str) -> Option<Self> {
        match s.trim() {
            "cwd" => Some(RunMode::Cwd),
            "worktree" => Some(RunMode::Worktree),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ToolRole {
    Global,
    Project,
    Exec,
    #[default]
    General,
}

impl ToolRole {
    pub fn parse(s: &str) -> Option<Self> {
        match s.trim() {
            "global" => Some(ToolRole::Global),
            "project" => Some(ToolRole::Project),
            "exec" => Some(ToolRole::Exec),
            "general" => Some(ToolRole::General),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuestionAnswer {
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
    #[serde(default)]
    pub blocking: bool,
    pub at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub answer: Option<QuestionAnswer>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskReport {
    pub text: String,
    pub at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub evidence: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<String>,
}

/// DSH `ImageAttachmentRef` 的持久化镜像（camelCase JSON，attachmentId 为 `sha256:<64 hex>`）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImageAttachmentRef {
    pub attachment_id: String,
    pub media_type: String,
    pub bytes: u64,
    pub width: u32,
    pub height: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
}

/// DSH `FileAttachmentRef` 的持久化镜像（原样文件，含视频）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileAttachmentRef {
    pub attachment_id: String,
    pub name: String,
    pub bytes: u64,
}

/// 任务卡片附件：归一化图片（image）或原样文件/视频（file）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum TaskAttachment {
    Image {
        #[serde(rename = "attachment")]
        attachment: ImageAttachmentRef,
        #[serde(default = "now_ms")]
        added_at: i64,
    },
    File {
        #[serde(rename = "attachment")]
        attachment: FileAttachmentRef,
        #[serde(default = "now_ms")]
        added_at: i64,
    },
}

impl TaskAttachment {
    pub fn attachment_id(&self) -> &str {
        match self {
            TaskAttachment::Image { attachment, .. } => &attachment.attachment_id,
            TaskAttachment::File { attachment, .. } => &attachment.attachment_id,
        }
    }

    pub fn kind_str(&self) -> &'static str {
        match self {
            TaskAttachment::Image { .. } => "image",
            TaskAttachment::File { .. } => "file",
        }
    }
}

fn validate_attachment_id(id: &str, field: &str) -> Result<()> {
    let Some(hex) = id.strip_prefix("sha256:") else {
        return Err(OrchestratorError::new(
            ErrorCode::InvalidInput,
            format!("{field}: attachmentId must start with sha256:"),
        ));
    };
    if hex.len() != 64 || !hex.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(OrchestratorError::new(
            ErrorCode::InvalidInput,
            format!("{field}: attachmentId must be sha256: followed by 64 hex characters"),
        ));
    }
    Ok(())
}

fn validate_attachment_name(name: &str, required: bool, field: &str) -> Result<()> {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        if required {
            return Err(OrchestratorError::new(
                ErrorCode::InvalidInput,
                format!("{field}: attachment name must not be empty"),
            ));
        }
        return Err(OrchestratorError::new(
            ErrorCode::InvalidInput,
            format!("{field}: attachment name must not be blank when present"),
        ));
    }
    if trimmed.chars().any(char::is_control) {
        return Err(OrchestratorError::new(
            ErrorCode::InvalidInput,
            format!("{field}: attachment name contains control characters"),
        ));
    }
    if trimmed.chars().count() > MAX_TASK_ATTACHMENT_NAME_CHARS {
        return Err(OrchestratorError::new(
            ErrorCode::InvalidInput,
            format!("{field}: attachment name exceeds {MAX_TASK_ATTACHMENT_NAME_CHARS} characters"),
        ));
    }
    Ok(())
}

/// 校验并归一化一个任务卡片的附件列表：逐项校验、按 attachmentId 去重（保留先出现者）、限制总数。
pub fn validate_task_attachments(raw: Vec<TaskAttachment>) -> Result<Vec<TaskAttachment>> {
    let mut seen: HashSet<String> = HashSet::with_capacity(raw.len());
    let mut out: Vec<TaskAttachment> = Vec::with_capacity(raw.len());
    for (idx, item) in raw.into_iter().enumerate() {
        let field = format!("attachments[{idx}]");
        match &item {
            TaskAttachment::Image { attachment, .. } => {
                validate_attachment_id(&attachment.attachment_id, &field)?;
                if attachment.bytes == 0 {
                    return Err(OrchestratorError::new(
                        ErrorCode::InvalidInput,
                        format!("{field}: image attachment bytes must be greater than 0"),
                    ));
                }
                if !TASK_IMAGE_MEDIA_TYPES.contains(&attachment.media_type.as_str()) {
                    return Err(OrchestratorError::new(
                        ErrorCode::InvalidInput,
                        format!(
                            "{field}: unsupported image mediaType {:?}; expected one of {}",
                            attachment.media_type,
                            TASK_IMAGE_MEDIA_TYPES.join(", ")
                        ),
                    ));
                }
                if attachment.width == 0 || attachment.height == 0 {
                    return Err(OrchestratorError::new(
                        ErrorCode::InvalidInput,
                        format!(
                            "{field}: image attachment width and height must be greater than 0"
                        ),
                    ));
                }
                if let Some(name) = attachment.name.as_deref() {
                    validate_attachment_name(name, false, &field)?;
                }
            }
            TaskAttachment::File { attachment, .. } => {
                validate_attachment_id(&attachment.attachment_id, &field)?;
                if attachment.bytes == 0 {
                    return Err(OrchestratorError::new(
                        ErrorCode::InvalidInput,
                        format!("{field}: file attachment bytes must be greater than 0"),
                    ));
                }
                validate_attachment_name(&attachment.name, true, &field)?;
            }
        }
        if seen.insert(item.attachment_id().to_string()) {
            out.push(item);
        }
    }
    if out.len() > MAX_TASK_ATTACHMENTS {
        return Err(OrchestratorError::new(
            ErrorCode::InvalidInput,
            format!(
                "task attachments exceed maximum of {MAX_TASK_ATTACHMENTS} (got {})",
                out.len()
            ),
        ));
    }
    Ok(out)
}

/// 合并两组任务附件：保留先出现顺序按 attachmentId 去重，并重新执行校验与上限检查。
pub fn merge_task_attachments(
    base: &[TaskAttachment],
    extra: &[TaskAttachment],
) -> Result<Vec<TaskAttachment>> {
    let mut combined = Vec::with_capacity(base.len() + extra.len());
    combined.extend(base.iter().cloned());
    combined.extend(extra.iter().cloned());
    validate_task_attachments(combined)
}

/// 快速派发时暂存的附件包：`POST /dispatch` 保存、`task_dispatch` 消费后删除。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DispatchBundle {
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    pub text_hash: String,
    #[serde(default)]
    pub attachments: Vec<TaskAttachment>,
    pub created_at: i64,
}

pub const MAX_TEST_ROUNDS: u32 = 3;
pub const MAX_ACCEPTANCE_ROUNDS: u32 = 2;
pub const MAX_VERDICT_NUDGES: u32 = 1;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum TaskPhase {
    #[default]
    Dev,
    Testing,
    Done,
}

/// Who initiated a pause (absorbed from task/tpauseau).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum PauseSource {
    User,
    Manager,
    Engine,
}

impl PauseSource {
    pub fn as_str(self) -> &'static str {
        match self {
            PauseSource::User => "user",
            PauseSource::Manager => "manager",
            PauseSource::Engine => "engine",
        }
    }
}

/// Fine-grained v3 workflow stage layered over legacy 6-state Status.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TaskWorkflowStage {
    Queued,
    Running,
    WaitingAiAcceptance,
    WaitingHumanAcceptance,
    VerifiedUnmerged,
    LockedDone,
    Paused,
    Failed,
}

impl TaskWorkflowStage {
    pub fn as_str(self) -> &'static str {
        match self {
            TaskWorkflowStage::Queued => "queued",
            TaskWorkflowStage::Running => "running",
            TaskWorkflowStage::WaitingAiAcceptance => "waiting_ai_acceptance",
            TaskWorkflowStage::WaitingHumanAcceptance => "waiting_human_acceptance",
            TaskWorkflowStage::VerifiedUnmerged => "verified_unmerged",
            TaskWorkflowStage::LockedDone => "locked_done",
            TaskWorkflowStage::Paused => "paused",
            TaskWorkflowStage::Failed => "failed",
        }
    }
}

/// 0-Token deterministic self-check gate result (build / typecheck / tests exit 0).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SelfCheckResult {
    pub passed: bool,
    pub exit_code: i32,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub commands: Vec<String>,
    #[serde(default)]
    pub summary: String,
    pub checked_at: i64,
}

/// 4-section structured blocking alert for major deadlocks (stuck-notify).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StuckAlert {
    pub id: String,
    /// ① 现在为什么严重卡死
    pub why_stuck: String,
    /// ② 这个问题本身是干什么的
    pub problem_purpose: String,
    /// ③ 怎么决策（各选项利弊）
    #[serde(default)]
    pub decision_options: Vec<String>,
    /// ④ 给我怎么选（首推项）
    pub recommended_choice: String,
    pub created_at: i64,
    #[serde(default)]
    pub resolved: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resolution: Option<String>,
}

/// 任务等待的设备/头显声明（waitOn）：设备离线超过 grace 后派生 device_offline 提醒。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceWait {
    pub device_id: String,
    #[serde(default)]
    pub label: String,
    /// "tcp" | "adb" | "none"（none = 仅外部 device-status 推送）
    #[serde(default = "default_probe_kind")]
    pub probe_kind: String,
    #[serde(default)]
    pub probe_target: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub since: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub grace_minutes: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hint: Option<String>,
    #[serde(default)]
    pub urgent: bool,
}

fn default_probe_kind() -> String {
    "none".into()
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskRecord {
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub display_code: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub legacy_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub requirement_id: Option<String>,
    pub title: String,
    pub content: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub attachments: Vec<TaskAttachment>,
    pub status: Status,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workflow_stage: Option<TaskWorkflowStage>,
    pub project: String,
    pub directory: String,
    pub run_mode: RunMode,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub worktree_branch: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub worktree_path: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub write_scopes: Vec<String>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub verified_unmerged: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub global_session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub exec_session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dev_subagent_id: Option<String>,
    #[serde(default)]
    pub phase: TaskPhase,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub test_session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub test_model: Option<String>,
    #[serde(default)]
    pub test_round: u32,
    #[serde(default)]
    pub test_nudge_count: u32,
    #[serde(default)]
    pub skip_test: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pending_acceptance_feedback: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub goal_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub batch: Option<String>,
    /// 调度优先级（结构审视可给排队任务设 P0–P3）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub priority: Option<Priority>,
    /// 同优先级内的排序号（越小越先）。
    #[serde(default, skip_serializing_if = "is_zero_i32")]
    pub order: i32,
    /// 新任务「先审视、后启动」hold：pending=true 时自动调度跳过，到期自动放行。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub structure_review: Option<StructureReviewHold>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub depends_on: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub wait_on: Option<DeviceWait>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub strict_dependency: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub doc_fingerprint: Option<String>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub locked_done: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rework_of: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pause_reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pause_source: Option<PauseSource>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub paused_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub retry_after: Option<i64>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub risk_notes: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub self_check_gate: Option<SelfCheckResult>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stuck_alert: Option<StuckAlert>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default)]
    pub escalation_index: u32,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub model_history: Vec<ModelAttempt>,
    pub needs_review: bool,
    pub acknowledged: bool,
    pub auto_retries: u32,
    pub questions: Vec<TaskQuestion>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub report: Option<TaskReport>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub reports: Vec<TaskReport>,
    pub created_at: i64,
    pub updated_at: i64,
}

impl TaskRecord {
    /// Clear every pause field when a task leaves the paused state.
    pub fn clear_pause(&mut self) {
        self.pause_reason = None;
        self.pause_source = None;
        self.paused_at = None;
    }

    /// Mark a task paused and record who paused it, so the panel can tell an automatic
    /// pause (manager/engine) from a pause the user clicked.
    pub fn mark_paused(&mut self, reason: impl Into<String>, source: PauseSource) {
        self.status = Status::Paused;
        self.pause_reason = Some(reason.into());
        self.pause_source = Some(source);
        self.paused_at = Some(now_ms());
    }

    pub fn has_open_questions(&self) -> bool {
        self.questions.iter().any(|q| q.answer.is_none())
    }

    pub fn has_open_blocking_questions(&self) -> bool {
        self.questions
            .iter()
            .any(|q| q.answer.is_none() && q.blocking)
    }

    pub fn is_waiting_reply(&self) -> bool {
        self.status == Status::Waiting || self.has_open_questions()
    }

    pub fn is_awaiting_acceptance(&self) -> bool {
        (self.status == Status::Done && !self.acknowledged)
            || matches!(
                self.workflow_stage,
                Some(TaskWorkflowStage::WaitingAiAcceptance)
                    | Some(TaskWorkflowStage::WaitingHumanAcceptance)
                    | Some(TaskWorkflowStage::VerifiedUnmerged)
            )
    }

    /// True if this task satisfies a downstream dependency edge.
    /// Default: unlocks downstream upon reaching WaitingAiAcceptance / WaitingHumanAcceptance / VerifiedUnmerged / Done.
    /// Strict (`strict_dependency = true`): requires locked_done or acknowledged Done.
    pub fn satisfies_dependency(&self, strict: bool) -> bool {
        if strict {
            self.locked_done || (self.status == Status::Done && self.acknowledged)
        } else {
            self.locked_done
                || self.status == Status::Done
                || matches!(
                    self.workflow_stage,
                    Some(TaskWorkflowStage::WaitingAiAcceptance)
                        | Some(TaskWorkflowStage::WaitingHumanAcceptance)
                        | Some(TaskWorkflowStage::VerifiedUnmerged)
                        | Some(TaskWorkflowStage::LockedDone)
                )
        }
    }

    /// Append a new report to `reports` without truncating history (v3 removes the 20-item cap).
    pub fn push_report(&mut self, next: TaskReport) {
        if self.reports.is_empty()
            && let Some(prev) = self.report.clone()
        {
            self.reports.push(prev);
        }
        self.reports.push(next.clone());
        self.report = Some(next);
    }
}

fn default_true() -> bool {
    true
}

/// First-class RequirementGroup (REQ-001) wrapping GoalNode (GOAL-001) -> TaskRecord (TASK-001).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RequirementGroup {
    pub id: String,
    pub display_code: String,
    pub project: String,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub doc_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub doc_fingerprint: Option<String>,
    #[serde(default)]
    pub collapsed: bool,
    #[serde(default)]
    pub archived: bool,
    #[serde(default)]
    pub order: i32,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GoalNode {
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub display_code: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub requirement_id: Option<String>,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub batch: Option<String>,
    #[serde(default)]
    pub depends_on: Vec<String>,
    #[serde(default = "default_true")]
    pub finalized: bool,
    #[serde(default)]
    pub paused: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pause_reason: Option<String>,
    #[serde(default)]
    pub order: i32,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum GateVerdict {
    Accepted,
    Rejected,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GateDecision {
    pub verdict: GateVerdict,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
    pub at: i64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum AcceptanceState {
    #[default]
    Idle,
    Running,
    ReadyForHuman,
    Rejected,
    Blocked,
}

/// 一个要用户亲手验收的功能点：名称、怎么测、应该看到什么。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FeaturePoint {
    pub name: String,
    pub how_to_test: String,
    pub expected: String,
}

/// 一项要用户阅读的材料（验收前先读什么）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReadingItem {
    /// 这份材料是什么（文档名 / 任务汇报标题等）。
    pub title: String,
    /// 在哪读：项目相对/绝对路径、URL、任务卡片或文档小节。
    pub location: String,
    /// 重点看什么 / 读完要核对哪些信息。
    pub focus: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ManualAcceptanceGuide {
    /// 「一键启动」逐条执行的命令。
    #[serde(default)]
    pub launch: Vec<String>,
    /// 需要用户亲手连接的设备说明；不需要就留空。
    #[serde(default)]
    pub device_notes: String,
    /// 要用户验收的功能点清单。
    #[serde(default)]
    pub features: Vec<FeaturePoint>,
    /// 要阅读哪些内容（验收前先看什么、在哪看、重点看什么）。
    #[serde(default)]
    pub reading_list: Vec<ReadingItem>,
    /// 验收通过标准：逐条可核对，全部满足才算通过。
    #[serde(default)]
    pub pass_criteria: Vec<String>,
    pub changed_files: String,
    pub not_done: String,
    pub updated_at: i64,
    // 旧版 6 段纯文本字段：只为让升级前写入的文档还能显示，新文档不再写。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub startup: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub running_services: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub restart_guide: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub user_steps: Option<String>,
}

/// 校验「阅读清单 + 通过标准」这两项用户验收必读内容，返回缺失字段列表。
pub fn review_brief_missing(reading_list: &[ReadingItem], pass_criteria: &[String]) -> Vec<String> {
    let mut missing: Vec<String> = Vec::new();
    if reading_list.is_empty() {
        missing.push("readingList（要阅读哪些内容）".into());
    }
    for (i, item) in reading_list.iter().enumerate() {
        for (name, val) in [
            ("title", &item.title),
            ("location", &item.location),
            ("focus", &item.focus),
        ] {
            if val.trim().is_empty() {
                missing.push(format!("readingList[{i}].{name}"));
            }
        }
    }
    if pass_criteria.is_empty() || pass_criteria.iter().all(|c| c.trim().is_empty()) {
        missing.push("passCriteria（验收通过标准）".into());
    }
    for (i, c) in pass_criteria.iter().enumerate() {
        if c.trim().is_empty() {
            missing.push(format!("passCriteria[{i}]"));
        }
    }
    missing
}

impl ManualAcceptanceGuide {
    pub fn validate(&self) -> Result<()> {
        let mut missing: Vec<String> = Vec::new();
        if self.launch.iter().all(|c| c.trim().is_empty()) {
            missing.push("launch（启动命令）".into());
        }
        if self.features.is_empty() {
            missing.push("features（功能点清单）".into());
        }
        for (i, f) in self.features.iter().enumerate() {
            for (name, val) in [
                ("name", &f.name),
                ("howToTest", &f.how_to_test),
                ("expected", &f.expected),
            ] {
                if val.trim().is_empty() {
                    missing.push(format!("features[{i}].{name}"));
                }
            }
        }
        missing.extend(review_brief_missing(
            &self.reading_list,
            &self.pass_criteria,
        ));
        for (name, val) in [
            ("changedFiles（改动的文件清单）", &self.changed_files),
            ("notDone（未做项清单）", &self.not_done),
        ] {
            if val.trim().is_empty() {
                missing.push(name.into());
            }
        }
        if !missing.is_empty() {
            return Err(OrchestratorError::new(
                ErrorCode::InvalidInput,
                format!("人工测试文档缺少必填项：{}", missing.join("、")),
            ));
        }
        Ok(())
    }

    /// 生成仅含「阅读清单 + 通过标准」的人工评审指南（供 task_refactor 的 reviewBrief 使用）。
    pub fn from_review_brief(
        reading_list: Vec<ReadingItem>,
        pass_criteria: Vec<String>,
        updated_at: i64,
    ) -> Self {
        ManualAcceptanceGuide {
            launch: Vec::new(),
            device_notes: String::new(),
            features: Vec::new(),
            reading_list,
            pass_criteria,
            changed_files: String::new(),
            not_done: String::new(),
            updated_at,
            startup: None,
            running_services: None,
            restart_guide: None,
            user_steps: None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcceptanceGate {
    pub id: String,
    pub title: String,
    #[serde(default)]
    pub goal_ids: Vec<String>,
    #[serde(default)]
    pub blocking: bool,
    #[serde(default)]
    pub decisions: BTreeMap<String, GateDecision>,
    #[serde(default)]
    pub order: i32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub acceptance_session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub acceptance_model: Option<String>,
    #[serde(default)]
    pub acceptance_state: AcceptanceState,
    #[serde(default)]
    pub acceptance_round: u32,
    #[serde(default)]
    pub acceptance_nudge_count: u32,
    #[serde(default)]
    pub acceptance_auto_retries: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub acceptance_last_note: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub manual_guide: Option<ManualAcceptanceGuide>,
    #[serde(default)]
    pub skip_acceptance: bool,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectGraph {
    pub project: String,
    #[serde(default)]
    pub requirements: Vec<RequirementGroup>,
    #[serde(default)]
    pub goals: Vec<GoalNode>,
    #[serde(default)]
    pub gates: Vec<AcceptanceGate>,
    /// 最近一次结构审视留痕（`task_refactor.reviewSummary` 写入）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_structure_review: Option<LastStructureReview>,
    pub updated_at: i64,
}

/// 新任务「先审视、后启动」hold 标记。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StructureReviewHold {
    #[serde(default)]
    pub pending: bool,
    #[serde(default)]
    pub since: i64,
}

/// 最近一次结构审视留痕（写在 ProjectGraph JSON，向后兼容）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LastStructureReview {
    pub at: i64,
    pub summary: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub changed_task_ids: Vec<String>,
    #[serde(default, skip_serializing_if = "is_zero_usize")]
    pub cleared_review_count: usize,
}

/// 引擎计算的项目结构诊断（`task_list` 文本/数据、看板徽标与结构提醒共用）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StructureDiagnostics {
    pub capacity: usize,
    pub running: usize,
    pub free_slots: usize,
    pub queued_unstarted: usize,
    pub ready_not_started: usize,
    pub blocked_by_task: usize,
    pub blocked_by_goal: usize,
    pub orphan_queued: usize,
    pub waiting_on_running: usize,
    pub serial_chain_max: usize,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub serial_chain_task_ids: Vec<String>,
    pub pending_review_count: usize,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub pending_review_task_ids: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_review_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_review_summary: Option<String>,
    #[serde(default)]
    pub model_spread: BTreeMap<String, usize>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub empty_goals: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub paused_goals: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub draft_goals: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TimelineSessionSummary {
    pub tree_title: String,
    pub done: usize,
    pub total: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub current_step: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub current_status: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelAttempt {
    pub model: String,
    pub reason: String,
    pub at: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelCatalogEntry {
    pub route: String,
    pub provider: String,
    pub model: String,
    pub name: String,
    #[serde(default)]
    pub provider_name: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelRoutingConfig {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub manager_model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub acceptance_model: Option<String>,
    #[serde(default = "default_true")]
    pub ai_auto_select: bool,
    #[serde(default)]
    pub escalation_ladder: Vec<String>,
    /// 自治编排配置（与核心 AutonomyConfig 同构；此处以 JSON 透传，保证 L0–L3 可在 GUI 配置/回退）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub autonomy: Option<serde_json::Value>,
}

impl Default for ModelRoutingConfig {
    fn default() -> Self {
        Self {
            manager_model: Some("sensenova/deepseek-flash".into()),
            acceptance_model: None,
            ai_auto_select: true,
            escalation_ladder: vec![
                "sensenova/deepseek-flash".into(),
                "nvidia-nim/moonshotai/kimi-k3.1-pro".into(),
                "agy-acp/claude-sonnet-5-5".into(),
                "agy-acp/gemini-4-neon".into(),
                "agy-acp/claude-opus-5-5".into(),
            ],
            autonomy: Some(default_autonomy_config()),
        }
    }
}

pub fn default_autonomy_config() -> serde_json::Value {
    serde_json::json!({
        "level": "l2",
        "questionGraceMs": 600000,
        "acceptanceReviewWindowMs": 1800000,
        "goalAutoFinalizeMs": 60000,
        "retry": { "baseMs": 15000, "factor": 2, "maxMs": 600000, "jitter": true, "budget": 9 },
        "safetyGate": { "categories": [], "allowlist": [] }
    })
}

/// Split a canonical `provider/model` route on the FIRST `/`, preserving slashes in model IDs
/// such as `nvidia-nim/moonshotai/kimi-k3.1-pro`.
pub fn split_model_route(route: &str) -> Option<(&str, &str)> {
    let trimmed = route.trim();
    let (provider, model) = trimmed.split_once('/')?;
    let p = provider.trim();
    let m = model.trim();
    if p.is_empty() || m.is_empty() {
        return None;
    }
    Some((p, m))
}

/// Normalize and validate a `ModelRoutingConfig`.
pub fn normalize_routing_config(raw: ModelRoutingConfig) -> Result<ModelRoutingConfig> {
    let manager_model = match raw
        .manager_model
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(route) => {
            let (p, m) = split_model_route(route).ok_or_else(|| {
                OrchestratorError::new(
                    ErrorCode::InvalidInput,
                    format!("invalid managerModel route {route:?}; expected provider/model"),
                )
            })?;
            Some(format!("{p}/{m}"))
        }
        None => None,
    };
    let mut seen = HashSet::new();
    let mut ladder = Vec::new();
    for item in raw.escalation_ladder {
        let trimmed = item.trim();
        if trimmed.is_empty() {
            continue;
        }
        let (p, m) = split_model_route(trimmed).ok_or_else(|| {
            OrchestratorError::new(
                ErrorCode::InvalidInput,
                format!("invalid escalationLadder route {trimmed:?}; expected provider/model"),
            )
        })?;
        let canonical = format!("{p}/{m}");
        if seen.insert(canonical.clone()) {
            ladder.push(canonical);
        }
    }
    let acceptance_model = match raw
        .acceptance_model
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(route) => {
            let (p, m) = split_model_route(route).ok_or_else(|| {
                OrchestratorError::new(
                    ErrorCode::InvalidInput,
                    format!("invalid acceptanceModel route {route:?}; expected provider/model"),
                )
            })?;
            Some(format!("{p}/{m}"))
        }
        None => None,
    };
    Ok(ModelRoutingConfig {
        manager_model,
        acceptance_model,
        ai_auto_select: raw.ai_auto_select,
        escalation_ladder: ladder,
        autonomy: Some(normalize_autonomy_config(raw.autonomy)?),
    })
}

/// Validate the GUI-editable autonomy block (L0–L3 + fallback); keep unknown fields intact
/// so the merged core's full AutonomyConfig round-trips without loss.
fn normalize_autonomy_config(raw: Option<serde_json::Value>) -> Result<serde_json::Value> {
    let Some(value) = raw else {
        return Ok(default_autonomy_config());
    };
    let Some(obj) = value.as_object() else {
        return Err(OrchestratorError::new(
            ErrorCode::InvalidInput,
            "autonomy must be a JSON object",
        ));
    };
    let level = match obj.get("level") {
        None | Some(serde_json::Value::Null) => "l2".to_string(),
        Some(serde_json::Value::String(s)) => {
            let lower = s.trim().to_ascii_lowercase();
            if !matches!(lower.as_str(), "l0" | "l1" | "l2" | "l3") {
                return Err(OrchestratorError::new(
                    ErrorCode::InvalidInput,
                    format!("invalid autonomy level {s:?}; expected l0, l1, l2 or l3"),
                ));
            }
            lower
        }
        Some(_) => {
            return Err(OrchestratorError::new(
                ErrorCode::InvalidInput,
                "autonomy.level must be a string (l0|l1|l2|l3)",
            ));
        }
    };
    let mut out = obj.clone();
    out.insert("level".to_string(), serde_json::Value::String(level));
    Ok(serde_json::Value::Object(out))
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ManagerEntry {
    pub session_id: String,
    pub cwd: String,
    pub preset: String,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConsoleState {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub global: Option<ManagerEntry>,
    #[serde(default)]
    pub projects: BTreeMap<String, ManagerEntry>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectSummary {
    pub project: String,
    pub total: usize,
    pub running: usize,
    pub waiting: usize,
    pub unread_done: usize,
}

/// Append-only task evidence record (no 20-row truncation cap).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskEvidence {
    pub id: String,
    pub task_id: String,
    pub project: String,
    /// e.g. "report" | "self_check" | "ai_acceptance" | "human_acceptance" | "merge"
    pub kind: String,
    pub summary: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub exit_code: Option<i32>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub commands: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub evidence: Vec<String>,
    pub created_at: i64,
}

/// Behavioral/design document SHA-256 fingerprint gate.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DocFingerprint {
    pub id: String,
    pub project: String,
    pub doc_path: String,
    pub sha256: String,
    pub updated_at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub locked_by_task_id: Option<String>,
}

/// Risk level for pending decisions & safety gate classification.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DecisionRiskLevel {
    #[default]
    Low,
    Medium,
    High,
    Destructive,
}

impl DecisionRiskLevel {
    pub fn as_str(self) -> &'static str {
        match self {
            DecisionRiskLevel::Low => "low",
            DecisionRiskLevel::Medium => "medium",
            DecisionRiskLevel::High => "high",
            DecisionRiskLevel::Destructive => "destructive",
        }
    }

    pub fn is_high_risk(self) -> bool {
        matches!(
            self,
            DecisionRiskLevel::High | DecisionRiskLevel::Destructive
        )
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PendingDecisionStatus {
    #[default]
    Pending,
    AutoApplied,
    Confirmed,
    Overridden,
    Dismissed,
}

impl PendingDecisionStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            PendingDecisionStatus::Pending => "pending",
            PendingDecisionStatus::AutoApplied => "auto_applied",
            PendingDecisionStatus::Confirmed => "confirmed",
            PendingDecisionStatus::Overridden => "overridden",
            PendingDecisionStatus::Dismissed => "dismissed",
        }
    }
}

/// Per-task pending decision table row (auto-mode fills default & proceeds on safe branches; user backfill wakes owner session).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingDecision {
    pub id: String,
    pub project: String,
    pub task_id: String,
    pub question: String,
    /// "回答它是为了干什么"
    pub purpose: String,
    pub recommended_default: String,
    #[serde(default)]
    pub risk_level: DecisionRiskLevel,
    #[serde(default)]
    pub status: PendingDecisionStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub user_answer: Option<String>,
    #[serde(default)]
    pub auto_applied: bool,
    pub created_at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resolved_at: Option<i64>,
}

/// Three-state system operating mode.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SystemModeKind {
    #[default]
    AutoByTime,
    LockedManual,
    LockedAuto,
}

impl SystemModeKind {
    pub fn as_str(self) -> &'static str {
        match self {
            SystemModeKind::AutoByTime => "auto_by_time",
            SystemModeKind::LockedManual => "locked_manual",
            SystemModeKind::LockedAuto => "locked_auto",
        }
    }

    pub fn parse(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "auto_by_time" | "auto-by-time" | "auto-schedule" | "auto_schedule" => {
                Some(SystemModeKind::AutoByTime)
            }
            "locked_manual" | "locked-manual" | "lock-manual" | "lock_manual" | "manual" => {
                Some(SystemModeKind::LockedManual)
            }
            "locked_auto" | "locked-auto" | "lock-auto" | "lock_auto" | "auto" => {
                Some(SystemModeKind::LockedAuto)
            }
            _ => None,
        }
    }

    pub fn cycle_next(self) -> Self {
        match self {
            SystemModeKind::AutoByTime => SystemModeKind::LockedManual,
            SystemModeKind::LockedManual => SystemModeKind::LockedAuto,
            SystemModeKind::LockedAuto => SystemModeKind::AutoByTime,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum EffectiveMode {
    Manual,
    Auto,
}

impl EffectiveMode {
    pub fn as_str(self) -> &'static str {
        match self {
            EffectiveMode::Manual => "manual",
            EffectiveMode::Auto => "auto",
        }
    }
}

/// Persisted system_mode singleton row (table system_mode, id = 1).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SystemModeState {
    #[serde(default)]
    pub mode: SystemModeKind,
    #[serde(default = "default_work_start_hour")]
    pub work_start_hour: u8,
    #[serde(default = "default_work_end_hour")]
    pub work_end_hour: u8,
    #[serde(default = "default_acceptance_slots")]
    pub acceptance_slots: Vec<u8>,
    /// t-auto-ts switch: enables safe L0/L1 autonomous task-scheduling helpers (NEVER L2 auto-approval!).
    #[serde(default)]
    pub auto_ts_enabled: bool,
    #[serde(default)]
    pub updated_at: i64,
    #[serde(default = "default_system_actor")]
    pub updated_by: String,
}

fn default_work_start_hour() -> u8 {
    8
}
fn default_work_end_hour() -> u8 {
    20
}
fn default_acceptance_slots() -> Vec<u8> {
    vec![7, 11, 14, 19]
}
fn default_system_actor() -> String {
    "system".into()
}

impl Default for SystemModeState {
    fn default() -> Self {
        Self {
            mode: SystemModeKind::AutoByTime,
            work_start_hour: default_work_start_hour(),
            work_end_hour: default_work_end_hour(),
            acceptance_slots: default_acceptance_slots(),
            auto_ts_enabled: false,
            updated_at: now_ms(),
            updated_by: default_system_actor(),
        }
    }
}

impl SystemModeState {
    /// Resolve effective operating mode for a given local hour (0..24).
    pub fn effective_at_hour(&self, hour: u8) -> EffectiveMode {
        match self.mode {
            SystemModeKind::LockedManual => EffectiveMode::Manual,
            SystemModeKind::LockedAuto => EffectiveMode::Auto,
            SystemModeKind::AutoByTime => {
                if self.work_start_hour < self.work_end_hour {
                    if hour >= self.work_start_hour && hour < self.work_end_hour {
                        EffectiveMode::Manual
                    } else {
                        EffectiveMode::Auto
                    }
                } else if hour >= self.work_start_hour || hour < self.work_end_hour {
                    EffectiveMode::Manual
                } else {
                    EffectiveMode::Auto
                }
            }
        }
    }

    pub fn to_view(&self, local_hour: u8) -> SystemModeView {
        let effective = self.effective_at_hour(local_hour);
        let label = match (self.mode, effective) {
            (SystemModeKind::AutoByTime, EffectiveMode::Manual) => "自动时段(人工)".to_string(),
            (SystemModeKind::AutoByTime, EffectiveMode::Auto) => "自动时段(自动)".to_string(),
            (SystemModeKind::LockedManual, _) => "锁定人工".to_string(),
            (SystemModeKind::LockedAuto, _) => "锁定自动".to_string(),
        };
        let next_change_hour = match self.mode {
            SystemModeKind::AutoByTime => {
                if effective == EffectiveMode::Manual {
                    Some(self.work_end_hour)
                } else {
                    Some(self.work_start_hour)
                }
            }
            _ => None,
        };
        let mut slots = self.acceptance_slots.clone();
        slots.sort_unstable();
        slots.dedup();
        let next_acceptance_slot = slots
            .iter()
            .copied()
            .find(|&h| h > local_hour)
            .or_else(|| slots.first().copied());
        SystemModeView {
            mode: self.mode,
            effective_mode: effective,
            label,
            work_start_hour: self.work_start_hour,
            work_end_hour: self.work_end_hour,
            acceptance_slots: slots,
            auto_ts_enabled: self.auto_ts_enabled,
            next_schedule_change_hour: next_change_hour,
            next_acceptance_slot,
            updated_at: self.updated_at,
            updated_by: self.updated_by.clone(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SystemModeView {
    pub mode: SystemModeKind,
    pub effective_mode: EffectiveMode,
    pub label: String,
    pub work_start_hour: u8,
    pub work_end_hour: u8,
    pub acceptance_slots: Vec<u8>,
    pub auto_ts_enabled: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_schedule_change_hour: Option<u8>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_acceptance_slot: Option<u8>,
    pub updated_at: i64,
    pub updated_by: String,
}

/// Failure classification (absorbed from task/tautocor): transient backoff vs quota vs terminal.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum FailureClass {
    Transient,
    Quota,
    Terminal,
}

impl FailureClass {
    pub fn as_str(self) -> &'static str {
        match self {
            FailureClass::Transient => "transient",
            FailureClass::Quota => "quota",
            FailureClass::Terminal => "terminal",
        }
    }
}

pub fn classify_failure_text(raw: &str) -> FailureClass {
    let lower = raw.to_ascii_lowercase();
    if [
        "quota",
        "额度",
        "配额",
        "rate limit",
        "too many requests",
        "insufficient_quota",
        "quota_exceeded",
        "余额不足",
        "限流",
        "429",
    ]
    .iter()
    .any(|n| lower.contains(n))
    {
        return FailureClass::Quota;
    }
    if [
        "invalid_input",
        "invalid input",
        "forbidden",
        "unauthorized",
        "permission denied",
        "安全门",
        "already answered",
        "not found",
        "task_running",
        "locked_done",
    ]
    .iter()
    .any(|n| lower.contains(n))
    {
        return FailureClass::Terminal;
    }
    FailureClass::Transient
}

/// Exponential backoff delay (ms) for transient failures (15s -> 30s -> 60s -> 120s).
pub fn backoff_delay_ms(attempt: u32) -> i64 {
    let clamped = attempt.min(4);
    15_000i64.saturating_mul(1i64 << clamped)
}

/// Safety gate tier (absorbed from task/tautocor, strictly NO default L2 auto-approval!).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SafetyGateLevel {
    L0Safe,
    L1Review,
    L2Restricted,
    L3Destructive,
}

impl SafetyGateLevel {
    pub fn as_str(self) -> &'static str {
        match self {
            SafetyGateLevel::L0Safe => "l0_safe",
            SafetyGateLevel::L1Review => "l1_review",
            SafetyGateLevel::L2Restricted => "l2_restricted",
            SafetyGateLevel::L3Destructive => "l3_destructive",
        }
    }

    /// Strictly forbid automatic approval for L2 (restricted) and L3 (destructive).
    pub fn allows_auto_proceed(self) -> bool {
        matches!(self, SafetyGateLevel::L0Safe | SafetyGateLevel::L1Review)
    }
}

/// Classify text (question/action/command) against safety gates.
/// L2/L3 (production merge, credentials, destructive deletion, DB drops, force push) NEVER auto-approve.
pub fn classify_safety_gate(text: &str) -> SafetyGateLevel {
    let lower = text.to_ascii_lowercase();
    if [
        "rm -rf",
        "drop table",
        "drop database",
        "truncate table",
        "git push --force",
        "git push -f",
        "git reset --hard",
        "delete production",
        "删库",
        "清库",
        "销毁数据",
        "不可逆删除",
        "强覆未提交",
    ]
    .iter()
    .any(|k| lower.contains(k))
    {
        return SafetyGateLevel::L3Destructive;
    }
    if [
        "git merge",
        "auto-merge",
        "自动合并",
        "api key",
        "apikey",
        "token",
        "password",
        "credential",
        "secret",
        "billing",
        "payment",
        "生产部署",
        "发布上线",
        "凭据",
        "密钥",
        "付款",
        "权限变更",
        "destructive",
    ]
    .iter()
    .any(|k| lower.contains(k))
    {
        return SafetyGateLevel::L2Restricted;
    }
    if [
        "schema",
        "migration",
        "refactor",
        "architecture",
        "依赖升级",
        "接口变更",
        "配置变更",
    ]
    .iter()
    .any(|k| lower.contains(k))
    {
        return SafetyGateLevel::L1Review;
    }
    SafetyGateLevel::L0Safe
}

/// Decision audit log entry (append-only in decisions_audit).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutoDecision {
    pub id: String,
    pub at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub task_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub gate_id: Option<String>,
    pub action: String,
    pub source: String,
    #[serde(default = "default_safety_l0")]
    pub safety_level: SafetyGateLevel,
    pub detail: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub actor: Option<String>,
}

fn default_safety_l0() -> SafetyGateLevel {
    SafetyGateLevel::L0Safe
}

impl AutoDecision {
    pub fn new(
        action: impl Into<String>,
        source: impl Into<String>,
        safety_level: SafetyGateLevel,
        detail: impl Into<String>,
        at: i64,
    ) -> Self {
        Self {
            id: format!("dec-{}", uuid::Uuid::new_v4().simple()),
            at,
            project: None,
            task_id: None,
            gate_id: None,
            action: action.into(),
            source: source.into(),
            safety_level,
            detail: detail.into(),
            actor: None,
        }
    }

    pub fn for_project(mut self, project: impl Into<String>) -> Self {
        self.project = Some(project.into());
        self
    }

    pub fn for_task(mut self, task_id: impl Into<String>) -> Self {
        self.task_id = Some(task_id.into());
        self
    }

    pub fn for_gate(mut self, gate_id: impl Into<String>) -> Self {
        self.gate_id = Some(gate_id.into());
        self
    }
}

/// 4-slot batched AI acceptance run record (07:00 / 11:00 / 14:00 / 19:00 or manual).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcceptanceBatchRecord {
    pub id: String,
    pub slot_hour: u8,
    pub project: String,
    /// "scheduled" | "manual"
    pub trigger: String,
    /// "running" | "completed" | "partial"
    pub status: String,
    #[serde(default)]
    pub task_ids: Vec<String>,
    #[serde(default)]
    pub passed_ids: Vec<String>,
    #[serde(default)]
    pub failed_ids: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub acceptance_session_id: Option<String>,
    pub started_at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub completed_at: Option<i64>,
}

/// Single owner main session per project + rollover metadata.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OwnerSessionRecord {
    pub project: String,
    pub session_id: String,
    pub cwd: String,
    #[serde(default)]
    pub rollover_count: u32,
    #[serde(default)]
    pub context_tokens: u64,
    #[serde(default)]
    pub in_flight_subagents: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_fingerprint: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rollover_brief_path: Option<String>,
    pub updated_at: i64,
}

/// Worktree conflict pre-check + diff summary result (NEVER auto-merges).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MergePreviewResult {
    pub task_id: String,
    pub project: String,
    pub branch: String,
    pub target_branch: String,
    pub can_merge_cleanly: bool,
    #[serde(default)]
    pub conflicts: Vec<String>,
    #[serde(default)]
    pub diff_stat: String,
    #[serde(default)]
    pub commits: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub worktree_path: Option<String>,
}

/// Explicit human one-click Merge & Cleanup result.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MergeExecuteResult {
    pub ok: bool,
    pub task_id: String,
    pub branch: String,
    pub target_branch: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub merge_commit: Option<String>,
    pub worktree_removed: bool,
    pub branch_deleted: bool,
    pub message: String,
}

/// Structure review insight for project task graph (structure-review feature).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StructureReviewReport {
    pub project: String,
    pub total_tasks: usize,
    pub ungrouped_tasks: usize,
    pub max_chain_depth: usize,
    pub stale_paused_tasks: usize,
    pub verified_unmerged_tasks: usize,
    #[serde(default)]
    pub recommendations: Vec<String>,
    pub generated_at: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StateSnapshot {
    #[serde(default = "default_schema_version_3")]
    pub schema_version: u32,
    pub tasks: Vec<TaskRecord>,
    pub projects: Vec<ProjectSummary>,
    pub console: ConsoleState,
    #[serde(default)]
    pub graphs: Vec<ProjectGraph>,
    #[serde(default)]
    pub timeline: BTreeMap<String, TimelineSessionSummary>,
    #[serde(default)]
    pub routing: ModelRoutingConfig,
    #[serde(default)]
    pub available_models: Vec<ModelCatalogEntry>,
    #[serde(default)]
    pub routing_warnings: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub system_mode: Option<SystemModeView>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub pending_decisions: Vec<PendingDecision>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub decisions_audit: Vec<AutoDecision>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub acceptance_batches: Vec<AcceptanceBatchRecord>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub owner_sessions: Vec<OwnerSessionRecord>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub doc_fingerprints: Vec<DocFingerprint>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub alerts: Vec<crate::alerts::Alert>,
    #[serde(default)]
    pub alert_counts: crate::alerts::AlertCounts,
}

fn default_schema_version_3() -> u32 {
    3
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceBrief {
    pub title: String,
    pub path: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ContextInfo {
    pub default_directory: String,
    pub workspaces: Vec<WorkspaceBrief>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SidebarDoneState {
    #[serde(default)]
    pub shown: Vec<String>,
    #[serde(default)]
    pub unread: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum ErrorCode {
    InvalidInput,
    TaskNotFound,
    QuestionNotFound,
    AlreadyAnswered,
    TaskRunning,
    Forbidden,
    NotGitRepo,
    WorktreeFailed,
    LockedDone,
    MergeConflict,
    DeliveryUnavailable,
    CreationFailed,
    InternalError,
}

impl ErrorCode {
    pub fn as_str(self) -> &'static str {
        match self {
            ErrorCode::InvalidInput => "INVALID_INPUT",
            ErrorCode::TaskNotFound => "TASK_NOT_FOUND",
            ErrorCode::QuestionNotFound => "QUESTION_NOT_FOUND",
            ErrorCode::AlreadyAnswered => "ALREADY_ANSWERED",
            ErrorCode::TaskRunning => "TASK_RUNNING",
            ErrorCode::Forbidden => "FORBIDDEN",
            ErrorCode::NotGitRepo => "NOT_GIT_REPO",
            ErrorCode::WorktreeFailed => "WORKTREE_FAILED",
            ErrorCode::LockedDone => "LOCKED_DONE",
            ErrorCode::MergeConflict => "MERGE_CONFLICT",
            ErrorCode::DeliveryUnavailable => "DELIVERY_UNAVAILABLE",
            ErrorCode::CreationFailed => "CREATION_FAILED",
            ErrorCode::InternalError => "INTERNAL_ERROR",
        }
    }

    pub fn http_status(self) -> u16 {
        match self {
            ErrorCode::InvalidInput => 400,
            ErrorCode::Forbidden => 403,
            ErrorCode::TaskNotFound | ErrorCode::QuestionNotFound => 404,
            ErrorCode::AlreadyAnswered
            | ErrorCode::TaskRunning
            | ErrorCode::NotGitRepo
            | ErrorCode::LockedDone
            | ErrorCode::MergeConflict => 409,
            ErrorCode::DeliveryUnavailable => 503,
            ErrorCode::WorktreeFailed | ErrorCode::CreationFailed | ErrorCode::InternalError => 500,
        }
    }

    pub fn from_host_code(code: Option<&str>) -> Self {
        match code {
            Some("INVALID_INPUT") => ErrorCode::InvalidInput,
            Some("DELIVERY_UNAVAILABLE") => ErrorCode::DeliveryUnavailable,
            Some("CREATION_FAILED") => ErrorCode::CreationFailed,
            _ => ErrorCode::InternalError,
        }
    }
}

#[derive(Debug, Clone, Error)]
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

/// Derive a concise title from free-form task text (first non-empty line, max 60 chars).
pub fn auto_title(content: &str) -> String {
    let first = content
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty())
        .unwrap_or("未命名任务");
    let mut chars = first.chars();
    let head: String = chars.by_ref().take(60).collect();
    if chars.next().is_some() {
        format!("{head}…")
    } else {
        head
    }
}

/// Strip mutable completion tags (e.g. `（已完成）`, `(Done)`) accidentally baked into a task title.
/// Live task status is rendered by the status badge, so keeping frozen status text in titles misleads users
/// whenever a task reopens.
pub fn strip_done_title_suffix(title: &str) -> String {
    const SUFFIXES: &[&str] = &[
        "（已完成）",
        "(已完成)",
        "【已完成】",
        "[已完成]",
        "（done）",
        "(done)",
        "[done]",
        "（Done）",
        "(Done)",
        "[Done]",
        "（DONE）",
        "(DONE)",
        "[DONE]",
    ];
    let mut cur = title.trim();
    loop {
        let mut matched = false;
        for suffix in SUFFIXES {
            if let Some(rest) = cur.strip_suffix(suffix) {
                let trimmed = rest.trim_end();
                if !trimmed.is_empty() {
                    cur = trimmed;
                    matched = true;
                    break;
                }
            }
        }
        if !matched {
            break;
        }
    }
    cur.to_string()
}

/// Validate and normalize one sidebar session-id array (matches dsh-sidebar-taskbar bounds).
pub fn validate_session_ids(field: &str, raw: &[String]) -> Result<Vec<String>> {
    if raw.len() > MAX_SIDEBAR_IDS {
        return Err(OrchestratorError::new(
            ErrorCode::InvalidInput,
            format!("{field} exceeds maximum length of {MAX_SIDEBAR_IDS}"),
        ));
    }
    let mut seen = HashSet::with_capacity(raw.len());
    let mut out = Vec::with_capacity(raw.len());
    for item in raw {
        if item.chars().any(char::is_control) {
            return Err(OrchestratorError::new(
                ErrorCode::InvalidInput,
                format!("{field} contains control characters"),
            ));
        }
        let trimmed = item.trim();
        if trimmed.is_empty() {
            return Err(OrchestratorError::new(
                ErrorCode::InvalidInput,
                format!("{field} contains an empty session id"),
            ));
        }
        if trimmed.chars().count() > MAX_SESSION_ID_CHARS {
            return Err(OrchestratorError::new(
                ErrorCode::InvalidInput,
                format!("{field} session id exceeds {MAX_SESSION_ID_CHARS} characters"),
            ));
        }
        if seen.insert(trimmed.to_string()) {
            out.push(trimmed.to_string());
        }
    }
    Ok(out)
}

/// Summarize tasks by project, ordered deterministically by project path.
pub fn summarize_projects(tasks: &[TaskRecord]) -> Vec<ProjectSummary> {
    let mut by_project: BTreeMap<&str, ProjectSummary> = BTreeMap::new();
    for task in tasks {
        let entry = by_project
            .entry(task.project.as_str())
            .or_insert_with(|| ProjectSummary {
                project: task.project.clone(),
                total: 0,
                running: 0,
                waiting: 0,
                unread_done: 0,
            });
        entry.total += 1;
        if task.status == Status::Running {
            entry.running += 1;
        }
        if task.is_waiting_reply() {
            entry.waiting += 1;
        }
        if task.is_awaiting_acceptance() {
            entry.unread_done += 1;
        }
    }
    by_project.into_values().collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn status_roundtrip_and_rejects_unknown() {
        for status in [
            Status::Queued,
            Status::Running,
            Status::Waiting,
            Status::Paused,
            Status::Done,
            Status::Failed,
        ] {
            assert_eq!(Status::parse(status.as_str()), Some(status));
        }
        assert_eq!(Status::parse("waiting-check"), None);
        assert_eq!(Status::parse("not-started"), None);
    }

    #[test]
    fn strip_done_title_suffix_removes_status_tags_cleanly() {
        assert_eq!(
            strip_done_title_suffix("战争素材搜集 + 火山引擎语音生成功能清单（已完成）"),
            "战争素材搜集 + 火山引擎语音生成功能清单"
        );
        assert_eq!(strip_done_title_suffix("Build UI (Done)"), "Build UI");
        assert_eq!(strip_done_title_suffix("（已完成）"), "（已完成）");
    }

    #[test]
    fn auto_title_trims_and_truncates_unicode_safely() {
        assert_eq!(auto_title("\n  修复编译报错  \n细节"), "修复编译报错");
        let long = "汉".repeat(65);
        let title = auto_title(&long);
        assert_eq!(title.chars().count(), 61);
        assert!(title.ends_with('…'));
    }

    #[test]
    fn validate_session_ids_trims_dedups_and_rejects_bad_values() {
        let ok = validate_session_ids("shown", &[" a ".into(), "a".into(), "b".into()]).unwrap();
        assert_eq!(ok, vec!["a", "b"]);
        assert!(validate_session_ids("shown", &["a\nb".into()]).is_err());
        assert!(validate_session_ids("shown", &["   ".into()]).is_err());
        assert!(validate_session_ids("shown", &["x".repeat(257)]).is_err());
        let too_many = (0..501).map(|i| format!("s-{i}")).collect::<Vec<_>>();
        assert!(validate_session_ids("shown", &too_many).is_err());
    }

    #[test]
    fn task_record_ignores_legacy_steps_field_on_deserialize() {
        let raw = r#"{"id":"t-legacy","title":"Demo","content":"Body","status":"queued","project":"/p","directory":"/p","runMode":"cwd","needsReview":false,"acknowledged":false,"autoRetries":0,"steps":[{"id":"s1","title":"old","status":"pending"}],"questions":[],"createdAt":1,"updatedAt":2}"#;
        let rec: TaskRecord = serde_json::from_str(raw).unwrap();
        assert_eq!(rec.id, "t-legacy");
        let reserialized = serde_json::to_string(&rec).unwrap();
        assert!(!reserialized.contains("steps"));
    }

    #[test]
    fn summarize_projects_counts_open_questions_on_done_task_as_waiting_and_awaiting_acceptance() {
        let raw = r#"{"id":"t-done-q","title":"TTS","content":"Body","status":"done","project":"/p","directory":"/p","runMode":"cwd","needsReview":false,"acknowledged":false,"autoRetries":0,"questions":[{"id":"q1","text":"Need API key?","blocking":false,"at":10}],"createdAt":1,"updatedAt":2}"#;
        let done_with_q: TaskRecord = serde_json::from_str(raw).unwrap();
        let raw_ack = r#"{"id":"t-ack","title":"Acked","content":"Body","status":"done","project":"/p","directory":"/p","runMode":"cwd","needsReview":false,"acknowledged":true,"autoRetries":0,"questions":[],"createdAt":1,"updatedAt":2}"#;
        let done_acked: TaskRecord = serde_json::from_str(raw_ack).unwrap();
        assert!(done_with_q.is_waiting_reply());
        assert!(done_with_q.is_awaiting_acceptance());
        assert!(!done_acked.is_waiting_reply());
        assert!(!done_acked.is_awaiting_acceptance());

        let summary = summarize_projects(&[done_with_q, done_acked]);
        assert_eq!(summary.len(), 1);
        assert_eq!(summary[0].total, 2);
        assert_eq!(summary[0].waiting, 1);
        assert_eq!(summary[0].unread_done, 1);
    }

    fn image_attachment(id_hex: &str, media_type: &str) -> TaskAttachment {
        TaskAttachment::Image {
            attachment: ImageAttachmentRef {
                attachment_id: format!("sha256:{id_hex}"),
                media_type: media_type.into(),
                bytes: 12_345,
                width: 800,
                height: 600,
                name: Some("shot.png".into()),
            },
            added_at: 100,
        }
    }

    fn file_attachment(id_hex: &str) -> TaskAttachment {
        TaskAttachment::File {
            attachment: FileAttachmentRef {
                attachment_id: format!("sha256:{id_hex}"),
                name: "demo.mp4".into(),
                bytes: 52_428_800,
            },
            added_at: 200,
        }
    }

    #[test]
    fn task_attachment_serializes_with_kind_and_camel_case_refs() {
        let image = image_attachment(&"a".repeat(64), "image/png");
        let value = serde_json::to_value(&image).unwrap();
        assert_eq!(value["kind"], "image");
        assert_eq!(
            value["attachment"]["attachmentId"],
            format!("sha256:{}", "a".repeat(64))
        );
        assert_eq!(value["attachment"]["mediaType"], "image/png");
        assert_eq!(value["attachment"]["width"], 800);
        assert_eq!(value["addedAt"], 100);
        let roundtrip: TaskAttachment = serde_json::from_value(value).unwrap();
        assert_eq!(roundtrip, image);

        let file = file_attachment(&"b".repeat(64));
        let value = serde_json::to_value(&file).unwrap();
        assert_eq!(value["kind"], "file");
        assert_eq!(value["attachment"]["name"], "demo.mp4");
        assert_eq!(value["attachment"]["bytes"], 52_428_800);
    }

    #[test]
    fn validate_task_attachments_dedups_and_enforces_limits() {
        let a = image_attachment(&"a".repeat(64), "image/jpeg");
        let b = file_attachment(&"b".repeat(64));
        let deduped = validate_task_attachments(vec![a.clone(), b.clone(), a.clone()]).unwrap();
        assert_eq!(deduped.len(), 2);
        assert_eq!(deduped[0], a);
        assert_eq!(deduped[1], b);

        let many: Vec<TaskAttachment> = (0..=MAX_TASK_ATTACHMENTS)
            .map(|i| file_attachment(&format!("{i:064x}")))
            .collect();
        let err = validate_task_attachments(many).unwrap_err();
        assert_eq!(err.code, ErrorCode::InvalidInput);

        let merged =
            merge_task_attachments(std::slice::from_ref(&a), &[a.clone(), b.clone()]).unwrap();
        assert_eq!(merged.len(), 2);
    }

    #[test]
    fn validate_task_attachments_rejects_bad_refs_and_metadata() {
        let bad_id = TaskAttachment::File {
            attachment: FileAttachmentRef {
                attachment_id: "md5:abc".into(),
                name: "x.bin".into(),
                bytes: 1,
            },
            added_at: 1,
        };
        assert!(validate_task_attachments(vec![bad_id]).is_err());

        let short_id = TaskAttachment::File {
            attachment: FileAttachmentRef {
                attachment_id: "sha256:abcd".into(),
                name: "x.bin".into(),
                bytes: 1,
            },
            added_at: 1,
        };
        assert!(validate_task_attachments(vec![short_id]).is_err());

        let zero_bytes = TaskAttachment::Image {
            attachment: ImageAttachmentRef {
                attachment_id: format!("sha256:{}", "c".repeat(64)),
                media_type: "image/png".into(),
                bytes: 0,
                width: 10,
                height: 10,
                name: None,
            },
            added_at: 1,
        };
        assert!(validate_task_attachments(vec![zero_bytes]).is_err());

        let bad_media = image_attachment(&"d".repeat(64), "image/svg+xml");
        assert!(validate_task_attachments(vec![bad_media]).is_err());

        let unnamed_file = TaskAttachment::File {
            attachment: FileAttachmentRef {
                attachment_id: format!("sha256:{}", "e".repeat(64)),
                name: "   ".into(),
                bytes: 7,
            },
            added_at: 1,
        };
        assert!(validate_task_attachments(vec![unnamed_file]).is_err());

        let long_name = TaskAttachment::File {
            attachment: FileAttachmentRef {
                attachment_id: format!("sha256:{}", "f".repeat(64)),
                name: "x".repeat(MAX_TASK_ATTACHMENT_NAME_CHARS + 1),
                bytes: 7,
            },
            added_at: 1,
        };
        assert!(validate_task_attachments(vec![long_name]).is_err());
    }

    #[test]
    fn task_record_attachments_default_empty_and_roundtrip() {
        let legacy = r#"{"id":"t-legacy","title":"Demo","content":"Body","status":"queued","project":"/p","directory":"/p","runMode":"cwd","needsReview":false,"acknowledged":false,"autoRetries":0,"questions":[],"createdAt":1,"updatedAt":2}"#;
        let rec: TaskRecord = serde_json::from_str(legacy).unwrap();
        assert!(rec.attachments.is_empty());
        assert!(!serde_json::to_string(&rec).unwrap().contains("attachments"));

        let mut with_attachments = rec.clone();
        with_attachments.attachments = vec![
            image_attachment(&"a".repeat(64), "image/png"),
            file_attachment(&"b".repeat(64)),
        ];
        let raw = serde_json::to_string(&with_attachments).unwrap();
        let back: TaskRecord = serde_json::from_str(&raw).unwrap();
        assert_eq!(back.attachments, with_attachments.attachments);
    }

    #[test]
    fn validate_task_attachments_accepts_the_exact_limit_and_rejects_control_chars_and_blank_names()
    {
        let exact: Vec<TaskAttachment> = (0..MAX_TASK_ATTACHMENTS)
            .map(|i| file_attachment(&format!("{i:064x}")))
            .collect();
        let validated = validate_task_attachments(exact).unwrap();
        assert_eq!(validated.len(), MAX_TASK_ATTACHMENTS);

        let control = TaskAttachment::File {
            attachment: FileAttachmentRef {
                attachment_id: format!("sha256:{}", "a".repeat(64)),
                name: "bad\nname.mp4".into(),
                bytes: 1,
            },
            added_at: 1,
        };
        assert!(validate_task_attachments(vec![control]).is_err());

        let blank_image_name = TaskAttachment::Image {
            attachment: ImageAttachmentRef {
                attachment_id: format!("sha256:{}", "b".repeat(64)),
                media_type: "image/png".into(),
                bytes: 1,
                width: 1,
                height: 1,
                name: Some("   ".into()),
            },
            added_at: 1,
        };
        assert!(validate_task_attachments(vec![blank_image_name]).is_err());

        let missing_added_at: TaskAttachment = serde_json::from_value(serde_json::json!({
            "kind": "file",
            "attachment": { "attachmentId": format!("sha256:{}", "c".repeat(64)), "name": "a.bin", "bytes": 3 }
        }))
        .unwrap();
        match missing_added_at {
            TaskAttachment::File { added_at, .. } => assert!(added_at > 0),
            TaskAttachment::Image { .. } => panic!("expected a file attachment"),
        }
    }

    #[test]
    fn routing_config_defaults_and_validates_autonomy_level() {
        let def = ModelRoutingConfig::default();
        assert_eq!(
            def.autonomy
                .as_ref()
                .and_then(|a| a.get("level"))
                .and_then(serde_json::Value::as_str),
            Some("l2")
        );
        let preserved = normalize_routing_config(ModelRoutingConfig {
            manager_model: None,
            acceptance_model: None,
            ai_auto_select: true,
            escalation_ladder: vec!["sensenova/deepseek-flash".into()],
            autonomy: Some(serde_json::json!({ "level": "L0", "questionGraceMs": 1 })),
        })
        .unwrap();
        let auto = preserved.autonomy.unwrap();
        assert_eq!(auto.get("level").and_then(serde_json::Value::as_str), Some("l0"));
        assert_eq!(auto.get("questionGraceMs").and_then(serde_json::Value::as_i64), Some(1));
        let missing = normalize_routing_config(ModelRoutingConfig {
            manager_model: None,
            acceptance_model: None,
            ai_auto_select: true,
            escalation_ladder: vec![],
            autonomy: None,
        })
        .unwrap();
        assert_eq!(
            missing
                .autonomy
                .as_ref()
                .and_then(|a| a.get("level"))
                .and_then(serde_json::Value::as_str),
            Some("l2")
        );
        let bad = normalize_routing_config(ModelRoutingConfig {
            manager_model: None,
            acceptance_model: None,
            ai_auto_select: true,
            escalation_ladder: vec![],
            autonomy: Some(serde_json::json!({ "level": "l9" })),
        });
        assert!(bad.is_err());
    }
}
