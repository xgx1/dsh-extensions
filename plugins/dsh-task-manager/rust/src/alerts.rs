//! Derived stuck-task alerts (t-notify-impl).
//!
//! Pure derivation layer over tasks[] + graphs[] + device probes + auto decisions + now
//! plus a persistent delivery/ack overlay kept in alert_state. No side effects here:
//! every function is deterministic on its inputs so the 60s reconcile tick and any state
//! write can re-derive the same active set idempotently (restart/replay safe).

use crate::device_probe::DeviceObservation;
use crate::graph::{
    goal_own_issue, is_gate_ready_for_human, is_gate_satisfied, is_goal_ready_for_gate,
    is_goal_ready_to_run, is_task_dependencies_met,
};
use crate::models::{AcceptanceState, AutoDecision, ProjectGraph, Status, TaskRecord};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet, HashMap};

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum AlertSeverity {
    Info,
    Attention,
    Urgent,
}

impl AlertSeverity {
    pub fn as_str(self) -> &'static str {
        match self {
            AlertSeverity::Info => "info",
            AlertSeverity::Attention => "attention",
            AlertSeverity::Urgent => "urgent",
        }
    }

    pub fn parse(s: &str) -> Option<Self> {
        match s.trim() {
            "info" => Some(AlertSeverity::Info),
            "attention" => Some(AlertSeverity::Attention),
            "urgent" => Some(AlertSeverity::Urgent),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AlertKind {
    AcceptanceReady,
    AcceptanceBlocked,
    WaitingQuestion,
    NoVerdict,
    AutoPaused,
    Failed,
    RetryCap,
    DoneNeedsReview,
    DoneDigest,
    DeviceOffline,
    DependencyDigest,
    AutoDecisionDigest,
}

impl AlertKind {
    pub fn as_str(self) -> &'static str {
        match self {
            AlertKind::AcceptanceReady => "acceptance_ready",
            AlertKind::AcceptanceBlocked => "acceptance_blocked",
            AlertKind::WaitingQuestion => "waiting_question",
            AlertKind::NoVerdict => "no_verdict",
            AlertKind::AutoPaused => "auto_paused",
            AlertKind::Failed => "failed",
            AlertKind::RetryCap => "retry_cap",
            AlertKind::DoneNeedsReview => "done_needs_review",
            AlertKind::DoneDigest => "done_digest",
            AlertKind::DeviceOffline => "device_offline",
            AlertKind::DependencyDigest => "dependency_digest",
            AlertKind::AutoDecisionDigest => "auto_decision_digest",
        }
    }
}

/// A fresh, state-free alert produced by one derivation pass.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DerivedAlert {
    pub key: String,
    pub kind: AlertKind,
    pub severity: AlertSeverity,
    pub project: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub task_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub gate_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub goal_id: Option<String>,
    pub title: String,
    pub detail: String,
}

/// Full alert view sent to the GUI: derived fields + persistent delivery overlay.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Alert {
    pub key: String,
    pub kind: AlertKind,
    pub severity: AlertSeverity,
    pub project: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub task_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub gate_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub goal_id: Option<String>,
    pub title: String,
    pub detail: String,
    pub first_seen_at: i64,
    pub updated_at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub acked_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub acked_by: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub snoozed_until: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resolved_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resolve_reason: Option<String>,
    #[serde(default)]
    pub notify_count: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_notified_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_remind_at: Option<i64>,
    /// True when the alert is still waiting for the user (not acked).
    pub active: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AlertCounts {
    pub urgent: usize,
    pub attention: usize,
    pub info: usize,
    pub unread: usize,
    pub total: usize,
}

/// Persistent delivery/ack overlay row (stored in alert_state).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AlertStateRow {
    pub key: String,
    pub alert_json: String,
    pub first_seen_at: i64,
    pub last_seen_at: i64,
    pub last_notified_at: Option<i64>,
    pub notify_count: u32,
    pub acked_at: Option<i64>,
    pub acked_by: Option<String>,
    pub snoozed_until: Option<i64>,
    pub next_remind_at: Option<i64>,
    pub resolved_at: Option<i64>,
    pub resolve_reason: Option<String>,
}

impl AlertStateRow {
    pub fn new(key: String, derived_json: String, now: i64) -> Self {
        Self {
            key,
            alert_json: derived_json,
            first_seen_at: now,
            last_seen_at: now,
            last_notified_at: None,
            notify_count: 0,
            acked_at: None,
            acked_by: None,
            snoozed_until: None,
            next_remind_at: None,
            resolved_at: None,
            resolve_reason: None,
        }
    }
}

// --- Throttling config (persisted in meta notify_config) ---

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct NotifyChannels {
    pub gui: bool,
    pub popup_window: bool,
    pub notify_send: bool,
    pub sound: bool,
}

