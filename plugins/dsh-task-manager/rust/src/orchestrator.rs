//! Unified orchestration engine for dsh-task-manager v0.8.
//!
//! Owns two-layer manager routing (global -> project -> exec), task CRUD,
//! non-blocking Q&A, reports, safe worktree lifecycle with
//! rollback, sidebar-done persistence, inbox scanning, single-flight
//! reconcile watchdog, and resume-policy state.

use crate::bridge::{
    CreateSessionRequest, CreateSessionResponse, DeliverMessageRequest, DeliveryTransport,
    EnsureWorkspaceSeatRequest, HostBridge, MessageSourceKind,
};
use crate::alerts::{self, Alert, AlertCounts, AlertInput, NotifyConfig};
use crate::briefs;
use crate::device_probe::{self, DeviceObservation};
use crate::git;
use crate::graph;
use crate::notifier::{CommandRunner, Notifier};
use crate::store::DeviceStatusRow;
use crate::models::{
    AcceptanceGate, AcceptanceState, AnswerSource, AutoDecision, AutonomyConfig, AutonomyLevel,
    ContextInfo, DispatchBundle, EXEC_PRESET, ErrorCode, FeaturePoint, GLOBAL_MANAGER_PRESET,
    GateDecision, GateVerdict, GoalNode, MAX_ACCEPTANCE_ROUNDS, MAX_AUTO_RETRIES,
    MAX_CONCURRENT_PER_PROJECT, MAX_TEST_ROUNDS, MAX_VERDICT_NUDGES, ManagerEntry,
    ManualAcceptanceGuide, ModelAttempt, ModelCatalogEntry, ModelRoutingConfig, OrchestratorError,
    PROJECT_MANAGER_PRESET, PauseSource, ProjectGraph, QuestionAnswer, QuestionOption,
    ReadingItem, Result, RunMode, SidebarDoneState, StateSnapshot, Status, TaskAttachment,
    TaskPhase, TaskQuestion, TaskRecord, TaskReport, ToolRole, auto_title, merge_task_attachments,
    normalize_routing_config, now_ms, split_model_route, strip_done_title_suffix,
    summarize_projects, validate_session_ids, validate_task_attachments,
};
use crate::models::{
    LastStructureReview, Priority, SafetyGateLevel, StructureDiagnostics,
    StructureReviewHold,
};
use crate::resume::{self, EventDecision, LiveAgent, ResumeSelection, StoredHeader};
use crate::store::Store;
use crate::structure;
use crate::workspaces;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Mutex;
use std::sync::{Arc, Weak};
use std::time::Duration;
use tokio::io::AsyncReadExt;
use tokio::process::Command;

const DEFAULT_RECONCILE_IDLE_MS: i64 = 180_000;
const ERROR_RETRY_COOLDOWN_MS: i64 = 15_000;
const DEFAULT_RECONCILE_LIMIT: usize = 50;
const DISPATCH_BUNDLE_FALLBACK_WINDOW_MS: i64 = 5 * 60 * 1000;

fn sha256_hex(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

const EMPTY_GOAL_NUDGE_COOLDOWN_MS: i64 = 600_000;
const MAX_EMPTY_GOAL_NUDGES_PER_SNAPSHOT: u32 = 2;
const STRUCTURE_NUDGE_COOLDOWN_MS: i64 = 300_000;
const MAX_STRUCTURE_NUDGES_PER_SNAPSHOT: u32 = 2;
const GUIDE_LAUNCH_TIMEOUT_SECS: u64 = 120;
const GUIDE_LAUNCH_OUTPUT_MAX: usize = 4000;
/// 启动命令的前缀：把显示环境切到用户生产桌面（PROD_* 由 agent 桌面钩子在 AGENT_DESKTOP=0 时导出）。
const GUIDE_LAUNCH_PRELUDE: &str = "export WAYLAND_DISPLAY=\"${PROD_WAYLAND_DISPLAY:-$WAYLAND_DISPLAY}\" DISPLAY=\"${PROD_DISPLAY:-$DISPLAY}\" NIRI_SOCKET=\"${PROD_NIRI_SOCKET:-$NIRI_SOCKET}\"";

/// Per-key async mutex map using Weak entries so idle keys never leak.
#[derive(Default)]
pub(crate) struct KeyedLocks {
    map: std::sync::Mutex<HashMap<String, Weak<tokio::sync::Mutex<()>>>>,
}

impl KeyedLocks {
    pub(crate) async fn lock(&self, key: &str) -> tokio::sync::OwnedMutexGuard<()> {
        let mutex = {
            let mut map = self.map.lock().unwrap_or_else(|e| e.into_inner());
            map.retain(|_, weak| weak.strong_count() > 0);
            match map.get(key).and_then(Weak::upgrade) {
                Some(existing) => existing,
                None => {
                    let fresh = Arc::new(tokio::sync::Mutex::new(()));
                    map.insert(key.to_string(), Arc::downgrade(&fresh));
                    fresh
                }
            }
        };
        mutex.lock_owned().await
    }
}

#[derive(Debug, Clone)]
pub struct EngineConfig {
    pub process_cwd: PathBuf,
    pub home_dir: Option<PathBuf>,
}

#[derive(Debug, Clone)]
pub struct DispatchProjectInput {
    pub project: String,
    pub text: String,
    pub title: Option<String>,
    pub source: Option<String>,
    pub run_mode: Option<RunMode>,
    pub needs_review: Option<bool>,
    /// 派发批次 ID（来自 global_manager_brief，用于取回 `POST /dispatch` 暂存的附件）
    pub dispatch_id: Option<String>,
    /// 直接传入的附件（工具侧目前走派发批次，测试/内部调用可直接给）
    pub attachments: Vec<TaskAttachment>,
}

#[derive(Debug, Clone)]
pub struct CreateTaskInput {
    pub title: Option<String>,
    pub content: String,
    pub project: String,
    pub attachments: Vec<TaskAttachment>,
    pub run_mode: Option<RunMode>,
    pub needs_review: Option<bool>,
    pub goal_id: Option<String>,
    pub batch: Option<String>,
    pub depends_on: Vec<String>,
    pub model: Option<String>,
    pub skip_test: Option<bool>,
    pub start_now: bool,
    pub source: Option<String>,
    /// 跳过「先审视、后启动」hold（manager 已审视过、直接创建并马上要跑的任务用）。
    pub skip_review: Option<bool>,
}

/// 登记问题时的完整输入（自治自动决策用：安全门、默认值、选项）。
#[derive(Debug, Clone, Default)]
pub struct QuestionInput {
    pub text: String,
    pub recommendation: Option<String>,
    pub blocking: bool,
    pub safety: Option<String>,
    pub default_answer: Option<String>,
    pub options: Vec<QuestionOption>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GoalUpsertInput {
    pub id: String,
    pub title: String,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub batch: Option<String>,
    #[serde(default)]
    pub depends_on: Option<Vec<String>>,
    #[serde(default)]
    pub finalized: Option<bool>,
    #[serde(default)]
    pub paused: Option<bool>,
    #[serde(default)]
    pub pause_reason: Option<String>,
    #[serde(default)]
    pub order: Option<i32>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GateUpsertInput {
    pub id: String,
    pub title: String,
    #[serde(default)]
    pub goal_ids: Option<Vec<String>>,
    #[serde(default)]
    pub blocking: Option<bool>,
    #[serde(default)]
    pub skip_acceptance: Option<bool>,
    #[serde(default)]
    pub auto_accept: Option<bool>,
    #[serde(default)]
    pub safety_sensitive: Option<bool>,
    #[serde(default)]
    pub order: Option<i32>,
    #[serde(default)]
    pub review_brief: Option<ReviewBriefInput>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskUpsertInput {
    #[serde(default)]
    pub id: Option<String>,
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub content: Option<String>,
    #[serde(default)]
    pub attachments: Option<Vec<TaskAttachment>>,
    #[serde(default)]
    pub goal_id: Option<String>,
    #[serde(default)]
    pub batch: Option<String>,
    #[serde(default)]
    pub depends_on: Option<Vec<String>>,
    #[serde(default)]
    pub run_mode: Option<RunMode>,
    #[serde(default)]
    pub needs_review: Option<bool>,
    #[serde(default)]
    pub paused: Option<bool>,
    #[serde(default)]
    pub pause_reason: Option<String>,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub skip_test: Option<bool>,
    #[serde(default)]
    pub priority: Option<Priority>,
    #[serde(default)]
    pub order: Option<i32>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskMergeInput {
    pub target_task_id: String,
    pub merge_from_task_ids: Vec<String>,
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub content: Option<String>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RefactorPlanInput {
    pub project: String,
    #[serde(default)]
    pub upsert_goals: Vec<GoalUpsertInput>,
    #[serde(default)]
    pub remove_goal_ids: Vec<String>,
    #[serde(default)]
    pub upsert_gates: Vec<GateUpsertInput>,
    #[serde(default)]
    pub remove_gate_ids: Vec<String>,
    #[serde(default)]
    pub upsert_tasks: Vec<TaskUpsertInput>,
    #[serde(default)]
    pub merge_tasks: Vec<TaskMergeInput>,
    #[serde(default)]
    pub remove_task_ids: Vec<String>,
    #[serde(default)]
    pub split_tasks: Vec<TaskSplitInput>,
    #[serde(default)]
    pub review_summary: Option<String>,
    #[serde(default)]
    pub auto_start: Option<bool>,
}

/// 拆分原语：把一张未开始任务拆成多张子任务并重连下游依赖。
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskSplitInput {
    pub task_id: String,
    pub into: Vec<TaskUpsertInput>,
    /// 下游重连方式：`all`（默认，依赖全部子任务）或 `any`（只依赖首个子任务）。
    #[serde(default)]
    pub link_downstream: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RefactorPlanResult {
    pub graph: ProjectGraph,
    pub tasks: Vec<TaskRecord>,
    pub merged_count: usize,
    pub removed_task_ids: Vec<String>,
    pub auto_started: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub pruned_empty_goal_ids: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub empty_goal_ids: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub review_summary: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub warnings: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub diagnostics: Option<StructureDiagnostics>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GraphActionInput {
    pub project: String,
    pub action: String,
    #[serde(default)]
    pub goal_id: Option<String>,
    #[serde(default)]
    pub gate_id: Option<String>,
    #[serde(default)]
    pub note: Option<String>,
    #[serde(default)]
    pub text: Option<String>,
    #[serde(default)]
    pub next_model: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GraphActionResult {
    pub ok: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub graph: Option<ProjectGraph>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub auto_started: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub manager_session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reworked_task_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub escalated_model: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RoutingView {
    pub routing: ModelRoutingConfig,
    pub available_models: Vec<ModelCatalogEntry>,
    pub warnings: Vec<String>,
}

/// Which session family a model dispatch belongs to. Every family may use the shared
/// `escalationLadder`; only manager sessions may add `managerModel` and only acceptance
/// sessions may add `acceptanceModel` — an exec/test session never inherits those overrides.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum DispatchScope {
    Exec,
    Manager,
    Acceptance,
}

impl DispatchScope {
    fn label(self) -> &'static str {
        match self {
            DispatchScope::Exec => "exec",
            DispatchScope::Manager => "manager",
            DispatchScope::Acceptance => "acceptance",
        }
    }

    /// Routes this session family may dispatch with, in disclosure order.
    fn allowed_routes(self, routing: &ModelRoutingConfig) -> Vec<String> {
        let mut allowed: Vec<String> = routing.escalation_ladder.clone();
        let extra = match self {
            DispatchScope::Manager => routing.manager_model.as_deref(),
            DispatchScope::Acceptance => routing.acceptance_model.as_deref(),
            DispatchScope::Exec => None,
        };
        if let Some(route) = extra
            && !allowed.iter().any(|r| r == route)
        {
            allowed.push(route.to_string());
        }
        allowed
    }
}

/// Every route named anywhere in the routing config, deduplicated, ladder order first.
fn configured_routes(routing: &ModelRoutingConfig) -> Vec<&str> {
    let mut routes: Vec<&str> = Vec::new();
    let candidates = routing
        .escalation_ladder
        .iter()
        .map(String::as_str)
        .chain(routing.manager_model.as_deref())
        .chain(routing.acceptance_model.as_deref());
    for route in candidates {
        if !routes.contains(&route) {
            routes.push(route);
        }
    }
    routes
}

/// Advisory problems in the stored routing config, surfaced to the GUI (routing modal and
/// `/state` snapshot). Saving already rejects unknown routes; these cover drift that happened
/// after the save (provider unregistered, model removed, ladder too short).
fn routing_warnings(routing: &ModelRoutingConfig, catalog: &[ModelCatalogEntry]) -> Vec<String> {
    let mut warnings = Vec::new();
    if catalog.is_empty() {
        warnings.push(
            "宿主未返回可用模型目录（provider 可能未注册）；当前无法校验路由配置，派发时会跳过目录校验"
                .to_string(),
        );
    } else {
        let unknown: Vec<&str> = configured_routes(routing)
            .into_iter()
            .filter(|route| !catalog.iter().any(|entry| entry.route == *route))
            .collect();
        if !unknown.is_empty() {
            warnings.push(format!(
                "路由 {} 不在宿主可用模型目录中（provider 未注册或模型已下线），以其派发会被拒绝，请更换",
                unknown.join("、")
            ));
        }
    }
    if routing.escalation_ladder.is_empty() {
        warnings
            .push("escalationLadder 为空：任务执行会话无法派发，请至少配置 1 档模型".to_string());
    }
    warnings
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConsoleDispatchResult {
    pub manager_session_id: String,
    pub delivered: DeliveryTransport,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dispatch_id: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectDispatchResult {
    pub task: TaskRecord,
    pub manager_session_id: String,
    pub delivered: DeliveryTransport,
    pub reused: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub attachment_warning: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StartResult {
    pub task: TaskRecord,
    pub session_id: String,
    pub delivered: DeliveryTransport,
    pub reused: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AnswerResult {
    pub task: TaskRecord,
    /// `"live" | "resumed" | "none"`
    pub delivered: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReportResult {
    pub task: TaskRecord,
    pub notified_project_manager: bool,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub auto_started: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub summary: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcceptanceRejectGoalInput {
    pub goal_id: String,
    pub reason: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ManualGuideInput {
    #[serde(default)]
    pub launch: Vec<String>,
    #[serde(default)]
    pub device_notes: String,
    pub features: Vec<FeaturePoint>,
    #[serde(default)]
    pub reading_list: Vec<ReadingItem>,
    #[serde(default)]
    pub pass_criteria: Vec<String>,
    pub changed_files: String,
    pub not_done: String,
}

/// task_refactor 上给验收圈配置的「人工评审指南」（阅读清单 + 通过标准）。
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewBriefInput {
    #[serde(default)]
    pub reading_list: Vec<ReadingItem>,
    #[serde(default)]
    pub pass_criteria: Vec<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcceptanceSubmitInput {
    pub project: String,
    pub gate_id: String,
    pub verdict: String,
    #[serde(default)]
    pub summary: Option<String>,
    #[serde(default)]
    pub reject_goals: Vec<AcceptanceRejectGoalInput>,
    #[serde(default)]
    pub manual_guide: Option<ManualGuideInput>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AcceptanceSubmitResult {
    pub gate_id: String,
    pub verdict: String,
    pub acceptance_state: AcceptanceState,
    pub summary: String,
    pub graph: ProjectGraph,
}

/// 一键启动的执行结果：`output` 是逐条命令与其输出的拼接文本，`ok` 表示全部成功。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GuideLaunchResult {
    pub gate_id: String,
    pub ok: bool,
    pub output: String,
}

fn clip_launch_output(text: &str) -> String {
    if text.chars().count() <= GUIDE_LAUNCH_OUTPUT_MAX {
        return text.to_string();
    }
    format!(
        "{}…（输出过长已截断）",
        text.chars()
            .take(GUIDE_LAUNCH_OUTPUT_MAX)
            .collect::<String>()
    )
}

/// 用户生产桌面上的 niri 窗口 id（与启动命令同一套环境变量，才问得到生产合成器）。
async fn prod_niri_window_ids() -> Option<Vec<u64>> {
    let out = Command::new("bash")
        .arg("-lc")
        .arg(format!(
            "{GUIDE_LAUNCH_PRELUDE}; niri msg --json windows 2>/dev/null"
        ))
        .stdin(Stdio::null())
        .output()
        .await
        .ok()?;
    parse_niri_window_ids(&out.stdout)
}

fn parse_niri_window_ids(stdout: &[u8]) -> Option<Vec<u64>> {
    let windows = serde_json::from_slice::<Value>(stdout).ok()?;
    Some(
        windows
            .as_array()?
            .iter()
            .filter_map(|w| w.get("id")?.as_u64())
            .collect(),
    )
}

/// niri 平铺布局下新窗口落在可视区外且不抢焦点，用户会以为「点了没反应」：启动后把新窗口拉到眼前。
async fn reveal_launched_window(before: Vec<u64>) {
    for _ in 0..60 {
        tokio::time::sleep(Duration::from_secs(2)).await;
        let Some(ids) = prod_niri_window_ids().await else {
            continue;
        };
        let Some(id) = ids.iter().copied().filter(|id| !before.contains(id)).max() else {
            continue;
        };
        let _ = Command::new("bash")
            .arg("-lc")
            .arg(format!(
                "{GUIDE_LAUNCH_PRELUDE}; niri msg action focus-window --id {id}"
            ))
            .output()
            .await;
        return;
    }
}

fn spawn_pipe_drain(
    pipe: Option<impl tokio::io::AsyncRead + Unpin + Send + 'static>,
) -> (Arc<std::sync::Mutex<Vec<u8>>>, tokio::task::JoinHandle<()>) {
    let buf = Arc::new(std::sync::Mutex::new(Vec::new()));
    let buf_c = Arc::clone(&buf);
    let handle = tokio::spawn(async move {
        let Some(mut pipe) = pipe else { return };
        let mut tmp = [0u8; 4096];
        let cap = GUIDE_LAUNCH_OUTPUT_MAX * 4;
        while let Ok(n) = pipe.read(&mut tmp).await {
            if n == 0 {
                break;
            }
            if let Ok(mut g) = buf_c.lock()
                && g.len() < cap
            {
                let take = (cap - g.len()).min(n);
                g.extend_from_slice(&tmp[..take]);
            }
        }
    });
    (buf, handle)
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StatusActionResult {
    pub ok: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub task: Option<TaskRecord>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub deleted_id: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ResumePausedFailure {
    pub task_id: String,
    pub message: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ResumePausedResult {
    pub ok: bool,
    pub resumed: Vec<String>,
    pub failed: Vec<ResumePausedFailure>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RetryFailedResult {
    pub ok: bool,
    pub retried: Vec<String>,
    pub failed: Vec<ResumePausedFailure>,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReconcileResult {
    pub scanned: usize,
    pub retried: usize,
    pub failed: usize,
    pub inbox_processed: usize,
    pub inbox_failed: usize,
    #[serde(default)]
    pub empty_goal_nudged: usize,
    #[serde(default)]
    pub structure_nudged: usize,
    /// Active alerts after this reconcile pass.
    #[serde(default)]
    pub alerts_created: usize,
    /// Alerts whose OS delivery fired in this pass.
    #[serde(default)]
    pub notified: usize,
}

/// Active alert view: derived alerts merged with persistent ack/delivery overlay.
#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AlertsView {
    pub alerts: Vec<Alert>,
    pub counts: AlertCounts,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NotifyTickResult {
    pub active: usize,
    pub urgent: usize,
    pub attention: usize,
    pub delivered: usize,
    pub popup: bool,
    pub notify_send: bool,
    pub sound: bool,
    pub popup_skipped_reason: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct InboxJsonPayload {
    text: String,
    #[serde(default)]
    project: Option<String>,
    #[serde(default)]
    source: Option<String>,
}

/// In-memory cooldown for stalled empty-goal nudges (intentionally resets on daemon restart).
struct EmptyGoalNudgeState {
    graph_updated_at: i64,
    goal_sig: String,
    last_notified_ms: i64,
    count: u32,
}

pub struct TaskManagerEngine {
    pub(crate) store: Arc<Store>,
    pub(crate) bridge: Arc<dyn HostBridge>,
    pub(crate) cfg: EngineConfig,
    pub(crate) console_locks: KeyedLocks,
    pub(crate) graph_locks: KeyedLocks,
    pub(crate) task_locks: KeyedLocks,
    pub(crate) worktree_lock: tokio::sync::Mutex<()>,
    reconcile_lock: tokio::sync::Mutex<()>,
    empty_goal_nudges: std::sync::Mutex<HashMap<String, EmptyGoalNudgeState>>,
    structure_nudges: std::sync::Mutex<HashMap<String, EmptyGoalNudgeState>>,
    errored_sessions: std::sync::Mutex<HashMap<String, (i64, String)>>,
    errored_models: std::sync::Mutex<HashMap<String, HashSet<String>>>,
    notifier: Arc<Notifier>,
    device_probes: Mutex<HashMap<String, (DeviceObservation, u32)>>,
}

impl TaskManagerEngine {
    pub fn new(store: Arc<Store>, bridge: Arc<dyn HostBridge>, cfg: EngineConfig) -> Self {
        Self {
            store,
            bridge,
            cfg,
            console_locks: KeyedLocks::default(),
            graph_locks: KeyedLocks::default(),
            task_locks: KeyedLocks::default(),
            worktree_lock: tokio::sync::Mutex::new(()),
            reconcile_lock: tokio::sync::Mutex::new(()),
            empty_goal_nudges: std::sync::Mutex::new(HashMap::new()),
            structure_nudges: std::sync::Mutex::new(HashMap::new()),
            errored_sessions: std::sync::Mutex::new(HashMap::new()),
            errored_models: std::sync::Mutex::new(HashMap::new()),
            notifier: Arc::new(Notifier::new(Notifier::default_runner())),
            device_probes: Mutex::new(HashMap::new()),
        }
    }

    pub fn state_dir(&self) -> &Path {
        self.store.state_dir()
    }

    /// Swap the OS command runner (tests / diagnostics).
    pub fn set_command_runner(&self, runner: Arc<dyn CommandRunner>) {
        self.notifier.set_runner(runner);
    }

    pub fn notifier(&self) -> Arc<Notifier> {
        Arc::clone(&self.notifier)
    }

    // --- Stuck-task alerts: derived from state predicates + persistent overlay ---

    pub async fn alerts_view(&self) -> Result<AlertsView> {
        let tasks = self.store.list_tasks()?;
        let graphs = self.store.list_graphs()?;
        let (view, _new_keys) = self.build_alerts_view(&tasks, &graphs, now_ms()).await?;
        Ok(view)
    }

    pub(crate) async fn build_alerts_view(
        &self,
        tasks: &[TaskRecord],
        graphs: &[ProjectGraph],
        now: i64,
    ) -> Result<(AlertsView, usize)> {
        let config = self.store.load_notify_config()?;
        let devices = self.collect_device_observations(tasks, now).await;
        let decisions = self.store.list_decision_audits(200).unwrap_or_default();
        let input = AlertInput {
            tasks,
            graphs,
            decisions: &decisions,
            devices: &devices,
            config: config.clone(),
            now,
        };
        let derived = alerts::derive_alerts(&input);
        let states = self.store.load_alert_states()?;
        let new_keys = derived
            .iter()
            .filter(|d| {
                states
                    .get(&d.key)
                    .is_none_or(|row| row.resolved_at.is_some())
            })
            .count();
        let (upserts, resolved) = alerts::reconcile_state_rows(&derived, &states, now);
        self.store.sync_alert_states(&upserts, &resolved)?;
        let mut merged = alerts::merge_with_state(derived, &states, now);
        merged.sort_by(|a, b| {
            b.active
                .cmp(&a.active)
                .then_with(|| b.severity.cmp(&a.severity))
                .then_with(|| a.first_seen_at.cmp(&b.first_seen_at))
                .then_with(|| a.key.cmp(&b.key))
        });
        let counts = alerts::count_alerts(&merged, now);
        Ok((AlertsView { alerts: merged, counts }, new_keys))
    }

    async fn collect_device_observations(
        &self,
        tasks: &[TaskRecord],
        now: i64,
    ) -> BTreeMap<String, DeviceObservation> {
        let mut out: BTreeMap<String, DeviceObservation> = BTreeMap::new();
        let mut seen: HashSet<String> = HashSet::new();
        let pushed: HashMap<String, DeviceStatusRow> = self
            .store
            .list_device_status()
            .unwrap_or_default()
            .into_iter()
            .map(|r| (r.device_id.clone(), r))
            .collect();
        for task in tasks {
            let Some(wait) = task.wait_on.as_ref() else { continue };
            if !seen.insert(wait.device_id.clone()) {
                continue;
            }
            if let Some(p) = pushed.get(&wait.device_id) {
                out.insert(
                    wait.device_id.clone(),
                    DeviceObservation {
                        device_id: wait.device_id.clone(),
                        online: p.online,
                        since: p.updated_at,
                        checked_at: p.updated_at,
                        source: "push".into(),
                    },
                );
                continue;
            }
            let cached = self.device_probes.lock().unwrap().get(&wait.device_id).cloned();
            if let Some((obs, _misses)) = &cached
                && now.saturating_sub(obs.checked_at) < 60_000
            {
                out.insert(wait.device_id.clone(), obs.clone());
                continue;
            }
            let wait_clone = wait.clone();
            let probe = tokio::task::spawn_blocking(move || {
                device_probe::probe_wait(&wait_clone, Duration::from_millis(1500))
            })
            .await
            .unwrap_or(None);
            let prev_misses = cached.as_ref().map(|(_, m)| *m).unwrap_or(0);
            let prev_obs = cached.as_ref().map(|(o, _)| o.clone());
            let (obs, misses) = device_probe::fold_probe_result(
                &wait.device_id,
                prev_obs.as_ref(),
                probe,
                now,
                prev_misses,
            );
            self.device_probes
                .lock()
                .unwrap()
                .insert(wait.device_id.clone(), (obs.clone(), misses));
            out.insert(wait.device_id.clone(), obs);
        }
        out
    }

    /// Derive alerts, apply throttle/rate limits and fire the OS channels once.
    pub async fn notify_tick(&self) -> Result<NotifyTickResult> {
        let now = now_ms();
        let tasks = self.store.list_tasks()?;
        let graphs = self.store.list_graphs()?;
        let (view, _new_keys) = self.build_alerts_view(&tasks, &graphs, now).await?;
        let config = self.store.load_notify_config()?;
        let limiter = self.notifier.limiter_at(now);
        let plan = alerts::plan_notifications(&view.alerts, &config, &limiter, now);
        let outcome = self.notifier.execute(&plan, now);
        let mut delivered = 0usize;
        if outcome.delivered {
            for d in &plan.deliveries {
                let Some(alert) = view.alerts.iter().find(|a| a.key == d.key) else { continue };
                let mut bumped = alert.clone();
                bumped.notify_count = alert.notify_count.saturating_add(1);
                let next = alerts::next_remind(&bumped, &config, now);
                if self.store.record_alert_notified(&d.key, now, next).unwrap_or(false) {
                    delivered += 1;
                }
            }
        }
        Ok(NotifyTickResult {
            active: view.counts.unread,
            urgent: view.counts.urgent,
            attention: view.counts.attention,
            delivered,
            popup: outcome.popup.as_ref().is_some_and(|o| o.ok()),
            notify_send: outcome.notify_send.as_ref().is_some_and(|o| o.ok()),
            sound: outcome.sound.as_ref().is_some_and(|o| o.ok()),
            popup_skipped_reason: outcome.popup_skipped_reason,
        })
    }

    pub fn ack_alert(&self, key: &str, by: Option<&str>) -> Result<bool> {
        let key = key.trim();
        if key.is_empty() {
            return Err(OrchestratorError::new(
                ErrorCode::InvalidInput,
                "alert key is required",
            ));
        }
        self.store.ack_alert(key, by, now_ms())
    }

    pub async fn ack_all_alerts(&self, by: Option<&str>) -> Result<usize> {
        let view = self.alerts_view().await?;
        let keys: Vec<String> = view
            .alerts
            .iter()
            .filter(|a| a.active)
            .map(|a| a.key.clone())
            .collect();
        self.store.ack_all_alerts(by, now_ms(), &keys)
    }

    pub async fn snooze_alert(&self, key: &str, minutes: u32) -> Result<bool> {
        let key = key.trim();
        if key.is_empty() {
            return Err(OrchestratorError::new(
                ErrorCode::InvalidInput,
                "alert key is required",
            ));
        }
        let until = now_ms() + i64::from(minutes.max(1)) * 60_000;
        self.store.snooze_alert(key, until)
    }

    pub fn notify_config(&self) -> Result<NotifyConfig> {
        self.store.load_notify_config()
    }

    pub fn save_notify_config(&self, cfg: &NotifyConfig) -> Result<NotifyConfig> {
        self.store.save_notify_config(cfg)?;
        Ok(cfg.clone())
    }

    pub fn record_device_status(&self, row: &DeviceStatusRow) -> Result<()> {
        self.store.upsert_device_status(row)
    }

    /// Declare or clear a waitOn device wait on an existing task.
    pub fn set_task_wait_on(
        &self,
        task_id: &str,
        wait_on: Option<crate::models::DeviceWait>,
    ) -> Result<TaskRecord> {
        let mut task = self.load_task(task_id)?;
        task.wait_on = wait_on;
        task.updated_at = now_ms();
        self.store.upsert_task(&task)?;
        Ok(task)
    }

    fn console_dir(&self) -> PathBuf {
        self.store.state_dir().join("console")
    }

    fn inbox_dir(&self) -> PathBuf {
        self.store.state_dir().join("inbox")
    }

    fn resolve_path(&self, raw: &str) -> Result<PathBuf> {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            return Err(OrchestratorError::new(
                ErrorCode::InvalidInput,
                "project path is required",
            ));
        }
        let expanded = if trimmed == "~" {
            self.cfg
                .home_dir
                .clone()
                .unwrap_or_else(|| PathBuf::from(trimmed))
        } else if let Some(rest) = trimmed.strip_prefix("~/") {
            match &self.cfg.home_dir {
                Some(home) => home.join(rest),
                None => PathBuf::from(trimmed),
            }
        } else {
            PathBuf::from(trimmed)
        };
        if expanded.is_absolute() {
            Ok(git::normalize_lexical(&expanded))
        } else {
            Ok(git::normalize_lexical(&self.cfg.process_cwd.join(expanded)))
        }
    }

    fn load_task(&self, task_id: &str) -> Result<TaskRecord> {
        let trimmed = task_id.trim();
        if trimmed.is_empty() {
            return Err(OrchestratorError::new(
                ErrorCode::InvalidInput,
                "taskId is required",
            ));
        }
        self.store.get_task(trimmed)?.ok_or_else(|| {
            OrchestratorError::new(ErrorCode::TaskNotFound, format!("task {trimmed} not found"))
        })
    }

    // --- Read Views ---

    pub async fn state_snapshot(&self) -> Result<StateSnapshot> {
        let mut tasks = self.store.list_tasks()?;
        if let Ok(active_turns) = self.store.list_active_turns()
            && !active_turns.is_empty()
        {
            let active_set: HashSet<&str> = active_turns.iter().map(String::as_str).collect();
            let mut started_by_sid: BTreeMap<String, i64> = BTreeMap::new();
            for sid in &active_turns {
                let started = self
                    .store
                    .get_turn_started_at(sid)
                    .ok()
                    .flatten()
                    .unwrap_or(0);
                started_by_sid.insert(sid.clone(), started);
            }
            let mut healed_sids: Vec<(String, i64)> = Vec::new();
            for t in &tasks {
                if let Some(sid) = t.exec_session_id.as_deref()
                    && active_set.contains(sid)
                    && let Some(&started) = started_by_sid.get(sid)
                    && Self::should_reopen_on_active_turn(t, started)
                {
                    healed_sids.push((sid.to_string(), started));
                }
            }
            if !healed_sids.is_empty() {
                for (sid, started) in healed_sids {
                    self.reopen_tasks_for_active_session(&sid, started);
                }
                tasks = self.store.list_tasks()?;
            }
        }
        let mut graphs = self.store.list_graphs()?;
        let mut to_sync: Vec<String> = Vec::new();
        {
            let graph_by_proj: HashMap<&str, &ProjectGraph> =
                graphs.iter().map(|g| (g.project.as_str(), g)).collect();
            let mut seen_proj = HashSet::new();
            for t in &tasks {
                if !seen_proj.insert(t.project.clone()) {
                    continue;
                }
                let proj = t.project.as_str();
                let needs = match graph_by_proj.get(proj) {
                    None => true,
                    Some(g) => {
                        let gids: HashSet<&str> = g.goals.iter().map(|x| x.id.as_str()).collect();
                        let draft_auto: HashSet<&str> = g
                            .goals
                            .iter()
                            .filter(|x| x.id.starts_with(graph::AUTO_GOAL_PREFIX) && !x.finalized)
                            .map(|x| x.id.as_str())
                            .collect();
                        tasks.iter().filter(|x| x.project == proj).any(|x| {
                            match x.goal_id.as_deref() {
                                None => true,
                                Some(gid) => {
                                    !gids.contains(gid)
                                        || (x.status != Status::Queued && draft_auto.contains(gid))
                                }
                            }
                        })
                    }
                };
                if needs {
                    to_sync.push(t.project.clone());
                }
            }
        }
        if !to_sync.is_empty() {
            for proj in to_sync {
                self.sync_project_graph(&proj).await;
            }
            tasks = self.store.list_tasks()?;
            graphs = self.store.list_graphs()?;
        }
        let projects = summarize_projects(&tasks);
        let console = self.store.load_console()?;
        let mut seen = HashSet::new();
        let mut exec_sids: Vec<String> = Vec::new();
        for t in tasks.iter().filter(|t| {
            matches!(
                t.status,
                Status::Running | Status::Waiting | Status::Paused | Status::Done
            )
        }) {
            for sid in [t.exec_session_id.as_deref(), t.test_session_id.as_deref()]
                .into_iter()
                .flatten()
            {
                if exec_sids.len() < 64 && seen.insert(sid.to_string()) {
                    exec_sids.push(sid.to_string());
                }
            }
        }
        for g in &graphs {
            for gate in &g.gates {
                if let Some(sid) = gate.acceptance_session_id.as_deref()
                    && exec_sids.len() < 64
                    && seen.insert(sid.to_string())
                {
                    exec_sids.push(sid.to_string());
                }
            }
        }
        let timeline = if exec_sids.is_empty() {
            BTreeMap::new()
        } else {
            self.bridge
                .read_timeline_progress(exec_sids)
                .await
                .unwrap_or_default()
        };
        let routing = self.store.load_routing().unwrap_or_default();
        let available_models = self.bridge.list_model_catalog().await.unwrap_or_default();
        let warnings = routing_warnings(&routing, &available_models);
        let system_mode = Some(self.current_system_mode_view());
        let pending_decisions = self
            .store
            .list_pending_decisions(None, false)
            .unwrap_or_default();
        let decisions_audit = self.store.list_decision_audits(100).unwrap_or_default();
        let acceptance_batches = self.store.list_acceptance_batches(30).unwrap_or_default();
        let owner_sessions = self.store.list_owner_sessions().unwrap_or_default();
        let doc_fingerprints = self.store.list_doc_fingerprints(None).unwrap_or_default();
        let (alerts_view, _new_keys) = self.build_alerts_view(&tasks, &graphs, now_ms()).await?;
        Ok(StateSnapshot {
            schema_version: 3,
            tasks,
            projects,
            console,
            graphs,
            timeline,
            routing,
            available_models,
            routing_warnings: warnings,
            system_mode,
            pending_decisions,
            decisions_audit,
            acceptance_batches,
            owner_sessions,
            doc_fingerprints,
            alerts: alerts_view.alerts,
            alert_counts: alerts_view.counts,
        })
    }

    pub async fn get_routing_view(&self) -> Result<RoutingView> {
        let routing = self.store.load_routing()?;
        let available_models = self.bridge.list_model_catalog().await.unwrap_or_default();
        let warnings = routing_warnings(&routing, &available_models);
        Ok(RoutingView {
            routing,
            available_models,
            warnings,
        })
    }

    /// Persist a normalized routing config without host-catalog validation (test setup);
    /// production saves go through `save_routing_checked`.
    #[cfg(test)]
    fn save_routing(&self, raw: ModelRoutingConfig) -> Result<ModelRoutingConfig> {
        let normalized = normalize_routing_config(raw)?;
        self.store.save_routing(&normalized)?;
        Ok(normalized)
    }

    /// Production save path (`PUT /routing`): normalize, reject any route the host does not
    /// offer (an unregistered provider or removed model would otherwise persist and only fail
    /// later at dispatch), then store.
    pub async fn save_routing_checked(
        &self,
        raw: ModelRoutingConfig,
    ) -> Result<ModelRoutingConfig> {
        let normalized = normalize_routing_config(raw)?;
        let catalog = self.bridge.list_model_catalog().await.unwrap_or_default();
        if !catalog.is_empty() {
            let unknown: Vec<&str> = configured_routes(&normalized)
                .into_iter()
                .filter(|route| !catalog.iter().any(|entry| entry.route == *route))
                .collect();
            if !unknown.is_empty() {
                eprintln!(
                    "[routing] rejected routing save: route(s) not offered by host catalog: {}",
                    unknown.join(", ")
                );
                return Err(OrchestratorError::new(
                    ErrorCode::InvalidInput,
                    format!(
                        "model routing rejected: route(s) [{}] are not offered by this host (provider not registered or model removed); pick from availableModels",
                        unknown.join(", ")
                    ),
                ));
            }
        }
        self.store.save_routing(&normalized)?;
        Ok(normalized)
    }

    /// Apply the manager session model: the configured `managerModel` when usable, otherwise
    /// the first host-offered route in the escalation ladder (explicit + logged), never a
    /// silent host default outside the configured models.
    async fn apply_manager_model(&self, session_id: &str, configured: Option<&str>) -> Result<()> {
        let routing = self.store.load_routing().unwrap_or_default();
        if let Some(route) = configured.map(str::trim).filter(|s| !s.is_empty()) {
            match self
                .apply_session_model(session_id, route, DispatchScope::Manager)
                .await
            {
                Ok(()) => return Ok(()),
                Err(err) => eprintln!(
                    "[routing] manager session {session_id} could not apply configured managerModel {route}: {}",
                    err.message
                ),
            }
        }
        let catalog = self.bridge.list_model_catalog().await.unwrap_or_default();
        if let Some(fallback) = routing
            .escalation_ladder
            .iter()
            .find(|route| catalog.is_empty() || catalog.iter().any(|entry| &entry.route == *route))
        {
            eprintln!(
                "[routing] manager session {session_id} using ladder fallback model {fallback}"
            );
            self.apply_session_model(session_id, fallback, DispatchScope::Manager)
                .await?;
            return Ok(());
        }
        Err(OrchestratorError::new(
            ErrorCode::InvalidInput,
            "no usable manager model: configure managerModel or an offered escalationLadder route",
        ))
    }

    /// 当前自治配置（默认 L2；读不到路由配置时按默认自治，不 fail-closed 阻断任务）。
    pub fn autonomy(&self) -> AutonomyConfig {
        self.store.load_routing().map(|r| r.autonomy).unwrap_or_default()
    }

    /// 手动建单是否默认自动开始（L2+）。
    pub fn default_start_now(&self) -> bool {
        self.autonomy().level.auto_starts_queued()
    }

    /// 最近的自动决策审计记录（倒序）。
    pub fn list_decisions(&self, limit: usize) -> Result<Vec<AutoDecision>> {
        self.store.list_decisions(limit)
    }

    /// 追加审计记录；审计写失败只记录日志，不阻断任务流程。
    fn record_decision(&self, decision: AutoDecision) -> Option<AutoDecision> {
        if let Err(e) = self.store.append_decision(&decision) {
            eprintln!("[dsh-task-manager] append decision {} failed: {}", decision.action, e.message);
            None
        } else {
            Some(decision)
        }
    }

    async fn apply_session_model(
        &self,
        session_id: &str,
        route: &str,
        scope: DispatchScope,
    ) -> Result<()> {
        let (provider, model) = split_model_route(route).ok_or_else(|| {
            OrchestratorError::new(
                ErrorCode::InvalidInput,
                format!("invalid model route {route:?}; expected provider/model"),
            )
        })?;
        let canonical = format!("{provider}/{model}");
        let routing = self.store.load_routing().unwrap_or_default();
        if !Self::route_is_configured(&routing, &canonical, scope) {
            let allowed = scope.allowed_routes(&routing).join(" -> ");
            eprintln!(
                "[routing] refused to dispatch {} session {session_id} with unconfigured model {canonical}; allowed=[{allowed}]",
                scope.label()
            );
            return Err(OrchestratorError::new(
                ErrorCode::InvalidInput,
                format!(
                    "model route {canonical:?} is not configured for {} sessions in model routing; allowed=[{allowed}]",
                    scope.label()
                ),
            ));
        }
        let catalog = self.bridge.list_model_catalog().await.unwrap_or_default();
        if !catalog.is_empty() && !catalog.iter().any(|entry| entry.route == canonical) {
            eprintln!(
                "[routing] refused to dispatch session {session_id} with model {canonical} not offered by host catalog"
            );
            return Err(OrchestratorError::new(
                ErrorCode::InvalidInput,
                format!(
                    "model route {canonical:?} is not offered by this host; pick one from availableModels"
                ),
            ));
        }
        self.bridge
            .select_model(
                session_id.to_string(),
                provider.to_string(),
                model.to_string(),
            )
            .await
    }

    /// Canonicalize a `provider/model` route (trimming both halves while preserving model slashes).
    fn canonical_model_route(raw: &str) -> Option<String> {
        split_model_route(raw).map(|(provider, model)| format!("{provider}/{model}"))
    }

    /// Whether `route` is one the routing config grants to `scope`: ladder entries for every
    /// family, plus `managerModel` for manager sessions and `acceptanceModel` for acceptance
    /// ones only. Exec/test sessions never reach those overrides — the ladder is their ceiling.
    fn route_is_configured(
        routing: &ModelRoutingConfig,
        route: &str,
        scope: DispatchScope,
    ) -> bool {
        let Some(canonical) = Self::canonical_model_route(route) else {
            return false;
        };
        scope
            .allowed_routes(routing)
            .iter()
            .filter_map(|raw| Self::canonical_model_route(raw))
            .any(|allowed| allowed == canonical)
    }

    /// Apply a route to a live session and fold the outcome into the model_history reason,
    /// so a model that never took effect shows up instead of silently running on the default.
    async fn apply_model_reason(
        &self,
        session_id: &str,
        route: &str,
        reason: String,
        scope: DispatchScope,
    ) -> String {
        match self.apply_session_model(session_id, route, scope).await {
            Ok(()) => reason,
            Err(err) => format!("{reason}（模型未生效：{}）", err.message),
        }
    }

    /// Canonicalize a provider/model route and reject one the host no longer offers.
    /// An empty catalog means the host cannot answer, which never blocks the caller.
    async fn check_model_route(&self, raw: &str) -> Result<String> {
        let (provider, model) = split_model_route(raw).ok_or_else(|| {
            OrchestratorError::new(
                ErrorCode::InvalidInput,
                format!("invalid model route {raw:?}; expected provider/model"),
            )
        })?;
        let route = format!("{provider}/{model}");
        let catalog = self.bridge.list_model_catalog().await.unwrap_or_default();
        if !catalog.is_empty() && !catalog.iter().any(|entry| entry.route == route) {
            return Err(OrchestratorError::new(
                ErrorCode::InvalidInput,
                format!(
                    "model route {route:?} is not offered by this host; pick one from availableModels"
                ),
            ));
        }
        Ok(route)
    }

    /// Validate a per-task execution model chosen by AI/user: it must be inside the configured
    /// escalation ladder and offered by the host catalog. `aiAutoSelect` gating is caller's job.
    async fn check_task_model_route(
        &self,
        raw: &str,
        routing: &ModelRoutingConfig,
    ) -> Result<String> {
        let route = Self::canonical_model_route(raw).ok_or_else(|| {
            OrchestratorError::new(
                ErrorCode::InvalidInput,
                format!("invalid model route {raw:?}; expected provider/model"),
            )
        })?;
        if !routing.escalation_ladder.iter().any(|r| r == &route) {
            eprintln!(
                "[routing] rejected per-task model {route} outside escalationLadder=[{}]",
                routing.escalation_ladder.join(" -> ")
            );
            return Err(OrchestratorError::new(
                ErrorCode::InvalidInput,
                format!(
                    "model route {route:?} is not in the configured escalationLadder [{}]; per-task models must be chosen from the ladder",
                    routing.escalation_ladder.join(" -> ")
                ),
            ));
        }
        self.check_model_route(&route).await
    }

    fn resolve_initial_model(&self, task: &TaskRecord) -> Result<(Option<String>, u32)> {
        let routing = self.store.load_routing().unwrap_or_default();
        let ladder = &routing.escalation_ladder;
        let explicit = task
            .model
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .and_then(Self::canonical_model_route);
        // A per-task model only counts when AI auto-select is on and the route is inside the ladder.
        let explicit_pos = if routing.ai_auto_select {
            explicit
                .as_deref()
                .and_then(|route| ladder.iter().position(|r| r == route))
        } else {
            None
        };
        if let Some(route) = explicit.as_deref()
            && explicit_pos.is_none()
        {
            eprintln!(
                "[routing] ignoring task {} model {route} on start: {}",
                task.id,
                if routing.ai_auto_select {
                    "route is outside the configured escalationLadder"
                } else {
                    "aiAutoSelect is off"
                }
            );
        }
        if !task.skip_test {
            if ladder.is_empty() {
                return Err(OrchestratorError::new(
                    ErrorCode::InvalidInput,
                    "模型升级阶梯为空，无法为执行会话分配模型；请先在模型路由中配置 escalationLadder",
                ));
            }
            let ladder_len = routing.escalation_ladder.len();
            // A single-tier ladder is legal: Dev and Test both run on that one model, so there is no
            // tier to reserve. With >= 2 tiers the initial Dev ceiling keeps >= 1 higher tier for Test;
            // once escalated (rework/error failover), allow up to the ladder top.
            let already_escalated = !task.model_history.is_empty() || task.escalation_index > 0;
            let max_dev_idx = if already_escalated {
                ladder_len - 1
            } else {
                ladder_len.saturating_sub(2)
            };
            if let Some(pos) = explicit_pos {
                let clamped = pos.min(max_dev_idx);
                return Ok((Some(ladder[clamped].clone()), clamped as u32));
            }
            let idx = (task.escalation_index as usize).min(max_dev_idx);
            return Ok((Some(ladder[idx].clone()), idx as u32));
        }
        if ladder.is_empty() {
            return Err(OrchestratorError::new(
                ErrorCode::InvalidInput,
                "模型升级阶梯为空，无法为执行会话分配模型；请先在模型路由中配置 escalationLadder",
            ));
        }
        if let Some(pos) = explicit_pos {
            return Ok((Some(ladder[pos].clone()), pos as u32));
        }
        let idx = (task.escalation_index as usize).min(ladder.len() - 1);
        Ok((Some(ladder[idx].clone()), idx as u32))
    }

    /// Resolve the Test Session model: strictly one tier above Dev (clamped to ladder top after repeat dev escalations).
    /// With a single-tier ladder (or no ladder at all) the Test Session reuses the Dev route instead of failing.
    fn resolve_test_model(&self, task: &TaskRecord) -> Result<String> {
        let routing = self.store.load_routing().unwrap_or_default();
        if routing.escalation_ladder.is_empty() {
            return task
                .model
                .as_deref()
                .map(str::trim)
                .filter(|m| !m.is_empty())
                .map(ToString::to_string)
                .ok_or_else(|| {
                    OrchestratorError::new(
                        ErrorCode::InvalidInput,
                        "未配置模型升级阶梯，且该任务没有指定执行模型：请先在模型路由里至少配置 1 档模型",
                    )
                });
        }
        if routing.escalation_ladder.len() == 1 {
            return Ok(routing.escalation_ladder[0].clone());
        }
        let dev_idx = task
            .model
            .as_deref()
            .and_then(|m| routing.escalation_ladder.iter().position(|r| r == m))
            .unwrap_or_else(|| {
                (task.escalation_index as usize).min(routing.escalation_ladder.len() - 2)
            });
        let test_idx = (dev_idx + 1).min(routing.escalation_ladder.len() - 1);
        Ok(routing.escalation_ladder[test_idx].clone())
    }

    /// Resolve the Acceptance Session model: explicit override or highest test tier among the gate's tasks.
    fn resolve_acceptance_model(&self, gate_tasks: &[&TaskRecord]) -> Result<String> {
        let routing = self.store.load_routing().unwrap_or_default();
        if let Some(explicit) = routing
            .acceptance_model
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            let canonical = Self::canonical_model_route(explicit).ok_or_else(|| {
                OrchestratorError::new(
                    ErrorCode::InvalidInput,
                    format!("invalid acceptanceModel route {explicit:?}; expected provider/model"),
                )
            })?;
            return Ok(canonical);
        }
        let mut best_idx: Option<usize> = None;
        for t in gate_tasks {
            if let Some(tm) = t.test_model.as_deref()
                && let Some(pos) = Self::canonical_model_route(tm)
                    .and_then(|route| routing.escalation_ladder.iter().position(|r| r == &route))
            {
                best_idx = Some(best_idx.map_or(pos, |b| b.max(pos)));
            } else if let Ok(tm) = self.resolve_test_model(t)
                && let Some(pos) = routing.escalation_ladder.iter().position(|r| r == &tm)
            {
                best_idx = Some(best_idx.map_or(pos, |b| b.max(pos)));
            }
        }
        if let Some(idx) = best_idx
            && let Some(route) = routing.escalation_ladder.get(idx)
        {
            return Ok(route.clone());
        }
        routing
            .escalation_ladder
            .get(1)
            .or_else(|| routing.escalation_ladder.first())
            .cloned()
            .ok_or_else(|| {
                OrchestratorError::new(
                    ErrorCode::InvalidInput,
                    "模型升级阶梯为空且未配置 acceptanceModel，无法为验收会话分配模型",
                )
            })
    }

    fn resolve_next_escalated_model(
        &self,
        task: &TaskRecord,
        explicit_next: Option<&str>,
    ) -> Option<(String, u32)> {
        let routing = self.store.load_routing().unwrap_or_default();
        let ladder = &routing.escalation_ladder;
        if let Some(raw) = explicit_next.map(str::trim).filter(|s| !s.is_empty()) {
            if let Some(canonical) = Self::canonical_model_route(raw)
                && let Some(idx) = ladder.iter().position(|r| r == &canonical)
            {
                return Some((canonical, idx as u32));
            }
            eprintln!(
                "[routing] ignoring explicit next model {raw:?} outside escalationLadder=[{}]",
                ladder.join(" -> ")
            );
        }
        if ladder.is_empty() {
            return None;
        }
        let cur_idx = task
            .model
            .as_deref()
            .and_then(Self::canonical_model_route)
            .and_then(|route| ladder.iter().position(|r| r == &route))
            .unwrap_or(task.escalation_index as usize);
        let next_idx = (cur_idx + 1).min(ladder.len() - 1);
        Some((ladder[next_idx].clone(), next_idx as u32))
    }

    fn model_ladder_rank(&self, route: &str) -> Option<usize> {
        let routing = self.store.load_routing().unwrap_or_default();
        let canonical = Self::canonical_model_route(route)?;
        routing
            .escalation_ladder
            .iter()
            .position(|r| r == &canonical)
    }

    fn task_error_key(task_id: &str, phase: TaskPhase) -> String {
        let tag = if phase == TaskPhase::Testing {
            "testing"
        } else {
            "dev"
        };
        format!("task:{task_id}:{tag}")
    }

    fn gate_error_key(project: &str, gate_id: &str) -> String {
        format!("gate:{project}:{gate_id}")
    }

    fn record_errored_model(&self, key: &str, model: Option<&str>) {
        let Some(m) = model.map(str::trim).filter(|s| !s.is_empty()) else {
            return;
        };
        if let Ok(mut map) = self.errored_models.lock() {
            map.entry(key.to_string())
                .or_default()
                .insert(m.to_string());
        }
    }

    fn clear_errored_models(&self, key: &str) {
        if let Ok(mut map) = self.errored_models.lock() {
            map.remove(key);
        }
    }

    fn get_errored_models(&self, key: &str) -> HashSet<String> {
        self.errored_models
            .lock()
            .ok()
            .and_then(|map| map.get(key).cloned())
            .unwrap_or_default()
    }

    fn is_quota_error_text(msg: &str) -> bool {
        let lower = msg.to_ascii_lowercase();
        lower.contains("quota")
            || lower.contains("resource_exhausted")
            || lower.contains("usage limit reached")
            || lower.contains("insufficient_balance")
            || lower.contains("insufficient balance")
            || lower.contains("rate_limit")
            || lower.contains("rate limit")
            || msg.contains("余额不足")
            || msg.contains("402")
    }

    /// Errors tied to the persisted session itself (missing bound cwd or poisoned tool_call history)
    /// that will always repeat if the same sessionId is reused.
    fn is_unrecoverable_session_error(msg: &str) -> bool {
        let lower = msg.to_ascii_lowercase();
        lower.contains("working-directory: directory does not exist")
            || lower.contains("thought_signature")
    }

    fn is_in_band_quota_or_error_reply(text: &str) -> bool {
        let trimmed = text.trim();
        if !trimmed.starts_with('⚠') {
            return false;
        }
        let lower = trimmed.to_ascii_lowercase();
        lower.contains("quota reached")
            || lower.contains("usage limit reached")
            || lower.contains("api error (")
            || lower.contains("resource_exhausted")
    }

    /// Pick the next untried model after a session error.
    /// Prefers strictly higher models first; on quota errors when no higher model is untried,
    /// falls back to the highest remaining untried model in `escalation_ladder` without ping-ponging.
    fn resolve_next_model_after_error(
        &self,
        current_model: Option<&str>,
        error_key: &str,
        allow_downgrade_fallback: bool,
    ) -> Option<(String, u32)> {
        let routing = self.store.load_routing().unwrap_or_default();
        let ladder = &routing.escalation_ladder;
        if ladder.is_empty() {
            return None;
        }
        let tried = self.get_errored_models(error_key);
        let cur = current_model.map(str::trim).filter(|s| !s.is_empty());
        let is_eligible =
            |candidate: &str| -> bool { cur != Some(candidate) && !tried.contains(candidate) };

        let start_idx = match cur.and_then(|c| ladder.iter().position(|r| r == c)) {
            Some(pos) => pos + 1,
            None => 0,
        };
        for (idx, candidate) in ladder.iter().enumerate().skip(start_idx) {
            if is_eligible(candidate) {
                return Some((candidate.clone(), idx as u32));
            }
        }
        if allow_downgrade_fallback {
            for (idx, candidate) in ladder.iter().enumerate().rev() {
                if is_eligible(candidate) {
                    return Some((candidate.clone(), idx as u32));
                }
            }
        }
        None
    }

    pub fn list_graphs(&self, project: Option<&str>) -> Result<Vec<ProjectGraph>> {
        let filter = match project.map(str::trim).filter(|s| !s.is_empty()) {
            Some(raw) => Some(self.resolve_path(raw)?.to_string_lossy().to_string()),
            None => None,
        };
        let graphs = self.store.list_graphs()?;
        Ok(graphs
            .into_iter()
            .filter(|g| filter.as_deref().is_none_or(|p| g.project == p))
            .collect())
    }

    pub async fn context_info(&self) -> Result<ContextInfo> {
        let raw = self.bridge.list_workspaces().await.unwrap_or_default();
        Ok(workspaces::build_context_info(
            &raw,
            self.store.state_dir(),
            &self.cfg.process_cwd,
        ))
    }

    pub fn list_tasks(
        &self,
        project: Option<&str>,
        status: Option<Status>,
        task_id: Option<&str>,
    ) -> Result<Vec<TaskRecord>> {
        let project_filter = match project.map(str::trim).filter(|s| !s.is_empty()) {
            Some(raw) => Some(self.resolve_path(raw)?.to_string_lossy().to_string()),
            None => None,
        };
        let id_filter = task_id.map(str::trim).filter(|s| !s.is_empty());
        let tasks = self.store.list_tasks()?;
        Ok(tasks
            .into_iter()
            .filter(|t| id_filter.is_none_or(|id| t.id == id))
            .filter(|t| {
                status.is_none_or(|s| match s {
                    Status::Waiting => t.is_waiting_reply(),
                    other => t.status == other,
                })
            })
            .filter(|t| {
                project_filter
                    .as_deref()
                    .is_none_or(|p| t.project == p || t.directory == p)
            })
            .collect())
    }

    // --- Two-Layer Manager Routing ---

    async fn ensure_manager_session(
        &self,
        scope: &str,
        cwd: &Path,
        preset: &str,
        seat_title: Option<String>,
    ) -> Result<ManagerEntry> {
        let _guard = self.console_locks.lock(scope).await;
        let console = self.store.load_console()?;
        let existing = if scope == "global" {
            console.global
        } else {
            console.projects.get(scope).cloned()
        };
        let manager_model = self.store.load_routing().ok().and_then(|r| r.manager_model);
        if let Some(entry) = existing {
            self.apply_manager_model(&entry.session_id, manager_model.as_deref())
                .await?;
            return Ok(entry);
        }
        let cwd_str = git::ensure_project_dir(cwd).await?;
        let created = self
            .bridge
            .create_session(CreateSessionRequest {
                cwd: cwd_str.clone(),
                agent_preset: preset.to_string(),
            })
            .await?;
        self.apply_manager_model(&created.session_id, manager_model.as_deref())
            .await?;
        let stamp = now_ms();
        let entry = ManagerEntry {
            session_id: created.session_id.clone(),
            cwd: cwd_str.clone(),
            preset: preset.to_string(),
            created_at: stamp,
            updated_at: stamp,
        };
        self.store.save_manager(scope, &entry)?;
        let _ = self
            .bridge
            .ensure_workspace_seat(EnsureWorkspaceSeatRequest {
                path: cwd_str,
                title: seat_title,
                session_ids: vec![created.session_id],
            })
            .await;
        Ok(entry)
    }

    pub async fn assign_to_console(
        &self,
        text: &str,
        project_hint: Option<&str>,
        source: Option<&str>,
        attachments: &[TaskAttachment],
    ) -> Result<ConsoleDispatchResult> {
        let trimmed = text.trim();
        if trimmed.is_empty() {
            return Err(OrchestratorError::new(
                ErrorCode::InvalidInput,
                "dispatch text is required",
            ));
        }
        let attachments = validate_task_attachments(attachments.to_vec())?;
        let hint = project_hint.map(str::trim).filter(|s| !s.is_empty());
        let src = source.map(str::trim).filter(|s| !s.is_empty());
        let console_dir = self.console_dir();
        let manager = self
            .ensure_manager_session(
                "global",
                &console_dir,
                GLOBAL_MANAGER_PRESET,
                Some("任务台·大管理器".into()),
            )
            .await?;
        let ctx = self.context_info().await?;
        let dispatch_id = if attachments.is_empty() {
            None
        } else {
            let id = format!("dsp-{}", uuid::Uuid::new_v4());
            let bundle = DispatchBundle {
                id: id.clone(),
                session_id: Some(manager.session_id.clone()),
                text_hash: sha256_hex(trimmed.as_bytes()),
                attachments: attachments.clone(),
                created_at: now_ms(),
            };
            self.store.insert_dispatch_bundle(&bundle)?;
            Some(id)
        };
        let brief = briefs::global_manager_brief(
            trimmed,
            hint,
            src,
            &ctx.workspaces,
            &attachments,
            dispatch_id.as_deref(),
        );
        let delivered = self
            .bridge
            .deliver_message(DeliverMessageRequest {
                session_id: manager.session_id.clone(),
                text: brief,
                source: MessageSourceKind::User,
                attachments,
            })
            .await?;
        Ok(ConsoleDispatchResult {
            manager_session_id: manager.session_id,
            delivered: delivered.transport,
            dispatch_id,
        })
    }

    pub async fn dispatch_to_project(
        &self,
        input: DispatchProjectInput,
        caller_session_id: Option<&str>,
    ) -> Result<ProjectDispatchResult> {
        let content = input.text.trim();
        if content.is_empty() {
            return Err(OrchestratorError::new(
                ErrorCode::InvalidInput,
                "task text is required",
            ));
        }
        let resolved = self.resolve_path(&input.project)?;
        let dir = git::ensure_project_dir(&resolved).await?;
        let project_root = git::git_root_of(Path::new(&dir)).await;
        let manager = self
            .ensure_manager_session(
                &project_root,
                Path::new(&project_root),
                PROJECT_MANAGER_PRESET,
                basename_of(&project_root),
            )
            .await?;

        let _dispatch_guard = self
            .console_locks
            .lock(&format!("dispatch:{project_root}"))
            .await;
        let global_sid = caller_session_id
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string)
            .or_else(|| {
                self.store
                    .load_console()
                    .ok()
                    .and_then(|c| c.global.map(|g| g.session_id))
            });

        let text_hash = sha256_hex(content.as_bytes());
        let mut attachments = validate_task_attachments(input.attachments)?;
        let mut attachment_warning: Option<String> = None;
        let explicit_dispatch_id = input
            .dispatch_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string);
        if let Some(raw_id) = explicit_dispatch_id.as_deref() {
            match self.store.take_dispatch_bundle(raw_id)? {
                Some(bundle) => {
                    let owner = bundle.session_id.as_deref();
                    let expected = caller_session_id
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .or(global_sid.as_deref());
                    if owner.is_some() && expected.is_some() && owner != expected {
                        let _ = self.store.insert_dispatch_bundle(&bundle);
                        return Err(OrchestratorError::new(
                            ErrorCode::Forbidden,
                            "dispatchId belongs to another session",
                        ));
                    }
                    attachments = merge_task_attachments(&attachments, &bundle.attachments)?;
                }
                None => {
                    attachment_warning = Some(format!(
                        "派发批次 `{raw_id}` 不存在或已被使用，附件未挂到任务卡片。"
                    ));
                }
            }
        } else if let Some(sid) = caller_session_id.map(str::trim).filter(|s| !s.is_empty()) {
            if let Some(bundle) = self.store.take_matching_dispatch_bundle(
                sid,
                &text_hash,
                now_ms() - DISPATCH_BUNDLE_FALLBACK_WINDOW_MS,
            )? {
                attachments = merge_task_attachments(&attachments, &bundle.attachments)?;
            } else if let Some(stale) = self.store.find_matching_dispatch_bundle(sid, &text_hash)? {
                attachment_warning = Some(format!(
                    "派发批次 `{}` 含 {} 个附件，但未传 dispatchId，附件未挂到任务卡片。",
                    stale.id,
                    stale.attachments.len()
                ));
            }
        }

        let existing = self.store.list_tasks()?.into_iter().find(|t| {
            matches!(t.status, Status::Queued | Status::Running | Status::Waiting)
                && t.project == project_root
                && t.content.trim() == content
        });

        let (task, reused) = if let Some(found) = existing {
            let updated = self.store.mutate_task(&found.id, |t| {
                if t.project_session_id.is_none() {
                    t.project_session_id = Some(manager.session_id.clone());
                }
                if t.global_session_id.is_none() {
                    t.global_session_id = global_sid.clone();
                }
                if !attachments.is_empty() {
                    t.attachments = merge_task_attachments(&t.attachments, &attachments)?;
                }
                Ok(())
            })?;
            (updated, true)
        } else {
            let stamp = now_ms();
            let title = input
                .title
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToString::to_string)
                .unwrap_or_else(|| auto_title(content));
            let fresh = TaskRecord {
                id: uuid::Uuid::new_v4().to_string(),
                title,
                content: content.to_string(),
                attachments: attachments.clone(),
                status: Status::Queued,
                project: project_root.clone(),
                directory: dir,
                run_mode: input.run_mode.unwrap_or_default(),
                worktree_branch: None,
                worktree_path: None,
                global_session_id: global_sid,
                project_session_id: Some(manager.session_id.clone()),
                exec_session_id: None,
                phase: TaskPhase::Dev,
                test_session_id: None,
                test_model: None,
                test_round: 0,
                test_nudge_count: 0,
                skip_test: false,
                pending_acceptance_feedback: None,
                source: input
                    .source
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(ToString::to_string),
                goal_id: None,
                batch: None,
                priority: None,
                order: 0,
                structure_review: Some(StructureReviewHold {
                    pending: true,
                    since: stamp,
                }),
                depends_on: Vec::new(),
                pause_reason: None,
                model: None,
                escalation_index: 0,
                model_history: Vec::new(),
                needs_review: input.needs_review.unwrap_or(false),
                acknowledged: false,
                auto_retries: 0,

                needs_attention: false,
                attention_reason: None,
                risk_notes: Vec::new(),
                assumptions: Vec::new(),
                next_retry_at: None,
                retry_budget_used: 0,
                questions: Vec::new(),
                report: None,
                reports: Vec::new(),
                created_at: stamp,
                updated_at: stamp,
                ..Default::default()
            };
            self.store.upsert_task(&fresh)?;
            self.sync_project_graph(&fresh.project).await;
            let synced = self.store.get_task(&fresh.id)?.unwrap_or(fresh);
            (synced, false)
        };

        let _ = self
            .bridge
            .ensure_workspace_seat(EnsureWorkspaceSeatRequest {
                path: project_root,
                title: basename_of(&task.project),
                session_ids: vec![manager.session_id.clone()],
            })
            .await;

        let brief = briefs::project_manager_brief(&task, reused);
        let delivered = self
            .bridge
            .deliver_message(DeliverMessageRequest {
                session_id: manager.session_id.clone(),
                text: brief,
                source: MessageSourceKind::TaskManager,
                attachments: task.attachments.clone(),
            })
            .await?;

        Ok(ProjectDispatchResult {
            task,
            manager_session_id: manager.session_id,
            delivered: delivered.transport,
            reused,
            attachment_warning,
        })
    }

    // --- Direct Task Creation & Execution ---

    /// 查询某任务上登记的附件（TS 读取路由据此校验归属）；不存在返回 None。
    pub fn attachment_ref(
        &self,
        task_id: &str,
        attachment_id: &str,
    ) -> Result<Option<TaskAttachment>> {
        let task_id = task_id.trim();
        let attachment_id = attachment_id.trim();
        if task_id.is_empty() || attachment_id.is_empty() {
            return Ok(None);
        }
        let Some(task) = self.store.get_task(task_id)? else {
            return Ok(None);
        };
        Ok(task
            .attachments
            .into_iter()
            .find(|item| item.attachment_id() == attachment_id))
    }

    pub async fn create_task(
        &self,
        input: CreateTaskInput,
        caller_session_id: Option<&str>,
    ) -> Result<TaskRecord> {
        let content = input.content.trim();
        if content.is_empty() {
            return Err(OrchestratorError::new(
                ErrorCode::InvalidInput,
                "task content is required",
            ));
        }
        let attachments = validate_task_attachments(input.attachments)?;
        let resolved = self.resolve_path(&input.project)?;
        let dir = git::ensure_project_dir(&resolved).await?;
        let project_root = git::git_root_of(Path::new(&dir)).await;
        let console = self.store.load_console().unwrap_or_default();
        let project_sid = console
            .projects
            .get(&project_root)
            .map(|m| m.session_id.clone())
            .or_else(|| {
                caller_session_id
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(ToString::to_string)
            });
        let global_sid = console.global.map(|g| g.session_id);
        let stamp = now_ms();
        let title = input
            .title
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string)
            .unwrap_or_else(|| auto_title(content));
        // Only an explicit model under AI auto-select is honored, and never one the host no longer
        // offers or one outside the configured escalation ladder.
        let routing = self.store.load_routing().unwrap_or_default();
        let model = match input
            .model
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            Some(raw) if routing.ai_auto_select => {
                Some(self.check_task_model_route(raw, &routing).await?)
            }
            Some(raw) => {
                eprintln!(
                    "[routing] ignoring per-task model {raw:?} on task_create because aiAutoSelect is off"
                );
                None
            }
            None => None,
        };
        let task = TaskRecord {
            id: uuid::Uuid::new_v4().to_string(),
            title,
            content: content.to_string(),
            attachments,
            status: Status::Queued,
            project: project_root,
            directory: dir,
            run_mode: input.run_mode.unwrap_or_default(),
            worktree_branch: None,
            worktree_path: None,
            global_session_id: global_sid,
            project_session_id: project_sid,
            exec_session_id: None,
            phase: TaskPhase::Dev,
            test_session_id: None,
            test_model: None,
            test_round: 0,
            test_nudge_count: 0,
            skip_test: input.skip_test.unwrap_or(false),
            pending_acceptance_feedback: None,
            source: input
                .source
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToString::to_string),
            goal_id: input.goal_id.and_then(trim_opt),
            batch: input.batch.and_then(trim_opt),
            priority: None,
            order: 0,
            structure_review: if input.skip_review.unwrap_or(false) {
                None
            } else {
                Some(StructureReviewHold {
                    pending: true,
                    since: stamp,
                })
            },
            depends_on: input.depends_on.into_iter().filter_map(trim_opt).collect(),
            pause_reason: None,
            model,
            escalation_index: 0,
            model_history: Vec::new(),
            needs_review: input.needs_review.unwrap_or(false),
            acknowledged: false,
            auto_retries: 0,
            needs_attention: false,
            attention_reason: None,
            risk_notes: Vec::new(),
            assumptions: Vec::new(),
            next_retry_at: None,
            retry_budget_used: 0,
            questions: Vec::new(),
            report: None,
            reports: Vec::new(),
            created_at: stamp,
            updated_at: stamp,
            ..Default::default()
        };
        self.store.upsert_task(&task)?;
        if input.start_now {
            match self.start_execution(&task.id, Some(task.run_mode)).await {
                Ok(started) => return Ok(started.task),
                Err(err) => {
                    let _ = self.store.delete_task(&task.id);
                    return Err(err);
                }
            }
        }
        self.sync_project_graph(&task.project).await;
        Ok(self.store.get_task(&task.id)?.unwrap_or(task))
    }

    pub async fn start_execution(
        &self,
        task_id: &str,
        run_mode_override: Option<RunMode>,
    ) -> Result<StartResult> {
        let mut res = {
            let _task_guard = self.task_locks.lock(task_id).await;
            self.start_execution_locked(task_id, run_mode_override)
                .await?
        };
        self.sync_project_graph(&res.task.project).await;
        if let Ok(Some(fresh)) = self.store.get_task(&res.task.id) {
            res.task = fresh;
        }
        Ok(res)
    }

    async fn start_execution_locked(
        &self,
        task_id: &str,
        run_mode_override: Option<RunMode>,
    ) -> Result<StartResult> {
        self.start_execution_inner_locked(task_id, run_mode_override, false, None, None)
            .await
    }

    async fn start_execution_inner_locked(
        &self,
        task_id: &str,
        run_mode_override: Option<RunMode>,
        force_new_session: bool,
        model_override: Option<(String, u32)>,
        handoff_note: Option<&str>,
    ) -> Result<StartResult> {
        let task = self.load_task(task_id)?;
        let dir_exists = Path::new(&task.directory).is_dir();
        if !force_new_session
            && dir_exists
            && let Some(existing_sid) = task.exec_session_id.clone()
        {
            let base_brief = briefs::execution_brief(&task, true);
            let brief = match handoff_note {
                Some(note) => format!("{note}\n\n{base_brief}"),
                None => base_brief,
            };
            let delivered = self
                .bridge
                .deliver_message(DeliverMessageRequest {
                    session_id: existing_sid.clone(),
                    text: brief,
                    source: MessageSourceKind::TaskManager,
                    attachments: task.attachments.clone(),
                })
                .await?;
            let updated = self.store.mutate_task(&task.id, |t| {
                t.status = Status::Running;
                t.clear_pause();
                t.acknowledged = false;
                t.title = strip_done_title_suffix(&t.title);
                Ok(())
            })?;
            self.clear_sidebar_shown(Some(&existing_sid));
            return Ok(StartResult {
                task: updated,
                session_id: existing_sid,
                delivered: delivered.transport,
                reused: true,
            });
        }

        let run_mode = run_mode_override.unwrap_or(task.run_mode);
        let mut created_worktree: Option<(PathBuf, PathBuf, String)> = None;
        let (exec_dir, wt_branch, wt_path) = match run_mode {
            RunMode::Cwd => {
                let target_dir = if Path::new(&task.directory).is_dir() {
                    Path::new(&task.directory)
                } else {
                    Path::new(&task.project)
                };
                let dir = git::ensure_project_dir(target_dir).await?;
                (
                    dir,
                    task.worktree_branch.clone(),
                    task.worktree_path.clone(),
                )
            }
            RunMode::Worktree => {
                if let Some(existing_wt) = task.worktree_path.as_deref()
                    && Path::new(existing_wt).is_dir()
                {
                    (
                        existing_wt.to_string(),
                        task.worktree_branch.clone(),
                        task.worktree_path.clone(),
                    )
                } else {
                    let _wt_guard = self.worktree_lock.lock().await;
                    let short = short_task_id(&task.id);
                    let branch = format!("task/{short}");
                    let wt_dir = self.store.state_dir().join("worktrees").join(&short);
                    let repo_root = PathBuf::from(&task.project);
                    git::create_worktree(&repo_root, &wt_dir, &branch).await?;
                    let wt_str = wt_dir.to_string_lossy().to_string();
                    created_worktree = Some((repo_root, wt_dir, branch.clone()));
                    (wt_str.clone(), Some(branch), Some(wt_str))
                }
            }
        };

        let (chosen_model, chosen_idx) = match model_override {
            Some((m, idx)) => (Some(m), idx),
            None => match self.resolve_initial_model(&task) {
                Ok(pair) => pair,
                Err(err) => {
                    self.rollback_worktree(created_worktree).await;
                    return Err(err);
                }
            },
        };

        let created = match self.create_exec_session(&exec_dir).await {
            Ok(resp) => resp,
            Err(err) => {
                self.rollback_worktree(created_worktree).await;
                return Err(err);
            }
        };
        let model_reason = match chosen_model.as_deref() {
            Some(route) => match self
                .apply_session_model(&created.session_id, route, DispatchScope::Exec)
                .await
            {
                Ok(()) => "首次执行".to_string(),
                Err(err) => {
                    self.rollback_worktree(created_worktree).await;
                    eprintln!(
                        "[routing] task {} start aborted: model {route} could not be applied: {}",
                        task.id, err.message
                    );
                    return Err(err);
                }
            },
            None => "首次执行".to_string(),
        };

        let mut prospective = task.clone();
        prospective.run_mode = run_mode;
        prospective.directory = exec_dir.clone();
        prospective.worktree_branch = wt_branch.clone();
        prospective.worktree_path = wt_path.clone();
        prospective.exec_session_id = Some(created.session_id.clone());
        prospective.model = chosen_model.clone();
        let base_brief = briefs::execution_brief(
            &prospective,
            task.status == Status::Failed || force_new_session || !dir_exists,
        );
        let effective_handoff = handoff_note.or_else(|| {
            if !dir_exists && task.exec_session_id.is_some() {
                Some("【工作目录已重建交接】原任务工作目录已不存在（历史 worktree 已清理），已重新准备干净目录并新开会话接力。请先核查仓库现状与已有提交，避免重复劳动，接着完成剩余工作并提交正式汇报。")
            } else {
                None
            }
        });
        let brief = match effective_handoff {
            Some(note) => format!("{note}\n\n{base_brief}"),
            None => base_brief,
        };

        let delivered = match self
            .bridge
            .deliver_message(DeliverMessageRequest {
                session_id: created.session_id.clone(),
                text: brief,
                source: MessageSourceKind::TaskManager,
                attachments: prospective.attachments.clone(),
            })
            .await
        {
            Ok(resp) => resp,
            Err(err) => {
                self.rollback_worktree(created_worktree).await;
                return Err(err);
            }
        };

        let session_id = created.session_id;
        let updated = self.store.mutate_task(&task.id, |t| {
            t.status = Status::Running;
            t.phase = TaskPhase::Dev;
            t.clear_pause();
            t.run_mode = run_mode;
            t.directory = exec_dir;
            t.worktree_branch = wt_branch;
            t.worktree_path = wt_path;
            t.exec_session_id = Some(session_id.clone());
            if !dir_exists {
                t.test_session_id = None;
            }
            t.escalation_index = chosen_idx;
            if let Some(ref m) = chosen_model {
                t.model = Some(m.clone());
                if force_new_session {
                    t.model_history.push(ModelAttempt {
                        model: m.clone(),
                        reason: handoff_note
                            .unwrap_or("异常重试超限，升级模型新开会话")
                            .chars()
                            .take(160)
                            .collect(),
                        at: now_ms(),
                    });
                } else if t.model_history.is_empty() {
                    t.model_history.push(ModelAttempt {
                        model: m.clone(),
                        reason: model_reason.clone(),
                        at: now_ms(),
                    });
                }
            }
            if force_new_session {
                t.auto_retries = 0;
            }
            t.acknowledged = false;
            Ok(())
        })?;

        let _ = self
            .bridge
            .ensure_workspace_seat(EnsureWorkspaceSeatRequest {
                path: updated.project.clone(),
                title: basename_of(&updated.project),
                session_ids: vec![session_id.clone()],
            })
            .await;

        Ok(StartResult {
            task: updated,
            session_id,
            delivered: delivered.transport,
            reused: false,
        })
    }

    async fn create_exec_session(&self, exec_dir: &str) -> Result<CreateSessionResponse> {
        match self
            .bridge
            .create_session(CreateSessionRequest {
                cwd: exec_dir.to_string(),
                agent_preset: EXEC_PRESET.to_string(),
            })
            .await
        {
            Ok(resp) => Ok(resp),
            Err(err) if should_fallback_exec_preset(&err) => {
                self.bridge
                    .create_session(CreateSessionRequest {
                        cwd: exec_dir.to_string(),
                        agent_preset: "all".to_string(),
                    })
                    .await
            }
            Err(err) => Err(err),
        }
    }

    async fn rollback_worktree(&self, created: Option<(PathBuf, PathBuf, String)>) {
        if let Some((repo_root, wt_dir, branch)) = created {
            let _wt_guard = self.worktree_lock.lock().await;
            git::remove_worktree(&repo_root, &wt_dir, Some(&branch)).await;
        }
    }

    // --- Questions, Reports, Status ---

    pub async fn add_question(
        &self,
        task_id: &str,
        text: &str,
        recommendation: Option<&str>,
        blocking: bool,
    ) -> Result<(TaskRecord, TaskQuestion)> {
        self.add_question_full(
            task_id,
            QuestionInput {
                text: text.to_string(),
                recommendation: recommendation.map(ToString::to_string),
                blocking,
                safety: None,
                default_answer: None,
                options: Vec::new(),
            },
        )
        .await
    }

    /// 登记问题；按自治等级与安全门自动决策：
    /// - 安全门（不可逆/数据删除/凭据/生产/对外/金钱/系统）：永不自动答复，标 needsAttention 等人工。
    /// - 显式默认（recommendation > defaultAnswer > options[isDefault]）：L2+ 立即 auto 答复；L1 排期 timeout-default。
    /// - 无显式默认：L2+ 采用保守默认并记假设；L1 排期超时默认；L0 只登记等人工。
    pub async fn add_question_full(
        &self,
        task_id: &str,
        input: QuestionInput,
    ) -> Result<(TaskRecord, TaskQuestion)> {
        let trimmed = input.text.trim();
        if trimmed.is_empty() {
            return Err(OrchestratorError::new(
                ErrorCode::InvalidInput,
                "question text is required",
            ));
        }
        let rec = input
            .recommendation
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string);
        let autonomy = self.autonomy();
        let now = now_ms();
        let safety = autonomy.safety_category(input.safety.as_deref(), trimmed);
        let _task_guard = self.task_locks.lock(task_id).await;
        let task = self.load_task(task_id)?;
        let mut question = TaskQuestion {
            id: format!("q-{}", short_task_id(&uuid::Uuid::new_v4().to_string())),
            text: trimmed.to_string(),
            recommendation: rec,
            blocking: input.blocking,
            at: now,
            answer: None,
            safety: safety.clone(),
            default_answer: input
                .default_answer
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty()),
            options: input.options,
            deadline_at: None,
        };
        let mut decision: Option<AutoDecision> = None;
        let mut assumption: Option<String> = None;
        if let Some(cat) = safety.as_deref() {
            decision = Some(
                AutoDecision::autonomy(
                    "question-safety-gate",
                    "system",
                    format!("问题 {} 命中安全门（{cat}），等待人工确认：{trimmed}", question.id),
                    now,
                )
                .for_project(task.project.clone())
                .for_task(task.id.clone()),
            );
        } else if let Some(explicit) = question.explicit_default().map(str::to_string) {
            let source = if question
                .recommendation
                .as_deref()
                .map(str::trim)
                .is_some_and(|s| !s.is_empty())
            {
                AnswerSource::Recommendation
            } else {
                AnswerSource::Default
            };
            if autonomy.level.auto_defaults() {
                question.answer = Some(QuestionAnswer::auto(explicit.clone(), now, source));
                assumption = Some(format!("问题「{trimmed}」按{}({})自动采用：{explicit}", if source == AnswerSource::Recommendation { "推荐" } else { "默认" }, source.as_str()));
                decision = Some(
                    AutoDecision::autonomy(
                        "question-auto-answer",
                        source.as_str(),
                        format!("问题 {} 自动采用显式默认：{explicit}", question.id),
                        now,
                    )
                    .for_project(task.project.clone())
                    .for_task(task.id.clone()),
                );
            } else if autonomy.level.accepts_timeout_defaults() {
                let deadline = now + autonomy.question_grace_ms.max(0);
                question.deadline_at = Some(deadline);
                decision = Some(
                    AutoDecision::autonomy(
                        "question-default-scheduled",
                        "timeout-default",
                        format!("问题 {} 将在 {deadline} 超时后按默认执行：{explicit}", question.id),
                        now,
                    )
                    .for_project(task.project.clone())
                    .for_task(task.id.clone()),
                );
            }
        } else if autonomy.level.auto_defaults() {
            let fallback = "按最保守的最小改动方案继续，不改动现有数据与配置".to_string();
            question.answer = Some(QuestionAnswer::auto(fallback.clone(), now, AnswerSource::Default));
            assumption = Some(format!("问题「{trimmed}」无显式默认，按保守默认自动推进：{fallback}"));
            decision = Some(
                AutoDecision::autonomy(
                    "question-auto-answer",
                    "default",
                    format!("问题 {} 无显式默认，采用保守默认：{fallback}", question.id),
                    now,
                )
                .for_project(task.project.clone())
                .for_task(task.id.clone()),
            );
        } else if autonomy.level.accepts_timeout_defaults() {
            let deadline = now + autonomy.question_grace_ms.max(0);
            question.deadline_at = Some(deadline);
            decision = Some(
                AutoDecision::autonomy(
                    "question-default-scheduled",
                    "timeout-default",
                    format!("问题 {} 无显式默认，将在 {deadline} 超时后按保守默认执行", question.id),
                    now,
                )
                .for_project(task.project.clone())
                .for_task(task.id.clone()),
            );
        }
        let open = question.answer.is_none();
        let qid = question.id.clone();
        let q_clone = question.clone();
        let blocking = question.blocking;
        let safety_cat = safety.clone();
        let updated = self.store.mutate_task(task_id.trim(), |t| {
            t.questions.push(q_clone);
            if let Some(note) = assumption {
                t.push_assumption(note);
            }
            if let Some(cat) = safety_cat.as_deref() {
                t.mark_attention(format!("安全门（{cat}）：{trimmed}"));
            }
            if open {
                t.status = Status::Waiting;
                if blocking {
                    t.pause_reason = Some(trimmed.to_string());
                }
            }
            Ok(())
        })?;
        if let Some(d) = decision {
            self.record_decision(d);
        }
        let final_q = updated
            .questions
            .iter()
            .find(|q| q.id == qid)
            .cloned()
            .unwrap_or(question);
        if let Some(ans) = final_q.answer.as_ref()
            && ans.source.is_auto()
        {
            let brief = briefs::auto_answer_brief(&updated, &final_q, ans);
            for target in [
                updated.exec_session_id.as_deref(),
                updated.project_session_id.as_deref(),
                updated.global_session_id.as_deref(),
            ]
            .into_iter()
            .flatten()
            {
                if self
                    .bridge
                    .deliver_message(DeliverMessageRequest {
                        session_id: target.to_string(),
                        text: brief.clone(),
                        source: MessageSourceKind::TaskManager,
                        attachments: Vec::new(),
                    })
                    .await
                    .is_ok()
                {
                    break;
                }
            }
        }
        let _ = self.notify_tick().await;
        Ok((updated, final_q))
    }

    pub async fn answer_question(
        &self,
        task_id: &str,
        question_id: &str,
        text: &str,
    ) -> Result<AnswerResult> {
        self.answer_question_with_source(task_id, question_id, text, AnswerSource::User)
            .await
    }

    /// 答复问题：`source` 区分人工答复与超时/自动默认（后者写审计并允许人工覆盖）。
    async fn answer_question_with_source(
        &self,
        task_id: &str,
        question_id: &str,
        text: &str,
        source: AnswerSource,
    ) -> Result<AnswerResult> {
        let qid = question_id.trim();
        let answer_text = text.trim();
        if qid.is_empty() || answer_text.is_empty() {
            return Err(OrchestratorError::new(
                ErrorCode::InvalidInput,
                "questionId and answer text are required",
            ));
        }
        let (updated, delivered, reopened_from_done) = {
            let _task_guard = self.task_locks.lock(task_id).await;
            let mut answered_question: Option<TaskQuestion> = None;
            let mut reopened_from_done = false;
            let mut overrode_auto = false;
            let updated = self.store.mutate_task(task_id.trim(), |t| {
                let q = t
                    .questions
                    .iter_mut()
                    .find(|q| q.id == qid)
                    .ok_or_else(|| {
                        OrchestratorError::new(
                            ErrorCode::QuestionNotFound,
                            format!("question {qid} not found"),
                        )
                    })?;
                // 自动决策的答案可被用户覆盖（记下被覆盖来源）；真人答案不可重复作答。
                let overridden = q.answer.as_ref().map(|a| a.source);
                match overridden {
                    Some(src) if src.is_auto() && !source.is_auto() => {
                        overrode_auto = true;
                        q.answer = Some(QuestionAnswer {
                            text: answer_text.to_string(),
                            at: now_ms(),
                            source,
                            overridden_from: Some(src),
                        });
                    }
                    Some(_) => {
                        return Err(OrchestratorError::new(
                            ErrorCode::AlreadyAnswered,
                            format!("question {qid} is already answered"),
                        ));
                    }
                    None => {
                        q.answer = Some(QuestionAnswer {
                            text: answer_text.to_string(),
                            at: now_ms(),
                            source,
                            overridden_from: None,
                        });
                    }
                }
                let answered_safety = q.safety.is_some();
                answered_question = Some(q.clone());
                if answered_safety {
                    t.clear_attention();
                }
                let was_done = t.status == Status::Done;
                if !t.has_open_questions() {
                    if t.exec_session_id.is_some() {
                        if matches!(
                            t.status,
                            Status::Waiting
                                | Status::Done
                                | Status::Failed
                                | Status::Paused
                                | Status::Queued
                        ) {
                            t.status = Status::Running;
                            t.clear_pause();
                            t.test_nudge_count = 0;
                            t.acknowledged = false;
                            t.title = strip_done_title_suffix(&t.title);
                            reopened_from_done = was_done;
                        }
                    } else if t.status == Status::Waiting {
                        t.clear_pause();
                        t.status = Status::Queued;
                        t.title = strip_done_title_suffix(&t.title);
                    }
                } else if was_done {
                    t.status = Status::Waiting;
                    t.acknowledged = false;
                    t.title = strip_done_title_suffix(&t.title);
                    reopened_from_done = true;
                }
                Ok(())
            })?;

            if updated.status == Status::Running || reopened_from_done {
                self.clear_sidebar_shown(updated.exec_session_id.as_deref());
            }

            let Some(answered) = answered_question.as_ref() else {
                return Err(OrchestratorError::new(
                    ErrorCode::InternalError,
                    "answered question missing after mutation",
                ));
            };
            if overrode_auto {
                self.record_decision(
                    AutoDecision::autonomy(
                        "question-user-override",
                        "user",
                        format!("用户覆盖问题 {} 的自动答案：{answer_text}", answered.id),
                        now_ms(),
                    )
                    .for_project(updated.project.clone())
                    .for_task(updated.id.clone()),
                );
            } else if source.is_auto() {
                self.record_decision(
                    AutoDecision::autonomy(
                        "question-timeout-default",
                        source.as_str(),
                        format!("问题 {} 超时按默认答复：{answer_text}", answered.id),
                        now_ms(),
                    )
                    .for_project(updated.project.clone())
                    .for_task(updated.id.clone()),
                );
            }
            let brief = if source.is_auto() {
                match answered.answer.as_ref() {
                    Some(ans) => briefs::auto_answer_brief(&updated, answered, ans),
                    None => briefs::question_answer_brief(&updated, answered, answer_text),
                }
            } else {
                briefs::question_answer_brief(&updated, answered, answer_text)
            };
            let mut final_updated = updated.clone();
            let mut delivered = "none".to_string();
            let mut switched_test_session = false;
            if let Ok(Some(switched)) = self
                .switch_test_session_if_quota_locked(&updated, "人工回复配额切换", Some(&brief))
                .await
            {
                final_updated = switched;
                delivered = "new-session".to_string();
                switched_test_session = true;
            }
            if !switched_test_session {
                let primary_sid = if updated.phase == TaskPhase::Testing {
                    updated
                        .test_session_id
                        .as_deref()
                        .or(updated.exec_session_id.as_deref())
                } else {
                    updated.exec_session_id.as_deref()
                };
                let targets = [
                    primary_sid,
                    updated.exec_session_id.as_deref(),
                    updated.project_session_id.as_deref(),
                    updated.global_session_id.as_deref(),
                ];
                for target in targets.into_iter().flatten() {
                    if let Ok(resp) = self
                        .bridge
                        .deliver_message(DeliverMessageRequest {
                            session_id: target.to_string(),
                            text: brief.clone(),
                            source: if source.is_auto() {
                                MessageSourceKind::TaskManager
                            } else {
                                MessageSourceKind::User
                            },
                            attachments: Vec::new(),
                        })
                        .await
                    {
                        delivered = resp.transport.as_str().to_string();
                        break;
                    }
                }
            }
            (final_updated, delivered, reopened_from_done)
        };

        if reopened_from_done && let Some(gid) = updated.goal_id.as_deref() {
            self.clear_goal_acceptance(&updated.project, gid).await;
        }

        let _ = self.notify_tick().await;
        Ok(AnswerResult {
            task: updated,
            delivered,
        })
    }

    /// Launch (first time) or wake (subsequent rounds) the per-task independent Test Session.
    /// Caller must hold `task_locks` for `task_id`.
    async fn launch_or_wake_test_session_locked(
        &self,
        task_id: &str,
        dev_report: Option<&TaskReport>,
        acceptance_feedback: Option<&str>,
    ) -> Result<TaskRecord> {
        self.launch_or_wake_test_session_inner_locked(
            task_id,
            dev_report,
            acceptance_feedback,
            false,
            None,
            None,
        )
        .await
    }

    async fn launch_or_wake_test_session_inner_locked(
        &self,
        task_id: &str,
        dev_report: Option<&TaskReport>,
        acceptance_feedback: Option<&str>,
        force_new_session: bool,
        model_override: Option<String>,
        handoff_note: Option<&str>,
    ) -> Result<TaskRecord> {
        let task = self.load_task(task_id)?;
        let resolved_model = self.resolve_test_model(&task)?;
        let test_model = match model_override {
            Some(m) => match Self::canonical_model_route(&m) {
                Some(route) if self.model_ladder_rank(&route).is_some() => route,
                _ => {
                    eprintln!(
                        "[routing] ignoring test model override {m:?} outside escalationLadder; using {resolved_model}"
                    );
                    resolved_model
                }
            },
            None => {
                let cur = task
                    .test_model
                    .as_deref()
                    .and_then(Self::canonical_model_route);
                match cur {
                    Some(cur)
                        if self.model_ladder_rank(&cur)
                            > self.model_ladder_rank(&resolved_model) =>
                    {
                        cur
                    }
                    _ => resolved_model,
                }
            }
        };
        let mut work_dir = task.directory.clone();
        let dir_exists = Path::new(&work_dir).is_dir();
        if !dir_exists {
            if task.run_mode == RunMode::Worktree {
                let _wt_guard = self.worktree_lock.lock().await;
                let short = short_task_id(&task.id);
                let branch = format!("task/{short}");
                let wt_dir = self.store.state_dir().join("worktrees").join(&short);
                let repo_root = PathBuf::from(&task.project);
                git::create_worktree(&repo_root, &wt_dir, &branch).await?;
                work_dir = wt_dir.to_string_lossy().to_string();
                let _ = self.store.mutate_task(&task.id, |t| {
                    t.directory = work_dir.clone();
                    t.worktree_branch = Some(branch.clone());
                    t.worktree_path = Some(work_dir.clone());
                    Ok(())
                });
            } else {
                work_dir = git::ensure_project_dir(Path::new(&task.project)).await?;
                let _ = self.store.mutate_task(&task.id, |t| {
                    t.directory = work_dir.clone();
                    Ok(())
                });
            }
        }
        let diff = git::diff_summary(Path::new(&work_dir)).await;
        let effective_force_new = force_new_session || !dir_exists;
        let is_followup = !effective_force_new && task.test_session_id.is_some();
        let test_sid = if effective_force_new {
            self.create_exec_session(&work_dir).await?.session_id
        } else {
            match task.test_session_id.clone() {
                Some(existing) => existing,
                None => self.create_exec_session(&work_dir).await?.session_id,
            }
        };
        if let Err(err) = self
            .apply_session_model(&test_sid, &test_model, DispatchScope::Exec)
            .await
        {
            eprintln!(
                "[routing] test session {test_sid} model {test_model} could not be applied: {}",
                err.message
            );
            return Err(err);
        }
        let mut prospective = task.clone();
        prospective.test_session_id = Some(test_sid.clone());
        prospective.test_model = Some(test_model.clone());
        let base_brief = briefs::test_session_brief(
            &prospective,
            dev_report,
            diff.as_deref(),
            is_followup,
            acceptance_feedback,
        );
        let brief = match handoff_note {
            Some(note) => format!("{note}\n\n{base_brief}"),
            None => base_brief,
        };
        self.bridge
            .deliver_message(DeliverMessageRequest {
                session_id: test_sid.clone(),
                text: brief,
                source: MessageSourceKind::TaskManager,
                attachments: prospective.attachments.clone(),
            })
            .await?;
        let fb_owned = acceptance_feedback
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string);
        let updated = self.store.mutate_task(task_id, |t| {
            t.status = Status::Running;
            t.phase = TaskPhase::Testing;
            t.test_session_id = Some(test_sid.clone());
            t.test_model = Some(test_model.clone());
            t.test_nudge_count = 0;
            if force_new_session {
                t.auto_retries = 0;
            }
            t.clear_pause();
            t.acknowledged = false;
            t.pending_acceptance_feedback = fb_owned.clone();
            t.title = strip_done_title_suffix(&t.title);
            Ok(())
        })?;
        let _ = self
            .bridge
            .ensure_workspace_seat(EnsureWorkspaceSeatRequest {
                path: updated.project.clone(),
                title: basename_of(&updated.project),
                session_ids: vec![test_sid.clone()],
            })
            .await;
        self.clear_sidebar_shown(Some(&test_sid));
        Ok(updated)
    }

    /// If a Testing task paused/stopped due to quota exhaustion on `test_model`, switch to
    /// the next untried model in `escalation_ladder` in a brand-new session. Caller holds `task_locks`.
    async fn switch_test_session_if_quota_locked(
        &self,
        task: &TaskRecord,
        reason_prefix: &str,
        extra_brief: Option<&str>,
    ) -> Result<Option<TaskRecord>> {
        if task.phase != TaskPhase::Testing {
            return Ok(None);
        }
        let quota_hit = task.report.as_ref().is_some_and(|r| {
            Self::is_in_band_quota_or_error_reply(&r.text) || Self::is_quota_error_text(&r.text)
        }) || task
            .test_session_id
            .as_deref()
            .and_then(|s| self.peek_session_error(s))
            .is_some_and(|(_, m)| Self::is_quota_error_text(&m));
        if !quota_hit {
            return Ok(None);
        }
        let phase_key = Self::task_error_key(&task.id, TaskPhase::Testing);
        self.record_errored_model(&phase_key, task.test_model.as_deref());
        let Some((next_model, _)) =
            self.resolve_next_model_after_error(task.test_model.as_deref(), &phase_key, true)
        else {
            return Ok(None);
        };
        if let Some(old_sid) = task.test_session_id.as_deref() {
            self.clear_session_error(old_sid);
        }
        let mut handoff = format!(
            "【{reason_prefix}】原测试模型已达配额上限，已切换至 `{next_model}` 新开测试会话接力。"
        );
        if let Some(extra) = extra_brief.map(str::trim).filter(|s| !s.is_empty()) {
            handoff.push_str("\n\n");
            handoff.push_str(extra);
        }
        let switched = self
            .launch_or_wake_test_session_inner_locked(
                &task.id,
                task.report.as_ref(),
                task.pending_acceptance_feedback.as_deref(),
                true,
                Some(next_model),
                Some(&handoff),
            )
            .await?;
        Ok(Some(switched))
    }

    pub async fn submit_report(
        &self,
        task_id: &str,
        status: Status,
        text: &str,
        evidence: Option<Vec<String>>,
        verdict: Option<&str>,
        caller_session_id: Option<&str>,
    ) -> Result<ReportResult> {
        if !matches!(status, Status::Done | Status::Failed) {
            return Err(OrchestratorError::new(
                ErrorCode::InvalidInput,
                "report status must be done or failed",
            ));
        }
        let trimmed = text.trim();
        if trimmed.is_empty() {
            return Err(OrchestratorError::new(
                ErrorCode::InvalidInput,
                "report text is required",
            ));
        }
        let cleaned_evidence = evidence.and_then(|items| {
            let kept: Vec<String> = items
                .into_iter()
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .collect();
            if kept.is_empty() { None } else { Some(kept) }
        });
        let tid = task_id.trim();
        let caller = caller_session_id.map(str::trim).filter(|s| !s.is_empty());
        let norm_verdict = verdict.map(str::trim).filter(|s| !s.is_empty());

        enum PostAction {
            None,
            Finished {
                project: String,
                goal_id: Option<String>,
                report: TaskReport,
            },
            Failed {
                report: TaskReport,
            },
        }

        let (updated, post, summary) = {
            let _task_guard = self.task_locks.lock(tid).await;
            let existing = self.load_task(tid)?;
            let is_test_caller = caller.is_some() && existing.test_session_id.as_deref() == caller;

            if is_test_caller {
                let v = match norm_verdict {
                    Some("pass") => "pass",
                    Some("reject") => "reject",
                    _ => {
                        return Err(OrchestratorError::new(
                            ErrorCode::InvalidInput,
                            "测试会话调用 task_report 必须传入 verdict: \"pass\" 或 \"reject\"",
                        ));
                    }
                };
                let report = TaskReport {
                    text: trimmed.to_string(),
                    at: now_ms(),
                    evidence: cleaned_evidence,
                    status: Some(
                        if v == "pass" {
                            "test-pass"
                        } else {
                            "test-reject"
                        }
                        .to_string(),
                    ),
                };
                if v == "pass" {
                    let report_clone = report.clone();
                    let updated = self.store.mutate_task(tid, |t| {
                        t.push_report(report_clone);
                        t.status = Status::Done;
                        t.phase = TaskPhase::Done;
                        if t.worktree_branch.is_some() {
                            t.verified_unmerged = true;
                            t.workflow_stage =
                                Some(crate::models::TaskWorkflowStage::VerifiedUnmerged);
                        } else {
                            t.workflow_stage =
                                Some(crate::models::TaskWorkflowStage::WaitingHumanAcceptance);
                        }
                        t.test_nudge_count = 0;
                        t.pending_acceptance_feedback = None;
                        t.clear_pause();
                        t.acknowledged = false;
                        t.title = strip_done_title_suffix(&t.title);
                        Ok(())
                    })?;
                    let msg = format!(
                        "测试会话裁决通过，任务 {} 已完成并将放行下游与验收检查。",
                        updated.id
                    );
                    let post = PostAction::Finished {
                        project: updated.project.clone(),
                        goal_id: updated.goal_id.clone(),
                        report,
                    };
                    (updated, post, Some(msg))
                } else if existing.test_round >= MAX_TEST_ROUNDS
                    && self.autonomy().level != AutonomyLevel::L0
                {
                    let risk_note = format!(
                        "开发↔测试往返达到熔断上限（{} 轮），测试第 {} 次打回仍有未收敛意见：{}",
                        MAX_TEST_ROUNDS,
                        existing.test_round + 1,
                        trimmed.chars().take(400).collect::<String>()
                    );
                    let attention = format!(
                        "开发↔测试往返达到熔断上限（{} 轮），测试意见未收敛，已按风险标记完成任务并放行下游与验收",
                        MAX_TEST_ROUNDS
                    );
                    let report_clone = report.clone();
                    let updated = self.store.mutate_task(tid, |t| {
                        t.push_report(report_clone);
                        t.status = Status::Done;
                        t.phase = TaskPhase::Done;
                        t.test_nudge_count = 0;
                        t.pending_acceptance_feedback = None;
                        t.pause_reason = None;
                        t.mark_attention(attention.clone());
                        t.push_risk_note(risk_note.clone());
                        t.acknowledged = !t.needs_review;
                        t.title = strip_done_title_suffix(&t.title);
                        Ok(())
                    })?;
                    self.record_decision(
                        AutoDecision::autonomy(
                            "test-circuit-breaker-risk-continue",
                            "auto-risk",
                            format!(
                                "任务 {} 触发开发↔测试熔断上限（{} 轮），按风险标记完成并放行下游与验收：{risk_note}",
                                updated.id, MAX_TEST_ROUNDS
                            ),
                            now_ms(),
                        )
                        .for_project(existing.project.clone())
                        .for_task(existing.id.clone()),
                    );
                    let post = PostAction::Finished {
                        project: updated.project.clone(),
                        goal_id: updated.goal_id.clone(),
                        report,
                    };
                    let msg = format!("测试打回触发熔断上限（{} 轮），测试意见未收敛，任务 {} 已按风险标记完成并放行下游与验收（needsAttention）。", MAX_TEST_ROUNDS, updated.id);
                    (updated, post, Some(msg))
                } else if existing.test_round >= MAX_TEST_ROUNDS {
                    // L0 严格回退：保留旧的 Paused + 阻塞问题行为。
                    let reason = format!(
                        "开发↔测试往返达到熔断上限（{} 轮），测试仍发现问题，已暂停等待人工处理。",
                        MAX_TEST_ROUNDS
                    );
                    let q_text = format!(
                        "[开发↔测试熔断] 测试第 {} 次打回仍未收敛：\n{}",
                        existing.test_round + 1,
                        trimmed
                    );
                    let report_clone = report.clone();
                    let updated = self.store.mutate_task(tid, |t| {
                        t.push_report(report_clone);
                        t.mark_paused(reason.clone(), PauseSource::Engine);
                        t.phase = TaskPhase::Testing;
                        t.test_nudge_count = 0;
                        t.pending_acceptance_feedback = None;
                        t.acknowledged = false;
                        t.questions.push(TaskQuestion {
                            id: uuid::Uuid::new_v4().to_string(),
                            text: q_text,
                            recommendation: Some(
                                "查看测试打回问题后，点击「继续再跑 1 轮」或「跳过测试直接放行」"
                                    .into(),
                            ),
                            blocking: true,
                            at: now_ms(),
                            answer: None,

                            safety: None,
                            default_answer: None,
                            options: Vec::new(),
                            deadline_at: None,
                        });
                        Ok(())
                    })?;
                    notify_user_auto_paused(&updated);
                    let msg = format!(
                        "测试打回触发熔断上限（{} 轮），任务 {} 已暂停并挂阻塞问题等待人工介入。",
                        MAX_TEST_ROUNDS, updated.id
                    );
                    (updated, PostAction::None, Some(msg))
                } else {
                    let next_round = existing.test_round + 1;
                    // Round 1 keeps Dev's original model; repeat rejections escalate along ladder.
                    let escalated = if next_round >= 2 {
                        self.resolve_next_escalated_model(&existing, None)
                    } else {
                        None
                    };
                    let escalated_route = escalated.as_ref().map(|(m, _)| m.clone());
                    let next_idx = escalated
                        .as_ref()
                        .map(|(_, i)| *i)
                        .unwrap_or(existing.escalation_index);
                    let brief = briefs::test_rejection_to_dev_brief(
                        &existing,
                        &report,
                        next_round,
                        MAX_TEST_ROUNDS,
                        escalated_route.as_deref(),
                    );
                    let dev_sid = match existing.exec_session_id.clone() {
                        Some(sid) => sid,
                        None => {
                            self.create_exec_session(&existing.directory)
                                .await?
                                .session_id
                        }
                    };
                    if let Some(route) = escalated_route.as_deref()
                        && let Err(err) = self
                            .apply_session_model(&dev_sid, route, DispatchScope::Exec)
                            .await
                    {
                        eprintln!(
                            "[routing] dev session {dev_sid} escalation model {route} could not be applied: {}",
                            err.message
                        );
                        return Err(err);
                    }
                    self.bridge
                        .deliver_message(DeliverMessageRequest {
                            session_id: dev_sid.clone(),
                            text: brief,
                            source: MessageSourceKind::TaskManager,
                            attachments: Vec::new(),
                        })
                        .await?;
                    let report_clone = report.clone();
                    let updated = self.store.mutate_task(tid, |t| {
                        t.push_report(report_clone);
                        t.status = Status::Running;
                        t.phase = TaskPhase::Dev;
                        t.exec_session_id = Some(dev_sid.clone());
                        t.test_round = next_round;
                        t.test_nudge_count = 0;
                        t.pending_acceptance_feedback = None;
                        t.clear_pause();
                        t.acknowledged = false;
                        t.escalation_index = next_idx;
                        if let Some(ref m) = escalated_route {
                            t.model = Some(m.clone());
                            t.model_history.push(ModelAttempt {
                                model: m.clone(),
                                reason: format!("测试打回第 {next_round} 轮自动升级"),
                                at: now_ms(),
                            });
                        }
                        Ok(())
                    })?;
                    self.clear_sidebar_shown(Some(&dev_sid));
                    let msg = format!(
                        "测试打回（第 {next_round}/{MAX_TEST_ROUNDS} 轮），已返工交回开发会话 {dev_sid} 修复。"
                    );
                    (updated, PostAction::None, Some(msg))
                }
            } else if status == Status::Done && !existing.skip_test {
                // Dev finished: hand off to independent higher-tier Test Session (do NOT release downstream yet).
                let report = TaskReport {
                    text: trimmed.to_string(),
                    at: now_ms(),
                    evidence: cleaned_evidence,
                    status: Some("dev-done".to_string()),
                };
                let report_clone = report.clone();
                self.store.mutate_task(tid, |t| {
                    t.push_report(report_clone);
                    t.status = Status::Running;
                    t.acknowledged = false;
                    t.clear_pause();
                    t.title = strip_done_title_suffix(&t.title);
                    Ok(())
                })?;
                let updated = self
                    .launch_or_wake_test_session_locked(tid, Some(&report), None)
                    .await?;
                let msg = format!(
                    "开发汇报已记录，已自动移交独立测试会话（{}，模型 {}）核验，测试通过前不放行下游。",
                    updated.test_session_id.as_deref().unwrap_or("-"),
                    updated.test_model.as_deref().unwrap_or("-")
                );
                (updated, PostAction::None, Some(msg))
            } else {
                let report = TaskReport {
                    text: trimmed.to_string(),
                    at: now_ms(),
                    evidence: cleaned_evidence,
                    status: Some(status.as_str().to_string()),
                };
                let report_clone = report.clone();
                let updated = self.store.mutate_task(tid, |t| {
                    t.push_report(report_clone);
                    t.status = status;
                    t.acknowledged = false;
                    t.title = strip_done_title_suffix(&t.title);
                    if status == Status::Done {
                        t.phase = TaskPhase::Done;
                        t.clear_pause();
                    }
                    Ok(())
                })?;
                let post = if status == Status::Done {
                    PostAction::Finished {
                        project: updated.project.clone(),
                        goal_id: updated.goal_id.clone(),
                        report,
                    }
                } else {
                    PostAction::Failed { report }
                };
                (updated, post, None)
            }
        };

        let mut notified_project_manager = false;
        let mut auto_started = Vec::new();
        match post {
            PostAction::None => {}
            PostAction::Finished {
                project,
                goal_id,
                report,
            } => {
                if let Some(gid) = goal_id.as_deref() {
                    self.clear_goal_rejection(&project, gid).await;
                }
                if let Some(proj_sid) = updated.project_session_id.as_deref()
                    && caller != Some(proj_sid)
                {
                    let note = briefs::report_notification_brief(&updated, &report);
                    if self
                        .bridge
                        .deliver_message(DeliverMessageRequest {
                            session_id: proj_sid.to_string(),
                            text: note,
                            source: MessageSourceKind::TaskManager,
                            attachments: Vec::new(),
                        })
                        .await
                        .is_ok()
                    {
                        notified_project_manager = true;
                    }
                }
                auto_started = self.schedule_ready_tasks(&project).await;
                let _ = self.maybe_start_gate_acceptance(&project).await;
            }
            PostAction::Failed { report } => {
                if let Some(proj_sid) = updated.project_session_id.as_deref()
                    && caller != Some(proj_sid)
                {
                    let note = briefs::report_notification_brief(&updated, &report);
                    if self
                        .bridge
                        .deliver_message(DeliverMessageRequest {
                            session_id: proj_sid.to_string(),
                            text: note,
                            source: MessageSourceKind::TaskManager,
                            attachments: Vec::new(),
                        })
                        .await
                        .is_ok()
                    {
                        notified_project_manager = true;
                    }
                }
            }
        }

        let _ = self.notify_tick().await;
        Ok(ReportResult {
            task: updated,
            notified_project_manager,
            auto_started,
            summary,
        })
    }

    pub async fn update_status(
        &self,
        task_id: &str,
        action: &str,
        reason: Option<&str>,
    ) -> Result<StatusActionResult> {
        let tid = task_id.trim();
        if tid.is_empty() {
            return Err(OrchestratorError::new(
                ErrorCode::InvalidInput,
                "taskId is required",
            ));
        }
        let _task_guard = self.task_locks.lock(tid).await;
        let result = match action.trim() {
            "acknowledge" => {
                let updated = self.store.mutate_task(tid, |t| {
                    t.acknowledged = true;
                    Ok(())
                })?;
                self.clear_sidebar_shown(updated.exec_session_id.as_deref());
                Ok(StatusActionResult {
                    ok: true,
                    task: Some(updated),
                    deleted_id: None,
                })
            }
            "done" => {
                let updated = self.store.mutate_task(tid, |t| {
                    t.status = Status::Done;
                    t.phase = TaskPhase::Done;
                    t.acknowledged = true;
                    t.clear_pause();
                    Ok(())
                })?;
                self.clear_sidebar_shown(updated.exec_session_id.as_deref());
                self.clear_sidebar_shown(updated.test_session_id.as_deref());
                drop(_task_guard);
                if let Some(gid) = updated.goal_id.as_deref() {
                    self.clear_goal_rejection(&updated.project, gid).await;
                }
                let _ = self.schedule_ready_tasks(&updated.project).await;
                let _ = self.maybe_start_gate_acceptance(&updated.project).await;
                Ok(StatusActionResult {
                    ok: true,
                    task: Some(updated),
                    deleted_id: None,
                })
            }
            "continue_test" => {
                // Escape hatch: grant one fresh round after circuit breaker or nudge pause.
                let task = self.load_task(tid)?;
                self.store.mutate_task(tid, |t| {
                    t.test_round = t.test_round.saturating_sub(1);
                    t.test_nudge_count = 0;
                    t.clear_pause();
                    for q in &mut t.questions {
                        if q.blocking && q.answer.is_none() {
                            q.answer = Some(QuestionAnswer {
                                text: "用户操作：继续再跑 1 轮开发↔测试".into(),
                                at: now_ms(),
                source: AnswerSource::User,
                overridden_from: None,
            });
                        }
                    }
                    Ok(())
                })?;
                let updated = if task.phase == TaskPhase::Testing {
                    if let Some(switched) = self
                        .switch_test_session_if_quota_locked(&task, "人工继续配额切换", None)
                        .await?
                    {
                        switched
                    } else {
                        self.launch_or_wake_test_session_locked(
                            tid,
                            task.report.as_ref(),
                            task.pending_acceptance_feedback.as_deref(),
                        )
                        .await?
                    }
                } else {
                    self.start_execution_locked(tid, None).await?.task
                };
                Ok(StatusActionResult {
                    ok: true,
                    task: Some(updated),
                    deleted_id: None,
                })
            }
            "skip_test" => {
                // Escape hatch: skip test gate for this task and release downstream / acceptance.
                let updated = self.store.mutate_task(tid, |t| {
                    t.skip_test = true;
                    t.status = Status::Done;
                    t.phase = TaskPhase::Done;
                    t.clear_pause();
                    t.acknowledged = false;
                    t.test_nudge_count = 0;
                    for q in &mut t.questions {
                        if q.blocking && q.answer.is_none() {
                            q.answer = Some(QuestionAnswer {
                                text: "用户操作：跳过测试直接放行".into(),
                                at: now_ms(),
                source: AnswerSource::User,
                overridden_from: None,
            });
                        }
                    }
                    Ok(())
                })?;
                self.clear_errored_models(&Self::task_error_key(&updated.id, TaskPhase::Dev));
                self.clear_errored_models(&Self::task_error_key(&updated.id, TaskPhase::Testing));
                self.clear_sidebar_shown(updated.test_session_id.as_deref());
                drop(_task_guard);
                if let Some(gid) = updated.goal_id.as_deref() {
                    self.clear_goal_rejection(&updated.project, gid).await;
                }
                let _ = self.schedule_ready_tasks(&updated.project).await;
                let _ = self.maybe_start_gate_acceptance(&updated.project).await;
                Ok(StatusActionResult {
                    ok: true,
                    task: Some(updated),
                    deleted_id: None,
                })
            }
            "pause" => {
                let reason_text = reason
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(ToString::to_string);
                let updated = self.store.mutate_task(tid, |t| {
                    t.mark_paused(
                        reason_text.unwrap_or_else(|| "用户手动暂停".into()),
                        PauseSource::User,
                    );
                    t.workflow_stage = Some(crate::models::TaskWorkflowStage::Paused);
                    Ok(())
                })?;
                Ok(StatusActionResult {
                    ok: true,
                    task: Some(updated),
                    deleted_id: None,
                })
            }
            "resume" => {
                let task = self.load_task(tid)?;
                if task.status != Status::Paused {
                    return Ok(StatusActionResult {
                        ok: true,
                        task: Some(task),
                        deleted_id: None,
                    });
                }
                let blocked_gates = self.blocked_gates_for_task(&task);
                if !blocked_gates.is_empty() {
                    let project = task.project.clone();
                    drop(_task_guard);
                    for gate_id in blocked_gates {
                        self.handle_graph_action(GraphActionInput {
                            project: project.clone(),
                            action: "rerun_acceptance".into(),
                            goal_id: None,
                            gate_id: Some(gate_id),
                            note: None,
                            text: None,
                            next_model: None,
                        })
                        .await?;
                    }
                    let updated = self.load_task(tid)?;
                    return Ok(StatusActionResult {
                        ok: true,
                        task: Some(updated),
                        deleted_id: None,
                    });
                }
                let updated = match task.phase {
                    TaskPhase::Testing => {
                        self.launch_or_wake_test_session_locked(
                            tid,
                            task.report.as_ref(),
                            task.pending_acceptance_feedback.as_deref(),
                        )
                        .await?
                    }
                    TaskPhase::Done => {
                        let updated = self.store.mutate_task(tid, |t| {
                            if t.status == Status::Paused {
                                t.status = Status::Done;
                            }
                            t.clear_pause();
                            Ok(())
                        })?;
                        drop(_task_guard);
                        updated
                    }
                    TaskPhase::Dev => {
                        drop(_task_guard);
                        let started = self.start_execution(tid, None).await?;
                        started.task
                    }
                };
                Ok(StatusActionResult {
                    ok: true,
                    task: Some(updated),
                    deleted_id: None,
                })
            }
            "fail" => {
                let reason_text = reason.map(str::trim).filter(|s| !s.is_empty());
                let updated = self.store.mutate_task(tid, |t| {
                    t.status = Status::Failed;
                    if let Some(msg) = reason_text {
                        t.push_report(TaskReport {
                            text: msg.to_string(),
                            at: now_ms(),
                            evidence: None,
                            status: Some("failed".to_string()),
                        });
                    }
                    Ok(())
                })?;
                Ok(StatusActionResult {
                    ok: true,
                    task: Some(updated),
                    deleted_id: None,
                })
            }
            "retry" => {
                self.clear_errored_models(&Self::task_error_key(tid, TaskPhase::Dev));
                self.clear_errored_models(&Self::task_error_key(tid, TaskPhase::Testing));
                self.store.mutate_task(tid, |t| {
                    t.auto_retries = 0;
                    Ok(())
                })?;
                let cur = self.load_task(tid)?;
                let last_rep_unrecoverable = cur
                    .reports
                    .last()
                    .is_some_and(|r| Self::is_unrecoverable_session_error(&r.text));
                let dir_missing = !Path::new(&cur.directory).is_dir();
                let started = if last_rep_unrecoverable || dir_missing {
                    self.start_execution_inner_locked(
                        tid,
                        None,
                        true,
                        None,
                        Some("【会话自愈交接】原会话因工作目录缺失或上游 thought_signature 400 不可恢复，已重建目录并新开会话接力。请先核查仓库当前改动与进度，避免重复劳动，接着完成剩余工作并提交正式汇报。"),
                    )
                    .await?
                } else {
                    self.start_execution_locked(tid, None).await?
                };
                Ok(StatusActionResult {
                    ok: true,
                    task: Some(started.task),
                    deleted_id: None,
                })
            }
            "rework" => {
                let feedback = reason
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or("人工检查未通过，升级模型交接返工。");
                let task = self.load_task(tid)?;
                let next = self.resolve_next_escalated_model(&task, None);
                let escalated_route = next.as_ref().map(|(m, _)| m.clone());
                let next_idx = next
                    .as_ref()
                    .map(|(_, i)| *i)
                    .unwrap_or(task.escalation_index);
                if let Some(exec_sid) = task.exec_session_id.as_deref() {
                    let mut rework_reason = format!("检查打回升级返工：{feedback}");
                    if let Some(route) = escalated_route.as_deref() {
                        rework_reason = self
                            .apply_model_reason(exec_sid, route, rework_reason, DispatchScope::Exec)
                            .await;
                    }
                    let brief = briefs::rejection_rework_brief(
                        &task,
                        "人工检查",
                        &task.title,
                        feedback,
                        escalated_route.as_deref(),
                    );
                    self.bridge
                        .deliver_message(DeliverMessageRequest {
                            session_id: exec_sid.to_string(),
                            text: brief,
                            source: MessageSourceKind::User,
                            attachments: Vec::new(),
                        })
                        .await?;
                    let updated = self.store.mutate_task(tid, |t| {
                        t.status = Status::Running;
                        t.phase = TaskPhase::Dev;
                        t.test_round = 0;
                        t.test_nudge_count = 0;
                        t.acknowledged = false;
                        t.clear_pause();
                        t.escalation_index = next_idx;
                        if let Some(ref m) = escalated_route {
                            t.model = Some(m.clone());
                            t.model_history.push(ModelAttempt {
                                model: m.clone(),
                                reason: rework_reason.clone(),
                                at: now_ms(),
                            });
                        }
                        Ok(())
                    })?;
                    Ok(StatusActionResult {
                        ok: true,
                        task: Some(updated),
                        deleted_id: None,
                    })
                } else {
                    self.store.mutate_task(tid, |t| {
                        t.status = Status::Queued;
                        t.acknowledged = false;
                        t.escalation_index = next_idx;
                        if let Some(ref m) = escalated_route {
                            t.model = Some(m.clone());
                            t.model_history.push(ModelAttempt {
                                model: m.clone(),
                                reason: format!("检查打回升级返工：{feedback}"),
                                at: now_ms(),
                            });
                        }
                        t.content.push_str("\n\n## 验收返工意见\n");
                        t.content.push_str(feedback);
                        Ok(())
                    })?;
                    let started = self.start_execution_locked(tid, None).await?;
                    Ok(StatusActionResult {
                        ok: true,
                        task: Some(started.task),
                        deleted_id: None,
                    })
                }
            }
            "delete" => {
                let task = self.load_task(tid)?;
                if task.status == Status::Running {
                    return Err(OrchestratorError::new(
                        ErrorCode::TaskRunning,
                        "cannot delete a running task; stop or fail it first",
                    ));
                }
                if let Some(wt_path) = task.worktree_path.as_deref() {
                    let _wt_guard = self.worktree_lock.lock().await;
                    git::remove_worktree(
                        Path::new(&task.project),
                        Path::new(wt_path),
                        task.worktree_branch.as_deref(),
                    )
                    .await;
                }
                let project_root = task.project.clone();
                self.store.delete_task(tid)?;
                drop(_task_guard);
                self.sync_project_graph(&project_root).await;
                Ok(StatusActionResult {
                    ok: true,
                    task: None,
                    deleted_id: Some(tid.to_string()),
                })
            }
            other => Err(OrchestratorError::new(
                ErrorCode::InvalidInput,
                format!("unsupported status action: {other}"),
            )),
        };
        if result.is_ok() {
            let _ = self.notify_tick().await;
        }
        result
    }

    fn blocked_gates_for_task(&self, task: &TaskRecord) -> Vec<String> {
        let Some(goal_id) = task.goal_id.as_deref() else {
            return Vec::new();
        };
        let Ok(Some(graph)) = self.store.get_graph(&task.project) else {
            return Vec::new();
        };
        graph
            .gates
            .into_iter()
            .filter(|gate| {
                gate.acceptance_state == AcceptanceState::Blocked
                    && gate.goal_ids.iter().any(|gid| gid == goal_id)
            })
            .map(|gate| gate.id)
            .collect()
    }

    pub async fn resume_all_paused(&self, project: Option<&str>) -> Result<ResumePausedResult> {
        let paused = self.list_tasks(project, Some(Status::Paused), None)?;
        let mut resumed = Vec::new();
        let mut failed = Vec::new();
        for task in paused {
            match self.update_status(&task.id, "resume", None).await {
                Ok(result) => {
                    if result
                        .task
                        .is_some_and(|updated| updated.status != Status::Paused)
                    {
                        resumed.push(task.id);
                    } else {
                        failed.push(ResumePausedFailure {
                            task_id: task.id,
                            message: "恢复后任务仍处于暂停状态".into(),
                        });
                    }
                }
                Err(err) => failed.push(ResumePausedFailure {
                    task_id: task.id,
                    message: err.message,
                }),
            }
        }
        Ok(ResumePausedResult {
            ok: failed.is_empty(),
            resumed,
            failed,
        })
    }

    pub async fn retry_all_failed(&self, project: Option<&str>) -> Result<RetryFailedResult> {
        let failed_tasks = self.list_tasks(project, Some(Status::Failed), None)?;
        let mut retried = Vec::new();
        let mut failed = Vec::new();
        for task in failed_tasks {
            match self.update_status(&task.id, "retry", None).await {
                Ok(result) => {
                    if result
                        .task
                        .is_some_and(|updated| updated.status != Status::Failed)
                    {
                        retried.push(task.id);
                    } else {
                        failed.push(ResumePausedFailure {
                            task_id: task.id,
                            message: "重试后任务仍处于失败状态".into(),
                        });
                    }
                }
                Err(err) => failed.push(ResumePausedFailure {
                    task_id: task.id,
                    message: err.message,
                }),
            }
        }
        Ok(RetryFailedResult {
            ok: failed.is_empty(),
            retried,
            failed,
        })
    }

    // --- Project Graph Refactoring, Auto-Scheduling & Acceptance Gates ---

    /// Automatically materialize, update, or prune a project's DAG directly from its tasks.
    /// Must NOT be called while holding `task_locks` (preserves lock order: graph_locks -> task_locks).
    async fn sync_project_graph(&self, project: &str) {
        let _graph_guard = self.graph_locks.lock(project).await;
        let existing = match self.store.get_graph(project) {
            Ok(g) => g,
            Err(_) => return,
        };
        let all_tasks = match self.store.list_tasks() {
            Ok(t) => t,
            Err(_) => return,
        };
        let proj_tasks: Vec<TaskRecord> = all_tasks
            .into_iter()
            .filter(|t| t.project == project)
            .collect();
        if proj_tasks.is_empty() {
            if let Some(ref g) = existing
                && graph::is_auto_only_graph(g)
            {
                let _ = self.store.delete_graph(project);
            }
            return;
        }
        let auto_finalize = self.autonomy().level.auto_defaults();
        if let Some((next_graph, updates)) =
            graph::sync_graph_with_tasks(project, existing, &proj_tasks, now_ms(), auto_finalize)
        {
            for (tid, gid) in updates {
                let _ = self.store.mutate_task(&tid, |t| {
                    t.goal_id = Some(gid.clone());
                    Ok(())
                });
            }
            let _ = self.store.upsert_graph(&next_graph);
        }
    }

    async fn clear_goal_rejection(&self, project: &str, goal_id: &str) {
        let _graph_guard = self.graph_locks.lock(project).await;
        let Ok(Some(mut graph)) = self.store.get_graph(project) else {
            return;
        };
        let mut changed = false;
        for gate in &mut graph.gates {
            if matches!(
                gate.decisions.get(goal_id).map(|d| d.verdict),
                Some(GateVerdict::Rejected)
            ) {
                gate.decisions.remove(goal_id);
                gate.updated_at = now_ms();
                changed = true;
            }
        }
        if changed {
            graph.updated_at = now_ms();
            let _ = self.store.upsert_graph(&graph);
        }
    }

    async fn clear_goal_acceptance(&self, project: &str, goal_id: &str) {
        let _graph_guard = self.graph_locks.lock(project).await;
        let Ok(Some(mut graph)) = self.store.get_graph(project) else {
            return;
        };
        let mut changed = false;
        for gate in &mut graph.gates {
            if matches!(
                gate.decisions.get(goal_id).map(|d| d.verdict),
                Some(GateVerdict::Accepted)
            ) {
                gate.decisions.remove(goal_id);
                gate.updated_at = now_ms();
                changed = true;
            }
        }
        if changed {
            graph.updated_at = now_ms();
            let _ = self.store.upsert_graph(&graph);
        }
    }

    /// Automatically launch ready downstream tasks for `project` up to bounded concurrency.
    /// Concurrent runs in a git repository automatically isolate into separate worktrees.
    pub async fn schedule_ready_tasks(&self, project: &str) -> Vec<String> {
        let project_root = project.trim();
        if project_root.is_empty() {
            return Vec::new();
        }
        let is_git = git::is_git_repo(Path::new(project_root)).await;
        let effective_max = if is_git {
            MAX_CONCURRENT_PER_PROJECT
        } else {
            1
        };
        let (ready_ids, proj_tasks) = {
            let _graph_guard = self.graph_locks.lock(project_root).await;
            let graph = self.store.get_graph(project_root).ok().flatten();
            let all_tasks = match self.store.list_tasks() {
                Ok(t) => t,
                Err(_) => return Vec::new(),
            };
            let mut proj_tasks: Vec<TaskRecord> = all_tasks
                .into_iter()
                .filter(|t| t.project == project_root)
                .collect();
            // 新任务「先审视、后启动」hold：到期自动放行（不等人，也不会永久卡住调度）。
            let now = now_ms();
            for task in proj_tasks.iter_mut() {
                let Some(hold) = task.structure_review.as_mut() else {
                    continue;
                };
                if hold.pending
                    && now.saturating_sub(hold.since) >= structure::STRUCTURE_REVIEW_HOLD_MS
                {
                    hold.pending = false;
                    let _ = self.store.upsert_task(task);
                }
            }
            let ready = graph::select_ready_tasks(graph.as_ref(), &proj_tasks, effective_max);
            (ready, proj_tasks)
        };

        let by_id: HashMap<&str, &TaskRecord> =
            proj_tasks.iter().map(|t| (t.id.as_str(), t)).collect();
        let mut active_peers: Vec<&TaskRecord> = proj_tasks
            .iter()
            .filter(|t| t.status == Status::Running)
            .collect();
        let ready_set: HashSet<&str> = ready_ids.iter().map(String::as_str).collect();
        for rid in &ready_ids {
            if let Some(t) = by_id.get(rid.as_str()) {
                active_peers.push(*t);
            }
        }
        let mut plan: Vec<(String, Option<RunMode>)> = Vec::with_capacity(ready_ids.len());
        for tid in &ready_ids {
            let Some(candidate) = by_id.get(tid.as_str()) else {
                continue;
            };
            let peers: Vec<&TaskRecord> = active_peers
                .iter()
                .copied()
                .filter(|p| {
                    p.id != *tid
                        && (p.status == Status::Running || ready_set.contains(p.id.as_str()))
                })
                .collect();
            let need_isolation = graph::needs_worktree_isolation(is_git, candidate, &peers);
            let mode_override = if need_isolation && candidate.run_mode == RunMode::Cwd {
                Some(RunMode::Worktree)
            } else {
                None
            };
            plan.push((tid.clone(), mode_override));
        }
        let mut started = Vec::new();
        for (tid, mode_override) in plan {
            if self.start_execution(&tid, mode_override).await.is_ok() {
                started.push(tid);
            }
        }
        started
    }

    pub async fn refactor_project_plan(
        &self,
        input: RefactorPlanInput,
        caller_session_id: Option<&str>,
    ) -> Result<RefactorPlanResult> {
        let resolved = self.resolve_path(&input.project)?;
        let dir = git::ensure_project_dir(&resolved).await?;
        let project_root = git::git_root_of(Path::new(&dir)).await;
        let stamp = now_ms();

        let mut auto_paused_ids: Vec<String> = Vec::new();
        let (
            saved_graph,
            saved_tasks,
            merged_count,
            removed_task_ids,
            pruned_empty_goal_ids,
            empty_goal_ids,
            review_summary_out,
            warnings,
        ) = {
            let _graph_guard = self.graph_locks.lock(&project_root).await;
            let mut graph = self
                .store
                .get_graph(&project_root)?
                .unwrap_or_else(|| ProjectGraph {
                    project: project_root.clone(),
                    requirements: Vec::new(),
                    goals: Vec::new(),
                    gates: Vec::new(),
                    updated_at: stamp,

                    ..Default::default()
                });
            let all_tasks = self.store.list_tasks()?;
            let other_ids: HashSet<String> = all_tasks
                .iter()
                .filter(|t| t.project != project_root)
                .map(|t| t.id.clone())
                .collect();
            let mut proj_tasks: BTreeMap<String, TaskRecord> = all_tasks
                .into_iter()
                .filter(|t| t.project == project_root)
                .map(|t| (t.id.clone(), t))
                .collect();
            let goals_with_tasks_before: HashSet<String> = proj_tasks
                .values()
                .filter_map(|t| t.goal_id.clone())
                .collect();
            let explicitly_upserted_goals: HashSet<String> = input
                .upsert_goals
                .iter()
                .map(|g| g.id.trim().to_string())
                .filter(|s| !s.is_empty())
                .collect();
            let console = self.store.load_console().unwrap_or_default();
            let default_project_sid = console
                .projects
                .get(&project_root)
                .map(|m| m.session_id.clone())
                .or_else(|| {
                    caller_session_id
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(ToString::to_string)
                });
            let default_global_sid = console.global.map(|g| g.session_id);

            let mut warnings: Vec<String> = Vec::new();
            let mut changed_task_ids: HashSet<String> = HashSet::new();
            // 删除/拆分的 queued 任务审计快照：(action, detail)
            let mut audit_snapshots: Vec<(String, String)> = Vec::new();

            let rm_goals_pre: HashSet<String> = input
                .remove_goal_ids
                .iter()
                .filter_map(|s| trim_opt(s.clone()))
                .collect();
            let remove_ids_input: HashSet<String> = input
                .remove_task_ids
                .iter()
                .filter_map(|s| trim_opt(s.clone()))
                .collect();
            let merge_source_ids: HashSet<String> = input
                .merge_tasks
                .iter()
                .flat_map(|m| m.merge_from_task_ids.iter().cloned())
                .filter_map(trim_opt)
                .collect();
            let split_source_ids: HashSet<String> = input
                .split_tasks
                .iter()
                .map(|s| s.task_id.trim().to_string())
                .filter(|s| !s.is_empty())
                .collect();
            let reassigned_goal_ids: HashSet<String> = input
                .upsert_tasks
                .iter()
                .filter_map(|t| {
                    let id = t.id.as_deref()?.trim().to_string();
                    let new_goal = t.goal_id.as_deref().map(str::trim).unwrap_or("");
                    if new_goal.is_empty() || rm_goals_pre.contains(new_goal) {
                        None
                    } else {
                        Some(id)
                    }
                })
                .collect();
            // 非空目标保护：目标下仍有任务，且这些任务既没被迁出/合并/拆分/删除 → 拒绝 removeGoalIds。
            if !rm_goals_pre.is_empty() {
                for task in proj_tasks.values() {
                    let Some(gid) = task.goal_id.as_deref() else {
                        continue;
                    };
                    if !rm_goals_pre.contains(gid) {
                        continue;
                    }
                    let moved = reassigned_goal_ids.contains(&task.id)
                        || remove_ids_input.contains(&task.id)
                        || merge_source_ids.contains(&task.id)
                        || split_source_ids.contains(&task.id);
                    if !moved {
                        return Err(OrchestratorError::new(
                            ErrorCode::InvalidInput,
                            format!(
                                "目标 {gid} 非空：仍关联任务 {}；请先在同一批 task_refactor 里用 upsertTasks 迁出任务（或 merge/split/removeTaskIds），否则不允许 removeGoalIds",
                                task.id
                            ),
                        ));
                    }
                }
            }

            // 1. Remove gates
            let rm_gates: HashSet<String> = input
                .remove_gate_ids
                .into_iter()
                .filter_map(trim_opt)
                .collect();
            if !rm_gates.is_empty() {
                graph.gates.retain(|g| !rm_gates.contains(&g.id));
                for goal in &mut graph.goals {
                    goal.depends_on.retain(|d| !rm_gates.contains(d));
                }
            }

            // 2. Remove goals
            let rm_goals: HashSet<String> = input
                .remove_goal_ids
                .into_iter()
                .filter_map(trim_opt)
                .collect();
            if !rm_goals.is_empty() {
                graph.goals.retain(|g| !rm_goals.contains(&g.id));
                for goal in &mut graph.goals {
                    goal.depends_on.retain(|d| !rm_goals.contains(d));
                }
                for gate in &mut graph.gates {
                    gate.goal_ids.retain(|gid| !rm_goals.contains(gid));
                    for gid in &rm_goals {
                        gate.decisions.remove(gid);
                    }
                }
                for t in proj_tasks.values_mut() {
                    if t.goal_id.as_deref().is_some_and(|g| rm_goals.contains(g)) {
                        t.goal_id = None;
                    }
                }
            }

            // 3. Upsert goals
            for g_in in input.upsert_goals {
                let gid = g_in.id.trim().to_string();
                let title = g_in.title.trim().to_string();
                if gid.is_empty() || title.is_empty() {
                    return Err(OrchestratorError::new(
                        ErrorCode::InvalidInput,
                        "goal id and title are required",
                    ));
                }
                if let Some(existing) = graph.goals.iter_mut().find(|g| g.id == gid) {
                    existing.title = title;
                    if g_in.description.is_some() {
                        existing.description = g_in.description.and_then(trim_opt);
                    }
                    if g_in.batch.is_some() {
                        existing.batch = g_in.batch.and_then(trim_opt);
                    }
                    if let Some(deps) = g_in.depends_on {
                        existing.depends_on = deps.into_iter().filter_map(trim_opt).collect();
                    }
                    if let Some(fin) = g_in.finalized {
                        existing.finalized = fin;
                    }
                    if let Some(p) = g_in.paused {
                        existing.paused = p;
                        if !p {
                            existing.pause_reason = None;
                        }
                    }
                    if g_in.pause_reason.is_some() {
                        existing.pause_reason = g_in.pause_reason.and_then(trim_opt);
                    }
                    if let Some(ord) = g_in.order {
                        existing.order = ord;
                    }
                    existing.updated_at = stamp;
                } else {
                    let next_order = g_in.order.unwrap_or_else(|| graph.goals.len() as i32 + 1);
                    graph.goals.push(GoalNode {
                        id: gid,
                        title,
                        description: g_in.description.and_then(trim_opt),
                        batch: g_in.batch.and_then(trim_opt),
                        depends_on: g_in
                            .depends_on
                            .unwrap_or_default()
                            .into_iter()
                            .filter_map(trim_opt)
                            .collect(),
                        finalized: g_in.finalized.unwrap_or(true),
                        paused: g_in.paused.unwrap_or(false),
                        pause_reason: g_in.pause_reason.and_then(trim_opt),
                        order: next_order,
                        created_at: stamp,
                        updated_at: stamp,
                        ..Default::default()
                    });
                }
            }

            // 4. Upsert acceptance gates
            let input_has_custom_gate = input
                .upsert_gates
                .iter()
                .any(|g| !g.id.trim().is_empty() && g.id.trim() != graph::AUTO_GATE_ID);
            let input_upserted_auto_gate = input
                .upsert_gates
                .iter()
                .any(|g| g.id.trim() == graph::AUTO_GATE_ID);
            for gate_in in input.upsert_gates {
                let id = gate_in.id.trim().to_string();
                let title = gate_in.title.trim().to_string();
                if id.is_empty() || title.is_empty() {
                    return Err(OrchestratorError::new(
                        ErrorCode::InvalidInput,
                        "gate id and title are required",
                    ));
                }
                let review_brief = match gate_in.review_brief {
                    Some(rb) => {
                        let reading: Vec<ReadingItem> = rb
                            .reading_list
                            .into_iter()
                            .map(|item| ReadingItem {
                                title: item.title.trim().to_string(),
                                location: item.location.trim().to_string(),
                                focus: item.focus.trim().to_string(),
                            })
                            .collect();
                        let criteria: Vec<String> = rb
                            .pass_criteria
                            .into_iter()
                            .map(|c| c.trim().to_string())
                            .filter(|c| !c.is_empty())
                            .collect();
                        let missing = crate::models::review_brief_missing(&reading, &criteria);
                        if !missing.is_empty() {
                            return Err(OrchestratorError::new(
                                ErrorCode::InvalidInput,
                                format!("reviewBrief 缺少必填项：{}", missing.join("、")),
                            ));
                        }
                        Some((reading, criteria))
                    }
                    None => None,
                };
                if let Some(existing) = graph.gates.iter_mut().find(|g| g.id == id) {
                    existing.title = title;
                    if let Some(gids) = gate_in.goal_ids {
                        let cleaned: Vec<String> = gids.into_iter().filter_map(trim_opt).collect();
                        let old_set: HashSet<&str> =
                            existing.goal_ids.iter().map(String::as_str).collect();
                        let has_new_goal = cleaned.iter().any(|g| !old_set.contains(g.as_str()));
                        let keep: HashSet<&str> = cleaned.iter().map(String::as_str).collect();
                        existing.decisions.retain(|k, _| keep.contains(k.as_str()));
                        existing.goal_ids = cleaned;
                        if has_new_goal
                            && existing.acceptance_state == AcceptanceState::ReadyForHuman
                        {
                            existing.acceptance_state = AcceptanceState::Idle;
                        }
                    }
                    if let Some(blocking) = gate_in.blocking {
                        existing.blocking = blocking;
                    }
                    if let Some(skip) = gate_in.skip_acceptance {
                        existing.skip_acceptance = skip;
                    }
                    if let Some(ord) = gate_in.order {
                        existing.order = ord;
                    }
                    if let Some((reading, criteria)) = review_brief {
                        match existing.manual_guide.as_mut() {
                            Some(guide) => {
                                guide.reading_list = reading;
                                guide.pass_criteria = criteria;
                                guide.updated_at = stamp;
                            }
                            None => {
                                existing.manual_guide =
                                    Some(ManualAcceptanceGuide::from_review_brief(
                                        reading, criteria, stamp,
                                    ));
                            }
                        }
                    }
                    existing.updated_at = stamp;
                } else {
                    let next_order = gate_in
                        .order
                        .unwrap_or_else(|| graph.gates.len() as i32 + 1);
                    let manual_guide = review_brief.map(|(reading, criteria)| {
                        ManualAcceptanceGuide::from_review_brief(reading, criteria, stamp)
                    });
                    graph.gates.push(AcceptanceGate {
                        id,
                        title,
                        goal_ids: gate_in
                            .goal_ids
                            .unwrap_or_default()
                            .into_iter()
                            .filter_map(trim_opt)
                            .collect(),
                        blocking: gate_in.blocking.unwrap_or(false),
                        decisions: BTreeMap::new(),
                        order: next_order,
                        acceptance_session_id: None,
                        acceptance_model: None,
                        acceptance_state: AcceptanceState::Idle,
                        acceptance_round: 0,
                        acceptance_nudge_count: 0,
                        acceptance_auto_retries: 0,
                        acceptance_last_note: None,
                        manual_guide,
                        skip_acceptance: gate_in.skip_acceptance.unwrap_or(false),
                        auto_accept: gate_in.auto_accept.unwrap_or(true),
                        review_window_until: None,
                        risk_notes: Vec::new(),
                        safety_sensitive: gate_in.safety_sensitive.unwrap_or(false),
                        created_at: stamp,
                        updated_at: stamp,
                    });
                }
            }

            // 5. Merge duplicate / overlapping tasks
            let mut deleted_ids: Vec<String> = Vec::new();
            let mut merged_count = 0usize;
            for merge in input.merge_tasks {
                let target_id = merge.target_task_id.trim().to_string();
                let Some(target_snapshot) = proj_tasks.get(&target_id) else {
                    return Err(OrchestratorError::new(
                        ErrorCode::TaskNotFound,
                        format!("merge target task {target_id} not found in project"),
                    ));
                };
                if structure::is_started(target_snapshot) {
                    return Err(OrchestratorError::new(
                        ErrorCode::TaskRunning,
                        format!(
                            "merge target task {target_id} is already started ({}); only unstarted queued/paused tasks can absorb merges",
                            target_snapshot.status
                        ),
                    ));
                }
                let mut appended = Vec::new();
                let mut merged_attachments: Vec<TaskAttachment> = Vec::new();
                let mut source_deps: Vec<String> = Vec::new();
                let mut inherit_goal: Option<String> = None;
                let mut inherit_batch: Option<String> = None;
                let mut inherit_model: Option<String> = None;
                let mut inherit_skip_test = false;
                for raw_from in merge.merge_from_task_ids {
                    let from_id = raw_from.trim().to_string();
                    if from_id.is_empty() || from_id == target_id {
                        continue;
                    }
                    let Some(from_task) = proj_tasks.get(&from_id) else {
                        return Err(OrchestratorError::new(
                            ErrorCode::TaskNotFound,
                            format!("merge source task {from_id} not found in project"),
                        ));
                    };
                    if structure::is_started(from_task) {
                        return Err(OrchestratorError::new(
                            ErrorCode::TaskRunning,
                            format!(
                                "cannot merge started task {from_id} ({}); only unstarted queued/paused tasks can be merged",
                                from_task.status
                            ),
                        ));
                    }
                    audit_snapshots.push((
                        "structure-merge".into(),
                        serde_json::to_string(from_task).unwrap_or_default(),
                    ));
                    appended.push(format!(
                        "[合并自 {from_id} · {}] {}",
                        from_task.title, from_task.content
                    ));
                    merged_attachments.extend(from_task.attachments.iter().cloned());
                    for dep in &from_task.depends_on {
                        if !source_deps.contains(dep) && dep != &from_id && dep != &target_id {
                            source_deps.push(dep.clone());
                        }
                    }
                    if inherit_goal.is_none() {
                        inherit_goal = from_task.goal_id.clone();
                    }
                    if inherit_batch.is_none() {
                        inherit_batch = from_task.batch.clone();
                    }
                    if inherit_model.is_none() {
                        inherit_model = from_task.model.clone();
                    }
                    inherit_skip_test |= from_task.skip_test;
                    proj_tasks.remove(&from_id);
                    deleted_ids.push(from_id.clone());
                    changed_task_ids.insert(from_id.clone());
                    merged_count += 1;
                    // Rewrite any depends_on pointing to from_id -> target_id
                    for t in proj_tasks.values_mut() {
                        for dep in &mut t.depends_on {
                            if dep == &from_id {
                                *dep = target_id.clone();
                            }
                        }
                        t.depends_on.retain(|d| d != &t.id);
                    }
                }
                if let Some(target) = proj_tasks.get_mut(&target_id) {
                    if let Some(t_title) = merge.title.and_then(trim_opt) {
                        target.title = strip_done_title_suffix(&t_title);
                    }
                    if let Some(t_content) = merge.content.and_then(trim_opt) {
                        target.content = t_content;
                    } else if !appended.is_empty() {
                        target.content.push_str("\n\n");
                        target.content.push_str(&appended.join("\n"));
                    }
                    if !merged_attachments.is_empty() {
                        target.attachments =
                            merge_task_attachments(&target.attachments, &merged_attachments)?;
                    }
                    // 依赖并集：dependsOn = union(target, sources) - self
                    for dep in source_deps {
                        if !target.depends_on.contains(&dep) {
                            target.depends_on.push(dep);
                        }
                    }
                    target.depends_on.retain(|d| d != &target_id);
                    // 元数据继承：目标为空时继承第一个有值的源任务
                    if target.goal_id.is_none() {
                        target.goal_id = inherit_goal;
                    }
                    if target.batch.is_none() {
                        target.batch = inherit_batch;
                    }
                    if target.model.is_none() {
                        target.model = inherit_model;
                    }
                    if !target.skip_test && inherit_skip_test {
                        target.skip_test = true;
                    }
                    target.updated_at = stamp;
                    changed_task_ids.insert(target_id.clone());
                }
            }

            // 6. Remove obsolete tasks（仅未开始任务；仍有下游依赖时拒绝，避免静默丢依赖）
            let rm_ids: HashSet<String> = input
                .remove_task_ids
                .iter()
                .filter_map(|s| trim_opt(s.clone()))
                .collect();
            for rm_id in &rm_ids {
                let Some(existing) = proj_tasks.get(rm_id) else {
                    continue;
                };
                if structure::is_started(existing) {
                    return Err(OrchestratorError::new(
                        ErrorCode::TaskRunning,
                        format!(
                            "cannot remove task {rm_id}（状态 {}）：只允许删除未开始（queued/paused）任务",
                            existing.status
                        ),
                    ));
                }
                let remaining: Vec<TaskRecord> = proj_tasks
                    .values()
                    .filter(|t| t.id != *rm_id && !rm_ids.contains(&t.id))
                    .cloned()
                    .collect();
                let dependents = structure::dependents_of(&remaining, rm_id);
                if !dependents.is_empty() {
                    return Err(OrchestratorError::new(
                        ErrorCode::InvalidInput,
                        format!(
                            "task {rm_id} 仍被 {} 依赖；请先用 mergeTasks/splitTasks/upsertTasks 重连下游依赖再删除",
                            dependents.join(", ")
                        ),
                    ));
                }
                audit_snapshots.push((
                    "structure-remove".into(),
                    serde_json::to_string(existing).unwrap_or_default(),
                ));
                proj_tasks.remove(rm_id);
                deleted_ids.push(rm_id.clone());
                changed_task_ids.insert(rm_id.clone());
            }

            // 6.5 显式 model 总生效：传了就校验并落库，不再因 aiAutoSelect 关闭被静默忽略。
            let routing_for_models = self.store.load_routing().unwrap_or_default();
            for t_in in input
                .upsert_tasks
                .iter()
                .chain(input.split_tasks.iter().flat_map(|s| s.into.iter()))
            {
                if let Some(raw) = t_in
                    .model
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    if routing_for_models.ai_auto_select {
                        self.check_task_model_route(raw, &routing_for_models)
                            .await?;
                    } else if let Some(canonical) = Self::canonical_model_route(raw) {
                        self.check_model_route(&canonical).await?;
                        warnings.push(format!(
                            "aiAutoSelect 关闭：显式模型 {raw} 不在 escalationLadder 中，仍按任务设置生效"
                        ));
                    } else {
                        return Err(OrchestratorError::new(
                            ErrorCode::InvalidInput,
                            format!("invalid model route {raw:?}; expected provider/model"),
                        ));
                    }
                }
            }
            // Manager pauses are automatic pauses: they must explain themselves
            // and are surfaced to the user instead of silently stopping work.
            for t_in in &input.upsert_tasks {
                if t_in.paused == Some(true) {
                    let has_reason = t_in
                        .pause_reason
                        .as_deref()
                        .map(str::trim)
                        .is_some_and(|s| !s.is_empty());
                    if !has_reason {
                        return Err(OrchestratorError::new(
                            ErrorCode::InvalidInput,
                            "自动暂停必须提供明确的 pauseReason（写清暂停原因与恢复条件），系统会把它展示给用户确认；能用依赖表达阻塞请改用 dependsOn，需要用户决策请改用 task_question。",
                        ));
                    }
                }
            }

            // 7. Upsert tasks（只允许对未开始任务改依赖/目标/暂停/模型；已开始任务整批拒绝）
            for t_in in input.upsert_tasks {
                let req_id = t_in.id.and_then(trim_opt);
                if let Some(ref existing_id) = req_id
                    && let Some(existing) = proj_tasks.get_mut(existing_id)
                {
                    if structure::is_started(existing) {
                        let mut rejected: Vec<&str> = Vec::new();
                        if let Some(deps) = t_in.depends_on.as_ref() {
                            let next: Vec<String> =
                                deps.iter().filter_map(|d| trim_opt(d.clone())).collect();
                            if next != existing.depends_on {
                                rejected.push("dependsOn");
                            }
                        }
                        // done/failed 的 goalId 只是编排图分组（不重启会话），允许归档归类；
                        // running/waiting 的任务改目标会立刻影响就绪判定，整批拒绝。
                        if matches!(existing.status, Status::Running | Status::Waiting)
                            && let Some(gid) = t_in.goal_id.as_deref()
                            && trim_opt(gid.to_string()) != existing.goal_id
                        {
                            rejected.push("goalId");
                        }
                        if t_in.paused.is_some() && existing.status != Status::Paused {
                            rejected.push("paused");
                        }
                        if let Some(raw) = t_in.model.as_deref()
                            && Self::canonical_model_route(raw) != existing.model
                        {
                            rejected.push("model");
                        }
                        if !rejected.is_empty() {
                            return Err(OrchestratorError::new(
                                ErrorCode::InvalidInput,
                                format!(
                                    "task {existing_id} 已开始（{}），只允许调整未开始任务；被拒绝的字段：{}",
                                    existing.status,
                                    rejected.join(", ")
                                ),
                            ));
                        }
                    }
                    if let Some(title) = t_in.title.and_then(trim_opt) {
                        existing.title = strip_done_title_suffix(&title);
                    }
                    if let Some(content) = t_in.content.and_then(trim_opt) {
                        existing.content = content;
                    }
                    if let Some(atts) = t_in.attachments {
                        existing.attachments = validate_task_attachments(atts)?;
                    }
                    if let Some(gid) = t_in.goal_id {
                        existing.goal_id = trim_opt(gid);
                    }
                    if let Some(b) = t_in.batch {
                        existing.batch = trim_opt(b);
                    }
                    if let Some(deps) = t_in.depends_on {
                        existing.depends_on = deps.into_iter().filter_map(trim_opt).collect();
                    }
                    if let Some(rm) = t_in.run_mode {
                        existing.run_mode = rm;
                    }
                    if let Some(nr) = t_in.needs_review {
                        existing.needs_review = nr;
                    }
                    if let Some(st) = t_in.skip_test {
                        existing.skip_test = st;
                    }
                    if let Some(pr) = t_in.priority {
                        existing.priority = Some(pr);
                    }
                    if let Some(ord) = t_in.order {
                        existing.order = ord;
                    }
                    if let Some(ref raw_model) = t_in.model {
                        existing.model = Self::canonical_model_route(raw_model);
                    }
                    if let Some(paused) = t_in.paused {
                        if paused {
                            if !matches!(existing.status, Status::Queued | Status::Paused)
                                || existing.exec_session_id.is_some()
                            {
                                return Err(OrchestratorError::new(
                                    ErrorCode::InvalidInput,
                                    format!(
                                        "paused 仅接受未开始（queued/paused）任务；任务 {existing_id} 当前 {} 不允许暂停",
                                        existing.status
                                    ),
                                ));
                            }
                            let was_paused = existing.status == Status::Paused;
                            let reason = t_in
                                .pause_reason
                                .clone()
                                .and_then(trim_opt)
                                .unwrap_or_else(|| {
                                    if was_paused {
                                        existing
                                            .pause_reason
                                            .clone()
                                            .unwrap_or_else(|| "项目管理器重构暂缓".into())
                                    } else {
                                        "项目管理器重构暂缓".into()
                                    }
                                });
                            existing.mark_paused(reason, PauseSource::Manager);
                            if !was_paused {
                                auto_paused_ids.push(existing.id.clone());
                            }
                        } else if existing.status == Status::Paused {
                            if existing.exec_session_id.is_some() {
                                return Err(OrchestratorError::new(
                                    ErrorCode::InvalidInput,
                                    format!(
                                        "任务 {existing_id} 已有执行会话，恢复请用 task_start 保证会话真唤醒"
                                    ),
                                ));
                            }
                            existing.clear_pause();
                            existing.status = Status::Queued;
                        }
                    }
                    existing.updated_at = stamp;
                    changed_task_ids.insert(existing_id.clone());
                } else {
                    let content = t_in.content.and_then(trim_opt).ok_or_else(|| {
                        OrchestratorError::new(
                            ErrorCode::InvalidInput,
                            "new task in upsertTasks requires content",
                        )
                    })?;
                    let attachments =
                        validate_task_attachments(t_in.attachments.unwrap_or_default())?;
                    let title = t_in
                        .title
                        .and_then(trim_opt)
                        .unwrap_or_else(|| auto_title(&content));
                    let tid = match req_id {
                        Some(custom) if !other_ids.contains(&custom) => custom,
                        Some(colliding) => {
                            return Err(OrchestratorError::new(
                                ErrorCode::InvalidInput,
                                format!("task id {colliding} already belongs to another project"),
                            ));
                        }
                        None => uuid::Uuid::new_v4().to_string(),
                    };
                    let is_paused = t_in.paused.unwrap_or(false);
                    let model = t_in.model.as_deref().and_then(Self::canonical_model_route);
                    if is_paused {
                        auto_paused_ids.push(tid.clone());
                    }
                    proj_tasks.insert(
                        tid.clone(),
                        TaskRecord {
                            id: tid.clone(),
                            title,
                            content,
                            attachments,
                            status: if is_paused {
                                Status::Paused
                            } else {
                                Status::Queued
                            },
                            project: project_root.clone(),
                            directory: dir.clone(),
                            run_mode: t_in.run_mode.unwrap_or_default(),
                            worktree_branch: None,
                            worktree_path: None,
                            global_session_id: default_global_sid.clone(),
                            project_session_id: default_project_sid.clone(),
                            exec_session_id: None,
                            phase: TaskPhase::Dev,
                            test_session_id: None,
                            test_model: None,
                            test_round: 0,
                            test_nudge_count: 0,
                            skip_test: t_in.skip_test.unwrap_or(false),
                            pending_acceptance_feedback: None,
                            source: None,
                            goal_id: t_in.goal_id.and_then(trim_opt),
                            batch: t_in.batch.and_then(trim_opt),
                            priority: t_in.priority,
                            order: t_in.order.unwrap_or(0),
                            structure_review: None,
                            depends_on: t_in
                                .depends_on
                                .unwrap_or_default()
                                .into_iter()
                                .filter_map(trim_opt)
                                .collect(),
                            pause_reason: if is_paused {
                                t_in.pause_reason
                                    .clone()
                                    .and_then(trim_opt)
                                    .or_else(|| Some("项目管理器暂缓".into()))
                            } else {
                                None
                            },
                            pause_source: if is_paused {
                                Some(PauseSource::Manager)
                            } else {
                                None
                            },
                            paused_at: if is_paused { Some(stamp) } else { None },
                            model,
                            escalation_index: 0,
                            model_history: Vec::new(),
                            needs_review: t_in.needs_review.unwrap_or(false),
                            acknowledged: false,
                            auto_retries: 0,

                            needs_attention: false,
                            attention_reason: None,
                            risk_notes: Vec::new(),
                            assumptions: Vec::new(),
                            next_retry_at: None,
                            retry_budget_used: 0,
                            questions: Vec::new(),
                            report: None,
                            reports: Vec::new(),
                            created_at: stamp,
                            updated_at: stamp,
                            ..Default::default()
                        },
                    );
                    changed_task_ids.insert(tid);
                }
            }

            // 7a. Split unstarted tasks into independently verifiable parts and rewire downstream deps.
            for split in input.split_tasks {
                let src_id = split.task_id.trim().to_string();
                let Some(src) = proj_tasks.get(&src_id).cloned() else {
                    return Err(OrchestratorError::new(
                        ErrorCode::TaskNotFound,
                        format!("split source task {src_id} not found in project"),
                    ));
                };
                if !structure::is_unstarted(&src) {
                    return Err(OrchestratorError::new(
                        ErrorCode::TaskRunning,
                        format!(
                            "splitTasks 只接受未开始 queued 任务；{src_id} 当前 {}",
                            src.status
                        ),
                    ));
                }
                if split.into.is_empty() {
                    return Err(OrchestratorError::new(
                        ErrorCode::InvalidInput,
                        "splitTasks.into 至少需要 1 张子任务",
                    ));
                }
                let link_mode = split
                    .link_downstream
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or("all")
                    .to_string();
                if !matches!(link_mode.as_str(), "all" | "any") {
                    return Err(OrchestratorError::new(
                        ErrorCode::InvalidInput,
                        format!(
                            "splitTasks.linkDownstream 只支持 all 或 any（收到 {link_mode:?}）"
                        ),
                    ));
                }
                let downstream: Vec<TaskRecord> = proj_tasks
                    .values()
                    .filter(|t| t.id != src_id && t.depends_on.iter().any(|d| d == &src_id))
                    .cloned()
                    .collect();
                for dep in &downstream {
                    if !structure::is_unstarted(dep) {
                        return Err(OrchestratorError::new(
                            ErrorCode::TaskRunning,
                            format!(
                                "无法拆分 {src_id}：下游任务 {} 已开始（{}），请先重连或等它完成",
                                dep.id, dep.status
                            ),
                        ));
                    }
                }
                audit_snapshots.push((
                    "structure-split".into(),
                    serde_json::to_string(&src).unwrap_or_default(),
                ));
                let mut new_ids: Vec<String> = Vec::new();
                for child in split.into {
                    let content = child.content.and_then(trim_opt).ok_or_else(|| {
                        OrchestratorError::new(
                            ErrorCode::InvalidInput,
                            "splitTasks 的每张子任务都需要 content",
                        )
                    })?;
                    let tid = match child.id.and_then(trim_opt) {
                        Some(custom)
                            if !other_ids.contains(&custom)
                                && !proj_tasks.contains_key(&custom) =>
                        {
                            custom
                        }
                        Some(colliding) => {
                            return Err(OrchestratorError::new(
                                ErrorCode::InvalidInput,
                                format!("split 子任务 id {colliding} 已被占用"),
                            ));
                        }
                        None => uuid::Uuid::new_v4().to_string(),
                    };
                    let title = child
                        .title
                        .and_then(trim_opt)
                        .unwrap_or_else(|| auto_title(&content));
                    let mut depends_on: Vec<String> = child
                        .depends_on
                        .unwrap_or_else(|| src.depends_on.clone())
                        .into_iter()
                        .filter_map(trim_opt)
                        .filter(|d| d != &tid && d != &src_id)
                        .collect();
                    depends_on.dedup();
                    let is_paused = child.paused.unwrap_or(false);
                    proj_tasks.insert(
                        tid.clone(),
                        TaskRecord {
                            id: tid.clone(),
                            title,
                            content,
                            attachments: validate_task_attachments(
                                child.attachments.unwrap_or_default(),
                            )?,
                            status: if is_paused {
                                Status::Paused
                            } else {
                                Status::Queued
                            },
                            project: src.project.clone(),
                            directory: src.directory.clone(),
                            run_mode: child.run_mode.unwrap_or(src.run_mode),
                            worktree_branch: None,
                            worktree_path: None,
                            global_session_id: src.global_session_id.clone(),
                            project_session_id: src.project_session_id.clone(),
                            exec_session_id: None,
                            phase: TaskPhase::Dev,
                            test_session_id: None,
                            test_model: None,
                            test_round: 0,
                            test_nudge_count: 0,
                            skip_test: child.skip_test.unwrap_or(src.skip_test),
                            pending_acceptance_feedback: None,
                            source: src.source.clone(),
                            goal_id: child
                                .goal_id
                                .and_then(trim_opt)
                                .or_else(|| src.goal_id.clone()),
                            batch: child.batch.and_then(trim_opt).or_else(|| src.batch.clone()),
                            priority: child.priority.or(src.priority),
                            order: child.order.unwrap_or(src.order),
                            structure_review: None,
                            depends_on,
                            pause_reason: if is_paused {
                                child
                                    .pause_reason
                                    .and_then(trim_opt)
                                    .or_else(|| Some("拆分后暂缓".into()))
                            } else {
                                None
                            },
                            model: child
                                .model
                                .as_deref()
                                .and_then(Self::canonical_model_route)
                                .or_else(|| src.model.clone()),
                            escalation_index: 0,
                            model_history: Vec::new(),
                            needs_review: child.needs_review.unwrap_or(src.needs_review),
                            acknowledged: false,
                            auto_retries: 0,
                            questions: Vec::new(),
                            report: None,
                            reports: Vec::new(),
                            created_at: stamp,
                            updated_at: stamp,
                            ..Default::default()
                        },
                    );
                    new_ids.push(tid);
                }
                // 下游重连：all → 依赖全部子任务；any → 只依赖首个子任务
                let replacement: Vec<String> = if link_mode == "any" {
                    vec![new_ids[0].clone()]
                } else {
                    new_ids.clone()
                };
                for task in proj_tasks.values_mut() {
                    if task.id == src_id || !task.depends_on.iter().any(|d| d == &src_id) {
                        continue;
                    }
                    let mut next: Vec<String> = Vec::new();
                    for dep in task.depends_on.drain(..) {
                        if dep == src_id {
                            for r in &replacement {
                                if !next.contains(r) {
                                    next.push(r.clone());
                                }
                            }
                        } else if !next.contains(&dep) {
                            next.push(dep);
                        }
                    }
                    task.depends_on = next;
                    task.updated_at = stamp;
                    changed_task_ids.insert(task.id.clone());
                }
                proj_tasks.remove(&src_id);
                deleted_ids.push(src_id.clone());
                changed_task_ids.insert(src_id);
                for id in &new_ids {
                    changed_task_ids.insert(id.clone());
                }
            }

            // 7b. Auto-prune empty auto-goals and goals whose tasks were all removed/reassigned in this refactor.
            let referenced_goals: HashSet<String> = proj_tasks
                .values()
                .filter_map(|t| t.goal_id.clone())
                .collect();
            let mut pruned_empty_goal_ids: Vec<String> = Vec::new();
            let prune_goals: HashSet<String> = graph
                .goals
                .iter()
                .filter(|g| {
                    if referenced_goals.contains(&g.id) {
                        return false;
                    }
                    if g.id.starts_with(graph::AUTO_GOAL_PREFIX) {
                        return true;
                    }
                    let emptied_here = goals_with_tasks_before.contains(&g.id)
                        && !explicitly_upserted_goals.contains(&g.id);
                    if emptied_here {
                        pruned_empty_goal_ids.push(g.id.clone());
                    }
                    emptied_here
                })
                .map(|g| g.id.clone())
                .collect();
            if !prune_goals.is_empty() {
                graph.goals.retain(|g| !prune_goals.contains(&g.id));
                for g in &mut graph.goals {
                    g.depends_on.retain(|d| !prune_goals.contains(d));
                }
                for gate in &mut graph.gates {
                    gate.goal_ids.retain(|gid| !prune_goals.contains(gid));
                    for gid in &prune_goals {
                        gate.decisions.remove(gid);
                    }
                }
            }
            let mut empty_goal_ids: Vec<String> = graph
                .goals
                .iter()
                .filter(|g| !referenced_goals.contains(&g.id))
                .map(|g| g.id.clone())
                .collect();
            empty_goal_ids.sort();
            if input_has_custom_gate && !input_upserted_auto_gate {
                graph.gates.retain(|g| g.id != graph::AUTO_GATE_ID);
                for g in &mut graph.goals {
                    g.depends_on.retain(|d| d != graph::AUTO_GATE_ID);
                }
            }

            // 8. 结构审视留痕：reviewSummary 写 lastStructureReview 并清掉本项目的待审视 hold。
            let review_summary_out: Option<String> =
                match input.review_summary.as_deref().map(str::trim) {
                    Some(summary) if !summary.is_empty() => {
                        if summary.chars().count() > structure::MAX_REVIEW_SUMMARY_CHARS {
                            return Err(OrchestratorError::new(
                                ErrorCode::InvalidInput,
                                format!(
                                    "reviewSummary 超过 {} 字符上限",
                                    structure::MAX_REVIEW_SUMMARY_CHARS
                                ),
                            ));
                        }
                        Some(summary.to_string())
                    }
                    _ => None,
                };
            let mut cleared_review_count = 0usize;
            if review_summary_out.is_some() {
                for task in proj_tasks.values_mut() {
                    if let Some(hold) = task.structure_review.as_mut()
                        && hold.pending
                    {
                        hold.pending = false;
                        cleared_review_count += 1;
                        changed_task_ids.insert(task.id.clone());
                    }
                }
            }

            // 9. Validate combined DAG & task-to-goal references BEFORE any disk write.
            graph::validate_graph(&graph)?;
            let valid_goals: HashSet<&str> = graph.goals.iter().map(|g| g.id.as_str()).collect();
            let tasks_vec: Vec<TaskRecord> = proj_tasks.values().cloned().collect();
            for t in &tasks_vec {
                if let Some(gid) = t.goal_id.as_deref()
                    && !valid_goals.contains(gid)
                {
                    return Err(OrchestratorError::new(
                        ErrorCode::InvalidInput,
                        format!("task {} references unknown goal {gid}", t.id),
                    ));
                }
            }
            graph::validate_task_dependencies(&tasks_vec)?;

            // 10. Persist validated graph & task mutations.
            if let Some(summary) = &review_summary_out {
                let mut ids: Vec<String> = changed_task_ids.iter().cloned().collect();
                ids.sort();
                graph.last_structure_review = Some(LastStructureReview {
                    at: stamp,
                    summary: summary.clone(),
                    changed_task_ids: ids,
                    cleared_review_count,
                });
            }
            graph.updated_at = stamp;
            self.store.upsert_graph(&graph)?;
            for t in &tasks_vec {
                self.store.upsert_task(t)?;
            }
            for rm in &deleted_ids {
                let _ = self.store.delete_task(rm);
            }
            // 审计：结构审视摘要与合并/拆分/删除前的任务快照（复用 decisions_audit 表）。
            if let Some(summary) = &review_summary_out {
                let detail = serde_json::json!({
                    "summary": summary,
                    "changedTaskIds": changed_task_ids.iter().cloned().collect::<Vec<_>>(),
                    "clearedReviewCount": cleared_review_count,
                    "warnings": warnings.clone(),
                });
                let decision = AutoDecision::new(
                    "structure-review",
                    "manager-structure-review",
                    SafetyGateLevel::L0Safe,
                    detail.to_string(),
                    stamp,
                )
                .for_project(&project_root);
                let _ = self.store.append_decision_audit(&decision);
            }
            for (action, detail) in &audit_snapshots {
                let decision = AutoDecision::new(
                    action.clone(),
                    "manager-structure-review",
                    SafetyGateLevel::L0Safe,
                    detail.clone(),
                    stamp,
                )
                .for_project(&project_root);
                let _ = self.store.append_decision_audit(&decision);
            }
            (
                graph,
                tasks_vec,
                merged_count,
                deleted_ids,
                pruned_empty_goal_ids,
                empty_goal_ids,
                review_summary_out,
                warnings,
            )
        };

        for tid in &auto_paused_ids {
            if let Ok(Some(task)) = self.store.get_task(tid) {
                notify_user_auto_paused(&task);
            }
        }
        let auto_started = if input.auto_start.unwrap_or(true) {
            self.schedule_ready_tasks(&project_root).await
        } else {
            Vec::new()
        };

        // Reload updated tasks if any auto-started.
        let final_tasks = if auto_started.is_empty() {
            saved_tasks
        } else {
            self.list_tasks(Some(&project_root), None, None)?
        };

        let is_git = git::is_git_repo(Path::new(&project_root)).await;
        let max_concurrent = if is_git {
            MAX_CONCURRENT_PER_PROJECT
        } else {
            1
        };
        let post_tasks: Vec<TaskRecord> = final_tasks
            .iter()
            .filter(|t| t.project == project_root)
            .cloned()
            .collect();
        let diagnostics = structure::diagnose(Some(&saved_graph), &post_tasks, max_concurrent);

        Ok(RefactorPlanResult {
            graph: saved_graph,
            tasks: final_tasks,
            merged_count,
            removed_task_ids,
            auto_started,
            pruned_empty_goal_ids,
            empty_goal_ids,
            review_summary: review_summary_out,
            warnings,
            diagnostics: Some(diagnostics),
        })
    }

    /// 任务文本/问题声明是否触及安全敏感面（安全门：不自动答复、不自动接受、不自动继续）。
    fn gate_safety_signal(
        autonomy: &AutonomyConfig,
        goal_ids: &[String],
        tasks: &[TaskRecord],
    ) -> Option<String> {
        for t in tasks {
            if !t
                .goal_id
                .as_deref()
                .is_some_and(|g| goal_ids.iter().any(|x| x == g))
            {
                continue;
            }
            if let Some(cat) =
                autonomy.safety_category(None, &format!("{} {}", t.title, t.content))
            {
                return Some(cat);
            }
            for q in &t.questions {
                if let Some(cat) = autonomy.safety_category(q.safety.as_deref(), &q.text) {
                    return Some(cat);
                }
            }
        }
        None
    }

    /// 自动接受已通过 AI 冒烟验收的 gate（L2+ 且 gate 允许自动接受、非安全敏感、未跳过自动验收）。
    /// L2 记复议窗口，窗口内用户仍可 reject 覆写；L3 无窗口立即生效。返回是否发生自动接受。
    pub async fn try_auto_accept_gate(&self, project: &str, gate_id: &str) -> bool {
        let autonomy = self.autonomy();
        if !autonomy.level.auto_accepts_gates() {
            return false;
        }
        let project_root = project.trim();
        let stamp = now_ms();
        let mut safety_blocked: Option<(String, String)> = None;
        let outcome: Option<(Vec<String>, String, Vec<String>)> = {
            let _graph_guard = self.graph_locks.lock(project_root).await;
            let Ok(Some(mut graph)) = self.store.get_graph(project_root) else {
                return false;
            };
            let Ok(all_tasks) = self.store.list_tasks() else {
                return false;
            };
            let proj_tasks: Vec<TaskRecord> = all_tasks
                .into_iter()
                .filter(|t| t.project == project_root)
                .collect();
            let Some(gate) = graph.gates.iter_mut().find(|g| g.id == gate_id) else {
                return false;
            };
            let safety_cat = Self::gate_safety_signal(&autonomy, &gate.goal_ids, &proj_tasks);
            if gate.safety_sensitive || safety_cat.is_some() {
                let cat = safety_cat.unwrap_or_else(|| "已标记安全敏感".to_string());
                let title = gate.title.clone();
                let gids = gate.goal_ids.clone();
                let reason = format!(
                    "验收圈「{title}」触及安全敏感面（{cat}），保持人工验收（不自动接受）"
                );
                if !gate.risk_notes.iter().any(|n| n == &reason) {
                    gate.risk_notes.push(reason.clone());
                }
                if !gate.safety_sensitive {
                    gate.safety_sensitive = true;
                    gate.updated_at = stamp;
                }
                graph.updated_at = stamp;
                let _ = self.store.upsert_graph(&graph);
                for t in &proj_tasks {
                    if t
                        .goal_id
                        .as_deref()
                        .is_some_and(|g| gids.iter().any(|x| x == g))
                    {
                        let _ = self.store.mutate_task(&t.id, |rec| {
                            rec.mark_attention(reason.clone());
                            rec.push_risk_note(reason.clone());
                            Ok(())
                        });
                    }
                }
                safety_blocked = Some((title, cat));
                None
            } else if !gate.auto_accept
                || gate.skip_acceptance
                || !graph::is_gate_ready_for_human(gate)
            {
                return false;
            } else {
                let accepted_ids: Vec<String> = gate
                    .goal_ids
                    .iter()
                    .filter(|gid| graph::is_goal_ready_for_gate(gate, gid, &proj_tasks))
                    .cloned()
                    .collect();
                if accepted_ids.is_empty() {
                    return false;
                }
                for gid in &accepted_ids {
                    gate.decisions.insert(
                        gid.clone(),
                        GateDecision {
                            verdict: GateVerdict::Accepted,
                            note: Some("自动验收接受（AI 冒烟通过）；复议窗口内人工可 reject 覆写".to_string()),
                            source: Some("auto".to_string()),
                            approved_by: Some(format!("autonomy:{}", autonomy.level.as_str())),
                            at: stamp,
                        },
                    );
                }
                gate.review_window_until = if autonomy.level.keeps_review_window() {
                    Some(stamp + autonomy.acceptance_review_window_ms.max(0))
                } else {
                    None
                };
                gate.updated_at = stamp;
                let gate_title = gate.title.clone();
                graph.updated_at = stamp;
                if self.store.upsert_graph(&graph).is_err() {
                    return false;
                }
                let accepted_set: HashSet<&str> = accepted_ids.iter().map(String::as_str).collect();
                let mut ack_sids: Vec<String> = Vec::new();
                for t in &proj_tasks {
                    if t.goal_id.as_deref().is_some_and(|g| accepted_set.contains(g)) {
                        let _ = self.store.mutate_task(&t.id, |rec| {
                            rec.acknowledged = true;
                            Ok(())
                        });
                        if let Some(sid) = &t.exec_session_id {
                            ack_sids.push(sid.clone());
                        }
                    }
                }
                Some((accepted_ids, gate_title, ack_sids))
            }
        };
        if let Some((title, cat)) = safety_blocked {
            self.record_decision(
                AutoDecision::autonomy(
                    "acceptance-safety-gate-human",
                    "system",
                    format!("验收圈「{title}」触及安全敏感面（{cat}），拒绝自动接受，保持人工验收并标 needsAttention"),
                    stamp,
                )
                .for_project(project_root.to_string())
                .for_gate(gate_id.to_string()),
            );
            return false;
        }
        let Some((accepted_ids, gate_title, ack_sids)) = outcome else {
            return false;
        };
        for sid in &ack_sids {
            self.clear_sidebar_shown(Some(sid));
        }
        self.record_decision(
            AutoDecision::autonomy(
                "acceptance-auto-accept",
                "auto",
                format!(
                    "验收圈「{gate_title}」通过 AI 冒烟验收，按自治等级 {} 自动接受目标 {accepted_ids:?}",
                    autonomy.level.as_str()
                ),
                stamp,
            )
            .for_project(project_root.to_string())
            .for_gate(gate_id.to_string()),
        );
        let _ = self.schedule_ready_tasks(project_root).await;
        true
    }

    /// 熔断/未裁决/阶梯耗尽时的风险放行：自动写 Accepted + riskNotes + needsAttention，
    /// 放行下游与验收（事后仍可 reject 打回）。安全敏感 gate 永远不自动接受。
    async fn auto_risk_accept_gate(
        &self,
        project_root: &str,
        gate_id: &str,
        risk_note: &str,
        action: &str,
    ) -> bool {
        let autonomy = self.autonomy();
        let stamp = now_ms();
        let mut safety_blocked: Option<String> = None;
        let outcome: Option<String> = {
            let _graph_guard = self.graph_locks.lock(project_root).await;
            let Ok(Some(mut graph)) = self.store.get_graph(project_root) else {
                return false;
            };
            let proj_tasks: Vec<TaskRecord> = self
                .store
                .list_tasks()
                .unwrap_or_default()
                .into_iter()
                .filter(|t| t.project == project_root)
                .collect();
            let Some(gate) = graph.gates.iter_mut().find(|g| g.id == gate_id) else {
                return false;
            };
            let gate_goal_ids = gate.goal_ids.clone();
            let title = gate.title.clone();
            let safety_cat = Self::gate_safety_signal(&autonomy, &gate_goal_ids, &proj_tasks);
            if gate.safety_sensitive || safety_cat.is_some() {
                let cat = safety_cat.unwrap_or_else(|| "已标记安全敏感".to_string());
                let reason = format!(
                    "验收圈「{title}」触及安全敏感面（{cat}），保持人工验收（不自动接受）"
                );
                gate.safety_sensitive = true;
                gate.acceptance_state = AcceptanceState::Blocked;
                gate.acceptance_last_note = Some(reason.clone());
                if !gate.risk_notes.iter().any(|n| n == &reason) {
                    gate.risk_notes.push(reason.clone());
                }
                gate.updated_at = stamp;
                graph.updated_at = stamp;
                let _ = self.store.upsert_graph(&graph);
                for t in &proj_tasks {
                    if t.goal_id
                        .as_deref()
                        .is_some_and(|g| gate_goal_ids.iter().any(|x| x == g))
                    {
                        let _ = self.store.mutate_task(&t.id, |rec| {
                            rec.mark_attention(reason.clone());
                            rec.push_risk_note(reason.clone());
                            Ok(())
                        });
                    }
                }
                safety_blocked = Some(cat);
                None
            } else {
                for gid in &gate.goal_ids {
                    gate.decisions.insert(
                        gid.clone(),
                        GateDecision {
                            verdict: GateVerdict::Accepted,
                            note: Some(format!("自动风险接受：{risk_note}（可事后 reject 打回）")),
                            source: Some("auto-risk".to_string()),
                            approved_by: Some(format!("autonomy:{}", autonomy.level.as_str())),
                            at: stamp,
                        },
                    );
                }
                if !gate.risk_notes.iter().any(|n| n == risk_note) {
                    gate.risk_notes.push(risk_note.to_string());
                }
                gate.review_window_until = if autonomy.level.keeps_review_window() {
                    Some(stamp + autonomy.acceptance_review_window_ms.max(0))
                } else {
                    None
                };
                gate.acceptance_state = AcceptanceState::ReadyForHuman;
                gate.acceptance_nudge_count = 0;
                gate.acceptance_auto_retries = 0;
                gate.updated_at = stamp;
                graph.updated_at = stamp;
                let _ = self.store.upsert_graph(&graph);
                let attention = format!("验收圈「{title}」{risk_note}，已按风险标记放行，请人工复核");
                let mut ack_sids = Vec::new();
                for t in &proj_tasks {
                    if t.goal_id
                        .as_deref()
                        .is_some_and(|g| gate_goal_ids.iter().any(|x| x == g))
                    {
                        let _ = self.store.mutate_task(&t.id, |rec| {
                            rec.mark_attention(attention.clone());
                            rec.push_risk_note(risk_note.to_string());
                            if rec.status == Status::Done {
                                rec.acknowledged = !rec.needs_review;
                            }
                            Ok(())
                        });
                        if let Some(sid) = &t.exec_session_id {
                            ack_sids.push(sid.clone());
                        }
                    }
                }
                for sid in &ack_sids {
                    self.clear_sidebar_shown(Some(sid));
                }
                Some(title)
            }
        };
        if let Some(cat) = safety_blocked {
            self.record_decision(
                AutoDecision::autonomy(
                    "acceptance-safety-gate-human",
                    "system",
                    format!("验收圈「{gate_id}」触及安全敏感面（{cat}），拒绝风险自动接受，保持人工验收并标 needsAttention"),
                    stamp,
                )
                .for_project(project_root.to_string())
                .for_gate(gate_id.to_string()),
            );
            return false;
        }
        let Some(title) = outcome else {
            return false;
        };
        self.record_decision(
            AutoDecision::autonomy(
                action,
                "auto-risk",
                format!(
                    "验收圈「{title}」{risk_note}，按自治等级 {} 自动风险接受并标记 needsAttention/riskNotes",
                    autonomy.level.as_str()
                ),
                stamp,
            )
            .for_project(project_root.to_string())
            .for_gate(gate_id.to_string()),
        );
        let _ = self.schedule_ready_tasks(project_root).await;
        true
    }
    /// Check whether any acceptance gate in `project` now has all linked goals done (tested)
    /// and should launch or re-enter its Acceptance Session.
    /// Must NOT be called while holding `task_locks`.
    pub async fn maybe_start_gate_acceptance(&self, project: &str) -> Vec<String> {
        let project_root = project.trim();
        if project_root.is_empty() {
            return Vec::new();
        }
        let eligible_gates: Vec<String> = {
            let _graph_guard = self.graph_locks.lock(project_root).await;
            let Some(graph) = self.store.get_graph(project_root).ok().flatten() else {
                return Vec::new();
            };
            let proj_tasks: Vec<TaskRecord> = self
                .store
                .list_tasks()
                .unwrap_or_default()
                .into_iter()
                .filter(|t| t.project == project_root)
                .collect();
            graph
                .gates
                .iter()
                .filter(|gate| {
                    !gate.skip_acceptance
                        && !gate.goal_ids.is_empty()
                        && matches!(
                            gate.acceptance_state,
                            AcceptanceState::Idle | AcceptanceState::Rejected
                        )
                        && gate
                            .goal_ids
                            .iter()
                            .all(|gid| graph::is_goal_done(gid, &proj_tasks))
                        && gate.goal_ids.iter().any(|gid| {
                            !matches!(
                                gate.decisions.get(gid).map(|d| d.verdict),
                                Some(GateVerdict::Accepted)
                            )
                        })
                })
                .map(|g| g.id.clone())
                .collect()
        };
        let mut started = Vec::new();
        for gid in eligible_gates {
            if self.start_gate_acceptance(project_root, &gid).await.is_ok() {
                started.push(gid);
            }
        }
        started
    }

    /// Launch or wake the per-gate Acceptance Session (reusing task-exec preset).
    /// Must NOT be called while holding `task_locks`.
    pub async fn start_gate_acceptance(
        &self,
        project: &str,
        gate_id: &str,
    ) -> Result<ProjectGraph> {
        self.start_gate_acceptance_inner(project, gate_id, false, None, None, true)
            .await
    }

    async fn start_gate_acceptance_inner(
        &self,
        project: &str,
        gate_id: &str,
        force_new_session: bool,
        model_override: Option<String>,
        handoff_note: Option<&str>,
        reset_retries: bool,
    ) -> Result<ProjectGraph> {
        let project_root = self.resolve_path(project)?.to_string_lossy().to_string();
        let gid = gate_id.trim();
        let (
            gate_snapshot,
            goal_inputs,
            acc_dir,
            worktree_notes,
            unique_dirs,
            acc_model,
            is_followup,
            acceptance_attachments,
        ) = {
            let _graph_guard = self.graph_locks.lock(&project_root).await;
            let graph = self.store.get_graph(&project_root)?.ok_or_else(|| {
                OrchestratorError::new(ErrorCode::TaskNotFound, "project graph not found")
            })?;
            let gate = graph
                .gates
                .iter()
                .find(|g| g.id == gid)
                .cloned()
                .ok_or_else(|| {
                    OrchestratorError::new(
                        ErrorCode::TaskNotFound,
                        format!("acceptance gate {gid} not found"),
                    )
                })?;
            let proj_tasks: Vec<TaskRecord> = self
                .store
                .list_tasks()?
                .into_iter()
                .filter(|t| t.project == project_root)
                .collect();
            let goal_map: HashMap<&str, &GoalNode> =
                graph.goals.iter().map(|g| (g.id.as_str(), g)).collect();
            let mut goal_inputs = Vec::new();
            let mut gate_tasks: Vec<&TaskRecord> = Vec::new();
            let mut dir_order: Vec<String> = Vec::new();
            let mut dir_seen: HashSet<String> = HashSet::new();
            let mut wt_lines: Vec<String> = Vec::new();
            for goal_id in &gate.goal_ids {
                let title = goal_map
                    .get(goal_id.as_str())
                    .map(|g| g.title.clone())
                    .unwrap_or_else(|| goal_id.clone());
                let tasks_for_goal: Vec<&TaskRecord> = proj_tasks
                    .iter()
                    .filter(|t| t.goal_id.as_deref() == Some(goal_id.as_str()))
                    .collect();
                let mut summary = String::new();
                for t in &tasks_for_goal {
                    gate_tasks.push(*t);
                    if dir_seen.insert(t.directory.clone()) {
                        dir_order.push(t.directory.clone());
                    }
                    if let Some(branch) = t.worktree_branch.as_deref() {
                        wt_lines.push(format!(
                            "任务 `{}`（{}）：目录 `{}` · 分支 `{branch}`",
                            t.id, t.title, t.directory
                        ));
                    }
                    let rep_excerpt = t
                        .report
                        .as_ref()
                        .map(|r| r.text.chars().take(600).collect::<String>())
                        .unwrap_or_else(|| "（无汇报摘要）".into());
                    summary.push_str(&format!(
                        "- 任务 `{}` · {}（目录 `{}`）\n  最新汇报：{}\n",
                        t.id, t.title, t.directory, rep_excerpt
                    ));
                }
                if summary.is_empty() {
                    summary.push_str("- （该目标下无关联任务）\n");
                }
                goal_inputs.push(briefs::AcceptanceGoalBriefInput {
                    goal_id: goal_id.clone(),
                    goal_title: title,
                    tasks_summary: summary,
                });
            }
            let (acc_dir, worktree_notes) = if dir_order.len() == 1 {
                (dir_order[0].clone(), Vec::new())
            } else {
                (project_root.clone(), wt_lines)
            };
            let resolved_model = self.resolve_acceptance_model(&gate_tasks)?;
            let mut attachment_union: Vec<TaskAttachment> = Vec::new();
            let mut seen_attachments: HashSet<String> = HashSet::new();
            for t in &gate_tasks {
                for a in &t.attachments {
                    if seen_attachments.insert(a.attachment_id().to_string()) {
                        attachment_union.push(a.clone());
                    }
                }
            }
            attachment_union.truncate(crate::models::MAX_TASK_ATTACHMENTS);
            let acc_model = match model_override {
                Some(m) => match Self::canonical_model_route(&m) {
                    Some(route)
                        if Self::route_is_configured(
                            &self.store.load_routing().unwrap_or_default(),
                            &route,
                            DispatchScope::Acceptance,
                        ) =>
                    {
                        Some(route)
                    }
                    _ => {
                        eprintln!(
                            "[routing] ignoring acceptance model override {m:?}; using {resolved_model}"
                        );
                        Some(resolved_model)
                    }
                },
                None => match gate.acceptance_model.as_deref() {
                    Some(cur)
                        if self.model_ladder_rank(cur)
                            > self.model_ladder_rank(&resolved_model) =>
                    {
                        Some(cur.to_string())
                    }
                    _ => Some(resolved_model),
                },
            };
            let is_followup = !force_new_session && gate.acceptance_session_id.is_some();
            (
                gate,
                goal_inputs,
                acc_dir,
                worktree_notes,
                dir_order,
                acc_model,
                is_followup,
                attachment_union,
            )
        };

        let mut diff_summaries: Vec<(String, String)> = Vec::new();
        for d in &unique_dirs {
            if let Some(diff) = git::diff_summary(Path::new(d)).await {
                diff_summaries.push((d.clone(), diff));
            }
        }

        let acc_sid = if force_new_session {
            self.create_exec_session(&acc_dir).await?.session_id
        } else {
            match gate_snapshot.acceptance_session_id.clone() {
                Some(existing) => existing,
                None => self.create_exec_session(&acc_dir).await?.session_id,
            }
        };
        if let Some(route) = acc_model.as_deref()
            && let Err(err) = self
                .apply_session_model(&acc_sid, route, DispatchScope::Acceptance)
                .await
        {
            eprintln!(
                "[routing] acceptance session {acc_sid} model {route} could not be applied: {}",
                err.message
            );
            return Err(err);
        }
        let base_brief = briefs::acceptance_session_brief(
            &project_root,
            &gate_snapshot,
            &goal_inputs,
            &worktree_notes,
            &diff_summaries,
            is_followup,
            &acceptance_attachments,
        );
        let brief = match handoff_note {
            Some(note) => format!("{note}\n\n{base_brief}"),
            None => base_brief,
        };
        self.bridge
            .deliver_message(DeliverMessageRequest {
                session_id: acc_sid.clone(),
                text: brief,
                source: MessageSourceKind::TaskManager,
                attachments: acceptance_attachments,
            })
            .await?;

        let updated_graph = {
            let _graph_guard = self.graph_locks.lock(&project_root).await;
            let mut graph = self.store.get_graph(&project_root)?.ok_or_else(|| {
                OrchestratorError::new(ErrorCode::TaskNotFound, "project graph not found")
            })?;
            let stamp = now_ms();
            if let Some(gate) = graph.gates.iter_mut().find(|g| g.id == gid) {
                gate.acceptance_session_id = Some(acc_sid.clone());
                gate.acceptance_model = acc_model.clone();
                gate.acceptance_state = AcceptanceState::Running;
                gate.acceptance_nudge_count = 0;
                if reset_retries {
                    gate.acceptance_auto_retries = 0;
                }
                gate.acceptance_last_note = handoff_note.map(|n| n.chars().take(240).collect());
                gate.updated_at = stamp;
            }
            graph.updated_at = stamp;
            self.store.upsert_graph(&graph)?;
            graph
        };

        let _ = self
            .bridge
            .ensure_workspace_seat(EnsureWorkspaceSeatRequest {
                path: project_root.clone(),
                title: basename_of(&project_root),
                session_ids: vec![acc_sid.clone()],
            })
            .await;
        self.clear_sidebar_shown(Some(&acc_sid));
        Ok(updated_graph)
    }

    /// Handle `task_acceptance_submit` from an Acceptance Session (or Project/General).
    /// 一键启动人工测试文档里的全部命令：在用户生产桌面执行（不进 agent 桌面），逐条收集输出。
    pub async fn launch_acceptance_guide(
        &self,
        project: &str,
        gate_id: &str,
    ) -> Result<GuideLaunchResult> {
        let project_root = self.resolve_path(project)?;
        let graph = self
            .store
            .get_graph(&project_root.to_string_lossy())?
            .ok_or_else(|| {
                OrchestratorError::new(ErrorCode::TaskNotFound, "project graph not found")
            })?;
        let gate_id = gate_id.trim();
        let guide = graph
            .gates
            .iter()
            .find(|g| g.id == gate_id)
            .and_then(|g| g.manual_guide.as_ref())
            .ok_or_else(|| {
                OrchestratorError::new(
                    ErrorCode::TaskNotFound,
                    format!("验收圈 {gate_id} 没有人工测试文档"),
                )
            })?;
        let commands: Vec<&str> = guide
            .launch
            .iter()
            .map(|c| c.trim())
            .filter(|c| !c.is_empty())
            .collect();
        if commands.is_empty() {
            return Err(OrchestratorError::new(
                ErrorCode::InvalidInput,
                "人工测试文档里没有启动命令",
            ));
        }

        let seen_windows = prod_niri_window_ids().await;
        let mut ok = true;
        let mut output = String::new();
        for cmd in commands {
            output.push_str(&format!("$ {cmd}\n"));
            // AGENT_DESKTOP=0：钩子只导出 PROD_* 就返回，不会把窗口改投到 agent 桌面（否则用户看不见）。
            let spawned = Command::new("bash")
                .arg("-lc")
                .arg(format!("{GUIDE_LAUNCH_PRELUDE}; {cmd}"))
                .current_dir(&project_root)
                .env("AGENT_DESKTOP", "0")
                .stdin(Stdio::null())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .kill_on_drop(true)
                .spawn();
            let mut child = match spawned {
                Ok(c) => c,
                Err(e) => {
                    ok = false;
                    output.push_str(&format!("启动失败：{e}\n\n"));
                    continue;
                }
            };
            let (out_buf, mut out_task) = spawn_pipe_drain(child.stdout.take());
            let (err_buf, mut err_task) = spawn_pipe_drain(child.stderr.take());
            // 只等 shell 自身退出，不等后台子进程关管道（setsid/xdg-open 常继承 stdout/stderr）。
            match tokio::time::timeout(Duration::from_secs(GUIDE_LAUNCH_TIMEOUT_SECS), child.wait())
                .await
            {
                Ok(Ok(status)) => {
                    let _ = tokio::time::timeout(Duration::from_millis(150), async {
                        let _ = tokio::join!(&mut out_task, &mut err_task);
                    })
                    .await;
                    out_task.abort();
                    err_task.abort();
                    let so = String::from_utf8_lossy(&out_buf.lock().unwrap()).into_owned();
                    let se = String::from_utf8_lossy(&err_buf.lock().unwrap()).into_owned();
                    let text = format!("{so}{se}");
                    let text = text.trim();
                    if !text.is_empty() {
                        output.push_str(&clip_launch_output(text));
                        output.push('\n');
                    }
                    if !status.success() {
                        ok = false;
                        output.push_str(&format!("[退出码 {}]\n", status.code().unwrap_or(-1)));
                    }
                }
                Ok(Err(e)) => {
                    out_task.abort();
                    err_task.abort();
                    ok = false;
                    output.push_str(&format!("执行失败：{e}\n"));
                }
                Err(_) => {
                    let _ = child.kill().await;
                    out_task.abort();
                    err_task.abort();
                    ok = false;
                    output.push_str(&format!("[超时 {GUIDE_LAUNCH_TIMEOUT_SECS}s，已终止]\n"));
                }
            }
            output.push('\n');
        }
        if let Some(before) = seen_windows {
            tokio::spawn(reveal_launched_window(before));
        }
        Ok(GuideLaunchResult {
            gate_id: gate_id.to_string(),
            ok,
            output: output.trim_end().to_string(),
        })
    }

    pub async fn submit_acceptance(
        &self,
        input: AcceptanceSubmitInput,
        caller_session_id: Option<&str>,
        role: ToolRole,
    ) -> Result<AcceptanceSubmitResult> {
        let result = self
            .submit_acceptance_inner(input, caller_session_id, role)
            .await;
        if result.is_ok() {
            let _ = self.notify_tick().await;
        }
        result
    }

    async fn submit_acceptance_inner(
        &self,
        input: AcceptanceSubmitInput,
        caller_session_id: Option<&str>,
        role: ToolRole,
    ) -> Result<AcceptanceSubmitResult> {
        let project_root = self
            .resolve_path(&input.project)?
            .to_string_lossy()
            .to_string();
        let gate_id = input.gate_id.trim();
        if gate_id.is_empty() {
            return Err(OrchestratorError::new(
                ErrorCode::InvalidInput,
                "gateId is required",
            ));
        }
        let verdict = input.verdict.trim();
        if verdict != "pass" && verdict != "reject" {
            return Err(OrchestratorError::new(
                ErrorCode::InvalidInput,
                "verdict must be pass or reject",
            ));
        }
        let caller = caller_session_id.map(str::trim).filter(|s| !s.is_empty());
        let summary_opt = input.summary.and_then(trim_opt);

        if verdict == "pass" {
            let raw_guide = input.manual_guide.ok_or_else(|| {
                OrchestratorError::new(
                    ErrorCode::InvalidInput,
                    "验收通过（pass）必须提交完整的 manualGuide（启动命令 + 功能点清单 + 阅读清单 + 验收通过标准 + 改动文件 + 未做项）",
                )
            })?;
            let guide = ManualAcceptanceGuide {
                launch: raw_guide
                    .launch
                    .iter()
                    .map(|c| c.trim().to_string())
                    .filter(|c| !c.is_empty())
                    .collect(),
                device_notes: raw_guide.device_notes.trim().to_string(),
                features: raw_guide
                    .features
                    .into_iter()
                    .map(|f| FeaturePoint {
                        name: f.name.trim().to_string(),
                        how_to_test: f.how_to_test.trim().to_string(),
                        expected: f.expected.trim().to_string(),
                    })
                    .collect(),
                reading_list: raw_guide
                    .reading_list
                    .into_iter()
                    .map(|item| ReadingItem {
                        title: item.title.trim().to_string(),
                        location: item.location.trim().to_string(),
                        focus: item.focus.trim().to_string(),
                    })
                    .collect(),
                pass_criteria: raw_guide
                    .pass_criteria
                    .iter()
                    .map(|c| c.trim().to_string())
                    .filter(|c| !c.is_empty())
                    .collect(),
                changed_files: raw_guide.changed_files.trim().to_string(),
                not_done: raw_guide.not_done.trim().to_string(),
                startup: None,
                running_services: None,
                restart_guide: None,
                user_steps: None,
                updated_at: now_ms(),
            };
            guide.validate()?;

            let (updated_graph, gate_snapshot) = {
                let _graph_guard = self.graph_locks.lock(&project_root).await;
                let mut graph = self.store.get_graph(&project_root)?.ok_or_else(|| {
                    OrchestratorError::new(ErrorCode::TaskNotFound, "project graph not found")
                })?;
                let gate = graph
                    .gates
                    .iter_mut()
                    .find(|g| g.id == gate_id)
                    .ok_or_else(|| {
                        OrchestratorError::new(
                            ErrorCode::TaskNotFound,
                            format!("acceptance gate {gate_id} not found"),
                        )
                    })?;
                if role == ToolRole::Exec && gate.acceptance_session_id.as_deref() != caller {
                    return Err(OrchestratorError::new(
                        ErrorCode::Forbidden,
                        "仅该验收圈绑定的验收会话可提交验收裁决",
                    ));
                }
                let stamp = now_ms();
                gate.acceptance_state = AcceptanceState::ReadyForHuman;
                gate.acceptance_nudge_count = 0;
                gate.acceptance_auto_retries = 0;
                gate.acceptance_last_note = summary_opt.clone();
                gate.manual_guide = Some(guide.clone());
                gate.updated_at = stamp;
                let snap = gate.clone();
                graph.updated_at = stamp;
                self.store.upsert_graph(&graph)?;
                self.clear_errored_models(&Self::gate_error_key(&project_root, gate_id));
                (graph, snap)
            };

            // Notify Project Manager that human acceptance is ready (never disturb Dev session).
            if let Ok(console) = self.store.load_console()
                && let Some(pm) = console.projects.get(&project_root)
            {
                let note = briefs::acceptance_ready_pm_brief(&project_root, &gate_snapshot, &guide);
                let _ = self
                    .bridge
                    .deliver_message(DeliverMessageRequest {
                        session_id: pm.session_id.clone(),
                        text: note,
                        source: MessageSourceKind::TaskManager,
                        attachments: Vec::new(),
                    })
                    .await;
            }

            let auto_accepted = self.try_auto_accept_gate(&project_root, gate_id).await;
            let (final_graph, summary) = if auto_accepted {
                let graph = self
                    .store
                    .get_graph(&project_root)?
                    .ok_or_else(|| OrchestratorError::new(ErrorCode::TaskNotFound, "project graph not found"))?;
                let level = self.autonomy().level;
                (
                    graph,
                    format!(
                        "验收圈「{}」已通过冒烟验收并按自治等级 {} 自动接受目标（人工测试文档已写入验收面板；复议窗口内可 reject 打回）。",
                        gate_snapshot.title,
                        level.as_str()
                    ),
                )
            } else {
                let graph = self
                    .store
                    .get_graph(&project_root)?
                    .unwrap_or(updated_graph);
                let safety_blocked = graph
                    .gates
                    .iter()
                    .find(|g| g.id == gate_id)
                    .is_some_and(|g| g.safety_sensitive);
                let summary = if safety_blocked {
                    format!(
                        "验收圈「{}」已通过冒烟验收，但触及安全敏感面（安全门），保持人工验收、不自动接受；人工测试文档已写入验收面板。",
                        gate_snapshot.title
                    )
                } else {
                    format!("验收圈「{}」已通过冒烟验收，人工测试文档已写入验收面板，现等待用户人工验收。", gate_snapshot.title)
                };
                (
                    graph,
                    summary,
                )
            };
            return Ok(AcceptanceSubmitResult {
                gate_id: gate_id.to_string(),
                verdict: "pass".to_string(),
                acceptance_state: AcceptanceState::ReadyForHuman,
                summary,
                graph: final_graph,
            });
        }

        // verdict == reject
        if input.reject_goals.is_empty() {
            return Err(OrchestratorError::new(
                ErrorCode::InvalidInput,
                "验收打回（reject）必须通过 rejectGoals 指定至少一个目标与问题描述",
            ));
        }
        let mut clean_rejects: Vec<(String, String)> = Vec::new();
        for item in input.reject_goals {
            let g = item.goal_id.trim();
            let r = item.reason.trim();
            if g.is_empty() || r.is_empty() {
                return Err(OrchestratorError::new(
                    ErrorCode::InvalidInput,
                    "rejectGoals 每项都必须提供非空 goalId 与 reason",
                ));
            }
            clean_rejects.push((g.to_string(), r.to_string()));
        }

        enum RejectOutcome {
            Blocked { graph: ProjectGraph, gate_title: String, task_ids: Vec<(String, String)> },
            AutoRiskAccept { gate_title: String, note: String },
            Routed { graph: ProjectGraph, gate_title: String, round: u32, targets: Vec<(String, String)> },
        }

        let outcome = {
            let _graph_guard = self.graph_locks.lock(&project_root).await;
            let mut graph = self.store.get_graph(&project_root)?.ok_or_else(|| {
                OrchestratorError::new(ErrorCode::TaskNotFound, "project graph not found")
            })?;
            let gate_idx = graph
                .gates
                .iter()
                .position(|g| g.id == gate_id)
                .ok_or_else(|| {
                    OrchestratorError::new(
                        ErrorCode::TaskNotFound,
                        format!("acceptance gate {gate_id} not found"),
                    )
                })?;
            if role == ToolRole::Exec
                && graph.gates[gate_idx].acceptance_session_id.as_deref() != caller
            {
                return Err(OrchestratorError::new(
                    ErrorCode::Forbidden,
                    "仅该验收圈绑定的验收会话可提交验收裁决",
                ));
            }
            for (gid, _) in &clean_rejects {
                if !graph.gates[gate_idx].goal_ids.iter().any(|x| x == gid) {
                    return Err(OrchestratorError::new(
                        ErrorCode::InvalidInput,
                        format!("goal {gid} is not linked to gate {gate_id}"),
                    ));
                }
            }
            let proj_tasks: Vec<TaskRecord> = self
                .store
                .list_tasks()?
                .into_iter()
                .filter(|t| t.project == project_root)
                .collect();
            let mut targets: Vec<(String, String)> = Vec::new();
            for (gid, reason) in &clean_rejects {
                let chosen = proj_tasks
                    .iter()
                    .filter(|t| t.goal_id.as_deref() == Some(gid.as_str()))
                    .find(|t| t.test_session_id.is_some() || t.exec_session_id.is_some())
                    .or_else(|| {
                        proj_tasks
                            .iter()
                            .find(|t| t.goal_id.as_deref() == Some(gid.as_str()))
                    });
                if let Some(tk) = chosen {
                    targets.push((tk.id.clone(), reason.clone()));
                }
            }

            let stamp = now_ms();
            let gate = &mut graph.gates[gate_idx];
            let gate_title = gate.title.clone();
            let combined_note = summary_opt.clone().unwrap_or_else(|| {
                clean_rejects
                    .iter()
                    .map(|(g, r)| format!("{g}: {r}"))
                    .collect::<Vec<_>>()
                    .join("；")
            });
            if gate.acceptance_round >= MAX_ACCEPTANCE_ROUNDS
                && self.autonomy().level != AutonomyLevel::L0
            {
                gate.acceptance_nudge_count = 0;
                gate.acceptance_auto_retries = 0;
                gate.acceptance_last_note = Some(format!(
                    "验收打回达到外环上限（{} 轮），按风险标记放行并保留验收意见：{combined_note}",
                    MAX_ACCEPTANCE_ROUNDS
                ));
                gate.updated_at = stamp;
                graph.updated_at = stamp;
                self.store.upsert_graph(&graph)?;
                let _ = targets;
                RejectOutcome::AutoRiskAccept { gate_title, note: combined_note }
            } else if gate.acceptance_round >= MAX_ACCEPTANCE_ROUNDS {
                // L0 严格回退：保留旧的 Blocked + 暂停任务 + 阻塞问题行为。
                gate.acceptance_state = AcceptanceState::Blocked;
                gate.acceptance_nudge_count = 0;
                gate.acceptance_auto_retries = 0;
                gate.acceptance_last_note = Some(format!(
                    "验收打回达到外环上限（{} 轮），已暂停等待人工介入：{combined_note}",
                    MAX_ACCEPTANCE_ROUNDS
                ));
                gate.updated_at = stamp;
                graph.updated_at = stamp;
                self.store.upsert_graph(&graph)?;
                RejectOutcome::Blocked {
                    graph,
                    gate_title,
                    task_ids: targets,
                }
            } else {
                gate.acceptance_round += 1;
                let round = gate.acceptance_round;
                gate.acceptance_state = AcceptanceState::Rejected;
                gate.acceptance_nudge_count = 0;
                gate.acceptance_auto_retries = 0;
                gate.acceptance_last_note = Some(combined_note);
                for (gid, reason) in &clean_rejects {
                    gate.decisions.insert(
                        gid.clone(),
                        GateDecision {
                            verdict: GateVerdict::Rejected,
                            note: Some(reason.clone()),
                            source: Some("user".into()),
                            approved_by: None,
                            at: stamp,
                        },
                    );
                }
                gate.updated_at = stamp;
                graph.updated_at = stamp;
                self.store.upsert_graph(&graph)?;
                RejectOutcome::Routed {
                    graph,
                    gate_title,
                    round,
                    targets,
                }
            }
        };

        match outcome {
            RejectOutcome::Blocked {
                graph,
                gate_title,
                task_ids,
            } => {
                for (tid, reason) in task_ids {
                    let _task_guard = self.task_locks.lock(&tid).await;
                    if let Ok(updated) = self.store.mutate_task(&tid, |t| {
                        t.mark_paused(
                            format!("验收圈「{gate_title}」外环打回达到上限（{MAX_ACCEPTANCE_ROUNDS} 轮），等待人工介入"),
                            PauseSource::Engine,
                        );
                        t.acknowledged = false;
                        t.questions.push(TaskQuestion {
                            id: uuid::Uuid::new_v4().to_string(),
                            text: format!("[验收外环熔断] 验收圈「{gate_title}」第 {} 次打回：{reason}", MAX_ACCEPTANCE_ROUNDS + 1),
                            recommendation: Some("检查验收打回意见后，点击「重跑验收」或「跳过自动验收直接人工验收」".into()),
                            blocking: true,
                            at: now_ms(),
                            answer: None,

                            safety: None,
                            default_answer: None,
                            options: Vec::new(),
                            deadline_at: None,
                        });
                        Ok(())
                    }) {
                        notify_user_auto_paused(&updated);
                    }
                }
                Ok(AcceptanceSubmitResult {
                    gate_id: gate_id.to_string(),
                    verdict: "reject".to_string(),
                    acceptance_state: AcceptanceState::Blocked,
                    summary: format!(
                        "验收圈「{gate_title}」触发外环熔断上限（{MAX_ACCEPTANCE_ROUNDS} 轮），已暂停并挂阻塞问题等待人工介入。"
                    ),
                    graph,
                })
            }
            RejectOutcome::AutoRiskAccept { gate_title, note } => {
                let risk_note = format!(
                    "外环验收打回达到上限（{MAX_ACCEPTANCE_ROUNDS} 轮），保留验收意见：{note}"
                );
                self.auto_risk_accept_gate(
                    &project_root,
                    gate_id,
                    &risk_note,
                    "acceptance-circuit-breaker-risk-accept",
                )
                .await;
                let graph = self
                    .store
                    .get_graph(&project_root)?
                    .ok_or_else(|| OrchestratorError::new(ErrorCode::TaskNotFound, "project graph not found"))?;
                Ok(AcceptanceSubmitResult {
                    gate_id: gate_id.to_string(),
                    verdict: "reject".to_string(),
                    acceptance_state: AcceptanceState::ReadyForHuman,
                    summary: format!("验收圈「{gate_title}」外环打回达到上限（{MAX_ACCEPTANCE_ROUNDS} 轮），已按风险标记自动接受并放行下游（保留验收意见，可事后 reject 打回，needsAttention 已标记）。"),
                    graph,
                })
            }
            RejectOutcome::Routed { graph, gate_title, round, targets } => {
                for (tid, reason) in targets {
                    let _task_guard = self.task_locks.lock(&tid).await;
                    let Ok(task) = self.load_task(&tid) else {
                        continue;
                    };
                    // Reset inner Dev<->Test budget for this acceptance-triggered rework.
                    let _ = self.store.mutate_task(&tid, |t| {
                        t.test_round = 0;
                        t.test_nudge_count = 0;
                        t.clear_pause();
                        t.acknowledged = false;
                        Ok(())
                    });
                    if !task.skip_test {
                        // ADR-0018: Acceptance rejection routes to Test Session first to write a repro test before rejecting back to Dev.
                        let _ = self
                            .launch_or_wake_test_session_locked(
                                &tid,
                                task.report.as_ref(),
                                Some(&reason),
                            )
                            .await;
                    } else if let Some(dev_sid) = task.exec_session_id.as_deref() {
                        let brief = briefs::rejection_rework_brief(
                            &task,
                            &gate_title,
                            &task.title,
                            &reason,
                            None,
                        );
                        let _ = self
                            .bridge
                            .deliver_message(DeliverMessageRequest {
                                session_id: dev_sid.to_string(),
                                text: brief,
                                source: MessageSourceKind::TaskManager,
                                attachments: Vec::new(),
                            })
                            .await;
                        let _ = self.store.mutate_task(&tid, |t| {
                            t.status = Status::Running;
                            t.phase = TaskPhase::Dev;
                            Ok(())
                        });
                    }
                }
                Ok(AcceptanceSubmitResult {
                    gate_id: gate_id.to_string(),
                    verdict: "reject".to_string(),
                    acceptance_state: AcceptanceState::Rejected,
                    summary: format!(
                        "验收圈「{gate_title}」打回（第 {round}/{MAX_ACCEPTANCE_ROUNDS} 轮），已转交测试会话补复现用例并返工开发。"
                    ),
                    graph,
                })
            }
        }
    }

    pub async fn handle_graph_action(&self, input: GraphActionInput) -> Result<GraphActionResult> {
        let resolved = self.resolve_path(&input.project)?;
        let dir = git::ensure_project_dir(&resolved).await?;
        let project_root = git::git_root_of(Path::new(&dir)).await;
        let action = input.action.trim();

        match action {
            "request-refactor" => {
                let req_text = input.text.as_deref().map(str::trim).unwrap_or("");
                if req_text.is_empty() {
                    return Err(OrchestratorError::new(
                        ErrorCode::InvalidInput,
                        "refactor request text is required",
                    ));
                }
                let manager = self
                    .ensure_manager_session(
                        &project_root,
                        Path::new(&project_root),
                        PROJECT_MANAGER_PRESET,
                        basename_of(&project_root),
                    )
                    .await?;
                let brief = briefs::refactor_request_brief(&project_root, req_text);
                self.bridge
                    .deliver_message(DeliverMessageRequest {
                        session_id: manager.session_id.clone(),
                        text: brief,
                        source: MessageSourceKind::User,
                        attachments: Vec::new(),
                    })
                    .await?;
                Ok(GraphActionResult {
                    ok: true,
                    graph: self.store.get_graph(&project_root)?,
                    auto_started: Vec::new(),
                    manager_session_id: Some(manager.session_id),
                    reworked_task_id: None,
                    escalated_model: None,
                })
            }
            "structure-review" => {
                // 看板「结构审视」按钮：发送同一份固定清单给项目管理器（即使无需改动也要 reviewSummary 留痕）。
                let manager = self
                    .ensure_manager_session(
                        &project_root,
                        Path::new(&project_root),
                        PROJECT_MANAGER_PRESET,
                        basename_of(&project_root),
                    )
                    .await?;
                let brief =
                    briefs::structure_review_request_brief(&project_root, input.text.as_deref());
                self.bridge
                    .deliver_message(DeliverMessageRequest {
                        session_id: manager.session_id.clone(),
                        text: brief,
                        source: MessageSourceKind::User,
                        attachments: Vec::new(),
                    })
                    .await?;
                Ok(GraphActionResult {
                    ok: true,
                    graph: self.store.get_graph(&project_root)?,
                    auto_started: Vec::new(),
                    manager_session_id: Some(manager.session_id),
                    reworked_task_id: None,
                    escalated_model: None,
                })
            }
            "finalize" | "unfinalize" | "pause" | "resume" | "start-goal" => {
                let gid = input.goal_id.as_deref().map(str::trim).unwrap_or("");
                if gid.is_empty() {
                    return Err(OrchestratorError::new(
                        ErrorCode::InvalidInput,
                        "goalId is required",
                    ));
                }
                let updated_graph = {
                    let _graph_guard = self.graph_locks.lock(&project_root).await;
                    let mut graph = self.store.get_graph(&project_root)?.ok_or_else(|| {
                        OrchestratorError::new(ErrorCode::TaskNotFound, "project graph not found")
                    })?;
                    let goal = graph
                        .goals
                        .iter_mut()
                        .find(|g| g.id == gid)
                        .ok_or_else(|| {
                            OrchestratorError::new(
                                ErrorCode::TaskNotFound,
                                format!("goal {gid} not found"),
                            )
                        })?;
                    let stamp = now_ms();
                    match action {
                        "finalize" => {
                            goal.finalized = true;
                        }
                        "unfinalize" => {
                            goal.finalized = false;
                        }
                        "pause" => {
                            goal.paused = true;
                            goal.pause_reason = input
                                .note
                                .as_deref()
                                .map(str::trim)
                                .filter(|s| !s.is_empty())
                                .map(ToString::to_string)
                                .or_else(|| Some("用户暂停该目标及后续依赖".into()));
                        }
                        "resume" => {
                            goal.paused = false;
                            goal.pause_reason = None;
                        }
                        "start-goal" => {
                            goal.finalized = true;
                            goal.paused = false;
                            goal.pause_reason = None;
                        }
                        _ => {}
                    }
                    goal.updated_at = stamp;
                    graph.updated_at = stamp;
                    self.store.upsert_graph(&graph)?;

                    // Propagate pause/resume to queued/paused tasks in this goal.
                    let tasks = self.store.list_tasks()?;
                    for t in tasks
                        .into_iter()
                        .filter(|t| t.project == project_root && t.goal_id.as_deref() == Some(gid))
                    {
                        if action == "pause" && t.status == Status::Queued {
                            let reason = input
                                .note
                                .as_deref()
                                .map(str::trim)
                                .filter(|s| !s.is_empty())
                                .map(ToString::to_string)
                                .or_else(|| Some("目标已暂停".into()));
                            let _ = self.store.mutate_task(&t.id, |rec| {
                                rec.mark_paused(
                                    reason.unwrap_or_else(|| "目标已暂停".into()),
                                    PauseSource::User,
                                );
                                Ok(())
                            });
                        } else if matches!(action, "resume" | "start-goal")
                            && t.status == Status::Paused
                        {
                            let _ = self.store.mutate_task(&t.id, |rec| {
                                rec.clear_pause();
                                rec.status = if rec.exec_session_id.is_some() {
                                    Status::Running
                                } else {
                                    Status::Queued
                                };
                                Ok(())
                            });
                        }
                    }
                    graph
                };
                let auto_started = if matches!(action, "finalize" | "resume" | "start-goal") {
                    self.schedule_ready_tasks(&project_root).await
                } else {
                    Vec::new()
                };
                let mut manager_session_id = None;
                if action == "start-goal" && auto_started.is_empty() {
                    let proj_tasks: Vec<TaskRecord> = self
                        .store
                        .list_tasks()
                        .unwrap_or_default()
                        .into_iter()
                        .filter(|t| t.project == project_root)
                        .collect();
                    if let Some(goal) = updated_graph.goals.iter().find(|g| g.id == gid)
                        && graph::goal_tasks(gid, &proj_tasks).is_empty()
                        && graph::upstream_blocking_reason(gid, &updated_graph, &proj_tasks)
                            .is_none()
                    {
                        let manager = self
                            .ensure_manager_session(
                                &project_root,
                                Path::new(&project_root),
                                PROJECT_MANAGER_PRESET,
                                basename_of(&project_root),
                            )
                            .await?;
                        let brief =
                            briefs::empty_goal_attention_brief(&project_root, &[goal], true);
                        self.bridge
                            .deliver_message(DeliverMessageRequest {
                                session_id: manager.session_id.clone(),
                                text: brief,
                                source: MessageSourceKind::User,
                                attachments: Vec::new(),
                            })
                            .await?;
                        manager_session_id = Some(manager.session_id);
                    }
                }
                Ok(GraphActionResult {
                    ok: true,
                    graph: Some(updated_graph),
                    auto_started,
                    manager_session_id,
                    reworked_task_id: None,
                    escalated_model: None,
                })
            }
            "accept" => {
                let gate_id = input.gate_id.as_deref().map(str::trim).unwrap_or("");
                if gate_id.is_empty() {
                    return Err(OrchestratorError::new(
                        ErrorCode::InvalidInput,
                        "gateId is required",
                    ));
                }
                let target_goal = input
                    .goal_id
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty());
                let note = input
                    .note
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(ToString::to_string);
                let (updated_graph, ack_exec_sids) = {
                    let _graph_guard = self.graph_locks.lock(&project_root).await;
                    let mut graph = self.store.get_graph(&project_root)?.ok_or_else(|| {
                        OrchestratorError::new(ErrorCode::TaskNotFound, "project graph not found")
                    })?;
                    let proj_tasks: Vec<TaskRecord> = self
                        .store
                        .list_tasks()?
                        .into_iter()
                        .filter(|t| t.project == project_root)
                        .collect();
                    let gate = graph
                        .gates
                        .iter_mut()
                        .find(|g| g.id == gate_id)
                        .ok_or_else(|| {
                            OrchestratorError::new(
                                ErrorCode::TaskNotFound,
                                format!("acceptance gate {gate_id} not found"),
                            )
                        })?;
                    if !graph::is_gate_ready_for_human(gate) {
                        return Err(OrchestratorError::new(
                            ErrorCode::InvalidInput,
                            "AI 验收尚未完成，请等待自动验收通过并生成人工测试文档，或先点击「跳过自动验收」后再人工验收",
                        ));
                    }
                    let accept_ids: Vec<String> = match target_goal {
                        Some(gid) => {
                            if !gate.goal_ids.iter().any(|g| g == gid) {
                                return Err(OrchestratorError::new(
                                    ErrorCode::InvalidInput,
                                    format!("goal {gid} is not linked to gate {gate_id}"),
                                ));
                            }
                            if !graph::is_goal_done(gid, &proj_tasks) {
                                return Err(OrchestratorError::new(
                                    ErrorCode::InvalidInput,
                                    format!("goal {gid} is not finished yet"),
                                ));
                            }
                            vec![gid.to_string()]
                        }
                        None => gate
                            .goal_ids
                            .iter()
                            .filter(|gid| graph::is_goal_ready_for_gate(gate, gid, &proj_tasks))
                            .cloned()
                            .collect(),
                    };
                    if accept_ids.is_empty() {
                        return Err(OrchestratorError::new(
                            ErrorCode::InvalidInput,
                            "no completed goals ready to accept in this gate",
                        ));
                    }
                    let stamp = now_ms();
                    for gid in &accept_ids {
                        gate.decisions.insert(
                            gid.clone(),
                            GateDecision {
                                verdict: GateVerdict::Accepted,
                                note: note.clone(),
                                source: Some("user".into()),
                            approved_by: None,
                            at: stamp,
                            },
                        );
                    }
                    gate.updated_at = stamp;
                    graph.updated_at = stamp;
                    self.store.upsert_graph(&graph)?;
                    let mut ack_sids: Vec<String> = Vec::new();
                    let accepted_set: HashSet<&str> =
                        accept_ids.iter().map(String::as_str).collect();
                    for t in proj_tasks {
                        if t.goal_id
                            .as_deref()
                            .is_some_and(|g| accepted_set.contains(g))
                        {
                            let _ = self.store.mutate_task(&t.id, |rec| {
                                rec.acknowledged = true;
                                Ok(())
                            });
                            if let Some(sid) = t.exec_session_id {
                                ack_sids.push(sid);
                            }
                        }
                    }
                    (graph, ack_sids)
                };
                for sid in ack_exec_sids {
                    self.clear_sidebar_shown(Some(&sid));
                }
                let auto_started = self.schedule_ready_tasks(&project_root).await;
                Ok(GraphActionResult {
                    ok: true,
                    graph: Some(updated_graph),
                    auto_started,
                    manager_session_id: None,
                    reworked_task_id: None,
                    escalated_model: None,
                })
            }
            "reject" => {
                let gate_id = input.gate_id.as_deref().map(str::trim).unwrap_or("");
                let gid = input.goal_id.as_deref().map(str::trim).unwrap_or("");
                let note = input.note.as_deref().map(str::trim).unwrap_or("");
                if gate_id.is_empty() || gid.is_empty() || note.is_empty() {
                    return Err(OrchestratorError::new(
                        ErrorCode::InvalidInput,
                        "gateId, goalId, and rework note are required for reject",
                    ));
                }
                let (updated_graph, gate_title, goal_title, rework_task) = {
                    let _graph_guard = self.graph_locks.lock(&project_root).await;
                    let mut graph = self.store.get_graph(&project_root)?.ok_or_else(|| {
                        OrchestratorError::new(ErrorCode::TaskNotFound, "project graph not found")
                    })?;
                    let goal_title = graph
                        .goals
                        .iter()
                        .find(|g| g.id == gid)
                        .map(|g| g.title.clone())
                        .ok_or_else(|| {
                            OrchestratorError::new(
                                ErrorCode::TaskNotFound,
                                format!("goal {gid} not found"),
                            )
                        })?;
                    let gate = graph
                        .gates
                        .iter_mut()
                        .find(|g| g.id == gate_id)
                        .ok_or_else(|| {
                            OrchestratorError::new(
                                ErrorCode::TaskNotFound,
                                format!("acceptance gate {gate_id} not found"),
                            )
                        })?;
                    if !gate.goal_ids.iter().any(|g| g == gid) {
                        return Err(OrchestratorError::new(
                            ErrorCode::InvalidInput,
                            format!("goal {gid} is not linked to gate {gate_id}"),
                        ));
                    }
                    let stamp = now_ms();
                    gate.decisions.insert(
                        gid.to_string(),
                        GateDecision {
                            verdict: GateVerdict::Rejected,
                            note: Some(note.to_string()),
                            source: Some("user".into()),
                            approved_by: None,
                            at: stamp,
                        },
                    );
                    gate.acceptance_state = AcceptanceState::Idle;
                    gate.acceptance_round = 0;
                    gate.acceptance_nudge_count = 0;
                    gate.acceptance_auto_retries = 0;
                    gate.review_window_until = None;
                    gate.acceptance_last_note = Some(format!("人工验收打回：{note}"));
                    gate.updated_at = stamp;
                    let gate_title = gate.title.clone();
                    graph.updated_at = stamp;
                    self.store.upsert_graph(&graph)?;

                    let proj_tasks: Vec<TaskRecord> = self
                        .store
                        .list_tasks()?
                        .into_iter()
                        .filter(|t| t.project == project_root && t.goal_id.as_deref() == Some(gid))
                        .collect();
                    let chosen = proj_tasks
                        .iter()
                        .find(|t| t.exec_session_id.is_some())
                        .or_else(|| proj_tasks.first())
                        .cloned();
                    (graph, gate_title, goal_title, chosen)
                };

                let mut reworked_task_id = None;
                let mut escalated_model = None;
                if let Some(task) = rework_task {
                    reworked_task_id = Some(task.id.clone());
                    let next =
                        self.resolve_next_escalated_model(&task, input.next_model.as_deref());
                    escalated_model = next.as_ref().map(|(m, _)| m.clone());
                    let next_idx = next
                        .as_ref()
                        .map(|(_, i)| *i)
                        .unwrap_or(task.escalation_index);
                    if let Some(exec_sid) = task.exec_session_id.as_deref() {
                        let mut gate_reason = format!("验收圈「{gate_title}」打回升级：{note}");
                        if let Some(route) = escalated_model.as_deref() {
                            gate_reason = self
                                .apply_model_reason(
                                    exec_sid,
                                    route,
                                    gate_reason,
                                    DispatchScope::Exec,
                                )
                                .await;
                        }
                        let brief = briefs::rejection_rework_brief(
                            &task,
                            &gate_title,
                            &goal_title,
                            note,
                            escalated_model.as_deref(),
                        );
                        self.bridge
                            .deliver_message(DeliverMessageRequest {
                                session_id: exec_sid.to_string(),
                                text: brief,
                                source: MessageSourceKind::User,
                                attachments: Vec::new(),
                            })
                            .await?;
                        let _task_guard = self.task_locks.lock(&task.id).await;
                        let _ = self.store.mutate_task(&task.id, |t| {
                            t.status = Status::Running;
                            t.phase = TaskPhase::Dev;
                            t.test_round = 0;
                            t.test_nudge_count = 0;
                            t.acknowledged = false;
                            t.clear_pause();
                            t.escalation_index = next_idx;
                            if let Some(ref m) = escalated_model {
                                t.model = Some(m.clone());
                                t.model_history.push(ModelAttempt {
                                    model: m.clone(),
                                    reason: gate_reason.clone(),
                                    at: now_ms(),
                                });
                            }
                            Ok(())
                        });
                    } else {
                        let _ = self.store.mutate_task(&task.id, |t| {
                            t.content.push_str("\n\n## 验收打回意见\n");
                            t.content.push_str(note);
                            t.status = Status::Queued;
                            t.acknowledged = false;
                            t.escalation_index = next_idx;
                            if let Some(ref m) = escalated_model {
                                t.model = Some(m.clone());
                                t.model_history.push(ModelAttempt {
                                    model: m.clone(),
                                    reason: format!("验收圈「{gate_title}」打回升级：{note}"),
                                    at: now_ms(),
                                });
                            }
                            Ok(())
                        });
                        let _ = self.start_execution(&task.id, None).await;
                    }
                }
                Ok(GraphActionResult {
                    ok: true,
                    graph: Some(updated_graph),
                    auto_started: Vec::new(),
                    manager_session_id: None,
                    reworked_task_id,
                    escalated_model,
                })
            }
            "rerun_acceptance" => {
                let gate_id = input.gate_id.as_deref().map(str::trim).unwrap_or("");
                if gate_id.is_empty() {
                    return Err(OrchestratorError::new(
                        ErrorCode::InvalidInput,
                        "gateId is required for rerun_acceptance",
                    ));
                }
                let gate_key = Self::gate_error_key(&project_root, gate_id);
                let (gate_goal_ids, prev_model, prev_sid, was_quota) = {
                    let _graph_guard = self.graph_locks.lock(&project_root).await;
                    let mut graph = self.store.get_graph(&project_root)?.ok_or_else(|| {
                        OrchestratorError::new(ErrorCode::TaskNotFound, "project graph not found")
                    })?;
                    let gate = graph
                        .gates
                        .iter_mut()
                        .find(|g| g.id == gate_id)
                        .ok_or_else(|| {
                            OrchestratorError::new(
                                ErrorCode::TaskNotFound,
                                format!("acceptance gate {gate_id} not found"),
                            )
                        })?;
                    let gids = gate.goal_ids.clone();
                    let prev_model = gate.acceptance_model.clone();
                    let prev_sid = gate.acceptance_session_id.clone();
                    let was_quota = gate.acceptance_last_note.as_deref().is_some_and(|n| {
                        Self::is_in_band_quota_or_error_reply(n) || Self::is_quota_error_text(n)
                    }) || prev_sid
                        .as_deref()
                        .and_then(|s| self.peek_session_error(s))
                        .is_some_and(|(_, m)| Self::is_quota_error_text(&m));
                    gate.decisions.clear();
                    gate.manual_guide = None;
                    gate.acceptance_round = gate.acceptance_round.saturating_sub(1);
                    gate.acceptance_nudge_count = 0;
                    gate.acceptance_auto_retries = 0;
                    gate.acceptance_state = AcceptanceState::Idle;
                    gate.acceptance_last_note = None;
                    gate.updated_at = now_ms();
                    graph.updated_at = gate.updated_at;
                    self.store.upsert_graph(&graph)?;
                    (gids, prev_model, prev_sid, was_quota)
                };
                self.clear_acceptance_gate_pauses(
                    &project_root,
                    &gate_goal_ids,
                    "人工触发重跑验收",
                )
                .await;
                let updated = if was_quota {
                    self.record_errored_model(&gate_key, prev_model.as_deref());
                    if let Some(old_sid) = prev_sid.as_deref() {
                        self.clear_session_error(old_sid);
                    }
                    if let Some((next_model, _)) =
                        self.resolve_next_model_after_error(prev_model.as_deref(), &gate_key, true)
                    {
                        let note = format!(
                            "【人工重跑配额切换】原验收模型已达配额上限，已切换至 `{next_model}` 新开验收会话。"
                        );
                        self.start_gate_acceptance_inner(
                            &project_root,
                            gate_id,
                            true,
                            Some(next_model),
                            Some(&note),
                            true,
                        )
                        .await?
                    } else {
                        self.start_gate_acceptance(&project_root, gate_id).await?
                    }
                } else {
                    self.clear_errored_models(&gate_key);
                    self.start_gate_acceptance(&project_root, gate_id).await?
                };
                Ok(GraphActionResult {
                    ok: true,
                    graph: Some(updated),
                    auto_started: Vec::new(),
                    manager_session_id: None,
                    reworked_task_id: None,
                    escalated_model: None,
                })
            }
            "skip_acceptance" => {
                let gate_id = input.gate_id.as_deref().map(str::trim).unwrap_or("");
                if gate_id.is_empty() {
                    return Err(OrchestratorError::new(
                        ErrorCode::InvalidInput,
                        "gateId is required for skip_acceptance",
                    ));
                }
                let (updated, gate_goal_ids) = {
                    let _graph_guard = self.graph_locks.lock(&project_root).await;
                    let mut graph = self.store.get_graph(&project_root)?.ok_or_else(|| {
                        OrchestratorError::new(ErrorCode::TaskNotFound, "project graph not found")
                    })?;
                    let gate = graph
                        .gates
                        .iter_mut()
                        .find(|g| g.id == gate_id)
                        .ok_or_else(|| {
                            OrchestratorError::new(
                                ErrorCode::TaskNotFound,
                                format!("acceptance gate {gate_id} not found"),
                            )
                        })?;
                    let gids = gate.goal_ids.clone();
                    gate.acceptance_state = AcceptanceState::ReadyForHuman;
                    gate.acceptance_nudge_count = 0;
                    gate.acceptance_auto_retries = 0;
                    gate.acceptance_last_note =
                        Some("用户操作：跳过自动验收会话，直接进入人工验收".into());
                    gate.updated_at = now_ms();
                    graph.updated_at = gate.updated_at;
                    self.store.upsert_graph(&graph)?;
                    (graph, gids)
                };
                self.clear_acceptance_gate_pauses(
                    &project_root,
                    &gate_goal_ids,
                    "人工跳过自动验收",
                )
                .await;
                Ok(GraphActionResult {
                    ok: true,
                    graph: Some(updated),
                    auto_started: Vec::new(),
                    manager_session_id: None,
                    reworked_task_id: None,
                    escalated_model: None,
                })
            }
            other => Err(OrchestratorError::new(
                ErrorCode::InvalidInput,
                format!("unsupported graph action: {other}"),
            )),
        }
    }

    async fn clear_acceptance_gate_pauses(
        &self,
        project_root: &str,
        goal_ids: &[String],
        note: &str,
    ) {
        let Ok(all_tasks) = self.store.list_tasks() else {
            return;
        };
        for t in all_tasks.into_iter().filter(|t| {
            t.project == project_root
                && t.status == Status::Paused
                && t.phase == TaskPhase::Done
                && t.goal_id
                    .as_deref()
                    .is_some_and(|gid| goal_ids.iter().any(|g| g == gid))
        }) {
            let _task_guard = self.task_locks.lock(&t.id).await;
            let _ = self.store.mutate_task(&t.id, |rec| {
                if rec.status == Status::Paused && rec.phase == TaskPhase::Done {
                    rec.status = Status::Done;
                    rec.clear_pause();
                    for q in &mut rec.questions {
                        if q.answer.is_none()
                            && (q.text.starts_with("[验收外环熔断]")
                                || q.text.starts_with("[验收会话无结论]"))
                        {
                            q.answer = Some(QuestionAnswer::user(note.to_string(), now_ms()));
                        }
                    }
                }
                Ok(())
            });
        }
    }

    // --- Sidebar Done ---

    pub fn get_sidebar_done(&self) -> Result<SidebarDoneState> {
        self.store.load_sidebar_done()
    }

    pub fn put_sidebar_done(&self, state: SidebarDoneState) -> Result<()> {
        let shown = validate_session_ids("shown", &state.shown)?;
        let unread = validate_session_ids("unread", &state.unread)?;
        self.store
            .save_sidebar_done(&SidebarDoneState { shown, unread })
    }

    fn clear_sidebar_shown(&self, session_id: Option<&str>) {
        let Some(sid) = session_id.map(str::trim).filter(|s| !s.is_empty()) else {
            return;
        };
        if let Ok(mut state) = self.store.load_sidebar_done() {
            let before = state.shown.len();
            state.shown.retain(|id| id != sid);
            if state.shown.len() != before {
                let _ = self.store.save_sidebar_done(&state);
            }
        }
    }

    // --- External Trigger & Local Inbox ---

    pub async fn ingest_trigger(
        &self,
        text: &str,
        project: Option<&str>,
        source: Option<&str>,
    ) -> Result<ConsoleDispatchResult> {
        let src = source
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("trigger");
        self.assign_to_console(text, project, Some(src), &[]).await
    }

    pub async fn scan_inbox(&self) -> Result<(usize, usize)> {
        let inbox = self.inbox_dir();
        let mut entries = match tokio::fs::read_dir(&inbox).await {
            Ok(rd) => rd,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok((0, 0)),
            Err(err) => {
                return Err(OrchestratorError::new(
                    ErrorCode::InternalError,
                    format!("failed to read inbox {}: {err}", inbox.display()),
                ));
            }
        };

        let mut files: Vec<PathBuf> = Vec::new();
        while let Ok(Some(entry)) = entries.next_entry().await {
            let path = entry.path();
            let Ok(meta) = entry.metadata().await else {
                continue;
            };
            if !meta.is_file() {
                continue;
            }
            let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
                continue;
            };
            if name.starts_with('.') {
                continue;
            }
            let ext = path
                .extension()
                .and_then(|e| e.to_str())
                .map(str::to_ascii_lowercase);
            if matches!(ext.as_deref(), Some("json" | "md" | "txt")) {
                files.push(path);
            }
        }
        files.sort();

        let processed_dir = inbox.join("processed");
        let failed_dir = inbox.join("failed");
        let mut processed = 0usize;
        let mut failed = 0usize;

        for path in files {
            let file_name = path
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or("trigger")
                .to_string();
            let ext = path
                .extension()
                .and_then(|e| e.to_str())
                .map(str::to_ascii_lowercase)
                .unwrap_or_default();

            let raw = match tokio::fs::read_to_string(&path).await {
                Ok(text) => text,
                Err(_) => {
                    move_inbox_file(&path, &failed_dir, &file_name).await;
                    failed += 1;
                    continue;
                }
            };

            let parsed = if ext == "json" {
                match serde_json::from_str::<InboxJsonPayload>(&raw) {
                    Ok(p) if !p.text.trim().is_empty() => Ok((
                        p.text.trim().to_string(),
                        p.project.and_then(trim_opt),
                        p.source
                            .and_then(trim_opt)
                            .unwrap_or_else(|| format!("inbox:{file_name}")),
                    )),
                    _ => Err(()),
                }
            } else {
                let trimmed = raw.trim();
                if trimmed.is_empty() {
                    Err(())
                } else {
                    Ok((trimmed.to_string(), None, format!("inbox:{file_name}")))
                }
            };

            let Ok((text, project, source)) = parsed else {
                move_inbox_file(&path, &failed_dir, &file_name).await;
                failed += 1;
                continue;
            };

            let fingerprint = format!("inbox:{file_name}:{:016x}", fnv1a64(raw.as_bytes()));
            match self.store.mark_trigger_seen(&fingerprint) {
                Ok(false) => {
                    move_inbox_file(&path, &processed_dir, &file_name).await;
                    continue;
                }
                Err(_) => {
                    move_inbox_file(&path, &failed_dir, &file_name).await;
                    failed += 1;
                    continue;
                }
                Ok(true) => {}
            }

            match self
                .assign_to_console(&text, project.as_deref(), Some(&source), &[])
                .await
            {
                Ok(_) => {
                    move_inbox_file(&path, &processed_dir, &file_name).await;
                    processed += 1;
                }
                Err(_) => {
                    move_inbox_file(&path, &failed_dir, &file_name).await;
                    failed += 1;
                }
            }
        }

        Ok((processed, failed))
    }

    // --- Single-Flight Reconcile Watchdog ---

    pub async fn reconcile(
        &self,
        idle_ms: Option<i64>,
        limit: Option<usize>,
    ) -> Result<ReconcileResult> {
        let Ok(_single) = self.reconcile_lock.try_lock() else {
            return Ok(ReconcileResult::default());
        };
        // v3: idle legacy inbox polling removed from reconcile; trigger scheduled 4-slot batch acceptance instead.
        let (inbox_processed, inbox_failed) = (0usize, 0usize);
        let _ = self.maybe_run_scheduled_acceptance_slot().await;
        let idle_threshold = idle_ms.unwrap_or(DEFAULT_RECONCILE_IDLE_MS).max(0);
        let max_scan = limit.unwrap_or(DEFAULT_RECONCILE_LIMIT);
        let now = now_ms();
        let autonomy = self.autonomy();

        // 自动决策扫描（L1 超时默认 / L2+ 自动验收接受 / 复议窗口到期审计）。
        if autonomy.level.accepts_timeout_defaults() {
            let due: Vec<(String, String, String)> = self
                .store
                .list_tasks()
                .unwrap_or_default()
                .into_iter()
                .flat_map(|t| {
                    t.questions
                        .iter()
                        .filter(|q| {
                            q.answer.is_none()
                                && q.safety.is_none()
                                && q.deadline_at.is_some_and(|d| d <= now)
                        })
                        .map(|q| {
                            let answer = q
                                .explicit_default()
                                .map(str::to_string)
                                .unwrap_or_else(|| "按最保守的最小改动方案继续，不改动现有数据与配置".to_string());
                            (t.id.clone(), q.id.clone(), answer)
                        })
                        .collect::<Vec<_>>()
                })
                .take(max_scan)
                .collect();
            for (tid, qid, answer) in due {
                let _ = self
                    .answer_question_with_source(&tid, &qid, &answer, AnswerSource::TimeoutDefault)
                    .await;
            }
        }
        // L1 草稿目标定时自动定型；L2+ 已在 sync 中立即定型。
        if autonomy.level == AutonomyLevel::L1 {
            let graphs = self.store.list_graphs().unwrap_or_default();
            for mut g in graphs {
                let mut changed = false;
                let mut finalized_ids: Vec<String> = Vec::new();
                for goal in &mut g.goals {
                    if !goal.finalized && now.saturating_sub(goal.updated_at) >= autonomy.goal_auto_finalize_ms {
                        goal.finalized = true;
                        goal.updated_at = now;
                        finalized_ids.push(goal.id.clone());
                        changed = true;
                    }
                }
                if changed {
                    g.updated_at = now;
                    let project = g.project.clone();
                    if self.store.upsert_graph(&g).is_ok() {
                        self.record_decision(
                            AutoDecision::autonomy(
                                "goal-auto-finalize",
                                "timeout-default",
                                format!("L1：草稿目标 {finalized_ids:?} 超过 {}ms 未编辑，自动定型", autonomy.goal_auto_finalize_ms),
                                now,
                            )
                            .for_project(project),
                        );
                    }
                }
            }
        }
        // 复议窗口到期：保留自动接受结果并清窗口（审计留痕）；窗口内用户 reject 仍可覆写。
        if autonomy.level.auto_accepts_gates() {
            let gates: Vec<(String, String, bool, bool)> = self
                .store
                .list_graphs()
                .unwrap_or_default()
                .into_iter()
                .flat_map(|g| {
                    let proj = g.project.clone();
                    g.gates.into_iter().map(move |gt| {
                        let expired = gt
                            .review_window_until
                            .is_some_and(|u| u <= now);
                        let auto_ready = matches!(gt.acceptance_state, AcceptanceState::ReadyForHuman)
                            && gt.auto_accept
                            && !gt.safety_sensitive
                            && !gt.skip_acceptance;
                        (proj.clone(), gt.id, expired, auto_ready)
                    })
                })
                .collect();
            for (proj, gate_id, expired, auto_ready) in gates {
                if expired {
                    let _graph_guard = self.graph_locks.lock(&proj).await;
                    if let Ok(Some(mut g)) = self.store.get_graph(&proj)
                        && let Some(gt) = g.gates.iter_mut().find(|x| x.id == gate_id)
                        && gt.review_window_until.is_some_and(|u| u <= now)
                    {
                        gt.review_window_until = None;
                        gt.updated_at = now;
                        g.updated_at = now;
                        if self.store.upsert_graph(&g).is_ok() {
                            self.record_decision(
                                AutoDecision::autonomy(
                                    "acceptance-review-window-expired",
                                    "auto",
                                    format!("验收圈 {} 复议窗口到期，自动接受结果生效", gate_id),
                                    now,
                                )
                                .for_project(proj.clone()),
                            );
                        }
                    }
                }
                if auto_ready {
                    let _ = self.try_auto_accept_gate(&proj, &gate_id).await;
                }
            }
        }

        let running: Vec<TaskRecord> = self
            .store
            .list_tasks()?
            .into_iter()
            .filter(|t| t.status == Status::Running)
            .take(max_scan)
            .collect();

        let mut scanned = 0usize;
        let mut retried = 0usize;
        let mut failed = 0usize;

        for task in running {
            scanned += 1;
            let active_sid = if task.phase == TaskPhase::Testing {
                task.test_session_id
                    .as_deref()
                    .or(task.exec_session_id.as_deref())
            } else {
                task.exec_session_id.as_deref()
            };
            let last_activity = if let Some(sid) = active_sid {
                let probe = match self.bridge.probe_session(sid.to_string()).await {
                    Ok(p) => p,
                    Err(_) => continue,
                };
                if probe.live && probe.status.as_deref() != Some("idle") {
                    continue;
                }
                if let Ok(phase) = self.bridge.get_goal_phase(sid.to_string()).await
                    && resume::goal_blocks_resume(phase.as_deref())
                {
                    continue;
                }
                probe.last_activity_ms.unwrap_or(task.updated_at)
            } else {
                task.updated_at
            };

            let err_info = active_sid.and_then(|s| self.peek_session_error(s));
            let effective_idle = if err_info.is_some() && idle_threshold > 0 {
                idle_threshold.min(ERROR_RETRY_COOLDOWN_MS)
            } else {
                idle_threshold
            };
            let effective_last = err_info
                .as_ref()
                .map(|(at, _)| last_activity.max(*at))
                .unwrap_or(last_activity);
            let elapsed = now.saturating_sub(effective_last);
            if effective_idle > 0 && elapsed <= effective_idle {
                continue;
            }

            let _task_guard = self.task_locks.lock(&task.id).await;
            let Ok(Some(fresh)) = self.store.get_task(&task.id) else {
                continue;
            };
            if fresh.status != Status::Running {
                continue;
            }
            let err_note = err_info
                .as_ref()
                .map(|(_, m)| m.as_str())
                .unwrap_or("会话中断或长时间无活动");
            let is_quota = err_info
                .as_ref()
                .is_some_and(|(_, m)| Self::is_quota_error_text(m));
            let phase_key = Self::task_error_key(&fresh.id, fresh.phase);
            // L0 保持旧行为（立即重试、不退避、不记账）；L1+ 走失败分类 + 指数退避 full jitter + 总预算。
            if autonomy.level != AutonomyLevel::L0
                && fresh.next_retry_at.is_some_and(|t| t > now)
            {
                continue;
            }
            let failure_class = crate::models::classify_failure_text(err_note);
            let budget_exhausted =
                autonomy.level != AutonomyLevel::L0 && fresh.retry_budget_used >= autonomy.retry.budget;
            if budget_exhausted {
                let reason = format!(
                    "自动重试预算耗尽（已用 {}/{} 次，失败类别 {}：{err_note}），冻结自动重试并转 needsAttention 等待人工处理。",
                    fresh.retry_budget_used,
                    autonomy.retry.budget,
                    failure_class.as_str()
                );
                if let Some(sid) = active_sid {
                    self.clear_session_error(sid);
                }
                if self
                    .store
                    .mutate_task(&fresh.id, |t| {
                        t.status = Status::Waiting;
                        t.pause_reason = Some(reason.clone());
                        t.needs_attention = true;
                        t.attention_reason = Some(reason.clone());
                        t.next_retry_at = None;
                        t.push_report(TaskReport {
                            text: reason.clone(),
                            at: now_ms(),
                            evidence: None,
                            status: Some("needs-attention".to_string()),
                        });
                        Ok(())
                    })
                    .is_ok()
                {
                    self.record_decision(
                        AutoDecision::autonomy("retry-budget-freeze", "auto", reason, now_ms())
                            .for_project(fresh.project.clone())
                            .for_task(fresh.id.clone()),
                    );
                    failed += 1;
                }
                continue;
            }
            if autonomy.level != AutonomyLevel::L0
                && fresh.next_retry_at.is_none()
                && !is_quota
                && fresh.auto_retries < MAX_AUTO_RETRIES
            {
                let attempt = fresh.auto_retries + 1;
                let seed = (now as u64)
                    ^ fresh
                        .id
                        .bytes()
                        .fold(0u64, |acc, b| acc.wrapping_mul(31).wrapping_add(u64::from(b)));
                let delay = autonomy.retry.delay_ms(attempt, seed);
                if self
                    .store
                    .mutate_task(&fresh.id, |t| {
                        t.next_retry_at = Some(now + delay);
                        t.retry_budget_used = t.retry_budget_used.saturating_add(1);
                        Ok(())
                    })
                    .is_ok()
                {
                    self.record_decision(
                        AutoDecision::autonomy(
                            "retry-backoff",
                            "auto",
                            format!(
                                "任务失败归类 {}（{err_note}），第 {attempt} 次重试排期退避 {delay}ms（full jitter）",
                                failure_class.as_str()
                            ),
                            now,
                        )
                        .for_project(fresh.project.clone())
                        .for_task(fresh.id.clone()),
                    );
                }
                continue;
            }

            if !is_quota && fresh.auto_retries < MAX_AUTO_RETRIES {
                let attempt = fresh.auto_retries + 1;
                if let Some(sid) = active_sid {
                    self.clear_session_error(sid);
                }
                if self
                    .store
                    .mutate_task(&fresh.id, |t| {
                        t.auto_retries = attempt;
                        t.next_retry_at = None;
                        Ok(())
                    })
                    .is_ok()
                {
                    let retry_note = format!(
                        "【自动重试 {attempt}/{MAX_AUTO_RETRIES}】上一轮异常结束（{err_note}），请接着已完成进度继续执行并提交正式汇报。"
                    );
                    let force_new = Self::is_unrecoverable_session_error(err_note);
                    let retry_ok = if fresh.phase == TaskPhase::Testing {
                        self.launch_or_wake_test_session_inner_locked(
                            &fresh.id,
                            fresh.report.as_ref(),
                            fresh.pending_acceptance_feedback.as_deref(),
                            force_new,
                            None,
                            Some(&retry_note),
                        )
                        .await
                        .is_ok()
                    } else {
                        self.start_execution_inner_locked(
                            &fresh.id,
                            None,
                            force_new,
                            None,
                            Some(&retry_note),
                        )
                        .await
                        .is_ok()
                    };
                    if retry_ok {
                        retried += 1;
                    }
                }
            } else {
                let cur_model = if fresh.phase == TaskPhase::Testing {
                    fresh.test_model.as_deref()
                } else {
                    fresh.model.as_deref()
                };
                self.record_errored_model(&phase_key, cur_model);
                if let Some((next_model, next_idx)) =
                    self.resolve_next_model_after_error(cur_model, &phase_key, is_quota)
                {
                    if let Some(sid) = active_sid {
                        self.clear_session_error(sid);
                    }
                    let prev_label = cur_model.unwrap_or("原模型");
                    let handoff = if is_quota {
                        format!(
                            "【配额切换交接】上一模型（{prev_label}）触发配额/限流上限（{err_note}），已自动切换至 `{next_model}` 并新开会话接力。请先核查当前工作目录已有进度与改动，避免重复劳动，接着完成剩余工作并调用正式工具回报。"
                        )
                    } else {
                        format!(
                            "【异常升级交接】上一模型（{prev_label}）在原会话连续重试 {MAX_AUTO_RETRIES} 次仍未恢复（{err_note}），已自动升级切换至 `{next_model}` 并新开会话接力。请先核查当前工作目录已有进度与改动，避免重复劳动，接着完成剩余工作并调用正式工具回报。"
                        )
                    };
                    let escalated_ok = if fresh.phase == TaskPhase::Testing {
                        self.launch_or_wake_test_session_inner_locked(
                            &fresh.id,
                            fresh.report.as_ref(),
                            fresh.pending_acceptance_feedback.as_deref(),
                            true,
                            Some(next_model),
                            Some(&handoff),
                        )
                        .await
                        .is_ok()
                    } else {
                        self.start_execution_inner_locked(
                            &fresh.id,
                            None,
                            true,
                            Some((next_model, next_idx)),
                            Some(&handoff),
                        )
                        .await
                        .is_ok()
                    };
                    if escalated_ok {
                        let _ = self.store.mutate_task(&fresh.id, |t| {
                            t.next_retry_at = None;
                            t.retry_budget_used = t.retry_budget_used.saturating_add(1);
                            Ok(())
                        });
                        self.record_decision(
                            AutoDecision::autonomy(
                                "failure-escalation",
                                "auto",
                                format!(
                                    "任务失败归类 {}（{err_note}），原模型连续重试 {MAX_AUTO_RETRIES} 次未恢复，已升级新模型并新开会话接力",
                                    failure_class.as_str()
                                ),
                                now_ms(),
                            )
                            .for_project(fresh.project.clone())
                            .for_task(fresh.id.clone()),
                        );
                        retried += 1;
                    }
                } else {
                    let reason = format!(
                        "执行会话在最高档模型（{}）连续重试 {} 次仍失败（{}），已标记失败并转 needsAttention，请人工检查后重试。",
                        cur_model.unwrap_or("默认模型"),
                        MAX_AUTO_RETRIES,
                        err_note
                    );
                    if self
                        .store
                        .mutate_task(&fresh.id, |t| {
                            t.status = Status::Failed;
                            t.acknowledged = false;
                            t.next_retry_at = None;
                            t.needs_attention = true;
                            t.attention_reason = Some(reason.clone());
                            t.push_report(TaskReport {
                                text: reason,
                                at: now_ms(),
                                evidence: None,
                                status: Some("failed".to_string()),
                            });
                            Ok(())
                        })
                        .is_ok()
                    {
                        self.record_decision(
                            AutoDecision::autonomy(
                                "failure-escalation-exhausted",
                                "auto",
                                format!(
                                    "任务失败归类 {}，最高档模型连续重试 {MAX_AUTO_RETRIES} 次仍失败，标记 Failed 并转 needsAttention",
                                    failure_class.as_str()
                                ),
                                now_ms(),
                            )
                            .for_project(fresh.project.clone())
                            .for_task(fresh.id.clone()),
                        );
                        failed += 1;
                    }
                }
            }
        }

        // Also reconcile Running Acceptance Gate sessions: retry 3 times -> escalate to next higher model in a brand-new session -> Blocked at ladder top.
        let running_gates: Vec<(String, AcceptanceGate)> = self
            .store
            .list_graphs()
            .unwrap_or_default()
            .into_iter()
            .flat_map(|g| {
                let proj = g.project;
                g.gates
                    .into_iter()
                    .filter(|gt| gt.acceptance_state == AcceptanceState::Running)
                    .map(move |gt| (proj.clone(), gt))
            })
            .take(max_scan)
            .collect();

        for (project_root, gate) in running_gates {
            scanned += 1;
            let acc_sid = gate.acceptance_session_id.as_deref();
            let last_activity = if let Some(sid) = acc_sid {
                let probe = match self.bridge.probe_session(sid.to_string()).await {
                    Ok(p) => p,
                    Err(_) => continue,
                };
                if probe.live && probe.status.as_deref() != Some("idle") {
                    continue;
                }
                if let Ok(phase) = self.bridge.get_goal_phase(sid.to_string()).await
                    && resume::goal_blocks_resume(phase.as_deref())
                {
                    continue;
                }
                probe.last_activity_ms.unwrap_or(gate.updated_at)
            } else {
                gate.updated_at
            };
            let err_info = acc_sid.and_then(|s| self.peek_session_error(s));
            let effective_idle = if err_info.is_some() && idle_threshold > 0 {
                idle_threshold.min(ERROR_RETRY_COOLDOWN_MS)
            } else {
                idle_threshold
            };
            let effective_last = err_info
                .as_ref()
                .map(|(at, _)| last_activity.max(*at))
                .unwrap_or(last_activity);
            let elapsed = now.saturating_sub(effective_last);
            if effective_idle > 0 && elapsed <= effective_idle {
                continue;
            }
            let err_note = err_info
                .as_ref()
                .map(|(_, m)| m.as_str())
                .or(gate.acceptance_last_note.as_deref())
                .unwrap_or("验收会话中断或长时间无活动");
            let gate_id = gate.id.clone();
            let gate_title = gate.title.clone();
            let cur_model = gate.acceptance_model.clone();
            let is_quota = err_info
                .as_ref()
                .is_some_and(|(_, m)| Self::is_quota_error_text(m));
            let gate_key = Self::gate_error_key(&project_root, &gate_id);

            enum GateReconcileAction {
                Skip,
                RetrySame(u32),
                EscalateNew(String),
                BlockAtTop(Vec<String>),
            }

            let action = {
                let _graph_guard = self.graph_locks.lock(&project_root).await;
                let Ok(Some(mut fg_graph)) = self.store.get_graph(&project_root) else {
                    continue;
                };
                let Some(fg) = fg_graph.gates.iter_mut().find(|x| x.id == gate_id) else {
                    continue;
                };
                if fg.acceptance_state != AcceptanceState::Running {
                    GateReconcileAction::Skip
                } else if !is_quota && fg.acceptance_auto_retries < MAX_AUTO_RETRIES {
                    fg.acceptance_auto_retries += 1;
                    let attempt = fg.acceptance_auto_retries;
                    fg.acceptance_last_note = Some(format!(
                        "验收会话异常中断，自动第 {attempt}/{MAX_AUTO_RETRIES} 次重试（{err_note}）"
                    ));
                    fg.updated_at = now_ms();
                    fg_graph.updated_at = fg.updated_at;
                    let _ = self.store.upsert_graph(&fg_graph);
                    GateReconcileAction::RetrySame(attempt)
                } else {
                    self.record_errored_model(&gate_key, fg.acceptance_model.as_deref());
                    if let Some((next_model, _)) = self.resolve_next_model_after_error(
                        fg.acceptance_model.as_deref(),
                        &gate_key,
                        is_quota,
                    ) {
                        GateReconcileAction::EscalateNew(next_model)
                    } else {
                        let gids = fg.goal_ids.clone();
                        fg.acceptance_state = AcceptanceState::Blocked;
                        fg.acceptance_auto_retries = 0;
                        fg.acceptance_last_note = Some(format!(
                            "验收会话在可用模型（{}）失败且无其他备用模型（{}），已暂停等待人工处理",
                            fg.acceptance_model.as_deref().unwrap_or("默认模型"),
                            err_note
                        ));
                        fg.updated_at = now_ms();
                        fg_graph.updated_at = fg.updated_at;
                        let _ = self.store.upsert_graph(&fg_graph);
                        GateReconcileAction::BlockAtTop(gids)
                    }
                }
            };

            match action {
                GateReconcileAction::Skip => {}
                GateReconcileAction::RetrySame(attempt) => {
                    if let Some(sid) = acc_sid {
                        self.clear_session_error(sid);
                    }
                    let retry_note = format!(
                        "【验收自动重试 {attempt}/{MAX_AUTO_RETRIES}】上一轮验收异常中断（{err_note}），请接着已有核查进度继续完成逐模块冒烟，并调用 task_acceptance_submit 提交正式裁决与人工测试文档。"
                    );
                    if self
                        .start_gate_acceptance_inner(
                            &project_root,
                            &gate_id,
                            false,
                            None,
                            Some(&retry_note),
                            false,
                        )
                        .await
                        .is_ok()
                    {
                        retried += 1;
                    }
                }
                GateReconcileAction::EscalateNew(next_model) => {
                    if let Some(sid) = acc_sid {
                        self.clear_session_error(sid);
                    }
                    let prev_label = cur_model.as_deref().unwrap_or("原验收模型");
                    let handoff = if is_quota {
                        format!(
                            "【验收配额切换交接】上一验收模型（{prev_label}）触发配额/限流上限（{err_note}），已自动切换至 `{next_model}` 并新开验收会话接力。请检查项目现有改动与服务状态，逐模块完成冒烟验证并调用 task_acceptance_submit 提交正式裁决与人工测试文档。"
                        )
                    } else {
                        format!(
                            "【验收异常升级交接】上一验收模型（{prev_label}）在原会话连续重试 {MAX_AUTO_RETRIES} 次仍未恢复（{err_note}），已自动升级切换至 `{next_model}` 并新开验收会话接力。请检查项目现有改动与服务状态，逐模块完成冒烟验证并调用 task_acceptance_submit 提交正式裁决与人工测试文档。"
                        )
                    };
                    if self
                        .start_gate_acceptance_inner(
                            &project_root,
                            &gate_id,
                            true,
                            Some(next_model),
                            Some(&handoff),
                            true,
                        )
                        .await
                        .is_ok()
                    {
                        retried += 1;
                    }
                }
                GateReconcileAction::BlockAtTop(gids) => {
                    if let Some(sid) = acc_sid {
                        self.clear_session_error(sid);
                    }
                    if self.autonomy().level == AutonomyLevel::L0 {
                        // L0 严格回退：保留旧的暂停任务 + 阻塞问题行为（含自动暂停来源归属与通知）。
                        if let Ok(tasks) = self.store.list_tasks()
                            && let Some(tid) = tasks
                                .into_iter()
                                .find(|tk| {
                                    tk.project == project_root
                                        && tk
                                            .goal_id
                                            .as_deref()
                                            .is_some_and(|gid| gids.iter().any(|x| x == gid))
                                })
                                .map(|tk| tk.id)
                        {
                            let _tg = self.task_locks.lock(&tid).await;
                            if let Ok(updated) = self.store.mutate_task(&tid, |rec| {
                                rec.mark_paused(
                                    format!("验收圈「{gate_title}」在最高档模型重试上限后仍失败，等待人工介入"),
                                    PauseSource::Engine,
                                );
                                rec.acknowledged = false;
                                rec.questions.push(TaskQuestion {
                                    id: uuid::Uuid::new_v4().to_string(),
                                    text: format!("[验收会话无结论] 验收圈「{gate_title}」在最高档模型连续重试 {MAX_AUTO_RETRIES} 次仍失败（{err_note}）。"),
                                    recommendation: Some("检查服务端或验收会话后，点击「重跑验收」或「跳过自动验收」".into()),
                                    blocking: true,
                                    at: now_ms(),
                                    answer: None,
                                    safety: None,
                                    default_answer: None,
                                    options: Vec::new(),
                                    deadline_at: None,
                                });
                                Ok(())
                            }) {
                                notify_user_auto_paused(&updated);
                            }
                        }
                    } else {
                        let risk_note = format!(
                            "验收会话在最高档模型连续重试 {MAX_AUTO_RETRIES} 次仍失败（{err_note}），降级为跳过自动验收并按风险标记放行"
                        );
                        self.auto_risk_accept_gate(
                            &project_root,
                            &gate_id,
                            &risk_note,
                            "acceptance-ladder-exhausted-risk-accept",
                        )
                        .await;
                    }
                    failed += 1;
                }
            }
        }

        let mut empty_goal_nudged = 0;
        let mut structure_nudged = 0;
        if let Ok(graphs) = self.store.list_graphs() {
            for g in graphs {
                let started = self.schedule_ready_tasks(&g.project).await;
                let _ = self.maybe_start_gate_acceptance(&g.project).await;
                if started.is_empty() && self.nudge_stalled_empty_goals(&g.project).await {
                    empty_goal_nudged += 1;
                } else if self.nudge_structure_opportunity(&g.project).await {
                    structure_nudged += 1;
                }
            }
        }

        let tick = self.notify_tick().await.unwrap_or_default();
        Ok(ReconcileResult {
            scanned,
            retried,
            failed,
            inbox_processed,
            inbox_failed,
            empty_goal_nudged,
            structure_nudged,
            alerts_created: tick.active,
            notified: tick.delivered,
        })
    }

    async fn nudge_stalled_empty_goals(&self, project: &str) -> bool {
        let project_root = project.trim();
        if project_root.is_empty() {
            return false;
        }
        let console = match self.store.load_console() {
            Ok(c) => c,
            Err(_) => return false,
        };
        let Some(manager) = console.projects.get(project_root) else {
            return false;
        };
        let Some(graph) = self.store.get_graph(project_root).ok().flatten() else {
            return false;
        };
        let proj_tasks: Vec<TaskRecord> = match self.store.list_tasks() {
            Ok(all) => all
                .into_iter()
                .filter(|t| t.project == project_root)
                .collect(),
            Err(_) => return false,
        };
        let empty_goals = graph::select_ready_empty_goals(&graph, &proj_tasks);
        if empty_goals.is_empty() {
            if let Ok(mut map) = self.empty_goal_nudges.lock() {
                map.remove(project_root);
            }
            return false;
        }
        if proj_tasks
            .iter()
            .any(|t| matches!(t.status, Status::Running | Status::Waiting))
            || !graph::select_ready_tasks(Some(&graph), &proj_tasks, MAX_CONCURRENT_PER_PROJECT)
                .is_empty()
        {
            return false;
        }
        let goal_sig: String = empty_goals
            .iter()
            .map(|g| g.id.as_str())
            .collect::<Vec<_>>()
            .join(",");
        let now = now_ms();
        if let Ok(map) = self.empty_goal_nudges.lock()
            && let Some(prev) = map.get(project_root)
            && prev.graph_updated_at == graph.updated_at
            && prev.goal_sig == goal_sig
            && (prev.count >= MAX_EMPTY_GOAL_NUDGES_PER_SNAPSHOT
                || now.saturating_sub(prev.last_notified_ms) < EMPTY_GOAL_NUDGE_COOLDOWN_MS)
        {
            return false;
        }
        if let Ok(probe) = self.bridge.probe_session(manager.session_id.clone()).await
            && probe.live
            && probe.status.as_deref() != Some("idle")
        {
            return false;
        }
        if let Ok(phase) = self.bridge.get_goal_phase(manager.session_id.clone()).await
            && resume::goal_blocks_resume(phase.as_deref())
        {
            return false;
        }
        let brief = briefs::empty_goal_attention_brief(project_root, &empty_goals, false);
        if self
            .bridge
            .deliver_message(DeliverMessageRequest {
                session_id: manager.session_id.clone(),
                text: brief,
                source: MessageSourceKind::TaskManager,
                attachments: Vec::new(),
            })
            .await
            .is_err()
        {
            return false;
        }
        if let Ok(mut map) = self.empty_goal_nudges.lock() {
            let next_count = match map.get(project_root) {
                Some(prev)
                    if prev.graph_updated_at == graph.updated_at && prev.goal_sig == goal_sig =>
                {
                    prev.count + 1
                }
                _ => 1,
            };
            map.insert(
                project_root.to_string(),
                EmptyGoalNudgeState {
                    graph_updated_at: graph.updated_at,
                    goal_sig,
                    last_notified_ms: now,
                    count: next_count,
                },
            );
        }
        true
    }

    /// 结构机会看门狗：有空槽空转/错误串行/孤儿 queued/待审视/空目标时提醒项目管理器（带防抖，不改任务）。
    async fn nudge_structure_opportunity(&self, project: &str) -> bool {
        let project_root = project.trim();
        if project_root.is_empty() {
            return false;
        }
        let console = match self.store.load_console() {
            Ok(c) => c,
            Err(_) => return false,
        };
        let Some(manager) = console.projects.get(project_root) else {
            return false;
        };
        let Some(graph) = self.store.get_graph(project_root).ok().flatten() else {
            return false;
        };
        let proj_tasks: Vec<TaskRecord> = match self.store.list_tasks() {
            Ok(all) => all
                .into_iter()
                .filter(|t| t.project == project_root)
                .collect(),
            Err(_) => return false,
        };
        let is_git = git::is_git_repo(Path::new(project_root)).await;
        let max_concurrent = if is_git {
            MAX_CONCURRENT_PER_PROJECT
        } else {
            1
        };
        let diag = structure::diagnose(Some(&graph), &proj_tasks, max_concurrent);
        if !diag.has_opportunity() {
            if let Ok(mut map) = self.structure_nudges.lock() {
                map.remove(project_root);
            }
            return false;
        }
        let sig = diag.signature();
        let now = now_ms();
        if let Ok(map) = self.structure_nudges.lock()
            && let Some(prev) = map.get(project_root)
            && prev.graph_updated_at == graph.updated_at
            && prev.goal_sig == sig
            && (prev.count >= MAX_STRUCTURE_NUDGES_PER_SNAPSHOT
                || now.saturating_sub(prev.last_notified_ms) < STRUCTURE_NUDGE_COOLDOWN_MS)
        {
            return false;
        }
        if let Ok(probe) = self.bridge.probe_session(manager.session_id.clone()).await
            && probe.live
            && probe.status.as_deref() != Some("idle")
        {
            return false;
        }
        if let Ok(phase) = self.bridge.get_goal_phase(manager.session_id.clone()).await
            && resume::goal_blocks_resume(phase.as_deref())
        {
            return false;
        }
        let brief = briefs::structure_review_nudge_brief(project_root, &diag);
        if self
            .bridge
            .deliver_message(DeliverMessageRequest {
                session_id: manager.session_id.clone(),
                text: brief,
                source: MessageSourceKind::TaskManager,
                attachments: Vec::new(),
            })
            .await
            .is_err()
        {
            return false;
        }
        if let Ok(mut map) = self.structure_nudges.lock() {
            let next_count = match map.get(project_root) {
                Some(prev) if prev.graph_updated_at == graph.updated_at && prev.goal_sig == sig => {
                    prev.count + 1
                }
                _ => 1,
            };
            map.insert(
                project_root.to_string(),
                EmptyGoalNudgeState {
                    graph_updated_at: graph.updated_at,
                    goal_sig: sig,
                    last_notified_ms: now,
                    count: next_count,
                },
            );
        }
        true
    }

    // --- Resume Policy Facade ---

    pub async fn record_session_event(
        &self,
        session_id: &str,
        origin: Option<&str>,
        event_type: &str,
        reason: Option<&Value>,
        reply_text: Option<&str>,
    ) -> Result<EventDecision> {
        let ids = validate_session_ids("sessionId", &[session_id.to_string()])?;
        let sid = &ids[0];
        let decision = resume::decide_session_event(origin, event_type, reason);
        match decision {
            EventDecision::Kept => {
                self.clear_session_error(sid);
                self.store.track_turn(sid)?;
                let started = self
                    .store
                    .get_turn_started_at(sid)
                    .ok()
                    .flatten()
                    .unwrap_or_else(now_ms);
                self.reopen_tasks_for_active_session(sid, started);
            }
            EventDecision::Dropped => {
                let started_at = self
                    .store
                    .get_turn_started_at(sid)
                    .ok()
                    .flatten()
                    .unwrap_or(0);
                self.store.drop_turn(sid)?;
                if event_type == "turn/end" {
                    if Self::is_error_turn_reason(reason) {
                        self.record_session_error(sid, reason).await;
                    } else if Self::is_completed_turn_reason(reason) {
                        let raw = reply_text.map(str::trim).filter(|s| !s.is_empty());
                        let handled_verdict = self
                            .handle_missing_verdict_on_turn_end(sid, started_at, raw)
                            .await;
                        if !handled_verdict && let Some(text) = raw {
                            self.capture_turn_end_reply(sid, started_at, text);
                        }
                    }
                }
            }
            EventDecision::Ignored => {}
        }
        Ok(decision)
    }

    /// Zero-silent-pass guard (ADR-0018): when a Test or Acceptance session finishes a turn
    /// without invoking its verdict tool, nudge once; if still no verdict, pause/block for human.
    async fn handle_missing_verdict_on_turn_end(
        &self,
        session_id: &str,
        turn_started_at: i64,
        reply_text: Option<&str>,
    ) -> bool {
        let mut handled = false;
        // 1. Check Test Sessions
        if let Ok(tasks) = self.store.list_tasks() {
            for t in tasks {
                if t.test_session_id.as_deref() != Some(session_id)
                    || t.status != Status::Running
                    || t.phase != TaskPhase::Testing
                {
                    continue;
                }
                handled = true;
                let submitted_verdict = t.report.as_ref().is_some_and(|r| {
                    turn_started_at > 0
                        && r.at >= turn_started_at
                        && matches!(r.status.as_deref(), Some("test-pass" | "test-reject"))
                });
                if submitted_verdict {
                    continue;
                }
                let mut risk_finished: Option<String> = None;
                {
                    let _task_guard = self.task_locks.lock(&t.id).await;
                    let Ok(Some(fresh)) = self.store.get_task(&t.id) else {
                        continue;
                    };
                    if fresh.status != Status::Running || fresh.phase != TaskPhase::Testing {
                        continue;
                    }
                    if let Some(raw) = reply_text
                        && Self::is_in_band_quota_or_error_reply(raw)
                    {
                        let err_reason = serde_json::json!({
                            "kind": "error",
                            "error": { "code": "QUOTA", "message": raw }
                        });
                        self.record_session_error(session_id, Some(&err_reason)).await;
                        continue;
                    }
                    if let Some(raw) = reply_text {
                        let capped: String = raw.chars().take(12_000).collect();
                        let _ = self.store.mutate_task(&fresh.id, |rec| {
                            rec.push_report(TaskReport {
                                text: capped,
                                at: now_ms(),
                                evidence: None,
                                status: Some("test-reply".to_string()),
                            });
                            Ok(())
                        });
                    }
                    if fresh.test_nudge_count < MAX_VERDICT_NUDGES {
                        let _ = self.store.mutate_task(&fresh.id, |rec| {
                            rec.test_nudge_count += 1;
                            Ok(())
                        });
                        let nudge = briefs::verdict_nudge_brief(false, &format!("任务 `{}`", fresh.id));
                        let _ = self
                            .bridge
                            .deliver_message(DeliverMessageRequest {
                                session_id: session_id.to_string(),
                                text: nudge,
                                source: MessageSourceKind::TaskManager,
                                attachments: Vec::new(),
                            })
                            .await;
                    } else if self.autonomy().level == AutonomyLevel::L0 {
                        // L0 严格回退：保留旧的 Paused + 阻塞问题行为（含自动暂停来源归属与通知）。
                        if let Ok(updated) = self.store.mutate_task(&fresh.id, |rec| {
                            rec.mark_paused(
                                "测试会话结束回复但未提交正式裁决（pass/reject），已暂停等待人工处理",
                                PauseSource::Engine,
                            );
                            rec.acknowledged = false;
                            rec.questions.push(TaskQuestion {
                                id: uuid::Uuid::new_v4().to_string(),
                                text: "[测试会话未提交裁决] 测试会话已回复但未调用 task_report(verdict)，系统拒绝静默放行。".into(),
                                recommendation: Some("打开测试会话确认或点击「继续再跑 1 轮」/「跳过测试直接放行」".into()),
                                blocking: true,
                                at: now_ms(),
                                answer: None,
                                safety: None,
                                default_answer: None,
                                options: Vec::new(),
                                deadline_at: None,
                            });
                            Ok(())
                        }) {
                            notify_user_auto_paused(&updated);
                        }
                    } else {
                        // S5：重试后仍无 verdict → 未裁决按风险标记继续（不 Paused、不挂阻塞问题）。
                        let reply_excerpt = reply_text
                            .map(|r| r.chars().take(400).collect::<String>())
                            .unwrap_or_default();
                        let risk_note = if reply_excerpt.is_empty() {
                            "测试会话反复结束但未调用 task_report(verdict)，记为 inconclusive 并按风险标记继续".to_string()
                        } else {
                            format!("测试会话未调用 task_report(verdict)（inconclusive）：{reply_excerpt}")
                        };
                        let attention = "测试会话未提交正式裁决，已按未裁决风险标记完成并放行下游与验收".to_string();
                        let report_text = format!(
                            "测试会话结束回复但未提交正式裁决（pass/reject），inconclusive；系统按未裁决风险标记继续。{reply_excerpt}"
                        );
                        let _ = self.store.mutate_task(&fresh.id, |rec| {
                            rec.status = Status::Done;
                            rec.phase = TaskPhase::Done;
                            rec.pause_reason = None;
                            rec.test_nudge_count = 0;
                            rec.pending_acceptance_feedback = None;
                            rec.push_report(TaskReport {
                                text: report_text,
                                at: now_ms(),
                                evidence: None,
                                status: Some("inconclusive".to_string()),
                            });
                            rec.mark_attention(attention);
                            rec.push_risk_note(risk_note);
                            rec.acknowledged = !rec.needs_review;
                            rec.title = strip_done_title_suffix(&rec.title);
                            Ok(())
                        });
                        self.record_decision(
                            AutoDecision::autonomy(
                                "test-verdict-inconclusive-risk-continue",
                                "auto-risk",
                                format!("任务 {} 测试会话未提交正式裁决（inconclusive），按风险标记完成并放行下游与验收", fresh.id),
                                now_ms(),
                            )
                            .for_project(fresh.project.clone())
                            .for_task(fresh.id.clone()),
                        );
                        risk_finished = Some(fresh.project.clone());
                    }
                }
                if let Some(proj) = risk_finished {
                    let _ = self.schedule_ready_tasks(&proj).await;
                    let _ = self.maybe_start_gate_acceptance(&proj).await;
                }
            }
        }

        // 2. Check Acceptance Sessions
        if let Ok(graphs) = self.store.list_graphs() {
            for g in graphs {
                for gate in &g.gates {
                    if gate.acceptance_session_id.as_deref() != Some(session_id)
                        || gate.acceptance_state != AcceptanceState::Running
                    {
                        continue;
                    }
                    handled = true;
                    if let Some(raw) = reply_text
                        && Self::is_in_band_quota_or_error_reply(raw)
                    {
                        let err_reason = serde_json::json!({
                            "kind": "error",
                            "error": { "code": "QUOTA", "message": raw }
                        });
                        self.record_session_error(session_id, Some(&err_reason))
                            .await;
                        continue;
                    }
                    let project_root = g.project.clone();
                    let gate_id = gate.id.clone();
                    let gate_title = gate.title.clone();
                    let mut should_nudge = false;
                    let mut risk_note: Option<String> = None;
                    let mut blocked_task_id: Option<String> = None;
                    {
                        let _graph_guard = self.graph_locks.lock(&project_root).await;
                        let Ok(Some(mut fresh_graph)) = self.store.get_graph(&project_root) else {
                            continue;
                        };
                        let Some(fg) = fresh_graph.gates.iter_mut().find(|x| x.id == gate_id)
                        else {
                            continue;
                        };
                        if fg.acceptance_state != AcceptanceState::Running {
                            continue;
                        }
                        let note_excerpt =
                            reply_text.map(|r| r.chars().take(600).collect::<String>());
                        if fg.acceptance_nudge_count < MAX_VERDICT_NUDGES {
                            fg.acceptance_nudge_count += 1;
                            if let Some(ex) = note_excerpt {
                                fg.acceptance_last_note = Some(ex);
                            }
                            fg.updated_at = now_ms();
                            fresh_graph.updated_at = fg.updated_at;
                            let _ = self.store.upsert_graph(&fresh_graph);
                            should_nudge = true;
                        } else if self.autonomy().level == AutonomyLevel::L0 {
                            // L0 严格回退：保留旧的 Blocked + 阻塞问题行为。
                            let fg_goal_ids = fg.goal_ids.clone();
                            fg.acceptance_state = AcceptanceState::Blocked;
                            fg.acceptance_last_note = Some("验收会话未调用 task_acceptance_submit 提交正式裁决与人工测试文档，已暂停等待人工处理".into());
                            fg.updated_at = now_ms();
                            fresh_graph.updated_at = fg.updated_at;
                            let _ = self.store.upsert_graph(&fresh_graph);
                            if let Ok(tasks) = self.store.list_tasks() {
                                blocked_task_id = tasks
                                    .into_iter()
                                    .find(|tk| {
                                        tk.project == project_root
                                            && tk.goal_id.as_deref().is_some_and(|gid| {
                                                fg_goal_ids.iter().any(|x| x == gid)
                                            })
                                    })
                                    .map(|tk| tk.id);
                            }
                        } else {
                            // S6：重试后仍无裁决 → 未裁决按风险标记继续（不 Blocked、不挂阻塞问题）。
                            risk_note = Some(format!(
                                "验收会话未调用 task_acceptance_submit 提交正式裁决与人工测试文档（第 {} 次静默结束，inconclusive），按未裁决风险标记继续{}",
                                fg.acceptance_nudge_count + 1,
                                note_excerpt
                                    .as_deref()
                                    .filter(|s| !s.trim().is_empty())
                                    .map(|s| format!("：{s}"))
                                    .unwrap_or_default()
                            ));
                        }
                    }
                    if should_nudge {
                        let nudge = briefs::verdict_nudge_brief(
                            true,
                            &format!("验收圈 `{gate_id}` · {gate_title}"),
                        );
                        let _ = self
                            .bridge
                            .deliver_message(DeliverMessageRequest {
                                session_id: session_id.to_string(),
                                text: nudge,
                                source: MessageSourceKind::TaskManager,
                                attachments: Vec::new(),
                            })
                            .await;
                    } else if let Some(note) = risk_note {
                        let _ = self
                            .auto_risk_accept_gate(
                                &project_root,
                                &gate_id,
                                &note,
                                "acceptance-inconclusive-risk-accept",
                            )
                            .await;
                    } else if let Some(tid) = blocked_task_id {
                        let _tg = self.task_locks.lock(&tid).await;
                        let _ = self.store.mutate_task(&tid, |rec| {
                            rec.questions.push(TaskQuestion {
                                id: uuid::Uuid::new_v4().to_string(),
                                text: format!("[验收会话未提交裁决] 验收圈「{gate_title}」未提交正式裁决或人工测试文档，系统拒绝静默放行。"),
                                recommendation: Some("打开验收会话确认，或在验收面板点击「重跑验收」/「跳过自动验收」".into()),
                                blocking: true,
                                at: now_ms(),
                                answer: None,

                                safety: None,
                                default_answer: None,
                                options: Vec::new(),
                                deadline_at: None,
                            });
                            Ok(())
                        });
                    }
                }
            }
        }
        handled
    }

    fn is_error_turn_reason(reason: Option<&Value>) -> bool {
        match reason {
            Some(Value::String(s)) => matches!(s.as_str(), "error" | "failed" | "timeout"),
            Some(Value::Object(map)) => {
                matches!(
                    map.get("kind").and_then(Value::as_str),
                    Some("error" | "failed" | "timeout")
                ) || map.get("error").is_some_and(|v| !v.is_null())
            }
            _ => false,
        }
    }

    fn extract_turn_error_text(reason: Option<&Value>) -> String {
        if let Some(Value::Object(map)) = reason {
            if let Some(err_obj) = map.get("error").and_then(Value::as_object) {
                let code = err_obj
                    .get("code")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .trim();
                let msg = err_obj
                    .get("message")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .trim();
                let joined = match (code.is_empty(), msg.is_empty()) {
                    (false, false) => format!("{code}: {msg}"),
                    (false, true) => code.to_string(),
                    (true, false) => msg.to_string(),
                    (true, true) => String::new(),
                };
                if !joined.is_empty() {
                    return joined.chars().take(240).collect();
                }
            }
            if let Some(msg) = map
                .get("message")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                return msg.chars().take(240).collect();
            }
            if let Some(kind) = map.get("kind").and_then(Value::as_str) {
                return kind.to_string();
            }
        }
        "服务端报错中断".to_string()
    }

    fn peek_session_error(&self, session_id: &str) -> Option<(i64, String)> {
        self.errored_sessions
            .lock()
            .ok()
            .and_then(|m| m.get(session_id).cloned())
    }

    fn clear_session_error(&self, session_id: &str) {
        if let Ok(mut m) = self.errored_sessions.lock() {
            m.remove(session_id);
        }
    }

    async fn record_session_error(&self, session_id: &str, reason: Option<&Value>) {
        let msg = Self::extract_turn_error_text(reason);
        if let Ok(mut m) = self.errored_sessions.lock() {
            m.insert(session_id.to_string(), (now_ms(), msg.clone()));
        }
        if let Ok(graphs) = self.store.list_graphs() {
            for g in graphs {
                let Some(gate_id) = g
                    .gates
                    .iter()
                    .find(|gt| {
                        gt.acceptance_session_id.as_deref() == Some(session_id)
                            && gt.acceptance_state == AcceptanceState::Running
                    })
                    .map(|gt| gt.id.clone())
                else {
                    continue;
                };
                let _guard = self.graph_locks.lock(&g.project).await;
                if let Ok(Some(mut fg)) = self.store.get_graph(&g.project)
                    && let Some(gate) = fg.gates.iter_mut().find(|gt| gt.id == gate_id)
                    && gate.acceptance_state == AcceptanceState::Running
                {
                    gate.acceptance_last_note =
                        Some(format!("服务端报错中断，等待自动重试：{msg}"));
                    gate.updated_at = now_ms();
                    fg.updated_at = gate.updated_at;
                    let _ = self.store.upsert_graph(&fg);
                }
            }
        }
    }

    fn is_completed_turn_reason(reason: Option<&Value>) -> bool {
        match reason {
            None => true,
            Some(Value::String(s)) => s == "completed" || s == "complete",
            Some(Value::Object(map)) => matches!(
                map.get("kind").and_then(Value::as_str),
                None | Some("completed" | "complete")
            ),
            _ => false,
        }
    }

    fn should_reopen_on_active_turn(task: &TaskRecord, turn_started_at: i64) -> bool {
        if task.locked_done {
            return false;
        }
        // Pausing is an explicit user/manager/engine decision: a live session or a /state
        // poll must never quietly flip a paused task back to running.
        if task.status == Status::Paused {
            return false;
        }
        // Only heal a stale terminal/queued status predating the active turn; a task
        // finished during the turn must stay done or reconcile reopens it forever.
        if task.updated_at > turn_started_at {
            return false;
        }
        matches!(task.status, Status::Done | Status::Failed | Status::Queued)
            || (task.status == Status::Waiting && !task.has_open_questions())
    }

    fn reopen_tasks_for_active_session(&self, session_id: &str, turn_started_at: i64) {
        let Ok(tasks) = self.store.list_tasks() else {
            return;
        };
        let mut reopened_any = false;
        for t in tasks {
            let matches_exec = t.exec_session_id.as_deref() == Some(session_id);
            let matches_test =
                t.phase == TaskPhase::Testing && t.test_session_id.as_deref() == Some(session_id);
            if (matches_exec || matches_test)
                && Self::should_reopen_on_active_turn(&t, turn_started_at)
                && self
                    .store
                    .mutate_task(&t.id, |rec| {
                        rec.status = Status::Running;
                        rec.clear_pause();
                        rec.test_nudge_count = 0;
                        rec.acknowledged = false;
                        rec.title = strip_done_title_suffix(&rec.title);
                        Ok(())
                    })
                    .is_ok()
            {
                reopened_any = true;
            }
        }
        if reopened_any {
            self.clear_sidebar_shown(Some(session_id));
        }
    }

    /// Safety-net capture: when a Running task's exec session finishes a completed turn
    /// without calling `task_report` during that turn, preserve its latest assistant reply
    /// in `reports`/`report` so the user sees it directly inside Task Manager.
    fn capture_turn_end_reply(&self, session_id: &str, turn_started_at: i64, reply_text: &str) {
        let Ok(tasks) = self.store.list_tasks() else {
            return;
        };
        let capped: String = reply_text.chars().take(12_000).collect();
        for t in tasks {
            if t.exec_session_id.as_deref() != Some(session_id) || t.status != Status::Running {
                continue;
            }
            let reported_this_turn = t
                .report
                .as_ref()
                .is_some_and(|r| turn_started_at > 0 && r.at >= turn_started_at);
            if reported_this_turn {
                continue;
            }
            let had_prior_report = t.report.is_some();
            let reply = TaskReport {
                text: capped.clone(),
                at: now_ms(),
                evidence: None,
                status: Some("reply".to_string()),
            };
            let _ = self.store.mutate_task(&t.id, |rec| {
                rec.push_report(reply);
                rec.acknowledged = false;
                rec.title = strip_done_title_suffix(&rec.title);
                if had_prior_report && rec.skip_test && !rec.has_open_questions() {
                    rec.status = Status::Done;
                    rec.phase = TaskPhase::Done;
                    rec.clear_pause();
                }
                Ok(())
            });
        }
    }

    pub fn sweep_select(
        &self,
        headers: Option<&[StoredHeader]>,
        archived_ids: &[String],
        live_ids: &[String],
        live_agents: &[LiveAgent],
    ) -> Result<ResumeSelection> {
        let tracked = self.store.list_active_turns()?;
        Ok(resume::partition_resumes_with_agents(
            &tracked,
            headers,
            archived_ids,
            live_ids,
            live_agents,
        ))
    }

    pub fn drop_turn(&self, session_id: &str) -> Result<()> {
        let ids = validate_session_ids("sessionId", &[session_id.to_string()])?;
        self.store.drop_turn(&ids[0])
    }

    pub fn classify_error(
        &self,
        code: Option<&str>,
        name: Option<&str>,
        message: Option<&str>,
    ) -> bool {
        resume::is_writer_held_error(code, name, message)
    }

    pub fn check_goal(&self, phase: Option<&str>) -> bool {
        resume::goal_blocks_resume(phase)
    }

    pub fn check_live(&self, status: Option<&str>) -> bool {
        resume::live_agent_needs_resume(status)
    }
}

/// Best-effort desktop notification for an automatic pause. The task panel always shows
/// the pause reason banner; this is an extra push so the user does not miss it.
pub(crate) fn notify_user_auto_paused(task: &TaskRecord) {
    if task.status == Status::Paused {
        notify_user_auto_paused_platform(task);
    }
}

#[cfg(all(target_os = "linux", not(test)))]
fn notify_user_auto_paused_platform(task: &TaskRecord) {
    if std::env::var_os("DSH_TASK_MANAGER_NO_DESKTOP_NOTIFY").is_some() {
        return;
    }
    let reason = task.pause_reason.as_deref().unwrap_or("未提供原因");
    let source = match task.pause_source {
        Some(PauseSource::Manager) => "项目管理器",
        Some(PauseSource::Engine) => "系统",
        _ => "系统",
    };
    let title = format!("任务被{source}自动暂停：{}", task.title);
    let body = format!(
        "{reason}\n项目：{}\n打开任务台可查看原因并恢复。",
        task.project
    );
    let _ = std::process::Command::new("notify-send")
        .arg("-a")
        .arg("dsh-task-manager")
        .arg("-u")
        .arg("normal")
        .arg(&title)
        .arg(&body)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn();
}

#[cfg(not(all(target_os = "linux", not(test))))]
fn notify_user_auto_paused_platform(_task: &TaskRecord) {}

fn trim_opt(raw: String) -> Option<String> {
    let t = raw.trim();
    if t.is_empty() {
        None
    } else {
        Some(t.to_string())
    }
}

fn basename_of(path: &str) -> Option<String> {
    Path::new(path)
        .file_name()
        .and_then(|n| n.to_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
}

fn short_task_id(id: &str) -> String {
    let short: String = id
        .chars()
        .filter(char::is_ascii_alphanumeric)
        .take(8)
        .collect();
    if short.is_empty() {
        "task".to_string()
    } else {
        short
    }
}

fn should_fallback_exec_preset(err: &OrchestratorError) -> bool {
    if err.code == ErrorCode::CreationFailed {
        return true;
    }
    let msg = err.message.to_ascii_lowercase();
    msg.contains("preset")
        && (msg.contains("unsupported")
            || msg.contains("unknown")
            || msg.contains("not found")
            || msg.contains("missing"))
}

fn fnv1a64(bytes: &[u8]) -> u64 {
    let mut hash: u64 = 0xcbf29ce484222325;
    for &b in bytes {
        hash ^= u64::from(b);
        hash = hash.wrapping_mul(0x100000001b3);
    }
    hash
}

async fn move_inbox_file(src: &Path, dest_dir: &Path, file_name: &str) {
    if tokio::fs::create_dir_all(dest_dir).await.is_err() {
        return;
    }
    let mut dest = dest_dir.join(file_name);
    if tokio::fs::metadata(&dest).await.is_ok() {
        let stem = Path::new(file_name)
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or("trigger");
        let ext = Path::new(file_name)
            .extension()
            .and_then(|e| e.to_str())
            .unwrap_or("txt");
        dest = dest_dir.join(format!("{stem}-{}.{ext}", now_ms()));
    }
    if tokio::fs::rename(src, &dest).await.is_err() && tokio::fs::copy(src, &dest).await.is_ok() {
        let _ = tokio::fs::remove_file(src).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::bridge::{BoxFuture, DeliverMessageResponse, ProbeSessionResponse};
    use crate::models::{FileAttachmentRef, ImageAttachmentRef};
    use crate::workspaces::RawWorkspace;
    use std::sync::Mutex;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use tempfile::TempDir;

    struct MockBridge {
        next_sid: AtomicUsize,
        created_presets: Mutex<Vec<String>>,
        created_cwds: Mutex<Vec<String>>,
        selected_models: Mutex<Vec<(String, String)>>,
        delivered: Mutex<Vec<DeliverMessageRequest>>,
        seated: Mutex<Vec<EnsureWorkspaceSeatRequest>>,
        workspaces: Mutex<Vec<RawWorkspace>>,
        fail_exec_preset_with: Mutex<Option<ErrorCode>>,
        fail_all_create: Mutex<Option<ErrorCode>>,
        fail_deliver: Mutex<Option<ErrorCode>>,
        probe_map: Mutex<HashMap<String, ProbeSessionResponse>>,
        goal_map: Mutex<HashMap<String, Option<String>>>,
        catalog: Mutex<Vec<ModelCatalogEntry>>,
        fail_select_model: Mutex<Option<ErrorCode>>,
    }

    impl Default for MockBridge {
        fn default() -> Self {
            Self {
                next_sid: AtomicUsize::new(1),
                created_presets: Mutex::new(Vec::new()),
                created_cwds: Mutex::new(Vec::new()),
                selected_models: Mutex::new(Vec::new()),
                delivered: Mutex::new(Vec::new()),
                seated: Mutex::new(Vec::new()),
                workspaces: Mutex::new(Vec::new()),
                fail_exec_preset_with: Mutex::new(None),
                fail_all_create: Mutex::new(None),
                fail_deliver: Mutex::new(None),
                probe_map: Mutex::new(HashMap::new()),
                goal_map: Mutex::new(HashMap::new()),
                catalog: Mutex::new(Vec::new()),
                fail_select_model: Mutex::new(None),
            }
        }
    }

    impl HostBridge for MockBridge {
        fn create_session(
            &self,
            req: CreateSessionRequest,
        ) -> BoxFuture<'_, Result<CreateSessionResponse>> {
            Box::pin(async move {
                self.created_presets
                    .lock()
                    .unwrap()
                    .push(req.agent_preset.clone());
                self.created_cwds.lock().unwrap().push(req.cwd.clone());
                if let Some(code) = *self.fail_all_create.lock().unwrap() {
                    return Err(OrchestratorError::new(code, "forced create failure"));
                }
                if req.agent_preset == EXEC_PRESET
                    && let Some(code) = *self.fail_exec_preset_with.lock().unwrap()
                {
                    return Err(OrchestratorError::new(code, "exec preset unavailable"));
                }
                let n = self.next_sid.fetch_add(1, Ordering::Relaxed);
                Ok(CreateSessionResponse {
                    session_id: format!("sid-{n}"),
                })
            })
        }

        fn deliver_message(
            &self,
            req: DeliverMessageRequest,
        ) -> BoxFuture<'_, Result<DeliverMessageResponse>> {
            Box::pin(async move {
                if let Some(code) = *self.fail_deliver.lock().unwrap() {
                    return Err(OrchestratorError::new(code, "forced delivery failure"));
                }
                self.delivered.lock().unwrap().push(req);
                Ok(DeliverMessageResponse {
                    transport: DeliveryTransport::Live,
                })
            })
        }

        fn probe_session(&self, session_id: String) -> BoxFuture<'_, Result<ProbeSessionResponse>> {
            Box::pin(async move {
                Ok(self
                    .probe_map
                    .lock()
                    .unwrap()
                    .get(&session_id)
                    .cloned()
                    .unwrap_or(ProbeSessionResponse {
                        live: false,
                        status: None,
                        last_activity_ms: Some(1),
                    }))
            })
        }

        fn list_workspaces(&self) -> BoxFuture<'_, Result<Vec<RawWorkspace>>> {
            Box::pin(async move { Ok(self.workspaces.lock().unwrap().clone()) })
        }

        fn ensure_workspace_seat(
            &self,
            req: EnsureWorkspaceSeatRequest,
        ) -> BoxFuture<'_, Result<()>> {
            Box::pin(async move {
                self.seated.lock().unwrap().push(req);
                Ok(())
            })
        }

        fn list_stored_sessions(&self) -> BoxFuture<'_, Result<Vec<StoredHeader>>> {
            Box::pin(async move { Ok(Vec::new()) })
        }

        fn list_archived_sessions(&self) -> BoxFuture<'_, Result<Vec<String>>> {
            Box::pin(async move { Ok(Vec::new()) })
        }


        fn list_model_catalog(&self) -> BoxFuture<'_, Result<Vec<ModelCatalogEntry>>> {
            Box::pin(async move { Ok(self.catalog.lock().unwrap().clone()) })
        }

        fn get_goal_phase(&self, session_id: String) -> BoxFuture<'_, Result<Option<String>>> {
            Box::pin(async move {
                Ok(self
                    .goal_map
                    .lock()
                    .unwrap()
                    .get(&session_id)
                    .cloned()
                    .flatten())
            })
        }

        fn select_model(
            &self,
            session_id: String,
            provider: String,
            model: String,
        ) -> BoxFuture<'_, Result<()>> {
            Box::pin(async move {
                if let Some(code) = *self.fail_select_model.lock().unwrap() {
                    return Err(OrchestratorError::new(code, "host refused the model"));
                }
                self.selected_models
                    .lock()
                    .unwrap()
                    .push((session_id, format!("{provider}/{model}")));
                Ok(())
            })
        }
    }

    fn force_autonomy_l0(engine: &TaskManagerEngine) {
        let mut routing = engine.store.load_routing().unwrap_or_default();
        routing.autonomy.level = AutonomyLevel::L0;
        engine.store.save_routing(&routing).unwrap();
    }

    fn make_engine() -> (TempDir, Arc<MockBridge>, TaskManagerEngine) {
        let tmp = TempDir::new().unwrap();
        let store = Arc::new(Store::open(tmp.path().join("state")).unwrap());
        let bridge = Arc::new(MockBridge::default());
        let engine = TaskManagerEngine::new(
            store,
            bridge.clone(),
            EngineConfig {
                process_cwd: tmp.path().to_path_buf(),
                home_dir: Some(tmp.path().to_path_buf()),
            },
        );
        (tmp, bridge, engine)
    }

    async fn init_git_repo(dir: &Path) {
        tokio::fs::create_dir_all(dir).await.unwrap();
        git::git_output(dir, &["init", "-b", "main"], 15)
            .await
            .unwrap();
        git::git_output(dir, &["config", "user.email", "t@example.com"], 10)
            .await
            .unwrap();
        git::git_output(dir, &["config", "user.name", "Test"], 10)
            .await
            .unwrap();
        tokio::fs::write(dir.join("README.md"), "hello\n")
            .await
            .unwrap();
        git::git_output(dir, &["add", "README.md"], 10)
            .await
            .unwrap();
        git::git_output(dir, &["commit", "-m", "init"], 15)
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn two_layer_assign_dispatch_and_dedup() {
        let (tmp, bridge, engine) = make_engine();
        let proj = tmp.path().join("demo-proj");
        bridge.workspaces.lock().unwrap().push(RawWorkspace {
            path: Some(proj.to_string_lossy().to_string()),
            title: Some("Demo".into()),
        });

        let first = engine
            .assign_to_console("修复首页", None, Some("panel"), &[])
            .await
            .unwrap();
        let second = engine
            .assign_to_console("再来一条", None, None, &[])
            .await
            .unwrap();
        assert_eq!(first.manager_session_id, second.manager_session_id);
        assert_eq!(first.delivered, DeliveryTransport::Live);
        assert!(bridge.delivered.lock().unwrap()[0].text.contains("Demo"));

        let d1 = engine
            .dispatch_to_project(
                DispatchProjectInput {
                    project: proj.to_string_lossy().to_string(),
                    text: "修复首页".into(),
                    title: None,
                    source: Some("panel".into()),
                    run_mode: None,
                    needs_review: Some(true),
                    dispatch_id: None,
                    attachments: Vec::new(),
                },
                Some(&first.manager_session_id),
            )
            .await
            .unwrap();
        assert!(!d1.reused);
        assert_eq!(
            d1.task.global_session_id.as_deref(),
            Some(first.manager_session_id.as_str())
        );
        assert_eq!(
            d1.task.project_session_id.as_deref(),
            Some(d1.manager_session_id.as_str())
        );

        let d2 = engine
            .dispatch_to_project(
                DispatchProjectInput {
                    project: proj.to_string_lossy().to_string(),
                    text: "  修复首页  ".into(),
                    title: None,
                    source: None,
                    run_mode: None,
                    needs_review: None,
                    dispatch_id: None,
                    attachments: Vec::new(),
                },
                Some(&first.manager_session_id),
            )
            .await
            .unwrap();
        assert!(d2.reused);
        assert_eq!(d2.task.id, d1.task.id);
        assert_eq!(engine.state_snapshot().await.unwrap().tasks.len(), 1);
    }

    #[tokio::test]
    async fn dispatch_bundles_attach_by_id_fallback_and_report_warning() {
        let (tmp, bridge, engine) = make_engine();
        let project_path = tmp.path().join("bundle-proj");
        init_git_repo(&project_path).await;
        let project = project_path.to_string_lossy().to_string();
        let image = TaskAttachment::Image {
            attachment: ImageAttachmentRef {
                attachment_id: format!("sha256:{}", "a".repeat(64)),
                media_type: "image/png".into(),
                bytes: 12_345,
                width: 800,
                height: 600,
                name: Some("shot.png".into()),
            },
            added_at: 100,
        };
        let file = TaskAttachment::File {
            attachment: FileAttachmentRef {
                attachment_id: format!("sha256:{}", "b".repeat(64)),
                name: "demo.mp4".into(),
                bytes: 52_428_800,
            },
            added_at: 200,
        };
        let make_input = {
            let project = project.clone();
            move |text: &str, dispatch_id: Option<String>| DispatchProjectInput {
                project: project.clone(),
                text: text.to_string(),
                title: None,
                source: Some("panel".into()),
                run_mode: None,
                needs_review: None,
                dispatch_id,
                attachments: Vec::new(),
            }
        };

        // 1. explicit dispatchId: global brief carries attachment blocks + id; created task gets it.
        let first = engine
            .assign_to_console(
                "任务甲",
                Some(&project),
                Some("panel"),
                std::slice::from_ref(&image),
            )
            .await
            .unwrap();
        let first_id = first.dispatch_id.clone().expect("dispatchId");
        assert!(first_id.starts_with("dsp-"));
        {
            let delivered = bridge.delivered.lock().unwrap();
            let last = delivered.last().unwrap();
            assert_eq!(last.session_id, first.manager_session_id);
            assert_eq!(last.attachments, vec![image.clone()]);
            assert!(last.text.contains(&first_id));
            assert!(
                last.text
                    .contains("## 任务附件（1 个，已随本消息以附件块送达）")
            );
        }
        let d1 = engine
            .dispatch_to_project(
                make_input("任务甲", Some(first_id.clone())),
                Some(&first.manager_session_id),
            )
            .await
            .unwrap();
        assert!(!d1.reused);
        assert!(d1.attachment_warning.is_none());
        assert_eq!(d1.task.attachments, vec![image.clone()]);
        assert!(
            engine
                .store
                .take_dispatch_bundle(&first_id)
                .unwrap()
                .is_none()
        );
        {
            let delivered = bridge.delivered.lock().unwrap();
            let last = delivered.last().unwrap();
            assert_eq!(last.session_id, d1.manager_session_id);
            assert_eq!(last.attachments, vec![image.clone()]);
            assert!(
                last.text
                    .contains("## 任务附件（1 个，已随本消息以附件块送达）")
            );
        }

        // 2. reused card merges the second dispatch bundle's attachment (dedup before merge).
        let second = engine
            .assign_to_console(
                "任务甲",
                Some(&project),
                Some("panel"),
                std::slice::from_ref(&file),
            )
            .await
            .unwrap();
        let d2 = engine
            .dispatch_to_project(
                make_input("任务甲", second.dispatch_id.clone()),
                Some(&first.manager_session_id),
            )
            .await
            .unwrap();
        assert!(d2.reused);
        assert_eq!(d2.task.id, d1.task.id);
        assert_eq!(d2.task.attachments, vec![image.clone(), file.clone()]);

        // 3. missing dispatchId falls back to same-session + same-text recent bundle.
        let third = engine
            .assign_to_console(
                "任务乙",
                Some(&project),
                Some("panel"),
                std::slice::from_ref(&file),
            )
            .await
            .unwrap();
        assert!(third.dispatch_id.is_some());
        let d3 = engine
            .dispatch_to_project(make_input("任务乙", None), Some(&third.manager_session_id))
            .await
            .unwrap();
        assert_eq!(d3.task.attachments, vec![file.clone()]);
        assert!(d3.attachment_warning.is_none());

        // 4. unknown explicit dispatchId warns without consuming the pending bundle.
        let fourth = engine
            .assign_to_console(
                "任务丙",
                Some(&project),
                Some("panel"),
                std::slice::from_ref(&image),
            )
            .await
            .unwrap();
        let fourth_id = fourth.dispatch_id.clone().expect("dispatchId");
        let d4 = engine
            .dispatch_to_project(
                make_input("任务丙", Some("dsp-missing".into())),
                Some(&fourth.manager_session_id),
            )
            .await
            .unwrap();
        assert!(d4.task.attachments.is_empty());
        assert!(
            d4.attachment_warning
                .as_deref()
                .unwrap()
                .contains("dsp-missing")
        );
        let d5 = engine
            .dispatch_to_project(
                make_input("任务丙", Some(fourth_id.clone())),
                Some(&fourth.manager_session_id),
            )
            .await
            .unwrap();
        assert!(d5.reused);
        assert_eq!(d5.task.attachments, vec![image.clone()]);
        assert!(
            engine
                .store
                .take_dispatch_bundle(&fourth_id)
                .unwrap()
                .is_none()
        );

        // 5. dispatchId owned by another session is forbidden and stays available to its owner.
        let fifth = engine
            .assign_to_console(
                "任务丁",
                Some(&project),
                Some("panel"),
                std::slice::from_ref(&file),
            )
            .await
            .unwrap();
        let fifth_id = fifth.dispatch_id.clone().expect("dispatchId");
        let err = engine
            .dispatch_to_project(
                make_input("任务丁", Some(fifth_id.clone())),
                Some("intruder"),
            )
            .await
            .unwrap_err();
        assert_eq!(err.code, ErrorCode::Forbidden);
        let d6 = engine
            .dispatch_to_project(
                make_input("任务丁", Some(fifth_id.clone())),
                Some(&fifth.manager_session_id),
            )
            .await
            .unwrap();
        assert_eq!(d6.task.attachments, vec![file.clone()]);
    }

    /// 超窗未消费的派发批次只告警不消费；显式 dispatchId 只能用一次，重放要告警。
    #[tokio::test]
    async fn stale_dispatch_bundle_and_reused_dispatch_id_warn_without_attaching() {
        let (tmp, bridge, engine) = make_engine();
        let project_path = tmp.path().join("stale-bundle-proj");
        init_git_repo(&project_path).await;
        let project = project_path.to_string_lossy().to_string();
        let file = TaskAttachment::File {
            attachment: FileAttachmentRef {
                attachment_id: format!("sha256:{}", "e".repeat(64)),
                name: "clip.mp4".into(),
                bytes: 4_096,
            },
            added_at: 10,
        };
        let make_input = {
            let project = project.clone();
            move |text: &str, dispatch_id: Option<String>| DispatchProjectInput {
                project: project.clone(),
                text: text.to_string(),
                title: None,
                source: Some("panel".into()),
                run_mode: None,
                needs_review: None,
                dispatch_id,
                attachments: Vec::new(),
            }
        };

        // 1. bundle older than the 5-minute fallback window, dispatchId omitted: warn, keep bundle, no attachments.
        let stale_text = "超窗任务";
        let stale_id = "dsp-stale-window";
        let stale_hash = sha256_hex(stale_text.as_bytes());
        engine
            .store
            .insert_dispatch_bundle(&DispatchBundle {
                id: stale_id.into(),
                session_id: Some("sess-bundle".into()),
                text_hash: stale_hash.clone(),
                attachments: vec![file.clone()],
                created_at: crate::models::now_ms() - DISPATCH_BUNDLE_FALLBACK_WINDOW_MS - 600_000,
            })
            .unwrap();
        bridge.delivered.lock().unwrap().clear();
        let stale = engine
            .dispatch_to_project(make_input(stale_text, None), Some("sess-bundle"))
            .await
            .unwrap();
        assert!(stale.task.attachments.is_empty());
        let warning = stale.attachment_warning.clone().expect("stale warning");
        assert!(warning.contains(stale_id), "{warning}");
        assert!(warning.contains("未传 dispatchId"), "{warning}");
        assert!(warning.contains("1 个附件"), "{warning}");
        assert!(
            engine
                .store
                .find_matching_dispatch_bundle("sess-bundle", &stale_hash)
                .unwrap()
                .is_some(),
            "stale bundle must stay unconsumed"
        );
        {
            let delivered = bridge.delivered.lock().unwrap();
            let last = delivered.last().unwrap();
            assert!(last.attachments.is_empty());
            assert!(!last.text.contains("任务附件"));
        }

        // 2. explicit dispatchId is consumed once; a replay of the same id warns without attachments.
        let fresh = engine
            .assign_to_console(
                "一次性任务",
                Some(&project),
                Some("panel"),
                std::slice::from_ref(&file),
            )
            .await
            .unwrap();
        let fresh_id = fresh.dispatch_id.clone().expect("dispatchId");
        let used = engine
            .dispatch_to_project(
                make_input("一次性任务", Some(fresh_id.clone())),
                Some(&fresh.manager_session_id),
            )
            .await
            .unwrap();
        assert_eq!(used.task.attachments, vec![file.clone()]);
        assert!(used.attachment_warning.is_none());
        let replay = engine
            .dispatch_to_project(
                make_input("重放任务", Some(fresh_id.clone())),
                Some(&fresh.manager_session_id),
            )
            .await
            .unwrap();
        assert!(replay.task.attachments.is_empty());
        let replay_warning = replay.attachment_warning.clone().expect("replay warning");
        assert!(replay_warning.contains(&fresh_id), "{replay_warning}");
        assert!(replay_warning.contains("不存在或已被使用"), "{replay_warning}");
    }

    #[tokio::test]
    async fn task_attachments_follow_execution_test_and_acceptance_deliveries() {
        let (tmp, bridge, engine) = make_engine();
        let repo = tmp.path().join("att-follow-proj");
        init_git_repo(&repo).await;
        let proj = repo.to_string_lossy().to_string();
        let image = TaskAttachment::Image {
            attachment: ImageAttachmentRef {
                attachment_id: format!("sha256:{}", "a".repeat(64)),
                media_type: "image/png".into(),
                bytes: 12_345,
                width: 800,
                height: 600,
                name: Some("shot.png".into()),
            },
            added_at: 100,
        };
        let file = TaskAttachment::File {
            attachment: FileAttachmentRef {
                attachment_id: format!("sha256:{}", "b".repeat(64)),
                name: "demo.mp4".into(),
                bytes: 52_428_800,
            },
            added_at: 200,
        };
        let file2 = TaskAttachment::File {
            attachment: FileAttachmentRef {
                attachment_id: format!("sha256:{}", "c".repeat(64)),
                name: "notes.pdf".into(),
                bytes: 4_096,
            },
            added_at: 300,
        };

        let disp = engine
            .dispatch_to_project(
                DispatchProjectInput {
                    project: proj.clone(),
                    text: "任务A".into(),
                    title: Some("A".into()),
                    source: None,
                    run_mode: Some(RunMode::Cwd),
                    needs_review: Some(true),
                    dispatch_id: None,
                    attachments: vec![image.clone(), file.clone()],
                },
                None,
            )
            .await
            .unwrap();
        let tid_a = disp.task.id.clone();
        let goal_id = disp.task.goal_id.clone().expect("auto goal");

        // 1. Dev execution brief + delivery carry the task's attachments.
        bridge.delivered.lock().unwrap().clear();
        let started_a = engine.start_execution(&tid_a, None).await.unwrap();
        let dev_a = started_a.session_id.clone();
        {
            let delivered = bridge.delivered.lock().unwrap();
            let last = delivered.last().unwrap();
            assert_eq!(last.session_id, dev_a);
            assert_eq!(last.attachments, vec![image.clone(), file.clone()]);
            assert!(
                last.text
                    .contains("## 任务附件（2 个，已随本消息以附件块送达）")
            );
            assert!(last.text.contains("shot.png"));
            assert!(last.text.contains("demo.mp4"));
        }

        // 2. Dev report hands off to the Test Session with the same attachments.
        bridge.delivered.lock().unwrap().clear();
        let dev_report = engine
            .submit_report(&tid_a, Status::Done, "A 写完", None, None, Some(&dev_a))
            .await
            .unwrap();
        let test_a = dev_report.task.test_session_id.clone().expect("test session");
        {
            let delivered = bridge.delivered.lock().unwrap();
            let to_test = delivered
                .iter()
                .find(|m| m.session_id == test_a)
                .expect("test session delivery");
            assert_eq!(to_test.attachments, vec![image.clone(), file.clone()]);
            assert!(
                to_test
                    .text
                    .contains("## 任务附件（2 个，已随本消息以附件块送达）")
            );
            assert!(to_test.text.contains("demo.mp4"));
        }

        // 3. A second task in the same goal adds a duplicate image and a new file; it skips
        //    testing so the goal is not done until A's test passes.
        bridge.delivered.lock().unwrap().clear();
        let b = engine
            .create_task(
                CreateTaskInput {
                    title: Some("B".into()),
                    content: "任务B".into(),
                    project: proj.clone(),
                    run_mode: Some(RunMode::Cwd),
                    needs_review: Some(true),
                    goal_id: Some(goal_id.clone()),
                    batch: None,
                    depends_on: Vec::new(),
                    model: None,
                    skip_test: Some(true),
                    start_now: true,
                    source: None,
                    attachments: vec![image.clone(), file2.clone()],
                    skip_review: None,
                },
                None,
            )
            .await
            .unwrap();
        assert_eq!(b.goal_id.as_deref(), Some(goal_id.as_str()));
        let dev_b = b.exec_session_id.clone().expect("B exec session");
        {
            let delivered = bridge.delivered.lock().unwrap();
            let to_b = delivered
                .iter()
                .rev()
                .find(|m| m.session_id == dev_b)
                .expect("B execution delivery");
            assert_eq!(to_b.attachments, vec![image.clone(), file2.clone()]);
            assert!(to_b.text.contains("notes.pdf"));
        }
        engine
            .submit_report(&b.id, Status::Done, "B 写完", None, None, Some(&dev_b))
            .await
            .unwrap();
        let gate_before = engine.store.get_graph(&proj).unwrap().unwrap();
        assert!(
            gate_before
                .gates
                .iter()
                .all(|g| g.acceptance_state == AcceptanceState::Idle),
            "acceptance must wait until A's test passes"
        );

        // 4. Test pass completes the goal and starts Acceptance; its delivery carries the
        //    deduped union of both tasks' attachments.
        bridge.delivered.lock().unwrap().clear();
        engine
            .submit_report(
                &tid_a,
                Status::Done,
                "测试通过",
                None,
                Some("pass"),
                Some(&test_a),
            )
            .await
            .unwrap();
        let graph = engine.store.get_graph(&proj).unwrap().unwrap();
        let gate = graph
            .gates
            .iter()
            .find(|g| g.id == graph::AUTO_GATE_ID)
            .expect("auto gate");
        assert_eq!(gate.acceptance_state, AcceptanceState::Running);
        let acc_sid = gate
            .acceptance_session_id
            .clone()
            .expect("acceptance session");
        {
            let delivered = bridge.delivered.lock().unwrap();
            let to_acc = delivered
                .iter()
                .find(|m| m.session_id == acc_sid)
                .expect("acceptance delivery");
            assert_eq!(
                to_acc.attachments,
                vec![image.clone(), file.clone(), file2.clone()]
            );
            assert!(
                to_acc
                    .text
                    .contains("## 任务附件（3 个，已随本消息以附件块送达）")
            );
            assert!(to_acc.text.contains("shot.png"));
            assert!(to_acc.text.contains("demo.mp4"));
            assert!(to_acc.text.contains("notes.pdf"));
        }
    }

    /// 验收会话聚合目标下全部任务附件：按 attachmentId 去重并截断到 MAX_TASK_ATTACHMENTS。
    #[tokio::test]
    async fn acceptance_attachment_union_truncates_to_max_task_attachments() {
        let (tmp, bridge, engine) = make_engine();
        let repo = tmp.path().join("att-union-proj");
        init_git_repo(&repo).await;
        let proj = repo.to_string_lossy().to_string();
        let file = |n: u64| TaskAttachment::File {
            attachment: FileAttachmentRef {
                attachment_id: format!("sha256:{n:064x}"),
                name: format!("f{n}.bin"),
                bytes: 1_024,
            },
            added_at: 10,
        };
        // 第 1 个任务走 dispatch_to_project 建卡，自动生成目标与验收圈。
        let first = engine
            .dispatch_to_project(
                DispatchProjectInput {
                    project: proj.clone(),
                    text: "附件并集任务 0".into(),
                    title: Some("附件 0".into()),
                    source: None,
                    run_mode: Some(RunMode::Cwd),
                    needs_review: Some(true),
                    dispatch_id: None,
                    attachments: vec![file(0)],
                },
                None,
            )
            .await
            .unwrap();
        let goal_id = first.task.goal_id.clone().expect("auto goal");
        let mut all_ids: HashSet<String> = HashSet::new();
        all_ids.insert(file(0).attachment_id().to_string());
        // 再补 20 个同目标任务，合计 21 个互不相同的附件 > MAX_TASK_ATTACHMENTS(20)。
        for n in 1..=20u64 {
            let created = engine
                .create_task(
                    CreateTaskInput {
                        title: Some(format!("附件 {n}")),
                        content: format!("附件并集任务 {n}"),
                        project: proj.clone(),
                        run_mode: Some(RunMode::Cwd),
                        needs_review: Some(true),
                        goal_id: Some(goal_id.clone()),
                        batch: None,
                        depends_on: Vec::new(),
                        model: None,
                        skip_test: Some(true),
                        start_now: false,
                        source: None,
                        attachments: vec![file(n)],
                        skip_review: None,
                    },
                    None,
                )
                .await
                .unwrap();
            assert_eq!(created.attachments, vec![file(n)]);
            all_ids.insert(file(n).attachment_id().to_string());
        }
        assert_eq!(all_ids.len(), 21);

        bridge.delivered.lock().unwrap().clear();
        let graph_after = engine
            .start_gate_acceptance(&proj, graph::AUTO_GATE_ID)
            .await
            .unwrap();
        let gate = graph_after
            .gates
            .iter()
            .find(|g| g.id == graph::AUTO_GATE_ID)
            .expect("auto gate");
        let acc_sid = gate
            .acceptance_session_id
            .clone()
            .expect("acceptance session");
        let delivered = bridge.delivered.lock().unwrap();
        let to_acc = delivered
            .iter()
            .find(|m| m.session_id == acc_sid)
            .expect("acceptance delivery");
        let delivered_ids: Vec<&str> = to_acc
            .attachments
            .iter()
            .map(|a| a.attachment_id())
            .collect();
        assert_eq!(
            delivered_ids.len(),
            crate::models::MAX_TASK_ATTACHMENTS,
            "union must be truncated to MAX_TASK_ATTACHMENTS"
        );
        let unique: HashSet<&str> = delivered_ids.iter().copied().collect();
        assert_eq!(unique.len(), delivered_ids.len(), "union must keep ids unique");
        assert!(delivered_ids.iter().all(|id| all_ids.contains(*id)));
        assert!(
            to_acc
                .text
                .contains("## 任务附件（20 个，已随本消息以附件块送达）"),
            "{}",
            to_acc.text
        );
    }

    #[tokio::test]
    async fn start_execution_exec_preset_fallback_and_session_reuse() {
        let (tmp, bridge, engine) = make_engine();
        let proj = tmp.path().join("app");
        let task = engine
            .create_task(
                CreateTaskInput {
                    skip_review: None,
                    title: None,
                    content: "实现接口".into(),
                    project: proj.to_string_lossy().to_string(),
                    run_mode: Some(RunMode::Cwd),
                    needs_review: None,
                    goal_id: None,
                    batch: None,
                    depends_on: Vec::new(),
                    model: None,
                    skip_test: None,
                    start_now: false,
                    source: None,
                    attachments: Vec::new(),
                },
                None,
            )
            .await
            .unwrap();

        // DeliveryUnavailable must NOT fall back to 'all'.
        *bridge.fail_exec_preset_with.lock().unwrap() = Some(ErrorCode::DeliveryUnavailable);
        let err = engine.start_execution(&task.id, None).await.unwrap_err();
        assert_eq!(err.code, ErrorCode::DeliveryUnavailable);
        assert_eq!(*bridge.created_presets.lock().unwrap(), vec![EXEC_PRESET]);

        // CreationFailed DOES fall back to 'all'.
        bridge.created_presets.lock().unwrap().clear();
        *bridge.fail_exec_preset_with.lock().unwrap() = Some(ErrorCode::CreationFailed);
        let started = engine.start_execution(&task.id, None).await.unwrap();
        assert!(!started.reused);
        assert_eq!(started.task.status, Status::Running);
        assert_eq!(
            *bridge.created_presets.lock().unwrap(),
            vec![EXEC_PRESET, "all"]
        );

        // Subsequent start reuses existing exec session.
        let again = engine.start_execution(&task.id, None).await.unwrap();
        assert!(again.reused);
        assert_eq!(again.session_id, started.session_id);
    }

    fn model_entry(route: &str) -> ModelCatalogEntry {
        let (provider, model) = split_model_route(route).unwrap();
        ModelCatalogEntry {
            route: route.to_string(),
            provider: provider.to_string(),
            model: model.to_string(),
            name: model.to_string(),
            provider_name: provider.to_string(),
        }
    }

    fn per_task_input(project: &str, model: Option<&str>) -> CreateTaskInput {
        CreateTaskInput {
            skip_review: None,
            title: None,
            content: "实现接口".into(),
            project: project.to_string(),
            run_mode: Some(RunMode::Cwd),
            needs_review: None,
            goal_id: None,
            batch: None,
            depends_on: Vec::new(),
            model: model.map(ToString::to_string),
            skip_test: None,
            start_now: false,
            source: None,
            attachments: Vec::new(),
        }
    }

    #[tokio::test]
    async fn per_task_model_route_must_be_in_ladder_and_host_catalog() {
        let (tmp, bridge, engine) = make_engine();
        let proj = tmp.path().join("catalog");
        let path = proj.to_string_lossy().to_string();

        // An empty catalog means the host cannot answer, so the write is allowed.
        let unknown = engine
            .create_task(
                per_task_input(&path, Some("sensenova/deepseek-flash")),
                None,
            )
            .await
            .unwrap();
        assert_eq!(unknown.model.as_deref(), Some("sensenova/deepseek-flash"));

        // Even when the host lists it, a route outside the escalation ladder is rejected.
        *bridge.catalog.lock().unwrap() = vec![
            model_entry("sensenova/deepseek-flash"),
            model_entry("deepseek-account/deepseek-v4-pro"),
        ];
        let err = engine
            .create_task(
                per_task_input(&path, Some("deepseek-account/deepseek-v4-pro")),
                None,
            )
            .await
            .unwrap_err();
        assert_eq!(err.code, ErrorCode::InvalidInput);
        assert!(err.message.contains("escalationLadder"), "{}", err.message);

        // A ladder route the host does not offer is rejected too.
        let err = engine
            .create_task(per_task_input(&path, Some("agy-acp/claude-opus-5-5")), None)
            .await
            .unwrap_err();
        assert_eq!(err.code, ErrorCode::InvalidInput);
        assert!(err.message.contains("not offered"), "{}", err.message);

        let ok = engine
            .create_task(
                per_task_input(&path, Some(" sensenova/deepseek-flash ")),
                None,
            )
            .await
            .unwrap();
        assert_eq!(ok.model.as_deref(), Some("sensenova/deepseek-flash"));
    }

    #[tokio::test]
    async fn refused_model_blocks_start_instead_of_dispatching_on_unknown_default() {
        let (tmp, bridge, engine) = make_engine();
        let proj = tmp.path().join("refused");
        *bridge.catalog.lock().unwrap() = vec![model_entry("sensenova/deepseek-flash")];
        let task = engine
            .create_task(
                per_task_input(&proj.to_string_lossy(), Some("sensenova/deepseek-flash")),
                None,
            )
            .await
            .unwrap();

        *bridge.fail_select_model.lock().unwrap() = Some(ErrorCode::InternalError);
        let err = engine.start_execution(&task.id, None).await.unwrap_err();
        assert_eq!(err.code, ErrorCode::InternalError);
        assert!(bridge.delivered.lock().unwrap().is_empty());

        *bridge.fail_select_model.lock().unwrap() = None;
        let started = engine.start_execution(&task.id, None).await.unwrap();
        assert_eq!(
            started.task.model_history.first().unwrap().reason,
            "首次执行"
        );
    }

    #[tokio::test]
    async fn ai_auto_select_off_ignores_task_models_and_legacy_cards() {
        let (tmp, bridge, engine) = make_engine();
        let proj = tmp.path().join("auto-off");
        let path = proj.to_string_lossy().to_string();
        engine
            .save_routing(ModelRoutingConfig {
                autonomy: AutonomyConfig::default(),
                manager_model: Some("sensenova/deepseek-flash".into()),
                acceptance_model: None,
                ai_auto_select: false,
                escalation_ladder: vec![
                    "sensenova/deepseek-flash".into(),
                    "nvidia-nim/moonshotai/kimi-k3.1-pro".into(),
                ],
            })
            .unwrap();
        let tier2 = "nvidia-nim/moonshotai/kimi-k3.1-pro";
        let created = engine
            .create_task(per_task_input(&path, Some(tier2)), None)
            .await
            .unwrap();
        assert_eq!(
            created.model, None,
            "aiAutoSelect=false must ignore task_create model"
        );

        let refactored = engine
            .refactor_project_plan(
                RefactorPlanInput {
                    review_summary: None,
                    split_tasks: Vec::new(),
                    project: path.clone(),
                    upsert_tasks: vec![TaskUpsertInput {
                        priority: None,
                        order: None,
                        id: Some(created.id.clone()),
                        title: None,
                        content: None,
                        goal_id: None,
                        batch: None,
                        depends_on: None,
                        run_mode: None,
                        needs_review: None,
                        paused: None,
                        pause_reason: None,
                        model: Some(tier2.into()),
                        skip_test: None,
                        attachments: None,
                    }],
                    auto_start: Some(false),
                    ..Default::default()
                },
                None,
            )
            .await
            .unwrap();
        let updated = refactored
            .tasks
            .iter()
            .find(|t| t.id == created.id)
            .unwrap();
        assert_eq!(
            updated.model.as_deref(),
            Some(tier2),
            "explicit task_refactor model must take effect even when aiAutoSelect is off"
        );
        assert!(
            refactored
                .warnings
                .iter()
                .any(|w| w.contains("aiAutoSelect")),
            "explicit model outside ladder should surface a warning, got {:?}",
            refactored.warnings
        );

        // Legacy cards carrying an explicit model are ignored too while auto-select is off.
        engine
            .store
            .mutate_task(&created.id, |t| {
                t.model = Some(tier2.to_string());
                Ok(())
            })
            .unwrap();
        let started = engine.start_execution(&created.id, None).await.unwrap();
        assert_eq!(
            started.task.model.as_deref(),
            Some("sensenova/deepseek-flash")
        );
        assert!(
            !bridge
                .selected_models
                .lock()
                .unwrap()
                .iter()
                .any(|(_, route)| route == tier2)
        );
    }

    #[tokio::test]
    async fn legacy_task_model_outside_ladder_is_never_selected() {
        let (tmp, bridge, engine) = make_engine();
        let proj = tmp.path().join("legacy");
        let path = proj.to_string_lossy().to_string();
        let rogue = "deepseek-account/deepseek-v4-pro";

        let skipped = engine
            .create_task(per_task_input(&path, None), None)
            .await
            .unwrap();
        engine
            .store
            .mutate_task(&skipped.id, |t| {
                t.model = Some(rogue.to_string());
                t.skip_test = true;
                t.escalation_index = 99;
                Ok(())
            })
            .unwrap();
        let started = engine.start_execution(&skipped.id, None).await.unwrap();
        assert_eq!(
            started.task.model.as_deref(),
            Some("agy-acp/claude-opus-5-5")
        );
        assert_eq!(started.task.escalation_index, 4);

        let tested = engine
            .create_task(per_task_input(&path, None), None)
            .await
            .unwrap();
        engine
            .store
            .mutate_task(&tested.id, |t| {
                t.model = Some(rogue.to_string());
                Ok(())
            })
            .unwrap();
        let started = engine.start_execution(&tested.id, None).await.unwrap();
        assert_eq!(
            started.task.model.as_deref(),
            Some("sensenova/deepseek-flash")
        );
        assert_eq!(started.task.escalation_index, 0);

        let selected = bridge.selected_models.lock().unwrap().clone();
        assert!(
            selected
                .iter()
                .any(|(_, route)| route == "agy-acp/claude-opus-5-5")
        );
        assert!(
            selected
                .iter()
                .any(|(_, route)| route == "sensenova/deepseek-flash")
        );
        assert!(
            selected.iter().all(|(_, route)| route != rogue),
            "selected: {selected:?}"
        );
    }

    #[tokio::test]
    async fn empty_ladder_rejects_execution_and_single_tier_runs_shared_model() {
        let (tmp, bridge, engine) = make_engine();
        let proj = tmp.path().join("ladders");
        let path = proj.to_string_lossy().to_string();
        engine
            .save_routing(ModelRoutingConfig {
                autonomy: AutonomyConfig::default(),
                manager_model: None,
                acceptance_model: None,
                ai_auto_select: true,
                escalation_ladder: vec![],
            })
            .unwrap();
        let task = engine
            .create_task(per_task_input(&path, None), None)
            .await
            .unwrap();
        engine
            .store
            .mutate_task(&task.id, |t| {
                t.skip_test = true;
                Ok(())
            })
            .unwrap();
        let err = engine.start_execution(&task.id, None).await.unwrap_err();
        assert_eq!(err.code, ErrorCode::InvalidInput);
        assert!(bridge.delivered.lock().unwrap().is_empty());
        assert_eq!(
            engine.resolve_acceptance_model(&[]).unwrap_err().code,
            ErrorCode::InvalidInput
        );

        engine
            .save_routing(ModelRoutingConfig {
                autonomy: AutonomyConfig::default(),
                manager_model: Some("sensenova/deepseek-flash".into()),
                acceptance_model: None,
                ai_auto_select: true,
                escalation_ladder: vec!["sensenova/deepseek-flash".into()],
            })
            .unwrap();
        // Single-tier ladder is legal: Dev and Test share that one configured model.
        let tested = engine
            .create_task(per_task_input(&path, None), None)
            .await
            .unwrap();
        let started = engine.start_execution(&tested.id, None).await.unwrap();
        assert_eq!(
            started.task.model.as_deref(),
            Some("sensenova/deepseek-flash")
        );
        assert_eq!(started.task.escalation_index, 0);
        assert!(!bridge.delivered.lock().unwrap().is_empty());
        bridge.delivered.lock().unwrap().clear();

        let skipped = engine
            .create_task(per_task_input(&path, None), None)
            .await
            .unwrap();
        engine
            .store
            .mutate_task(&skipped.id, |t| {
                t.skip_test = true;
                t.escalation_index = 42;
                Ok(())
            })
            .unwrap();
        let started = engine.start_execution(&skipped.id, None).await.unwrap();
        assert_eq!(
            started.task.model.as_deref(),
            Some("sensenova/deepseek-flash")
        );
        assert_eq!(started.task.escalation_index, 0);
        assert!(!bridge.delivered.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn next_escalated_route_ignores_explicit_model_outside_ladder() {
        let (tmp, _bridge, engine) = make_engine();
        let proj = tmp.path().join("next-route");
        let path = proj.to_string_lossy().to_string();
        engine
            .save_routing(ModelRoutingConfig {
                autonomy: AutonomyConfig::default(),
                manager_model: Some("sensenova/deepseek-flash".into()),
                acceptance_model: None,
                ai_auto_select: true,
                escalation_ladder: vec![
                    "sensenova/deepseek-flash".into(),
                    "nvidia-nim/moonshotai/kimi-k3.1-pro".into(),
                ],
            })
            .unwrap();
        let task = engine
            .create_task(per_task_input(&path, None), None)
            .await
            .unwrap();
        let mut task = engine.store.get_task(&task.id).unwrap().unwrap();
        task.model = Some("sensenova/deepseek-flash".into());
        assert_eq!(
            engine.resolve_next_escalated_model(&task, Some("deepseek-account/deepseek-v4-pro")),
            Some(("nvidia-nim/moonshotai/kimi-k3.1-pro".to_string(), 1))
        );

        engine
            .save_routing(ModelRoutingConfig {
                autonomy: AutonomyConfig::default(),
                manager_model: None,
                acceptance_model: None,
                ai_auto_select: true,
                escalation_ladder: vec![],
            })
            .unwrap();
        task.model = Some("deepseek-account/deepseek-v4-pro".into());
        assert_eq!(engine.resolve_next_escalated_model(&task, None), None);
    }

    #[tokio::test]
    async fn dispatch_layer_refuses_unconfigured_models_and_honors_acceptance_config() {
        let (_tmp, bridge, engine) = make_engine();
        let rogue = "deepseek-account/deepseek-v4-pro";
        let err = engine
            .apply_session_model("guard-sid", rogue, DispatchScope::Exec)
            .await
            .unwrap_err();
        assert_eq!(err.code, ErrorCode::InvalidInput);
        assert!(err.message.contains("not configured"), "{}", err.message);
        assert!(bridge.selected_models.lock().unwrap().is_empty());

        *bridge.catalog.lock().unwrap() = vec![model_entry("sensenova/deepseek-flash")];
        let err = engine
            .apply_session_model("guard-sid", "agy-acp/gemini-4-neon", DispatchScope::Exec)
            .await
            .unwrap_err();
        assert_eq!(err.code, ErrorCode::InvalidInput);
        assert!(err.message.contains("not offered"), "{}", err.message);

        engine
            .apply_session_model("guard-sid", "sensenova/deepseek-flash", DispatchScope::Exec)
            .await
            .unwrap();
        assert_eq!(
            bridge.selected_models.lock().unwrap().as_slice(),
            &[(
                "guard-sid".to_string(),
                "sensenova/deepseek-flash".to_string()
            )]
        );

        bridge.catalog.lock().unwrap().clear();
        engine
            .save_routing(ModelRoutingConfig {
                autonomy: AutonomyConfig::default(),
                manager_model: None,
                acceptance_model: Some(" deepseek-account/deepseek-v4-pro ".into()),
                ai_auto_select: true,
                escalation_ladder: vec!["sensenova/deepseek-flash".into()],
            })
            .unwrap();
        assert_eq!(engine.resolve_acceptance_model(&[]).unwrap(), rogue);
        engine
            .apply_session_model("acceptance-sid", rogue, DispatchScope::Acceptance)
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn dispatch_scopes_keep_override_models_out_of_exec_sessions() {
        let (_tmp, bridge, engine) = make_engine();
        let manager_route = "sensenova/deepseek-flash";
        let acceptance_route = "agy-acp/gemini-4-neon";
        let ladder_route = "auto-router/auto";
        engine
            .save_routing(ModelRoutingConfig {
                autonomy: AutonomyConfig::default(),
                manager_model: Some(manager_route.into()),
                acceptance_model: Some(acceptance_route.into()),
                ai_auto_select: true,
                escalation_ladder: vec![ladder_route.into()],
            })
            .unwrap();

        // Exec/test sessions are limited to the ladder: neither override leaks in.
        for route in [manager_route, acceptance_route] {
            let err = engine
                .apply_session_model("exec-sid", route, DispatchScope::Exec)
                .await
                .unwrap_err();
            assert_eq!(err.code, ErrorCode::InvalidInput);
            assert!(
                err.message.contains("not configured for exec sessions"),
                "{}",
                err.message
            );
        }
        // Manager sessions may use managerModel and the ladder, but not acceptanceModel.
        engine
            .apply_session_model("manager-sid", manager_route, DispatchScope::Manager)
            .await
            .unwrap();
        let err = engine
            .apply_session_model("manager-sid", acceptance_route, DispatchScope::Manager)
            .await
            .unwrap_err();
        assert!(
            err.message.contains("not configured for manager sessions"),
            "{}",
            err.message
        );
        // Acceptance sessions may use acceptanceModel and the ladder, but not managerModel.
        engine
            .apply_session_model(
                "acceptance-sid",
                acceptance_route,
                DispatchScope::Acceptance,
            )
            .await
            .unwrap();
        let err = engine
            .apply_session_model("acceptance-sid", manager_route, DispatchScope::Acceptance)
            .await
            .unwrap_err();
        assert!(
            err.message
                .contains("not configured for acceptance sessions"),
            "{}",
            err.message
        );
        // The ladder itself stays usable by every family.
        engine
            .apply_session_model("exec-sid", ladder_route, DispatchScope::Exec)
            .await
            .unwrap();
        assert_eq!(
            bridge.selected_models.lock().unwrap().as_slice(),
            &[
                ("manager-sid".to_string(), manager_route.to_string()),
                ("acceptance-sid".to_string(), acceptance_route.to_string()),
                ("exec-sid".to_string(), ladder_route.to_string()),
            ]
        );
    }

    #[tokio::test]
    async fn routing_save_rejects_unoffered_routes_and_view_reports_drift() {
        let (_tmp, bridge, engine) = make_engine();
        *bridge.catalog.lock().unwrap() = vec![model_entry("sensenova/deepseek-flash")];
        let before = engine.store.load_routing().unwrap();
        let rejected = engine
            .save_routing_checked(ModelRoutingConfig {
                autonomy: AutonomyConfig::default(),
                manager_model: None,
                acceptance_model: Some("agy-acp/gemini-4-neon".into()),
                ai_auto_select: true,
                escalation_ladder: vec!["sensenova/deepseek-flash".into()],
            })
            .await
            .unwrap_err();
        assert_eq!(rejected.code, ErrorCode::InvalidInput);
        assert!(
            rejected.message.contains("not offered by this host"),
            "{}",
            rejected.message
        );
        assert!(
            rejected.message.contains("agy-acp/gemini-4-neon"),
            "{}",
            rejected.message
        );
        assert!(
            engine.store.load_routing().unwrap() == before,
            "a rejected save must not persist"
        );

        *bridge.catalog.lock().unwrap() = vec![
            model_entry("sensenova/deepseek-flash"),
            model_entry("auto-router/auto"),
        ];
        engine
            .save_routing_checked(ModelRoutingConfig {
                autonomy: AutonomyConfig::default(),
                manager_model: Some("sensenova/deepseek-flash".into()),
                acceptance_model: None,
                ai_auto_select: true,
                escalation_ladder: vec![
                    "sensenova/deepseek-flash".into(),
                    "auto-router/auto".into(),
                ],
            })
            .await
            .unwrap();

        // Drift after the save: this provider drops out of the host catalog.
        *bridge.catalog.lock().unwrap() = vec![model_entry("auto-router/auto")];
        let view = engine.get_routing_view().await.unwrap();
        assert_eq!(view.available_models.len(), 1);
        assert_eq!(view.warnings.len(), 1, "{:?}", view.warnings);
        assert!(
            view.warnings[0].contains("sensenova/deepseek-flash"),
            "{:?}",
            view.warnings
        );
        assert!(
            view.warnings[0].contains("不在宿主可用模型目录中"),
            "{:?}",
            view.warnings
        );
        let snap = engine.state_snapshot().await.unwrap();
        assert_eq!(snap.routing_warnings, view.warnings);

        // No catalog at all (provider unregistered): advisory warning, saves still allowed.
        bridge.catalog.lock().unwrap().clear();
        let view = engine.get_routing_view().await.unwrap();
        assert!(
            view.warnings.iter().any(|w| w.contains("可用模型目录")),
            "{:?}",
            view.warnings
        );
        engine
            .save_routing_checked(ModelRoutingConfig {
                autonomy: AutonomyConfig::default(),
                manager_model: Some("sensenova/deepseek-flash".into()),
                acceptance_model: None,
                ai_auto_select: true,
                escalation_ladder: vec!["sensenova/deepseek-flash".into()],
            })
            .await
            .unwrap();
        let view = engine.get_routing_view().await.unwrap();
        assert!(
            !view.warnings.iter().any(|w| w.contains("只有 1 档")),
            "v3 single-tier ladder should not emit stale warning: {:?}",
            view.warnings
        );
    }

    #[tokio::test]
    async fn manager_session_applies_configured_model_or_logged_ladder_fallback() {
        let (tmp, bridge, engine) = make_engine();
        let cwd = tmp.path().join("pm");
        *bridge.catalog.lock().unwrap() = vec![model_entry("auto-router/auto")];
        engine
            .save_routing(ModelRoutingConfig {
                autonomy: AutonomyConfig::default(),
                manager_model: Some("sensenova/deepseek-flash".into()),
                acceptance_model: None,
                ai_auto_select: true,
                escalation_ladder: vec![
                    "auto-router/auto".into(),
                    "sensenova/deepseek-flash".into(),
                ],
            })
            .unwrap();
        let entry = engine
            .ensure_manager_session("global", &cwd, PROJECT_MANAGER_PRESET, None)
            .await
            .unwrap();
        assert_eq!(
            bridge.selected_models.lock().unwrap().as_slice(),
            &[(entry.session_id.clone(), "auto-router/auto".to_string())]
        );

        engine
            .save_routing(ModelRoutingConfig {
                autonomy: AutonomyConfig::default(),
                manager_model: Some("auto-router/auto".into()),
                acceptance_model: None,
                ai_auto_select: true,
                escalation_ladder: vec!["auto-router/auto".into()],
            })
            .unwrap();
        let reused = engine
            .ensure_manager_session("global", &cwd, PROJECT_MANAGER_PRESET, None)
            .await
            .unwrap();
        assert_eq!(reused.session_id, entry.session_id);
        assert_eq!(bridge.selected_models.lock().unwrap().len(), 2);
    }

    #[tokio::test]
    async fn task_refactor_rejects_ladder_outside_model_before_mutating() {
        let (tmp, bridge, engine) = make_engine();
        let proj = tmp.path().join("refactor-route");
        let path = proj.to_string_lossy().to_string();
        let task = engine
            .create_task(per_task_input(&path, None), None)
            .await
            .unwrap();
        let rogue = "deepseek-account/deepseek-v4-pro";
        *bridge.catalog.lock().unwrap() =
            vec![model_entry(rogue), model_entry("sensenova/deepseek-flash")];
        let err = engine
            .refactor_project_plan(
                RefactorPlanInput {
                    review_summary: None,
                    split_tasks: Vec::new(),
                    project: path.clone(),
                    upsert_tasks: vec![TaskUpsertInput {
                        priority: None,
                        order: None,
                        id: Some(task.id.clone()),
                        title: Some("标题不应被改写".into()),
                        content: Some("内容不应被改写".into()),
                        goal_id: None,
                        batch: None,
                        depends_on: None,
                        run_mode: None,
                        needs_review: None,
                        paused: None,
                        pause_reason: None,
                        model: Some(rogue.into()),
                        skip_test: None,
                        attachments: None,
                    }],
                    auto_start: Some(false),
                    ..Default::default()
                },
                None,
            )
            .await
            .unwrap_err();
        assert_eq!(err.code, ErrorCode::InvalidInput);
        assert!(err.message.contains("escalationLadder"), "{}", err.message);
        let reloaded = engine.load_task(&task.id).unwrap();
        assert_eq!(reloaded.title, task.title);
        assert_eq!(reloaded.content, task.content);
        assert_eq!(reloaded.model, None);
    }

    #[tokio::test]
    async fn test_and_acceptance_sessions_never_select_out_of_ladder_routes() {
        let (tmp, bridge, engine) = make_engine();
        let proj = tmp.path().join("test-route");
        let path = proj.to_string_lossy().to_string();
        let task = engine
            .create_task(per_task_input(&path, None), None)
            .await
            .unwrap();
        let rogue = "deepseek-account/deepseek-v4-pro";
        engine
            .store
            .mutate_task(&task.id, |t| {
                t.model = Some(rogue.into());
                t.test_model = Some(rogue.into());
                t.escalation_index = 999;
                Ok(())
            })
            .unwrap();
        let loaded = engine.load_task(&task.id).unwrap();
        assert_eq!(
            engine.resolve_test_model(&loaded).unwrap(),
            "agy-acp/claude-opus-5-5"
        );
        assert_eq!(
            engine.resolve_acceptance_model(&[&loaded]).unwrap(),
            "agy-acp/claude-opus-5-5"
        );

        let test_task = engine
            .launch_or_wake_test_session_inner_locked(
                &task.id,
                None,
                None,
                true,
                Some(rogue.to_string()),
                None,
            )
            .await
            .unwrap();
        assert_eq!(
            test_task.test_model.as_deref(),
            Some("agy-acp/claude-opus-5-5")
        );
        let test_sid = test_task.test_session_id.clone().unwrap();
        let selected = bridge.selected_models.lock().unwrap().clone();
        assert!(
            selected.contains(&(test_sid.clone(), "agy-acp/claude-opus-5-5".to_string())),
            "selected: {selected:?}"
        );
        assert!(
            selected.iter().all(|(_, route)| route != rogue),
            "selected: {selected:?}"
        );
    }

    #[tokio::test]
    async fn worktree_start_rollback_and_delete_guard() {
        let (tmp, bridge, engine) = make_engine();
        let plain_dir = tmp.path().join("not-a-repo");
        let non_git = engine
            .create_task(
                CreateTaskInput {
                    skip_review: None,
                    title: None,
                    content: "尝试 worktree".into(),
                    project: plain_dir.to_string_lossy().to_string(),
                    run_mode: Some(RunMode::Worktree),
                    needs_review: None,
                    goal_id: None,
                    batch: None,
                    depends_on: Vec::new(),
                    model: None,
                    skip_test: None,
                    start_now: false,
                    source: None,
                    attachments: Vec::new(),
                },
                None,
            )
            .await
            .unwrap();
        let err = engine.start_execution(&non_git.id, None).await.unwrap_err();
        assert_eq!(err.code, ErrorCode::NotGitRepo);

        let repo = tmp.path().join("repo");
        init_git_repo(&repo).await;
        let task = engine
            .create_task(
                CreateTaskInput {
                    skip_review: None,
                    title: None,
                    content: "隔离修复".into(),
                    project: repo.to_string_lossy().to_string(),
                    run_mode: Some(RunMode::Worktree),
                    needs_review: None,
                    goal_id: None,
                    batch: None,
                    depends_on: Vec::new(),
                    model: None,
                    skip_test: None,
                    start_now: false,
                    source: None,
                    attachments: Vec::new(),
                },
                None,
            )
            .await
            .unwrap();
        let short = short_task_id(&task.id);
        let expected_wt = engine.state_dir().join("worktrees").join(&short);

        // Rollback when createSession fails.
        *bridge.fail_all_create.lock().unwrap() = Some(ErrorCode::DeliveryUnavailable);
        assert!(engine.start_execution(&task.id, None).await.is_err());
        assert!(!expected_wt.exists());
        assert_eq!(engine.load_task(&task.id).unwrap().status, Status::Queued);

        // Rollback when deliverMessage fails.
        *bridge.fail_all_create.lock().unwrap() = None;
        *bridge.fail_deliver.lock().unwrap() = Some(ErrorCode::DeliveryUnavailable);
        assert!(engine.start_execution(&task.id, None).await.is_err());
        assert!(!expected_wt.exists());
        assert_eq!(engine.load_task(&task.id).unwrap().status, Status::Queued);

        // Succeed and verify worktree + delete protection.
        *bridge.fail_deliver.lock().unwrap() = None;
        let started = engine.start_execution(&task.id, None).await.unwrap();
        assert!(expected_wt.is_dir());
        assert_eq!(
            started.task.worktree_branch.as_deref(),
            Some(format!("task/{short}").as_str())
        );

        let del_err = engine
            .update_status(&task.id, "delete", None)
            .await
            .unwrap_err();
        assert_eq!(del_err.code, ErrorCode::TaskRunning);

        engine
            .update_status(&task.id, "fail", Some("取消"))
            .await
            .unwrap();
        let deleted = engine
            .update_status(&task.id, "delete", None)
            .await
            .unwrap();
        assert_eq!(deleted.deleted_id.as_deref(), Some(task.id.as_str()));
        assert!(!expected_wt.exists());
    }

    #[tokio::test]
    async fn qa_report_and_status_flow() {
        let (tmp, bridge, engine) = make_engine();
        force_autonomy_l0(&engine);
        let proj = tmp.path().join("proj");
        let disp = engine
            .dispatch_to_project(
                DispatchProjectInput {
                    project: proj.to_string_lossy().to_string(),
                    text: "开发新接口".into(),
                    title: Some("新接口".into()),
                    source: None,
                    run_mode: None,
                    needs_review: Some(true),
                    dispatch_id: None,
                    attachments: Vec::new(),
                },
                None,
            )
            .await
            .unwrap();
        let tid = disp.task.id.clone();

        let started = engine.start_execution(&tid, None).await.unwrap();
        let (waiting, q) = engine
            .add_question(&tid, "用哪种格式？", Some("JSON"), false)
            .await
            .unwrap();
        assert_eq!(waiting.status, Status::Waiting);
        assert_eq!(
            waiting.exec_session_id.as_deref(),
            Some(started.session_id.as_str())
        );

        let ans = engine
            .answer_question(&tid, &q.id, "用 JSON")
            .await
            .unwrap();
        assert_eq!(ans.task.status, Status::Running);
        assert_eq!(ans.delivered, "live");
        let dup = engine
            .answer_question(&tid, &q.id, "再答一次")
            .await
            .unwrap_err();
        assert_eq!(dup.code, ErrorCode::AlreadyAnswered);

        // Dev submits report -> hands off to independent higher-tier Test Session (still Running, phase=Testing).
        bridge.delivered.lock().unwrap().clear();
        let dev_rep = engine
            .submit_report(
                &tid,
                Status::Done,
                "开发完成",
                Some(vec!["src/main.rs".into()]),
                None,
                Some(&started.session_id),
            )
            .await
            .unwrap();
        assert_eq!(dev_rep.task.status, Status::Running);
        assert_eq!(dev_rep.task.phase, TaskPhase::Testing);
        let test_sid = dev_rep
            .task
            .test_session_id
            .clone()
            .expect("test session spawned");
        assert_ne!(test_sid, started.session_id);

        // Test submits pass verdict -> notifies project manager, sets unread Done.
        bridge.delivered.lock().unwrap().clear();
        let rep = engine
            .submit_report(
                &tid,
                Status::Done,
                "全部通过",
                Some(vec!["cargo test ok".into()]),
                Some("pass"),
                Some(&test_sid),
            )
            .await
            .unwrap();
        assert_eq!(rep.task.status, Status::Done);
        assert_eq!(rep.task.phase, TaskPhase::Done);
        assert!(!rep.task.acknowledged);
        assert!(rep.notified_project_manager);
        assert!(
            bridge
                .delivered
                .lock()
                .unwrap()
                .iter()
                .any(|m| m.session_id == disp.manager_session_id)
        );

        let ack = engine
            .update_status(&tid, "acknowledge", None)
            .await
            .unwrap();
        assert!(ack.task.unwrap().acknowledged);
    }

    #[tokio::test]
    async fn inbox_scan_and_reconcile_retry_limit() {
        let (tmp, bridge, engine) = make_engine();
        force_autonomy_l0(&engine);
        let inbox = engine.state_dir().join("inbox");
        tokio::fs::create_dir_all(&inbox).await.unwrap();
        tokio::fs::write(inbox.join("a.json"), r#"{"text":"JSON触发","source":"ci"}"#)
            .await
            .unwrap();
        tokio::fs::write(inbox.join("b.md"), "Markdown触发")
            .await
            .unwrap();
        tokio::fs::write(inbox.join("bad.json"), "{broken")
            .await
            .unwrap();
        tokio::fs::write(inbox.join("empty.txt"), "   ")
            .await
            .unwrap();

        let (ok_n, bad_n) = engine.scan_inbox().await.unwrap();
        assert_eq!((ok_n, bad_n), (2, 2));
        assert!(inbox.join("processed").join("a.json").is_file());
        assert!(inbox.join("processed").join("b.md").is_file());
        assert!(inbox.join("failed").join("bad.json").is_file());
        assert!(inbox.join("failed").join("empty.txt").is_file());

        // Re-dropping identical file is deduplicated.
        tokio::fs::write(inbox.join("b.md"), "Markdown触发")
            .await
            .unwrap();
        let (ok2, bad2) = engine.scan_inbox().await.unwrap();
        assert_eq!((ok2, bad2), (0, 0));

        // Configure a 2-tier ladder: tier 0 retries 3x on same session -> 4th escalates to tier 1 in a BRAND-NEW session -> 3 more retries -> marks Failed at ladder top.
        engine
            .save_routing(ModelRoutingConfig {
                manager_model: Some("sensenova/deepseek-flash".into()),
                acceptance_model: None,
                ai_auto_select: true,
                escalation_ladder: vec![
                    "sensenova/deepseek-flash".into(),
                    "nvidia-nim/moonshotai/kimi-k3.1-pro".into(),
                ],
                        autonomy: Default::default(),
        })
            .unwrap();
        let proj = tmp.path().join("rproj");
        let started = engine
            .create_task(
                CreateTaskInput {
                    skip_review: None,
                    title: None,
                    content: "长任务".into(),
                    project: proj.to_string_lossy().to_string(),
                    run_mode: Some(RunMode::Cwd),
                    needs_review: None,
                    goal_id: None,
                    batch: None,
                    depends_on: Vec::new(),
                    model: None,
                    skip_test: None,
                    start_now: true,
                    source: None,
                    attachments: Vec::new(),
                },
                None,
            )
            .await
            .unwrap();
        let orig_sid = started.exec_session_id.clone().unwrap();
        assert_eq!(started.model.as_deref(), Some("sensenova/deepseek-flash"));

        // Retries 1..=3 stay on original session & model.
        force_autonomy_l0(&engine);
        for expect_retry in 1..=3u32 {
            let r = engine.reconcile(Some(0), None).await.unwrap();
            assert_eq!((r.scanned, r.retried, r.failed), (1, 1, 0));
            let t = engine.load_task(&started.id).unwrap();
            assert_eq!(t.auto_retries, expect_retry);
            assert_eq!(t.exec_session_id.as_deref(), Some(orig_sid.as_str()));
        }
        // 4th reconcile escalates to next higher model in a BRAND-NEW session and resets auto_retries to 0.
        let r_esc = engine.reconcile(Some(0), None).await.unwrap();
        assert_eq!((r_esc.scanned, r_esc.retried, r_esc.failed), (1, 1, 0));
        let escalated = engine.load_task(&started.id).unwrap();
        assert_eq!(escalated.status, Status::Running);
        assert_eq!(escalated.auto_retries, 0);
        assert_eq!(
            escalated.model.as_deref(),
            Some("nvidia-nim/moonshotai/kimi-k3.1-pro")
        );
        assert_ne!(
            escalated.exec_session_id.as_deref(),
            Some(orig_sid.as_str())
        );
        let esc_sid = escalated.exec_session_id.clone().unwrap();
        assert!(
            bridge
                .delivered
                .lock()
                .unwrap()
                .iter()
                .any(|m| m.session_id == esc_sid && m.text.contains("异常升级交接"))
        );

        // At ladder top: 3 more retries then 4th marks Failed.
        for _ in 1..=3 {
            let r = engine.reconcile(Some(0), None).await.unwrap();
            assert_eq!((r.scanned, r.retried, r.failed), (1, 1, 0));
        }
        let r_fail = engine.reconcile(Some(0), None).await.unwrap();
        assert_eq!((r_fail.scanned, r_fail.retried, r_fail.failed), (1, 0, 1));
        let failed_task = engine.load_task(&started.id).unwrap();
        assert_eq!(failed_task.status, Status::Failed);
        assert!(failed_task.report.is_some());

        // Manual retry resets auto_retries to 0.
        let retried = engine
            .update_status(&started.id, "retry", None)
            .await
            .unwrap()
            .task
            .unwrap();
        assert_eq!(retried.status, Status::Running);
        assert_eq!(retried.auto_retries, 0);

        // Paused goal blocks auto-reconcile.
        bridge.goal_map.lock().unwrap().insert(
            retried.exec_session_id.clone().unwrap(),
            Some("paused".into()),
        );
        let r4 = engine.reconcile(Some(0), None).await.unwrap();
        assert_eq!((r4.scanned, r4.retried, r4.failed), (1, 0, 0));
    }

    #[tokio::test]
    async fn sidebar_done_and_resume_facade() {
        let (_tmp, _bridge, engine) = make_engine();
        engine
            .put_sidebar_done(SidebarDoneState {
                shown: vec!["s1".into(), "s1".into()],
                unread: vec!["s1".into()],
            })
            .unwrap();
        let sd = engine.get_sidebar_done().unwrap();
        assert_eq!(sd.shown, vec!["s1"]);
        assert_eq!(sd.unread, vec!["s1"]);

        assert_eq!(
            engine
                .record_session_event("s1", None, "turn/start", None, None)
                .await
                .unwrap(),
            EventDecision::Kept
        );
        let sel = engine.sweep_select(None, &[], &[], &[]).unwrap();
        assert_eq!(sel.resume, vec!["s1"]);
        engine.drop_turn("s1").unwrap();
        assert!(
            engine
                .sweep_select(None, &[], &[], &[])
                .unwrap()
                .resume
                .is_empty()
        );
        assert!(engine.classify_error(Some("session/writer-held"), None, None));
        assert!(engine.check_goal(Some("blocked")));
        assert!(engine.check_live(Some("idle")));
    }

    #[tokio::test]
    async fn multi_question_restores_queued_without_exec_and_start_now_rolls_back() {
        let (tmp, _bridge, engine) = make_engine();
        force_autonomy_l0(&engine);
        let plain = tmp.path().join("plain");
        // start_now=true with worktree on non-git repo must leave zero ghost cards.
        let err = engine
            .create_task(
                CreateTaskInput {
                    skip_review: None,
                    title: None,
                    content: "应回滚".into(),
                    project: plain.to_string_lossy().to_string(),
                    run_mode: Some(RunMode::Worktree),
                    needs_review: None,
                    goal_id: None,
                    batch: None,
                    depends_on: Vec::new(),
                    model: None,
                    skip_test: None,
                    start_now: true,
                    source: None,
                    attachments: Vec::new(),
                },
                None,
            )
            .await
            .unwrap_err();
        assert_eq!(err.code, ErrorCode::NotGitRepo);
        assert!(engine.state_snapshot().await.unwrap().tasks.is_empty());

        // Two open questions on a Queued task without exec_session_id.
        let task = engine
            .create_task(
                CreateTaskInput {
                    skip_review: None,
                    title: None,
                    content: "待确认项".into(),
                    project: plain.to_string_lossy().to_string(),
                    run_mode: Some(RunMode::Cwd),
                    needs_review: None,
                    goal_id: None,
                    batch: None,
                    depends_on: Vec::new(),
                    model: None,
                    skip_test: None,
                    start_now: false,
                    source: None,
                    attachments: Vec::new(),
                },
                None,
            )
            .await
            .unwrap();
        let (_, q1) = engine
            .add_question(&task.id, "问题1", None, false)
            .await
            .unwrap();
        let (_, q2) = engine
            .add_question(&task.id, "问题2", None, false)
            .await
            .unwrap();
        let a1 = engine
            .answer_question(&task.id, &q1.id, "答1")
            .await
            .unwrap();
        assert_eq!(a1.task.status, Status::Waiting);
        assert_eq!(a1.delivered, "none");
        let a2 = engine
            .answer_question(&task.id, &q2.id, "答2")
            .await
            .unwrap();
        assert_eq!(a2.task.status, Status::Queued);
    }

    #[tokio::test]
    async fn acknowledge_clears_exec_session_from_sidebar_shown() {
        let (tmp, _bridge, engine) = make_engine();
        let dir = tmp.path().join("proj");
        let task = engine
            .create_task(
                CreateTaskInput {
                    skip_review: None,
                    title: Some("联动测试".into()),
                    content: "确认后清侧栏绿点".into(),
                    project: dir.to_string_lossy().to_string(),
                    run_mode: Some(RunMode::Cwd),
                    needs_review: Some(true),
                    goal_id: None,
                    batch: None,
                    depends_on: Vec::new(),
                    model: None,
                    skip_test: Some(true),
                    start_now: true,
                    source: None,
                    attachments: Vec::new(),
                },
                None,
            )
            .await
            .unwrap();
        let sid = task.exec_session_id.clone().unwrap();
        engine
            .submit_report(&task.id, Status::Done, "ok", None, None, Some(&sid))
            .await
            .unwrap();
        engine
            .put_sidebar_done(SidebarDoneState {
                shown: vec![sid.clone(), "other".into()],
                unread: vec![sid.clone(), "other".into()],
            })
            .unwrap();
        engine
            .update_status(&task.id, "acknowledge", None)
            .await
            .unwrap();
        let after = engine.get_sidebar_done().unwrap();
        assert_eq!(after.shown, vec!["other"]);
        assert!(after.unread.contains(&sid));
    }

    #[tokio::test]
    async fn refactor_dedup_cutin_autochain_worktree_pause_and_acceptance_gates() {
        let (tmp, bridge, engine) = make_engine();
        let repo = tmp.path().join("game-proj");
        init_git_repo(&repo).await;
        let proj = repo.to_string_lossy().to_string();

        // Batch 1 + Batch 2 cut-in: g-b2-cutin runs first, then g-a & g-b run in parallel (auto-worktree),
        // g-a feeds soft midway gate; both converge into hard final gate -> g-release.
        let r1 = engine
            .refactor_project_plan(
                RefactorPlanInput {
                    review_summary: None,
                    split_tasks: Vec::new(),
                    project: proj.clone(),
                    upsert_goals: vec![
                        GoalUpsertInput {
                            id: "g-cutin".into(),
                            title: "二批插队基座".into(),
                            description: None,
                            batch: Some("第2批".into()),
                            depends_on: Some(vec![]),
                            finalized: Some(true),
                            paused: None,
                            pause_reason: None,
                            order: Some(1),
                        },
                        GoalUpsertInput {
                            id: "g-a".into(),
                            title: "功能A".into(),
                            description: None,
                            batch: Some("第1批".into()),
                            depends_on: Some(vec!["g-cutin".into()]),
                            finalized: Some(true),
                            paused: None,
                            pause_reason: None,
                            order: Some(2),
                        },
                        GoalUpsertInput {
                            id: "g-b".into(),
                            title: "功能B".into(),
                            description: None,
                            batch: Some("第1批".into()),
                            depends_on: Some(vec!["g-cutin".into()]),
                            finalized: Some(true),
                            paused: None,
                            pause_reason: None,
                            order: Some(3),
                        },
                        GoalUpsertInput {
                            id: "g-release".into(),
                            title: "收口发布".into(),
                            description: None,
                            batch: Some("第2批".into()),
                            depends_on: Some(vec!["gate-final".into()]),
                            finalized: Some(true),
                            paused: None,
                            pause_reason: None,
                            order: Some(4),
                        },
                    ],
                    upsert_gates: vec![
                        GateUpsertInput {
                            id: "gate-mid".into(),
                            title: "中途验收圈".into(),
                            goal_ids: Some(vec!["g-a".into()]),
                            blocking: Some(false),
                            skip_acceptance: Some(true),
                            order: Some(1),
                            review_brief: Some(ReviewBriefInput {
                                reading_list: vec![ReadingItem {
                                    title: "体检汇报".into(),
                                    location: "任务卡片 t-a 交付汇报 §问题清单".into(),
                                    focus: "逐条核对严重度排序与证据".into(),
                                }],
                                pass_criteria: vec!["问题清单逐条有文件:行或复现证据".into()],
                            }),
                            auto_accept: None,
                            safety_sensitive: None,
                        },
                        GateUpsertInput {
                            id: "gate-final".into(),
                            title: "统一验收圈".into(),
                            goal_ids: Some(vec!["g-a".into(), "g-b".into()]),
                            blocking: Some(true),
                            skip_acceptance: Some(true),
                            order: Some(2),
                            review_brief: None,
                            auto_accept: None,
                            safety_sensitive: None,
                        },
                    ],
                    upsert_tasks: vec![
                        TaskUpsertInput {
                            priority: None,
                            order: None,
                            id: Some("t-cutin".into()),
                            title: Some("实现插队基座".into()),
                            content: Some("先做基座".into()),
                            goal_id: Some("g-cutin".into()),
                            batch: Some("第2批".into()),
                            depends_on: None,
                            run_mode: None,
                            needs_review: None,
                            paused: None,
                            pause_reason: None,
                            model: None,
                            skip_test: Some(true),
                            attachments: None,
                        },
                        TaskUpsertInput {
                            priority: None,
                            order: None,
                            id: Some("t-a".into()),
                            title: Some("实现功能A".into()),
                            content: Some("做功能A".into()),
                            goal_id: Some("g-a".into()),
                            batch: Some("第1批".into()),
                            depends_on: None,
                            run_mode: None,
                            needs_review: None,
                            paused: None,
                            pause_reason: None,
                            model: None,
                            skip_test: Some(true),
                            attachments: None,
                        },
                        TaskUpsertInput {
                            priority: None,
                            order: None,
                            id: Some("t-a-dup".into()),
                            title: Some("重复的功能A".into()),
                            content: Some("补充边界".into()),
                            goal_id: Some("g-a".into()),
                            batch: Some("第2批".into()),
                            depends_on: None,
                            run_mode: None,
                            needs_review: None,
                            paused: None,
                            pause_reason: None,
                            model: None,
                            skip_test: Some(true),
                            attachments: None,
                        },
                        TaskUpsertInput {
                            priority: None,
                            order: None,
                            id: Some("t-b".into()),
                            title: Some("实现功能B".into()),
                            content: Some("做功能B".into()),
                            goal_id: Some("g-b".into()),
                            batch: Some("第1批".into()),
                            depends_on: None,
                            run_mode: None,
                            needs_review: None,
                            paused: None,
                            pause_reason: None,
                            model: None,
                            skip_test: Some(true),
                            attachments: None,
                        },
                        TaskUpsertInput {
                            priority: None,
                            order: None,
                            id: Some("t-rel".into()),
                            title: Some("打包发布".into()),
                            content: Some("验收通过后发布".into()),
                            goal_id: Some("g-release".into()),
                            batch: Some("第2批".into()),
                            depends_on: None,
                            run_mode: None,
                            needs_review: None,
                            paused: None,
                            pause_reason: None,
                            model: None,
                            skip_test: Some(true),
                            attachments: None,
                        },
                    ],
                    auto_start: Some(true),
                    ..Default::default()
                },
                None,
            )
            .await
            .unwrap();
        // Only t-cutin should auto-start initially.
        assert_eq!(r1.auto_started, vec!["t-cutin"]);
        let mid_guide = r1
            .graph
            .gates
            .iter()
            .find(|g| g.id == "gate-mid")
            .unwrap()
            .manual_guide
            .as_ref()
            .expect("reviewBrief stored as manual guide");
        assert_eq!(mid_guide.reading_list.len(), 1);
        assert_eq!(
            mid_guide.reading_list[0].location,
            "任务卡片 t-a 交付汇报 §问题清单"
        );
        assert_eq!(
            mid_guide.pass_criteria,
            vec!["问题清单逐条有文件:行或复现证据".to_string()]
        );
        assert!(mid_guide.features.is_empty());

        // Review-only briefs still enforce both readingList and passCriteria.
        let bad_brief = engine
            .refactor_project_plan(
                RefactorPlanInput {
                    review_summary: None,
                    split_tasks: Vec::new(),
                    project: proj.clone(),
                    upsert_gates: vec![GateUpsertInput {
                        id: "gate-mid".into(),
                        title: "中途验收圈".into(),
                        goal_ids: None,
                        blocking: None,
                        skip_acceptance: None,
                        order: None,
                        review_brief: Some(ReviewBriefInput {
                            reading_list: vec![],
                            pass_criteria: vec![],
                        }),
                        auto_accept: None,
                        safety_sensitive: None,
                    }],
                    auto_start: Some(false),
                    ..Default::default()
                },
                None,
            )
            .await
            .unwrap_err();
        assert_eq!(bad_brief.code, ErrorCode::InvalidInput);
        assert!(bad_brief.message.contains("reviewBrief"));

        // Merge duplicate t-a-dup into t-a without disturbing running t-cutin.
        let r2 = engine
            .refactor_project_plan(
                RefactorPlanInput {
                    review_summary: None,
                    split_tasks: Vec::new(),
                    project: proj.clone(),
                    merge_tasks: vec![TaskMergeInput {
                        target_task_id: "t-a".into(),
                        merge_from_task_ids: vec!["t-a-dup".into()],
                        title: None,
                        content: None,
                    }],
                    auto_start: Some(false),
                    ..Default::default()
                },
                None,
            )
            .await
            .unwrap();
        assert_eq!(r2.merged_count, 1);
        assert!(engine.store.get_task("t-a-dup").unwrap().is_none());
        assert!(
            engine
                .store
                .get_task("t-a")
                .unwrap()
                .unwrap()
                .content
                .contains("补充边界")
        );

        // Cycle refactor must be rejected atomically.
        let cyc_err = engine
            .refactor_project_plan(
                RefactorPlanInput {
                    review_summary: None,
                    split_tasks: Vec::new(),
                    project: proj.clone(),
                    upsert_goals: vec![GoalUpsertInput {
                        id: "g-cutin".into(),
                        title: "二批插队基座".into(),
                        description: None,
                        batch: None,
                        depends_on: Some(vec!["g-a".into()]),
                        finalized: None,
                        paused: None,
                        pause_reason: None,
                        order: None,
                    }],
                    ..Default::default()
                },
                None,
            )
            .await
            .unwrap_err();
        assert_eq!(cyc_err.code, ErrorCode::InvalidInput);

        // Completing t-cutin auto-starts BOTH t-a and t-b in parallel with automatic worktree isolation!
        let rep_cutin = engine
            .submit_report("t-cutin", Status::Done, "基座完成", None, None, None)
            .await
            .unwrap();
        assert_eq!(rep_cutin.auto_started.len(), 2);
        let ta = engine.store.get_task("t-a").unwrap().unwrap();
        let tb = engine.store.get_task("t-b").unwrap().unwrap();
        assert_eq!(ta.status, Status::Running);
        assert_eq!(tb.status, Status::Running);
        assert_eq!(ta.run_mode, RunMode::Worktree);
        assert_eq!(tb.run_mode, RunMode::Worktree);

        // Complete t-a and t-b -> hard gate-final still blocks t-rel until user accepts.
        engine
            .submit_report("t-a", Status::Done, "A完成", None, None, None)
            .await
            .unwrap();
        let rep_b = engine
            .submit_report("t-b", Status::Done, "B完成", None, None, None)
            .await
            .unwrap();
        assert!(rep_b.auto_started.is_empty());
        assert_eq!(
            engine.store.get_task("t-rel").unwrap().unwrap().status,
            Status::Queued
        );

        // Reject g-a in gate-final -> wakes t-a original execution session with rework note!
        bridge.delivered.lock().unwrap().clear();
        let rej = engine
            .handle_graph_action(GraphActionInput {
                project: proj.clone(),
                action: "reject".into(),
                goal_id: Some("g-a".into()),
                gate_id: Some("gate-final".into()),
                note: Some("边界条件漏了空值检查".into()),
                text: None,
                next_model: None,
            })
            .await
            .unwrap();
        assert_eq!(rej.reworked_task_id.as_deref(), Some("t-a"));
        // Automatically escalates from Tier 0 (sensenova/deepseek-flash) -> Tier 1 (nvidia-nim/moonshotai/kimi-k3.1-pro)!
        assert_eq!(
            rej.escalated_model.as_deref(),
            Some("nvidia-nim/moonshotai/kimi-k3.1-pro")
        );
        let ta_rework = engine.store.get_task("t-a").unwrap().unwrap();
        assert_eq!(ta_rework.status, Status::Running);
        assert_eq!(
            ta_rework.model.as_deref(),
            Some("nvidia-nim/moonshotai/kimi-k3.1-pro")
        );
        assert_eq!(ta_rework.escalation_index, 1);
        assert_eq!(ta_rework.model_history.len(), 2);
        assert!(
            bridge
                .delivered
                .lock()
                .unwrap()
                .iter()
                .any(|req| req.text.contains("边界条件漏了空值检查")
                    && req.text.contains("kimi-k3.1-pro"))
        );

        // Re-submit t-a Done -> rejection cleared -> accept all in gate-final -> auto-starts t-rel!
        engine
            .submit_report("t-a", Status::Done, "A已修好空值", None, None, None)
            .await
            .unwrap();
        let acc = engine
            .handle_graph_action(GraphActionInput {
                project: proj.clone(),
                action: "accept".into(),
                goal_id: None,
                gate_id: Some("gate-final".into()),
                note: Some("全部验收通过".into()),
                text: None,
                next_model: None,
            })
            .await
            .unwrap();
        assert_eq!(acc.auto_started, vec!["t-rel"]);
        assert_eq!(
            engine.store.get_task("t-rel").unwrap().unwrap().status,
            Status::Running
        );
    }

    #[tokio::test]
    async fn auto_generates_graph_on_create_and_state_and_prunes_on_delete_and_refactor() {
        let (dir, _bridge, engine) = make_engine();
        force_autonomy_l0(&engine);
        let proj = dir.path().join("auto-graph-proj");
        std::fs::create_dir_all(&proj).unwrap();
        let proj_str = proj.to_string_lossy().to_string();

        // 1. Plain create_task (start_now=false) immediately materializes a ProjectGraph with draft goal + soft gate.
        let t1 = engine
            .create_task(
                CreateTaskInput {
                    skip_review: None,
                    title: Some("模块 A".into()),
                    content: "实现模块 A".into(),
                    project: proj_str.clone(),
                    run_mode: None,
                    needs_review: None,
                    source: None,
                    start_now: false,
                    goal_id: None,
                    batch: None,
                    depends_on: Vec::new(),
                    model: None,
                    skip_test: Some(true),
                    attachments: Vec::new(),
                },
                None,
            )
            .await
            .unwrap();
        assert!(
            t1.goal_id
                .as_deref()
                .is_some_and(|g| g.starts_with(graph::AUTO_GOAL_PREFIX))
        );
        let snap1 = engine.state_snapshot().await.unwrap();
        assert_eq!(snap1.graphs.len(), 1);
        assert_eq!(snap1.graphs[0].goals.len(), 1);
        assert!(!snap1.graphs[0].goals[0].finalized);
        assert_eq!(snap1.graphs[0].gates.len(), 1);
        assert_eq!(snap1.graphs[0].gates[0].id, graph::AUTO_GATE_ID);

        // 2. reconcile must NOT unexpectedly auto-start draft queued auto-goals.
        let _ = engine.reconcile(Some(0), Some(10)).await.unwrap();
        assert_eq!(
            engine.store.get_task(&t1.id).unwrap().unwrap().status,
            Status::Queued
        );

        // 3. Starting t1 promotes its auto-goal to finalized=true, and completing + accepting on auto-gate works.
        let started = engine.start_execution(&t1.id, None).await.unwrap();
        assert_eq!(started.task.status, Status::Running);
        let g_after_start = engine.store.get_graph(&proj_str).unwrap().unwrap();
        assert!(g_after_start.goals[0].finalized);
        engine
            .submit_report(&t1.id, Status::Done, "完成 A", None, None, None)
            .await
            .unwrap();
        // Human accept while AI acceptance has not finished must be rejected at trust boundary!
        let premature_err = engine
            .handle_graph_action(GraphActionInput {
                project: proj_str.clone(),
                action: "accept".into(),
                goal_id: t1.goal_id.clone(),
                gate_id: Some(graph::AUTO_GATE_ID.into()),
                note: Some("过早验收".into()),
                text: None,
                next_model: None,
            })
            .await
            .unwrap_err();
        assert_eq!(premature_err.code, ErrorCode::InvalidInput);
        // Explicit skip_acceptance transitions gate to ReadyForHuman and unlocks human accept.
        engine
            .handle_graph_action(GraphActionInput {
                project: proj_str.clone(),
                action: "skip_acceptance".into(),
                goal_id: None,
                gate_id: Some(graph::AUTO_GATE_ID.into()),
                note: None,
                text: None,
                next_model: None,
            })
            .await
            .unwrap();
        let acc = engine
            .handle_graph_action(GraphActionInput {
                project: proj_str.clone(),
                action: "accept".into(),
                goal_id: t1.goal_id.clone(),
                gate_id: Some(graph::AUTO_GATE_ID.into()),
                note: Some("验收通过".into()),
                text: None,
                next_model: None,
            })
            .await
            .unwrap();
        assert!(acc.ok);

        // 4. PM task_refactor cleanly replaces auto-goals and auto-gate without leaving ghosts.
        let ref_res = engine
            .refactor_project_plan(
                RefactorPlanInput {
                    review_summary: None,
                    split_tasks: Vec::new(),
                    project: proj_str.clone(),
                    upsert_goals: vec![GoalUpsertInput {
                        id: "g-real".into(),
                        title: "正式目标 A".into(),
                        description: None,
                        batch: Some("B1".into()),
                        depends_on: Some(vec![]),
                        finalized: Some(true),
                        paused: None,
                        pause_reason: None,
                        order: Some(1),
                    }],
                    remove_goal_ids: vec![],
                    upsert_gates: vec![GateUpsertInput {
                        id: "gate-m1".into(),
                        title: "M1 验收".into(),
                        goal_ids: Some(vec!["g-real".into()]),
                        blocking: Some(false),
                        skip_acceptance: None,
                        order: Some(1),
                        review_brief: None,
                        auto_accept: None,
                        safety_sensitive: None,
                    }],
                    remove_gate_ids: vec![],
                    upsert_tasks: vec![TaskUpsertInput {
                        priority: None,
                        order: None,
                        id: Some(t1.id.clone()),
                        title: None,
                        content: None,
                        goal_id: Some("g-real".into()),
                        batch: Some("B1".into()),
                        depends_on: None,
                        run_mode: None,
                        needs_review: None,
                        paused: None,
                        pause_reason: None,
                        model: None,
                        skip_test: None,
                        attachments: None,
                    }],
                    merge_tasks: vec![],
                    remove_task_ids: vec![],
                    auto_start: Some(false),
                },
                None,
            )
            .await
            .unwrap();
        assert_eq!(ref_res.graph.goals.len(), 1);
        assert_eq!(ref_res.graph.goals[0].id, "g-real");
        assert_eq!(ref_res.graph.gates.len(), 1);
        assert_eq!(ref_res.graph.gates[0].id, "gate-m1");

        // 5. Standalone auto-only project deletes its auto-graph cleanly when last task is deleted.
        let proj2 = dir.path().join("auto-clean-proj");
        std::fs::create_dir_all(&proj2).unwrap();
        let proj2_str = proj2.to_string_lossy().to_string();
        let t2 = engine
            .create_task(
                CreateTaskInput {
                    skip_review: None,
                    title: Some("临时任务".into()),
                    content: "待删除".into(),
                    project: proj2_str.clone(),
                    run_mode: None,
                    needs_review: None,
                    source: None,
                    start_now: false,
                    goal_id: None,
                    batch: None,
                    depends_on: Vec::new(),
                    model: None,
                    skip_test: None,
                    attachments: Vec::new(),
                },
                None,
            )
            .await
            .unwrap();
        assert!(engine.store.get_graph(&proj2_str).unwrap().is_some());
        engine.update_status(&t2.id, "delete", None).await.unwrap();
        assert!(engine.store.get_graph(&proj2_str).unwrap().is_none());
    }

    #[tokio::test]
    async fn done_task_reopens_on_answer_and_turn_start_and_supports_multi_round_reports() {
        let (dir, _bridge, engine) = make_engine();
        force_autonomy_l0(&engine);
        let proj = dir.path().join("reopen-proj");
        std::fs::create_dir_all(&proj).unwrap();
        let proj_str = proj.to_string_lossy().to_string();

        let t = engine
            .create_task(
                CreateTaskInput {
                    skip_review: None,
                    title: Some("战争素材搜集 + 火山语音清单（已完成）".into()),
                    content: "搜集素材".into(),
                    project: proj_str.clone(),
                    run_mode: None,
                    needs_review: None,
                    source: None,
                    start_now: true,
                    goal_id: None,
                    batch: None,
                    depends_on: Vec::new(),
                    model: None,
                    skip_test: Some(true),
                    attachments: Vec::new(),
                },
                None,
            )
            .await
            .unwrap();
        let exec_sid = t.exec_session_id.clone().unwrap();
        let (_, q) = engine
            .add_question(&t.id, "要不要实跑试听？", Some("先不跑"), false)
            .await
            .unwrap();
        engine
            .submit_report(
                &t.id,
                Status::Done,
                "第 1 次汇报：清单已完成",
                None,
                None,
                None,
            )
            .await
            .unwrap();
        let done1 = engine.store.get_task(&t.id).unwrap().unwrap();
        assert_eq!(done1.status, Status::Done);
        assert_eq!(done1.reports.len(), 1);
        assert_eq!(done1.title, "战争素材搜集 + 火山语音清单");
        // Done task with an unanswered question still surfaces under Waiting filter & project summary.
        let waiting_list = engine
            .list_tasks(None, Some(Status::Waiting), None)
            .unwrap();
        assert_eq!(waiting_list.len(), 1);
        assert_eq!(waiting_list[0].id, t.id);

        // Answering question on Done task immediately reopens it to Running.
        let ans = engine
            .answer_question(&t.id, &q.id, "告诉我网站地址")
            .await
            .unwrap();
        assert_eq!(ans.task.status, Status::Running);
        assert!(!ans.task.acknowledged);
        assert!(
            engine
                .list_tasks(None, Some(Status::Waiting), None)
                .unwrap()
                .is_empty()
        );

        // Explicit second task_report (再次汇报) appends to reports history and updates latest report.
        engine
            .submit_report(
                &t.id,
                Status::Done,
                "第 2 次汇报：控制台地址 https://console.volcengine.com",
                None,
                None,
                None,
            )
            .await
            .unwrap();
        let done2 = engine.store.get_task(&t.id).unwrap().unwrap();
        assert_eq!(done2.status, Status::Done);
        assert_eq!(done2.reports.len(), 2);
        assert!(
            done2
                .report
                .as_ref()
                .unwrap()
                .text
                .contains("console.volcengine.com")
        );
        assert!(done2.reports[0].text.contains("第 1 次汇报"));
        assert!(done2.reports[1].text.contains("第 2 次汇报"));

        // Direct chat follow-up: turn/start reopens to Running; turn/end(completed) without task_report auto-captures reply!
        engine
            .record_session_event(&exec_sid, None, "turn/start", None, None)
            .await
            .unwrap();
        assert_eq!(
            engine.store.get_task(&t.id).unwrap().unwrap().status,
            Status::Running
        );
        let completed_reason = serde_json::json!({ "kind": "completed" });
        engine
            .record_session_event(
                &exec_sid,
                None,
                "turn/end",
                Some(&completed_reason),
                Some("直接聊天补充：打开 API Key 管理即可新建 Key"),
            )
            .await
            .unwrap();
        let done3 = engine.store.get_task(&t.id).unwrap().unwrap();
        assert_eq!(done3.status, Status::Done);
        assert_eq!(done3.reports.len(), 3);
        assert_eq!(
            done3.report.as_ref().unwrap().status.as_deref(),
            Some("reply")
        );
        assert!(done3.report.as_ref().unwrap().text.contains("API Key 管理"));
        assert!(!done3.acknowledged);

        // Self-healing in state_snapshot when a Done task already has an active turn.
        engine.store.track_turn(&exec_sid).unwrap();
        let snap = engine.state_snapshot().await.unwrap();
        let healed = snap.tasks.iter().find(|x| x.id == t.id).unwrap();
        assert_eq!(healed.status, Status::Running);
    }

    #[tokio::test]
    async fn empty_goal_pruned_on_task_removal_and_stalled_empty_goal_wakes_manager() {
        let (tmp, bridge, engine) = make_engine();
        let proj = tmp.path().join("second-sight");
        init_git_repo(&proj).await;
        let proj_str = proj.to_string_lossy().to_string();

        // Register project manager via initial dispatch and finish base task.
        let d = engine
            .dispatch_to_project(
                DispatchProjectInput {
                    project: proj_str.clone(),
                    text: "工程基座与主菜单".into(),
                    title: Some("工程基座".into()),
                    source: None,
                    run_mode: Some(RunMode::Cwd),
                    needs_review: Some(false),
                    dispatch_id: None,
                    attachments: Vec::new(),
                },
                None,
            )
            .await
            .unwrap();
        let pm_sid = d.manager_session_id.clone();
        let base_tid = d.task.id.clone();
        engine
            .store
            .mutate_task(&base_tid, |t| {
                t.skip_test = true;
                Ok(())
            })
            .unwrap();
        engine
            .submit_report(
                &base_tid,
                Status::Done,
                "基座与双端 Splash 已一并完成",
                None,
                None,
                Some("exec-1"),
            )
            .await
            .unwrap();

        // Build graph with g-flow, g-present (linked to t-menus), and gate-final.
        engine
            .refactor_project_plan(
                RefactorPlanInput {
                    review_summary: None,
                    split_tasks: Vec::new(),
                    project: proj_str.clone(),
                    upsert_goals: vec![
                        GoalUpsertInput {
                            id: "g-flow".into(),
                            title: "工程基座".into(),
                            description: None,
                            batch: Some("第1批".into()),
                            depends_on: Some(vec![]),
                            finalized: Some(true),
                            paused: Some(false),
                            pause_reason: None,
                            order: Some(1),
                        },
                        GoalUpsertInput {
                            id: "g-present".into(),
                            title: "画面呈现".into(),
                            description: None,
                            batch: Some("第2批".into()),
                            depends_on: Some(vec!["g-flow".into()]),
                            finalized: Some(true),
                            paused: Some(false),
                            pause_reason: None,
                            order: Some(2),
                        },
                    ],
                    upsert_gates: vec![GateUpsertInput {
                        id: "gate-final".into(),
                        title: "最终硬门控".into(),
                        goal_ids: Some(vec!["g-flow".into(), "g-present".into()]),
                        blocking: Some(true),
                        skip_acceptance: Some(true),
                        order: Some(1),
                        review_brief: None,
                        auto_accept: None,
                        safety_sensitive: None,
                    }],
                    upsert_tasks: vec![
                        TaskUpsertInput {
                            priority: None,
                            order: None,
                            id: Some(base_tid.clone()),
                            title: None,
                            content: None,
                            goal_id: Some("g-flow".into()),
                            batch: None,
                            depends_on: None,
                            run_mode: None,
                            needs_review: None,
                            paused: None,
                            pause_reason: None,
                            model: None,
                            skip_test: Some(true),
                            attachments: None,
                        },
                        TaskUpsertInput {
                            priority: None,
                            order: None,
                            id: Some("t-menus".into()),
                            title: Some("Splash与主菜单".into()),
                            content: Some("补做画面".into()),
                            goal_id: Some("g-present".into()),
                            batch: Some("第2批".into()),
                            depends_on: Some(vec![base_tid.clone()]),
                            run_mode: None,
                            needs_review: None,
                            paused: None,
                            pause_reason: None,
                            model: None,
                            skip_test: Some(true),
                            attachments: None,
                        },
                    ],
                    auto_start: Some(false),
                    ..Default::default()
                },
                Some(&pm_sid),
            )
            .await
            .unwrap();

        // 1) Removing t-menus without removeGoalIds must auto-prune emptied g-present & clean gate-final.
        let after_rm = engine
            .refactor_project_plan(
                RefactorPlanInput {
                    review_summary: None,
                    split_tasks: Vec::new(),
                    project: proj_str.clone(),
                    remove_task_ids: vec!["t-menus".into()],
                    auto_start: Some(false),
                    ..Default::default()
                },
                Some(&pm_sid),
            )
            .await
            .unwrap();
        assert!(
            !after_rm.graph.goals.iter().any(|g| g.id == "g-present"),
            "emptied g-present must be auto-pruned"
        );
        let gate = after_rm
            .graph
            .gates
            .iter()
            .find(|g| g.id == "gate-final")
            .unwrap();
        assert_eq!(gate.goal_ids, vec!["g-flow"]);

        // 2) Explicitly upserting an empty finalized goal (0/0) whose deps are met:
        //    reconcile wakes the idle project manager ONCE (deduped on repeat) and start-goal wakes it explicitly.
        engine
            .refactor_project_plan(
                RefactorPlanInput {
                    review_summary: None,
                    split_tasks: Vec::new(),
                    project: proj_str.clone(),
                    upsert_goals: vec![GoalUpsertInput {
                        id: "g-polish".into(),
                        title: "收尾打磨".into(),
                        description: None,
                        batch: Some("第2批".into()),
                        depends_on: Some(vec!["g-flow".into()]),
                        finalized: Some(true),
                        paused: Some(false),
                        pause_reason: None,
                        order: Some(3),
                    }],
                    auto_start: Some(false),
                    ..Default::default()
                },
                Some(&pm_sid),
            )
            .await
            .unwrap();
        bridge.delivered.lock().unwrap().clear();

        engine.reconcile(Some(60_000), None).await.unwrap();
        let msgs_after_first = bridge.delivered.lock().unwrap().clone();
        assert_eq!(
            msgs_after_first.len(),
            1,
            "reconcile must nudge PM once for stalled empty goal"
        );
        assert_eq!(msgs_after_first[0].session_id, pm_sid);
        assert!(msgs_after_first[0].text.contains("g-polish"));

        // Immediate repeat reconcile must NOT spam the PM again.
        engine.reconcile(Some(60_000), None).await.unwrap();
        assert_eq!(
            bridge.delivered.lock().unwrap().len(),
            1,
            "repeat reconcile must be cooldown-deduped"
        );

        // Explicit user start-goal on an empty goal wakes PM and returns manager_session_id.
        let started = engine
            .handle_graph_action(GraphActionInput {
                project: proj_str.clone(),
                action: "start-goal".into(),
                goal_id: Some("g-polish".into()),
                gate_id: None,
                note: None,
                text: None,
                next_model: None,
            })
            .await
            .unwrap();
        assert_eq!(started.manager_session_id.as_deref(), Some(pm_sid.as_str()));
        assert_eq!(bridge.delivered.lock().unwrap().len(), 2);
    }

    #[tokio::test]
    async fn model_routing_allows_single_tier_and_caps_dev_tier() {
        let (tmp, bridge, engine) = make_engine();
        let proj = tmp
            .path()
            .join("routing-proj")
            .to_string_lossy()
            .to_string();

        // A single-tier ladder is legal: Dev and Test both run on that one model.
        engine
            .save_routing(ModelRoutingConfig {
                manager_model: None,
                acceptance_model: None,
                ai_auto_select: true,
                escalation_ladder: vec!["p/only-one".into()],
                        autonomy: Default::default(),
        })
            .unwrap();
        let t_single = engine
            .create_task(
                CreateTaskInput {
                    skip_review: None,
                    title: Some("单档也能起".into()),
                    content: "实现功能".into(),
                    project: proj.clone(),
                    run_mode: Some(RunMode::Cwd),
                    needs_review: None,
                    goal_id: None,
                    batch: None,
                    depends_on: Vec::new(),
                    model: None,
                    skip_test: None,
                    start_now: true,
                    source: None,
                    attachments: Vec::new(),
                },
                None,
            )
            .await
            .unwrap();
        assert_eq!(t_single.model.as_deref(), Some("p/only-one"));
        let single_dev_sid = t_single
            .exec_session_id
            .clone()
            .expect("dev session spawned");
        bridge.delivered.lock().unwrap().clear();
        bridge.selected_models.lock().unwrap().clear();
        let handed_single = engine
            .submit_report(
                &t_single.id,
                Status::Done,
                "单档开发完成",
                None,
                None,
                Some(&single_dev_sid),
            )
            .await
            .unwrap();
        assert_eq!(handed_single.task.test_model.as_deref(), Some("p/only-one"));
        let single_test_sid = handed_single
            .task
            .test_session_id
            .clone()
            .expect("test session spawned");
        assert!(
            bridge
                .selected_models
                .lock()
                .unwrap()
                .iter()
                .any(|(s, m)| s == &single_test_sid && m == "p/only-one"),
            "single-tier ladder must run the test session on that same model"
        );

        // Restore default 5-tier ladder; requesting highest tier for Dev clamps to 2nd-highest so Test is strictly +1.
        engine.save_routing(ModelRoutingConfig::default()).unwrap();
        let t_top = engine
            .create_task(
                CreateTaskInput {
                    skip_review: None,
                    title: Some("顶配封顶校验".into()),
                    content: "写核心算法".into(),
                    project: proj.clone(),
                    run_mode: Some(RunMode::Cwd),
                    needs_review: None,
                    goal_id: None,
                    batch: None,
                    depends_on: Vec::new(),
                    model: Some("agy-acp/claude-opus-5-5".into()),
                    skip_test: None,
                    start_now: true,
                    source: None,
                    attachments: Vec::new(),
                },
                None,
            )
            .await
            .unwrap();
        assert_eq!(t_top.model.as_deref(), Some("agy-acp/gemini-4-neon"));
        assert_eq!(t_top.escalation_index, 3);

        let dev_sid = t_top.exec_session_id.clone().unwrap();
        let handed = engine
            .submit_report(
                &t_top.id,
                Status::Done,
                "算法已完成",
                None,
                None,
                Some(&dev_sid),
            )
            .await
            .unwrap();
        assert_eq!(
            handed.task.test_model.as_deref(),
            Some("agy-acp/claude-opus-5-5")
        );
        let test_sid = handed.task.test_session_id.clone().unwrap();
        assert!(
            bridge
                .selected_models
                .lock()
                .unwrap()
                .iter()
                .any(|(s, m)| s == &test_sid && m == "agy-acp/claude-opus-5-5")
        );
    }

    #[tokio::test]
    async fn dev_test_inner_loop_rework_escalation_and_circuit_breaker() {
        let (tmp, _bridge, engine) = make_engine();
        let repo = tmp.path().join("inner-loop-proj");
        init_git_repo(&repo).await;
        let proj = repo.to_string_lossy().to_string();

        let t1 = engine
            .create_task(
                CreateTaskInput {
                    skip_review: None,
                    title: Some("上游开发".into()),
                    content: "实现登录".into(),
                    project: proj.clone(),
                    run_mode: Some(RunMode::Cwd),
                    needs_review: None,
                    goal_id: None,
                    batch: None,
                    depends_on: Vec::new(),
                    model: None,
                    skip_test: None,
                    start_now: true,
                    source: None,
                    attachments: Vec::new(),
                },
                None,
            )
            .await
            .unwrap();
        let t2 = engine
            .create_task(
                CreateTaskInput {
                    skip_review: Some(true),
                    title: Some("下游依赖".into()),
                    content: "基于登录做个人中心".into(),
                    project: proj.clone(),
                    run_mode: Some(RunMode::Cwd),
                    needs_review: None,
                    goal_id: None,
                    batch: None,
                    depends_on: vec![t1.id.clone()],
                    model: None,
                    skip_test: Some(true),
                    start_now: false,
                    source: None,
                    attachments: Vec::new(),
                },
                None,
            )
            .await
            .unwrap();
        // Finalize t2's auto-goal so DAG auto-scheduling is armed once t1 passes Test (not earlier).
        engine
            .handle_graph_action(GraphActionInput {
                project: proj.clone(),
                action: "finalize".into(),
                goal_id: t2.goal_id.clone(),
                gate_id: None,
                note: None,
                text: None,
                next_model: None,
            })
            .await
            .unwrap();
        let dev_sid = t1.exec_session_id.clone().unwrap();
        assert_eq!(t1.model.as_deref(), Some("sensenova/deepseek-flash"));

        // Dev finishes -> hands off to Test (tier+1), does NOT mark Done or release t2.
        let r_dev1 = engine
            .submit_report(&t1.id, Status::Done, "登录完成", None, None, Some(&dev_sid))
            .await
            .unwrap();
        assert_eq!(r_dev1.task.status, Status::Running);
        assert_eq!(r_dev1.task.phase, TaskPhase::Testing);
        assert_eq!(
            r_dev1.task.test_model.as_deref(),
            Some("nvidia-nim/moonshotai/kimi-k3.1-pro")
        );
        assert_eq!(
            engine.store.get_task(&t2.id).unwrap().unwrap().status,
            Status::Queued
        );
        let test_sid = r_dev1.task.test_session_id.clone().unwrap();
        assert_ne!(test_sid, dev_sid);

        // Test calling without verdict must fail with InvalidInput.
        let missing_v = engine
            .submit_report(
                &t1.id,
                Status::Done,
                "忘了传裁决",
                None,
                None,
                Some(&test_sid),
            )
            .await
            .unwrap_err();
        assert_eq!(missing_v.code, ErrorCode::InvalidInput);

        // Reject round 1 -> routes back to SAME dev_sid with original model (no escalation on round 1).
        let rej1 = engine
            .submit_report(
                &t1.id,
                Status::Done,
                "缺少空密码校验",
                None,
                Some("reject"),
                Some(&test_sid),
            )
            .await
            .unwrap();
        assert_eq!(rej1.task.phase, TaskPhase::Dev);
        assert_eq!(rej1.task.test_round, 1);
        assert_eq!(rej1.task.model.as_deref(), Some("sensenova/deepseek-flash"));

        // Dev fixes -> wakes SAME test_sid.
        let r_dev2 = engine
            .submit_report(
                &t1.id,
                Status::Done,
                "补了空密码校验",
                None,
                None,
                Some(&dev_sid),
            )
            .await
            .unwrap();
        assert_eq!(
            r_dev2.task.test_session_id.as_deref(),
            Some(test_sid.as_str())
        );

        // Reject round 2 -> escalates Dev model (+1 tier) and next Test wake bumps Test model (+1 tier) to stay strictly higher!
        let rej2 = engine
            .submit_report(
                &t1.id,
                Status::Done,
                "超长用户名溢出",
                None,
                Some("reject"),
                Some(&test_sid),
            )
            .await
            .unwrap();
        assert_eq!(rej2.task.test_round, 2);
        assert_eq!(
            rej2.task.model.as_deref(),
            Some("nvidia-nim/moonshotai/kimi-k3.1-pro")
        );
        let r_dev3 = engine
            .submit_report(
                &t1.id,
                Status::Done,
                "修了超长校验",
                None,
                None,
                Some(&dev_sid),
            )
            .await
            .unwrap();
        assert_eq!(
            r_dev3.task.test_model.as_deref(),
            Some("agy-acp/claude-sonnet-5-5")
        );

        // Reject round 3 -> still allowed (max 3 rework rounds).
        let rej3 = engine
            .submit_report(
                &t1.id,
                Status::Done,
                "第3次问题",
                None,
                Some("reject"),
                Some(&test_sid),
            )
            .await
            .unwrap();
        assert_eq!(rej3.task.test_round, 3);
        assert_eq!(rej3.task.status, Status::Running);
        engine
            .submit_report(
                &t1.id,
                Status::Done,
                "第3次修复",
                None,
                None,
                Some(&dev_sid),
            )
            .await
            .unwrap();

        // 4th reject trips inner-loop circuit breaker: risk-marked continue (Done + riskNotes +
        // needsAttention, no Paused/blocking question) and releases downstream.
        let tripped = engine
            .submit_report(
                &t1.id,
                Status::Done,
                "第4次仍失败",
                None,
                Some("reject"),
                Some(&test_sid),
            )
            .await
            .unwrap();
        assert_eq!(tripped.task.status, Status::Done);
        assert_eq!(tripped.task.phase, TaskPhase::Done);
        assert!(!tripped.task.has_open_blocking_questions());
        assert!(tripped.task.needs_attention);
        assert!(tripped.task.attention_reason.as_deref().unwrap_or("").contains("熔断"));
        assert!(!tripped.task.risk_notes.is_empty());
        assert!(tripped.auto_started.contains(&t2.id), "risk continue must release downstream");
        assert!(engine.list_decisions(50).unwrap().iter().any(|d| d.action == "test-circuit-breaker-risk-continue" && d.task_id.as_deref() == Some(t1.id.as_str())));
    }

    #[test]
    fn parse_niri_window_ids_reads_ids_and_rejects_garbage() {
        let raw = br#"[{"id":96,"app_id":"UnrealEditor"},{"id":102}]"#;
        assert_eq!(parse_niri_window_ids(raw), Some(vec![96, 102]));
        assert_eq!(parse_niri_window_ids(b"[]"), Some(Vec::new()));
        assert_eq!(parse_niri_window_ids(b"niri: command not found"), None);
    }

    #[tokio::test]
    async fn gate_acceptance_outer_loop_repro_test_handoff_and_manual_guide_validation() {
        let (tmp, bridge, engine) = make_engine();
        force_autonomy_l0(&engine);
        let repo = tmp.path().join("acc-proj");
        init_git_repo(&repo).await;
        let proj = repo.to_string_lossy().to_string();

        let disp = engine
            .dispatch_to_project(
                DispatchProjectInput {
                    project: proj.clone(),
                    text: "新增设置页".into(),
                    title: Some("设置页".into()),
                    source: None,
                    run_mode: Some(RunMode::Cwd),
                    needs_review: Some(true),
                    dispatch_id: None,
                    attachments: Vec::new(),
                },
                None,
            )
            .await
            .unwrap();
        let tid = disp.task.id.clone();
        let pm_sid = disp.manager_session_id.clone();
        let goal_id = disp.task.goal_id.clone().unwrap();
        let started = engine.start_execution(&tid, None).await.unwrap();
        let dev_sid = started.session_id.clone();

        // Dev -> Test -> Pass -> auto-starts Acceptance Session on auto-gate!
        let dev_r = engine
            .submit_report(&tid, Status::Done, "设置页写完", None, None, Some(&dev_sid))
            .await
            .unwrap();
        let test_sid = dev_r.task.test_session_id.clone().unwrap();
        engine
            .submit_report(
                &tid,
                Status::Done,
                "测试通过",
                None,
                Some("pass"),
                Some(&test_sid),
            )
            .await
            .unwrap();

        let g1 = engine.store.get_graph(&proj).unwrap().unwrap();
        let gate = g1
            .gates
            .iter()
            .find(|g| g.id == graph::AUTO_GATE_ID)
            .unwrap();
        assert_eq!(gate.acceptance_state, AcceptanceState::Running);
        let acc_sid = gate
            .acceptance_session_id
            .clone()
            .expect("acceptance session started");
        assert_ne!(acc_sid, dev_sid);
        assert_ne!(acc_sid, test_sid);

        // Dev session trying to submit acceptance must be Forbidden.
        let forbid = engine
            .submit_acceptance(
                AcceptanceSubmitInput {
                    project: proj.clone(),
                    gate_id: gate.id.clone(),
                    verdict: "pass".into(),
                    summary: None,
                    reject_goals: vec![],
                    manual_guide: Some(ManualGuideInput {
                        launch: vec!["echo hi".into()],
                        device_notes: String::new(),
                        features: vec![FeaturePoint {
                            name: "保存".into(),
                            how_to_test: "点保存".into(),
                            expected: "提示成功".into(),
                        }],
                        reading_list: vec![ReadingItem {
                            title: "改动说明".into(),
                            location: "src/settings.tsx".into(),
                            focus: "看保存按钮事件".into(),
                        }],
                        pass_criteria: vec!["点保存提示成功".into()],
                        changed_files: "e".into(),
                        not_done: "无".into(),
                    }),
                },
                Some(&dev_sid),
                ToolRole::Exec,
            )
            .await
            .unwrap_err();
        assert_eq!(forbid.code, ErrorCode::Forbidden);

        // Incomplete manualGuide (no launch command, blank howToTest/expected) must be rejected with InvalidInput.
        let bad_guide = engine
            .submit_acceptance(
                AcceptanceSubmitInput {
                    project: proj.clone(),
                    gate_id: gate.id.clone(),
                    verdict: "pass".into(),
                    summary: None,
                    reject_goals: vec![],
                    manual_guide: Some(ManualGuideInput {
                        launch: vec![],
                        device_notes: String::new(),
                        features: vec![FeaturePoint {
                            name: "保存".into(),
                            how_to_test: "   ".into(),
                            expected: "".into(),
                        }],
                        reading_list: vec![],
                        pass_criteria: vec!["  ".into()],
                        changed_files: "a.rs".into(),
                        not_done: "无".into(),
                    }),
                },
                Some(&acc_sid),
                ToolRole::Exec,
            )
            .await
            .unwrap_err();
        assert_eq!(bad_guide.code, ErrorCode::InvalidInput);
        assert!(bad_guide.message.contains("launch"));
        assert!(bad_guide.message.contains("features[0].howToTest"));
        assert!(bad_guide.message.contains("features[0].expected"));
        assert!(bad_guide.message.contains("readingList"));
        assert!(bad_guide.message.contains("passCriteria"));

        // Acceptance reject #1 -> routes to TEST session first with acceptance feedback (NOT skipping to Dev)!
        bridge.delivered.lock().unwrap().clear();
        let rej1 = engine
            .submit_acceptance(
                AcceptanceSubmitInput {
                    project: proj.clone(),
                    gate_id: gate.id.clone(),
                    verdict: "reject".into(),
                    summary: None,
                    reject_goals: vec![AcceptanceRejectGoalInput {
                        goal_id: goal_id.clone(),
                        reason: "点击保存按钮无响应".into(),
                    }],
                    manual_guide: None,
                },
                Some(&acc_sid),
                ToolRole::Exec,
            )
            .await
            .unwrap();
        assert_eq!(rej1.acceptance_state, AcceptanceState::Rejected);
        let t_after_acc_rej = engine.store.get_task(&tid).unwrap().unwrap();
        assert_eq!(t_after_acc_rej.phase, TaskPhase::Testing);
        assert_eq!(
            t_after_acc_rej.pending_acceptance_feedback.as_deref(),
            Some("点击保存按钮无响应")
        );
        assert!(
            bridge
                .delivered
                .lock()
                .unwrap()
                .iter()
                .any(|m| m.session_id == test_sid
                    && m.text.contains("点击保存按钮无响应")
                    && m.text.contains("复现"))
        );

        // Test writes repro -> rejects to Dev -> Dev fixes -> Test passes -> Acceptance auto-restarts reusing acc_sid!
        engine
            .submit_report(
                &tid,
                Status::Done,
                "已补复现测试 test_save_btn 失败，打回开发",
                None,
                Some("reject"),
                Some(&test_sid),
            )
            .await
            .unwrap();
        engine
            .submit_report(
                &tid,
                Status::Done,
                "已修复保存按钮事件绑定",
                None,
                None,
                Some(&dev_sid),
            )
            .await
            .unwrap();
        engine
            .submit_report(
                &tid,
                Status::Done,
                "复现测试已全绿",
                None,
                Some("pass"),
                Some(&test_sid),
            )
            .await
            .unwrap();
        let g2 = engine.store.get_graph(&proj).unwrap().unwrap();
        let gate2 = g2
            .gates
            .iter()
            .find(|g| g.id == graph::AUTO_GATE_ID)
            .unwrap();
        assert_eq!(gate2.acceptance_state, AcceptanceState::Running);
        assert_eq!(
            gate2.acceptance_session_id.as_deref(),
            Some(acc_sid.as_str())
        );

        // Acceptance reject #2 -> round 2 allowed; re-pass -> reject #3 trips outer circuit breaker (L0 strict: Blocked)!
        engine
            .submit_acceptance(
                AcceptanceSubmitInput {
                    project: proj.clone(),
                    gate_id: gate.id.clone(),
                    verdict: "reject".into(),
                    summary: None,
                    reject_goals: vec![AcceptanceRejectGoalInput {
                        goal_id: goal_id.clone(),
                        reason: "第2次验收缺陷".into(),
                    }],
                    manual_guide: None,
                },
                Some(&acc_sid),
                ToolRole::Exec,
            )
            .await
            .unwrap();
        engine
            .submit_report(
                &tid,
                Status::Done,
                "补测2",
                None,
                Some("reject"),
                Some(&test_sid),
            )
            .await
            .unwrap();
        engine
            .submit_report(&tid, Status::Done, "修2", None, None, Some(&dev_sid))
            .await
            .unwrap();
        engine
            .submit_report(
                &tid,
                Status::Done,
                "测过2",
                None,
                Some("pass"),
                Some(&test_sid),
            )
            .await
            .unwrap();
        let blocked = engine
            .submit_acceptance(
                AcceptanceSubmitInput {
                    project: proj.clone(),
                    gate_id: gate.id.clone(),
                    verdict: "reject".into(),
                    summary: None,
                    reject_goals: vec![AcceptanceRejectGoalInput {
                        goal_id: goal_id.clone(),
                        reason: "第3次仍不通过".into(),
                    }],
                    manual_guide: None,
                },
                Some(&acc_sid),
                ToolRole::Exec,
            )
            .await
            .unwrap();
        assert_eq!(blocked.acceptance_state, AcceptanceState::Blocked);
        assert!(
            engine
                .store
                .get_task(&tid)
                .unwrap()
                .unwrap()
                .has_open_blocking_questions()
        );
        let blocked_task = engine.store.get_task(&tid).unwrap().unwrap();
        assert_eq!(blocked_task.status, Status::Paused);
        assert_eq!(blocked_task.pause_source, Some(PauseSource::Engine));
        assert!(
            blocked_task
                .pause_reason
                .as_deref()
                .is_some_and(|r| r.contains("外环打回达到上限")),
            "acceptance outer-loop breaker must persist an explicit reason: {:?}",
            blocked_task.pause_reason
        );

        // Escape hatch `rerun_acceptance` resumes acceptance, then `pass` with full guide notifies PM (NOT Dev)!
        engine
            .handle_graph_action(GraphActionInput {
                project: proj.clone(),
                action: "rerun_acceptance".into(),
                goal_id: None,
                gate_id: Some(gate.id.clone()),
                note: None,
                text: None,
                next_model: None,
            })
            .await
            .unwrap();
        bridge.delivered.lock().unwrap().clear();
        let passed = engine
            .submit_acceptance(
                AcceptanceSubmitInput {
                    project: proj.clone(),
                    gate_id: gate.id.clone(),
                    verdict: "pass".into(),
                    summary: Some("全部模块冒烟正常".into()),
                    reject_goals: vec![],
                    manual_guide: Some(ManualGuideInput {
                        // 验证后台子进程未重定向 stdout 时也不会把一键启动卡到 120s 超时。
                        launch: vec![
                            "echo 启动测试".into(),
                            "setsid sh -c 'echo bg-ok; sleep 5' &".into(),
                        ],
                        device_notes: "无需连接设备".into(),
                        features: vec![FeaturePoint {
                            name: "设置页保存".into(),
                            how_to_test: "1. 点击设置页 2. 修改并保存".into(),
                            expected: "提示保存成功".into(),
                        }],
                        reading_list: vec![ReadingItem {
                            title: "设置页改动说明".into(),
                            location: "src/settings.tsx".into(),
                            focus: "确认保存按钮已绑定事件".into(),
                        }],
                        pass_criteria: vec!["修改设置后点击保存，右上角提示保存成功".into()],
                        changed_files: "src/settings.tsx".into(),
                        not_done: "无".into(),
                    }),
                },
                Some(&acc_sid),
                ToolRole::Exec,
            )
            .await
            .unwrap();
        assert_eq!(passed.acceptance_state, AcceptanceState::ReadyForHuman);
        let final_gate = passed.graph.gates.iter().find(|g| g.id == gate.id).unwrap();
        assert!(final_gate.manual_guide.is_some());
        let started_at = std::time::Instant::now();
        let launched = engine
            .launch_acceptance_guide(&proj, &gate.id)
            .await
            .unwrap();
        assert!(
            started_at.elapsed() < Duration::from_secs(3),
            "background command must not block: {:?}",
            started_at.elapsed()
        );
        assert!(launched.ok, "launch output: {}", launched.output);
        assert!(launched.output.contains("启动测试"));
        assert!(launched.output.contains("bg-ok"));
        let msgs = bridge.delivered.lock().unwrap().clone();
        assert!(
            msgs.iter()
                .any(|m| m.session_id == pm_sid && m.text.contains("人工测试文档"))
        );
        assert!(
            !msgs.iter().any(|m| m.session_id == dev_sid),
            "must not disturb Dev session on acceptance pass"
        );

        // Human accepts, then decides previous acceptance no longer counts -> rerun_acceptance clears decisions + manual_guide and restarts Acceptance!
        engine
            .handle_graph_action(GraphActionInput {
                project: proj.clone(),
                action: "accept".into(),
                goal_id: None,
                gate_id: Some(gate.id.clone()),
                note: None,
                text: None,
                next_model: None,
            })
            .await
            .unwrap();
        let rerun = engine
            .handle_graph_action(GraphActionInput {
                project: proj.clone(),
                action: "rerun_acceptance".into(),
                goal_id: None,
                gate_id: Some(gate.id.clone()),
                note: None,
                text: None,
                next_model: None,
            })
            .await
            .unwrap();
        let rerun_gate = rerun
            .graph
            .unwrap()
            .gates
            .into_iter()
            .find(|g| g.id == gate.id)
            .unwrap();
        assert!(
            rerun_gate.decisions.is_empty(),
            "rerun_acceptance must invalidate prior acceptance decisions"
        );
        assert!(
            rerun_gate.manual_guide.is_none(),
            "rerun_acceptance must clear stale manual guide"
        );
        assert_eq!(rerun_gate.acceptance_state, AcceptanceState::Running);
    }

    #[tokio::test]
    async fn multi_worktree_gate_runs_acceptance_at_project_root_with_unmerged_warning() {
        let (tmp, bridge, engine) = make_engine();
        let repo = tmp.path().join("multi-wt-proj");
        init_git_repo(&repo).await;
        let proj = repo.to_string_lossy().to_string();

        engine
            .refactor_project_plan(
                RefactorPlanInput {
                    review_summary: None,
                    split_tasks: Vec::new(),
                    project: proj.clone(),
                    upsert_goals: vec![
                        GoalUpsertInput {
                            id: "g1".into(),
                            title: "模块1".into(),
                            description: None,
                            batch: None,
                            depends_on: Some(vec![]),
                            finalized: Some(true),
                            paused: None,
                            pause_reason: None,
                            order: Some(1),
                        },
                        GoalUpsertInput {
                            id: "g2".into(),
                            title: "模块2".into(),
                            description: None,
                            batch: None,
                            depends_on: Some(vec![]),
                            finalized: Some(true),
                            paused: None,
                            pause_reason: None,
                            order: Some(2),
                        },
                    ],
                    upsert_gates: vec![GateUpsertInput {
                        id: "gate-all".into(),
                        title: "联合验收".into(),
                        goal_ids: Some(vec!["g1".into(), "g2".into()]),
                        blocking: Some(true),
                        skip_acceptance: Some(false),
                        order: Some(1),
                        review_brief: None,
                        auto_accept: None,
                        safety_sensitive: None,
                    }],
                    upsert_tasks: vec![
                        TaskUpsertInput {
                            priority: None,
                            order: None,
                            id: Some("tw1".into()),
                            title: Some("W1".into()),
                            content: Some("开发1".into()),
                            goal_id: Some("g1".into()),
                            batch: None,
                            depends_on: None,
                            run_mode: Some(RunMode::Worktree),
                            needs_review: None,
                            paused: None,
                            pause_reason: None,
                            model: None,
                            skip_test: Some(true),
                            attachments: None,
                        },
                        TaskUpsertInput {
                            priority: None,
                            order: None,
                            id: Some("tw2".into()),
                            title: Some("W2".into()),
                            content: Some("开发2".into()),
                            goal_id: Some("g2".into()),
                            batch: None,
                            depends_on: None,
                            run_mode: Some(RunMode::Worktree),
                            needs_review: None,
                            paused: None,
                            pause_reason: None,
                            model: None,
                            skip_test: Some(true),
                            attachments: None,
                        },
                    ],
                    auto_start: Some(true),
                    ..Default::default()
                },
                None,
            )
            .await
            .unwrap();
        bridge.created_cwds.lock().unwrap().clear();
        bridge.delivered.lock().unwrap().clear();
        engine
            .submit_report("tw1", Status::Done, "W1完成", None, None, None)
            .await
            .unwrap();
        engine
            .submit_report("tw2", Status::Done, "W2完成", None, None, None)
            .await
            .unwrap();

        let g = engine.store.get_graph(&proj).unwrap().unwrap();
        let gate = g.gates.iter().find(|x| x.id == "gate-all").unwrap();
        assert_eq!(gate.acceptance_state, AcceptanceState::Running);
        let acc_sid = gate.acceptance_session_id.clone().unwrap();
        assert_eq!(
            bridge
                .created_cwds
                .lock()
                .unwrap()
                .last()
                .map(String::as_str),
            Some(proj.as_str())
        );
        let acc_msg = bridge
            .delivered
            .lock()
            .unwrap()
            .iter()
            .find(|m| m.session_id == acc_sid)
            .unwrap()
            .text
            .clone();
        assert!(acc_msg.contains("各分支尚未合并"));
        assert!(acc_msg.contains("task/"));
    }

    #[tokio::test]
    async fn zero_silent_pass_nudges_once_then_pauses_test_and_acceptance() {
        let (tmp, bridge, engine) = make_engine();
        let proj = tmp.path().join("nudge-proj").to_string_lossy().to_string();
        let t = engine
            .create_task(
                CreateTaskInput {
                    skip_review: None,
                    title: Some("防静默放行".into()),
                    content: "写模块".into(),
                    project: proj.clone(),
                    run_mode: Some(RunMode::Cwd),
                    needs_review: None,
                    goal_id: None,
                    batch: None,
                    depends_on: Vec::new(),
                    model: None,
                    skip_test: None,
                    start_now: true,
                    source: None,
                    attachments: Vec::new(),
                },
                None,
            )
            .await
            .unwrap();
        let dev_sid = t.exec_session_id.clone().unwrap();
        let handed = engine
            .submit_report(&t.id, Status::Done, "开发完", None, None, Some(&dev_sid))
            .await
            .unwrap();
        let test_sid = handed.task.test_session_id.clone().unwrap();
        let completed = serde_json::json!({ "kind": "completed" });

        // Test turn 1 ends without task_report(verdict) -> nudged once, NOT marked Done!
        bridge.delivered.lock().unwrap().clear();
        engine
            .record_session_event(&test_sid, None, "turn/start", None, None)
            .await
            .unwrap();
        engine
            .record_session_event(
                &test_sid,
                None,
                "turn/end",
                Some(&completed),
                Some("我跑完测试觉得没问题"),
            )
            .await
            .unwrap();
        let after1 = engine.store.get_task(&t.id).unwrap().unwrap();
        assert_eq!(after1.status, Status::Running);
        assert_eq!(after1.phase, TaskPhase::Testing);
        assert_eq!(after1.test_nudge_count, 1);
        assert!(
            bridge
                .delivered
                .lock()
                .unwrap()
                .iter()
                .any(|m| m.session_id == test_sid && m.text.contains("task_report"))
        );

        // Test turn 2 STILL ends without verdict -> risk-marked continue (Done + riskNotes + needsAttention).
        engine.record_session_event(&test_sid, None, "turn/start", None, None).await.unwrap();
        engine.record_session_event(&test_sid, None, "turn/end", Some(&completed), Some("还是纯文字")).await.unwrap();
        let after2 = engine.store.get_task(&t.id).unwrap().unwrap();
        assert_eq!(after2.status, Status::Done);
        assert_eq!(after2.phase, TaskPhase::Done);
        assert!(after2.needs_attention);
        assert!(!after2.risk_notes.is_empty());
        assert!(!after2.has_open_blocking_questions());
        assert!(after2.report.as_ref().is_some_and(|r| r.status.as_deref() == Some("inconclusive")));

        // Now skip_test to enter Acceptance Session, then test zero-silent-pass on Acceptance too!
        engine
            .update_status(&t.id, "skip_test", None)
            .await
            .unwrap();
        let skipped = engine.load_task(&t.id).unwrap();
        assert_eq!(skipped.pause_source, None);
        assert_eq!(skipped.pause_reason, None);
        let g = engine.store.get_graph(&proj).unwrap().unwrap();
        let acc_sid = g.gates[0].acceptance_session_id.clone().unwrap();
        bridge.delivered.lock().unwrap().clear();
        engine
            .record_session_event(&acc_sid, None, "turn/start", None, None)
            .await
            .unwrap();
        engine
            .record_session_event(
                &acc_sid,
                None,
                "turn/end",
                Some(&completed),
                Some("我点完了没问题"),
            )
            .await
            .unwrap();
        let g1 = engine.store.get_graph(&proj).unwrap().unwrap();
        assert_eq!(g1.gates[0].acceptance_state, AcceptanceState::Running);
        assert_eq!(g1.gates[0].acceptance_nudge_count, 1);
        assert!(
            bridge
                .delivered
                .lock()
                .unwrap()
                .iter()
                .any(|m| m.session_id == acc_sid && m.text.contains("task_acceptance_submit"))
        );

        engine
            .record_session_event(&acc_sid, None, "turn/start", None, None)
            .await
            .unwrap();
        engine
            .record_session_event(
                &acc_sid,
                None,
                "turn/end",
                Some(&completed),
                Some("仍然忘了调工具"),
            )
            .await
            .unwrap();
        let g2 = engine.store.get_graph(&proj).unwrap().unwrap();
        assert_eq!(g2.gates[0].acceptance_state, AcceptanceState::ReadyForHuman);
        assert!(g2.gates[0].risk_notes.iter().any(|n| n.contains("未裁决")));
        assert!(g2.gates[0].decisions.values().any(|d| d.verdict == GateVerdict::Accepted && d.source.as_deref() == Some("auto-risk")));
        let after_acc = engine.store.get_task(&t.id).unwrap().unwrap();
        assert!(after_acc.needs_attention);
        assert!(!after_acc.has_open_blocking_questions());
        assert!(engine.list_decisions(50).unwrap().iter().any(|d| d.action == "acceptance-inconclusive-risk-accept"));
    }

    #[tokio::test]
    async fn server_error_retries_3_times_then_escalates_new_session_for_test_and_acceptance() {
        let (tmp, bridge, engine) = make_engine();
        force_autonomy_l0(&engine);
        engine
            .save_routing(ModelRoutingConfig {
                manager_model: Some("sensenova/deepseek-flash".into()),
                acceptance_model: None,
                ai_auto_select: true,
                escalation_ladder: vec![
                    "sensenova/deepseek-flash".into(),
                    "nvidia-nim/moonshotai/kimi-k3.1-pro".into(),
                    "agy-acp/gemini-4-neon".into(),
                ],
                        autonomy: Default::default(),
        })
            .unwrap();
        let proj = tmp
            .path()
            .join("err-escalate-proj")
            .to_string_lossy()
            .to_string();
        let t = engine
            .create_task(
                CreateTaskInput {
                    skip_review: None,
                    title: Some("报错重试升级".into()),
                    content: "实现模块".into(),
                    project: proj.clone(),
                    run_mode: Some(RunMode::Cwd),
                    needs_review: None,
                    goal_id: None,
                    batch: None,
                    depends_on: Vec::new(),
                    model: None,
                    skip_test: None,
                    start_now: true,
                    source: None,
                    attachments: Vec::new(),
                },
                None,
            )
            .await
            .unwrap();
        let dev_sid = t.exec_session_id.clone().unwrap();
        let handed = engine
            .submit_report(&t.id, Status::Done, "开发完成", None, None, Some(&dev_sid))
            .await
            .unwrap();
        let test_sid_1 = handed.task.test_session_id.clone().unwrap();
        assert_eq!(
            handed.task.test_model.as_deref(),
            Some("nvidia-nim/moonshotai/kimi-k3.1-pro")
        );

        // 1. Test Session ends with server error -> 3 retries on test_sid_1 -> 4th opens a BRAND-NEW session on gemini-4-neon!
        let err_reason = serde_json::json!({ "kind": "error", "error": { "code": "502", "message": "Bad Gateway" } });
        engine.record_session_event(&test_sid_1, None, "turn/start", None, None).await.unwrap();
        engine.record_session_event(&test_sid_1, None, "turn/end", Some(&err_reason), None).await.unwrap();
        force_autonomy_l0(&engine);
        for expect_retry in 1..=3u32 {
            let r = engine.reconcile(Some(0), None).await.unwrap();
            assert_eq!((r.scanned, r.retried, r.failed), (1, 1, 0));
            let tk = engine.load_task(&t.id).unwrap();
            assert_eq!(tk.auto_retries, expect_retry);
            assert_eq!(tk.test_session_id.as_deref(), Some(test_sid_1.as_str()));
        }
        let r_test_esc = engine.reconcile(Some(0), None).await.unwrap();
        assert_eq!(
            (r_test_esc.scanned, r_test_esc.retried, r_test_esc.failed),
            (1, 1, 0)
        );
        let tk_esc = engine.load_task(&t.id).unwrap();
        let test_sid_2 = tk_esc.test_session_id.clone().unwrap();
        assert_ne!(
            test_sid_2, test_sid_1,
            "escalating Test must open a brand-new session"
        );
        assert_eq!(tk_esc.test_model.as_deref(), Some("agy-acp/gemini-4-neon"));
        assert_eq!(tk_esc.auto_retries, 0);
        assert!(
            bridge
                .delivered
                .lock()
                .unwrap()
                .iter()
                .any(|m| m.session_id == test_sid_2 && m.text.contains("异常升级交接"))
        );

        // 2. Test passes -> enters Acceptance Session; reset ladder with 1 tier above Acceptance so we test Acceptance retry -> escalate -> Blocked!
        engine
            .save_routing(ModelRoutingConfig {
                manager_model: Some("sensenova/deepseek-flash".into()),
                acceptance_model: Some("nvidia-nim/moonshotai/kimi-k3.1-pro".into()),
                ai_auto_select: true,
                escalation_ladder: vec![
                    "sensenova/deepseek-flash".into(),
                    "nvidia-nim/moonshotai/kimi-k3.1-pro".into(),
                    "agy-acp/gemini-4-neon".into(),
                ],
                        autonomy: Default::default(),
        })
            .unwrap();
        engine
            .submit_report(
                &t.id,
                Status::Done,
                "测试通过",
                None,
                Some("pass"),
                Some(&test_sid_2),
            )
            .await
            .unwrap();
        let g0 = engine.store.get_graph(&proj).unwrap().unwrap();
        let acc_sid_1 = g0.gates[0].acceptance_session_id.clone().unwrap();
        assert_eq!(
            g0.gates[0].acceptance_model.as_deref(),
            Some("nvidia-nim/moonshotai/kimi-k3.1-pro")
        );

        // Acceptance hits server error -> note recorded, 3 retries stay on acc_sid_1
        engine
            .record_session_event(&acc_sid_1, None, "turn/start", None, None)
            .await
            .unwrap();
        engine
            .record_session_event(&acc_sid_1, None, "turn/end", Some(&err_reason), None)
            .await
            .unwrap();
        let g_err = engine.store.get_graph(&proj).unwrap().unwrap();
        assert!(
            g_err.gates[0]
                .acceptance_last_note
                .as_deref()
                .unwrap_or("")
                .contains("502: Bad Gateway")
        );
        for expect_retry in 1..=3u32 {
            let r = engine.reconcile(Some(0), None).await.unwrap();
            assert_eq!((r.scanned, r.retried, r.failed), (1, 1, 0));
            let gx = engine.store.get_graph(&proj).unwrap().unwrap();
            assert_eq!(gx.gates[0].acceptance_auto_retries, expect_retry);
            assert_eq!(
                gx.gates[0].acceptance_session_id.as_deref(),
                Some(acc_sid_1.as_str())
            );
        }

        // 4th reconcile escalates Acceptance to gemini-4-neon in a BRAND-NEW session!
        let r_acc_esc = engine.reconcile(Some(0), None).await.unwrap();
        assert_eq!(
            (r_acc_esc.scanned, r_acc_esc.retried, r_acc_esc.failed),
            (1, 1, 0)
        );
        let g_esc = engine.store.get_graph(&proj).unwrap().unwrap();
        let acc_sid_2 = g_esc.gates[0].acceptance_session_id.clone().unwrap();
        assert_ne!(
            acc_sid_2, acc_sid_1,
            "escalating Acceptance must open a brand-new session"
        );
        assert_eq!(
            g_esc.gates[0].acceptance_model.as_deref(),
            Some("agy-acp/gemini-4-neon")
        );
        assert_eq!(g_esc.gates[0].acceptance_auto_retries, 0);
        assert!(
            bridge
                .delivered
                .lock()
                .unwrap()
                .iter()
                .any(|m| m.session_id == acc_sid_2 && m.text.contains("验收异常升级交接"))
        );

        // At ladder top (gemini-4-neon): 3 more retries then 4th degrades to risk-marked auto accept (ReadyForHuman).
        for _ in 1..=3 {
            let r = engine.reconcile(Some(0), None).await.unwrap();
            assert_eq!((r.scanned, r.retried, r.failed), (1, 1, 0));
        }
        let r_blk = engine.reconcile(Some(0), None).await.unwrap();
        assert_eq!((r_blk.scanned, r_blk.retried, r_blk.failed), (1, 0, 1));
        let g_blk = engine.store.get_graph(&proj).unwrap().unwrap();
        assert_eq!(g_blk.gates[0].acceptance_state, AcceptanceState::ReadyForHuman);
        assert!(g_blk.gates[0].risk_notes.iter().any(|n| n.contains("最高档模型")));
        assert!(g_blk.gates[0].decisions.values().any(|d| d.verdict == GateVerdict::Accepted && d.source.as_deref() == Some("auto-risk")));
        let t_final = engine.store.get_task(&t.id).unwrap().unwrap();
        assert!(t_final.needs_attention);
        assert!(!t_final.has_open_blocking_questions());
    }

    #[tokio::test]
    async fn in_band_quota_banner_switches_away_from_top_model_without_pausing_or_pingpong() {
        let (tmp, bridge, engine) = make_engine();
        engine
            .save_routing(ModelRoutingConfig {
                manager_model: Some("agy-acp/gemini-4-neon".into()),
                acceptance_model: None,
                ai_auto_select: true,
                escalation_ladder: vec![
                    "sensenova/deepseek-flash".into(),
                    "nvidia-nim/moonshotai/kimi-k3.1-pro".into(),
                    "agy-acp/gemini-4-neon".into(),
                    "agy-acp/claude-opus-5-5".into(),
                ],
                        autonomy: Default::default(),
        })
            .unwrap();
        let proj = tmp.path().join("quota-proj").to_string_lossy().to_string();
        let t = engine
            .create_task(
                CreateTaskInput {
                    skip_review: None,
                    title: Some("配额切换防死循环".into()),
                    content: "验证顶档模型配额耗尽后自动切备用模型".into(),
                    project: proj.clone(),
                    run_mode: Some(RunMode::Cwd),
                    needs_review: None,
                    goal_id: None,
                    batch: None,
                    depends_on: Vec::new(),
                    model: Some("agy-acp/gemini-4-neon".into()),
                    skip_test: None,
                    start_now: true,
                    source: None,
                    attachments: Vec::new(),
                },
                None,
            )
            .await
            .unwrap();
        let dev_sid = t.exec_session_id.clone().unwrap();
        let handed = engine
            .submit_report(&t.id, Status::Done, "开发完成", None, None, Some(&dev_sid))
            .await
            .unwrap();
        let test_sid_1 = handed.task.test_session_id.clone().unwrap();
        assert_eq!(
            handed.task.test_model.as_deref(),
            Some("agy-acp/claude-opus-5-5")
        );

        // In-band quota banner arrives with completed turn/end -> must NOT nudge or pause!
        let completed = serde_json::json!({ "kind": "completed" });
        let quota_banner = "⚠ Third-party quota reached. Please switch to Gemini models or upgrade your subscription to increase your limits. Resets in 49h6m22s.";
        bridge.delivered.lock().unwrap().clear();
        engine
            .record_session_event(&test_sid_1, None, "turn/start", None, None)
            .await
            .unwrap();
        engine
            .record_session_event(
                &test_sid_1,
                None,
                "turn/end",
                Some(&completed),
                Some(quota_banner),
            )
            .await
            .unwrap();
        let after_banner = engine.load_task(&t.id).unwrap();
        assert_eq!(after_banner.status, Status::Running);
        assert_eq!(after_banner.test_nudge_count, 0);
        assert!(!after_banner.has_open_blocking_questions());
        assert!(
            bridge.delivered.lock().unwrap().is_empty(),
            "must not nudge quota-exhausted session"
        );

        // Single reconcile switches directly from top-tier claude-opus-5-5 -> gemini-4-neon in a NEW session.
        let r1 = engine.reconcile(Some(0), None).await.unwrap();
        assert_eq!((r1.scanned, r1.retried, r1.failed), (1, 1, 0));
        let tk1 = engine.load_task(&t.id).unwrap();
        let test_sid_2 = tk1.test_session_id.clone().unwrap();
        assert_ne!(test_sid_2, test_sid_1);
        assert_eq!(tk1.test_model.as_deref(), Some("agy-acp/gemini-4-neon"));
        assert!(
            bridge
                .delivered
                .lock()
                .unwrap()
                .iter()
                .any(|m| m.session_id == test_sid_2 && m.text.contains("配额切换交接"))
        );

        // If gemini-4-neon ALSO hits QUOTA, it steps down to kimi-k3.1-pro (never ping-ponging back to opus).
        let quota_err = serde_json::json!({ "kind": "error", "error": { "code": "QUOTA", "message": "quota exceeded" } });
        engine
            .record_session_event(&test_sid_2, None, "turn/start", None, None)
            .await
            .unwrap();
        engine
            .record_session_event(&test_sid_2, None, "turn/end", Some(&quota_err), None)
            .await
            .unwrap();
        let r2 = engine.reconcile(Some(0), None).await.unwrap();
        assert_eq!((r2.scanned, r2.retried, r2.failed), (1, 1, 0));
        let tk2 = engine.load_task(&t.id).unwrap();
        assert_eq!(
            tk2.test_model.as_deref(),
            Some("nvidia-nim/moonshotai/kimi-k3.1-pro")
        );
        let test_sid_3 = tk2.test_session_id.clone().unwrap();

        // Exhaust remaining ladder models -> cleanly marks Failed with zero infinite loop.
        engine
            .record_session_event(&test_sid_3, None, "turn/start", None, None)
            .await
            .unwrap();
        engine
            .record_session_event(&test_sid_3, None, "turn/end", Some(&quota_err), None)
            .await
            .unwrap();
        let r3 = engine.reconcile(Some(0), None).await.unwrap();
        assert_eq!((r3.scanned, r3.retried, r3.failed), (1, 1, 0));
        let tk3 = engine.load_task(&t.id).unwrap();
        assert_eq!(tk3.test_model.as_deref(), Some("sensenova/deepseek-flash"));
        let test_sid_4 = tk3.test_session_id.clone().unwrap();

        engine
            .record_session_event(&test_sid_4, None, "turn/start", None, None)
            .await
            .unwrap();
        engine
            .record_session_event(&test_sid_4, None, "turn/end", Some(&quota_err), None)
            .await
            .unwrap();
        let r4 = engine.reconcile(Some(0), None).await.unwrap();
        assert_eq!((r4.scanned, r4.retried, r4.failed), (1, 0, 1));
        assert_eq!(engine.load_task(&t.id).unwrap().status, Status::Failed);
    }

    #[tokio::test]
    async fn paused_quota_task_recovers_via_continue_test_and_answer_question_without_loop() {
        let (tmp, bridge, engine) = make_engine();
        engine
            .save_routing(ModelRoutingConfig {
                manager_model: Some("agy-acp/gemini-4-neon".into()),
                acceptance_model: None,
                ai_auto_select: true,
                escalation_ladder: vec![
                    "sensenova/deepseek-flash".into(),
                    "nvidia-nim/moonshotai/kimi-k3.1-pro".into(),
                    "agy-acp/gemini-4-neon".into(),
                    "agy-acp/claude-opus-5-5".into(),
                ],
                        autonomy: Default::default(),
        })
            .unwrap();
        let proj = tmp
            .path()
            .join("recover-proj")
            .to_string_lossy()
            .to_string();
        let quota_banner = "⚠ Third-party quota reached. Please switch to Gemini models or upgrade your subscription to increase your limits. Resets in 49h6m22s.";

        for mode in ["continue_test", "answer_question", "manual_turn"] {
            let t = engine
                .create_task(
                    CreateTaskInput {
                        skip_review: None,
                        title: Some(format!("恢复测试-{mode}")),
                        content: "内容".into(),
                        project: proj.clone(),
                        run_mode: Some(RunMode::Cwd),
                        needs_review: None,
                        goal_id: None,
                        batch: None,
                        depends_on: Vec::new(),
                        model: Some("agy-acp/gemini-4-neon".into()),
                        skip_test: None,
                        start_now: true,
                        source: None,
                        attachments: Vec::new(),
                    },
                    None,
                )
                .await
                .unwrap();
            let dev_sid = t.exec_session_id.clone().unwrap();
            let handed = engine
                .submit_report(&t.id, Status::Done, "开发完", None, None, Some(&dev_sid))
                .await
                .unwrap();
            let test_sid_old = handed.task.test_session_id.clone().unwrap();
            let qid = uuid::Uuid::new_v4().to_string();
            engine.store.mutate_task(&t.id, |rec| {
                rec.status = Status::Paused;
                rec.phase = TaskPhase::Testing;
                rec.test_nudge_count = 1;
                rec.pause_reason = Some("测试会话结束回复但未提交正式裁决（pass/reject），已暂停等待人工处理".into());
                rec.push_report(TaskReport { text: quota_banner.into(), at: now_ms(), evidence: None, status: Some("test-reply".into()) });
                rec.questions.push(TaskQuestion { id: qid.clone(), text: "[测试会话未提交裁决]".into(), recommendation: None, blocking: true, at: now_ms(), answer: None, safety: None, default_answer: None, options: Vec::new(), deadline_at: None });
                Ok(())
            }).unwrap();

            match mode {
                "continue_test" => {
                    let res = engine
                        .update_status(&t.id, "continue_test", None)
                        .await
                        .unwrap()
                        .task
                        .unwrap();
                    assert_eq!(res.status, Status::Running);
                    assert_eq!(res.test_nudge_count, 0);
                    assert_eq!(res.test_model.as_deref(), Some("agy-acp/gemini-4-neon"));
                    assert_ne!(res.test_session_id.as_deref(), Some(test_sid_old.as_str()));
                }
                "answer_question" => {
                    let res = engine
                        .answer_question(&t.id, &qid, "继续再跑 1 轮")
                        .await
                        .unwrap()
                        .task;
                    assert_eq!(res.status, Status::Running);
                    assert_eq!(res.test_nudge_count, 0);
                    assert_eq!(res.test_model.as_deref(), Some("agy-acp/gemini-4-neon"));
                    assert_ne!(res.test_session_id.as_deref(), Some(test_sid_old.as_str()));
                }
                _ => {
                    engine
                        .record_session_event(&test_sid_old, None, "turn/start", None, None)
                        .await
                        .unwrap();
                    let res = engine.load_task(&t.id).unwrap();
                    assert_eq!(
                        res.status,
                        Status::Paused,
                        "turn/start 不得静默解除自动暂停"
                    );
                    assert_eq!(res.test_nudge_count, 1);
                    assert_eq!(
                        res.pause_reason.as_deref(),
                        Some("测试会话结束回复但未提交正式裁决（pass/reject），已暂停等待人工处理")
                    );
                }
            }
            let _ = bridge.delivered.lock().unwrap().len();
        }
    }

    #[tokio::test]
    async fn resume_all_paused_really_continues_dev_testing_and_done_tasks() {
        let (tmp, bridge, engine) = make_engine();
        let proj = tmp
            .path()
            .join("resume-all-proj")
            .to_string_lossy()
            .to_string();
        let mut tasks = Vec::new();
        for idx in 0..3 {
            tasks.push(
                engine
                    .create_task(
                        CreateTaskInput {
                            skip_review: None,
                            title: Some(format!("批量恢复-{idx}")),
                            content: "内容".into(),
                            project: proj.clone(),
                            run_mode: Some(RunMode::Cwd),
                            needs_review: None,
                            goal_id: None,
                            batch: None,
                            depends_on: Vec::new(),
                            model: Some("agy-acp/gemini-4-neon".into()),
                            skip_test: None,
                            start_now: true,
                            source: None,
                            attachments: Vec::new(),
                        },
                        None,
                    )
                    .await
                    .unwrap(),
            );
        }

        let testing_sid = engine
            .submit_report(
                &tasks[1].id,
                Status::Done,
                "开发完成",
                None,
                None,
                tasks[1].exec_session_id.as_deref(),
            )
            .await
            .unwrap()
            .task
            .test_session_id
            .unwrap();
        engine
            .store
            .mutate_task(&tasks[0].id, |rec| {
                rec.status = Status::Paused;
                rec.pause_reason = Some("开发暂停".into());
                Ok(())
            })
            .unwrap();
        engine
            .store
            .mutate_task(&tasks[1].id, |rec| {
                rec.status = Status::Paused;
                rec.phase = TaskPhase::Testing;
                rec.pause_reason = Some("测试暂停".into());
                Ok(())
            })
            .unwrap();
        engine
            .store
            .mutate_task(&tasks[2].id, |rec| {
                rec.status = Status::Paused;
                rec.phase = TaskPhase::Done;
                rec.pause_reason = Some("完成后暂停".into());
                Ok(())
            })
            .unwrap();
        bridge.delivered.lock().unwrap().clear();

        let result = engine.resume_all_paused(Some(&proj)).await.unwrap();

        assert!(result.ok);
        assert_eq!(result.resumed.len(), 3);
        assert!(result.failed.is_empty());
        for task in tasks.iter().take(2) {
            let updated = engine.load_task(&task.id).unwrap();
            assert_eq!(updated.status, Status::Running);
            assert!(updated.pause_reason.is_none());
        }
        assert_eq!(engine.load_task(&tasks[2].id).unwrap().status, Status::Done);
        assert_eq!(
            engine
                .load_task(&tasks[1].id)
                .unwrap()
                .test_session_id
                .as_deref(),
            Some(testing_sid.as_str())
        );
        let delivered = bridge.delivered.lock().unwrap();
        assert_eq!(delivered.len(), 2);
        assert!(delivered.iter().any(|req| req.session_id == testing_sid));
    }

    #[tokio::test]
    async fn state_snapshot_keeps_report_done_and_paused_untouched() {
        let (dir, _bridge, engine) = make_engine();
        let proj = dir.path().join("reopen-race-proj");
        std::fs::create_dir_all(&proj).unwrap();
        let proj_str = proj.to_string_lossy().to_string();
        let t = engine
            .create_task(
                CreateTaskInput {
                    title: Some("盘点任务".into()),
                    content: "检查磁盘".into(),
                    project: proj_str,
                    run_mode: None,
                    needs_review: None,
                    source: None,
                    start_now: true,
                    goal_id: None,
                    batch: None,
                    depends_on: Vec::new(),
                    model: None,
                    skip_test: Some(true),
                    attachments: Vec::new(),
                    skip_review: None,
                },
                None,
            )
            .await
            .unwrap();
        let exec_sid = t.exec_session_id.clone().unwrap();
        // The turn started first; task_report finishes the task inside that same turn.
        engine
            .record_session_event(&exec_sid, None, "turn/start", None, None)
            .await
            .unwrap();
        engine
            .submit_report(&t.id, Status::Done, "完成", None, None, Some(&exec_sid))
            .await
            .unwrap();
        let started = engine
            .store
            .get_turn_started_at(&exec_sid)
            .unwrap()
            .unwrap();
        engine
            .store
            .mutate_task(&t.id, |rec| {
                rec.updated_at = started + 1000;
                Ok(())
            })
            .unwrap();
        assert_eq!(
            engine.store.get_task(&t.id).unwrap().unwrap().status,
            Status::Done
        );
        let snap = engine.state_snapshot().await.unwrap();
        let after_report = snap.tasks.iter().find(|x| x.id == t.id).unwrap();
        assert_eq!(
            after_report.status,
            Status::Done,
            "/state must not reopen a task that reported done after this turn started"
        );

        // A manager pause stays paused across /state and even a newer tracked turn.
        engine
            .store
            .mutate_task(&t.id, |rec| {
                rec.mark_paused("等待用户确认是否恢复", PauseSource::Manager);
                Ok(())
            })
            .unwrap();
        engine.store.track_turn(&exec_sid).unwrap();
        let snap = engine.state_snapshot().await.unwrap();
        let after_pause = snap.tasks.iter().find(|x| x.id == t.id).unwrap();
        assert_eq!(after_pause.status, Status::Paused);
        assert_eq!(
            after_pause.pause_reason.as_deref(),
            Some("等待用户确认是否恢复")
        );
        assert_eq!(after_pause.pause_source, Some(PauseSource::Manager));
    }

    #[tokio::test]
    async fn manager_auto_pause_requires_reason_and_pause_source_is_attributed() {
        let (dir, _bridge, engine) = make_engine();
        let proj = dir.path().join("pause-source-proj");
        std::fs::create_dir_all(&proj).unwrap();
        let proj_str = proj.to_string_lossy().to_string();
        let input = |paused: bool, reason: Option<&str>| RefactorPlanInput {
            project: proj_str.clone(),
            upsert_tasks: vec![TaskUpsertInput {
                id: Some("pt1".into()),
                title: Some("审计任务".into()),
                content: Some("检查项目的暂停任务".into()),
                attachments: None,
                goal_id: None,
                batch: None,
                depends_on: None,
                run_mode: None,
                needs_review: None,
                paused: Some(paused),
                pause_reason: reason.map(ToString::to_string),
                model: None,
                skip_test: Some(true),
                ..Default::default()
            }],
            auto_start: Some(false),
            ..Default::default()
        };

        let err = engine
            .refactor_project_plan(input(true, None), None)
            .await
            .unwrap_err();
        assert_eq!(err.code, ErrorCode::InvalidInput);
        assert!(
            err.message.contains("pauseReason"),
            "unexpected error: {}",
            err.message
        );
        assert!(
            engine.store.get_task("pt1").unwrap().is_none(),
            "a rejected refactor must not create a task silently"
        );

        engine
            .refactor_project_plan(input(true, Some("等管理员确认后再继续审计")), None)
            .await
            .unwrap();
        let paused = engine.store.get_task("pt1").unwrap().unwrap();
        assert_eq!(paused.status, Status::Paused);
        assert_eq!(paused.pause_source, Some(PauseSource::Manager));
        assert_eq!(
            paused.pause_reason.as_deref(),
            Some("等管理员确认后再继续审计")
        );
        let json = serde_json::to_value(&paused).unwrap();
        assert_eq!(
            json.get("pauseSource").and_then(Value::as_str),
            Some("manager")
        );

        let resumed = engine
            .update_status("pt1", "resume", None)
            .await
            .unwrap()
            .task
            .unwrap();
        assert_ne!(resumed.status, Status::Paused);
        assert_eq!(resumed.pause_source, None);
        assert_eq!(resumed.pause_reason, None);

        let user_paused = engine
            .update_status("pt1", "pause", Some("手动暂停核实数据"))
            .await
            .unwrap()
            .task
            .unwrap();
        assert_eq!(user_paused.status, Status::Paused);
        assert_eq!(user_paused.pause_source, Some(PauseSource::User));
        assert_eq!(
            user_paused.pause_reason.as_deref(),
            Some("手动暂停核实数据")
        );
    }

    #[tokio::test]
    async fn manager_pause_on_existing_task_requires_reason_records_source_and_resume_clears() {
        let (dir, _bridge, engine) = make_engine();
        let proj = dir.path().join("pause-existing-proj");
        std::fs::create_dir_all(&proj).unwrap();
        let proj_str = proj.to_string_lossy().to_string();
        let input = |paused: Option<bool>, reason: Option<&str>| RefactorPlanInput {
            project: proj_str.clone(),
            upsert_tasks: vec![TaskUpsertInput {
                id: Some("pt-existing".into()),
                title: Some("既有任务".into()),
                content: Some("检查既有任务的暂停迁移".into()),
                attachments: None,
                goal_id: None,
                batch: None,
                depends_on: None,
                run_mode: None,
                needs_review: None,
                paused,
                pause_reason: reason.map(ToString::to_string),
                model: None,
                skip_test: Some(true),
                ..Default::default()
            }],
            auto_start: Some(false),
            ..Default::default()
        };

        engine
            .refactor_project_plan(input(Some(false), None), None)
            .await
            .unwrap();
        let created = engine.store.get_task("pt-existing").unwrap().unwrap();
        assert_eq!(created.status, Status::Queued);
        assert_eq!(created.pause_source, None);
        assert_eq!(created.pause_reason, None);

        // Blank reason must be rejected before any mutation touches the existing task.
        let err = engine
            .refactor_project_plan(input(Some(true), Some("   ")), None)
            .await
            .unwrap_err();
        assert_eq!(err.code, ErrorCode::InvalidInput);
        assert!(
            err.message.contains("pauseReason"),
            "unexpected error: {}",
            err.message
        );
        let after_err = engine.store.get_task("pt-existing").unwrap().unwrap();
        assert_eq!(after_err.status, Status::Queued);
        assert_eq!(after_err.pause_source, None);
        assert_eq!(after_err.pause_reason, None);

        engine
            .refactor_project_plan(
                input(Some(true), Some("等待管理员确认磁盘清理范围后再继续")),
                None,
            )
            .await
            .unwrap();
        let paused = engine.store.get_task("pt-existing").unwrap().unwrap();
        assert_eq!(paused.status, Status::Paused);
        assert_eq!(paused.pause_source, Some(PauseSource::Manager));
        assert_eq!(
            paused.pause_reason.as_deref(),
            Some("等待管理员确认磁盘清理范围后再继续")
        );

        // Re-pausing with a newer explanation refreshes both reason and source.
        engine
            .refactor_project_plan(input(Some(true), Some("改成等用户恢复原任务后继续")), None)
            .await
            .unwrap();
        let repaused = engine.store.get_task("pt-existing").unwrap().unwrap();
        assert_eq!(repaused.status, Status::Paused);
        assert_eq!(repaused.pause_source, Some(PauseSource::Manager));
        assert_eq!(
            repaused.pause_reason.as_deref(),
            Some("改成等用户恢复原任务后继续")
        );

        // Explicit manager resume clears the pause metadata.
        engine
            .refactor_project_plan(input(Some(false), None), None)
            .await
            .unwrap();
        let resumed = engine.store.get_task("pt-existing").unwrap().unwrap();
        assert_eq!(resumed.status, Status::Queued);
        assert_eq!(resumed.pause_source, None);
        assert_eq!(resumed.pause_reason, None);
    }

    #[tokio::test]
    async fn manager_upsert_paused_true_requires_reason_even_when_already_paused() {
        let (dir, _bridge, engine) = make_engine();
        let proj = dir.path().join("user-pause-keep-proj");
        std::fs::create_dir_all(&proj).unwrap();
        let proj_str = proj.to_string_lossy().to_string();
        let input = |paused: Option<bool>, reason: Option<&str>| RefactorPlanInput {
            project: proj_str.clone(),
            upsert_tasks: vec![TaskUpsertInput {
                id: Some("pt-user".into()),
                title: Some("人工暂停任务".into()),
                content: Some("验证主控无权把人工暂停改判为自动暂停".into()),
                attachments: None,
                goal_id: None,
                batch: None,
                depends_on: None,
                run_mode: None,
                needs_review: None,
                paused,
                pause_reason: reason.map(ToString::to_string),
                model: None,
                skip_test: Some(true),
                ..Default::default()
            }],
            auto_start: Some(false),
            ..Default::default()
        };

        engine
            .refactor_project_plan(input(Some(false), None), None)
            .await
            .unwrap();
        let paused = engine
            .update_status("pt-user", "pause", Some("手动暂停核实数据"))
            .await
            .unwrap()
            .task
            .unwrap();
        assert_eq!(paused.pause_source, Some(PauseSource::User));
        let paused_at = paused.paused_at.unwrap();

        // Re-listing an already paused task still demands an explicit reason, so a routine
        // refactor can never silently reclassify a human's own pause.
        let err = engine
            .refactor_project_plan(input(Some(true), None), None)
            .await
            .unwrap_err();
        assert_eq!(err.code, ErrorCode::InvalidInput);
        assert!(
            err.message.contains("pauseReason"),
            "unexpected: {}",
            err.message
        );
        let after = engine.store.get_task("pt-user").unwrap().unwrap();
        assert_eq!(after.status, Status::Paused);
        assert_eq!(after.pause_source, Some(PauseSource::User));
        assert_eq!(after.pause_reason.as_deref(), Some("手动暂停核实数据"));
        assert_eq!(after.paused_at, Some(paused_at));

        // With an explicit reason the manager's own pause decision is attributed to it.
        tokio::time::sleep(std::time::Duration::from_millis(5)).await;
        engine
            .refactor_project_plan(
                input(Some(true), Some("等用户确认磁盘清理范围后再继续")),
                None,
            )
            .await
            .unwrap();
        let reattributed = engine.store.get_task("pt-user").unwrap().unwrap();
        assert_eq!(reattributed.status, Status::Paused);
        assert_eq!(reattributed.pause_source, Some(PauseSource::Manager));
        assert_eq!(
            reattributed.pause_reason.as_deref(),
            Some("等用户确认磁盘清理范围后再继续")
        );
        assert!(reattributed.paused_at.unwrap() > paused_at);
    }

    #[tokio::test]
    async fn state_snapshot_only_heals_statuses_predating_the_active_turn() {
        let (dir, _bridge, engine) = make_engine();
        let proj = dir.path().join("heal-guard-proj");
        std::fs::create_dir_all(&proj).unwrap();
        let proj_str = proj.to_string_lossy().to_string();
        let t = engine
            .create_task(
                CreateTaskInput {
                    title: Some("陈旧状态自愈".into()),
                    content: "验证自愈只针对上一轮遗留状态".into(),
                    project: proj_str,
                    run_mode: None,
                    needs_review: None,
                    source: None,
                    start_now: true,
                    goal_id: None,
                    batch: None,
                    depends_on: Vec::new(),
                    model: None,
                    skip_test: Some(true),
                    attachments: Vec::new(),
                    skip_review: None,
                },
                None,
            )
            .await
            .unwrap();
        let exec_sid = t.exec_session_id.clone().unwrap();

        // 1. A Failed status left over from an earlier turn still heals on a fresh active turn.
        engine
            .store
            .mutate_task(&t.id, |rec| {
                rec.status = Status::Failed;
                Ok(())
            })
            .unwrap();
        engine
            .record_session_event(&exec_sid, None, "turn/start", None, None)
            .await
            .unwrap();
        let healed = engine
            .state_snapshot()
            .await
            .unwrap()
            .tasks
            .into_iter()
            .find(|x| x.id == t.id)
            .unwrap();
        assert_eq!(
            healed.status,
            Status::Running,
            "stale failed status must still heal once a fresh turn is active"
        );

        // 2. A Failed status produced inside the active turn must not be resurrected by /state.
        tokio::time::sleep(std::time::Duration::from_millis(5)).await;
        engine
            .store
            .mutate_task(&t.id, |rec| {
                rec.status = Status::Failed;
                Ok(())
            })
            .unwrap();
        let after = engine
            .state_snapshot()
            .await
            .unwrap()
            .tasks
            .into_iter()
            .find(|x| x.id == t.id)
            .unwrap();
        assert_eq!(
            after.status,
            Status::Failed,
            "/state must not reopen a failure recorded inside the active turn"
        );
    }

    #[tokio::test]
    async fn retry_all_failed_restarts_every_failed_task_in_project() {
        let (tmp, bridge, engine) = make_engine();
        let proj = tmp
            .path()
            .join("retry-all-proj")
            .to_string_lossy()
            .to_string();
        let other = tmp
            .path()
            .join("retry-other-proj")
            .to_string_lossy()
            .to_string();
        let mut tasks = Vec::new();
        for idx in 0..3 {
            tasks.push(
                engine
                    .create_task(
                        CreateTaskInput {
                            skip_review: None,
                            title: Some(format!("批量重试-{idx}")),
                            content: "内容".into(),
                            project: proj.clone(),
                            run_mode: Some(RunMode::Cwd),
                            needs_review: None,
                            goal_id: None,
                            batch: None,
                            depends_on: Vec::new(),
                            model: Some("agy-acp/gemini-4-neon".into()),
                            skip_test: None,
                            start_now: true,
                            source: None,
                            attachments: Vec::new(),
                        },
                        None,
                    )
                    .await
                    .unwrap(),
            );
        }
        let other_task = engine
            .create_task(
                CreateTaskInput {
                    skip_review: None,
                    title: Some("其他项目失败任务".into()),
                    content: "内容".into(),
                    project: other.clone(),
                    run_mode: Some(RunMode::Cwd),
                    needs_review: None,
                    goal_id: None,
                    batch: None,
                    depends_on: Vec::new(),
                    model: Some("agy-acp/gemini-4-neon".into()),
                    skip_test: None,
                    start_now: true,
                    source: None,
                    attachments: Vec::new(),
                },
                None,
            )
            .await
            .unwrap();
        engine
            .store
            .mutate_task(&tasks[0].id, |rec| {
                rec.status = Status::Failed;
                rec.auto_retries = 3;
                Ok(())
            })
            .unwrap();
        engine
            .store
            .mutate_task(&tasks[1].id, |rec| {
                rec.status = Status::Failed;
                rec.auto_retries = 2;
                Ok(())
            })
            .unwrap();
        engine
            .store
            .mutate_task(&other_task.id, |rec| {
                rec.status = Status::Failed;
                Ok(())
            })
            .unwrap();
        bridge.delivered.lock().unwrap().clear();

        let result = engine.retry_all_failed(Some(&proj)).await.unwrap();

        assert!(result.ok);
        assert_eq!(result.retried.len(), 2);
        assert!(result.failed.is_empty());
        for task in tasks.iter().take(2) {
            let updated = engine.load_task(&task.id).unwrap();
            assert_eq!(updated.status, Status::Running);
            assert_eq!(updated.auto_retries, 0);
        }
        assert_eq!(
            engine.load_task(&tasks[2].id).unwrap().status,
            Status::Running
        );
        assert_eq!(
            engine.load_task(&other_task.id).unwrap().status,
            Status::Failed
        );
        let delivered = bridge.delivered.lock().unwrap();
        assert_eq!(delivered.len(), 2);
    }

    fn test_image_attachment(hex: &str) -> TaskAttachment {
        TaskAttachment::Image {
            attachment: ImageAttachmentRef {
                attachment_id: format!("sha256:{hex}"),
                media_type: "image/png".into(),
                bytes: 1234,
                width: 640,
                height: 480,
                name: Some("shot.png".into()),
            },
            added_at: 10,
        }
    }

    fn test_file_attachment(hex: &str, name: &str) -> TaskAttachment {
        TaskAttachment::File {
            attachment: FileAttachmentRef {
                attachment_id: format!("sha256:{hex}"),
                name: name.into(),
                bytes: 4096,
            },
            added_at: 20,
        }
    }

    fn attach_create_input(
        project: &str,
        title: &str,
        content: &str,
        attachments: Vec<TaskAttachment>,
    ) -> CreateTaskInput {
        CreateTaskInput {
            title: Some(title.into()),
            content: content.into(),
            project: project.into(),
            attachments,
            run_mode: Some(RunMode::Cwd),
            needs_review: None,
            goal_id: None,
            batch: None,
            depends_on: Vec::new(),
            model: None,
            skip_test: Some(true),
            start_now: false,
            source: None,
            skip_review: None,
        }
    }

    #[tokio::test]
    async fn create_task_persists_deduped_attachments_and_attachment_ref_lookups() {
        let (tmp, _bridge, engine) = make_engine();
        let proj = tmp.path().join("attach-proj");
        let proj_str = proj.to_string_lossy().to_string();
        let image = test_image_attachment(&"a".repeat(64));
        let file = test_file_attachment(&"b".repeat(64), "clip.mp4");

        let created = engine
            .create_task(
                attach_create_input(
                    &proj_str,
                    "带附件",
                    "做一件事",
                    vec![image.clone(), file.clone(), image.clone()],
                ),
                None,
            )
            .await
            .unwrap();
        assert_eq!(created.attachments, vec![image.clone(), file.clone()]);
        let loaded = engine.load_task(&created.id).unwrap();
        assert_eq!(loaded.attachments.len(), 2);
        assert_eq!(
            engine
                .attachment_ref(&created.id, image.attachment_id())
                .unwrap(),
            Some(image.clone())
        );
        assert_eq!(
            engine
                .attachment_ref(&created.id, file.attachment_id())
                .unwrap(),
            Some(file.clone())
        );
        assert_eq!(
            engine
                .attachment_ref(&created.id, &format!("sha256:{}", "f".repeat(64)))
                .unwrap(),
            None
        );
        assert_eq!(
            engine
                .attachment_ref("missing-task", image.attachment_id())
                .unwrap(),
            None
        );

        let bad = TaskAttachment::File {
            attachment: FileAttachmentRef {
                attachment_id: "not-a-digest".into(),
                name: "x.bin".into(),
                bytes: 1,
            },
            added_at: 1,
        };
        let err = engine
            .create_task(
                attach_create_input(&proj_str, "坏附件", "不该创建", vec![bad]),
                None,
            )
            .await
            .unwrap_err();
        assert_eq!(err.code, ErrorCode::InvalidInput);
        assert_eq!(
            engine
                .list_tasks(Some(&proj_str), None, None)
                .unwrap()
                .len(),
            1
        );
    }

    fn attach_upsert(
        id: Option<&str>,
        attachments: Option<Vec<TaskAttachment>>,
    ) -> TaskUpsertInput {
        TaskUpsertInput {
            id: id.map(str::to_string),
            title: None,
            content: None,
            attachments,
            goal_id: None,
            batch: None,
            depends_on: None,
            run_mode: None,
            needs_review: None,
            paused: None,
            pause_reason: None,
            model: None,
            skip_test: None,
            priority: None,
            order: None,
        }
    }

    #[tokio::test]
    async fn refactor_upsert_replaces_or_keeps_and_merge_unions_attachments() {
        let (tmp, _bridge, engine) = make_engine();
        let proj = tmp.path().join("attach-refactor");
        std::fs::create_dir_all(&proj).unwrap();
        let proj_str = proj.to_string_lossy().to_string();
        let a = test_image_attachment(&"a".repeat(64));
        let b = test_file_attachment(&"b".repeat(64), "one.mp4");
        let c = test_file_attachment(&"c".repeat(64), "two.webm");

        let t1 = engine
            .create_task(
                attach_create_input(&proj_str, "T1", "任务一", vec![a.clone()]),
                None,
            )
            .await
            .unwrap();
        let t2 = engine
            .create_task(
                attach_create_input(&proj_str, "T2", "任务二", vec![b.clone(), a.clone()]),
                None,
            )
            .await
            .unwrap();

        // upsert provides attachments -> replaces; new task in upsert also carries attachments
        let mut new_task = attach_upsert(Some("t-new"), Some(vec![c.clone(), c.clone()]));
        new_task.title = Some("T3".into());
        new_task.content = Some("任务三".into());
        let res = engine
            .refactor_project_plan(
                RefactorPlanInput {
                    review_summary: None,
                    split_tasks: Vec::new(),
                    project: proj_str.clone(),
                    upsert_tasks: vec![
                        attach_upsert(Some(&t1.id), Some(vec![a.clone(), c.clone(), c.clone()])),
                        new_task,
                    ],
                    auto_start: Some(false),
                    ..Default::default()
                },
                None,
            )
            .await
            .unwrap();
        let t1_after = res.tasks.iter().find(|t| t.id == t1.id).unwrap();
        assert_eq!(t1_after.attachments, vec![a.clone(), c.clone()]);
        let t_new = res.tasks.iter().find(|t| t.id == "t-new").unwrap();
        assert_eq!(t_new.attachments, vec![c.clone()]);

        // upsert omits attachments (None) -> keeps existing attachments
        let mut keep = attach_upsert(Some(&t1.id), None);
        keep.batch = Some("B2".into());
        let res2 = engine
            .refactor_project_plan(
                RefactorPlanInput {
                    review_summary: None,
                    split_tasks: Vec::new(),
                    project: proj_str.clone(),
                    upsert_tasks: vec![keep],
                    auto_start: Some(false),
                    ..Default::default()
                },
                None,
            )
            .await
            .unwrap();
        assert_eq!(
            res2.tasks
                .iter()
                .find(|t| t.id == t1.id)
                .unwrap()
                .attachments,
            vec![a.clone(), c.clone()]
        );

        // invalid attachments in an upsert are rejected before anything is persisted
        let bad_ref = TaskAttachment::File {
            attachment: FileAttachmentRef {
                attachment_id: "bad-id".into(),
                name: "x.bin".into(),
                bytes: 1,
            },
            added_at: 1,
        };
        let mut bad_upsert = attach_upsert(Some(&t1.id), Some(vec![bad_ref]));
        bad_upsert.title = Some("应被拒绝".into());
        let err = engine
            .refactor_project_plan(
                RefactorPlanInput {
                    review_summary: None,
                    split_tasks: Vec::new(),
                    project: proj_str.clone(),
                    upsert_tasks: vec![bad_upsert],
                    auto_start: Some(false),
                    ..Default::default()
                },
                None,
            )
            .await
            .unwrap_err();
        assert_eq!(err.code, ErrorCode::InvalidInput);
        let reloaded = engine.load_task(&t1.id).unwrap();
        assert_eq!(reloaded.title, "T1");
        assert_eq!(reloaded.attachments, vec![a.clone(), c.clone()]);

        // merge t2 into t1 -> union preserving target order and dedup by attachmentId
        let res3 = engine
            .refactor_project_plan(
                RefactorPlanInput {
                    review_summary: None,
                    split_tasks: Vec::new(),
                    project: proj_str.clone(),
                    merge_tasks: vec![TaskMergeInput {
                        target_task_id: t1.id.clone(),
                        merge_from_task_ids: vec![t2.id.clone()],
                        title: None,
                        content: None,
                    }],
                    auto_start: Some(false),
                    ..Default::default()
                },
                None,
            )
            .await
            .unwrap();
        let merged = res3.tasks.iter().find(|t| t.id == t1.id).unwrap();
        assert_eq!(merged.attachments, vec![a.clone(), c.clone(), b.clone()]);
        assert!(engine.load_task(&t2.id).is_err());
    }

    #[tokio::test]
    async fn rpc_task_attachment_ref_returns_owned_attachment_or_null() {
        let (tmp, _bridge, engine) = make_engine();
        let proj = tmp.path().join("attach-rpc");
        let proj_str = proj.to_string_lossy().to_string();
        let image = test_image_attachment(&"d".repeat(64));
        let created = engine
            .create_task(
                attach_create_input(&proj_str, "RPC", "查附件", vec![image.clone()]),
                None,
            )
            .await
            .unwrap();

        let found = crate::rpc::dispatch_rpc(
            &engine,
            "task.attachment_ref",
            serde_json::json!({ "taskId": created.id, "attachmentId": image.attachment_id() }),
        )
        .await
        .unwrap();
        assert_eq!(found["attachment"]["kind"], "image");
        assert_eq!(
            found["attachment"]["attachment"]["attachmentId"],
            image.attachment_id()
        );

        let alias_lookup = crate::rpc::dispatch_rpc(
            &engine,
            "task.attachment_ref",
            serde_json::json!({ "taskId": created.id, "id": image.attachment_id() }),
        )
        .await
        .unwrap();
        assert_eq!(alias_lookup["attachment"]["kind"], "image");

        let missing = crate::rpc::dispatch_rpc(
            &engine,
            "task.attachment_ref",
            serde_json::json!({ "taskId": created.id, "attachmentId": format!("sha256:{}", "e".repeat(64)) }),
        )
        .await
        .unwrap();
        assert!(missing["attachment"].is_null());
    }

    #[tokio::test]
    async fn retry_rotates_session_when_directory_missing_or_thought_signature_400() {
        assert!(TaskManagerEngine::is_unrecoverable_session_error(
            "UNKNOWN: working-directory: directory does not exist: \"/tmp/gone\""
        ));
        assert!(TaskManagerEngine::is_unrecoverable_session_error(
            "INVALID_REQUEST: 400 Function call is missing a thought_signature in functionCall parts"
        ));
        assert!(!TaskManagerEngine::is_unrecoverable_session_error(
            "RATE_LIMIT: 429"
        ));

        let (tmp, _bridge, engine) = make_engine();
        let proj = tmp.path().join("recover-proj");
        std::fs::create_dir_all(&proj).unwrap();
        let proj_str = proj.to_string_lossy().to_string();
        let created = engine
            .create_task(
                CreateTaskInput {
                    skip_review: None,
                    title: Some("缺失目录与坏会话恢复".into()),
                    content: "执行并回报".into(),
                    project: proj_str.clone(),
                    run_mode: Some(RunMode::Cwd),
                    needs_review: None,
                    goal_id: None,
                    batch: None,
                    depends_on: Vec::new(),
                    model: Some("agy-acp/gemini-4-neon".into()),
                    skip_test: None,
                    start_now: true,
                    source: None,
                    attachments: Vec::new(),
                },
                None,
            )
            .await
            .unwrap();
        let sid1 = created.exec_session_id.clone().unwrap();

        // 1. Simulate missing directory -> retry must rotate session and restore valid directory
        engine
            .store
            .mutate_task(&created.id, |t| {
                t.status = Status::Failed;
                t.directory = tmp.path().join("deleted-wt").to_string_lossy().to_string();
                Ok(())
            })
            .unwrap();
        let retried1 = engine
            .update_status(&created.id, "retry", None)
            .await
            .unwrap();
        let t1 = retried1.task.unwrap();
        assert_eq!(t1.status, Status::Running);
        assert_eq!(t1.directory, proj_str);
        let sid2 = t1.exec_session_id.clone().unwrap();
        assert_ne!(
            sid2, sid1,
            "must rotate away from session bound to deleted directory"
        );

        // 2. Simulate Gemini thought_signature 400 -> retry must rotate to fresh session
        engine
            .store
            .mutate_task(&created.id, |t| {
                t.status = Status::Failed;
                t.push_report(TaskReport {
                    text: "INVALID_REQUEST: 400 Function call is missing a thought_signature"
                        .into(),
                    at: now_ms(),
                    evidence: None,
                    status: Some("failed".into()),
                });
                Ok(())
            })
            .unwrap();
        let retried2 = engine
            .update_status(&created.id, "retry", None)
            .await
            .unwrap();
        let t2 = retried2.task.unwrap();
        assert_eq!(t2.status, Status::Running);
        assert_ne!(t2.exec_session_id.as_deref(), Some(sid2.as_str()));
    }

    fn task_upsert(id: &str, title: &str, content: &str, goal_id: Option<&str>) -> TaskUpsertInput {
        TaskUpsertInput {
            id: Some(id.into()),
            title: Some(title.into()),
            content: Some(content.into()),
            goal_id: goal_id.map(str::to_string),
            ..Default::default()
        }
    }

    fn goal_upsert(id: &str, order: i32) -> GoalUpsertInput {
        GoalUpsertInput {
            id: id.into(),
            title: id.into(),
            description: None,
            batch: None,
            depends_on: None,
            finalized: Some(true),
            paused: None,
            pause_reason: None,
            order: Some(order),
        }
    }

    #[tokio::test]
    async fn refactor_split_tasks_rewires_downstream_and_inherits_metadata() {
        let (tmp, _bridge, engine) = make_engine();
        let proj = tmp.path().join("split-proj");
        std::fs::create_dir_all(&proj).unwrap();
        let proj_str = proj.to_string_lossy().to_string();

        let mut src_task = task_upsert("src", "大任务", "跨模块改造", Some("g1"));
        src_task.batch = Some("B1".into());
        src_task.model = Some("sensenova/deepseek-flash".into());
        src_task.skip_test = Some(true);
        src_task.priority = Some(crate::models::Priority::P1);
        let mut down_task = task_upsert("down", "下游", "验收", Some("g1"));
        down_task.depends_on = Some(vec!["src".into()]);
        engine
            .refactor_project_plan(
                RefactorPlanInput {
                    project: proj_str.clone(),
                    upsert_goals: vec![goal_upsert("g1", 1)],
                    upsert_tasks: vec![src_task, down_task],
                    auto_start: Some(false),
                    ..Default::default()
                },
                None,
            )
            .await
            .unwrap();

        let mut s2_in = task_upsert("s2", "界面", "补 UI", None);
        s2_in.depends_on = Some(vec!["s1".into()]);
        let split = engine
            .refactor_project_plan(
                RefactorPlanInput {
                    project: proj_str.clone(),
                    split_tasks: vec![TaskSplitInput {
                        task_id: "src".into(),
                        into: vec![task_upsert("s1", "接入", "实现接口", None), s2_in],
                        link_downstream: None,
                    }],
                    auto_start: Some(false),
                    ..Default::default()
                },
                None,
            )
            .await
            .unwrap();
        assert!(!split.tasks.iter().any(|t| t.id == "src"), "source removed");
        assert!(split.removed_task_ids.contains(&"src".to_string()));
        let s1 = split.tasks.iter().find(|t| t.id == "s1").unwrap();
        assert_eq!(s1.goal_id.as_deref(), Some("g1"));
        assert_eq!(s1.batch.as_deref(), Some("B1"));
        assert!(s1.skip_test);
        assert_eq!(s1.model.as_deref(), Some("sensenova/deepseek-flash"));
        assert_eq!(s1.priority, Some(crate::models::Priority::P1));
        assert_eq!(s1.status, Status::Queued);
        let s2 = split.tasks.iter().find(|t| t.id == "s2").unwrap();
        assert_eq!(s2.depends_on, vec!["s1".to_string()]);
        assert_eq!(s2.goal_id.as_deref(), Some("g1"));
        let down = split.tasks.iter().find(|t| t.id == "down").unwrap();
        let mut deps = down.depends_on.clone();
        deps.sort();
        assert_eq!(deps, vec!["s1".to_string(), "s2".to_string()]);
        let audits = engine.store.list_decision_audits(50).unwrap();
        assert!(audits.iter().any(|a| a.action == "structure-split"));
    }

    #[tokio::test]
    async fn refactor_split_link_downstream_any_uses_first_child_and_rejects_started() {
        let (tmp, _bridge, engine) = make_engine();
        let proj = tmp.path().join("split-any-proj");
        std::fs::create_dir_all(&proj).unwrap();
        let proj_str = proj.to_string_lossy().to_string();
        let mut down_task = task_upsert("down", "下游", "验收", Some("g1"));
        down_task.depends_on = Some(vec!["src".into()]);
        engine
            .refactor_project_plan(
                RefactorPlanInput {
                    project: proj_str.clone(),
                    upsert_goals: vec![goal_upsert("g1", 1)],
                    upsert_tasks: vec![
                        task_upsert("src", "大任务", "拆分我", Some("g1")),
                        down_task,
                    ],
                    auto_start: Some(false),
                    ..Default::default()
                },
                None,
            )
            .await
            .unwrap();
        let split = engine
            .refactor_project_plan(
                RefactorPlanInput {
                    project: proj_str.clone(),
                    split_tasks: vec![TaskSplitInput {
                        task_id: "src".into(),
                        into: vec![
                            task_upsert("a1", "A1", "部分一", None),
                            task_upsert("a2", "A2", "部分二", None),
                        ],
                        link_downstream: Some("any".into()),
                    }],
                    auto_start: Some(false),
                    ..Default::default()
                },
                None,
            )
            .await
            .unwrap();
        let down = split.tasks.iter().find(|t| t.id == "down").unwrap();
        assert_eq!(down.depends_on, vec!["a1".to_string()]);

        // 拆分已开始任务 → 整批拒绝
        let err = engine
            .refactor_project_plan(
                RefactorPlanInput {
                    project: proj_str.clone(),
                    upsert_tasks: vec![task_upsert("run-src", "运行中", "不能拆", Some("g1"))],
                    auto_start: Some(false),
                    ..Default::default()
                },
                None,
            )
            .await
            .unwrap();
        let run_src = err.tasks.iter().find(|t| t.id == "run-src").unwrap();
        engine.start_execution(&run_src.id, None).await.unwrap();
        let split_err = engine
            .refactor_project_plan(
                RefactorPlanInput {
                    project: proj_str.clone(),
                    split_tasks: vec![TaskSplitInput {
                        task_id: "run-src".into(),
                        into: vec![task_upsert("x1", "X1", "子一", None)],
                        link_downstream: None,
                    }],
                    auto_start: Some(false),
                    ..Default::default()
                },
                None,
            )
            .await
            .unwrap_err();
        assert_eq!(split_err.code, ErrorCode::TaskRunning);
    }

    #[tokio::test]
    async fn refactor_merge_unions_deps_inherits_metadata_and_rejects_started() {
        let (tmp, _bridge, engine) = make_engine();
        let proj = tmp.path().join("merge-proj");
        std::fs::create_dir_all(&proj).unwrap();
        let proj_str = proj.to_string_lossy().to_string();
        let mut src = task_upsert("t-src", "源任务", "重叠内容", Some("g1"));
        src.batch = Some("B9".into());
        src.model = Some("sensenova/deepseek-flash".into());
        src.skip_test = Some(true);
        src.depends_on = Some(vec!["up2".into()]);
        let mut target = task_upsert("t-target", "目标任务", "主内容", None);
        target.depends_on = Some(vec!["up1".into()]);
        let mut down = task_upsert("t-down", "下游", "依赖源任务", Some("g1"));
        down.depends_on = Some(vec!["t-src".into()]);
        engine
            .refactor_project_plan(
                RefactorPlanInput {
                    project: proj_str.clone(),
                    upsert_goals: vec![goal_upsert("g1", 1)],
                    upsert_tasks: vec![
                        task_upsert("up1", "前置一", "up1", Some("g1")),
                        task_upsert("up2", "前置二", "up2", Some("g1")),
                        src,
                        target,
                        down,
                    ],
                    auto_start: Some(false),
                    ..Default::default()
                },
                None,
            )
            .await
            .unwrap();
        let merged = engine
            .refactor_project_plan(
                RefactorPlanInput {
                    project: proj_str.clone(),
                    merge_tasks: vec![TaskMergeInput {
                        target_task_id: "t-target".into(),
                        merge_from_task_ids: vec!["t-src".into()],
                        title: None,
                        content: None,
                    }],
                    auto_start: Some(false),
                    ..Default::default()
                },
                None,
            )
            .await
            .unwrap();
        assert_eq!(merged.merged_count, 1);
        let tgt = merged.tasks.iter().find(|t| t.id == "t-target").unwrap();
        let mut deps = tgt.depends_on.clone();
        deps.sort();
        assert_eq!(
            deps,
            vec!["up1".to_string(), "up2".to_string()],
            "deps union target+sources"
        );
        assert_eq!(tgt.goal_id.as_deref(), Some("g1"), "goal inherited");
        assert_eq!(tgt.batch.as_deref(), Some("B9"), "batch inherited");
        assert_eq!(tgt.model.as_deref(), Some("sensenova/deepseek-flash"));
        assert!(tgt.skip_test);
        assert!(tgt.content.contains("合并自 t-src"));
        let down_t = merged.tasks.iter().find(|t| t.id == "t-down").unwrap();
        assert_eq!(down_t.depends_on, vec!["t-target".to_string()]);

        // running 目标拒绝合并
        engine.start_execution("t-target", None).await.unwrap();
        let err = engine
            .refactor_project_plan(
                RefactorPlanInput {
                    project: proj_str.clone(),
                    upsert_tasks: vec![task_upsert("t-late", "后来的", "合并给我", Some("g1"))],
                    auto_start: Some(false),
                    ..Default::default()
                },
                None,
            )
            .await
            .unwrap();
        assert!(err.tasks.iter().any(|t| t.id == "t-late"));
        let err = engine
            .refactor_project_plan(
                RefactorPlanInput {
                    project: proj_str.clone(),
                    merge_tasks: vec![TaskMergeInput {
                        target_task_id: "t-target".into(),
                        merge_from_task_ids: vec!["t-late".into()],
                        title: None,
                        content: None,
                    }],
                    auto_start: Some(false),
                    ..Default::default()
                },
                None,
            )
            .await
            .unwrap_err();
        assert_eq!(err.code, ErrorCode::TaskRunning);
    }

    #[tokio::test]
    async fn refactor_remove_guards_dependencies_started_and_nonempty_goals() {
        let (tmp, _bridge, engine) = make_engine();
        let proj = tmp.path().join("remove-guards");
        std::fs::create_dir_all(&proj).unwrap();
        let proj_str = proj.to_string_lossy().to_string();
        let mut b = task_upsert("b", "依赖 a", "b", Some("g1"));
        b.depends_on = Some(vec!["a".into()]);
        let seed = engine
            .refactor_project_plan(
                RefactorPlanInput {
                    project: proj_str.clone(),
                    upsert_goals: vec![goal_upsert("g1", 1), goal_upsert("g2", 2)],
                    upsert_tasks: vec![
                        task_upsert("a", "被依赖", "a", Some("g1")),
                        b,
                        task_upsert("done1", "已完成", "done", Some("g2")),
                    ],
                    auto_start: Some(false),
                    ..Default::default()
                },
                None,
            )
            .await
            .unwrap();
        assert!(seed.tasks.iter().any(|t| t.id == "done1"));
        engine
            .store
            .mutate_task("done1", |t| {
                t.status = Status::Done;
                Ok(())
            })
            .unwrap();

        // 有依赖者 → 拒绝并列出依赖者
        let err = engine
            .refactor_project_plan(
                RefactorPlanInput {
                    project: proj_str.clone(),
                    remove_task_ids: vec!["a".into()],
                    auto_start: Some(false),
                    ..Default::default()
                },
                None,
            )
            .await
            .unwrap_err();
        assert_eq!(err.code, ErrorCode::InvalidInput);
        assert!(
            err.message.contains("b"),
            "error lists dependents: {}",
            err.message
        );

        // 同批删除 a 与 b → 允许
        engine
            .refactor_project_plan(
                RefactorPlanInput {
                    project: proj_str.clone(),
                    remove_task_ids: vec!["a".into(), "b".into()],
                    auto_start: Some(false),
                    ..Default::default()
                },
                None,
            )
            .await
            .unwrap();

        // done 任务拒绝删除
        let err = engine
            .refactor_project_plan(
                RefactorPlanInput {
                    project: proj_str.clone(),
                    remove_task_ids: vec!["done1".into()],
                    auto_start: Some(false),
                    ..Default::default()
                },
                None,
            )
            .await
            .unwrap_err();
        assert_eq!(err.code, ErrorCode::TaskRunning);

        // 非空目标拒绝 removeGoalIds
        engine
            .refactor_project_plan(
                RefactorPlanInput {
                    project: proj_str.clone(),
                    upsert_goals: vec![goal_upsert("g1", 1)],
                    upsert_tasks: vec![task_upsert("c", "仍在 g1", "c", Some("g1"))],
                    auto_start: Some(false),
                    ..Default::default()
                },
                None,
            )
            .await
            .unwrap();
        let err = engine
            .refactor_project_plan(
                RefactorPlanInput {
                    project: proj_str.clone(),
                    remove_goal_ids: vec!["g1".into()],
                    auto_start: Some(false),
                    ..Default::default()
                },
                None,
            )
            .await
            .unwrap_err();
        assert_eq!(err.code, ErrorCode::InvalidInput);
        assert!(
            err.message.contains("g1") && err.message.contains("非空"),
            "{}",
            err.message
        );

        // 同批迁出任务到 g2 后可删除 g1
        let mut move_c = task_upsert("c", "迁到 g2", "c", Some("g2"));
        move_c.goal_id = Some("g2".into());
        let moved = engine
            .refactor_project_plan(
                RefactorPlanInput {
                    project: proj_str.clone(),
                    remove_goal_ids: vec!["g1".into()],
                    upsert_tasks: vec![move_c],
                    auto_start: Some(false),
                    ..Default::default()
                },
                None,
            )
            .await
            .unwrap();
        assert!(!moved.graph.goals.iter().any(|g| g.id == "g1"));
        assert_eq!(
            moved
                .tasks
                .iter()
                .find(|t| t.id == "c")
                .unwrap()
                .goal_id
                .as_deref(),
            Some("g2")
        );
    }

    #[tokio::test]
    async fn refactor_started_field_guards_and_paused_semantics() {
        let (tmp, _bridge, engine) = make_engine();
        let proj = tmp.path().join("guard-proj");
        std::fs::create_dir_all(&proj).unwrap();
        let proj_str = proj.to_string_lossy().to_string();
        engine
            .refactor_project_plan(
                RefactorPlanInput {
                    project: proj_str.clone(),
                    upsert_goals: vec![goal_upsert("g1", 1)],
                    upsert_tasks: vec![
                        task_upsert("run", "运行中", "run", Some("g1")),
                        task_upsert("q", "排队", "q", Some("g1")),
                    ],
                    auto_start: Some(false),
                    ..Default::default()
                },
                None,
            )
            .await
            .unwrap();
        engine.start_execution("run", None).await.unwrap();

        // running 任务 dependsOn 变化 → 拒绝
        let mut dep_change = TaskUpsertInput {
            id: Some("run".into()),
            depends_on: Some(vec!["q".into()]),
            ..Default::default()
        };
        let err = engine
            .refactor_project_plan(
                RefactorPlanInput {
                    project: proj_str.clone(),
                    upsert_tasks: vec![dep_change.clone()],
                    auto_start: Some(false),
                    ..Default::default()
                },
                None,
            )
            .await
            .unwrap_err();
        assert!(err.message.contains("dependsOn"), "{}", err.message);

        // running 任务 goalId 变化 → 拒绝
        dep_change.depends_on = None;
        dep_change.goal_id = Some("g1".into()); // same value -> allowed (no-op)
        engine
            .refactor_project_plan(
                RefactorPlanInput {
                    project: proj_str.clone(),
                    upsert_tasks: vec![dep_change.clone()],
                    auto_start: Some(false),
                    ..Default::default()
                },
                None,
            )
            .await
            .unwrap();
        // running 任务 pause → 拒绝（带上合法 pauseReason 以命中未开始任务守卫）
        let err = engine
            .refactor_project_plan(
                RefactorPlanInput {
                    project: proj_str.clone(),
                    upsert_tasks: vec![TaskUpsertInput {
                        id: Some("run".into()),
                        paused: Some(true),
                        pause_reason: Some("等待人工审视后再继续".into()),
                        ..Default::default()
                    }],
                    auto_start: Some(false),
                    ..Default::default()
                },
                None,
            )
            .await
            .unwrap_err();
        assert!(err.message.contains("paused"), "{}", err.message);

        // queued 任务带 pauseReason 暂停 → paused，恢复 → queued
        let paused = engine
            .refactor_project_plan(
                RefactorPlanInput {
                    project: proj_str.clone(),
                    upsert_tasks: vec![TaskUpsertInput {
                        id: Some("q".into()),
                        paused: Some(true),
                        pause_reason: Some("结构审视暂缓等待确认".into()),
                        ..Default::default()
                    }],
                    auto_start: Some(false),
                    ..Default::default()
                },
                None,
            )
            .await
            .unwrap();
        let q = paused.tasks.iter().find(|t| t.id == "q").unwrap();
        assert_eq!(q.status, Status::Paused);
        assert!(q.pause_reason.is_some());
        let resumed = engine
            .refactor_project_plan(
                RefactorPlanInput {
                    project: proj_str.clone(),
                    upsert_tasks: vec![TaskUpsertInput {
                        id: Some("q".into()),
                        paused: Some(false),
                        ..Default::default()
                    }],
                    auto_start: Some(false),
                    ..Default::default()
                },
                None,
            )
            .await
            .unwrap();
        let q = resumed.tasks.iter().find(|t| t.id == "q").unwrap();
        assert_eq!(q.status, Status::Queued);
        assert!(q.pause_reason.is_none());

        // 有执行会话的 paused 任务恢复必须走 task_start
        engine
            .store
            .mutate_task("q", |t| {
                t.status = Status::Paused;
                t.exec_session_id = Some("sid-old".into());
                Ok(())
            })
            .unwrap();
        let err = engine
            .refactor_project_plan(
                RefactorPlanInput {
                    project: proj_str.clone(),
                    upsert_tasks: vec![TaskUpsertInput {
                        id: Some("q".into()),
                        paused: Some(false),
                        ..Default::default()
                    }],
                    auto_start: Some(false),
                    ..Default::default()
                },
                None,
            )
            .await
            .unwrap_err();
        assert!(err.message.contains("task_start"), "{}", err.message);
    }

    #[tokio::test]
    async fn refactor_review_summary_records_last_review_clears_hold_and_releases_expired() {
        let (tmp, bridge, engine) = make_engine();
        let proj = tmp.path().join("review-proj");
        init_git_repo(&proj).await;
        let proj_str = proj.to_string_lossy().to_string();

        // 派单建任务 → 进入「先审视、后启动」hold
        let dispatched = engine
            .dispatch_to_project(
                DispatchProjectInput {
                    project: proj_str.clone(),
                    text: "实现新功能 X".into(),
                    title: Some("新功能 X".into()),
                    source: None,
                    run_mode: None,
                    needs_review: None,
                    attachments: Vec::new(),
                    dispatch_id: None,
                },
                None,
            )
            .await
            .unwrap();
        let task_id = dispatched.task.id.clone();
        let hold = dispatched.task.structure_review.clone().unwrap();
        assert!(hold.pending, "new dispatched task starts under review hold");

        // 管理器建目标并绑定任务，但还没传 reviewSummary → hold 挡住自动启动
        let staged = engine
            .refactor_project_plan(
                RefactorPlanInput {
                    project: proj_str.clone(),
                    upsert_goals: vec![goal_upsert("g-new", 1)],
                    upsert_tasks: vec![TaskUpsertInput {
                        id: Some(task_id.clone()),
                        goal_id: Some("g-new".into()),
                        ..Default::default()
                    }],
                    auto_start: Some(true),
                    ..Default::default()
                },
                None,
            )
            .await
            .unwrap();
        assert!(
            staged.auto_started.is_empty(),
            "held task must not auto-start before structure review"
        );
        assert_eq!(
            staged
                .tasks
                .iter()
                .find(|t| t.id == task_id)
                .unwrap()
                .status,
            Status::Queued
        );
        assert!(staged.diagnostics.as_ref().unwrap().pending_review_count >= 1);

        // 传 reviewSummary → 清 pending、写 lastStructureReview、立刻自动启动
        bridge.delivered.lock().unwrap().clear();
        let reviewed = engine
            .refactor_project_plan(
                RefactorPlanInput {
                    project: proj_str.clone(),
                    review_summary: Some("C1–C9 审视：无需拆分，绑定 g-new 后直接启动".into()),
                    auto_start: Some(true),
                    ..Default::default()
                },
                None,
            )
            .await
            .unwrap();
        let started = reviewed.tasks.iter().find(|t| t.id == task_id).unwrap();
        assert_eq!(
            started.status,
            Status::Running,
            "review releases the hold and starts the task"
        );
        assert!(reviewed.auto_started.contains(&task_id));
        let last = reviewed.graph.last_structure_review.clone().unwrap();
        assert!(last.summary.contains("C1–C9"));
        assert_eq!(last.cleared_review_count, 1);
        assert_eq!(
            reviewed.review_summary.as_deref(),
            Some(last.summary.as_str())
        );
        assert!(
            !started
                .structure_review
                .as_ref()
                .map(|h| h.pending)
                .unwrap_or(false)
        );
        let audits = engine.store.list_decision_audits(50).unwrap();
        assert!(audits.iter().any(|a| a.action == "structure-review"));

        // 超长 reviewSummary 被拒绝
        let too_long = "x".repeat(structure::MAX_REVIEW_SUMMARY_CHARS + 1);
        let err = engine
            .refactor_project_plan(
                RefactorPlanInput {
                    project: proj_str.clone(),
                    review_summary: Some(too_long),
                    auto_start: Some(false),
                    ..Default::default()
                },
                None,
            )
            .await
            .unwrap_err();
        assert_eq!(err.code, ErrorCode::InvalidInput);

        // hold 到期自动放行（不等人）
        let dispatched2 = engine
            .dispatch_to_project(
                DispatchProjectInput {
                    project: proj_str.clone(),
                    text: "第二个新任务".into(),
                    title: Some("新功能 Y".into()),
                    source: None,
                    run_mode: None,
                    needs_review: None,
                    attachments: Vec::new(),
                    dispatch_id: None,
                },
                None,
            )
            .await
            .unwrap();
        let task2 = dispatched2.task.id.clone();
        engine
            .store
            .mutate_task(&task2, |t| {
                if let Some(hold) = t.structure_review.as_mut() {
                    hold.since = now_ms() - structure::STRUCTURE_REVIEW_HOLD_MS - 1_000;
                }
                Ok(())
            })
            .unwrap();
        let expired = engine
            .refactor_project_plan(
                RefactorPlanInput {
                    project: proj_str.clone(),
                    upsert_goals: vec![goal_upsert("g-new", 1)],
                    upsert_tasks: vec![TaskUpsertInput {
                        id: Some(task2.clone()),
                        goal_id: Some("g-new".into()),
                        ..Default::default()
                    }],
                    auto_start: Some(true),
                    ..Default::default()
                },
                None,
            )
            .await
            .unwrap();
        let t2 = expired.tasks.iter().find(|t| t.id == task2).unwrap();
        assert_eq!(
            t2.status,
            Status::Running,
            "expired hold releases automatically"
        );
        assert!(!t2.structure_review.as_ref().unwrap().pending);
    }

    #[tokio::test]
    async fn reconcile_nudges_structure_opportunity_once_and_dedupes() {
        let (tmp, bridge, engine) = make_engine();
        let proj = tmp.path().join("nudge-proj");
        std::fs::create_dir_all(&proj).unwrap();
        let proj_str = proj.to_string_lossy().to_string();
        engine
            .dispatch_to_project(
                DispatchProjectInput {
                    project: proj_str.clone(),
                    text: "等待审视的任务".into(),
                    title: Some("待审视".into()),
                    source: None,
                    run_mode: None,
                    needs_review: None,
                    attachments: Vec::new(),
                    dispatch_id: None,
                },
                None,
            )
            .await
            .unwrap();
        bridge.delivered.lock().unwrap().clear();
        let r1 = engine.reconcile(Some(60_000), None).await.unwrap();
        assert_eq!(r1.structure_nudged, 1);
        let msgs = bridge.delivered.lock().unwrap().clone();
        assert_eq!(msgs.len(), 1);
        assert!(msgs[0].text.contains("结构审视提醒"));
        assert!(msgs[0].text.contains("C1"));
        assert!(msgs[0].text.contains("结构诊断"));
        let r2 = engine.reconcile(Some(60_000), None).await.unwrap();
        assert_eq!(r2.structure_nudged, 0);
        assert_eq!(
            bridge.delivered.lock().unwrap().len(),
            1,
            "deduped on repeat"
        );
    }

    fn make_alert_engine()
    -> (TempDir, Arc<MockBridge>, TaskManagerEngine, Arc<crate::notifier::RecordingRunner>) {
        let (tmp, bridge, engine) = make_engine();
        let rec = Arc::new(crate::notifier::RecordingRunner::default());
        engine.set_command_runner(rec.clone());
        engine.notifier().set_desktop_env(Some(crate::notifier::DesktopEnv {
            wayland_display: "wayland-1".into(),
            display: ":0".into(),
            niri_socket: Some("/run/user/1000/niri.wayland-1.123.sock".into()),
        }));
        engine.notifier().set_dnd_for_test(false, now_ms());
        (tmp, bridge, engine, rec)
    }

    fn create_input(project: &Path, title: &str) -> CreateTaskInput {
        CreateTaskInput {
            title: Some(title.into()),
            content: "x".into(),
            project: project.to_string_lossy().to_string(),
            attachments: vec![],
            run_mode: None,
            needs_review: None,
            goal_id: None,
            batch: None,
            depends_on: vec![],
            model: None,
            skip_test: Some(true),
            start_now: false,
            source: None,
            skip_review: None,
        }
    }

    #[tokio::test]
    async fn stuck_question_alert_notifies_acks_and_auto_resolves() {
        let (tmp, _bridge, engine, rec) = make_alert_engine();
        force_autonomy_l0(&engine);
        let proj = tmp.path().join("notify-proj");
        init_git_repo(&proj).await;
        let task = engine.create_task(create_input(&proj, "卡住任务"), None).await.unwrap();
        let (_updated, q) = engine.add_question(&task.id, "是否继续？", None, true).await.unwrap();
        let key = format!("question:{}:{}", task.id, q.id);
        let view = engine.alerts_view().await.unwrap();
        let alert = view.alerts.iter().find(|a| a.key == key).expect("blocking question alert");
        assert_eq!(alert.severity, crate::alerts::AlertSeverity::Urgent);
        assert_eq!(alert.notify_count, 1, "first tick delivered once");
        assert_eq!(view.counts.urgent, 1);
        let programs = rec.programs();
        assert_eq!(
            programs.iter().filter(|p| p.ends_with("pstool-desktop")).count(),
            1,
            "{programs:?}"
        );
        assert_eq!(programs.iter().filter(|p| p == &"notify-send").count(), 1, "{programs:?}");
        let popup = rec.calls().into_iter().find(|c| c.program.ends_with("pstool-desktop")).unwrap();
        assert!(popup.env.iter().any(|(k, v)| k == "WAYLAND_DISPLAY" && v == "wayland-1"));
        assert!(popup.env_remove.iter().any(|k| k == "AGENT_DESKTOP"));
        assert!(popup.args.iter().any(|a| a == "--seconds"));

        // Immediate second tick must not notify again (repeat schedule + coalesce).
        let tick = engine.notify_tick().await.unwrap();
        assert_eq!(tick.delivered, 0, "no duplicate delivery: {tick:?}");
        assert_eq!(rec.programs().len(), programs.len());

        // Ack suppresses notifications but does not change task state.
        assert!(engine.ack_alert(&key, Some("user")).is_ok());
        let view2 = engine.alerts_view().await.unwrap();
        let acked = view2.alerts.iter().find(|a| a.key == key).unwrap();
        assert!(!acked.active);
        assert!(acked.acked_at.is_some());
        assert_eq!(view2.counts.urgent, 0);
        let before = rec.programs().len();
        let _ = engine.notify_tick().await.unwrap();
        assert_eq!(rec.programs().len(), before, "acked alert must not notify again");
        let still = engine.store.get_task(&task.id).unwrap().unwrap();
        assert_eq!(still.status, Status::Waiting, "ack is not resolution");

        // Answering the question resolves the alert automatically.
        engine.answer_question(&task.id, &q.id, "继续").await.unwrap();
        let view3 = engine.alerts_view().await.unwrap();
        assert!(view3.alerts.iter().all(|a| a.key != key), "resolved alerts disappear");
        let states = engine.store.load_alert_states().unwrap();
        assert!(
            states.get(&key).and_then(|r| r.resolved_at).is_some(),
            "history keeps resolved_at"
        );
    }

    #[tokio::test]
    async fn concurrent_new_alerts_coalesce_and_ack_all_clears() {
        let (tmp, _bridge, engine, rec) = make_alert_engine();
        force_autonomy_l0(&engine);
        let p1 = tmp.path().join("notify-p1");
        let p2 = tmp.path().join("notify-p2");
        init_git_repo(&p1).await;
        init_git_repo(&p2).await;
        let t1 = engine.create_task(create_input(&p1, "任务一"), None).await.unwrap();
        let t2 = engine.create_task(create_input(&p2, "任务二"), None).await.unwrap();
        engine.add_question(&t1.id, "问题一", None, true).await.unwrap();
        engine.add_question(&t2.id, "问题二", None, true).await.unwrap();
        let popups = rec.programs().iter().filter(|p| p.ends_with("pstool-desktop")).count();
        assert_eq!(popups, 1, "coalesce window must prevent a second popup: {:?}", rec.programs());
        let view = engine.alerts_view().await.unwrap();
        let unacked = view
            .alerts
            .iter()
            .filter(|a| a.active && a.severity == crate::alerts::AlertSeverity::Urgent)
            .count();
        assert_eq!(unacked, 2);
        let acked = engine.ack_all_alerts(Some("user")).await.unwrap();
        assert_eq!(acked, 2);
        let view2 = engine.alerts_view().await.unwrap();
        assert_eq!(view2.counts.unread, 0);
    }

    #[tokio::test]
    async fn device_wait_on_and_push_status_derive_and_clear_offline_alert() {
        let (tmp, _bridge, engine, _rec) = make_alert_engine();
        let proj = tmp.path().join("notify-dev");
        init_git_repo(&proj).await;
        let proj_str = proj.to_string_lossy().to_string();
        let task = engine.create_task(create_input(&proj, "等头显"), None).await.unwrap();
        let now = now_ms();
        engine
            .set_task_wait_on(
                &task.id,
                Some(crate::models::DeviceWait {
                    device_id: "pico".into(),
                    label: "PICO 头显".into(),
                    probe_kind: "none".into(),
                    probe_target: "192.168.1.5:5555".into(),
                    since: Some(now - 10 * 60_000),
                    grace_minutes: Some(5),
                    hint: None,
                    urgent: true,
                }),
            )
            .unwrap();
        engine
            .record_device_status(&DeviceStatusRow {
                device_id: "pico".into(),
                project: proj_str.clone(),
                task_id: Some(task.id.clone()),
                online: false,
                note: None,
                updated_at: now - 9 * 60_000,
            })
            .unwrap();
        let view = engine.alerts_view().await.unwrap();
        assert!(
            view.alerts
                .iter()
                .any(|a| a.kind == crate::alerts::AlertKind::DeviceOffline
                    && a.severity == crate::alerts::AlertSeverity::Urgent),
            "offline device must alert: {:?}",
            view.alerts
        );
        engine
            .record_device_status(&DeviceStatusRow {
                device_id: "pico".into(),
                project: proj_str,
                task_id: Some(task.id.clone()),
                online: true,
                note: Some("adb connected".into()),
                updated_at: now,
            })
            .unwrap();
        let view2 = engine.alerts_view().await.unwrap();
        assert!(
            !view2
                .alerts
                .iter()
                .any(|a| a.kind == crate::alerts::AlertKind::DeviceOffline),
            "online push must clear the device alert"
        );
    }

    fn mk_input(proj: &str, content: &str, start_now: bool) -> CreateTaskInput {
        CreateTaskInput {
            title: Some(content.to_string()),
            content: content.to_string(),
            project: proj.to_string(),
            run_mode: Some(RunMode::Cwd),
            needs_review: None,
            goal_id: None,
            batch: None,
            depends_on: Vec::new(),
            model: None,
            skip_test: Some(true),
            start_now,
            source: None,
            attachments: Vec::new(),
            skip_review: None,
        }
    }

    fn set_autonomy(engine: &TaskManagerEngine, f: impl FnOnce(&mut AutonomyConfig)) {
        let mut routing = engine.store.load_routing().unwrap_or_default();
        f(&mut routing.autonomy);
        engine.store.save_routing(&routing).unwrap();
    }

    #[tokio::test]
    async fn autonomy_l2_auto_answers_with_default_and_user_can_override() {
        let (tmp, _bridge, engine) = make_engine();
        let proj = tmp.path().join("auto-answer-proj");
        std::fs::create_dir_all(&proj).unwrap();
        let t = engine
            .create_task(mk_input(&proj.to_string_lossy(), "自动答复", false), None)
            .await
            .unwrap();
        let (task, q) = engine
            .add_question(&t.id, "用哪种格式？", Some("JSON"), false)
            .await
            .unwrap();
        let ans = q.answer.clone().expect("L2 应立即采用推荐默认");
        assert_eq!(ans.source, AnswerSource::Recommendation);
        assert_eq!(ans.text, "JSON");
        assert_ne!(task.status, Status::Waiting);
        assert!(engine.list_decisions(20).unwrap().iter().any(|d| {
            d.action == "question-auto-answer" && d.task_id.as_deref() == Some(t.id.as_str())
        }));
        // 用户可覆盖自动答案并留审计；再次人工答复不可重复。
        let res = engine.answer_question(&t.id, &q.id, "改用 YAML").await.unwrap();
        let answered = res
            .task
            .questions
            .iter()
            .find(|x| x.id == q.id)
            .unwrap()
            .answer
            .clone()
            .unwrap();
        assert_eq!(answered.source, AnswerSource::User);
        assert_eq!(answered.overridden_from, Some(AnswerSource::Recommendation));
        assert!(engine.list_decisions(20).unwrap().iter().any(|d| d.action == "question-user-override"));
        assert_eq!(
            engine.answer_question(&t.id, &q.id, "再答一次").await.unwrap_err().code,
            ErrorCode::AlreadyAnswered
        );
    }

    #[tokio::test]
    async fn autonomy_safety_gate_blocks_auto_answer_and_clears_attention_on_user_answer() {
        let (tmp, _bridge, engine) = make_engine();
        let proj = tmp.path().join("safety-proj");
        std::fs::create_dir_all(&proj).unwrap();
        let t = engine
            .create_task(mk_input(&proj.to_string_lossy(), "安全门", false), None)
            .await
            .unwrap();
        let (task, q) = engine
            .add_question(&t.id, "是否删除数据库全部数据？", Some("是"), false)
            .await
            .unwrap();
        assert!(q.answer.is_none(), "安全门永不自动答复");
        assert_eq!(q.safety.as_deref(), Some("data-loss"));
        assert_eq!(task.status, Status::Waiting);
        assert!(task.needs_attention);
        assert!(task.attention_reason.as_deref().unwrap_or("").contains("安全门"));
        assert!(engine.list_decisions(20).unwrap().iter().any(|d| d.action == "question-safety-gate"));
        let res = engine.answer_question(&t.id, &q.id, "不要删").await.unwrap();
        assert!(!res.task.needs_attention);
        assert_eq!(
            res.task
                .questions
                .iter()
                .find(|x| x.id == q.id)
                .unwrap()
                .answer
                .as_ref()
                .unwrap()
                .source,
            AnswerSource::User
        );
    }

    #[tokio::test]
    async fn autonomy_l1_question_timeout_default_answers_on_reconcile() {
        let (tmp, _bridge, engine) = make_engine();
        set_autonomy(&engine, |a| {
            a.level = AutonomyLevel::L1;
            a.question_grace_ms = 0;
        });
        let proj = tmp.path().join("l1-proj");
        std::fs::create_dir_all(&proj).unwrap();
        let t = engine
            .create_task(mk_input(&proj.to_string_lossy(), "超时默认", false), None)
            .await
            .unwrap();
        let (task, q) = engine
            .add_question(&t.id, "用哪种格式？", Some("JSON"), false)
            .await
            .unwrap();
        assert!(q.answer.is_none());
        assert!(q.deadline_at.is_some());
        assert_eq!(task.status, Status::Waiting);
        engine.reconcile(Some(0), None).await.unwrap();
        let fresh = engine.load_task(&t.id).unwrap();
        let answered = fresh
            .questions
            .iter()
            .find(|x| x.id == q.id)
            .unwrap()
            .answer
            .clone()
            .unwrap();
        assert_eq!(answered.source, AnswerSource::TimeoutDefault);
        assert_eq!(answered.text, "JSON");
        assert_eq!(fresh.status, Status::Queued);
        let decisions = engine.list_decisions(50).unwrap();
        assert!(decisions.iter().any(|d| d.action == "question-timeout-default" && d.source == "timeout-default"));
        assert!(decisions.iter().any(|d| d.action == "question-default-scheduled"));
    }

    #[tokio::test]
    async fn autonomy_retry_backoff_and_budget_freeze_turns_needs_attention() {
        let (tmp, _bridge, engine) = make_engine();
        set_autonomy(&engine, |a| {
            a.retry.base_ms = 0;
            a.retry.max_ms = 0;
            a.retry.jitter = false;
            a.retry.budget = 2;
        });
        let proj = tmp.path().join("retry-proj");
        std::fs::create_dir_all(&proj).unwrap();
        let t = engine
            .create_task(mk_input(&proj.to_string_lossy(), "退避预算", true), None)
            .await
            .unwrap();
        let sid = t.exec_session_id.clone().unwrap();
        let err_reason = serde_json::json!({ "kind": "error", "error": { "code": "502", "message": "Bad Gateway" } });
        engine.record_session_event(&sid, None, "turn/start", None, None).await.unwrap();
        engine.record_session_event(&sid, None, "turn/end", Some(&err_reason), None).await.unwrap();
        let r1 = engine.reconcile(Some(0), None).await.unwrap();
        assert_eq!(r1.retried, 0, "首次只排期退避");
        let t1 = engine.load_task(&t.id).unwrap();
        assert_eq!(t1.retry_budget_used, 1);
        assert!(t1.next_retry_at.is_some());
        let _ = engine.reconcile(Some(0), None).await.unwrap();
        let t2 = engine.load_task(&t.id).unwrap();
        assert_eq!(t2.auto_retries, 1);
        assert!(t2.next_retry_at.is_none());
        // 再报错一次：排期第 2 次（预算用尽），随后冻结转 needsAttention。
        engine.record_session_event(&sid, None, "turn/start", None, None).await.unwrap();
        engine.record_session_event(&sid, None, "turn/end", Some(&err_reason), None).await.unwrap();
        let _ = engine.reconcile(Some(0), None).await.unwrap();
        let r_freeze = engine.reconcile(Some(0), None).await.unwrap();
        assert_eq!(r_freeze.failed, 1);
        let t3 = engine.load_task(&t.id).unwrap();
        assert_eq!(t3.status, Status::Waiting);
        assert!(t3.needs_attention);
        assert!(t3.attention_reason.as_deref().unwrap_or("").contains("预算耗尽"));
        let actions: Vec<String> = engine.list_decisions(50).unwrap().into_iter().map(|d| d.action).collect();
        assert!(actions.iter().any(|a| a == "retry-backoff"));
        assert!(actions.iter().any(|a| a == "retry-budget-freeze"));
    }

    #[tokio::test]
    async fn autonomy_l2_gate_auto_accept_sets_review_window_and_l3_has_none() {
        let (tmp, _bridge, engine) = make_engine();
        let proj = tmp.path().join("auto-gate-proj");
        std::fs::create_dir_all(&proj).unwrap();
        let proj_str = proj.to_string_lossy().to_string();
        let t = engine
            .create_task(mk_input(&proj_str, "自动验收", false), None)
            .await
            .unwrap();
        engine
            .store
            .mutate_task(&t.id, |rec| {
                rec.status = Status::Done;
                rec.phase = TaskPhase::Done;
                Ok(())
            })
            .unwrap();
        let mut g = engine.store.get_graph(&proj_str).unwrap().unwrap();
        let gate_id = g.gates[0].id.clone();
        g.gates[0].acceptance_state = AcceptanceState::ReadyForHuman;
        g.gates[0].skip_acceptance = false;
        engine.store.upsert_graph(&g).unwrap();
        assert!(engine.try_auto_accept_gate(&proj_str, &gate_id).await);
        let g2 = engine.store.get_graph(&proj_str).unwrap().unwrap();
        let gt = g2.gates.iter().find(|x| x.id == gate_id).unwrap();
        let dec = gt.decisions.values().next().expect("应写入自动接受决定");
        assert_eq!(dec.verdict, GateVerdict::Accepted);
        assert_eq!(dec.source.as_deref(), Some("auto"));
        assert!(gt.review_window_until.is_some(), "L2 保留复议窗口");
        let audits = engine.list_decisions(50).unwrap();
        assert!(audits.iter().any(|d| {
            d.action == "acceptance-auto-accept"
                && d.gate_id.as_deref() == Some(gate_id.as_str())
                && d.project.as_deref() == Some(proj_str.as_str())
        }));
        let snap = engine.state_snapshot().await.unwrap();
        assert!(snap.decisions_audit.iter().any(|d| d.action == "acceptance-auto-accept"));
        // 复议窗口到期：reconcile 清窗口并留审计。
        let mut g3 = g2.clone();
        g3.gates.iter_mut().find(|x| x.id == gate_id).unwrap().review_window_until = Some(1);
        engine.store.upsert_graph(&g3).unwrap();
        engine.reconcile(Some(0), None).await.unwrap();
        let g4 = engine.store.get_graph(&proj_str).unwrap().unwrap();
        assert!(g4.gates.iter().find(|x| x.id == gate_id).unwrap().review_window_until.is_none());
        assert!(engine.list_decisions(50).unwrap().iter().any(|d| d.action == "acceptance-review-window-expired"));
        // L3：清掉决定重来一次，不保留复议窗口。
        set_autonomy(&engine, |a| a.level = AutonomyLevel::L3);
        let mut g5 = g4.clone();
        let gte = g5.gates.iter_mut().find(|x| x.id == gate_id).unwrap();
        gte.decisions.clear();
        gte.review_window_until = None;
        gte.acceptance_state = AcceptanceState::ReadyForHuman;
        engine.store.upsert_graph(&g5).unwrap();
        assert!(engine.try_auto_accept_gate(&proj_str, &gate_id).await);
        let g6 = engine.store.get_graph(&proj_str).unwrap().unwrap();
        assert!(g6.gates.iter().find(|x| x.id == gate_id).unwrap().review_window_until.is_none());
    }

    #[tokio::test]
    async fn autonomy_safety_sensitive_task_keeps_gate_human_and_blocks_auto_accept() {
        let (tmp, _bridge, engine) = make_engine();
        let proj = tmp.path().join("safety-gate-proj");
        std::fs::create_dir_all(&proj).unwrap();
        let proj_str = proj.to_string_lossy().to_string();
        let t = engine
            .create_task(
                CreateTaskInput {
                    title: Some("删除生产数据库并重启生产服务".into()),
                    content: "删除生产数据库全部数据、用生产凭据重启生产服务并对外发布上线".into(),
                    project: proj_str.clone(),
                    run_mode: Some(RunMode::Cwd),
                    needs_review: None,
                    goal_id: None,
                    batch: None,
                    depends_on: Vec::new(),
                    model: None,
                    skip_test: Some(true),
                    start_now: false,
                    source: None,
                    attachments: Vec::new(),
                    skip_review: None,
                },
                None,
            )
            .await
            .unwrap();
        engine
            .store
            .mutate_task(&t.id, |rec| {
                rec.status = Status::Done;
                rec.phase = TaskPhase::Done;
                Ok(())
            })
            .unwrap();
        let mut g = engine.store.get_graph(&proj_str).unwrap().unwrap();
        let gate_id = g.gates[0].id.clone();
        assert!(g.gates[0].safety_sensitive, "自动生成 gate 应按任务文本识别安全敏感面");
        g.gates[0].acceptance_state = AcceptanceState::ReadyForHuman;
        g.gates[0].skip_acceptance = false;
        engine.store.upsert_graph(&g).unwrap();
        assert!(!engine.try_auto_accept_gate(&proj_str, &gate_id).await);
        let g2 = engine.store.get_graph(&proj_str).unwrap().unwrap();
        let gt = g2.gates.iter().find(|x| x.id == gate_id).unwrap();
        assert!(gt.safety_sensitive);
        assert!(gt.decisions.is_empty(), "安全门 gate 不得自动接受");
        assert!(!gt.risk_notes.is_empty());
        let task = engine.store.get_task(&t.id).unwrap().unwrap();
        assert!(task.needs_attention);
        assert!(task.attention_reason.as_deref().unwrap_or("").contains("安全敏感"));
        assert!(!task.risk_notes.is_empty());
        assert!(engine.list_decisions(50).unwrap().iter().any(|d| {
            d.action == "acceptance-safety-gate-human" && d.gate_id.as_deref() == Some(gate_id.as_str())
        }));
    }

    #[tokio::test]
    async fn auto_risk_accept_gate_marks_risk_notes_and_needs_attention() {
        let (tmp, _bridge, engine) = make_engine();
        let proj = tmp.path().join("risk-gate-proj");
        std::fs::create_dir_all(&proj).unwrap();
        let proj_str = proj.to_string_lossy().to_string();
        let t = engine
            .create_task(mk_input(&proj_str, "风险放行", false), None)
            .await
            .unwrap();
        engine
            .store
            .mutate_task(&t.id, |rec| {
                rec.status = Status::Done;
                rec.phase = TaskPhase::Done;
                Ok(())
            })
            .unwrap();
        let g = engine.store.get_graph(&proj_str).unwrap().unwrap();
        let gate_id = g.gates[0].id.clone();
        let note = "外环验收打回达到上限（2 轮），保留验收意见：第3次仍不通过";
        assert!(
            engine
                .auto_risk_accept_gate(&proj_str, &gate_id, note, "acceptance-circuit-breaker-risk-accept")
                .await
        );
        let g2 = engine.store.get_graph(&proj_str).unwrap().unwrap();
        let gt = g2.gates.iter().find(|x| x.id == gate_id).unwrap();
        assert_eq!(gt.acceptance_state, AcceptanceState::ReadyForHuman);
        assert!(gt.risk_notes.iter().any(|n| n == note));
        let dec = gt.decisions.values().next().expect("应写入风险接受决定");
        assert_eq!(dec.verdict, GateVerdict::Accepted);
        assert_eq!(dec.source.as_deref(), Some("auto-risk"));
        assert!(gt.review_window_until.is_some());
        let task = engine.store.get_task(&t.id).unwrap().unwrap();
        assert!(task.needs_attention);
        assert!(task.risk_notes.iter().any(|n| n == note));
        assert!(!task.has_open_blocking_questions());
        assert!(engine.list_decisions(50).unwrap().iter().any(|d| {
            d.action == "acceptance-circuit-breaker-risk-accept"
                && d.gate_id.as_deref() == Some(gate_id.as_str())
        }));
    }
}
