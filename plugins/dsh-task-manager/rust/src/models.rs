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
    /// 答案来源：用户亲自回答，或系统按自治策略自动决策（可事后覆盖）。
    #[serde(default)]
    pub source: AnswerSource,
    /// 用户覆盖自动答案时，记录被覆盖的原来源。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub overridden_from: Option<AnswerSource>,
}

impl QuestionAnswer {
    pub fn user(text: impl Into<String>, at: i64) -> Self {
        Self {
            text: text.into(),
            at,
            source: AnswerSource::User,
            overridden_from: None,
        }
    }

    pub fn auto(text: impl Into<String>, at: i64, source: AnswerSource) -> Self {
        Self {
            text: text.into(),
            at,
            source,
            overridden_from: None,
        }
    }
}

/// 自动决策的答案来源（计划 2026-12-17 §5.0：user | recommendation | default | timeout-default）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum AnswerSource {
    #[default]
    User,
    /// 有 recommendation 时按推荐自动答复。
    Recommendation,
    /// 有 defaultAnswer / options 默认项 / 最保守默认时自动答复。
    Default,
    /// 等待超时（questionGraceMs 或验收复议窗口）后按默认执行。
    TimeoutDefault,
}

impl AnswerSource {
    pub fn as_str(self) -> &'static str {
        match self {
            AnswerSource::User => "user",
            AnswerSource::Recommendation => "recommendation",
            AnswerSource::Default => "default",
            AnswerSource::TimeoutDefault => "timeout-default",
        }
    }

    pub fn is_auto(self) -> bool {
        !matches!(self, AnswerSource::User)
    }
}

/// 问题的一个候选选项；`is_default` 标记默认项（供自动决策按默认答复）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuestionOption {
    pub label: String,
    #[serde(default)]
    pub is_default: bool,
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
    /// 安全门类别（不可逆/数据删除/凭据/生产/对外/金钱/系统）：命中即永不自动答复，等人工。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub safety: Option<String>,
    /// agent 给出的默认答案（无 recommendation 时作为自动默认）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_answer: Option<String>,
    /// 候选选项；其中 isDefault=true 的项可作为自动默认。
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub options: Vec<QuestionOption>,
    /// 超时默认的截止时间（L1 timeout-default 用；L2 立即决策不等待）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub deadline_at: Option<i64>,
}

impl TaskQuestion {
    /// 问题携带的显式默认：recommendation > defaultAnswer > options[isDefault]。
    pub fn explicit_default(&self) -> Option<&str> {
        if let Some(rec) = self.recommendation.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            return Some(rec);
        }
        if let Some(def) = self.default_answer.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            return Some(def);
        }
        self.options
            .iter()
            .find(|o| o.is_default)
            .map(|o| o.label.trim())
            .filter(|s| !s.is_empty())
    }

    pub fn effective_default(&self) -> Option<String> {
        self.explicit_default().map(ToString::to_string)
    }

    /// 是否属于安全门（显式安全类别或文本命中安全关键词补充规则）。
    pub fn safety_category(&self) -> Option<&str> {
        if let Some(s) = self.safety.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            return Some(s);
        }
        detect_safety_category(&self.text)
    }
}

