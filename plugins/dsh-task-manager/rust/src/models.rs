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

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Status {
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

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskRecord {
    pub id: String,
    pub title: String,
    pub content: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub attachments: Vec<TaskAttachment>,
    pub status: Status,
    pub project: String,
    pub directory: String,
    pub run_mode: RunMode,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub worktree_branch: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub worktree_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub global_session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub exec_session_id: Option<String>,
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
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub depends_on: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pause_reason: Option<String>,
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
        self.status == Status::Done && !self.acknowledged
    }

    /// Append a new report to `reports` (preserving any legacy `report` first) and set `report` to latest.
    pub fn push_report(&mut self, next: TaskReport) {
        const MAX_REPORT_HISTORY: usize = 20;
        if self.reports.is_empty()
            && let Some(prev) = self.report.clone()
        {
            self.reports.push(prev);
        }
        self.reports.push(next.clone());
        if self.reports.len() > MAX_REPORT_HISTORY {
            let drop_n = self.reports.len() - MAX_REPORT_HISTORY;
            self.reports.drain(0..drop_n);
        }
        self.report = Some(next);
    }
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GoalNode {
    pub id: String,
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
    pub goals: Vec<GoalNode>,
    #[serde(default)]
    pub gates: Vec<AcceptanceGate>,
    pub updated_at: i64,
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
        }
    }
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
    })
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

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StateSnapshot {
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
            ErrorCode::AlreadyAnswered | ErrorCode::TaskRunning | ErrorCode::NotGitRepo => 409,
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
}
