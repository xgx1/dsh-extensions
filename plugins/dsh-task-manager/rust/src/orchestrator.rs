//! Task-manager orchestration engine, Part A: contract types, engine struct, keyed locks,
//! CRUD / status / console / Q&A / report / settings / managed view.
//! Part B lives in orch_exec.rs (start_execution, assign, nudge, reply, reconcile).
#![allow(dead_code)]

use crate::bridge::{
    CreateSessionRequest, DeliverMessageRequest, DeliveryTransport, EnsureWorkspaceSeatRequest,
    HostBridge, MessageSourceKind, SubagentFollowupRequest,
};
use crate::git;
use crate::managed::{self, ManagedView};
use crate::models::*;
pub use crate::orch_types::*;
use crate::render;
use crate::store::Store;
use serde_json::Value;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Weak};

/// Per-key async mutex map; entries are Weak so idle keys never leak (fixes I6).
#[derive(Default)]
pub struct KeyedLocks {
    map: std::sync::Mutex<HashMap<String, Weak<tokio::sync::Mutex<()>>>>,
}

impl KeyedLocks {
    pub async fn lock(&self, key: &str) -> tokio::sync::OwnedMutexGuard<()> {
        let m = {
            let mut map = self.map.lock().unwrap_or_else(|e| e.into_inner());
            map.retain(|_, w| w.strong_count() > 0);
            match map.get(key).and_then(Weak::upgrade) {
                Some(m) => m,
                None => {
                    let m = Arc::new(tokio::sync::Mutex::new(()));
                    map.insert(key.to_string(), Arc::downgrade(&m));
                    m
                }
            }
        };
        m.lock_owned().await
    }
}

#[derive(Debug, Clone)]
pub struct EngineConfig {
    pub process_cwd: PathBuf,
    pub home_dir: Option<PathBuf>,
}

pub struct TaskManagerEngine {
    pub(crate) store: Arc<Store>,
    pub(crate) bridge: Arc<dyn HostBridge>,
    pub(crate) cfg: EngineConfig,
    /// keys: "global" or canonical project path.
    pub(crate) console_locks: KeyedLocks,
    /// keys: task id.
    pub(crate) task_locks: KeyedLocks,
    /// keys: captain category.
    pub(crate) category_locks: KeyedLocks,
    /// serialises worktree allocation/reuse (fixes C3).
    pub(crate) worktree_lock: tokio::sync::Mutex<()>,
    /// single-flight reconcile (fixes C7/I13).
    pub(crate) reconcile_lock: tokio::sync::Mutex<()>,
}

impl TaskManagerEngine {
    pub fn new(store: Arc<Store>, bridge: Arc<dyn HostBridge>, cfg: EngineConfig) -> Self {
        Self {
            store,
            bridge,
            cfg,
            console_locks: KeyedLocks::default(),
            task_locks: KeyedLocks::default(),
            category_locks: KeyedLocks::default(),
            worktree_lock: tokio::sync::Mutex::new(()),
            reconcile_lock: tokio::sync::Mutex::new(()),
        }
    }

    /// Process-local config (cwd + home) as the engine sees it.
    pub fn config(&self) -> &EngineConfig {
        &self.cfg
    }

    /// Canonical state directory (the store's db lives here).
    pub fn state_dir(&self) -> &Path {
        self.store.state_dir()
    }

    pub(crate) fn console_dir(&self) -> PathBuf {
        self.store.state_dir().join("console")
    }

    pub(crate) fn resolve_path(&self, raw: &str) -> PathBuf {
        let p = Path::new(raw);
        if p.is_absolute() {
            git::normalize_lexical(p)
        } else {
            git::normalize_lexical(&self.cfg.process_cwd.join(p))
        }
    }

    fn new_id() -> String {
        uuid::Uuid::new_v4().to_string()
    }

    pub(crate) fn load_task(&self, task_id: &str) -> Result<TaskRecord> {
        self.store
            .load_tasks()?
            .into_iter()
            .find(|t| t.id == task_id)
            .ok_or_else(|| {
                OrchestratorError::new(ErrorCode::TaskNotFound, format!("task {task_id} not found"))
            })
    }

    pub(crate) fn mutate_task<R, F>(&self, task_id: &str, f: F) -> Result<(TaskRecord, R)>
    where
        F: FnOnce(&mut TaskRecord) -> Result<R>,
    {
        let id = task_id.to_string();
        self.store.mutate_tasks(|tasks| {
            let target = tasks.iter_mut().find(|t| t.id == id).ok_or_else(|| {
                OrchestratorError::new(ErrorCode::TaskNotFound, format!("task {id} not found"))
            })?;
            let out = f(target)?;
            target.updated_at = now_ms();
            Ok((target.clone(), out))
        })
    }