/// 安全门关键词补充规则（引擎默认 deny；关键词只防 agent 忘标）。
/// 命中任一类别即视为安全门：不自动答复、不自动继续、标 needsAttention。
pub fn detect_safety_category(text: &str) -> Option<&'static str> {
    let lower = text.to_ascii_lowercase();
    const RULES: &[(&str, &[&str])] = &[
        (
            "credentials",
            &[
                "凭据", "密钥", "私钥", ".credentials", "credentials.yaml", "access token",
                "api key", "明文密码", "恢复码", "2fa", "otp 码",
            ],
        ),
        (
            "data-loss",
            &[
                "rm -rf", "删库", "删除数据库", "drop table", "清空数据库", "清空备份",
                "覆盖归档", "删除归档", "删除仓库", "永久删除",
            ],
        ),
        (
            "irreversible",
            &[
                "git push --force", "force push", "force-push", "git merge", "改写历史",
                "删除分支", "删分支", "重置远端", "git reset --hard",
            ],
        ),
        (
            "production",
            &[
                "生产环境", "生产配置", "重启生产", "重启 dsh-web", "重启 niri",
                "systemctl restart", "systemctl stop",
            ],
        ),
        (
            "external",
            &[
                "对外发布", "发布到", "发邮件", "发送邮件", "开 pr", "提 issue",
                "公开仓库", "群发", "群公告",
            ],
        ),
        (
            "money",
            &["支付", "付款", "下单", "签约", "订阅变更", "续费", "转账"],
        ),
        (
            "system",
            &["卸载软件", "sudo rm", "改系统代理", "修改系统代理", "root 操作", "禁用服务"],
        ),
    ];
    for (category, needles) in RULES {
        if needles.iter().any(|needle| lower.contains(needle)) {
            return Some(category);
        }
    }
    None
}

