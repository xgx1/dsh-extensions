//! Schema v3 unified scheduling kernel extensions on TaskManagerEngine:
//! - Dual-schedule & 3-state SystemMode (auto_by_time | locked_manual | locked_auto)
//! - Pending Decisions table with safety-gate classification (strictly NO default L2 auto-approval)
//! - 0-Token deterministic self-check gate & append-only task_evidence
//! - 4-slot batched AI acceptance (07:00 / 11:00 / 14:00 / 19:00 + manual trigger)
//! - Terminal locked_done lock + rework_of task creation
//! - Hybrid isolation worktree merge-preview (git merge-tree) & human-only one-click Merge & Cleanup
//! - Single owner main session + 0 in-flight subagent silent rollover
//! - 4-section stuck-notify alert, structure-review, doc_fingerprints, and decision audit

use crate::bridge::{CreateSessionRequest, DeliverMessageRequest, MessageSourceKind};
use crate::briefs;
use crate::git;
use crate::graph;
use crate::models::{
    AcceptanceBatchRecord, AutoDecision, DecisionRiskLevel, DocFingerprint,
    ErrorCode, ManualAcceptanceGuide, MergeExecuteResult, MergePreviewResult, OrchestratorError,
    OwnerSessionRecord,
    PROJECT_MANAGER_PRESET, PauseSource, PendingDecision, PendingDecisionStatus, RequirementGroup,
    Result, SafetyGateLevel, SelfCheckResult, Status, StructureReviewReport, StuckAlert,
    SystemModeKind, SystemModeView, TaskEvidence, TaskRecord, TaskWorkflowStage,
    classify_safety_gate, now_ms,
};
use crate::orchestrator::TaskManagerEngine;
use chrono::Timelike;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::Path;

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModeUpdateInput {
    #[serde(default)]
    pub action: Option<String>,
    #[serde(default)]
    pub mode: Option<String>,
    #[serde(default)]
    pub work_start_hour: Option<u8>,
    #[serde(default)]
    pub work_end_hour: Option<u8>,
    #[serde(default)]
    pub acceptance_slots: Option<Vec<u8>>,
    #[serde(default)]
    pub auto_ts_enabled: Option<bool>,
    #[serde(default)]
    pub updated_by: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreatePendingDecisionInput {
    pub project: String,
    pub task_id: String,
    pub question: String,
    pub purpose: String,
    pub recommended_default: String,
    #[serde(default)]
    pub risk_level: Option<DecisionRiskLevel>,
    #[serde(default)]
    pub blocking: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolveDecisionItem {
    pub id: String,
    #[serde(default)]
    pub user_answer: Option<String>,
    #[serde(default)]
    pub confirm_default: bool,
    #[serde(default)]
    pub dismiss: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolveDecisionsResult {
    pub ok: bool,
    pub resolved: Vec<PendingDecision>,
    pub woken_projects: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BatchAcceptanceTriggerResult {
    pub ok: bool,
    pub slot_hour: u8,
    pub trigger: String,
    pub batches: Vec<AcceptanceBatchRecord>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BatchVerdictResult {
    pub ok: bool,
    pub task: TaskRecord,
    pub paused_downstream: Vec<String>,
    pub woken_dev_session: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RolloverResult {
    pub ok: bool,
    pub project: String,
    pub prev_session_id: Option<String>,
    pub new_session_id: String,
    pub rollover_count: u32,
    pub brief_path: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateRequirementInput {
    pub project: String,
    pub title: String,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub doc_path: Option<String>,
    #[serde(default)]
    pub doc_fingerprint: Option<String>,
}

impl TaskManagerEngine {
    pub fn local_hour_now() -> u8 {
        chrono::Local::now().hour() as u8
    }

    pub fn current_system_mode_view(&self) -> SystemModeView {
        let state = self.store.load_system_mode().unwrap_or_default();
        state.to_view(Self::local_hour_now())
    }

    pub fn update_or_cycle_system_mode(&self, input: ModeUpdateInput) -> Result<SystemModeView> {
        let mut state = self.store.load_system_mode()?;
        let prev_mode = state.mode;
        let action = input
            .action
            .as_deref()
            .map(|s| s.trim().to_ascii_lowercase());

        match action.as_deref() {
            Some("cycle") => {
                state.mode = state.mode.cycle_next();
            }
            Some("set") | None => {
                if let Some(raw_mode) = input.mode.as_deref() {
                    let parsed = SystemModeKind::parse(raw_mode).ok_or_else(|| {
                        OrchestratorError::new(
                            ErrorCode::InvalidInput,
                            format!(
                                "invalid mode {raw_mode:?}; expected auto_by_time | locked_manual | locked_auto"
                            ),
                        )
                    })?;
                    state.mode = parsed;
                }
            }
            Some(other) => {
                return Err(OrchestratorError::new(
                    ErrorCode::InvalidInput,
                    format!("unsupported mode action {other:?}; expected cycle | set"),
                ));
            }
        }

        if let Some(start_h) = input.work_start_hour {
            if start_h > 23 {
                return Err(OrchestratorError::new(
                    ErrorCode::InvalidInput,
                    "workStartHour must be 0..=23",
                ));
            }
            state.work_start_hour = start_h;
        }
        if let Some(end_h) = input.work_end_hour {
            if end_h > 23 {
                return Err(OrchestratorError::new(
                    ErrorCode::InvalidInput,
                    "workEndHour must be 0..=23",
                ));
            }
            state.work_end_hour = end_h;
        }
        if let Some(slots) = input.acceptance_slots {
            if slots.is_empty() || slots.iter().any(|&h| h > 23) {
                return Err(OrchestratorError::new(
                    ErrorCode::InvalidInput,
                    "acceptanceSlots must be non-empty hours in 0..=23",
                ));
            }
            let mut norm = slots;
            norm.sort_unstable();
            norm.dedup();
            state.acceptance_slots = norm;
        }
        if let Some(auto_ts) = input.auto_ts_enabled {
            state.auto_ts_enabled = auto_ts;
        }

        state.updated_at = now_ms();
        state.updated_by = input
            .updated_by
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("user")
            .to_string();
        self.store.save_system_mode(&state)?;

        let view = state.to_view(Self::local_hour_now());
        let audit = AutoDecision::new(
            "mode-change",
            "user",
            SafetyGateLevel::L0Safe,
            format!(
                "mode {} -> {} (effective={}, auto_ts={})",
                prev_mode.as_str(),
                state.mode.as_str(),
                view.effective_mode.as_str(),
                state.auto_ts_enabled
            ),
            state.updated_at,
        );
        let _ = self.store.append_decision_audit(&audit);
        Ok(view)
    }

    pub async fn record_pending_decision(
        &self,
        input: CreatePendingDecisionInput,
    ) -> Result<PendingDecision> {
        let q = input.question.trim();
        let purpose = input.purpose.trim();
        let default_ans = input.recommended_default.trim();
        if input.project.trim().is_empty() || input.task_id.trim().is_empty()
            || q.is_empty() || purpose.is_empty() || default_ans.is_empty() {
            return Err(OrchestratorError::new(
                ErrorCode::InvalidInput,
                "project, taskId, question, purpose, and recommendedDefault are required",
            ));
        }
        let safety = classify_safety_gate(&format!("{q} {purpose} {default_ans}"));
        let risk = input.risk_level.unwrap_or(match safety {
            SafetyGateLevel::L3Destructive => DecisionRiskLevel::Destructive,
            SafetyGateLevel::L2Restricted => DecisionRiskLevel::High,
            SafetyGateLevel::L1Review => DecisionRiskLevel::Medium,
            SafetyGateLevel::L0Safe => DecisionRiskLevel::Low,
        });
        let task = self.store.find_task_any_id(input.task_id.trim())?;
        if task.as_ref().is_some_and(|t| t.project != input.project.trim()) {
            return Err(OrchestratorError::new(ErrorCode::InvalidInput, "task does not belong to this project"));
        }
        let stamp = now_ms();
        let decision = PendingDecision {
            id: format!("pd-{}", uuid::Uuid::new_v4().simple()),
            project: input.project.trim().to_string(),
            task_id: task.as_ref().map_or(input.task_id.trim(), |t| &t.id).to_string(),
            question: q.to_string(),
            purpose: purpose.to_string(),
            recommended_default: default_ans.to_string(),
            risk_level: risk,
            status: PendingDecisionStatus::Pending,
            blocking: input.blocking || risk.is_high_risk() || !safety.allows_auto_proceed(),
            user_answer: None,
            auto_applied: false,
            created_at: stamp,
            resolved_at: None,
        };
        let _task_guard = self.task_locks.lock(&decision.task_id).await;
        self.store.upsert_pending_decision(&decision)?;

        if decision.blocking {
            if let Some(t) = task
                && !t.locked_done
                && let Ok(updated) = self.store.mutate_task(&t.id, |rec| {
                    rec.status = Status::Paused;
                    rec.workflow_stage = Some(TaskWorkflowStage::Paused);
                    rec.pause_source = Some(PauseSource::Engine);
                    rec.paused_at = Some(stamp);
                    rec.pause_reason = Some(format!(
                        "阻塞决策（{} / {}）：需人类拍板「{}」",
                        safety.as_str(),
                        risk.as_str(),
                        decision.question
                    ));
                    Ok(())
                })
            {
                crate::orchestrator::notify_user_auto_paused(&updated);
            }
            let audit = AutoDecision::new(
                "safety-gate-pause",
                "system",
                safety,
                format!(
                    "paused branch {} for blocking decision: {}",
                    decision.task_id, decision.question
                ),
                stamp,
            )
            .for_project(&decision.project)
            .for_task(&decision.task_id);
            let _ = self.store.append_decision_audit(&audit);
        }

        Ok(decision)
    }

    pub async fn resolve_pending_decisions(
        &self,
        items: Vec<ResolveDecisionItem>,
    ) -> Result<ResolveDecisionsResult> {
        if items.is_empty() {
            return Err(OrchestratorError::new(
                ErrorCode::InvalidInput,
                "items must be a non-empty list of decision resolutions",
            ));
        }
        let guard = self.console_locks.lock("pending-decisions").await;
        let stamp = now_ms();
        let mut resolved = Vec::<PendingDecision>::new();
        let mut by_project: BTreeMap<String, Vec<PendingDecision>> = BTreeMap::new();

        for item in items {
            let Some(mut pd) = self.store.get_pending_decision(&item.id)? else {
                return Err(OrchestratorError::new(
                    ErrorCode::QuestionNotFound,
                    format!("pending decision {} not found", item.id),
                ));
            };
            if !matches!(pd.status, PendingDecisionStatus::Pending | PendingDecisionStatus::AutoApplied)
                || resolved.iter().any(|d| d.id == pd.id)
            {
                return Err(OrchestratorError::new(ErrorCode::AlreadyAnswered,
                    format!("decision {} already answered", item.id)));
            }
            let ans = item.user_answer.as_deref().unwrap_or_default().trim();
            if item.dismiss || item.confirm_default || ans.is_empty() {
                return Err(OrchestratorError::new(ErrorCode::InvalidInput,
                    format!("decision {} requires a non-empty userAnswer", item.id)));
            }
            pd.status = if ans == pd.recommended_default {
                PendingDecisionStatus::Confirmed
            } else {
                PendingDecisionStatus::Overridden
            };
            pd.user_answer = Some(ans.to_string());
            pd.resolved_at = Some(stamp);
            resolved.push(pd);
        }

        for pd in &resolved {
            self.store.upsert_pending_decision(pd)?;

            let audit = AutoDecision::new(
                "pending-decision-resolved",
                "user",
                SafetyGateLevel::L0Safe,
                format!(
                    "decision {} -> {} (answer={})",
                    pd.id,
                    pd.status.as_str(),
                    pd.user_answer.as_deref().unwrap_or_default()
                ),
                stamp,
            )
            .for_project(&pd.project)
            .for_task(&pd.task_id);
            let _ = self.store.append_decision_audit(&audit);

            by_project
                .entry(pd.project.clone())
                .or_default()
                .push(pd.clone());
        }
        drop(guard);

        let mut woken_projects = Vec::new();
        for (project, items_for_proj) in &by_project {
            let _guard = self.console_locks.lock(project).await;
            let console = self.store.load_console().unwrap_or_default();
            let owner_sid = self
                .store
                .get_owner_session(project)
                .ok()
                .flatten()
                .map(|o| o.session_id)
                .or_else(|| console.projects.get(project).map(|m| m.session_id.clone()));
            let Some(sid) = owner_sid else { continue };
            let brief = briefs::decision_reval_brief(project, items_for_proj);
            let sent = !self.session_ended(&sid).await && self.bridge
                .deliver_message(DeliverMessageRequest {
                    session_id: sid,
                    text: brief.clone(),
                    source: MessageSourceKind::TaskManager,
                    attachments: Vec::new(),
                })
                .await
                .is_ok();
            if sent || self.replace_owner(project, Some(&brief)).await.is_ok() {
                woken_projects.push(project.clone());
            }
        }

        Ok(ResolveDecisionsResult {
            ok: true,
            resolved,
            woken_projects,
        })
    }

    pub async fn submit_self_check_gate(
        &self,
        task_id: &str,
        exit_code: i32,
        commands: Vec<String>,
        summary: String,
    ) -> Result<TaskRecord> {
        let task = self.store.find_task_any_id(task_id)?.ok_or_else(|| {
            OrchestratorError::new(ErrorCode::TaskNotFound, format!("task {task_id} not found"))
        })?;
        if task.locked_done {
            return Err(OrchestratorError::new(
                ErrorCode::LockedDone,
                "task is locked_done and immutable; create a rework_of task instead",
            ));
        }
        self.require_answers(&task, false)?;
        let stamp = now_ms();
        let passed = exit_code == 0;
        let check = SelfCheckResult {
            passed,
            exit_code,
            commands: commands.clone(),
            summary: summary.clone(),
            checked_at: stamp,
        };
        let ev = TaskEvidence {
            id: format!("ev-sc-{}", uuid::Uuid::new_v4().simple()),
            task_id: task.id.clone(),
            project: task.project.clone(),
            kind: "self_check".into(),
            summary: summary.clone(),
            exit_code: Some(exit_code),
            commands,
            evidence: Vec::new(),
            created_at: stamp,
        };
        self.store.append_evidence(&ev)?;

        let updated = self.store.mutate_task(&task.id, |t| {
            t.self_check_gate = Some(check);
            if passed {
                t.workflow_stage = Some(TaskWorkflowStage::WaitingAiAcceptance);
                t.clear_pause();
                t.acknowledged = false;
            } else {
                t.workflow_stage = Some(TaskWorkflowStage::Running);
                t.risk_notes.push(format!(
                    "0-Token 自检门未通过 (exit={exit_code}): {summary}"
                ));
            }
            Ok(())
        })?;

        if passed {
            let _ = self.schedule_ready_tasks(&updated.project).await;
        }
        Ok(updated)
    }

    pub async fn maybe_run_scheduled_acceptance_slot(
        &self,
    ) -> Result<Option<BatchAcceptanceTriggerResult>> {
        let mode = self.store.load_system_mode()?;
        let now_local = chrono::Local::now();
        let hour = now_local.hour() as u8;
        if !mode.acceptance_slots.contains(&hour) {
            return Ok(None);
        }
        let slot_key = format!("accept_slot:{}:{:02}", now_local.format("%Y-%m-%d"), hour);
        if self.store.get_meta(&slot_key)?.is_some() {
            return Ok(None);
        }
        let res = self
            .trigger_batch_acceptance(None, Some(hour), "scheduled")
            .await?;
        if !res.batches.is_empty() {
            let _ = self.store.set_meta(&slot_key, &now_ms().to_string());
        }
        Ok(Some(res))
    }

    pub async fn trigger_batch_acceptance(
        &self,
        project_filter: Option<&str>,
        slot_hour: Option<u8>,
        trigger: &str,
    ) -> Result<BatchAcceptanceTriggerResult> {
        let hour = slot_hour.unwrap_or_else(Self::local_hour_now);
        let tasks = self.store.list_tasks()?;
        let mut grouped: BTreeMap<String, Vec<TaskRecord>> = BTreeMap::new();
        for t in tasks {
            if let Some(pf) = project_filter
                && !pf.trim().is_empty()
                && t.project != pf.trim()
            {
                continue;
            }
            if !t.locked_done && t.workflow_stage == Some(TaskWorkflowStage::WaitingAiAcceptance)
                && !self.pending_answers(&t, false)?
            {
                grouped.entry(t.project.clone()).or_default().push(t);
            }
        }

        let stamp = now_ms();
        let mut batches = Vec::new();
        for (proj, proj_tasks) in grouped {
            let batch_id = format!(
                "batch-{:02}-{}",
                hour,
                &uuid::Uuid::new_v4().simple().to_string()[..8]
            );
            let brief = briefs::batch_acceptance_brief(&proj, &batch_id, hour, &proj_tasks);
            let session_id = match self
                .bridge
                .create_session(CreateSessionRequest {
                    cwd: proj.clone(),
                    agent_preset: crate::models::EXEC_PRESET.into(),
                })
                .await
            {
                Ok(created) => {
                    let _ = self
                        .bridge
                        .deliver_message(DeliverMessageRequest {
                            session_id: created.session_id.clone(),
                            text: brief,
                            source: MessageSourceKind::TaskManager,
                            attachments: Vec::new(),
                        })
                        .await;
                    Some(created.session_id)
                }
                Err(_) => None,
            };
            let record = AcceptanceBatchRecord {
                id: batch_id,
                slot_hour: hour,
                project: proj,
                trigger: trigger.to_string(),
                status: "running".into(),
                task_ids: proj_tasks.iter().map(|t| t.id.clone()).collect(),
                passed_ids: Vec::new(),
                failed_ids: Vec::new(),
                acceptance_session_id: session_id,
                started_at: stamp,
                completed_at: None,
            };
            self.store.upsert_acceptance_batch(&record)?;
            batches.push(record);
        }

        Ok(BatchAcceptanceTriggerResult {
            ok: true,
            slot_hour: hour,
            trigger: trigger.to_string(),
            batches,
        })
    }

    /// 批量 AI 验收单卡裁决：通过时必须带一份用户能照着验收的人工测试文档（manualGuide）。
    pub async fn submit_batch_task_verdict(
        &self,
        batch_id: Option<&str>,
        task_id: &str,
        passed: bool,
        note: &str,
        guide: Option<ManualAcceptanceGuide>,
    ) -> Result<BatchVerdictResult> {
        let task = self.store.find_task_any_id(task_id)?.ok_or_else(|| {
            OrchestratorError::new(ErrorCode::TaskNotFound, format!("task {task_id} not found"))
        })?;
        if task.locked_done {
            return Err(OrchestratorError::new(
                ErrorCode::LockedDone,
                "task is locked_done and immutable; create a rework_of task instead",
            ));
        }
        self.require_answers(&task, false)?;
        // 用户只看得懂人工测试文档：通过必须先通过它的完整性/具体性校验，再改任何状态。
        let guide = if passed {
            let g = guide.ok_or_else(|| {
                OrchestratorError::new(
                    ErrorCode::InvalidInput,
                    "验收通过（pass）必须提交 manualGuide：launch（一键启动命令）+ features（做了哪些功能、howToTest 怎么测、expected 看到什么）+ passCriteria（可核对的通过标准）+ readingList（验收前读什么）+ changedFiles + notDone",
                )
            })?;
            g.validate()?;
            Some(g)
        } else {
            None
        };
        let stamp = now_ms();
        let ev = TaskEvidence {
            id: format!("ev-ai-{}", uuid::Uuid::new_v4().simple()),
            task_id: task.id.clone(),
            project: task.project.clone(),
            kind: "ai_acceptance".into(),
            summary: format!(
                "{}: {}",
                if passed {
                    "AI验收通过"
                } else {
                    "AI验收打回"
                },
                note.trim()
            ),
            exit_code: Some(if passed { 0 } else { 1 }),
            commands: Vec::new(),
            evidence: Vec::new(),
            created_at: stamp,
        };
        self.store.append_evidence(&ev)?;

        let mut paused_downstream = Vec::new();
        let mut woken_dev_session = None;

        let updated = if passed {
            let has_wt = task.worktree_branch.is_some();
            self.store.mutate_task(&task.id, |t| {
                t.status = Status::Done;
                t.phase = crate::models::TaskPhase::Done;
                t.acknowledged = false;
                t.clear_pause();
                t.verified_unmerged = has_wt;
                t.manual_guide = guide.clone();
                t.workflow_stage = Some(if has_wt {
                    TaskWorkflowStage::VerifiedUnmerged
                } else {
                    TaskWorkflowStage::WaitingHumanAcceptance
                });
                Ok(())
            })?
        } else {
            let rec = self.store.mutate_task(&task.id, |t| {
                t.status = Status::Running;
                t.workflow_stage = Some(TaskWorkflowStage::Running);
                t.pending_acceptance_feedback = Some(note.trim().to_string());
                t.acknowledged = false;
                Ok(())
            })?;

            if let Some(dev_sid) = rec
                .dev_subagent_id
                .as_deref()
                .or(rec.exec_session_id.as_deref())
            {
                let msg = format!(
                    "[批量 AI 验收打回 · 请原地续修] 任务 {} 未通过验收：\n{}\n请修复并重新跑通 0-Token 确定性自检门（exit 0）后再上报。",
                    rec.display_code.as_deref().unwrap_or(&rec.id),
                    note.trim()
                );
                if self
                    .bridge
                    .deliver_message(DeliverMessageRequest {
                        session_id: dev_sid.to_string(),
                        text: msg,
                        source: MessageSourceKind::TaskManager,
                        attachments: Vec::new(),
                    })
                    .await
                    .is_ok()
                {
                    woken_dev_session = Some(dev_sid.to_string());
                }
            }

            let proj_tasks: Vec<TaskRecord> = self
                .store
                .list_tasks()?
                .into_iter()
                .filter(|t| t.project == rec.project)
                .collect();
            let downstream = graph::find_downstream_task_ids(&proj_tasks, &rec.id);
            for down_id in downstream {
                if let Ok(updated) = self.store.mutate_task(&down_id, |d| {
                    if !d.locked_done && d.status != Status::Done {
                        d.status = Status::Paused;
                        d.workflow_stage = Some(TaskWorkflowStage::Paused);
                        d.pause_source = Some(PauseSource::Engine);
                        d.paused_at = Some(stamp);
                        d.pause_reason = Some(format!(
                            "上游任务 {} 批量AI验收未通过，级联暂停下游以防无效工作",
                            rec.display_code.as_deref().unwrap_or(&rec.id)
                        ));
                    }
                    Ok(())
                }) {
                    crate::orchestrator::notify_user_auto_paused(&updated);
                    paused_downstream.push(down_id);
                }
            }
            rec
        };

        if let Some(bid) = batch_id
            && let Ok(Some(mut batch)) = self.store.get_acceptance_batch(bid)
        {
            if passed {
                if !batch.passed_ids.contains(&updated.id) {
                    batch.passed_ids.push(updated.id.clone());
                }
            } else if !batch.failed_ids.contains(&updated.id) {
                batch.failed_ids.push(updated.id.clone());
            }
            let decided = batch.passed_ids.len() + batch.failed_ids.len();
            if decided >= batch.task_ids.len() {
                batch.status = if batch.failed_ids.is_empty() {
                    "completed".into()
                } else {
                    "partial".into()
                };
                batch.completed_at = Some(stamp);
            }
            let _ = self.store.upsert_acceptance_batch(&batch);
        }

        Ok(BatchVerdictResult {
            ok: true,
            task: updated,
            paused_downstream,
            woken_dev_session,
        })
    }

    pub async fn human_checkoff_task(
        &self,
        task_id: &str,
        note: Option<&str>,
    ) -> Result<TaskRecord> {
        let task = self.store.find_task_any_id(task_id)?.ok_or_else(|| {
            OrchestratorError::new(ErrorCode::TaskNotFound, format!("task {task_id} not found"))
        })?;
        self.require_answers(&task, false)?;
        if task.verified_unmerged && task.worktree_branch.is_some() {
            return Err(OrchestratorError::new(
                ErrorCode::InvalidInput,
                "该任务仍在未合入的 worktree 分支中，请先点击「合入主干并清理分支/worktree」后再勾选最终完成",
            ));
        }
        let stamp = now_ms();
        let updated = self.store.mutate_task(&task.id, |t| {
            t.status = Status::Done;
            t.phase = crate::models::TaskPhase::Done;
            t.acknowledged = true;
            t.locked_done = true;
            t.workflow_stage = Some(TaskWorkflowStage::LockedDone);
            t.clear_pause();
            Ok(())
        })?;

        let ev = TaskEvidence {
            id: format!("ev-human-{}", uuid::Uuid::new_v4().simple()),
            task_id: updated.id.clone(),
            project: updated.project.clone(),
            kind: "human_acceptance".into(),
            summary: note
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or("人类勾选 ☑ OK，这个功能完成了（终态锁死）")
                .to_string(),
            exit_code: Some(0),
            commands: Vec::new(),
            evidence: Vec::new(),
            created_at: stamp,
        };
        let _ = self.store.append_evidence(&ev);
        let audit = AutoDecision::new(
            "human-checkoff-locked-done",
            "user",
            SafetyGateLevel::L0Safe,
            format!(
                "locked terminal state for task {}",
                updated.display_code.as_deref().unwrap_or(&updated.id)
            ),
            stamp,
        )
        .for_project(&updated.project)
        .for_task(&updated.id);
        let _ = self.store.append_decision_audit(&audit);

        let _ = self.schedule_ready_tasks(&updated.project).await;
        Ok(updated)
    }

    pub async fn human_reject_task(
        &self,
        task_id: &str,
        reason: &str,
    ) -> Result<BatchVerdictResult> {
        let trimmed = reason.trim();
        if trimmed.is_empty() {
            return Err(OrchestratorError::new(
                ErrorCode::InvalidInput,
                "rejection reason is required",
            ));
        }
        self.submit_batch_task_verdict(None, task_id, false, trimmed, None)
            .await
    }

    pub async fn create_rework_task(
        &self,
        original_task_id: &str,
        reason: &str,
    ) -> Result<TaskRecord> {
        let orig = self
            .store
            .find_task_any_id(original_task_id)?
            .ok_or_else(|| {
                OrchestratorError::new(
                    ErrorCode::TaskNotFound,
                    format!("original task {original_task_id} not found"),
                )
            })?;
        let trimmed = reason.trim();
        if trimmed.is_empty() {
            return Err(OrchestratorError::new(
                ErrorCode::InvalidInput,
                "rework reason is required",
            ));
        }
        let stamp = now_ms();
        let new_id = uuid::Uuid::new_v4().to_string();
        let display_code = self.store.next_display_code("TASK")?;
        let orig_label = orig.display_code.as_deref().unwrap_or(&orig.id);
        let rework = TaskRecord {
            id: new_id.clone(),
            display_code: Some(display_code),
            legacy_id: Some(new_id),
            requirement_id: orig.requirement_id.clone(),
            title: format!("[返工 {orig_label}] {}", orig.title),
            content: format!(
                "基于已锁死任务 {orig_label} 的返工需求：\n{trimmed}\n\n原任务内容：\n{}",
                orig.content
            ),
            status: Status::Queued,
            workflow_stage: Some(TaskWorkflowStage::Queued),
            project: orig.project.clone(),
            directory: orig.project.clone(),
            run_mode: orig.run_mode,
            write_scopes: orig.write_scopes.clone(),
            goal_id: orig.goal_id.clone(),
            batch: orig.batch.clone(),
            rework_of: Some(orig.id.clone()),
            doc_fingerprint: orig.doc_fingerprint.clone(),
            created_at: stamp,
            updated_at: stamp,
            ..Default::default()
        };
        self.store.upsert_task(&rework)?;
        Ok(rework)
    }

    pub async fn worktree_merge_preview(&self, task_id: &str) -> Result<MergePreviewResult> {
        let task = self.store.find_task_any_id(task_id)?.ok_or_else(|| {
            OrchestratorError::new(ErrorCode::TaskNotFound, format!("task {task_id} not found"))
        })?;
        let branch = task.worktree_branch.as_deref().ok_or_else(|| {
            OrchestratorError::new(
                ErrorCode::InvalidInput,
                "task does not have an associated worktree branch",
            )
        })?;
        git::merge_preview(
            Path::new(&task.project),
            &task.id,
            branch,
            task.worktree_path.clone(),
        )
        .await
    }

    pub async fn worktree_human_merge(&self, task_id: &str) -> Result<MergeExecuteResult> {
        let _wt_guard = self.worktree_lock.lock().await;
        let task = self.store.find_task_any_id(task_id)?.ok_or_else(|| {
            OrchestratorError::new(ErrorCode::TaskNotFound, format!("task {task_id} not found"))
        })?;
        let branch = task.worktree_branch.as_deref().ok_or_else(|| {
            OrchestratorError::new(
                ErrorCode::InvalidInput,
                "task does not have an associated worktree branch",
            )
        })?;
        let wt_path = task.worktree_path.as_deref().map(Path::new);
        let res = git::human_merge_and_cleanup(Path::new(&task.project), &task.id, wt_path, branch)
            .await?;

        let stamp = now_ms();
        let _ = self.store.mutate_task(&task.id, |t| {
            t.verified_unmerged = false;
            t.worktree_branch = None;
            t.worktree_path = None;
            if t.workflow_stage == Some(TaskWorkflowStage::VerifiedUnmerged) {
                t.workflow_stage = Some(TaskWorkflowStage::WaitingHumanAcceptance);
            }
            Ok(())
        });

        let ev = TaskEvidence {
            id: format!("ev-merge-{}", uuid::Uuid::new_v4().simple()),
            task_id: task.id.clone(),
            project: task.project.clone(),
            kind: "merge".into(),
            summary: res.message.clone(),
            exit_code: Some(0),
            commands: vec![format!("git merge --no-ff {}", res.branch)],
            evidence: res.merge_commit.clone().into_iter().collect(),
            created_at: stamp,
        };
        let _ = self.store.append_evidence(&ev);
        let audit = AutoDecision::new(
            "human-worktree-merge",
            "user",
            SafetyGateLevel::L2Restricted,
            format!(
                "human-approved merge of {} into {}",
                res.branch, res.target_branch
            ),
            stamp,
        )
        .for_project(&task.project)
        .for_task(&task.id);
        let _ = self.store.append_decision_audit(&audit);

        Ok(res)
    }

    pub async fn rollover_owner_session(&self, project: &str) -> Result<RolloverResult> {
        self.replace_owner(project, None).await
    }

    async fn replace_owner(&self, project: &str, reply: Option<&str>) -> Result<RolloverResult> {
        let proj = project.trim();
        if proj.is_empty() {
            return Err(OrchestratorError::new(
                ErrorCode::InvalidInput,
                "project is required",
            ));
        }
        let tasks = self.store.list_tasks()?;
        let proj_tasks: Vec<TaskRecord> = tasks.into_iter().filter(|t| t.project == proj).collect();
        let in_flight = proj_tasks
            .iter()
            .filter(|t| t.status == Status::Running)
            .count();
        if reply.is_none() && in_flight > 0 {
            return Err(OrchestratorError::new(
                ErrorCode::TaskRunning,
                format!(
                    "cannot rollover owner session while {in_flight} dev subagent(s) are still in-flight; wait for 0 in-flight boundary"
                ),
            ));
        }
        let existing = self.store.get_owner_session(proj)?;
        let prev_sid = existing.as_ref().map(|o| o.session_id.clone());
        let next_count = existing.as_ref().map(|o| o.rollover_count + 1).unwrap_or(1);
        let pending_cnt = self.store.list_pending_decisions(Some(proj), true)?.len();
        let active_tasks: Vec<TaskRecord> = proj_tasks
            .into_iter()
            .filter(|t| !t.locked_done && t.status != Status::Done)
            .collect();

        let brief_text = briefs::owner_rollover_brief(
            proj,
            prev_sid.as_deref().unwrap_or("(initial)"),
            next_count,
            &active_tasks,
            pending_cnt,
        );
        let rollover_dir = self.store.state_dir().join("rollovers");
        let _ = tokio::fs::create_dir_all(&rollover_dir).await;
        let safe_slug: String = proj
            .chars()
            .map(|c| if c.is_ascii_alphanumeric() { c } else { '_' })
            .collect();
        let brief_path = rollover_dir.join(format!("rollover-brief-{safe_slug}-r{next_count}.md"));
        let _ = tokio::fs::write(&brief_path, &brief_text).await;

        let created = self
            .bridge
            .create_session(CreateSessionRequest {
                cwd: proj.to_string(),
                agent_preset: PROJECT_MANAGER_PRESET.into(),
            })
            .await?;
        let sent = self
            .bridge
            .deliver_message(DeliverMessageRequest {
                session_id: created.session_id.clone(),
                text: match reply {
                    Some(text) => format!("{brief_text}\n\n{text}"),
                    None => brief_text,
                },
                source: MessageSourceKind::TaskManager,
                attachments: Vec::new(),
            })
            .await;
        if reply.is_some() { sent?; }

        let stamp = now_ms();
        let owner = OwnerSessionRecord {
            project: proj.to_string(),
            session_id: created.session_id.clone(),
            cwd: proj.to_string(),
            rollover_count: next_count,
            context_tokens: 0,
            in_flight_subagents: in_flight,
            last_fingerprint: None,
            rollover_brief_path: Some(brief_path.to_string_lossy().to_string()),
            updated_at: stamp,
        };
        self.store.upsert_owner_session(&owner)?;
        let _ = self.store.save_manager(
            proj,
            &crate::models::ManagerEntry {
                session_id: created.session_id.clone(),
                cwd: proj.to_string(),
                preset: PROJECT_MANAGER_PRESET.into(),
                created_at: stamp,
                updated_at: stamp,
            },
        );

        Ok(RolloverResult {
            ok: true,
            project: proj.to_string(),
            prev_session_id: prev_sid,
            new_session_id: created.session_id,
            rollover_count: next_count,
            brief_path: brief_path.to_string_lossy().to_string(),
        })
    }

    pub fn create_requirement_group(
        &self,
        input: CreateRequirementInput,
    ) -> Result<RequirementGroup> {
        let proj = input.project.trim();
        let title = input.title.trim();
        if proj.is_empty() || title.is_empty() {
            return Err(OrchestratorError::new(
                ErrorCode::InvalidInput,
                "project and title are required",
            ));
        }
        let stamp = now_ms();
        let display_code = self.store.next_display_code("REQ")?;
        let id = display_code.to_ascii_lowercase();
        let req = RequirementGroup {
            id,
            display_code,
            project: proj.to_string(),
            title: title.to_string(),
            description: input.description,
            doc_path: input.doc_path.clone(),
            doc_fingerprint: input.doc_fingerprint.clone(),
            collapsed: false,
            archived: false,
            order: 10,
            created_at: stamp,
            updated_at: stamp,
        };
        self.store.upsert_requirement(&req)?;
        if let (Some(dp), Some(sha)) = (input.doc_path, input.doc_fingerprint) {
            let fp = DocFingerprint {
                id: format!("fp-{}", uuid::Uuid::new_v4().simple()),
                project: proj.to_string(),
                doc_path: dp,
                sha256: sha,
                updated_at: stamp,
                locked_by_task_id: None,
            };
            let _ = self.store.upsert_doc_fingerprint(&fp);
        }
        let mut g = self
            .store
            .get_graph(proj)?
            .unwrap_or_else(|| crate::models::ProjectGraph {
                project: proj.to_string(),
                requirements: Vec::new(),
                goals: Vec::new(),
                gates: Vec::new(),
                updated_at: stamp,

                ..Default::default()
            });
        if !g.requirements.iter().any(|existing| existing.id == req.id) {
            g.requirements.push(req.clone());
        }
        g.updated_at = stamp;
        let _ = self.store.upsert_graph(&g);
        Ok(req)
    }

    pub fn raise_stuck_alert(
        &self,
        task_id: &str,
        why_stuck: String,
        problem_purpose: String,
        decision_options: Vec<String>,
        recommended_choice: String,
    ) -> Result<TaskRecord> {
        let task = self.store.find_task_any_id(task_id)?.ok_or_else(|| {
            OrchestratorError::new(ErrorCode::TaskNotFound, format!("task {task_id} not found"))
        })?;
        let stamp = now_ms();
        let alert = StuckAlert {
            id: format!("stk-{}", uuid::Uuid::new_v4().simple()),
            why_stuck: why_stuck.trim().to_string(),
            problem_purpose: problem_purpose.trim().to_string(),
            decision_options,
            recommended_choice: recommended_choice.trim().to_string(),
            created_at: stamp,
            resolved: false,
            resolution: None,
        };
        let updated = self.store.mutate_task(&task.id, |t| {
            t.status = Status::Paused;
            t.workflow_stage = Some(TaskWorkflowStage::Paused);
            t.pause_source = Some(PauseSource::Engine);
            t.paused_at = Some(stamp);
            t.pause_reason = Some(format!("重大卡死阻断告警：{}", alert.why_stuck));
            t.stuck_alert = Some(alert);
            Ok(())
        })?;
        crate::orchestrator::notify_user_auto_paused(&updated);
        Ok(updated)
    }

    pub fn run_structure_review(&self, project: &str) -> Result<StructureReviewReport> {
        let proj = project.trim();
        if proj.is_empty() {
            return Err(OrchestratorError::new(
                ErrorCode::InvalidInput,
                "project is required",
            ));
        }
        let graph = self.store.get_graph(proj)?;
        let tasks: Vec<TaskRecord> = self
            .store
            .list_tasks()?
            .into_iter()
            .filter(|t| t.project == proj)
            .collect();
        Ok(graph::analyze_structure_review(
            proj,
            graph.as_ref(),
            &tasks,
        ))
    }

    pub fn list_task_evidence(&self, task_id: &str) -> Result<Vec<TaskEvidence>> {
        let task = self.store.find_task_any_id(task_id)?.ok_or_else(|| {
            OrchestratorError::new(ErrorCode::TaskNotFound, format!("task {task_id} not found"))
        })?;
        self.store.list_evidence(&task.id)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::bridge::{
        BoxFuture, CreateSessionResponse, DeliverMessageResponse, DeliveryTransport,
        EnsureWorkspaceSeatRequest, HostBridge, ProbeSessionResponse,
    };
    use crate::http::{HttpRequest, handle_http};
    use crate::models::{
        EffectiveMode, FeaturePoint, ManualAcceptanceGuide, ManagerEntry, ReadingItem, RunMode, TaskReport,
    };
    use crate::orchestrator::{CreateTaskInput, EngineConfig};
    use crate::resume::StoredHeader;
    use crate::store::{LEGACY_REQUIREMENT_CODE, LEGACY_REQUIREMENT_ID, Store};
    use crate::workspaces::RawWorkspace;
    use rusqlite::Connection;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::{Arc, Mutex};
    use tempfile::TempDir;

    /// 一份合格的人工测试文档夹具（用户能照着启动、照着测）。
    fn sample_guide() -> ManualAcceptanceGuide {
        ManualAcceptanceGuide {
            launch: vec!["bash /p/demo/run.sh".into()],
            device_notes: String::new(),
            features: vec![FeaturePoint {
                name: "设置页保存".into(),
                how_to_test: "点开设置页，改一项后点保存".into(),
                expected: "右上角提示「保存成功」".into(),
            }],
            reading_list: vec![ReadingItem {
                title: "改动说明".into(),
                location: "docs/guide.md".into(),
                focus: "核对保存按钮绑定".into(),
            }],
            pass_criteria: vec!["点保存后右上角出现「保存成功」提示".into()],
            changed_files: "src/settings.tsx".into(),
            not_done: "无".into(),
            startup: None,
            running_services: None,
            restart_guide: None,
            user_steps: None,
            updated_at: 1,
        }
    }

    struct RecordingBridge {
        seq: AtomicUsize,
        delivered: Mutex<Vec<(String, String)>>,
    }

    impl RecordingBridge {
        fn new() -> Self {
            Self {
                seq: AtomicUsize::new(0),
                delivered: Mutex::new(Vec::new()),
            }
        }
        fn messages(&self) -> Vec<(String, String)> {
            self.delivered.lock().unwrap().clone()
        }
    }

    impl HostBridge for RecordingBridge {
        fn create_session(
            &self,
            _req: CreateSessionRequest,
        ) -> BoxFuture<'_, Result<CreateSessionResponse>> {
            Box::pin(async move {
                let n = self.seq.fetch_add(1, Ordering::Relaxed) + 1;
                Ok(CreateSessionResponse {
                    session_id: format!("v3-sess-{n}"),
                })
            })
        }
        fn deliver_message(
            &self,
            req: DeliverMessageRequest,
        ) -> BoxFuture<'_, Result<DeliverMessageResponse>> {
            Box::pin(async move {
                self.delivered
                    .lock()
                    .unwrap()
                    .push((req.session_id, req.text));
                Ok(DeliverMessageResponse {
                    transport: DeliveryTransport::Live,
                })
            })
        }
        fn probe_session(
            &self,
            _session_id: String,
        ) -> BoxFuture<'_, Result<ProbeSessionResponse>> {
            Box::pin(async move { Ok(ProbeSessionResponse::default()) })
        }
        fn list_workspaces(&self) -> BoxFuture<'_, Result<Vec<RawWorkspace>>> {
            Box::pin(async move { Ok(Vec::new()) })
        }
        fn ensure_workspace_seat(
            &self,
            _req: EnsureWorkspaceSeatRequest,
        ) -> BoxFuture<'_, Result<()>> {
            Box::pin(async move { Ok(()) })
        }
        fn list_stored_sessions(&self) -> BoxFuture<'_, Result<Vec<StoredHeader>>> {
            Box::pin(async move { Ok(Vec::new()) })
        }
        fn list_archived_sessions(&self) -> BoxFuture<'_, Result<Vec<String>>> {
            Box::pin(async move { Ok(Vec::new()) })
        }
        fn get_goal_phase(&self, _session_id: String) -> BoxFuture<'_, Result<Option<String>>> {
            Box::pin(async move { Ok(None) })
        }
    }

    fn mk_engine(tmp: &TempDir) -> (TaskManagerEngine, Arc<RecordingBridge>) {
        let store = Arc::new(Store::open(tmp.path().join("state")).unwrap());
        let bridge = Arc::new(RecordingBridge::new());
        let engine = TaskManagerEngine::new(
            store,
            bridge.clone(),
            EngineConfig {
                process_cwd: tmp.path().to_path_buf(),
                home_dir: None,
            },
        );
        (engine, bridge)
    }

    #[test]
    fn lossless_v2_to_v3_migration_wraps_req000_preserves_sidebar_done_and_evidence() {
        let tmp = TempDir::new().unwrap();
        let state_dir = tmp.path().join("state");
        std::fs::create_dir_all(&state_dir).unwrap();
        let db_path = state_dir.join("task-manager.db");
        {
            let conn = Connection::open(&db_path).unwrap();
            conn.execute_batch(
                "CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
                 CREATE TABLE tasks (id TEXT PRIMARY KEY, project TEXT NOT NULL, status TEXT NOT NULL, updated_at INTEGER NOT NULL, body TEXT NOT NULL) STRICT;
                 CREATE TABLE console_managers (scope TEXT PRIMARY KEY, session_id TEXT NOT NULL, cwd TEXT NOT NULL, preset TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL) STRICT;
                 CREATE TABLE sidebar_done (session_id TEXT PRIMARY KEY, shown INTEGER NOT NULL, unread INTEGER NOT NULL) STRICT;
                 CREATE TABLE active_turns (session_id TEXT PRIMARY KEY, started_at INTEGER NOT NULL) STRICT;
                 CREATE TABLE processed_triggers (fingerprint TEXT PRIMARY KEY, processed_at INTEGER NOT NULL) STRICT;
                 CREATE TABLE project_graphs (project TEXT PRIMARY KEY, body TEXT NOT NULL, updated_at INTEGER NOT NULL) STRICT;
                 INSERT INTO meta VALUES ('schema_version', '2');"
            ).unwrap();
            for (id, proj, st, ack, rep_cnt) in [
                ("legacy-1", "/proj/a", "done", true, 25usize),
                ("legacy-2", "/proj/a", "done", false, 2),
                ("legacy-3", "/proj/b", "queued", false, 0),
            ] {
                let reports: Vec<TaskReport> = (0..rep_cnt)
                    .map(|i| TaskReport {
                        text: format!("rep-{i}"),
                        at: 100 + i as i64,
                        evidence: None,
                        status: None,
                    })
                    .collect();
                let t = serde_json::json!({
                    "id": id, "title": format!("T {id}"), "content": "body", "status": st,
                    "project": proj, "directory": proj, "runMode": "cwd", "needsReview": false,
                    "acknowledged": ack, "autoRetries": 0, "questions": [],
                    "reports": reports, "createdAt": 10, "updatedAt": 20
                });
                conn.execute(
                    "INSERT INTO tasks VALUES (?1, ?2, ?3, 20, ?4)",
                    rusqlite::params![id, proj, st, t.to_string()],
                )
                .unwrap();
            }
            let g = serde_json::json!({"project":"/proj/a","goals":[{"id":"g1","title":"G1","dependsOn":[],"finalized":true,"paused":false,"order":1,"createdAt":1,"updatedAt":2}],"gates":[],"updatedAt":2});
            conn.execute(
                "INSERT INTO project_graphs VALUES ('/proj/a', ?1, 2)",
                rusqlite::params![g.to_string()],
            )
            .unwrap();
            for i in 0..500 {
                conn.execute(
                    "INSERT INTO sidebar_done VALUES (?1, 1, 0)",
                    rusqlite::params![format!("s-{i}")],
                )
                .unwrap();
            }
        }

        let store = Store::open(&state_dir).unwrap();
        assert_eq!(store.schema_version().unwrap(), "3");
        assert!(state_dir.join("task-manager.db.v2.bak").is_file());
        let tasks = store.list_tasks().unwrap();
        assert_eq!(tasks.len(), 3);
        for t in &tasks {
            assert_eq!(t.requirement_id.as_deref(), Some(LEGACY_REQUIREMENT_ID));
            assert_eq!(t.legacy_id.as_deref(), Some(t.id.as_str()));
            assert!(t.display_code.as_deref().unwrap().starts_with("TASK-"));
        }
        let t1 = store.get_task("legacy-1").unwrap().unwrap();
        assert!(t1.locked_done);
        let err = store
            .mutate_task("legacy-1", |r| {
                r.status = Status::Running;
                Ok(())
            })
            .unwrap_err();
        assert_eq!(err.code, ErrorCode::LockedDone);
        assert_eq!(store.list_evidence("legacy-1").unwrap().len(), 25);
        assert_eq!(store.load_sidebar_done().unwrap().shown.len(), 500);
        let reqs = store.list_requirements(None).unwrap();
        assert_eq!(reqs.len(), 2);
        assert!(
            reqs.iter()
                .all(|r| r.display_code == LEGACY_REQUIREMENT_CODE && r.collapsed)
        );
    }

    #[tokio::test]
    async fn mode_cycle_pending_decisions_safety_gate_and_owner_wakeup() {
        let tmp = TempDir::new().unwrap();
        let (engine, bridge) = mk_engine(&tmp);
        let proj = tmp.path().join("proj-demo").to_string_lossy().to_string();
        std::fs::create_dir_all(&proj).unwrap();

        engine
            .store
            .save_manager(
                &proj,
                &ManagerEntry {
                    session_id: "owner-sess-1".into(),
                    cwd: proj.clone(),
                    preset: PROJECT_MANAGER_PRESET.into(),
                    created_at: 1,
                    updated_at: 1,
                },
            )
            .unwrap();

        let m0 = engine.current_system_mode_view();
        assert_eq!(m0.mode, SystemModeKind::AutoByTime);
        assert_eq!(m0.work_start_hour, 8);
        assert_eq!(m0.work_end_hour, 20);
        assert_eq!(m0.acceptance_slots, vec![7, 11, 14, 19]);

        let m1 = engine
            .update_or_cycle_system_mode(ModeUpdateInput {
                action: Some("cycle".into()),
                ..Default::default()
            })
            .unwrap();
        assert_eq!(m1.mode, SystemModeKind::LockedManual);
        assert_eq!(m1.effective_mode, EffectiveMode::Manual);

        let m2 = engine
            .update_or_cycle_system_mode(ModeUpdateInput {
                action: Some("cycle".into()),
                ..Default::default()
            })
            .unwrap();
        assert_eq!(m2.mode, SystemModeKind::LockedAuto);
        assert_eq!(m2.effective_mode, EffectiveMode::Auto);

        let t = engine
            .create_task(
                CreateTaskInput {
                    skip_review: None,
                    title: Some("T1".into()),
                    content: "work".into(),
                    project: proj.clone(),
                    attachments: Vec::new(),
                    run_mode: Some(RunMode::Cwd),
                    needs_review: None,
                    goal_id: None,
                    batch: None,
                    depends_on: Vec::new(),
                    model: None,
                    skip_test: None,
                    start_now: false,
                    source: None,
                },
                None,
            )
            .await
            .unwrap();

        let safe_pd = engine
            .record_pending_decision(CreatePendingDecisionInput {
                project: proj.clone(),
                task_id: t.id.clone(),
                question: "按钮圆角用 8px 还是 12px？".into(),
                purpose: "统一卡片样式".into(),
                recommended_default: "8px".into(),
                risk_level: None,
                blocking: false,
            })
            .await
            .unwrap();
        assert!(!safe_pd.auto_applied);
        assert_eq!(safe_pd.status, PendingDecisionStatus::Pending);
        assert_eq!(engine.store.get_task(&t.id).unwrap().unwrap().status, Status::Queued);

        let danger_pd = engine
            .record_pending_decision(CreatePendingDecisionInput {
                project: proj.clone(),
                task_id: t.id.clone(),
                question: "是否执行 drop table 清空旧表？".into(),
                purpose: "重建表结构".into(),
                recommended_default: "执行".into(),
                risk_level: None,
                blocking: false,
            })
            .await
            .unwrap();
        assert!(!danger_pd.auto_applied);
        assert_eq!(danger_pd.status, PendingDecisionStatus::Pending);
        let paused_t = engine.store.get_task(&t.id).unwrap().unwrap();
        assert_eq!(paused_t.status, Status::Paused);
        assert_eq!(paused_t.pause_source, Some(PauseSource::Engine));
        assert!(engine.update_status(&t.id, "resume", None).await.is_err());
        let mixed = vec![
            ResolveDecisionItem { id: safe_pd.id.clone(), user_answer: Some("12px".into()), confirm_default: false, dismiss: false },
            ResolveDecisionItem { id: danger_pd.id.clone(), user_answer: None, confirm_default: true, dismiss: false },
        ];
        assert!(engine.resolve_pending_decisions(mixed).await.is_err());
        assert_eq!(engine.store.get_pending_decision(&safe_pd.id).unwrap().unwrap().status, PendingDecisionStatus::Pending);

        for (confirm_default, dismiss) in [(false, false), (true, false), (false, true)] {
            assert!(engine.resolve_pending_decisions(vec![ResolveDecisionItem {
                id: danger_pd.id.clone(), user_answer: Some(" ".into()), confirm_default, dismiss,
            }]).await.is_err());
        }

        let res = engine
            .resolve_pending_decisions(vec![ResolveDecisionItem {
                id: safe_pd.id.clone(),
                user_answer: Some("12px".into()),
                confirm_default: false,
                dismiss: false,
            }])
            .await
            .unwrap();
        assert_eq!(res.resolved[0].status, PendingDecisionStatus::Overridden);
        assert_eq!(res.woken_projects, vec![proj.clone()]);
        assert!(
            bridge
                .messages()
                .iter()
                .any(|(sid, txt)| sid != "owner-sess-1" && txt.contains("12px"))
        );
    }

    #[tokio::test]
    async fn self_check_gate_batch_acceptance_cascade_pause_locked_done_and_rework() {
        let tmp = TempDir::new().unwrap();
        let (engine, bridge) = mk_engine(&tmp);
        let proj = tmp.path().join("proj-gate").to_string_lossy().to_string();
        std::fs::create_dir_all(&proj).unwrap();

        let t1 = engine
            .create_task(
                CreateTaskInput {
                    skip_review: None,
                    title: Some("Upstream".into()),
                    content: "core".into(),
                    project: proj.clone(),
                    attachments: Vec::new(),
                    run_mode: Some(RunMode::Cwd),
                    needs_review: None,
                    goal_id: None,
                    batch: None,
                    depends_on: Vec::new(),
                    model: None,
                    skip_test: None,
                    start_now: false,
                    source: None,
                },
                None,
            )
            .await
            .unwrap();
        engine
            .store
            .mutate_task(&t1.id, |t| {
                t.dev_subagent_id = Some("dev-tk-1".into());
                Ok(())
            })
            .unwrap();

        let t2 = engine
            .create_task(
                CreateTaskInput {
                    skip_review: None,
                    title: Some("Downstream".into()),
                    content: "ui".into(),
                    project: proj.clone(),
                    attachments: Vec::new(),
                    run_mode: Some(RunMode::Cwd),
                    needs_review: None,
                    goal_id: None,
                    batch: None,
                    depends_on: vec![t1.id.clone()],
                    model: None,
                    skip_test: None,
                    start_now: false,
                    source: None,
                },
                None,
            )
            .await
            .unwrap();

        let sc_fail = engine
            .submit_self_check_gate(&t1.id, 1, vec!["cargo test".into()], "1 failed".into())
            .await
            .unwrap();
        assert_eq!(sc_fail.workflow_stage, Some(TaskWorkflowStage::Running));

        let sc_ok = engine
            .submit_self_check_gate(&t1.id, 0, vec!["cargo test".into()], "all pass".into())
            .await
            .unwrap();
        assert_eq!(
            sc_ok.workflow_stage,
            Some(TaskWorkflowStage::WaitingAiAcceptance)
        );
        assert!(sc_ok.satisfies_dependency(false));
        assert!(!sc_ok.satisfies_dependency(true));

        let trig = engine
            .trigger_batch_acceptance(Some(&proj), Some(11), "manual")
            .await
            .unwrap();
        assert_eq!(trig.batches.len(), 1);
        let bid = trig.batches[0].id.clone();

        let fail_v = engine
            .submit_batch_task_verdict(Some(&bid), &t1.id, false, "missing edge case", None)
            .await
            .unwrap();
        assert_eq!(fail_v.woken_dev_session.as_deref(), Some("dev-tk-1"));
        assert_eq!(fail_v.paused_downstream, vec![t2.id.clone()]);
        assert_eq!(
            engine.store.get_task(&t2.id).unwrap().unwrap().status,
            Status::Paused
        );
        assert!(bridge.messages().iter().any(|(s, _)| s == "dev-tk-1"));

        engine
            .submit_self_check_gate(&t1.id, 0, vec!["cargo test".into()], "fixed".into())
            .await
            .unwrap();
        // 通过必须带一份合格的人工测试文档：缺文档或写空话都被拒，且不改任何状态。
        let no_guide = engine
            .submit_batch_task_verdict(Some(&bid), &t1.id, true, "LGTM", None)
            .await
            .unwrap_err();
        assert_eq!(no_guide.code, ErrorCode::InvalidInput);
        let vague = ManualAcceptanceGuide {
            pass_criteria: vec!["全部通过".into()],
            ..sample_guide()
        };
        let vague_err = engine
            .submit_batch_task_verdict(Some(&bid), &t1.id, true, "LGTM", Some(vague))
            .await
            .unwrap_err();
        assert_eq!(vague_err.code, ErrorCode::InvalidInput);
        assert!(vague_err.message.contains("passCriteria[0]"));
        let pass_v = engine
            .submit_batch_task_verdict(Some(&bid), &t1.id, true, "LGTM", Some(sample_guide()))
            .await
            .unwrap();
        assert_eq!(
            pass_v.task.workflow_stage,
            Some(TaskWorkflowStage::WaitingHumanAcceptance)
        );
        assert_eq!(
            pass_v.task.manual_guide.map(|g| g.launch),
            Some(vec!["bash /p/demo/run.sh".to_string()])
        );

        let locked = engine
            .human_checkoff_task(&t1.id, Some("checked"))
            .await
            .unwrap();
        assert!(locked.locked_done);
        assert_eq!(locked.workflow_stage, Some(TaskWorkflowStage::LockedDone));

        let rej_err = engine
            .human_reject_task(&t1.id, "change mind")
            .await
            .unwrap_err();
        assert_eq!(rej_err.code, ErrorCode::LockedDone);
        let rework = engine
            .create_rework_task(&t1.id, "add polish")
            .await
            .unwrap();
        assert_eq!(rework.rework_of.as_deref(), Some(t1.id.as_str()));
    }

    #[tokio::test]
    async fn hybrid_isolation_merge_preview_and_human_merge_cleanup() {
        let tmp = TempDir::new().unwrap();
        let (engine, _bridge) = mk_engine(&tmp);
        let repo = tmp.path().join("git-repo");
        std::fs::create_dir_all(&repo).unwrap();
        git::git_output(&repo, &["init", "-b", "main"], 15)
            .await
            .unwrap();
        git::git_output(&repo, &["config", "user.email", "t@example.com"], 10)
            .await
            .unwrap();
        git::git_output(&repo, &["config", "user.name", "Tester"], 10)
            .await
            .unwrap();
        std::fs::write(repo.join("a.txt"), "base\n").unwrap();
        git::git_output(&repo, &["add", "a.txt"], 10).await.unwrap();
        git::git_output(&repo, &["commit", "-m", "init"], 10)
            .await
            .unwrap();

        let ta = TaskRecord {
            id: "a".into(),
            write_scopes: vec!["src/a".into()],
            ..Default::default()
        };
        let tb = TaskRecord {
            id: "b".into(),
            write_scopes: vec!["src/b".into()],
            ..Default::default()
        };
        let tc = TaskRecord {
            id: "c".into(),
            write_scopes: vec!["src/a/sub".into()],
            ..Default::default()
        };
        assert!(!graph::needs_worktree_isolation(true, &ta, &[&tb]));
        assert!(graph::needs_worktree_isolation(true, &ta, &[&tc]));

        let wt_dir = tmp.path().join("wt-task1");
        git::create_worktree(&repo, &wt_dir, "task/demo1")
            .await
            .unwrap();
        std::fs::write(wt_dir.join("feature.txt"), "hello\n").unwrap();
        git::git_output(&wt_dir, &["add", "feature.txt"], 10)
            .await
            .unwrap();
        git::git_output(&wt_dir, &["commit", "-m", "feat"], 10)
            .await
            .unwrap();

        let t = engine
            .create_task(
                CreateTaskInput {
                    skip_review: None,
                    title: Some("WT Task".into()),
                    content: "wt".into(),
                    project: repo.to_string_lossy().to_string(),
                    attachments: Vec::new(),
                    run_mode: Some(RunMode::Worktree),
                    needs_review: None,
                    goal_id: None,
                    batch: None,
                    depends_on: Vec::new(),
                    model: None,
                    skip_test: None,
                    start_now: false,
                    source: None,
                },
                None,
            )
            .await
            .unwrap();
        engine
            .store
            .mutate_task(&t.id, |rec| {
                rec.worktree_branch = Some("task/demo1".into());
                rec.worktree_path = Some(wt_dir.to_string_lossy().to_string());
                rec.verified_unmerged = true;
                rec.workflow_stage = Some(TaskWorkflowStage::VerifiedUnmerged);
                Ok(())
            })
            .unwrap();

        let prev_res = handle_http(
            &engine,
            HttpRequest {
                method: "POST".into(),
                path: "/plugins/dsh-task-manager/worktree/merge-preview".into(),
                query: String::new(),
                body: serde_json::json!({"taskId": t.id}).to_string(),
                content_type: Some("application/json".into()),
                body_too_large: false,
            },
        )
        .await;
        assert_eq!(prev_res.status, 200);
        let prev_json: serde_json::Value = serde_json::from_str(&prev_res.body).unwrap();
        assert_eq!(prev_json["canMergeCleanly"], true);

        assert!(engine.human_checkoff_task(&t.id, None).await.is_err());

        let merge_res = handle_http(
            &engine,
            HttpRequest {
                method: "POST".into(),
                path: "/plugins/dsh-task-manager/worktree/merge".into(),
                query: String::new(),
                body: serde_json::json!({"taskId": t.id}).to_string(),
                content_type: Some("application/json".into()),
                body_too_large: false,
            },
        )
        .await;
        assert_eq!(merge_res.status, 200);
        let merge_json: serde_json::Value = serde_json::from_str(&merge_res.body).unwrap();
        assert_eq!(merge_json["ok"], true);
        assert_eq!(merge_json["branchDeleted"], true);
        assert!(repo.join("feature.txt").is_file());

        let done = engine.human_checkoff_task(&t.id, None).await.unwrap();
        assert!(done.locked_done);
        assert!(!done.verified_unmerged);
    }

    #[tokio::test]
    async fn owner_rollover_guard_stuck_notify_and_structure_review() {
        let tmp = TempDir::new().unwrap();
        let (engine, _bridge) = mk_engine(&tmp);
        let proj = tmp.path().join("proj-roll").to_string_lossy().to_string();
        std::fs::create_dir_all(&proj).unwrap();

        let t = engine
            .create_task(
                CreateTaskInput {
                    skip_review: None,
                    title: Some("T".into()),
                    content: "x".into(),
                    project: proj.clone(),
                    attachments: Vec::new(),
                    run_mode: Some(RunMode::Cwd),
                    needs_review: None,
                    goal_id: None,
                    batch: None,
                    depends_on: Vec::new(),
                    model: None,
                    skip_test: None,
                    start_now: false,
                    source: None,
                },
                None,
            )
            .await
            .unwrap();

        engine
            .store
            .mutate_task(&t.id, |r| {
                r.status = Status::Running;
                Ok(())
            })
            .unwrap();
        assert_eq!(
            engine.rollover_owner_session(&proj).await.unwrap_err().code,
            ErrorCode::TaskRunning
        );

        let stuck = engine
            .raise_stuck_alert(
                &t.id,
                "API 缺凭据".into(),
                "拉取账单".into(),
                vec!["A".into(), "B".into()],
                "选 A".into(),
            )
            .unwrap();
        assert!(stuck.stuck_alert.is_some());
        let roll = engine.rollover_owner_session(&proj).await.unwrap();
        assert_eq!(roll.rollover_count, 1);
        assert!(Path::new(&roll.brief_path).is_file());

        let review = engine.run_structure_review(&proj).unwrap();
        assert_eq!(review.total_tasks, 1);
        assert_eq!(review.stale_paused_tasks, 1);
    }

    #[tokio::test]
    async fn dev_done_queues_for_scheduled_slot_only_and_never_creates_stage_gate() {
        use chrono::Timelike;
        let tmp = TempDir::new().unwrap();
        let (engine, bridge) = mk_engine(&tmp);
        let proj = tmp.path().join("sched-proj").to_string_lossy().to_string();
        std::fs::create_dir_all(&proj).unwrap();

        let t = engine
            .create_task(
                CreateTaskInput {
                    skip_review: Some(true),
                    title: Some("实现定时验收闭环".into()),
                    content: "完成后只走固定时段批量验收".into(),
                    project: proj.clone(),
                    attachments: Vec::new(),
                    run_mode: Some(RunMode::Cwd),
                    needs_review: None,
                    goal_id: None,
                    batch: None,
                    depends_on: Vec::new(),
                    model: None,
                    skip_test: None,
                    start_now: true,
                    source: None,
                },
                None,
            )
            .await
            .unwrap();
        let dev_sid = t.exec_session_id.clone().unwrap();
        let rep = engine
            .submit_report(&t.id, Status::Done, "自检全部通过", None, None, Some(&dev_sid))
            .await
            .unwrap();
        assert_eq!(rep.task.status, Status::Done);
        assert_eq!(rep.task.workflow_stage, Some(TaskWorkflowStage::WaitingAiAcceptance));
        assert!(rep.task.test_session_id.is_none());
        let g = engine.store.get_graph(&proj).unwrap().unwrap();
        assert!(g.gates.is_empty(), "must never auto-create stage acceptance gates");

        // Off-slot hour: reconcile must NOT fire any batch acceptance session.
        let now_h = chrono::Local::now().hour() as u8;
        let off_h = (now_h + 1) % 24;
        engine
            .update_or_cycle_system_mode(ModeUpdateInput {
                action: None,
                mode: None,
                work_start_hour: None,
                work_end_hour: None,
                acceptance_slots: Some(vec![off_h]),
                auto_ts_enabled: None,
                updated_by: Some("test".into()),
            })
            .unwrap();
        bridge.delivered.lock().unwrap().clear();
        assert!(engine.maybe_run_scheduled_acceptance_slot().await.unwrap().is_none());
        assert!(engine.store.list_acceptance_batches(10).unwrap().is_empty());

        // In-slot hour: fires once, includes task_acceptance_submit instruction, and dedupes.
        engine
            .update_or_cycle_system_mode(ModeUpdateInput {
                action: None,
                mode: None,
                work_start_hour: None,
                work_end_hour: None,
                acceptance_slots: Some(vec![now_h]),
                auto_ts_enabled: None,
                updated_by: Some("test".into()),
            })
            .unwrap();
        let fired = engine
            .maybe_run_scheduled_acceptance_slot()
            .await
            .unwrap()
            .expect("must fire inside configured slot");
        assert_eq!(fired.batches.len(), 1);
        let batch_id = fired.batches[0].id.clone();
        assert!(
            bridge
                .delivered
                .lock()
                .unwrap()
                .iter()
                .any(|(_, text)| text.contains("task_acceptance_submit") && text.contains(&batch_id)),
            "batch acceptance brief must instruct task_acceptance_submit with batchId"
        );
        // Second call in same hour is idempotent (no duplicate session).
        assert!(engine.maybe_run_scheduled_acceptance_slot().await.unwrap().is_none());

        // Submitting verdict via task_acceptance_submit completes the batch and moves to human acceptance.
        let out = crate::tools::call(
            &engine,
            "task_acceptance_submit",
            serde_json::json!({
                "taskId": t.id,
                "batchId": batch_id,
                "verdict": "pass",
                "summary": "端到端核验通过",
                "manualGuide": {
                    "launch": ["bash /p/demo/run.sh"],
                    "deviceNotes": "",
                    "features": [{
                        "name": "设置页保存",
                        "howToTest": "点开设置页，改一项后点保存",
                        "expected": "右上角提示「保存成功」"
                    }],
                    "readingList": [{
                        "title": "改动说明",
                        "location": "docs/guide.md",
                        "focus": "核对保存按钮绑定"
                    }],
                    "passCriteria": ["点保存后右上角出现「保存成功」提示"],
                    "changedFiles": "src/settings.tsx",
                    "notDone": "无"
                }
            }),
            None,
            crate::models::ToolRole::Exec,
        )
        .await
        .unwrap();
        assert_eq!(out.data["verdict"], "pass");
        assert_eq!(out.data["workflowStage"], "waiting_human_acceptance");
        let batch = engine.store.get_acceptance_batch(&batch_id).unwrap().unwrap();
        assert_eq!(batch.status, "completed");
        assert_eq!(batch.passed_ids, vec![t.id]);
    }
}