    pub(crate) async fn deliver_to_session(
        &self,
        session_id: &str,
        text: &str,
        manager_session_id: Option<&str>,
    ) -> Result<DeliveryTransport> {
        let first = self
            .bridge
            .deliver_message(DeliverMessageRequest {
                session_id: session_id.to_string(),
                text: text.to_string(),
                source: MessageSourceKind::TaskManager,
            })
            .await;
        match first {
            Ok(resp) => Ok(resp.transport),
            Err(primary) => {
                let Some(manager) = manager_session_id.filter(|m| !m.is_empty()) else {
                    return Err(primary);
                };
                self.bridge
                    .subagent_followup(SubagentFollowupRequest {
                        manager_session_id: manager.to_string(),
                        session_id: session_id.to_string(),
                        text: text.to_string(),
                    })
                    .await
                    .map(|()| DeliveryTransport::Resumed)
                    .map_err(|_| primary)
            }
        }
    }
    pub(crate) async fn ensure_manager_session(
        &self,
        project: Option<&str>,
        preset: &str,
    ) -> Result<ConsoleManagerRecord> {
        let console_cwd = self.console_dir();
        let _ = tokio::fs::create_dir_all(&console_cwd).await;
        let state = self.store.load_console()?;
        let existing = match project {
            None => state.global.clone(),
            Some(pr) => state.projects.as_ref().and_then(|m| m.get(pr)).cloned(),
        };
        let cwd = existing
            .as_ref()
            .and_then(|r| r.cwd.clone())
            .unwrap_or_else(|| console_cwd.to_string_lossy().to_string());
        let mut session_id: Option<String> = None;
        if let Some(prev) = existing.as_ref().map(|r| r.session_id.clone())
            && let Ok(resp) = self
                .bridge
                .create_session(CreateSessionRequest {
                    session_id: Some(prev),
                    cwd: cwd.clone(),
                    agent_preset: preset.to_string(),
                })
                .await
        {
            session_id = Some(resp.session_id);
        }
        let consultext = console_cwd.to_string_lossy().to_string();
        let session_id = match session_id {
            Some(id) => id,
            None => {
                let resp = self
                    .bridge
                    .create_session(CreateSessionRequest {
                        session_id: None,
                        cwd: consultext.clone(),
                        agent_preset: preset.to_string(),
                    })
                    .await
                    .map_err(|_| {
                        OrchestratorError::new(
                            ErrorCode::DeliveryUnavailable,
                            "sessionController cannot create sessions; cannot start a manager conversation",
                        )
                    })?;
                let stamp = now_ms();
                let record = ConsoleManagerRecord {
                    session_id: resp.session_id.clone(),
                    created_at: existing.as_ref().map(|r| r.created_at).unwrap_or(stamp),
                    last_used_at: Some(stamp),
                    sources: existing.as_ref().and_then(|r| r.sources.clone()),
                    cwd: Some(consultext.clone()),
                    preset: Some(preset.to_string()),
                    updated_at: Some(stamp),
                };
                self.persist_manager(project, record.clone())?;
                let _ = self
                    .bridge
                    .ensure_workspace_seat(EnsureWorkspaceSeatRequest {
                        path: consultext.clone(),
                        title: "任务台·管理器".to_string(),
                        session_ids: vec![resp.session_id],
                    })
                    .await;
                return Ok(record);
            }
        };
        let stamp = now_ms();
        let record = ConsoleManagerRecord {
            session_id,
            created_at: existing.as_ref().map(|r| r.created_at).unwrap_or(stamp),
            last_used_at: Some(stamp),
            sources: existing.as_ref().and_then(|r| r.sources.clone()),
            cwd: Some(cwd.clone()),
            preset: Some(preset.to_string()),
            updated_at: Some(stamp),
        };
        self.persist_manager(project, record.clone())?;
        let _ = self
            .bridge
            .ensure_workspace_seat(EnsureWorkspaceSeatRequest {
                path: cwd,
                title: "任务台·管理器".to_string(),
                session_ids: vec![record.session_id.clone()],
            })
            .await;
        Ok(record)
    }

    fn persist_manager(&self, project: Option<&str>, record: ConsoleManagerRecord) -> Result<()> {
        let key = project.map(ToString::to_string);
        self.store.mutate_console(|state| {
            match key.as_deref() {
                None => state.global = Some(record.clone()),
                Some(pr) => {
                    let map = state.projects.get_or_insert_with(Default::default);
                    map.insert(pr.to_string(), record.clone());
                }
            }
            Ok(())
        })
    }

    pub fn list(&self) -> Result<Vec<TaskRecord>> {
        let mut tasks = self.store.load_tasks()?;
        tasks.sort_by_key(|t| std::cmp::Reverse(t.updated_at));
        Ok(tasks)
    }