/// 把显式声明的安全类别归一为规范字符串；无法识别的非空声明保留原文（仍按安全门处理）。
pub fn normalize_safety_category(raw: Option<&str>) -> Option<String> {
    let trimmed = raw.map(str::trim).filter(|s| !s.is_empty())?;
    let lower = trimmed.to_ascii_lowercase();
    let canonical = match lower.as_str() {
        "irreversible" | "git" | "git-history" | "force-push" => "irreversible",
        "data-loss" | "data" | "delete" | "deletion" | "data_loss" => "data-loss",
        "credentials" | "credential" | "privacy" | "secret" | "secrets" => "credentials",
        "production" | "prod" | "deploy" | "deployment" => "production",
        "external" | "publish" | "outbound" | "email" => "external",
        "money" | "payment" | "contract" | "billing" => "money",
        "system" | "root" | "os" => "system",
        _ => return Some(lower),
    };
    Some(canonical.to_string())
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
    /// 需要人工关注（自动决策拿不准 / 风险标记放行 / 重试预算耗尽）。异步待办，不阻断 DAG。
    #[serde(default)]
    pub needs_attention: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub attention_reason: Option<String>,
    /// 风险备注：熔断/未裁决/打满阶梯后仍继续时保留的风险记录。
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub risk_notes: Vec<String>,
    /// 自动决策采用的假设（无显式默认时记录，供事后复核与覆盖）。
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub assumptions: Vec<String>,
    /// 退避重试排期时间（毫秒时间戳）；到期后 reconcile 自动重新拉起。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_retry_at: Option<i64>,
    /// 跨模型阶梯累计自动重试次数（受重试预算约束，手动 retry 清零）。
    #[serde(default)]
    pub retry_budget_used: u32,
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
        self.questions.iter().any(|q| q.answer.is_none() && q.blocking)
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

    /// 标记需要人工关注（幂等：保留最近一次理由）。
    pub fn mark_attention(&mut self, reason: impl Into<String>) {
        self.needs_attention = true;
        self.attention_reason = Some(reason.into());
    }

    pub fn clear_attention(&mut self) {
        self.needs_attention = false;
        self.attention_reason = None;
    }

    /// 追加风险备注（去重、最多保留 12 条、每条截断到 600 字符）。
    pub fn push_risk_note(&mut self, note: impl Into<String>) {
        const MAX_RISK_NOTES: usize = 12;
        let note: String = note.into().trim().chars().take(600).collect();
        if note.is_empty() || self.risk_notes.iter().any(|n| n == &note) {
            return;
        }
        self.risk_notes.push(note);
        if self.risk_notes.len() > MAX_RISK_NOTES {
            let drop_n = self.risk_notes.len() - MAX_RISK_NOTES;
            self.risk_notes.drain(0..drop_n);
        }
    }

    /// 追加自动决策假设（去重、最多保留 12 条、每条截断到 400 字符）。
    pub fn push_assumption(&mut self, note: impl Into<String>) {
        const MAX_ASSUMPTIONS: usize = 12;
        let note: String = note.into().trim().chars().take(400).collect();
        if note.is_empty() || self.assumptions.iter().any(|n| n == &note) {
            return;
        }
        self.assumptions.push(note);
        if self.assumptions.len() > MAX_ASSUMPTIONS {
            let drop_n = self.assumptions.len() - MAX_ASSUMPTIONS;
            self.assumptions.drain(0..drop_n);
        }
    }

    /// 自动确认：只有显式 needsReview 的任务才保留「待确认」；其余完成即视为已确认。
    pub fn auto_acknowledged(&self) -> bool {
        !self.needs_review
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
    /// 决定来源：user（人工）/ auto（自动接受）/ auto-risk（熔断风险放行）/ timeout-default（超时默认）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub approved_by: Option<String>,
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
            for (name, val) in [("name", &f.name), ("howToTest", &f.how_to_test), ("expected", &f.expected)] {
                if val.trim().is_empty() {
                    missing.push(format!("features[{i}].{name}"));
                }
            }
        }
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
    /// gate 级自动接受开关（默认 true：跟随自治等级；false 强制人工验收）。
    #[serde(default = "default_true")]
    pub auto_accept: bool,
    /// 自动接受后的复议窗口截止时间（窗口内用户可 reject 覆写）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub review_window_until: Option<i64>,
    /// 风险备注：外环熔断/未裁决放行时保留的验收意见。
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub risk_notes: Vec<String>,
    /// 被验目标触及安全敏感面（凭据/生产/数据删除/对外发布）→ 永不自动接受，保留人工验收。
    #[serde(default)]
    pub safety_sensitive: bool,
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

pub const DEFAULT_AUTONOMY_QUESTION_GRACE_MS: i64 = 600_000;
pub const DEFAULT_ACCEPTANCE_REVIEW_WINDOW_MS: i64 = 1_800_000;
pub const DEFAULT_GOAL_AUTO_FINALIZE_MS: i64 = 60_000;
pub const DEFAULT_RETRY_BASE_MS: i64 = 15_000;
pub const DEFAULT_RETRY_FACTOR: u32 = 2;
pub const DEFAULT_RETRY_MAX_MS: i64 = 600_000;
pub const DEFAULT_RETRY_BUDGET: u32 = 9;

fn default_question_grace_ms() -> i64 { DEFAULT_AUTONOMY_QUESTION_GRACE_MS }
fn default_review_window_ms() -> i64 { DEFAULT_ACCEPTANCE_REVIEW_WINDOW_MS }
fn default_goal_auto_finalize_ms() -> i64 { DEFAULT_GOAL_AUTO_FINALIZE_MS }
fn default_retry_base_ms() -> i64 { DEFAULT_RETRY_BASE_MS }
fn default_retry_factor() -> u32 { DEFAULT_RETRY_FACTOR }
fn default_retry_max_ms() -> i64 { DEFAULT_RETRY_MAX_MS }
fn default_retry_budget() -> u32 { DEFAULT_RETRY_BUDGET }

/// 自治等级：L0 现状（全部停下等用户，兼容回退）；L1 超时默认；L2 自动默认（生产默认）；L3 全自动（无复议窗口）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AutonomyLevel {
    #[serde(alias = "strict", alias = "0")]
    L0,
    #[serde(alias = "default-on-timeout", alias = "timeout", alias = "1")]
    L1,
    #[default]
    #[serde(alias = "auto-default", alias = "2")]
    L2,
    #[serde(alias = "full-auto", alias = "3")]
    L3,
}

