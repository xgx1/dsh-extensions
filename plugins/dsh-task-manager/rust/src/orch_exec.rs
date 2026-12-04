//! Orchestration engine Part B: execution sessions, worktree reuse, captain assign /
//! nudge / reply, and the reconcile sweeper.

use crate::bridge::{
    CreateSessionRequest, EnsureWorkspaceSeatRequest, SelectModelRequest, SubagentStartRequest,
};
use crate::git;
use crate::models::*;
use crate::orch_types::*;
use crate::orchestrator::TaskManagerEngine;
use crate::render;
use std::collections::BTreeSet;
use std::path::{Path, PathBuf};

/// How a prepared worktree was obtained (controls rollback if session startup fails).
enum WorktreeOrigin {
    ExistingOwn,
    ReusedDone {
        old_task_id: String,
        old_branch: String,
        repo_root: PathBuf,
    },
    NewlyCreated {
        repo_root: PathBuf,
    },
}

/// Worktree chosen for one execution session.
struct PreparedWorktree {
    dir: String,
    branch: String,
    origin: WorktreeOrigin,
}

impl TaskManagerEngine {
    fn short_id(task_id: &str) -> String {
        task_id.chars().take(8).collect()
    }

    async fn checkout_branch(dir: &str, branch: &str) -> bool {
        let current = git::git_trimmed(Path::new(dir), &["rev-parse", "--abbrev-ref", "HEAD"], 15)
            .await
            .unwrap_or_default();
        if current == branch {
            return true;
        }
        git::git_trimmed(Path::new(dir), &["checkout", branch], 30)
            .await
            .is_ok()
    }