    pub async fn state_snapshot(&self) -> Result<StateSnapshot> {
        let mut tasks = self.store.load_tasks()?;
        let sessions = self.bridge.list_sessions().await.unwrap_or_default();
        for task in tasks.iter_mut() {
            task.conversations = Some(crate::workspaces::conversations_for(&task.directory, &sessions));
            render::attach_test_doc_html(task);
        }
        tasks.sort_by_key(|t| std::cmp::Reverse(t.updated_at));
        let projects = summarize_projects(&tasks);
        Ok(StateSnapshot { tasks, projects })
    }

    pub async fn context_info(&self, session_id: Option<&str>) -> Result<ContextInfo> {
        let session_cwd = match session_id.map(str::trim).filter(|s| !s.is_empty()) {
            Some(sid) => self.bridge.get_session_cwd(sid.to_string()).await?,
            None => None,
        };
        let raw = self.bridge.list_workspaces().await?;
        Ok(crate::workspaces::build_context(session_cwd.as_deref(), &raw, &self.cfg.process_cwd).await)
    }
    // Nine field values describe one card; grouping them would just move the noise.
    #[allow(clippy::too_many_arguments)]
    fn build_record(
        id: String,
        title: String,
        content: String,
        run_mode: RunMode,
        directory: String,
        situation: Option<TaskSituation>,
        worktree_branch: Option<String>,
        needs_final_review: bool,
        stamp: i64,
    ) -> TaskRecord {
        TaskRecord {
            id,
            title,
            content,
            status: Status::NotStarted,
            run_mode,
            directory,
            situation,
            worktree_branch,
            merge_commit: None,
            merge_error: None,
            auto_retries: None,
            conversations: None,
            category: None,
            captain_session_id: None,
            dispatch_round: 0,
            report: None,
            test_doc: None,
            test_started_at: None,
            execution_started_at: None,
            needs_final_review,
            last_nudge_at: None,
            last_reply: None,
            console_session_id: None,
            project: None,
            sources: None,
            questions: None,
            next_steps: None,
            created_at: stamp,
            updated_at: stamp,
            extra: Default::default(),
        }
    }

    fn parse_situation(raw: Option<&str>) -> Result<Option<TaskSituation>> {
        match raw.map(str::trim) {
            None | Some("") => Ok(None),
            Some(v) => TaskSituation::parse(v)
                .map(Some)
                .ok_or_else(|| {
                    OrchestratorError::new(
                        ErrorCode::InvalidInput,
                        "situation must be simple, complex, or long-running",
                    )
                }),
        }
    }