impl AutonomyLevel {
    pub fn as_str(self) -> &'static str {
        match self {
            AutonomyLevel::L0 => "l0",
            AutonomyLevel::L1 => "l1",
            AutonomyLevel::L2 => "l2",
            AutonomyLevel::L3 => "l3",
        }
    }

    pub fn parse(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "l0" | "0" | "strict" => Some(AutonomyLevel::L0),
            "l1" | "1" | "default-on-timeout" | "timeout" => Some(AutonomyLevel::L1),
            "l2" | "2" | "auto-default" => Some(AutonomyLevel::L2),
            "l3" | "3" | "full-auto" => Some(AutonomyLevel::L3),
            _ => None,
        }
    }

    /// 是否允许超时后按默认执行（L1+）。
    pub fn accepts_timeout_defaults(self) -> bool {
        self != AutonomyLevel::L0
    }

    /// 是否有推荐/默认即立刻自动推进（L2+）。
    pub fn auto_defaults(self) -> bool {
        matches!(self, AutonomyLevel::L2 | AutonomyLevel::L3)
    }

    /// 验收 AI 通过后是否自动接受（L2+）。
    pub fn auto_accepts_gates(self) -> bool {
        matches!(self, AutonomyLevel::L2 | AutonomyLevel::L3)
    }

    /// 自动接受后是否保留复议窗口（L3 不保留）。
    pub fn keeps_review_window(self) -> bool {
        self != AutonomyLevel::L3
    }

    /// 手动建单是否默认自动开始（L2+）。
    pub fn auto_starts_queued(self) -> bool {
        matches!(self, AutonomyLevel::L2 | AutonomyLevel::L3)
    }
}

/// 重试策略：有界重试 + 指数退避 + full jitter + 总预算（Temporal/AWS 口径）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RetryPolicy {
    #[serde(default = "default_retry_base_ms")]
    pub base_ms: i64,
    /// 退避倍率（>=1）。
    #[serde(default = "default_retry_factor")]
    pub factor: u32,
    #[serde(default = "default_retry_max_ms")]
    pub max_ms: i64,
    /// full jitter：实际延迟 = [0, cap] 内随机取值。
    #[serde(default = "default_true")]
    pub jitter: bool,
    /// 每张任务跨模型阶梯的自动重试总预算；耗尽冻结自动重试并转 needsAttention。
    #[serde(default = "default_retry_budget")]
    pub budget: u32,
}

impl Default for RetryPolicy {
    fn default() -> Self {
        Self {
            base_ms: DEFAULT_RETRY_BASE_MS,
            factor: DEFAULT_RETRY_FACTOR,
            max_ms: DEFAULT_RETRY_MAX_MS,
            jitter: true,
            budget: DEFAULT_RETRY_BUDGET,
        }
    }
}

impl RetryPolicy {
    /// 第 `attempt` 次（1 起）重试的退避上限：min(maxMs, baseMs * factor^(attempt-1))。
    pub fn backoff_cap_ms(&self, attempt: u32) -> i64 {
        let base = self.base_ms.max(0);
        let max = self.max_ms.max(base);
        let exp = attempt.saturating_sub(1).min(16);
        let factor = i64::from(self.factor.max(1));
        base.saturating_mul(factor.saturating_pow(exp)).min(max)
    }

    /// 实际延迟（毫秒）：jitter 开时取 full jitter [0, cap]，关时取 cap。
    pub fn delay_ms(&self, attempt: u32, seed: u64) -> i64 {
        let cap = self.backoff_cap_ms(attempt);
        if self.jitter { full_jitter_ms(cap, seed) } else { cap }
    }
}

/// full jitter：在 [0, cap_ms] 内取伪随机值（xorshift，同一 seed 可复现）。
pub fn full_jitter_ms(cap_ms: i64, seed: u64) -> i64 {
    if cap_ms <= 0 {
        return 0;
    }
    let mut x = seed ^ 0x9E37_79B9_7F4A_7C15;
    x ^= x >> 30;
    x = x.wrapping_mul(0xBF58_476D_1CE4_E5B9);
    x ^= x >> 27;
    x = x.wrapping_mul(0x94D0_49BB_1331_11EB);
    x ^= x >> 31;
    (x % (cap_ms as u64 + 1)) as i64
}

/// 安全门配置：`categories` 为空 = 全部类别生效；`allowlist` 只豁免关键词补充命中，不豁免显式声明。
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SafetyGateConfig {
    #[serde(default)]
    pub categories: Vec<String>,
    #[serde(default)]
    pub allowlist: Vec<String>,
}