impl Default for NotifyChannels {
    fn default() -> Self {
        Self {
            gui: true,
            popup_window: true,
            notify_send: true,
            sound: false,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct BypassDnd {
    pub urgent: bool,
    pub attention: bool,
}

impl Default for BypassDnd {
    fn default() -> Self {
        Self {
            urgent: true,
            attention: false,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct QuietHours {
    /// Minutes from midnight; sound is muted inside [start, end) (wraps midnight).
    pub sound_start_minute: u32,
    pub sound_end_minute: u32,
    pub mute_popups: bool,
}

impl Default for QuietHours {
    fn default() -> Self {
        Self {
            sound_start_minute: 23 * 60,
            sound_end_minute: 8 * 60,
            mute_popups: false,
        }
    }
}

impl QuietHours {
    pub fn sound_active_at(&self, now: i64) -> bool {
        let local = minute_of_day(now);
        if self.sound_start_minute == self.sound_end_minute {
            return false;
        }
        if self.sound_start_minute < self.sound_end_minute {
            local >= self.sound_start_minute && local < self.sound_end_minute
        } else {
            local >= self.sound_start_minute || local < self.sound_end_minute
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct NotifyThresholds {
    pub device_grace_minutes: u32,
    pub urgent_repeat_min: Vec<u32>,
    pub attention_repeat_min: Vec<u32>,
    pub max_reminders: u32,
    pub coalesce_seconds: u32,
    pub popup_min_gap_seconds: u32,
    pub popup_max_per_hour: u32,
}

impl Default for NotifyThresholds {
    fn default() -> Self {
        Self {
            device_grace_minutes: 5,
            urgent_repeat_min: vec![30, 120],
            attention_repeat_min: vec![120, 240],
            max_reminders: 3,
            coalesce_seconds: 10,
            popup_min_gap_seconds: 30,
            popup_max_per_hour: 4,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct NotifyConfig {
    pub enabled: bool,
    pub channels: NotifyChannels,
    pub bypass_dnd: BypassDnd,
    pub quiet_hours: QuietHours,
    pub thresholds: NotifyThresholds,
    pub done_unacked_popup: bool,
}

impl Default for NotifyConfig {
    fn default() -> Self {
        Self {
            enabled: true,
            channels: NotifyChannels::default(),
            bypass_dnd: BypassDnd::default(),
            quiet_hours: QuietHours::default(),
            thresholds: NotifyThresholds::default(),
            done_unacked_popup: false,
        }
    }
}

impl NotifyConfig {
    pub fn os_enabled(&self) -> bool {
        self.enabled && (self.channels.popup_window || self.channels.notify_send)
    }
}

/// A planned OS delivery decision for one alert (channels still to be applied).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NotifyDecision {
    pub key: String,
    pub kind: AlertKind,
    pub severity: AlertSeverity,
    pub project: String,
    pub title: String,
    pub detail: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct NotifyPlan {
    /// Alerts whose delivery was recorded this tick (channels actually attempted).
    pub deliveries: Vec<NotifyDecision>,
    /// Merged text for the non-focus-grabbing popup (None = no popup this tick).
    pub popup_text: Option<String>,
    /// Merged text for notify-send (None = no notify-send this tick).
    pub notify_send_text: Option<String>,
    pub notify_send_urgency: Option<AlertSeverity>,
    pub play_sound: bool,
}

/// Mutable, per-process delivery limiter state (rate limit, DND cache, single-flight popup).
#[derive(Debug, Clone, Default)]
pub struct DeliveryLimiter {
    pub last_batch_at: Option<i64>,
    pub last_popup_at: Option<i64>,
    pub popup_times_last_hour: Vec<i64>,
    pub last_sound_at: Option<i64>,
    pub popup_busy_until: i64,
    pub dnd: bool,
    pub dnd_checked_at: i64,
}

pub struct AlertInput<'a> {
    pub tasks: &'a [TaskRecord],
    pub graphs: &'a [ProjectGraph],
    pub decisions: &'a [AutoDecision],
    pub devices: &'a BTreeMap<String, DeviceObservation>,
    pub config: NotifyConfig,
    pub now: i64,
}

/// Marker phrases that identify a *system-initiated* pause when no pause_source exists
/// (legacy rows). User pauses never match these.
const AUTO_PAUSE_MARKERS: [&str; 13] = [
    "熔断",
    "未提交正式裁决",
    "无裁决",
    "重试上限",
    "自动重试",
    "停止重复重试",
    "重构暂缓",
    "重大卡死",
    "安全门拦截",
    "自动暂停",
    "等待人工介入",
    "最高档",
    "停止自动",
];

pub fn is_system_pause(task: &TaskRecord) -> bool {
    use crate::models::PauseSource;
    match task.pause_source {
        Some(PauseSource::User) => false,
        Some(PauseSource::Manager) | Some(PauseSource::Engine) => true,
        None => task
            .pause_reason
            .as_deref()
            .is_some_and(|r| AUTO_PAUSE_MARKERS.iter().any(|m| r.contains(m))),
    }
}

/// Stable 64-bit FNV-1a hash rendered as 12 hex chars (deterministic across builds).
pub fn stable_hash(input: &str) -> String {
    let mut h: u64 = 0xcbf29ce484222325;
    for b in input.as_bytes() {
        h ^= u64::from(*b);
        h = h.wrapping_mul(0x100000001b3);
    }
    let low = h & 0x0000_FFFF_FFFF_FFFF;
    format!("{low:012x}")
}

/// Local minute-of-day used for quiet-hours sound policy.
fn minute_of_day(now: i64) -> u32 {
    use chrono::{TimeZone, Timelike};
    let dt = chrono::Local
        .timestamp_millis_opt(now)
        .single()
        .unwrap_or_else(|| chrono::Local.timestamp_millis_opt(0).single().unwrap());
    dt.hour() * 60 + dt.minute()
}

/// Local date key (YYYY-MM-DD) for auto-decision digests.
fn local_date_key(now: i64) -> String {
    use chrono::TimeZone;
    let dt = chrono::Local
        .timestamp_millis_opt(now)
        .single()
        .unwrap_or_else(|| chrono::Local.timestamp_millis_opt(0).single().unwrap());
    dt.format("%Y-%m-%d").to_string()
}

// --- Derivation ---

pub fn derive_alerts(input: &AlertInput<'_>) -> Vec<DerivedAlert> {
    let mut out: Vec<DerivedAlert> = Vec::new();
    derive_task_alerts(input, &mut out);
    derive_gate_alerts(input, &mut out);
    derive_dependency_alerts(input, &mut out);
    derive_device_alerts(input, &mut out);
    derive_done_digest(input, &mut out);
    derive_auto_decision_digest(input, &mut out);
    out
}

fn push_unique(out: &mut Vec<DerivedAlert>, alert: DerivedAlert) {
    if !out.iter().any(|a| a.key == alert.key) {
        out.push(alert);
    }
}

fn derive_task_alerts(input: &AlertInput<'_>, out: &mut Vec<DerivedAlert>) {
    for t in input.tasks {
        if t.status == Status::Failed {
            let at = t.report.as_ref().map(|r| r.at).unwrap_or(t.updated_at);
            push_unique(
                out,
                DerivedAlert {
                    key: format!("failed:{}:{at}", t.id),
                    kind: AlertKind::Failed,
                    severity: AlertSeverity::Urgent,
                    project: t.project.clone(),
                    task_id: Some(t.id.clone()),
                    gate_id: None,
                    goal_id: t.goal_id.clone(),
                    title: t.title.clone(),
                    detail: format!("任务执行失败，等待人工检查后重试。{}", last_reason(t)),
                },
            );
            continue;
        }
        if t.has_open_blocking_questions() {
            let q = t
                .questions
                .iter()
                .filter(|q| q.answer.is_none() && q.blocking)
                .min_by_key(|q| q.at);
            let qid = q.map(|q| q.id.clone()).unwrap_or_else(|| "?".into());
            let qtext = q.map(|q| q.text.clone()).unwrap_or_default();
            push_unique(
                out,
                DerivedAlert {
                    key: format!("question:{}:{qid}", t.id),
                    kind: AlertKind::WaitingQuestion,
                    severity: AlertSeverity::Urgent,
                    project: t.project.clone(),
                    task_id: Some(t.id.clone()),
                    gate_id: None,
                    goal_id: t.goal_id.clone(),
                    title: t.title.clone(),
                    detail: truncate(&format!("有阻塞问题等你回复（会卡住下游）。{qtext}"), 140),
                },
            );
            continue;
        }
        if t.has_open_questions() {
            let q = t
                .questions
                .iter()
                .filter(|q| q.answer.is_none())
                .min_by_key(|q| q.at);
            let qid = q.map(|q| q.id.clone()).unwrap_or_else(|| "?".into());
            let qtext = q.map(|q| q.text.clone()).unwrap_or_default();
            push_unique(
                out,
                DerivedAlert {
                    key: format!("question:{}:{qid}", t.id),
                    kind: AlertKind::WaitingQuestion,
                    severity: AlertSeverity::Attention,
                    project: t.project.clone(),
                    task_id: Some(t.id.clone()),
                    gate_id: None,
                    goal_id: t.goal_id.clone(),
                    title: t.title.clone(),
                    detail: truncate(&format!("有非阻塞问题等你回复。{qtext}"), 140),
                },
            );
            continue;
        }
        if t.status == Status::Paused {
            if !is_system_pause(t) {
                continue; // user-initiated pause is never nagged
            }
            let reason = t
                .pause_reason
                .clone()
                .unwrap_or_else(|| "已自动暂停".to_string());
            let h = stable_hash(&format!("{}{:?}{}", reason, t.pause_source, t.test_round));
            let (kind, severity) = classify_pause_kind(&reason);
            let prefix = match kind {
                AlertKind::AutoPaused => "auto-paused",
                AlertKind::NoVerdict => "no-verdict",
                AlertKind::RetryCap => "retry-cap",
                other => other.as_str(),
            };
            push_unique(
                out,
                DerivedAlert {
                    key: format!("{prefix}:{}:{}", t.id, &h[..8]),
                    kind,
                    severity,
                    project: t.project.clone(),
                    task_id: Some(t.id.clone()),
                    gate_id: None,
                    goal_id: t.goal_id.clone(),
                    title: t.title.clone(),
                    detail: truncate(&reason, 160),
                },
            );
            continue;
        }
        if t.status == Status::Done && (t.needs_review || report_needs_review(t)) {
            let detail = if t.needs_review {
                "任务已完成但标记了 needsReview，等待你确认或打回。".to_string()
            } else {
                "任务报告状态异常（非 done/test-pass），等待你确认。".to_string()
            };
            push_unique(
                out,
                DerivedAlert {
                    key: format!("done-needs-review:{}", t.id),
                    kind: AlertKind::DoneNeedsReview,
                    severity: AlertSeverity::Attention,
                    project: t.project.clone(),
                    task_id: Some(t.id.clone()),
                    gate_id: None,
                    goal_id: t.goal_id.clone(),
                    title: t.title.clone(),
                    detail,
                },
            );
        }
    }
}

fn classify_pause_kind(reason: &str) -> (AlertKind, AlertSeverity) {
    if reason.contains("未提交正式裁决") || reason.contains("无裁决") {
        (AlertKind::NoVerdict, AlertSeverity::Urgent)
    } else if reason.contains("熔断") || reason.contains("重试上限") || reason.contains("最高档")
    {
        (AlertKind::RetryCap, AlertSeverity::Urgent)
    } else {
        (AlertKind::AutoPaused, AlertSeverity::Urgent)
    }
}

fn last_reason(t: &TaskRecord) -> String {
    t.report
        .as_ref()
        .map(|r| truncate(&r.text, 120))
        .unwrap_or_default()
}

fn report_needs_review(t: &TaskRecord) -> bool {
    matches!(
        t.report.as_ref().map(|r| r.status.as_deref()),
        Some(Some(status)) if !matches!(status, "done" | "test-pass")
    )
}

fn derive_gate_alerts(input: &AlertInput<'_>, out: &mut Vec<DerivedAlert>) {
    for g in input.graphs {
        for gate in &g.gates {
            if gate.acceptance_state == AcceptanceState::Blocked {
                let note = gate
                    .acceptance_last_note
                    .clone()
                    .unwrap_or_else(|| "验收圈被阻塞（外环打回达到上限或验收会话无裁决）。".into());
                push_unique(
                    out,
                    DerivedAlert {
                        key: format!(
                            "gate-blocked:{}:{}:r{}",
                            g.project, gate.id, gate.acceptance_round
                        ),
                        kind: AlertKind::AcceptanceBlocked,
                        severity: AlertSeverity::Urgent,
                        project: g.project.clone(),
                        task_id: None,
                        gate_id: Some(gate.id.clone()),
                        goal_id: None,
                        title: gate.title.clone(),
                        detail: truncate(&note, 160),
                    },
                );
                continue;
            }
            if !is_gate_ready_for_human(gate) {
                continue;
            }
            let ready: Vec<&str> = gate
                .goal_ids
                .iter()
                .filter(|gid| is_goal_ready_for_gate(gate, gid, input.tasks))
                .map(String::as_str)
                .collect();
            if ready.is_empty() {
                continue; // already-decided residual gate: no false positive
            }
            let guide_stamp = gate
                .manual_guide
                .as_ref()
                .map(|m| m.updated_at)
                .unwrap_or(0);
            let device_hint = gate
                .manual_guide
                .as_ref()
                .map(|m| m.device_notes.trim().to_string())
                .filter(|s| !s.is_empty());
            let mut detail = format!("验收已就绪，等待人工验收（{} 个功能目标）。", ready.len());
            if let Some(dev) = device_hint {
                detail.push_str(&format!(" 需要设备：{}", truncate(&dev, 60)));
            }
            push_unique(
                out,
                DerivedAlert {
                    key: format!(
                        "gate-ready:{}:{}:r{}:g{}",
                        g.project, gate.id, gate.acceptance_round, guide_stamp
                    ),
                    kind: AlertKind::AcceptanceReady,
                    severity: AlertSeverity::Urgent,
                    project: g.project.clone(),
                    task_id: None,
                    gate_id: Some(gate.id.clone()),
                    goal_id: Some(ready[0].to_string()),
                    title: gate.title.clone(),
                    detail,
                },
            );
        }
    }
}

type DepRootKey = (String, String, String);
type DepRootAgg = (AlertSeverity, String, Vec<String>);

fn derive_dependency_alerts(input: &AlertInput<'_>, out: &mut Vec<DerivedAlert>) {
    let tasks_by_project: BTreeMap<&str, Vec<&TaskRecord>> = group_tasks_by_project(input.tasks);
    let graphs_by_project: BTreeMap<&str, &ProjectGraph> = input
        .graphs
        .iter()
        .map(|g| (g.project.as_str(), g))
        .collect();

    // Aggregate by (project, root_kind, root_id) so 10 blocked downstream tasks become
    // ONE digest alert instead of a fan-out storm.
    let mut agg: BTreeMap<DepRootKey, DepRootAgg> = BTreeMap::new();
    for (proj, tasks) in &tasks_by_project {
        let graph_opt = graphs_by_project.get(proj).copied();
        for t in tasks.iter().copied() {
            if t.status != Status::Queued {
                continue;
            }
            if let Some((kind, id, sev, desc)) = queued_blocked_root(t, graph_opt, input.tasks) {
                let entry = agg
                    .entry(((*proj).to_string(), kind, id))
                    .or_insert_with(|| (sev, desc, Vec::new()));
                entry.0 = entry.0.max(sev);
                entry.2.push(t.id.clone());
            }
        }
    }
    for ((proj, kind, root_id), (sev, desc, downstream)) in agg {
        let key = format!("dep-root:{proj}:{kind}:{root_id}");
        push_unique(
            out,
            DerivedAlert {
                key,
                kind: AlertKind::DependencyDigest,
                severity: sev,
                project: proj,
                task_id: None,
                gate_id: None,
                goal_id: None,
                title: "下游任务被阻塞".into(),
                detail: format!(
                    "{} 个下游任务卡在「{}」{}",
                    downstream.len(),
                    desc,
                    if downstream.len() > 1 {
                        "（已聚合，未逐条刷屏）"
                    } else {
                        ""
                    }
                ),
            },
        );
    }
}

/// Find the actionable root cause for a queued-but-blocked task.
fn queued_blocked_root(
    task: &TaskRecord,
    graph: Option<&ProjectGraph>,
    project_tasks: &[TaskRecord],
) -> Option<(String, String, AlertSeverity, String)> {
    let by_id: HashMap<&str, &TaskRecord> =
        project_tasks.iter().map(|t| (t.id.as_str(), t)).collect();
    // 1. Task-level dependency chain: only an actionable upstream issue counts as a root;
    //    pure waiting on queued/running upstream is NOT an alert.
    if !task.depends_on.is_empty() && !is_task_dependencies_met(task, project_tasks) {
        let mut stack: Vec<&str> = task.depends_on.iter().map(String::as_str).collect();
        let mut seen = BTreeSet::new();
        while let Some(dep) = stack.pop() {
            if !seen.insert(dep) {
                continue;
            }
            let Some(up) = by_id.get(dep).copied() else {
                continue;
            };
            if up.status == Status::Done {
                continue;
            }
            if let Some(issue) = task_issue_kind(up) {
                return Some(issue);
            }
            for next in &up.depends_on {
                stack.push(next.as_str());
            }
        }
    }
    // 2. Goal-level blockage: only an actionable root counts.
    //    - Unfinalized auto-draft goals (created by sync for a fresh queued card) are never
    //      a blocker by themselves: is_goal_ready_to_run returns false for them, but that is
    //      just "not dispatched yet", not a stuck condition.
    //    - Only a *hard* upstream gate that this goal actually depends on (goal.depends_on)
    //      is a root. A soft gate (e.g. auto gate-auto-accept, blocking=false) that merely
    //      lists this goal in goal_ids is this task's own acceptance bucket, not a prerequisite,
    //      so it must never make a fresh card report itself as blocked.
    if let (Some(g), Some(goal_id)) = (graph, task.goal_id.as_deref())
        && let Some(goal) = g.goals.iter().find(|x| x.id == goal_id)
        && goal.finalized
        && !is_goal_ready_to_run(goal, g, project_tasks)
    {
        if let Some(issue) = goal_own_issue(goal, project_tasks) {
            let root = goal_tasks_with_issue(goal, project_tasks)
                .and_then(|tid| project_tasks.iter().find(|t| t.id == tid))
                .and_then(task_issue_kind);
            if let Some(root) = root {
                return Some((
                    root.0,
                    root.1,
                    root.2,
                    format!("目标「{}」{issue}", goal.title),
                ));
            }
            return Some((
                "goal-paused".into(),
                goal.id.clone(),
                AlertSeverity::Attention,
                format!("目标「{}」{issue}", goal.title),
            ));
        }
        for gate in &g.gates {
            if !gate.blocking || gate.skip_acceptance || !goal.depends_on.contains(&gate.id) {
                continue;
            }
            if !is_gate_satisfied(gate, project_tasks) {
                return Some((
                    "gate".into(),
                    gate.id.clone(),
                    AlertSeverity::Urgent,
                    format!("前置验收圈「{}」未通过", gate.title),
                ));
            }
        }
    }
    None
}

fn goal_tasks_with_issue(
    goal: &crate::models::GoalNode,
    project_tasks: &[TaskRecord],
) -> Option<String> {
    project_tasks
        .iter()
        .filter(|t| t.goal_id.as_deref() == Some(goal.id.as_str()))
        .find(|t| {
            t.status == Status::Failed
                || t.status == Status::Paused
                || (t.status == Status::Waiting && t.has_open_blocking_questions())
        })
        .map(|t| t.id.clone())
}

/// Map a blocked upstream task to a digest root (kind, id, severity, description).
fn task_issue_kind(t: &TaskRecord) -> Option<(String, String, AlertSeverity, String)> {
    if t.status == Status::Failed {
        return Some((
            "failed".into(),
            t.id.clone(),
            AlertSeverity::Urgent,
            format!("任务「{}」执行失败", t.title),
        ));
    }
    if t.has_open_blocking_questions() {
        return Some((
            "question".into(),
            t.id.clone(),
            AlertSeverity::Urgent,
            format!("任务「{}」有阻塞问题待回复", t.title),
        ));
    }
    if t.status == Status::Paused {
        let reason = t.pause_reason.clone().unwrap_or_else(|| "已暂停".into());
        return Some((
            "paused".into(),
            t.id.clone(),
            AlertSeverity::Attention,
            format!("任务「{}」暂停（{}）", t.title, truncate(&reason, 40)),
        ));
    }
    None
}

fn derive_device_alerts(input: &AlertInput<'_>, out: &mut Vec<DerivedAlert>) {
    for t in input.tasks {
        let Some(wait) = t.wait_on.as_ref() else {
            continue;
        };
        let Some(obs) = input.devices.get(&wait.device_id) else {
            continue;
        };
        if obs.online {
            continue;
        }
        let since = wait.since.unwrap_or(obs.checked_at).min(obs.checked_at);
        let grace_ms = i64::from(
            wait.grace_minutes
                .unwrap_or(input.config.thresholds.device_grace_minutes)
                .max(1),
        ) * 60_000;
        if input.now.saturating_sub(since) < grace_ms {
            continue;
        }
        let minutes = (input.now - since) / 60_000;
        let target = if wait.probe_target.is_empty() {
            String::new()
        } else {
            format!("（{}）", wait.probe_target)
        };
        let detail = format!(
            "等待设备上线：{}{}（已离线约 {} 分钟）",
            wait.label,
            target,
            minutes.max(1)
        );
        push_unique(
            out,
            DerivedAlert {
                key: format!("device:{}:{}:{since}", t.id, wait.device_id),
                kind: AlertKind::DeviceOffline,
                severity: if wait.urgent {
                    AlertSeverity::Urgent
                } else {
                    AlertSeverity::Attention
                },
                project: t.project.clone(),
                task_id: Some(t.id.clone()),
                gate_id: None,
                goal_id: t.goal_id.clone(),
                title: t.title.clone(),
                detail,
            },
        );
    }
}

fn derive_done_digest(input: &AlertInput<'_>, out: &mut Vec<DerivedAlert>) {
    let mut by_project: BTreeMap<&str, usize> = BTreeMap::new();
    for t in input.tasks {
        if t.status != Status::Done || t.acknowledged {
            continue;
        }
        if t.needs_review || report_needs_review(t) {
            continue; // covered by done-needs-review
        }
        *by_project.entry(t.project.as_str()).or_insert(0) += 1;
    }
    for (proj, n) in by_project {
        if n == 0 {
            continue;
        }
        push_unique(
            out,
            DerivedAlert {
                key: format!("done-digest:{proj}"),
                kind: AlertKind::DoneDigest,
                severity: AlertSeverity::Info,
                project: proj.to_string(),
                task_id: None,
                gate_id: None,
                goal_id: None,
                title: format!("{n} 张已完成待确认"),
                detail: "普通已完成任务未确认，只进任务台提醒，不弹窗。".to_string(),
            },
        );
    }
}

fn derive_auto_decision_digest(input: &AlertInput<'_>, out: &mut Vec<DerivedAlert>) {
    let day = local_date_key(input.now);
    let mut by_project: BTreeMap<String, usize> = BTreeMap::new();
    for d in input.decisions {
        if local_date_key(d.at) != day {
            continue;
        }
        if !d.source.contains("auto") && !d.action.contains("auto") {
            continue;
        }
        let proj = d.project.clone().unwrap_or_else(|| "全局".to_string());
        *by_project.entry(proj).or_insert(0) += 1;
    }
    for (proj, n) in by_project {
        if n == 0 {
            continue;
        }
        push_unique(
            out,
            DerivedAlert {
                key: format!("auto-decision-digest:{proj}:{day}"),
                kind: AlertKind::AutoDecisionDigest,
                severity: AlertSeverity::Info,
                project: proj.clone(),
                task_id: None,
                gate_id: None,
                goal_id: None,
                title: format!("今日系统自动决策 {n} 条"),
                detail: "系统替你决定了默认项/安全降级，已记录继续，可在决策记录中查看。"
                    .to_string(),
            },
        );
    }
}

fn group_tasks_by_project(tasks: &[TaskRecord]) -> BTreeMap<&str, Vec<&TaskRecord>> {
    let mut map: BTreeMap<&str, Vec<&TaskRecord>> = BTreeMap::new();
    for t in tasks {
        map.entry(t.project.as_str()).or_default().push(t);
    }
    map
}

fn truncate(s: &str, max: usize) -> String {
    if s.chars().count() <= max {
        s.to_string()
    } else {
        let mut out: String = s.chars().take(max).collect();
        out.push('…');
        out
    }
}

// --- Merge derived alerts with persistent state ---

/// Overlay alert_state rows onto freshly derived alerts. Keys whose state row was resolved
/// and have re-derived start a new incident (ack/notify history cleared).
pub fn merge_with_state(
    derived: Vec<DerivedAlert>,
    states: &HashMap<String, AlertStateRow>,
    now: i64,
) -> Vec<Alert> {
    let mut out = Vec::with_capacity(derived.len());
    for d in derived {
        let row = states.get(&d.key);
        let fresh_incident = row.is_some_and(|r| r.resolved_at.is_some());
        let first_seen_at = if fresh_incident {
            now
        } else {
            row.map(|r| r.first_seen_at).unwrap_or(now)
        };
        let acked_at = if fresh_incident {
            None
        } else {
            row.and_then(|r| r.acked_at)
        };
        let notify_count = if fresh_incident {
            0
        } else {
            row.map(|r| r.notify_count).unwrap_or(0)
        };
        let last_notified_at = if fresh_incident {
            None
        } else {
            row.and_then(|r| r.last_notified_at)
        };
        let next_remind_at = if fresh_incident {
            None
        } else {
            row.and_then(|r| r.next_remind_at)
        };
        let snoozed_until = if fresh_incident {
            None
        } else {
            row.and_then(|r| r.snoozed_until)
        };
        let active = acked_at.is_none();
        out.push(Alert {
            key: d.key,
            kind: d.kind,
            severity: d.severity,
            project: d.project,
            task_id: d.task_id,
            gate_id: d.gate_id,
            goal_id: d.goal_id,
            title: d.title,
            detail: d.detail,
            first_seen_at,
            updated_at: now,
            acked_at,
            acked_by: if fresh_incident {
                None
            } else {
                row.and_then(|r| r.acked_by.clone())
            },
            snoozed_until,
            resolved_at: None,
            resolve_reason: None,
            notify_count,
            last_notified_at,
            next_remind_at,
            active,
        });
    }
    out
}

/// Rows whose condition disappeared get resolved_at so history is preserved.
pub fn resolve_stale_states(
    states: &HashMap<String, AlertStateRow>,
    active_keys: &BTreeSet<String>,
    now: i64,
) -> Vec<AlertStateRow> {
    let mut updated = Vec::new();
    for (key, row) in states {
        if active_keys.contains(key) || row.resolved_at.is_some() {
            continue;
        }
        let mut next = row.clone();
        next.resolved_at = Some(now);
        next.resolve_reason = Some("condition cleared".into());
        updated.push(next);
    }
    updated
}

/// Reconcile derived alerts into the persistent overlay: returns rows to upsert and rows
/// to resolve. Only writes when something actually changed (keeps 5s GUI polling cheap).
pub fn reconcile_state_rows(
    derived: &[DerivedAlert],
    states: &HashMap<String, AlertStateRow>,
    now: i64,
) -> (Vec<AlertStateRow>, Vec<AlertStateRow>) {
    let mut upserts = Vec::new();
    let mut active_keys: BTreeSet<String> = BTreeSet::new();
    for d in derived {
        active_keys.insert(d.key.clone());
        let json = serde_json::to_string(d).unwrap_or_default();
        match states.get(&d.key) {
            Some(row) if row.resolved_at.is_none() => {
                if row.alert_json != json || now.saturating_sub(row.last_seen_at) > 60_000 {
                    let mut next = row.clone();
                    next.alert_json = json;
                    next.last_seen_at = now;
                    upserts.push(next);
                }
            }
            _ => {
                upserts.push(AlertStateRow::new(d.key.clone(), json, now));
            }
        }
    }
    let resolved = resolve_stale_states(states, &active_keys, now);
    (upserts, resolved)
}

/// Counts over the merged alert set (unread = active, not acked, and not currently snoozed).
/// A snoozed alert stays active in the list but leaves the unread badge until the snooze
/// expires, so clicking "稍后" gives immediate visible feedback in the counts.
pub fn count_alerts(alerts: &[Alert], now: i64) -> AlertCounts {
    let mut counts = AlertCounts::default();
    for a in alerts {
        counts.total += 1;
        if !a.active || a.snoozed_until.is_some_and(|u| u > now) {
            continue;
        }
        counts.unread += 1;
        match a.severity {
            AlertSeverity::Urgent => counts.urgent += 1,
            AlertSeverity::Attention => counts.attention += 1,
            AlertSeverity::Info => counts.info += 1,
        }
    }
    counts
}

// --- Delivery planning (pure) ---

/// Sort key so the most important alert is delivered first when multiple are due.
fn priority(alert: &Alert) -> (u8, u8, i64) {
    let sev = match alert.severity {
        AlertSeverity::Urgent => 3u8,
        AlertSeverity::Attention => 2,
        AlertSeverity::Info => 1,
    };
    let kind = match alert.kind {
        AlertKind::Failed
        | AlertKind::AcceptanceBlocked
        | AlertKind::RetryCap
        | AlertKind::NoVerdict => 3u8,
        AlertKind::AcceptanceReady | AlertKind::WaitingQuestion | AlertKind::AutoPaused => 2,
        AlertKind::DeviceOffline | AlertKind::DependencyDigest => 1,
        _ => 0,
    };
    (sev, kind, -alert.first_seen_at)
}

fn is_due(alert: &Alert, max_reminders: u32, now: i64) -> bool {
    if !alert.active || alert.acked_at.is_some() {
        return false;
    }
    if alert.snoozed_until.is_some_and(|u| u > now) {
        return false;
    }
    if alert.notify_count >= max_reminders {
        return false;
    }
    if alert.notify_count == 0 {
        return true;
    }
    alert.next_remind_at.is_some_and(|n| n <= now)
}

/// Next repeat timestamp after this delivery; None once max_reminders is reached.
pub fn next_remind(alert: &Alert, config: &NotifyConfig, now: i64) -> Option<i64> {
    if alert.notify_count >= config.thresholds.max_reminders {
        return None;
    }
    let repeats = match alert.severity {
        AlertSeverity::Urgent => &config.thresholds.urgent_repeat_min,
        AlertSeverity::Attention => &config.thresholds.attention_repeat_min,
        AlertSeverity::Info => return None,
    };
    let idx = (alert.notify_count as usize).saturating_sub(1);
    let step = repeats
        .get(idx)
        .or_else(|| repeats.last())
        .copied()
        .unwrap_or(120);
    Some(now + i64::from(step) * 60_000)
}

/// Decide which alerts to deliver this tick and through which channels, applying the
/// per-project urgent cap and the global popup/notify-send rate limits.
pub fn plan_notifications(
    alerts: &[Alert],
    config: &NotifyConfig,
    limiter: &DeliveryLimiter,
    now: i64,
) -> NotifyPlan {
    let mut plan = NotifyPlan::default();
    if !config.os_enabled() {
        return plan;
    }
    // 1. All due, OS-eligible alerts (info and digests are GUI-only).
    let mut due: Vec<&Alert> = alerts
        .iter()
        .filter(|a| {
            a.severity != AlertSeverity::Info
                && !matches!(
                    a.kind,
                    AlertKind::DoneDigest | AlertKind::AutoDecisionDigest
                )
        })
        .filter(|a| is_due(a, config.thresholds.max_reminders, now))
        .collect();
    due.sort_by_key(|a| priority(a));
    if due.is_empty() {
        return plan;
    }

    // 2. Per-project urgent cap: if a project already has an un-acked notified urgent,
    //    other due urgents for that project stay in the GUI this tick.
    let mut notified_urgent: HashMap<&str, &Alert> = HashMap::new();
    for a in alerts {
        if a.severity == AlertSeverity::Urgent
            && a.active
            && a.notify_count > 0
            && a.acked_at.is_none()
        {
            notified_urgent.entry(a.project.as_str()).or_insert(a);
        }
    }
    let mut allowed: Vec<&Alert> = Vec::new();
    for a in due {
        if a.severity == AlertSeverity::Urgent
            && let Some(existing) = notified_urgent.get(a.project.as_str())
            && existing.key != a.key
        {
            continue;
        }
        allowed.push(a);
    }
    if allowed.is_empty() {
        return plan;
    }

    // 3. Coalesce window: skip OS delivery if a batch fired very recently (GUI already
    //    shows them; the next tick after the window will retry).
    if limiter.last_batch_at.is_some_and(|t| {
        now.saturating_sub(t) < i64::from(config.thresholds.coalesce_seconds) * 1000
    }) {
        return plan;
    }

    // 4. Channel decisions.
    let popup_allowed = config.channels.popup_window
        && !config.quiet_hours.mute_popups
        && popup_eligible(&allowed, config, limiter, now);
    let notify_send_allowed = config.channels.notify_send;
    let sound_allowed = config.channels.sound
        && allowed.iter().any(|a| a.severity == AlertSeverity::Urgent)
        && !limiter.dnd
        && !config.quiet_hours.sound_active_at(now)
        && limiter
            .last_sound_at
            .is_none_or(|t| now.saturating_sub(t) >= 60_000);

    for a in &allowed {
        plan.deliveries.push(NotifyDecision {
            key: a.key.clone(),
            kind: a.kind,
            severity: a.severity,
            project: a.project.clone(),
            title: a.title.clone(),
            detail: a.detail.clone(),
        });
    }
    if popup_allowed {
        plan.popup_text = Some(popup_message(&allowed));
    }
    if notify_send_allowed {
        let top = allowed.iter().max_by_key(|a| priority(a)).unwrap();
        plan.notify_send_text = Some(notify_send_message(&allowed));
        plan.notify_send_urgency = Some(top.severity);
    }
    plan.play_sound = sound_allowed;
    plan
}

fn popup_eligible(
    allowed: &[&Alert],
    config: &NotifyConfig,
    limiter: &DeliveryLimiter,
    now: i64,
) -> bool {
    let Some(top) = allowed.iter().max_by_key(|a| priority(a)) else {
        return false;
    };
    // DND policy: urgent bypasses by default, attention respects DND unless configured.
    if limiter.dnd {
        let bypass = match top.severity {
            AlertSeverity::Urgent => config.bypass_dnd.urgent,
            AlertSeverity::Attention => config.bypass_dnd.attention,
            AlertSeverity::Info => false,
        };
        if !bypass {
            return false;
        }
    }
    if limiter.popup_busy_until > now {
        return false;
    }
    if limiter.last_popup_at.is_some_and(|t| {
        now.saturating_sub(t) < i64::from(config.thresholds.popup_min_gap_seconds) * 1000
    }) {
        return false;
    }
    let hour_ago = now - 3_600_000;
    let recent = limiter
        .popup_times_last_hour
        .iter()
        .filter(|&&t| t >= hour_ago)
        .count();
    recent < config.thresholds.popup_max_per_hour as usize
}

fn popup_message(allowed: &[&Alert]) -> String {
    let top = allowed.iter().max_by_key(|a| priority(a)).unwrap();
    if allowed.len() == 1 {
        format!(
            "任务台：{} — {}",
            truncate(&top.title, 40),
            truncate(&top.detail, 90)
        )
    } else {
        format!(
            "任务台：共 {} 项待处理 — {}（另有 {} 项）",
            allowed.len(),
            truncate(&top.title, 40),
            allowed.len() - 1
        )
    }
}

fn notify_send_message(allowed: &[&Alert]) -> String {
    let top = allowed.iter().max_by_key(|a| priority(a)).unwrap();
    if allowed.len() == 1 {
        format!(
            "{} — {}",
            truncate(&top.title, 60),
            truncate(&top.detail, 120)
        )
    } else {
        format!(
            "任务台：共 {} 项待处理 — {}（另有 {} 项）",
            allowed.len(),
            truncate(&top.title, 60),
            allowed.len() - 1
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::{
        AcceptanceGate, GateDecision, GateVerdict, GoalNode, ManualAcceptanceGuide, PauseSource,
        ProjectGraph,
    };

    fn task(id: &str, status: Status) -> TaskRecord {
        TaskRecord {
            id: id.into(),
            title: format!("任务 {id}"),
            content: String::new(),
            status,
            project: "/p".into(),
            directory: "/p".into(),
            run_mode: crate::models::RunMode::Cwd,
            needs_review: false,
            acknowledged: false,
            auto_retries: 0,
            questions: Vec::new(),
            created_at: 1,
            updated_at: 2,
            ..Default::default()
        }
    }

    fn gate(id: &str, state: AcceptanceState, goals: &[&str]) -> AcceptanceGate {
        AcceptanceGate {
            id: id.into(),
            title: "验收".into(),
            goal_ids: goals.iter().map(|s| s.to_string()).collect(),
            blocking: true,
            decisions: BTreeMap::new(),
            order: 0,
            acceptance_session_id: None,
            acceptance_model: None,
            acceptance_state: state,
            acceptance_round: 0,
            acceptance_nudge_count: 0,
            acceptance_auto_retries: 0,
            acceptance_last_note: None,
            manual_guide: None,
            skip_acceptance: false,
            auto_accept: false,
            review_window_until: None,
            risk_notes: Vec::new(),
            safety_sensitive: false,
            created_at: 1,
            updated_at: 2,
        }
    }

    fn input<'a>(
        tasks: &'a [TaskRecord],
        graphs: &'a [ProjectGraph],
        decisions: &'a [AutoDecision],
        devices: &'a BTreeMap<String, DeviceObservation>,
        now: i64,
    ) -> AlertInput<'a> {
        AlertInput {
            tasks,
            graphs,
            decisions,
            devices,
            config: NotifyConfig::default(),
            now,
        }
    }

    #[test]
    fn blocking_question_is_urgent_and_has_stable_key() {
        let mut t = task("t1", Status::Waiting);
        t.questions.push(crate::models::TaskQuestion {
            id: "q1".into(),
            text: "需要你拍板".into(),
            recommendation: None,
            blocking: true,
            at: 10,
            answer: None,
            safety: None,
            default_answer: None,
            options: Vec::new(),
            deadline_at: None,
        });
        let out = derive_alerts(&input(&[t], &[], &[], &BTreeMap::new(), 1_000_000));
        assert_eq!(out.len(), 1);
        assert_eq!(out[0].key, "question:t1:q1");
        assert_eq!(out[0].severity, AlertSeverity::Urgent);
        assert_eq!(out[0].kind, AlertKind::WaitingQuestion);
    }

    #[test]
    fn non_blocking_question_is_attention() {
        let mut t = task("t2", Status::Running);
        t.questions.push(crate::models::TaskQuestion {
            id: "q9".into(),
            text: "确认颜色".into(),
            recommendation: None,
            blocking: false,
            at: 10,
            answer: None,
            safety: None,
            default_answer: None,
            options: Vec::new(),
            deadline_at: None,
        });
        let out = derive_alerts(&input(&[t], &[], &[], &BTreeMap::new(), 1000));
        assert_eq!(out[0].severity, AlertSeverity::Attention);
        assert_eq!(out[0].key, "question:t2:q9");
    }

    #[test]
    fn answered_question_clears_alert() {
        let mut t = task("t1", Status::Running);
        t.questions.push(crate::models::TaskQuestion {
            id: "q1".into(),
            text: "x".into(),
            recommendation: None,
            blocking: false,
            at: 10,
            answer: Some(crate::models::QuestionAnswer::user("ok", 99)),
            safety: None,
            default_answer: None,
            options: Vec::new(),
            deadline_at: None,
        });
        let out = derive_alerts(&input(&[t], &[], &[], &BTreeMap::new(), 1000));
        assert!(out.is_empty());
    }

    #[test]
    fn user_pause_never_alerts() {
        let mut t = task("t1", Status::Paused);
        t.pause_reason = Some("用户手动暂停".into());
        t.pause_source = Some(PauseSource::User);
        let out = derive_alerts(&input(&[t], &[], &[], &BTreeMap::new(), 1000));
        assert!(out.is_empty(), "user pause must be silent: {out:?}");
    }

    #[test]
    fn system_pause_alerts_with_reason_hash() {
        let mut t = task("t1", Status::Paused);
        t.pause_reason = Some("盘点成果已交付两轮，停止重复重试".into());
        let out = derive_alerts(&input(&[t], &[], &[], &BTreeMap::new(), 1000));
        assert_eq!(out.len(), 1);
        assert_eq!(out[0].kind, AlertKind::AutoPaused);
        assert_eq!(out[0].severity, AlertSeverity::Urgent);
        assert!(out[0].key.starts_with("auto-paused:t1:"));
    }

    #[test]
    fn no_verdict_and_retry_cap_classified() {
        let mut t = task("t1", Status::Paused);
        t.pause_reason =
            Some("测试会话结束回复但未提交正式裁决（pass/reject），已暂停等待人工处理".into());
        let out = derive_alerts(&input(&[t], &[], &[], &BTreeMap::new(), 1000));
        assert_eq!(out[0].kind, AlertKind::NoVerdict);

        let mut t2 = task("t2", Status::Paused);
        t2.pause_reason =
            Some("开发↔测试往返达到熔断上限（3 轮），测试仍发现问题，已暂停等待人工处理".into());
        let out2 = derive_alerts(&input(&[t2], &[], &[], &BTreeMap::new(), 1000));
        assert_eq!(out2[0].kind, AlertKind::RetryCap);
    }

    #[test]
    fn failed_task_is_urgent() {
        let mut t = task("t1", Status::Failed);
        t.push_report(crate::models::TaskReport {
            text: "重试 3 次失败".into(),
            at: 50,
            status: Some("failed".into()),
            evidence: None,
        });
        let out = derive_alerts(&input(&[t], &[], &[], &BTreeMap::new(), 1000));
        assert_eq!(out.len(), 1);
        assert_eq!(out[0].kind, AlertKind::Failed);
        assert_eq!(out[0].key, "failed:t1:50");
    }

    #[test]
    fn done_needs_review_alerts_but_plain_done_goes_to_digest() {
        let mut t = task("t1", Status::Done);
        t.needs_review = true;
        let out = derive_alerts(&input(&[t], &[], &[], &BTreeMap::new(), 1000));
        assert_eq!(out[0].kind, AlertKind::DoneNeedsReview);

        let t2 = task("t2", Status::Done);
        let out2 = derive_alerts(&input(&[t2], &[], &[], &BTreeMap::new(), 1000));
        assert_eq!(out2[0].kind, AlertKind::DoneDigest);
        assert_eq!(out2[0].severity, AlertSeverity::Info);
    }

    #[test]
    fn accepted_residual_ready_gate_does_not_alert() {
        let mut gt = gate("g1", AcceptanceState::ReadyForHuman, &["goal1"]);
        gt.decisions.insert(
            "goal1".into(),
            GateDecision {
                verdict: GateVerdict::Accepted,
                note: None,
                at: 10,
                source: None,
                approved_by: None,
            },
        );
        let mut goal = GoalNode {
            id: "goal1".into(),
            title: "目标".into(),
            ..Default::default()
        };
        goal.finalized = true;
        let mut t = task("t1", Status::Done);
        t.goal_id = Some("goal1".into());
        let graph = ProjectGraph {
            project: "/p".into(),
            goals: vec![goal],
            gates: vec![gt],
            updated_at: 10,
            requirements: Vec::new(),
            last_structure_review: None,
        };
        let out: Vec<_> = derive_alerts(&input(&[t], &[graph], &[], &BTreeMap::new(), 1000))
            .into_iter()
            .filter(|a| !matches!(a.kind, AlertKind::DoneDigest))
            .collect();
        assert!(out.is_empty(), "accepted residual must be silent: {out:?}");
    }

    #[test]
    fn ready_gate_with_unaccepted_goal_alerts_and_includes_device_hint() {
        let mut gt = gate("g1", AcceptanceState::ReadyForHuman, &["goal1"]);
        gt.manual_guide = Some(ManualAcceptanceGuide {
            device_notes: "PICO 头显 192.168.1.5:5555".into(),
            launch: vec!["echo hi".into()],
            features: Vec::new(),
            reading_list: Vec::new(),
            pass_criteria: vec!["ok".into()],
            changed_files: "a".into(),
            not_done: "无".into(),
            updated_at: 10,
            startup: None,
            running_services: None,
            restart_guide: None,
            user_steps: None,
        });
        let mut goal = GoalNode {
            id: "goal1".into(),
            title: "目标".into(),
            ..Default::default()
        };
        goal.finalized = true;
        let mut t = task("t1", Status::Done);
        t.goal_id = Some("goal1".into());
        let graph = ProjectGraph {
            project: "/p".into(),
            goals: vec![goal],
            gates: vec![gt],
            updated_at: 10,
            requirements: Vec::new(),
            last_structure_review: None,
        };
        let out: Vec<_> = derive_alerts(&input(&[t], &[graph], &[], &BTreeMap::new(), 1000))
            .into_iter()
            .filter(|a| !matches!(a.kind, AlertKind::DoneDigest))
            .collect();
        assert_eq!(out.len(), 1);
        assert_eq!(out[0].kind, AlertKind::AcceptanceReady);
        assert!(out[0].detail.contains("PICO"));
        assert!(out[0].key.starts_with("gate-ready:/p:g1:"));
    }

    #[test]
    fn blocked_gate_alerts() {
        let mut gt = gate("g1", AcceptanceState::Blocked, &["goal1"]);
        gt.acceptance_round = 2;
        gt.acceptance_last_note = Some("外环打回达到上限".into());
        let graph = ProjectGraph {
            project: "/p".into(),
            goals: Vec::new(),
            gates: vec![gt],
            updated_at: 10,
            requirements: Vec::new(),
            last_structure_review: None,
        };
        let out = derive_alerts(&input(&[], &[graph], &[], &BTreeMap::new(), 1000));
        assert_eq!(out[0].kind, AlertKind::AcceptanceBlocked);
        assert_eq!(out[0].key, "gate-blocked:/p:g1:r2");
    }

    #[test]
    fn device_offline_after_grace_alerts_and_online_is_silent() {
        let mut t = task("t1", Status::Waiting);
        t.wait_on = Some(crate::models::DeviceWait {
            device_id: "pico".into(),
            label: "PICO 头显".into(),
            probe_kind: "tcp".into(),
            probe_target: "192.168.1.5:5555".into(),
            since: Some(500),
            grace_minutes: Some(5),
            hint: None,
            urgent: true,
        });
        let mut devices = BTreeMap::new();
        devices.insert(
            "pico".into(),
            DeviceObservation {
                device_id: "pico".into(),
                online: false,
                since: 500,
                checked_at: 600,
                source: "probe".into(),
            },
        );
        let out = derive_alerts(&input(&[t.clone()], &[], &[], &devices, 1_000_000));
        assert_eq!(out.len(), 1);
        assert_eq!(out[0].kind, AlertKind::DeviceOffline);

        devices.insert(
            "pico".into(),
            DeviceObservation {
                device_id: "pico".into(),
                online: true,
                since: 500,
                checked_at: 600,
                source: "probe".into(),
            },
        );
        let out2 = derive_alerts(&input(&[t], &[], &[], &devices, 1_000_000));
        assert!(out2.is_empty());
    }

    #[test]
    fn ten_downstream_produce_one_digest() {
        let mut root = task("root", Status::Paused);
        root.pause_reason =
            Some("开发↔测试往返达到熔断上限（3 轮），测试仍发现问题，已暂停等待人工处理".into());
        root.pause_source = Some(PauseSource::Engine);
        let mut tasks = vec![root];
        for i in 0..10 {
            let mut d = task(&format!("d{i}"), Status::Queued);
            d.depends_on = vec!["root".into()];
            tasks.push(d);
        }
        let out = derive_alerts(&input(&tasks, &[], &[], &BTreeMap::new(), 1000));
        let digests: Vec<_> = out
            .iter()
            .filter(|a| a.kind == AlertKind::DependencyDigest)
            .collect();
        assert_eq!(digests.len(), 1, "must aggregate into one alert: {out:?}");
        assert!(digests[0].detail.contains("10 个下游任务"));
    }

    #[test]
    fn pure_dependency_wait_on_running_task_is_silent() {
        let running = task("root", Status::Running);
        let mut d = task("d0", Status::Queued);
        d.depends_on = vec!["root".into()];
        let out = derive_alerts(&input(&[running, d], &[], &[], &BTreeMap::new(), 1000));
        assert!(out.is_empty(), "pure waiting must not alert: {out:?}");
    }

    #[test]
    fn fresh_queued_card_with_unfinalized_goal_and_soft_auto_gate_is_silent() {
        let goal = GoalNode {
            id: "goal-auto-1".into(),
            title: "自动目标".into(),
            finalized: false,
            ..Default::default()
        };
        let mut gt = gate("gate-auto-accept", AcceptanceState::Idle, &["goal-auto-1"]);
        gt.title = "阶段验收".into();
        gt.blocking = false;
        let graph = ProjectGraph {
            project: "/p".into(),
            goals: vec![goal],
            gates: vec![gt],
            updated_at: 10,
            requirements: Vec::new(),
            last_structure_review: None,
        };
        let mut t = task("t1", Status::Queued);
        t.goal_id = Some("goal-auto-1".into());
        let out = derive_alerts(&input(&[t], &[graph], &[], &BTreeMap::new(), 1000));
        assert!(
            out.iter().all(|a| a.kind != AlertKind::DependencyDigest),
            "fresh queued card must not alert itself: {out:?}"
        );
    }

    #[test]
    fn finalized_goal_with_soft_self_gate_is_silent() {
        let mut goal = GoalNode {
            id: "goal1".into(),
            title: "目标1".into(),
            ..Default::default()
        };
        goal.finalized = true;
        // Soft auto gate that merely lists this goal as its own acceptance bucket.
        let mut gt = gate("gate-auto-accept", AcceptanceState::Idle, &["goal1"]);
        gt.title = "阶段验收".into();
        gt.blocking = false;
        let graph = ProjectGraph {
            project: "/p".into(),
            goals: vec![goal],
            gates: vec![gt],
            updated_at: 10,
            requirements: Vec::new(),
            last_structure_review: None,
        };
        let mut t = task("t1", Status::Queued);
        t.goal_id = Some("goal1".into());
        let out = derive_alerts(&input(&[t], &[graph], &[], &BTreeMap::new(), 1000));
        assert!(
            out.iter().all(|a| a.kind != AlertKind::DependencyDigest),
            "a soft gate listing the goal itself must not block it: {out:?}"
        );
    }

    #[test]
    fn finalized_goal_blocked_by_hard_upstream_gate_alerts() {
        let mut g1 = GoalNode {
            id: "goal1".into(),
            title: "目标1".into(),
            ..Default::default()
        };
        g1.finalized = true;
        let mut g2 = GoalNode {
            id: "goal2".into(),
            title: "目标2".into(),
            ..Default::default()
        };
        g2.finalized = true;
        g2.depends_on = vec!["gate-hard".into()];
        let gt = gate("gate-hard", AcceptanceState::Idle, &["goal1"]);
        // blocking = true by helper default: the gate needs goal1 explicitly Accepted.
        let graph = ProjectGraph {
            project: "/p".into(),
            goals: vec![g1, g2],
            gates: vec![gt],
            updated_at: 10,
            requirements: Vec::new(),
            last_structure_review: None,
        };
        let mut t1 = task("t1", Status::Queued);
        t1.goal_id = Some("goal1".into());
        let mut t2 = task("t2", Status::Queued);
        t2.goal_id = Some("goal2".into());
        let out = derive_alerts(&input(&[t1, t2], &[graph], &[], &BTreeMap::new(), 1000));
        let digests: Vec<_> = out
            .iter()
            .filter(|a| a.kind == AlertKind::DependencyDigest)
            .collect();
        assert_eq!(digests.len(), 1, "hard gate root must alert: {out:?}");
        assert_eq!(digests[0].key, "dep-root:/p:gate:gate-hard");
        assert_eq!(digests[0].severity, AlertSeverity::Urgent);
    }

    #[test]
    fn snoozed_alert_leaves_unread_counts_until_snooze_expires() {
        let key = "question:t1:q1";
        let d = vec![DerivedAlert {
            key: key.into(),
            kind: AlertKind::WaitingQuestion,
            severity: AlertSeverity::Urgent,
            project: "/p".into(),
            task_id: Some("t1".into()),
            gate_id: None,
            goal_id: None,
            title: "t".into(),
            detail: "d".into(),
        }];
        let mut states = HashMap::new();
        let mut row = AlertStateRow::new(key.into(), "{}".into(), 100);
        row.snoozed_until = Some(5_000);
        row.next_remind_at = Some(5_000);
        states.insert(key.to_string(), row);
        let merged = merge_with_state(d, &states, 1_000);
        let snoozed = count_alerts(&merged, 1_000);
        assert_eq!((snoozed.total, snoozed.unread, snoozed.urgent), (1, 0, 0));
        let after = count_alerts(&merged, 6_000);
        assert_eq!((after.total, after.unread, after.urgent), (1, 1, 1));
    }

    #[test]
    fn merge_with_state_keeps_ack_and_notify_count() {
        let d = vec![DerivedAlert {
            key: "question:t1:q1".into(),
            kind: AlertKind::WaitingQuestion,
            severity: AlertSeverity::Urgent,
            project: "/p".into(),
            task_id: Some("t1".into()),
            gate_id: None,
            goal_id: None,
            title: "t".into(),
            detail: "d".into(),
        }];
        let mut states = HashMap::new();
        let mut row = AlertStateRow::new("question:t1:q1".into(), "{}".into(), 100);
        row.acked_at = Some(200);
        row.notify_count = 2;
        states.insert("question:t1:q1".into(), row);
        let merged = merge_with_state(d, &states, 300);
        assert_eq!(merged[0].acked_at, Some(200));
        assert_eq!(merged[0].notify_count, 2);
        assert!(!merged[0].active);
    }

    fn mk_alert(key: &str, sev: AlertSeverity, ack: Option<i64>, n: u32) -> Alert {
        Alert {
            key: key.into(),
            kind: AlertKind::WaitingQuestion,
            severity: sev,
            project: "/p".into(),
            task_id: Some("t".into()),
            gate_id: None,
            goal_id: None,
            title: "t".into(),
            detail: "d".into(),
            first_seen_at: 1,
            updated_at: 1,
            acked_at: ack,
            acked_by: None,
            snoozed_until: None,
            resolved_at: None,
            resolve_reason: None,
            notify_count: n,
            last_notified_at: None,
            next_remind_at: None,
            active: ack.is_none(),
        }
    }

    #[test]
    fn plan_suppresses_acked_and_respects_project_cap() {
        let cfg = NotifyConfig::default();
        let limiter = DeliveryLimiter::default();
        let alerts = vec![
            mk_alert("a1", AlertSeverity::Urgent, Some(10), 0),
            mk_alert("a2", AlertSeverity::Urgent, None, 0),
            mk_alert("a3", AlertSeverity::Attention, None, 0),
        ];
        let plan = plan_notifications(&alerts, &cfg, &limiter, 1000);
        let keys: Vec<_> = plan.deliveries.iter().map(|d| d.key.clone()).collect();
        // acked a1 suppressed; a2 picked for the project cap; attention a3 in another
        // project would also be allowed, but same project urgent cap filters it?
        // Spec: cap applies to *urgent* only -> a3 (attention) is still allowed.
        assert!(keys.contains(&"a2".to_string()));
        assert!(!keys.contains(&"a1".to_string()));
        assert!(plan.popup_text.is_some());
    }

    #[test]
    fn second_urgent_same_project_suppressed_while_first_is_being_nagged() {
        let cfg = NotifyConfig::default();
        let limiter2 = DeliveryLimiter {
            last_batch_at: Some(500),
            ..Default::default()
        };
        let mut a2 = mk_alert("a2", AlertSeverity::Urgent, None, 1);
        a2.next_remind_at = Some(500 + 30 * 60_000);
        let a4 = mk_alert("a4", AlertSeverity::Urgent, None, 0);
        let plan2 = plan_notifications(&[a2, a4], &cfg, &limiter2, 10_000);
        // a2 has a future next_remind (not due); a4 blocked by project cap -> nothing due.
        assert!(plan2.deliveries.is_empty(), "{plan2:?}");
    }

    #[test]
    fn repeat_cadence_uses_urgent_schedule_and_stops_after_three() {
        let cfg = NotifyConfig::default();
        let limiter = DeliveryLimiter::default();
        let mut a = mk_alert("k", AlertSeverity::Urgent, None, 1);
        a.next_remind_at = Some(1000 + 30 * 60_000);
        let p1 = plan_notifications(std::slice::from_ref(&a), &cfg, &limiter, 1000 + 29 * 60_000);
        assert!(p1.deliveries.is_empty());
        let p2 = plan_notifications(std::slice::from_ref(&a), &cfg, &limiter, 1000 + 31 * 60_000);
        assert_eq!(p2.deliveries.len(), 1);
        a.notify_count = 2; // after this second delivery the next step is +120m
        let next = next_remind(&a, &cfg, 1000 + 31 * 60_000);
        assert_eq!(next, Some(1000 + 31 * 60_000 + 120 * 60_000));
        a.notify_count = 3;
        a.next_remind_at = Some(1000);
        assert!(next_remind(&a, &cfg, 1000).is_none());
        let p3 = plan_notifications(&[a], &cfg, &limiter, 1000 + 400 * 60_000);
        assert!(p3.deliveries.is_empty(), "max reminders reached");
    }

    #[test]
    fn popup_rate_limited_by_gap_and_hourly_budget() {
        let mut a = mk_alert("k", AlertSeverity::Urgent, None, 0);
        a.kind = AlertKind::Failed;
        let cfg = NotifyConfig::default();
        let limiter = DeliveryLimiter {
            last_popup_at: Some(1000),
            popup_times_last_hour: vec![1000, 2000, 3000, 4000],
            ..Default::default()
        };
        let plan = plan_notifications(std::slice::from_ref(&a), &cfg, &limiter, 1000 + 10_000);
        assert!(
            plan.popup_text.is_none(),
            "popup within 30s gap must be skipped"
        );
        assert!(plan.notify_send_text.is_some(), "notify-send still fires");
        let plan2 = plan_notifications(std::slice::from_ref(&a), &cfg, &limiter, 1000 + 40_000);
        assert!(plan2.popup_text.is_none(), "hourly budget exhausted");
        assert!(plan2.notify_send_text.is_some());
    }

    #[test]
    fn dnd_blocks_attention_popup_but_allows_urgent_bypass() {
        let cfg = NotifyConfig::default();
        let limiter = DeliveryLimiter {
            dnd: true,
            dnd_checked_at: 1,
            ..Default::default()
        };
        let plan_attention = plan_notifications(
            &[mk_alert("a", AlertSeverity::Attention, None, 0)],
            &cfg,
            &limiter,
            1000,
        );
        assert!(plan_attention.popup_text.is_none());
        let plan_urgent = plan_notifications(
            &[mk_alert("u", AlertSeverity::Urgent, None, 0)],
            &cfg,
            &limiter,
            1000,
        );
        assert!(plan_urgent.popup_text.is_some());
    }

    #[test]
    fn sound_only_urgent_and_not_in_quiet_hours() {
        use chrono::TimeZone;
        let mut cfg = NotifyConfig::default();
        cfg.channels.sound = true;
        let noon = chrono::Local
            .with_ymd_and_hms(2026, 12, 25, 12, 0, 0)
            .unwrap()
            .timestamp_millis();
        let limiter = DeliveryLimiter::default();
        let p = plan_notifications(
            &[mk_alert("u", AlertSeverity::Urgent, None, 0)],
            &cfg,
            &limiter,
            noon,
        );
        assert!(p.play_sound);
        let p_info = plan_notifications(
            &[mk_alert("a", AlertSeverity::Attention, None, 0)],
            &cfg,
            &limiter,
            noon,
        );
        assert!(!p_info.play_sound);
        let night = chrono::Local
            .with_ymd_and_hms(2026, 12, 25, 2, 0, 0)
            .unwrap()
            .timestamp_millis();
        let p_night = plan_notifications(
            &[mk_alert("u", AlertSeverity::Urgent, None, 0)],
            &cfg,
            &limiter,
            night,
        );
        assert!(!p_night.play_sound);
    }

    #[test]
    fn is_system_pause_marker_heuristic_covers_legacy() {
        let mut t = task("t", Status::Paused);
        t.pause_reason = Some("最高档模型重试上限后仍失败，等待人工介入".into());
        assert!(is_system_pause(&t));
        t.pause_reason =
            Some("用户回复指向先修复并扩展 agentdesk…待 agentdesk 修复后再继续".into());
        assert!(!is_system_pause(&t));
    }

    #[test]
    fn stale_state_resolved_when_condition_clears() {
        let mut states = HashMap::new();
        let mut row = AlertStateRow::new("question:t1:q1".into(), "{}".into(), 100);
        row.notify_count = 2;
        states.insert("question:t1:q1".into(), row);
        let active = BTreeSet::new();
        let resolved = resolve_stale_states(&states, &active, 500);
        assert_eq!(resolved.len(), 1);
        assert_eq!(resolved[0].resolved_at, Some(500));
    }

    #[test]
    fn stable_hash_is_deterministic_and_short() {
        let h1 = stable_hash("开发↔测试熔断");
        let h2 = stable_hash("开发↔测试熔断");
        assert_eq!(h1, h2);
        assert_eq!(h1.len(), 12);
        assert_ne!(stable_hash("a"), stable_hash("b"));
    }

    #[test]
    fn auto_decision_digest_aggregates_today_only() {
        let mut d = AutoDecision::new(
            "auto-mode-default-applied",
            "auto",
            crate::models::SafetyGateLevel::L0Safe,
            "x",
            1_000_000,
        );
        d.project = Some("/p".into());
        let mut d_old = d.clone();
        d_old.at = 0;
        let out = derive_alerts(&input(&[], &[], &[d, d_old], &BTreeMap::new(), 1_000_000));
        let digests: Vec<_> = out
            .iter()
            .filter(|a| a.kind == AlertKind::AutoDecisionDigest)
            .collect();
        assert_eq!(digests.len(), 1);
        assert_eq!(digests[0].severity, AlertSeverity::Info);
        assert!(digests[0].title.contains("自动决策"));
    }
}