    /// Reuse a finished task's worktree (keeps build output), never one still owned by an
    /// unfinished task or with an unmerged conflict (`merge_error.is_some()`), and hand over the
    /// branch so it cannot be grabbed twice (fixes C3).
    async fn reuse_done_worktree(&self, root: &Path, branch: &str) -> Option<PreparedWorktree> {
        let tasks = self.store.load_tasks().ok()?;
        let root_path = git::normalize_lexical(root);
        let root_norm = root_path.to_string_lossy().to_string();
        let mut occupied: BTreeSet<String> = BTreeSet::new();
        for t in tasks.iter().filter(|t| t.status != Status::Done) {
            occupied.insert(git::normalize_lexical(Path::new(&t.directory)).to_string_lossy().to_string());
        }
        let mut candidates: Vec<_> = tasks
            .iter()
            .filter(|t| {
                if t.status != Status::Done || t.merge_error.is_some() {
                    return false;
                }
                if !t.worktree_branch.as_deref().is_some_and(|b| !b.trim().is_empty()) {
                    return false;
                }
                let dir_norm = git::normalize_lexical(Path::new(&t.directory));
                if dir_norm.to_string_lossy() == root_norm {
                    return false;
                }
                if occupied.contains(dir_norm.to_string_lossy().as_ref()) {
                    return false;
                }
                // Pre-filter by repo/project before invoking git worktree list.
                if let Some(proj) = t.project.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                    let proj_norm = git::normalize_lexical(Path::new(proj));
                    if proj_norm != root_path && !proj_norm.starts_with(&root_path) {
                        return false;
                    }
                }
                true
            })
            .collect();
        if candidates.is_empty() {
            return None;
        }
        candidates.sort_by_key(|t| std::cmp::Reverse(t.updated_at));
        let registered: BTreeSet<PathBuf> = git::list_worktrees(root, root)
            .await
            .into_iter()
            .map(|row| PathBuf::from(row.path))
            .collect();
        if registered.is_empty() {
            return None;
        }
        let base = git::git_trimmed(root, &["rev-parse", "HEAD"], 15).await.ok()?;
        for card in candidates {
            let canon_dir = git::canonicalize_best_effort(Path::new(&card.directory)).await;
            if !registered.contains(&canon_dir) {
                continue;
            }
            if !git::is_clean_worktree(Path::new(&card.directory)).await {
                continue;
            }
            let old_branch = card.worktree_branch.clone().unwrap_or_default();
            if git::git_trimmed(
                Path::new(&card.directory),
                &["checkout", "-b", branch, base.as_str()],
                30,
            )
            .await
            .is_ok()
            {
                // Hand the directory over: the old card no longer owns this branch.
                let old_id = card.id.clone();
                let _ = self.mutate_task(&old_id, |t| {
                    t.worktree_branch = None;
                    Ok(())
                });
                return Some(PreparedWorktree {
                    dir: card.directory.clone(),
                    branch: branch.to_string(),
                    origin: WorktreeOrigin::ReusedDone {
                        old_task_id: old_id,
                        old_branch,
                        repo_root: root.to_path_buf(),
                    },
                });
            }
        }
        None
    }

    /// Undo a freshly allocated or handed-over worktree when starting/briefing the session fails.
    async fn rollback_worktree(&self, prepared: &PreparedWorktree) {
        let _serial = self.worktree_lock.lock().await;
        match &prepared.origin {
            WorktreeOrigin::ExistingOwn => {}
            WorktreeOrigin::NewlyCreated { repo_root } => {
                git::remove_worktree_best_effort(
                    repo_root,
                    Path::new(&prepared.dir),
                    Some(&prepared.branch),
                )
                .await;
            }
            WorktreeOrigin::ReusedDone {
                old_task_id,
                old_branch,
                repo_root,
            } => {
                if !old_branch.is_empty() {
                    let _ = Self::checkout_branch(&prepared.dir, old_branch).await;
                }
                let _ = git::git_raw(repo_root, &["branch", "-D", "--", &prepared.branch], 15).await;
                let restored = old_branch.clone();
                let _ = self.mutate_task(old_task_id, |t| {
                    if t.worktree_branch.is_none() && !restored.is_empty() {
                        t.worktree_branch = Some(restored.clone());
                    }
                    Ok(())
                });
            }
        }
    }

    /// `task/<id8>` worktree for one card; `None` means the session runs in the project dir.
    async fn prepare_worktree(&self, project: &str, task_id: &str) -> Option<PreparedWorktree> {
        let _serial = self.worktree_lock.lock().await;
        let root = PathBuf::from(git::find_repo_root(Path::new(project)).await?);
        let branch = format!("task/{}", Self::short_id(task_id));
        if let Some(reused) = self.reuse_done_worktree(&root, &branch).await {
            return Some(reused);
        }
        let repo_name = root
            .file_name()
            .map(|n| n.to_string_lossy().to_string())
            .unwrap_or_else(|| "repo".to_string());
        let dir = root
            .parent()
            .unwrap_or(Path::new("/"))
            .join(format!("{repo_name}-{}", Self::short_id(task_id)))
            .to_string_lossy()
            .to_string();
        let dir = PathBuf::from(dir);
        if git::add_worktree(&root, &dir, &branch).await.is_ok() {
            return Some(PreparedWorktree {
                dir: dir.to_string_lossy().to_string(),
                branch,
                origin: WorktreeOrigin::NewlyCreated { repo_root: root },
            });
        }
        // Branch/dir already exists (re-running the same card): reuse that worktree.
        if git::is_registered_worktree(&root, &dir).await {
            return Some(PreparedWorktree {
                dir: dir.to_string_lossy().to_string(),
                branch,
                origin: WorktreeOrigin::ExistingOwn,
            });
        }
        None
    }

    /// Model route from settings for a task situation (only whitelisted routes apply).
    async fn situation_model_route(&self, situation: Option<TaskSituation>) -> Option<String> {
        let situation = situation?;
        let settings = self.store.load_settings().ok()?;
        let route = settings.situation_models.get(&situation)?.trim().to_string();
        if route.is_empty() || !settings.allowed_models.contains(&route) {
            return None;
        }
        Some(route)
    }

    pub(crate) async fn start_execution(
        &self,
        task_id: &str,
        agent_preset: Option<&str>,
    ) -> Result<StartExecutionResult> {
        let _guard = self.task_locks.lock(task_id).await;
        self.start_execution_locked(task_id, agent_preset).await
    }

    /// Caller MUST hold `self.task_locks.lock(task_id)`.
    async fn start_execution_locked(
        &self,
        task_id: &str,
        agent_preset: Option<&str>,
    ) -> Result<StartExecutionResult> {
        let task = self.load_task(task_id)?;
        let project = task
            .project
            .clone()
            .unwrap_or_else(|| task.directory.clone());
        let seat_title = format!(
            "{} · {}",
            project.rsplit('/').next().unwrap_or(project.as_str()),
            task.title.chars().take(24).collect::<String>()
        );
        // Check existing session reuse BEFORE allocating any new worktree (fixes B3/I1/I3).
        if let Some(recorded) = task
            .captain_session_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            let existing_branch = task
                .worktree_branch
                .as_deref()
                .map(str::trim)
                .filter(|b| !b.is_empty())
                .map(ToString::to_string);
            if let Some(ref b) = existing_branch
                && Path::new(&task.directory).exists()
            {
                let _ = Self::checkout_branch(&task.directory, b).await;
            }
            let brief = render::build_execution_brief(&task);
            if self.deliver_to_session(recorded, &brief, None).await.is_ok() {
                let session_id = recorded.to_string();
                let (updated, ()) = self.mutate_task(task_id, |t| {
                    t.status = Status::InProgress;
                    t.execution_started_at = Some(now_ms());
                    Ok(())
                })?;
                let _ = self
                    .bridge
                    .ensure_workspace_seat(EnsureWorkspaceSeatRequest {
                        path: updated.directory.clone(),
                        title: seat_title,
                        session_ids: vec![session_id.clone()],
                    })
                    .await;
                return Ok(StartExecutionResult {
                    task_id: task_id.to_string(),
                    session_id,
                    status: updated.status,
                    directory: updated.directory,
                    worktree_branch: existing_branch,
                    reused_session: true,
                });
            }
        }
        // A card that already owns a worktree keeps using it (never stacks a second one).
        let prepared = match task
            .worktree_branch
            .as_deref()
            .map(str::trim)
            .filter(|b| !b.is_empty())
        {
            Some(branch) if Path::new(&task.directory).exists() => {
                if Self::checkout_branch(&task.directory, branch).await {
                    Some(PreparedWorktree {
                        dir: task.directory.clone(),
                        branch: branch.to_string(),
                        origin: WorktreeOrigin::ExistingOwn,
                    })
                } else {
                    self.prepare_worktree(&project, task_id).await
                }
            }
            _ => self.prepare_worktree(&project, task_id).await,
        };
        let workdir = prepared
            .as_ref()
            .map(|w| w.dir.clone())
            .unwrap_or_else(|| project.clone());
        let _ = tokio::fs::create_dir_all(&workdir).await;
        let _ = self
            .bridge
            .ensure_workspace_seat(EnsureWorkspaceSeatRequest {
                path: workdir.clone(),
                title: seat_title.clone(),
                session_ids: Vec::new(),
            })
            .await;
        let brief_task = {
            let mut t = task.clone();
            t.directory = workdir.clone();
            if let Some(w) = prepared.as_ref() {
                t.worktree_branch = Some(w.branch.clone());
            }
            t
        };
        let brief = render::build_execution_brief(&brief_task);
        let branch = prepared.as_ref().map(|w| w.branch.clone());
        let preset = agent_preset
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(DEFAULT_EXEC_PRESET)
            .to_string();
        let created = match self
            .bridge
            .create_session(CreateSessionRequest {
                session_id: None,
                cwd: workdir.clone(),
                agent_preset: preset,
            })
            .await
        {
            Ok(resp) => resp,
            // Preset not declared by this composition: fall back to the full tool set.
            Err(_) => match self
                .bridge
                .create_session(CreateSessionRequest {
                    session_id: None,
                    cwd: workdir.clone(),
                    agent_preset: "all".to_string(),
                })
                .await
            {
                Ok(resp) => resp,
                Err(_) => {
                    if let Some(w) = prepared.as_ref() {
                        self.rollback_worktree(w).await;
                    }
                    return Err(OrchestratorError::new(
                        ErrorCode::CreationFailed,
                        "the execution session could not be created",
                    ));
                }
            },
        };
        let session_id = created.session_id;
        if session_id.trim().is_empty() {
            if let Some(w) = prepared.as_ref() {
                self.rollback_worktree(w).await;
            }
            return Err(OrchestratorError::new(
                ErrorCode::DeliveryUnavailable,
                "the execution session was created without a session id",
            ));
        }
        if let Some(route) = self.situation_model_route(task.situation).await
            && let Some((provider, model)) = route.split_once('/')
        {
            let _ = self
                .bridge
                .select_model(SelectModelRequest {
                    session_id: session_id.clone(),
                    provider: provider.to_string(),
                    model: model.to_string(),
                })
                .await;
        }
        // Deliver first, persist after: a failed delivery must not fake `in-progress` or leak a worktree (fixes I3).
        if let Err(e) = self.deliver_to_session(&session_id, &brief, None).await {
            if let Some(w) = prepared.as_ref() {
                self.rollback_worktree(w).await;
            }
            return Err(OrchestratorError::new(
                ErrorCode::DeliveryUnavailable,
                format!("the execution session could not be briefed: {}", e.message),
            ));
        }
        let stamp = now_ms();
        let (updated, ()) = self.mutate_task(task_id, |t| {
            t.status = Status::InProgress;
            t.execution_started_at = Some(stamp);
            t.captain_session_id = Some(session_id.clone());
            t.directory = workdir.clone();
            if let Some(b) = &branch {
                t.worktree_branch = Some(b.clone());
            }
            let mut conversations = t.conversations.clone().unwrap_or_default();
            let short_id: String = session_id
                .trim_start_matches("session-")
                .chars()
                .take(8)
                .collect();
            conversations.push(ConversationSummary {
                id: session_id.clone(),
                short_id,
                cwd: Some(workdir.clone()),
                created_at: Some(stamp),
                origin: None,
            });
            t.conversations = Some(conversations);
            Ok(())
        })?;
        let _ = self
            .bridge
            .ensure_workspace_seat(EnsureWorkspaceSeatRequest {
                path: workdir.clone(),
                title: seat_title,
                session_ids: vec![session_id.clone()],
            })
            .await;
        Ok(StartExecutionResult {
            task_id: task_id.to_string(),
            session_id,
            status: updated.status,
            directory: updated.directory,
            worktree_branch: branch,
            reused_session: false,
        })
    }
    pub(crate) async fn assign(
        &self,
        task_id: &str,
        category: &str,
        charter: Option<&str>,
        manager_session_id: Option<&str>,
    ) -> Result<AssignResult> {
        let key = category.trim();
        if key.is_empty() {
            return Err(OrchestratorError::new(ErrorCode::InvalidInput, "category must be a non-empty string"));
        }
        let _cat_guard = self.category_locks.lock(key).await;
        let _task_guard = self.task_locks.lock(task_id).await;
        let task = self.load_task(task_id)?;
        let registry = self.store.load_captains()?;
        let entry = registry.get(key).cloned();
        let stamp = now_ms();
        // Reuse branch: same session, dispatch round + 1.
        if let Some(existing) = entry
            .as_ref()
            .and_then(|e| e.session_id.clone())
            .filter(|s| !s.trim().is_empty())
        {
            let brief = render::build_dispatch_brief(&task);
            self.deliver_to_session(&existing, &brief, manager_session_id).await?;
            let k = key.to_string();
            let _ = self.store.mutate_captains(|reg| {
                if let Some(target) = reg.get_mut(&k) {
                    target.last_dispatch_at = Some(stamp);
                }
                Ok(())
            });
            let (updated, round) = self.mutate_task(task_id, |t| {
                t.category = Some(k.clone());
                t.captain_session_id = Some(existing.clone());
                t.dispatch_round += 1;
                t.status = Status::InProgress;
                t.execution_started_at = Some(stamp);
                Ok(t.dispatch_round)
            })?;
            return Ok(AssignResult {
                task_id: updated.id,
                category: k,
                captain_session_id: existing,
                dispatch_round: round,
                created: false,
                charter: entry.map(|e| e.charter).unwrap_or_default(),
            });
        }
        // Create branch: charter persona + the full 11-name management deny-list (fixes C9).
        let manager = manager_session_id
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| {
                OrchestratorError::new(
                    ErrorCode::ManagerAgentRequired,
                    "assigning a new captain needs a live manager session id",
                )
            })?;
        let charter_text = charter
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string)
            .or_else(|| entry.as_ref().map(|e| e.charter.clone()))
            .unwrap_or_default();
        let child_id = uuid::Uuid::new_v4().to_string();
        let k = key.to_string();
        let c = charter_text.clone();
        // Reserve the id first so concurrent assigns cannot double-create (M0).
        self.store.mutate_captains(|reg| {
            let created_at = reg.get(&k).map(|e| e.created_at).unwrap_or(stamp);
            reg.insert(
                k.clone(),
                CaptainRecord {
                    charter: c.clone(),
                    session_id: Some(child_id.clone()),
                    created_at,
                    last_dispatch_at: Some(stamp),
                },
            );
            Ok(())
        })?;
        let persona = render::build_charter_persona(key, &charter_text, &task);
        let deny: Vec<String> = MANAGEMENT_TOOL_NAMES.iter().map(|s| s.to_string()).collect();
        let started = match self
            .bridge
            .subagent_start(SubagentStartRequest {
                manager_session_id: manager.to_string(),
                prompt: persona.clone(),
                persona,
                deny_tools: deny,
                child_id: Some(child_id.clone()),
                label: Some(format!("队长·{key}")),
            })
            .await
        {
            Ok(resp) => resp,
            Err(e) => {
                self.swap_captain(k.clone(), child_id.clone(), c.clone())
                    .await;
                let code = match e.code {
                    ErrorCode::ManagerAgentRequired | ErrorCode::DeliveryUnavailable => e.code,
                    _ => ErrorCode::CreationFailed,
                };
                return Err(OrchestratorError::new(
                    code,
                    format!("creating captain session for {k} failed: {}", e.message),
                ));
            }
        };
        let captain_session_id = {
            let returned = started.session_id.trim();
            if returned.is_empty() {
                child_id.clone()
            } else {
                returned.to_string()
            }
        };
        if captain_session_id != child_id {
            let actual = captain_session_id.clone();
            let reserved = child_id.clone();
            let _ = self.store.mutate_captains(|reg| {
                if let Some(rec) = reg.get_mut(&k)
                    && rec.session_id.as_deref() == Some(reserved.as_str())
                {
                    rec.session_id = Some(actual.clone());
                }
                Ok(())
            });
        }
        let (updated, round) = self.mutate_task(task_id, |t| {
            t.category = Some(k.clone());
            t.captain_session_id = Some(captain_session_id.clone());
            t.dispatch_round += 1;
            t.status = Status::InProgress;
            t.execution_started_at = Some(stamp);
            Ok(t.dispatch_round)
        })?;
        Ok(AssignResult {
            task_id: updated.id,
            category: k,
            captain_session_id,
            dispatch_round: round,
            created: true,
            charter: charter_text,
        })
    }

    /// Clear a reserved captain session id that never materialized (keeps charter + createdAt).
    async fn swap_captain(&self, category: String, child_id: String, charter: String) {
        let _ = self.store.mutate_captains(|reg| {
            let entry = reg.get(&category);
            if entry.and_then(|e| e.session_id.as_deref()) == Some(child_id.as_str()) {
                reg.insert(
                    category.clone(),
                    CaptainRecord {
                        charter: charter.clone(),
                        session_id: None,
                        created_at: reg.get(&category).map(|e| e.created_at).unwrap_or_else(now_ms),
                        last_dispatch_at: None,
                    },
                );
            }
            Ok(())
        });
    }

    pub(crate) async fn nudge(&self, task_id: &str, manager_session_id: Option<&str>) -> Result<NudgeResult> {
        let task = self.load_task(task_id)?;
        let Some(captain) = task
            .captain_session_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        else {
            return Err(OrchestratorError::new(
                ErrorCode::NotDispatched,
                format!("task {task_id} has not been dispatched to a captain"),
            ));
        };
        let text = render::build_nudge_text(&task);
        self.deliver_to_session(captain, &text, manager_session_id).await?;
        let at = now_ms();
        let _ = self.mutate_task(task_id, |t| {
            t.last_nudge_at = Some(at);
            Ok(())
        })?;
        Ok(NudgeResult {
            task_id: task_id.to_string(),
            last_nudge_at: at,
        })
    }

    pub(crate) async fn reply(
        &self,
        task_id: &str,
        text: &str,
        manager_session_id: Option<&str>,
    ) -> Result<ReplyResult> {
        let body = text.trim();
        if body.is_empty() {
            return Err(OrchestratorError::new(ErrorCode::InvalidInput, "reply text is required"));
        }
        let task = self.load_task(task_id)?;
        let Some(captain) = task
            .captain_session_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        else {
            return Err(OrchestratorError::new(
                ErrorCode::NotDispatched,
                format!("task {task_id} has not been dispatched to a captain"),
            ));
        };
        let text = render::build_reply_text(&task, body);
        let delivery = self.deliver_to_session(captain, &text, manager_session_id).await?;
        let at = now_ms();
        let _ = self.mutate_task(task_id, |t| {
            t.last_reply = Some(TextStamp {
                text: body.to_string(),
                at,
            });
            Ok(())
        })?;
        Ok(ReplyResult {
            task_id: task_id.to_string(),
            delivery,
            at,
        })
    }
    /// Sweep `in-progress` cards whose session is gone: promote work that exists, retry once,
    /// then mark `problem`. Single-flight, never scans session directories (fixes C1/C2/C7/I2).
    pub(crate) async fn reconcile(&self, idle_ms: Option<i64>, limit: Option<usize>) -> Result<ReconcileReport> {
        let Ok(_single) = self.reconcile_lock.try_lock() else {
            return Ok(ReconcileReport {
                skipped: true,
                ..Default::default()
            });
        };
        let idle_ms = idle_ms.unwrap_or(10 * 60_000).max(0);
        let limit = limit.unwrap_or(20);
        let stale: Vec<TaskRecord> = self
            .store
            .load_tasks()?
            .into_iter()
            .filter(|t| t.status == Status::InProgress)
            .take(limit)
            .collect();
        let mut report = ReconcileReport {
            examined: stale.len(),
            ..Default::default()
        };
        for task in stale {
            let _guard = self.task_locks.lock(&task.id).await;
            let live = match self.load_task(&task.id) {
                Ok(t) => t,
                Err(e) if e.code == ErrorCode::TaskNotFound => continue,
                Err(e) => return Err(e),
            };
            if live.status != Status::InProgress {
                report.left += 1;
                continue;
            }
            // C2: only a report produced by THIS round (after the execution start) counts.
            let produced = live.report.as_ref().filter(|r| {
                r.at >= live.execution_started_at.unwrap_or(0) && r.status != Some(Status::Problem)
            });
            if produced.is_some() {
                let _ = self.mutate_task(&live.id, |t| {
                    t.status = Status::WaitingCheck;
                    Ok(())
                });
                let _ = self.open_test_round(&live.id, true).await?;
                report.to_waiting_check += 1;
                continue;
            }
            // C1: ask the host whether the session is alive; never guess from disk.
            let recorded = live
                .captain_session_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty());
            if let Some(session) = recorded {
                match self.bridge.probe_session(session.to_string()).await {
                    Ok(p) if p.live => {
                        let still_busy = p
                            .last_activity_ms
                            .map(|at| now_ms() - at < idle_ms)
                            .unwrap_or(true);
                        if still_busy {
                            report.left += 1;
                            continue;
                        }
                    }
                    Ok(_) => {}
                    // Transient host-probe errors must not falsely mark a running task dead.
                    Err(_) => {
                        report.left += 1;
                        continue;
                    }
                }
            }
            // I2: commits OR uncommitted files both count as output (cwd mode included).
            let output = git::worktree_has_output(
                Path::new(&live.directory),
                live.worktree_branch.as_deref(),
            )
            .await;
            if output.ahead_commits > 0 || output.dirty_lines > 0 {
                let branch_label = live
                    .worktree_branch
                    .clone()
                    .unwrap_or_else(|| live.directory.clone());
                let body = if output.ahead_commits > 0 {
                    format!(
                        "自动对账：执行会话已结束，工作区里有 {} 个提交，按已完成待验收。",
                        output.ahead_commits
                    )
                } else {
                    format!(
                        "自动对账：执行会话已结束，工作区里有 {} 个文件改动，按已完成待验收。",
                        output.dirty_lines
                    )
                };
                let at = now_ms();
                let _ = self.mutate_task(&live.id, |t| {
                    if t.status != Status::InProgress {
                        return Err(OrchestratorError::new(
                            ErrorCode::InvalidStatus,
                            "task changed while reconciling",
                        ));
                    }
                    t.status = Status::WaitingCheck;
                    t.report = Some(TaskReport {
                        text: body.clone(),
                        at,
                        evidence: Some(vec![
                            format!("分支 {branch_label}"),
                            format!("提交 {} / 改动 {} 行", output.ahead_commits, output.dirty_lines),
                            format!("目录 {}", t.directory),
                        ]),
                        status: None,
                    });
                    Ok(())
                });
                let _ = self.open_test_round(&live.id, true).await?;
                report.to_waiting_check += 1;
                continue;
            }
            if live.auto_retries.unwrap_or(0) < 1 {
                let _ = self.mutate_task(&live.id, |t| {
                    t.auto_retries = Some(t.auto_retries.unwrap_or(0) + 1);
                    Ok(())
                });
                if self.start_execution_locked(&live.id, None).await.is_ok() {
                    report.retried += 1;
                    continue;
                }
            }
            let at = now_ms();
            let _ = self.mutate_task(&live.id, |t| {
                if t.status != Status::InProgress {
                    return Err(OrchestratorError::new(
                        ErrorCode::InvalidStatus,
                        "task changed while reconciling",
                    ));
                }
                t.status = Status::Problem;
                t.report = Some(TaskReport {
                    text: "自动对账：执行会话已结束且工作区没有产出，自动重试也没能起新会话。".to_string(),
                    at,
                    evidence: None,
                    status: None,
                });
                Ok(())
            });
            report.blocked += 1;
        }
        Ok(report)
    }
}