/// 按项目可配的自治编排配置（持久化在 model_routing meta 的 autonomy 字段）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutonomyConfig {
    #[serde(default)]
    pub level: AutonomyLevel,
    /// 非阻塞/阻塞问题的超时默认宽限（L1 用；L2 有默认立即答）。
    #[serde(default = "default_question_grace_ms")]
    pub question_grace_ms: i64,
    /// 自动接受后的复议窗口时长（L2 用；L3 忽略）。
    #[serde(default = "default_review_window_ms")]
    pub acceptance_review_window_ms: i64,
    /// 草稿目标自动定型的延迟（L1 用；L2 在同步时立即定型）。
    #[serde(default = "default_goal_auto_finalize_ms")]
    pub goal_auto_finalize_ms: i64,
    #[serde(default)]
    pub retry: RetryPolicy,
    #[serde(default)]
    pub safety_gate: SafetyGateConfig,
}

impl Default for AutonomyConfig {
    fn default() -> Self {
        Self {
            level: AutonomyLevel::L2,
            question_grace_ms: DEFAULT_AUTONOMY_QUESTION_GRACE_MS,
            acceptance_review_window_ms: DEFAULT_ACCEPTANCE_REVIEW_WINDOW_MS,
            goal_auto_finalize_ms: DEFAULT_GOAL_AUTO_FINALIZE_MS,
            retry: RetryPolicy::default(),
            safety_gate: SafetyGateConfig::default(),
        }
    }
}

impl AutonomyConfig {
    pub fn strict() -> Self {
        Self { level: AutonomyLevel::L0, ..Self::default() }
    }

    /// 安全门判定（fail-closed）：显式声明永不被配置豁免；关键词命中按 categories/allowlist 过滤。
    pub fn safety_category(&self, explicit: Option<&str>, text: &str) -> Option<String> {
        if let Some(cat) = normalize_safety_category(explicit) {
            return Some(cat);
        }
        let cat = detect_safety_category(text)?;
        let allow = self
            .safety_gate
            .allowlist
            .iter()
            .any(|pat| !pat.trim().is_empty() && text.to_ascii_lowercase().contains(&pat.trim().to_ascii_lowercase()));
        if allow {
            return None;
        }
        if self.safety_gate.categories.is_empty()
            || self.safety_gate.categories.iter().any(|c| c.eq_ignore_ascii_case(cat))
        {
            Some(cat.to_string())
        } else {
            None
        }
    }
}

pub fn normalize_autonomy_config(raw: AutonomyConfig) -> AutonomyConfig {
    let base_ms = raw.retry.base_ms.clamp(0, 86_400_000);
    let max_ms = raw.retry.max_ms.clamp(0, 86_400_000).max(base_ms);
    AutonomyConfig {
        level: raw.level,
        question_grace_ms: if raw.question_grace_ms < 0 {
            DEFAULT_AUTONOMY_QUESTION_GRACE_MS
        } else {
            raw.question_grace_ms
        },
        acceptance_review_window_ms: if raw.acceptance_review_window_ms < 0 {
            DEFAULT_ACCEPTANCE_REVIEW_WINDOW_MS
        } else {
            raw.acceptance_review_window_ms
        },
        goal_auto_finalize_ms: raw.goal_auto_finalize_ms.max(0),
        retry: RetryPolicy {
            base_ms,
            factor: raw.retry.factor.clamp(1, 16),
            max_ms,
            jitter: raw.retry.jitter,
            budget: raw.retry.budget.min(200),
        },
        safety_gate: SafetyGateConfig {
            categories: raw
                .safety_gate
                .categories
                .into_iter()
                .map(|c| c.trim().to_ascii_lowercase())
                .filter(|c| !c.is_empty())
                .collect(),
            allowlist: raw
                .safety_gate
                .allowlist
                .into_iter()
                .map(|c| c.trim().to_string())
                .filter(|c| !c.is_empty())
                .collect(),
        },
    }
}

/// 自动决策审计条目（谁在何时、为什么、替谁做了什么决定）。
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
    /// 动作类别，如 question-auto-answer / acceptance-auto-accept / safety-gate / budget-freeze。
    pub action: String,
    /// 决策来源：auto | timeout-default | user | system。
    pub source: String,
    pub detail: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub actor: Option<String>,
}