    pub async fn create_task(&self, input: CreateTaskInput) -> Result<TaskRecord> {
        let content = input.content.trim();
        if content.is_empty() {
            return Err(OrchestratorError::new(ErrorCode::InvalidInput, "task content is required"));
        }
        let situation = Self::parse_situation(input.situation.as_deref())?;
        let run_mode = input.run_mode.unwrap_or(RunMode::Cwd);
        let stamp = now_ms();
        let title = match input.title.as_deref().map(str::trim) {
            Some(t) if !t.is_empty() => t.to_string(),
            _ => auto_title(content),
        };
        let directory;
        let mut worktree_branch = None;
        let mut rollback: Option<(PathBuf, String)> = None;
        let raw_dir = input
            .directory
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| {
                OrchestratorError::new(ErrorCode::InvalidInput, "an absolute directory is required")
            })?;
        let target = self.resolve_path(raw_dir);
        match run_mode {
            RunMode::Cwd => {
                if target == Path::new("/") {
                    return Err(OrchestratorError::new(
                        ErrorCode::InvalidInput,
                        "refusing to run a task directly in the filesystem root",
                    ));
                }
                directory = target.to_string_lossy().to_string();
            }
            RunMode::ExistingWorktree => {
                if !target.exists() {
                    return Err(OrchestratorError::new(
                        ErrorCode::InvalidInput,
                        format!("worktree directory does not exist: {}", target.display()),
                    ));
                }
                directory = target.to_string_lossy().to_string();
            }
            RunMode::NewWorktree => {
                let branch = input
                    .worktree_branch
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .ok_or_else(|| {
                        OrchestratorError::new(
                            ErrorCode::InvalidInput,
                            "new-worktree mode requires worktreeBranch",
                        )
                    })?;
                let branch = git::validate_branch_name(branch).await?;
                let repo_root = git::find_repo_root(&target)
                    .await
                    .map(PathBuf::from)
                    .ok_or_else(|| {
                        OrchestratorError::new(
                            ErrorCode::InvalidInput,
                            format!("not a git repository: {}", target.display()),
                        )
                    })?;
                let repo_name = repo_root
                    .file_name()
                    .map(|n| n.to_string_lossy().to_string())
                    .unwrap_or_else(|| "repo".to_string());
                let new_dir = repo_root
                    .parent()
                    .unwrap_or(Path::new("/"))
                    .join(format!("{repo_name}-{}", git::branch_dir_name(&branch)));
                git::add_worktree(&repo_root, &new_dir, &branch).await?;
                rollback = Some((repo_root, branch.clone()));
                worktree_branch = Some(branch);
                directory = new_dir.to_string_lossy().to_string();
            }
        }
        let record = Self::build_record(
            Self::new_id(),
            title,
            content.to_string(),
            run_mode,
            directory.clone(),
            situation,
            worktree_branch,
            input.needs_final_review.unwrap_or(false),
            stamp,
        );
        let stored = self.store.mutate_tasks(|tasks| {
            tasks.push(record.clone());
            Ok(record.clone())
        });
        match stored {
            Ok(task) => Ok(task),
            Err(e) => {
                if let Some((repo, branch)) = rollback {
                    git::remove_worktree_best_effort(&repo, Path::new(&directory), Some(&branch)).await;
                }
                Err(e)
            }
        }
    }

    pub async fn delete_task(&self, task_id: &str) -> Result<String> {
        let _guard = self.task_locks.lock(task_id).await;
        let id = task_id.to_string();
        self.store.mutate_tasks(|tasks| {
            let idx = tasks.iter().position(|t| t.id == id).ok_or_else(|| {
                OrchestratorError::new(ErrorCode::TaskNotFound, format!("task {id} not found"))
            })?;
            if tasks[idx].status == Status::InProgress {
                return Err(OrchestratorError::new(
                    ErrorCode::TaskInProgress,
                    format!("task {id} is in progress; change its status before deleting"),
                ));
            }
            tasks.remove(idx);
            Ok(id.clone())
        })
    }
    /// Merge a worktree task branch into its main worktree under `worktree_lock` when closing as `done`.
    async fn merge_if_done(&self, task: &TaskRecord, target_status: Status) -> git::MergeOutcome {
        if target_status != Status::Done {
            return git::MergeOutcome::default();
        }
        let Some(branch) = task
            .worktree_branch
            .as_deref()
            .map(str::trim)
            .filter(|b| !b.is_empty())
        else {
            return git::MergeOutcome::default();
        };
        let _serial = self.worktree_lock.lock().await;
        let project = task.project.clone().map(PathBuf::from);
        git::merge_task_branch(project.as_deref(), Path::new(&task.directory), branch).await
    }

    pub async fn set_status(
        &self,
        task_id: &str,
        status: Status,
        caller_session_id: Option<&str>,
    ) -> Result<TaskRecord> {
        let _guard = self.task_locks.lock(task_id).await;
        let before = self.load_task(task_id)?;
        // C9: an execution session may not close a needsFinalReview task by itself.
        if let Some(sid) = caller_session_id.map(str::trim).filter(|s| !s.is_empty())
            && before.captain_session_id.as_deref() == Some(sid)
            && before.needs_final_review
            && status == Status::Done
        {
            return Err(OrchestratorError::new(
                ErrorCode::NotCaptain,
                "this task needs a final human review: report done via task_report instead of setting status directly",
            ));
        }
        let merge = self.merge_if_done(&before, status).await;
        let stamp = now_ms();
        let merged_commit = merge.merge_commit.clone();
        let merged_error = merge.merge_error.clone();
        let (task, prior) = self.mutate_task(task_id, |t| {
            let prior = t.status;
            t.status = status;
            if status == Status::InProgress {
                t.execution_started_at = Some(stamp);
            }
            if status == Status::Done {
                if let Some(c) = &merged_commit {
                    t.merge_commit = Some(c.clone());
                }
                t.merge_error = merged_error.clone();
            }
            Ok(prior)
        })?;
        let task = if task.status == Status::WaitingCheck && prior != Status::WaitingCheck {
            self.open_test_round(task_id, true).await?
        } else {
            task
        };
        Ok(task)
    }

    pub async fn set_test_doc(&self, caller_session_id: &str, task_id: &str, text: &str) -> Result<TaskRecord> {
        let caller = caller_session_id.trim();
        if caller.is_empty() {
            return Err(OrchestratorError::new(ErrorCode::NotCaptain, "test doc requires a sessionId"));
        }
        let body = text.trim();
        if body.is_empty() {
            return Err(OrchestratorError::new(ErrorCode::InvalidInput, "test doc text is required"));
        }
        let _guard = self.task_locks.lock(task_id).await;
        let caller = caller.to_string();
        let body = body.to_string();
        let stamp = now_ms();
        // Identity check happens inside the same transaction (fixes I5 TOC-TOU).
        let (task, ()) = self.mutate_task(task_id, |t| {
            if t.captain_session_id.as_deref() != Some(caller.as_str()) {
                return Err(OrchestratorError::new(
                    ErrorCode::NotCaptain,
                    format!("session {caller} is not the captain of task {task_id}"),
                ));
            }
            t.test_doc = Some(TaskTestDoc {
                text: body.clone(),
                at: stamp,
                origin: TestDocOrigin::Session,
                html: None,
            });
            Ok(())
        })?;
        Ok(task)
    }

    pub(crate) async fn open_test_round(&self, task_id: &str, force_new_round: bool) -> Result<TaskRecord> {
        let stamp = now_ms();
        let (task, brief) = self.mutate_task(task_id, |t| {
            let regenerated = render::apply_test_doc_for_round(t, stamp, force_new_round);
            Ok(if regenerated { Some(render::build_test_brief(t)) } else { None })
        })?;
        let Some(brief) = brief else { return Ok(task) };
        let already_briefed = task
            .test_started_at
            .is_some_and(|at| at >= task.report.as_ref().map(|r| r.at).unwrap_or(0));
        let session = task.captain_session_id.clone().unwrap_or_default();
        if already_briefed || session.is_empty() {
            return Ok(task);
        }
        if self
            .deliver_to_session(&session, &brief, task.console_session_id.as_deref())
            .await
            .is_err()
        {
            // The execution session is gone: the doc stays on the card for its next owner.
            return Ok(task);
        }
        let (updated, ()) = self.mutate_task(task_id, |t| {
            t.test_started_at = Some(now_ms());
            Ok(())
        })?;
        Ok(updated)
    }

    pub fn console_state(&self) -> Result<ConsoleState> {
        self.store.load_console()
    }
    pub async fn assign_to_console(
        &self,
        text: &str,
        cwd: Option<&str>,
        sources: Option<Vec<String>>,
    ) -> Result<ConsoleDispatchResult> {
        let body = text.trim();
        if body.is_empty() {
            return Err(OrchestratorError::new(ErrorCode::InvalidInput, "a task description is required"));
        }
        let _guard = self.console_locks.lock("global").await;
        let manager = self.ensure_manager_session(None, GLOBAL_MANAGER_PRESET).await?;
        let hint = cwd.map(str::trim).filter(|s| !s.is_empty());
        let clean_sources: Vec<String> = sources
            .unwrap_or_default()
            .into_iter()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .collect();
        let briefs = crate::workspaces::collect_workspace_briefs(
            &self.bridge.list_workspaces().await.unwrap_or_default(),
            self.store.state_dir(),
            self.cfg.home_dir.as_deref(),
        )
        .await;
        let body = render::build_console_assignment(
            body,
            hint,
            if clean_sources.is_empty() { None } else { Some(&clean_sources) },
            &briefs,
        );
        let delivered = self.deliver_to_session(&manager.session_id, &body, None).await?;
        Ok(ConsoleDispatchResult {
            manager_session_id: manager.session_id,
            delivered,
        })
    }

    pub async fn dispatch_to_project(&self, input: DispatchProjectInput) -> Result<ProjectDispatchResult> {
        let body = input.text.trim();
        if body.is_empty() {
            return Err(OrchestratorError::new(ErrorCode::InvalidInput, "a task description is required"));
        }
        let situation = Self::parse_situation(input.situation.as_deref())?;
        // C8: only infer a directory from free text when no explicit project was given,
        // and never let a URL or an existing regular file hijack the project path.
        let picked = input
            .project
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string)
            .or_else(|| extract_abs_path(body));
        let Some(picked) = picked else {
            return Err(OrchestratorError::new(
                ErrorCode::InvalidInput,
                "a project (git root or working directory) is required",
            ));
        };
        let absolute = self.resolve_path(&picked);
        let ensured = git::ensure_project_repo(&absolute).await?;
        let project = git::git_root_of(Path::new(&ensured)).await;
        let _guard = self.console_locks.lock(&project).await;
        let clean_sources: Vec<String> = input
            .sources
            .unwrap_or_default()
            .into_iter()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .collect();
        let existing = self.store.load_tasks()?.into_iter().find(|t| {
            t.project.as_deref() == Some(project.as_str())
                && t.status != Status::Done
                && t.content.trim() == body
        });
        if let Some(task) = existing {
            let manager = self.ensure_manager_session(Some(&project), PROJECT_MANAGER_PRESET).await?;
            let brief = render::build_project_brief(&task, true);
            let delivered = self.deliver_to_session(&manager.session_id, &brief, None).await?;
            return Ok(ProjectDispatchResult {
                task_id: task.id,
                project,
                manager_session_id: manager.session_id,
                delivered,
                reused: true,
            });
        }
        let manager = self.ensure_manager_session(Some(&project), PROJECT_MANAGER_PRESET).await?;
        let stamp = now_ms();
        let sources = if clean_sources.is_empty() { None } else { Some(clean_sources) };
        let title = match input.title.as_deref().map(str::trim) {
            Some(t) if !t.is_empty() => t.to_string(),
            _ => auto_title(body),
        };
        let mut record = Self::build_record(
            Self::new_id(),
            title,
            body.to_string(),
            RunMode::Cwd,
            project.clone(),
            situation,
            None,
            false,
            stamp,
        );
        record.console_session_id = Some(manager.session_id.clone());
        record.project = Some(project.clone());
        record.sources = sources;
        let task = self.store.mutate_tasks(|tasks| {
            tasks.push(record.clone());
            Ok(record.clone())
        })?;
        let brief = render::build_project_brief(&task, false);
        let delivered = self.deliver_to_session(&manager.session_id, &brief, None).await?;
        Ok(ProjectDispatchResult {
            task_id: task.id,
            project,
            manager_session_id: manager.session_id,
            delivered,
            reused: false,
        })
    }

    pub fn set_project_sources(&self, project: &str, sources: Vec<String>) -> Result<ProjectSourcesResult> {
        let key = project.trim();
        if key.is_empty() {
            return Err(OrchestratorError::new(ErrorCode::InvalidInput, "a project is required"));
        }
        let mut seen = std::collections::BTreeSet::new();
        let wanted: Vec<String> = sources
            .into_iter()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty() && seen.insert(s.clone()))
            .collect();
        let k = key.to_string();
        let stamp = now_ms();
        let stored = wanted.clone();
        self.store.mutate_console(|state| {
            let rec = state
                .projects
                .as_mut()
                .and_then(|m| m.get_mut(&k))
                .ok_or_else(|| {
                    OrchestratorError::new(
                        ErrorCode::TaskNotFound,
                        format!("project {k} has no project manager yet"),
                    )
                })?;
            rec.sources = if stored.is_empty() { None } else { Some(stored.clone()) };
            rec.last_used_at = Some(stamp);
            rec.updated_at = Some(stamp);
            Ok(())
        })?;
        Ok(ProjectSourcesResult {
            project: k,
            sources: wanted,
        })
    }
    pub async fn add_question(&self, task_id: &str, text: &str, recommendation: Option<&str>) -> Result<TaskQuestion> {
        let body = text.trim();
        if body.is_empty() {
            return Err(OrchestratorError::new(ErrorCode::InvalidInput, "question text is required"));
        }
        let _guard = self.task_locks.lock(task_id).await;
        let question = TaskQuestion {
            id: Self::new_id(),
            text: body.to_string(),
            recommendation: recommendation
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToString::to_string),
            at: now_ms(),
            answer: None,
        };
        let q = question.clone();
        let (_, ()) = self.mutate_task(task_id, |t| {
            if t.status == Status::Done {
                return Err(OrchestratorError::new(
                    ErrorCode::InvalidStatus,
                    format!("task {task_id} is already done"),
                ));
            }
            t.questions.get_or_insert_with(Vec::new).push(q.clone());
            t.status = Status::WaitingReply;
            Ok(())
        })?;
        Ok(question)
    }

    pub fn add_next_step(&self, task_id: &str, text: &str, decided_by: DecidedBy) -> Result<TaskNextStep> {
        let body = text.trim();
        if body.is_empty() {
            return Err(OrchestratorError::new(ErrorCode::InvalidInput, "next step text is required"));
        }
        let step = TaskNextStep {
            id: Self::new_id(),
            text: body.to_string(),
            decided_by,
            at: now_ms(),
        };
        let s = step.clone();
        let (_, ()) = self.mutate_task(task_id, |t| {
            t.next_steps.get_or_insert_with(Vec::new).push(s.clone());
            Ok(())
        })?;
        Ok(step)
    }

    pub async fn answer_question(
        &self,
        task_id: &str,
        question_id: Option<&str>,
        text: &str,
        manager_session_id: Option<&str>,
    ) -> Result<AnswerResult> {
        let body = text.trim();
        if body.is_empty() {
            return Err(OrchestratorError::new(ErrorCode::InvalidInput, "an answer is required"));
        }
        let _guard = self.task_locks.lock(task_id).await;
        // C4: blank/absent question id means "the first open question".
        let qid = question_id.map(str::trim).filter(|s| !s.is_empty());
        let stamp = now_ms();
        let (task, question) = self.mutate_task(task_id, |t| apply_answer_to_task(t, qid, body, stamp))?;
        let answer_text = render::build_answer_text(&task, &question, body);
        let manager = manager_session_id
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string)
            .or_else(|| task.console_session_id.clone());
        if let Some(m) = manager.as_deref() {
            let note = format!("{answer_text}\n\n答复将直接送达执行会话；你无需转发，跟进卡片进度即可。");
            let _ = self.deliver_to_session(m, &note, None).await;
        }
        let Some(captain) = task
            .captain_session_id
            .as_deref()
            .filter(|s| !s.is_empty())
            .map(ToString::to_string)
        else {
            return Ok(AnswerResult {
                task,
                question,
                delivered: "none".to_string(),
            });
        };
        let delivered = match self.deliver_to_session(&captain, &answer_text, manager.as_deref()).await {
            Ok(DeliveryTransport::Live) => "live",
            Ok(DeliveryTransport::Resumed) => "resumed",
            Err(_) => "none",
        };
        Ok(AnswerResult {
            task,
            question,
            delivered: delivered.to_string(),
        })
    }

    pub async fn report(
        &self,
        caller_session_id: &str,
        task_id: &str,
        status: Status,
        text: &str,
        evidence: Option<Vec<String>>,
    ) -> Result<TaskRecord> {
        let caller = caller_session_id.trim();
        if caller.is_empty() {
            return Err(OrchestratorError::new(ErrorCode::NotCaptain, "report requires a sessionId"));
        }
        let body = text.trim();
        if body.is_empty() {
            return Err(OrchestratorError::new(ErrorCode::InvalidInput, "report text is required"));
        }
        let _guard = self.task_locks.lock(task_id).await;
        let before = self.load_task(task_id)?;
        if before.captain_session_id.as_deref() != Some(caller) {
            return Err(OrchestratorError::new(
                ErrorCode::NotCaptain,
                format!(
                    "session {caller} is not the captain of task {task_id} (dispatched to {})",
                    before.captain_session_id.as_deref().unwrap_or("nobody")
                ),
            ));
        }
        let effective_status = if before.needs_final_review && status == Status::Done {
            Status::WaitingCheck
        } else {
            status
        };
        let merge = self.merge_if_done(&before, effective_status).await;
        let caller = caller.to_string();
        let body = body.to_string();
        let stamp = now_ms();
        let merged_commit = merge.merge_commit.clone();
        let merged_error = merge.merge_error.clone();
        let (task, prior) = self.mutate_task(task_id, |t| {
            if t.captain_session_id.as_deref() != Some(caller.as_str()) {
                return Err(OrchestratorError::new(
                    ErrorCode::NotCaptain,
                    format!(
                        "session {caller} is not the captain of task {task_id} (dispatched to {})",
                        t.captain_session_id.as_deref().unwrap_or("nobody")
                    ),
                ));
            }
            let prior = t.status;
            let (effective, _) = apply_report_to_task(t, status, body.clone(), evidence.clone(), stamp);
            if effective == Status::Done {
                if let Some(c) = &merged_commit {
                    t.merge_commit = Some(c.clone());
                }
                t.merge_error = merged_error.clone();
            }
            Ok(prior)
        })?;
        let task = if task.status == Status::WaitingCheck && prior != Status::WaitingCheck {
            self.open_test_round(task_id, true).await?
        } else {
            task
        };
        Ok(task)
    }

    pub async fn apply_report_human(
        &self,
        task_id: &str,
        status: Status,
        text: &str,
        evidence: Option<Vec<String>>,
    ) -> Result<TaskRecord> {
        let body = text.trim();
        if body.is_empty() {
            return Err(OrchestratorError::new(ErrorCode::InvalidInput, "report text is required"));
        }
        let _guard = self.task_locks.lock(task_id).await;
        let before = self.load_task(task_id)?;
        let merge = self.merge_if_done(&before, status).await;
        let body = body.to_string();
        let stamp = now_ms();
        let merged_commit = merge.merge_commit.clone();
        let merged_error = merge.merge_error.clone();
        let (task, prior) = self.mutate_task(task_id, |t| {
            let prior = t.status;
            // Human approval is authoritative: never clamp human-submitted done reports.
            let (effective, _) = apply_report_to_task_with_clamp(
                t,
                status,
                body.clone(),
                evidence.clone(),
                stamp,
                false,
            );
            if effective == Status::Done {
                if let Some(c) = &merged_commit {
                    t.merge_commit = Some(c.clone());
                }
                t.merge_error = merged_error.clone();
            }
            Ok(prior)
        })?;
        let task = if task.status == Status::WaitingCheck && prior != Status::WaitingCheck {
            self.open_test_round(task_id, true).await?
        } else {
            task
        };
        Ok(task)
    }

    pub fn list_mine(&self, caller_session_id: &str) -> Result<Vec<TaskRecord>> {
        let mut tasks: Vec<TaskRecord> = self
            .store
            .load_tasks()?
            .into_iter()
            .filter(|t| t.captain_session_id.as_deref() == Some(caller_session_id))
            .collect();
        tasks.sort_by_key(|t| std::cmp::Reverse(t.updated_at));
        Ok(tasks)
    }

    pub fn captains(&self) -> Result<Vec<CaptainSummary>> {
        let registry = self.store.load_captains()?;
        let tasks = self.store.load_tasks()?;
        Ok(crate::store::summarize_captains(&registry, &tasks))
    }

    pub fn set_charter(&self, category: &str, charter: &str) -> Result<CaptainRecord> {
        let key = category.trim();
        if key.is_empty() {
            return Err(OrchestratorError::new(ErrorCode::InvalidInput, "category must be a non-empty string"));
        }
        let stamp = now_ms();
        let k = key.to_string();
        let c = charter.to_string();
        self.store.mutate_captains(|reg| {
            let record = match reg.get(&k) {
                Some(existing) => CaptainRecord {
                    charter: c.clone(),
                    ..existing.clone()
                },
                None => CaptainRecord {
                    charter: c.clone(),
                    session_id: None,
                    created_at: stamp,
                    last_dispatch_at: None,
                },
            };
            reg.insert(k.clone(), record.clone());
            Ok(record)
        })
    }

    pub fn get_settings(&self) -> Result<TaskSettings> {
        self.store.load_settings()
    }

    pub fn save_settings(&self, raw: &Value) -> Result<TaskSettings> {
        let settings = normalize_settings(raw);
        self.store.save_settings(&settings)
    }

    pub async fn settings_with_catalog(&self) -> Result<SettingsResponse> {
        let settings = self.store.load_settings()?;
        let models = self.bridge.list_model_catalog().await.unwrap_or_default();
        Ok(SettingsResponse { settings, models })
    }
    pub async fn managed_view(&self) -> Result<ManagedView> {
        let snapshot = self.bridge.read_managed_snapshot().await?;
        let mut view = managed::read_managed_view(snapshot.as_ref());
        let mut managers: Vec<String> = view.cards.iter().map(|c| c.manager_id.clone()).collect();
        managers.sort();
        managers.dedup();
        let mut events_by_manager: HashMap<String, Vec<Value>> = HashMap::new();
        for manager_id in managers {
            if let Ok(events) = self.bridge.read_session_events(manager_id.clone()).await {
                events_by_manager.insert(manager_id, events);
            }
        }
        managed::apply_latest_reports(&mut view.cards, &events_by_manager);
        Ok(view)
    }

    pub async fn managed_reply(&self, manager_session_id: &str, text: &str) -> Result<ManagedReplyResult> {
        let body = text.trim();
        if body.is_empty() {
            return Err(OrchestratorError::new(ErrorCode::InvalidInput, "a reply is required"));
        }
        if manager_session_id.trim().is_empty() {
            return Err(OrchestratorError::new(ErrorCode::InvalidInput, "a manager session id is required"));
        }
        let transport = self.deliver_to_session(manager_session_id, body, None).await?;
        Ok(ManagedReplyResult {
            manager_session_id: manager_session_id.to_string(),
            transport,
        })
    }

    pub async fn managed_report(
        &self,
        manager_session_id: &str,
        worker_session_id: &str,
        wants_html: bool,
    ) -> Result<(String, String)> {
        let snapshot = self.bridge.read_managed_snapshot().await?;
        let view = managed::read_managed_view(snapshot.as_ref());
        let mut cards: Vec<_> = view
            .cards
            .into_iter()
            .filter(|c| c.manager_id == manager_session_id && c.worker_id == worker_session_id)
            .take(1)
            .collect();
        if cards.is_empty() {
            return Err(OrchestratorError::new(
                ErrorCode::TaskNotFound,
                format!("managed worker {worker_session_id} not found under manager {manager_session_id}"),
            ));
        }
        let events = self
            .bridge
            .read_session_events(manager_session_id.to_string())
            .await
            .unwrap_or_default();
        let mut events_by_manager: HashMap<String, Vec<Value>> = HashMap::new();
        events_by_manager.insert(manager_session_id.to_string(), events);
        managed::apply_latest_reports(&mut cards, &events_by_manager);
        let card = &cards[0];
        let events = events_by_manager.get(manager_session_id).map(Vec::as_slice).unwrap_or(&[]);
        if wants_html {
            Ok((
                "text/html; charset=utf-8".to_string(),
                managed::build_managed_report_html(card, events),
            ))
        } else {
            Ok((
                "text/markdown; charset=utf-8".to_string(),
                managed::build_managed_report_markdown(card, events),
            ))
        }
    }
}