impl AutoDecision {
    pub fn new(action: impl Into<String>, source: impl Into<String>, detail: impl Into<String>, at: i64) -> Self {
        Self {
            id: format!("d-{}", uuid::Uuid::new_v4().simple()),
            at,
            project: None,
            task_id: None,
            gate_id: None,
            action: action.into(),
            source: source.into(),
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
/// 失败分类（计划 §7）：瞬态可重试、配额不烧阶梯、终态不重试。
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

    pub fn retryable(self) -> bool {
        matches!(self, FailureClass::Transient | FailureClass::Quota)
    }
}

/// 按错误文本分类：配额/限流 → Quota；输入无效/越权/安全门/明确结论 → Terminal；其余瞬态。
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
    ]
    .iter()
    .any(|n| lower.contains(n))
    {
        return FailureClass::Terminal;
    }
    FailureClass::Transient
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
    /// 自治编排配置（默认 L2 auto-default；L0 回退到全部停下等用户）。
    #[serde(default)]
    pub autonomy: AutonomyConfig,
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
            autonomy: AutonomyConfig::default(),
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
    let manager_model = match raw.manager_model.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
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
    let acceptance_model = match raw.acceptance_model.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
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
        autonomy: normalize_autonomy_config(raw.autonomy),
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
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub decisions_audit: Vec<AutoDecision>,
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
        for status in [Status::Queued, Status::Running, Status::Waiting, Status::Paused, Status::Done, Status::Failed] {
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

    #[test]
    fn autonomy_level_defaults_to_l2_and_parses_aliases() {
        let cfg = AutonomyConfig::default();
        assert_eq!(cfg.level, AutonomyLevel::L2);
        assert!(cfg.level.auto_defaults());
        assert!(cfg.level.auto_accepts_gates());
        assert!(cfg.level.keeps_review_window());
        assert!(cfg.level.auto_starts_queued());
        assert!(!AutonomyLevel::L0.auto_defaults());
        assert!(!AutonomyLevel::L0.accepts_timeout_defaults());
        assert!(AutonomyLevel::L1.accepts_timeout_defaults());
        assert!(!AutonomyLevel::L1.auto_defaults());
        assert!(!AutonomyLevel::L3.keeps_review_window());
        for (raw, want) in [
            ("l0", AutonomyLevel::L0),
            ("strict", AutonomyLevel::L0),
            ("L1", AutonomyLevel::L1),
            ("default-on-timeout", AutonomyLevel::L1),
            ("l2", AutonomyLevel::L2),
            ("auto-default", AutonomyLevel::L2),
            ("full-auto", AutonomyLevel::L3),
        ] {
            assert_eq!(AutonomyLevel::parse(raw), Some(want), "{raw}");
        }
        assert_eq!(AutonomyLevel::parse("nope"), None);
        let parsed: AutonomyLevel = serde_json::from_str("\"strict\"").unwrap();
        assert_eq!(parsed, AutonomyLevel::L0);
        assert_eq!(serde_json::to_string(&AutonomyLevel::L2).unwrap(), "\"l2\"");
    }

    #[test]
    fn autonomy_config_deserializes_with_defaults_and_normalizes_bounds() {
        let cfg: AutonomyConfig = serde_json::from_str("{}").unwrap();
        assert_eq!(cfg, AutonomyConfig::default());
        let partial: AutonomyConfig =
            serde_json::from_str(r#"{"level":"l0","retry":{"baseMs":1000}}"#).unwrap();
        assert_eq!(partial.level, AutonomyLevel::L0);
        assert_eq!(partial.retry.base_ms, 1000);
        assert_eq!(partial.retry.factor, DEFAULT_RETRY_FACTOR);
        assert!(partial.retry.jitter);
        let raw = AutonomyConfig {
            level: AutonomyLevel::L1,
            question_grace_ms: -5,
            acceptance_review_window_ms: -1,
            goal_auto_finalize_ms: -9,
            retry: RetryPolicy { base_ms: 500, factor: 0, max_ms: 100, jitter: false, budget: 999 },
            safety_gate: SafetyGateConfig {
                categories: vec![" Credentials ".into(), "".into()],
                allowlist: vec![" x ".into(), "  ".into()],
            },
        };
        let norm = normalize_autonomy_config(raw);
        assert_eq!(norm.question_grace_ms, DEFAULT_AUTONOMY_QUESTION_GRACE_MS);
        assert_eq!(norm.acceptance_review_window_ms, DEFAULT_ACCEPTANCE_REVIEW_WINDOW_MS);
        assert_eq!(norm.goal_auto_finalize_ms, 0);
        assert_eq!(norm.retry.factor, 1);
        assert_eq!(norm.retry.max_ms, 500);
        assert_eq!(norm.retry.budget, 200);
        assert_eq!(norm.safety_gate.categories, vec!["credentials".to_string()]);
        assert_eq!(norm.safety_gate.allowlist, vec!["x".to_string()]);
        let routing: ModelRoutingConfig = serde_json::from_str("{}").unwrap();
        assert_eq!(routing.autonomy.level, AutonomyLevel::L2);
    }

    #[test]
    fn retry_policy_backoff_caps_and_full_jitter_stay_within_bounds() {
        let policy = RetryPolicy::default();
        assert_eq!(policy.backoff_cap_ms(1), 15_000);
        assert_eq!(policy.backoff_cap_ms(2), 30_000);
        assert_eq!(policy.backoff_cap_ms(3), 60_000);
        assert_eq!(policy.backoff_cap_ms(4), 120_000);
        assert_eq!(policy.backoff_cap_ms(20), 600_000);
        for attempt in 1..8u32 {
            let cap = policy.backoff_cap_ms(attempt);
            let d1 = policy.delay_ms(attempt, 42);
            let d2 = policy.delay_ms(attempt, 42);
            assert_eq!(d1, d2, "jitter must be reproducible for a seed");
            assert!((0..=cap).contains(&d1), "attempt {attempt}: {d1} !<= {cap}");
            let any_below_cap = (0..32).any(|seed| policy.delay_ms(attempt, seed) < cap);
            assert!(any_below_cap, "full jitter should sometimes land below cap");
        }
        let no_jitter = RetryPolicy { jitter: false, ..policy };
        assert_eq!(no_jitter.delay_ms(3, 7), 60_000);
        assert_eq!(full_jitter_ms(0, 1), 0);
    }

    #[test]
    fn question_explicit_default_priority_and_safety_detection() {
        let mut q = TaskQuestion {
            id: "q1".into(),
            text: "接口要不要保留旧字段？".into(),
            recommendation: Some("保留".into()),
            blocking: true,
            at: 1,
            answer: None,
            safety: None,
            default_answer: Some("删除".into()),
            options: vec![QuestionOption { label: "选项A".into(), is_default: true }],
            deadline_at: None,
        };
        assert_eq!(q.effective_default().as_deref(), Some("保留"));
        q.recommendation = None;
        assert_eq!(q.effective_default().as_deref(), Some("删除"));
        q.default_answer = None;
        assert_eq!(q.effective_default().as_deref(), Some("选项A"));
        q.options.clear();
        assert_eq!(q.effective_default(), None);

        assert_eq!(detect_safety_category("普通实现问题"), None);
        assert_eq!(detect_safety_category("是否删除数据库表"), Some("data-loss"));
        assert_eq!(detect_safety_category("需要读取 ~/.dsh/.credentials 吗"), Some("credentials"));
        assert_eq!(detect_safety_category("要不要对外发布这篇文案"), Some("external"));
        assert_eq!(detect_safety_category("是否直接 git push --force 覆盖远端"), Some("irreversible"));

        let cfg = AutonomyConfig::default();
        assert_eq!(cfg.safety_category(Some("git"), "普通问题").as_deref(), Some("irreversible"));
        assert_eq!(cfg.safety_category(None, "是否删库").as_deref(), Some("data-loss"));
        // 显式声明永不被 allowlist/categories 豁免（fail-closed）。
        let narrowed = AutonomyConfig {
            safety_gate: SafetyGateConfig {
                categories: vec!["money".into()],
                allowlist: vec!["删库".into()],
            },
            ..AutonomyConfig::default()
        };
        assert_eq!(narrowed.safety_category(Some("data-loss"), "是否删库").as_deref(), Some("data-loss"));
        assert_eq!(narrowed.safety_category(None, "是否删库"), None);
        assert_eq!(narrowed.safety_category(None, "需要支付费用吗").as_deref(), Some("money"));
    }

    #[test]
    fn failure_classification_splits_quota_transient_and_terminal() {
        assert_eq!(classify_failure_text("429 too many requests: rate limit"), FailureClass::Quota);
        assert_eq!(classify_failure_text("API quota exceeded (insufficient_quota)"), FailureClass::Quota);
        assert_eq!(classify_failure_text("模型配额不足"), FailureClass::Quota);
        assert_eq!(classify_failure_text("502 Bad Gateway"), FailureClass::Transient);
        assert_eq!(classify_failure_text("stream timed out"), FailureClass::Transient);
        assert_eq!(classify_failure_text("INVALID_INPUT: taskId is required"), FailureClass::Terminal);
        assert_eq!(classify_failure_text("FORBIDDEN: 仅验收会话可提交"), FailureClass::Terminal);
        assert!(FailureClass::Transient.retryable());
        assert!(FailureClass::Quota.retryable());
        assert!(!FailureClass::Terminal.retryable());
    }

    #[test]
    fn task_record_autonomy_fields_default_and_helpers_behave() {
        let raw = r#"{"id":"t-a","title":"T","content":"B","status":"running","project":"/p","directory":"/p","runMode":"cwd","needsReview":false,"acknowledged":false,"autoRetries":0,"questions":[],"createdAt":1,"updatedAt":2}"#;
        let mut t: TaskRecord = serde_json::from_str(raw).unwrap();
        assert!(!t.needs_attention);
        assert!(t.risk_notes.is_empty());
        assert!(t.assumptions.is_empty());
        assert_eq!(t.next_retry_at, None);
        assert_eq!(t.retry_budget_used, 0);
        assert!(t.auto_acknowledged());
        t.needs_review = true;
        assert!(!t.auto_acknowledged());
        t.mark_attention("预算耗尽");
        assert!(t.needs_attention);
        assert_eq!(t.attention_reason.as_deref(), Some("预算耗尽"));
        t.clear_attention();
        assert!(!t.needs_attention);
        t.push_risk_note("测试未收敛");
        t.push_risk_note("测试未收敛");
        t.push_risk_note("验收打回超上限");
        assert_eq!(t.risk_notes.len(), 2);
        t.push_assumption("默认保持现状");
        t.push_assumption("默认保持现状");
        assert_eq!(t.assumptions.len(), 1);
        let json = serde_json::to_string(&t).unwrap();
        assert!(json.contains("riskNotes"));
        assert!(json.contains("assumptions"));
    }

    #[test]
    fn question_answer_source_roundtrips_and_constructors_set_origin() {
        let user = QuestionAnswer::user("保留旧接口", 10);
        assert_eq!(user.source, AnswerSource::User);
        let auto = QuestionAnswer::auto("采纳推荐", 11, AnswerSource::Recommendation);
        assert!(auto.source.is_auto());
        let json = serde_json::to_string(&auto).unwrap();
        assert!(json.contains("recommendation"));
        let parsed: QuestionAnswer = serde_json::from_str(&json).unwrap();
        assert_eq!(parsed, auto);
        let legacy: QuestionAnswer = serde_json::from_str(r#"{"text":"旧答案","at":1}"#).unwrap();
        assert_eq!(legacy.source, AnswerSource::User);
        assert_eq!(legacy.overridden_from, None);
        assert_eq!(serde_json::to_string(&AnswerSource::TimeoutDefault).unwrap(), "\"timeout-default\"");
    }
}