fn is_path_char(b: u8) -> bool {
    b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.' | b'/' | b'~' | b'+')
}

/// First absolute directory-looking token in free text; skips URL schemes and existing files (fixes C8).
pub(crate) fn extract_abs_path(body: &str) -> Option<String> {
    let bytes = body.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] != b'/' {
            i += 1;
            continue;
        }
        // A path segment inside a URL is not a directory: skip the whole URL word.
        let word_start = body[..i].rfind(char::is_whitespace).map(|w| w + 1).unwrap_or(0);
        let word_end = body[i..].find(char::is_whitespace).map(|w| i + w).unwrap_or(bytes.len());
        if body[word_start..i].contains("://") || bytes.get(i + 1) == Some(&b'/') {
            i = word_end;
            continue;
        }
        let start = i;
        let mut end = i;
        while end < word_end && is_path_char(bytes[end]) {
            end += 1;
        }
        let token = &body[start..end];
        let trimmed = token.trim_end_matches(['.', ',', ';', ':', ')', ']', '}', '`', '"', '\\']);
        if trimmed.len() > 1 {
            let is_file = std::fs::metadata(trimmed).map(|m| m.is_file()).unwrap_or(false);
            if !is_file {
                return Some(trimmed.to_string());
            }
        }
        i = end.max(i + 1);
    }
    None
}
