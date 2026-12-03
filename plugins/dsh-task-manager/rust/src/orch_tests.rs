//! Orchestrator engine tests: MockHostBridge + temp state dirs + throwaway git repos.
//! Each test asserts the post-fix behaviour of reconcile / dispatch / status / delivery paths.
#![allow(dead_code)]

use crate::bridge::*;
use crate::git;
use crate::models::*;
use crate::orchestrator::*;
use crate::store::Store;
use serde_json::Value;
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use tempfile::TempDir;

fn path_str(p: &Path) -> String {
    p.to_string_lossy().into_owned()
}

/// Configurable fake host: every DSH boundary call is recorded and can be failed.
#[derive(Debug)]
pub struct MockState {
    pub live: bool,
    pub last_activity_ms: Option<i64>,
    pub session_cwd: Option<String>,
    pub sessions: Vec<RawSessionRow>,
    pub workspaces: Vec<RawWorkspaceRow>,
    pub deliver_ok: bool,
    pub deliver_transport: DeliveryTransport,
    pub followup_ok: bool,
    pub create_session_ok: bool,
    pub next_session_seq: usize,
    pub model_catalog: Vec<ModelCatalogEntry>,
    /// When set, probe_session waits on this permit before answering (concurrency tests).
    pub probe_gate: Option<Arc<tokio::sync::Semaphore>>,
    pub deliver_calls: Vec<DeliverMessageRequest>,
    pub create_session_calls: Vec<CreateSessionRequest>,
    pub followup_calls: Vec<SubagentFollowupRequest>,
    pub probe_calls: Vec<String>,
    pub subagent_starts: Vec<SubagentStartRequest>,
    pub seat_requests: Vec<EnsureWorkspaceSeatRequest>,
    pub select_model_calls: Vec<SelectModelRequest>,
}

impl Default for MockState {
    fn default() -> Self {
        Self {
            live: false,
            last_activity_ms: None,
            session_cwd: None,
            sessions: Vec::new(),
            workspaces: Vec::new(),
            deliver_ok: true,
            deliver_transport: DeliveryTransport::Live,
            followup_ok: true,
            create_session_ok: true,
            next_session_seq: 1,
            model_catalog: Vec::new(),
            probe_gate: None,
            deliver_calls: Vec::new(),
            create_session_calls: Vec::new(),
            followup_calls: Vec::new(),
            probe_calls: Vec::new(),
            subagent_starts: Vec::new(),
            seat_requests: Vec::new(),
            select_model_calls: Vec::new(),
        }
    }
}

pub struct MockBridge {
    st: Mutex<MockState>,
}

impl MockBridge {
    pub fn new() -> Self {
        Self { st: Mutex::new(MockState::default()) }
    }

    fn st(&self) -> std::sync::MutexGuard<'_, MockState> {
        self.st.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub fn config<R>(&self, f: impl FnOnce(&mut MockState) -> R) -> R {
        let mut guard = self.st();
        f(&mut guard)
    }

    pub fn delivers(&self) -> Vec<DeliverMessageRequest> {
        self.st().deliver_calls.clone()
    }

    pub fn creates(&self) -> Vec<CreateSessionRequest> {
        self.st().create_session_calls.clone()
    }

    pub fn followups(&self) -> Vec<SubagentFollowupRequest> {
        self.st().followup_calls.clone()
    }

    pub fn probes(&self) -> Vec<String> {
        self.st().probe_calls.clone()
    }
}

impl Default for MockBridge {
    fn default() -> Self {
        Self::new()
    }
}

fn mock_err(msg: &str) -> OrchestratorError {
    OrchestratorError::new(ErrorCode::DeliveryUnavailable, msg.to_string())
}

impl HostBridge for MockBridge {
    fn create_session(
        &self,
        req: CreateSessionRequest,
    ) -> BoxFuture<'_, Result<CreateSessionResponse>> {
        Box::pin(async move {
            let mut st = self.st();
            if !st.create_session_ok {
                return Err(OrchestratorError::new(
                    ErrorCode::CreationFailed,
                    "mock create_session failed",
                ));
            }
            st.create_session_calls.push(req.clone());
            let session_id = match req.session_id.clone() {
                Some(prev) => prev,
                None => {
                    let n = st.next_session_seq;
                    st.next_session_seq += 1;
                    format!("session-mock-{n}")
                }
            };
            Ok(CreateSessionResponse { session_id })
        })
    }

    fn deliver_message(
        &self,
        req: DeliverMessageRequest,
    ) -> BoxFuture<'_, Result<DeliverMessageResponse>> {
        Box::pin(async move {
            let mut st = self.st();
            if !st.deliver_ok {
                return Err(mock_err("mock deliver_message failed"));
            }
            let transport = st.deliver_transport;
            st.deliver_calls.push(req);
            Ok(DeliverMessageResponse { transport })
        })
    }

    fn probe_session(&self, session_id: String) -> BoxFuture<'_, Result<ProbeSessionResponse>> {
        Box::pin(async move {
            let (live, last, gate) = {
                let mut st = self.st();
                st.probe_calls.push(session_id);
                (st.live, st.last_activity_ms, st.probe_gate.clone())
            };
            if let Some(gate) = gate {
                let permit = gate
                    .acquire()
                    .await
                    .map_err(|_| OrchestratorError::new(ErrorCode::InternalError, "probe gate closed"))?;
                permit.forget();
            }
            Ok(ProbeSessionResponse { live, last_activity_ms: last })
        })
    }

    fn select_model(&self, req: SelectModelRequest) -> BoxFuture<'_, Result<()>> {
        Box::pin(async move {
            self.st().select_model_calls.push(req);
            Ok(())
        })
    }

    fn list_model_catalog(&self) -> BoxFuture<'_, Result<Vec<ModelCatalogEntry>>> {
        Box::pin(async move { Ok(self.st().model_catalog.clone()) })
    }

    fn ensure_workspace_seat(&self, req: EnsureWorkspaceSeatRequest) -> BoxFuture<'_, Result<()>> {
        Box::pin(async move {
            self.st().seat_requests.push(req);
            Ok(())
        })
    }

    fn list_workspaces(&self) -> BoxFuture<'_, Result<Vec<RawWorkspaceRow>>> {
        Box::pin(async move { Ok(self.st().workspaces.clone()) })
    }

    fn list_sessions(&self) -> BoxFuture<'_, Result<Vec<RawSessionRow>>> {
        Box::pin(async move { Ok(self.st().sessions.clone()) })
    }

    fn get_session_cwd(&self, _session_id: String) -> BoxFuture<'_, Result<Option<String>>> {
        Box::pin(async move { Ok(self.st().session_cwd.clone()) })
    }

    fn read_managed_snapshot(&self) -> BoxFuture<'_, Result<Option<serde_json::Value>>> {
        Box::pin(async move { Ok(None) })
    }

    fn read_session_events(&self, _session_id: String) -> BoxFuture<'_, Result<Vec<serde_json::Value>>> {
        Box::pin(async move { Ok(Vec::new()) })
    }

    fn subagent_start(&self, req: SubagentStartRequest) -> BoxFuture<'_, Result<SubagentStartResponse>> {
        Box::pin(async move {
            self.st().subagent_starts.push(req);
            Ok(SubagentStartResponse { session_id: "session-captain-new".to_string() })
        })
    }

    fn subagent_followup(&self, req: SubagentFollowupRequest) -> BoxFuture<'_, Result<()>> {
        Box::pin(async move {
            let mut st = self.st();
            if !st.followup_ok {
                return Err(mock_err("mock subagent_followup failed"));
            }
            st.followup_calls.push(req);
            Ok(())
        })
    }

    fn has_live_agent(&self, _session_id: String) -> BoxFuture<'_, Result<bool>> {
        Box::pin(async move { Ok(self.st().live) })
    }
}

struct Harness {
    tmp: TempDir,
    engine: Arc<TaskManagerEngine>,
    bridge: Arc<MockBridge>,
}

impl Harness {
    fn new() -> Self {
        let tmp = TempDir::new().expect("tempdir");
        let state = tmp.path().join("state");
        let store = Arc::new(Store::open(&state).expect("store"));
        let bridge = Arc::new(MockBridge::new());
        let engine = Arc::new(TaskManagerEngine::new(
            store,
            bridge.clone(),
            EngineConfig {
                process_cwd: tmp.path().to_path_buf(),
                home_dir: None,
            },
        ));
        Self { tmp, engine, bridge }
    }

    fn path(&self, name: &str) -> PathBuf {
        self.tmp.path().join(name)
    }

    fn plain_dir(&self, name: &str) -> String {
        let p = self.path(name);
        fs::create_dir_all(&p).expect("create dir");
        path_str(&p)
    }

    async fn repo(&self, name: &str) -> PathBuf {
        PathBuf::from(git::ensure_project_repo(&self.path(name)).await.expect("repo"))
    }
}

fn new_task(id: &str, directory: &str) -> TaskRecord {
    let stamp = now_ms();
    TaskRecord {
        id: id.to_string(),
        title: format!("task {id}"),
        content: "finish the job".to_string(),
        status: Status::NotStarted,
        run_mode: RunMode::Cwd,
        directory: directory.to_string(),
        situation: None,
        worktree_branch: None,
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
        needs_final_review: false,
        last_nudge_at: None,
        last_reply: None,
        console_session_id: None,
        project: None,
        sources: None,
        questions: None,
        next_steps: None,
        created_at: stamp,
        updated_at: stamp,
        extra: BTreeMap::new(),
    }
}

fn seed(engine: &TaskManagerEngine, task: TaskRecord) {
    engine
        .store
        .mutate_tasks(|tasks| {
            tasks.push(task);
            Ok(())
        })
        .expect("seed task");
}

async fn commit_file(repo: &Path, name: &str, content: &str, msg: &str) {
    fs::write(repo.join(name), content).expect("write file");
    git::git_raw(repo, &["add", name], 15).await.expect("git add");
    git::git_raw(
        repo,
        &[
            "-c",
            "user.name=tester",
            "-c",
            "user.email=tester@local",
            "-c",
            "commit.gpgsign=false",
            "commit",
            "-q",
            "-m",
            msg,
        ],
        15,
    )
    .await
    .expect("git commit");
}

// ---------------------------------------------------------------- reconcile (C1/C2/I2)

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn reconcile_probe_session_keeps_live_recently_active_task() {
    let h = Harness::new();
    let dir = h.plain_dir("work");
    let mut task = new_task("task-live", &dir);
    task.status = Status::InProgress;
    task.captain_session_id = Some("session-live".to_string());
    task.execution_started_at = Some(now_ms());
    seed(&h.engine, task);
    h.bridge.config(|st| {
        st.live = true;
        st.last_activity_ms = Some(now_ms());
    });

    let report = h.engine.reconcile(Some(10 * 60_000), None).await.expect("reconcile");
    assert!(!report.skipped, "no concurrent sweep, so nothing to skip");
    assert_eq!(report.examined, 1);
    assert_eq!(report.left, 1, "live + recently active task must be left alone");
    assert_eq!(report.to_waiting_check, 0);
    assert_eq!(report.retried, 0);
    assert_eq!(report.blocked, 0);
    assert_eq!(h.bridge.probes(), vec!["session-live".to_string()]);
    let after = h.engine.load_task("task-live").expect("load");
    assert_eq!(after.status, Status::InProgress);
    assert!(after.report.is_none(), "no synthetic report was written");
    assert!(after.auto_retries.is_none(), "no retry was burned");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn reconcile_probe_session_flips_stale_live_task() {
    let h = Harness::new();
    let repo = h.repo("stale-repo").await;
    commit_file(&repo, "seed.txt", "seed\n", "seed").await;
    let mut task = new_task("task-stale", &path_str(&repo));
    task.status = Status::InProgress;
    task.captain_session_id = Some("session-stale".to_string());
    task.execution_started_at = Some(now_ms() - 60 * 60_000);
    seed(&h.engine, task);
    h.bridge.config(|st| {
        st.live = true;
        st.last_activity_ms = Some(now_ms() - 60 * 60_000);
    });
    fs::write(repo.join("work.txt"), "output\n").expect("write dirty file");

    let report = h.engine.reconcile(Some(10 * 60_000), None).await.expect("reconcile");
    assert_eq!(report.examined, 1);
    assert_eq!(report.to_waiting_check, 1, "stale live session with output flips to waiting-check");
    assert_eq!(report.left, 0);
    assert_eq!(report.blocked, 0);
    let after = h.engine.load_task("task-stale").expect("load");
    assert_eq!(after.status, Status::WaitingCheck);
    let body = after.report.as_ref().expect("synthetic report").text.clone();
    assert!(body.contains("1 个文件改动"), "report must name the dirty count: {body}");
    assert!(body.contains("自动对账"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn reconcile_ignores_stale_report() {
    let h = Harness::new();
    let repo = h.repo("oldreport-repo").await;
    commit_file(&repo, "seed.txt", "seed\n", "seed").await;
    let started = now_ms();
    let mut task = new_task("task-oldreport", &path_str(&repo));
    task.status = Status::InProgress;
    task.captain_session_id = Some("session-oldreport".to_string());
    task.execution_started_at = Some(started);
    task.report = Some(TaskReport {
        text: "stale report from the previous round".to_string(),
        at: started - 5_000,
        evidence: Some(vec!["branch old".to_string()]),
        status: Some(Status::WaitingCheck),
    });
    seed(&h.engine, task);
    h.bridge.config(|st| {
        st.live = false;
    });
    fs::write(repo.join("dirty.txt"), "changed\n").expect("write");

    let report = h.engine.reconcile(Some(10 * 60_000), None).await.expect("reconcile");
    let after = h.engine.load_task("task-oldreport").expect("load");
    assert_eq!(after.status, Status::WaitingCheck);
    let synthetic = after.report.as_ref().expect("report");
    assert!(synthetic.at >= started, "fresh report replaces the stale one");
    assert_ne!(synthetic.text, "stale report from the previous round");
    assert!(synthetic.text.contains("1 个文件改动"), "got {:?}", synthetic.text);
    assert_eq!(report.to_waiting_check, 1);

    // Same shape but with NO output at all: the stale report must not flip the card.
    let h2 = Harness::new();
    let clean = h2.repo("oldreport-clean").await;
    commit_file(&clean, "seed.txt", "seed\n", "seed").await;
    let started2 = now_ms();
    let mut t2 = new_task("task-oldreport-clean", &path_str(&clean));
    t2.status = Status::InProgress;
    t2.captain_session_id = Some("session-oldreport-clean".to_string());
    t2.execution_started_at = Some(started2);
    t2.report = Some(TaskReport {
        text: "stale report from the previous round".to_string(),
        at: started2 - 5_000,
        evidence: Some(vec!["branch old".to_string()]),
        status: Some(Status::WaitingCheck),
    });
    // Retry already spent so the card lands in problem instead of retrying silently.
    t2.auto_retries = Some(1);
    seed(&h2.engine, t2);
    let report2 = h2.engine.reconcile(Some(10 * 60_000), None).await.expect("reconcile");
    assert_eq!(report2.to_waiting_check, 0, "stale report alone must not promote the card");
    let after2 = h2.engine.load_task("task-oldreport-clean").expect("load");
    assert_eq!(after2.status, Status::Problem);
    assert!(after2.report.as_ref().expect("report").text.contains("没有产出"));
    assert_eq!(after2.report.as_ref().expect("report").evidence, None);
    assert_eq!(report2.blocked, 1);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn reconcile_cwd_mode_detects_dirty_tree() {
    let h = Harness::new();
    let repo = h.repo("cwd-dirty").await;
    commit_file(&repo, "tracked.txt", "v1\n", "base").await;
    let mut task = new_task("task-cwd-dirty", &path_str(&repo));
    task.status = Status::InProgress;
    task.captain_session_id = Some("session-cwd-dirty".to_string());
    task.execution_started_at = Some(now_ms());
    task.worktree_branch = None;
    seed(&h.engine, task);
    fs::write(repo.join("tracked.txt"), "v2\n").expect("dirty tracked file");

    let report = h.engine.reconcile(Some(0), None).await.expect("reconcile");
    assert_eq!(report.retried, 0, "output exists, so no retry");
    assert_eq!(report.to_waiting_check, 1);
    let after = h.engine.load_task("task-cwd-dirty").expect("load");
    assert_eq!(after.status, Status::WaitingCheck);
    let evidence = after.report.as_ref().and_then(|r| r.evidence.clone()).expect("evidence");
    assert_eq!(evidence.len(), 3);
    assert!(evidence[0].contains("分支"), "cwd mode labels the directory: {evidence:?}");
    assert!(evidence[0].contains(&path_str(&repo)), "got {:?}", evidence[0]);
    assert!(evidence[1].contains("改动 1 行"), "got {:?}", evidence[1]);
    assert_eq!(after.test_doc.as_ref().map(|d| d.origin), Some(TestDocOrigin::Generated));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn reconcile_single_flight() {
    let h = Harness::new();
    let dir = h.plain_dir("work");
    let mut task = new_task("task-single", &dir);
    task.status = Status::InProgress;
    task.captain_session_id = Some("session-single".to_string());
    task.execution_started_at = Some(now_ms());
    seed(&h.engine, task);

    // Hold the sweep inside probe_session so the second call is guaranteed to overlap.
    let gate = Arc::new(tokio::sync::Semaphore::new(0));
    h.bridge.config(|st| {
        st.live = true;
        st.last_activity_ms = Some(now_ms());
        st.probe_gate = Some(gate.clone());
    });

    let e1 = h.engine.clone();
    let first = tokio::spawn(async move { e1.reconcile(Some(10 * 60_000), None).await });
    tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    let second = h.engine.reconcile(Some(10 * 60_000), None).await.expect("second reconcile");
    assert!(second.skipped, "second concurrent sweep must be skipped");
    assert_eq!(second.examined, 0);
    assert_eq!(second.left, 0);

    gate.add_permits(1);
    let first = first.await.expect("join").expect("first reconcile");
    assert!(!first.skipped);
    assert_eq!(first.examined, 1);
    assert_eq!(first.left, 1);
    assert_eq!(h.bridge.probes().len(), 1, "the skipped sweep must not probe");
}

// ---------------------------------------------------------------- answer_question (C4)

fn seed_questions(engine: &TaskManagerEngine, task_id: &str) -> (String, String) {
    let q1 = engine.add_question(task_id, "question one?", Some("rec one")).expect("q1");
    let q2 = engine.add_question(task_id, "question two?", None).expect("q2");
    (q1.id, q2.id)
}

async fn answer_harness(id: &str) -> Harness {
    let h = Harness::new();
    let dir = h.plain_dir("work");
    let mut task = new_task(id, &dir);
    task.status = Status::WaitingReply;
    seed(&h.engine, task);
    h
}

#[tokio::test]
async fn answer_question_defaults_to_first_open() {
    let h = answer_harness("task-answer").await;
    let (first_id, second_id) = seed_questions(&h.engine, "task-answer");

    // Omitted id answers the first open question.
    let r = h.engine.answer_question("task-answer", None, "yes", None).await.expect("answer");
    assert_eq!(r.question.id, first_id);
    assert_eq!(r.question.answer.as_ref().map(|a| a.text.as_str()), Some("yes"));
    assert_eq!(r.delivered, "none", "no captain session yet");
    let task = h.engine.load_task("task-answer").expect("load");
    assert!(task.questions.as_ref().expect("qs")[0].answer.is_some());
    assert!(task.questions.as_ref().expect("qs")[1].answer.is_none());
    assert_eq!(task.status, Status::WaitingReply, "one question is still open");

    // A blank id is equivalent to omitting it: next call targets question two.
    let r2 = h.engine.answer_question("task-answer", Some("   "), "also yes", None).await.expect("answer 2");
    assert_eq!(r2.question.id, second_id);
    assert_eq!(r2.task.status, Status::InProgress, "all answered -> back to in-progress");
    assert_eq!(r2.task.last_reply.as_ref().map(|s| s.text.as_str()), Some("also yes"));

    // Nothing left to answer.
    let err = h.engine.answer_question("task-answer", None, "third", None).await.unwrap_err();
    assert_eq!(err.code, ErrorCode::InvalidInput);
    assert!(err.message.contains("no question to answer"), "got {}", err.message);

    // Re-answering an explicit id is rejected.
    let err = h.engine.answer_question("task-answer", Some(&first_id), "again", None).await.unwrap_err();
    assert_eq!(err.code, ErrorCode::InvalidInput);
    assert!(err.message.contains("already answered"), "got {}", err.message);
}

#[tokio::test]
async fn answer_question_blank_id_lands_on_first_open_not_answered() {
    let h = answer_harness("task-answer-blank").await;
    let (first_id, second_id) = seed_questions(&h.engine, "task-answer-blank");
    let r1 = h.engine
        .answer_question("task-answer-blank", Some(&first_id), "first", None)
        .await
        .expect("first");
    assert_eq!(r1.question.id, first_id);
    // A blank/whitespace id must target the first OPEN question, never the answered one.
    let r2 = h.engine
        .answer_question("task-answer-blank", Some("\t "), "second", None)
        .await
        .expect("blank id falls through to the first open question");
    assert_eq!(r2.question.id, second_id, "blank id must skip the answered question");
    assert_eq!(r2.question.answer.as_ref().map(|a| a.text.as_str()), Some("second"));
}

// ---------------------------------------------------------------- dispatch_to_project (C8)

#[tokio::test]
async fn dispatch_ignores_url_and_file_path_in_body() {
    let h = Harness::new();
    let project = h.repo("explicit-project").await;
    let other = h.repo("other-project").await;
    let real_file = h.path("existing-file.md");
    fs::write(&real_file, "# doc\n").expect("write file");

    let input = DispatchProjectInput {
        // Both a URL and an existing file path appear in the body; the explicit project wins.
        text: format!(
            "please fix https://example.com/docs/page and see {} then run",
            path_str(&real_file)
        ),
        project: Some(path_str(&project)),
        sources: None,
        situation: None,
    };
    let r = h.engine.dispatch_to_project(input).await.expect("dispatch");
    assert_eq!(r.project, path_str(&project), "explicit project must win over body text");
    assert!(!r.reused, "first dispatch creates a card");
    assert_eq!(r.delivered, DeliveryTransport::Live);
    let task = h.engine.load_task(&r.task_id).expect("load");
    assert_eq!(task.directory, path_str(&project));
    assert_eq!(task.project.as_deref(), Some(path_str(&project).as_str()));
    assert!(task.content.contains("example.com"), "body text is preserved verbatim");
    assert!(!task.directory.contains("other-project"));
    assert!(!task.directory.contains(&path_str(&real_file)));
    assert_eq!(h.bridge.delivers().len(), 1);
    assert!(!other.exists() || !r.project.contains("other-project"));
}

#[tokio::test]
async fn dispatch_does_not_nest_git_init() {
    let h = Harness::new();
    let repo = h.repo("parent-repo").await;
    let sub = repo.join("nested/sub");
    fs::create_dir_all(&sub).expect("subdir");

    let r = h.engine
        .dispatch_to_project(DispatchProjectInput {
            text: "work inside the sub directory".to_string(),
            project: Some(path_str(&sub)),
            sources: None,
            situation: None,
        })
        .await
        .expect("dispatch");
    // The project key is the enclosing repository root, and no nested .git appeared.
    assert_eq!(r.project, path_str(&repo), "dispatch resolves to the enclosing repo root");
    assert!(!sub.join(".git").exists(), "must not create a nested git repository");
    assert_eq!(git::find_repo_root(&sub).await.as_deref(), Some(path_str(&repo).as_str()));
}

#[tokio::test]
async fn dispatch_reuses_open_task_and_creates_after_done() {
    let h = Harness::new();
    let project = h.repo("reuse-project").await;
    let text = "同一个需求".to_string();
    let first = h.engine
        .dispatch_to_project(DispatchProjectInput {
            text: text.clone(),
            project: Some(path_str(&project)),
            sources: None,
            situation: None,
        })
        .await
        .expect("first");
    let second = h.engine
        .dispatch_to_project(DispatchProjectInput {
            text: text.clone(),
            project: Some(path_str(&project)),
            sources: None,
            situation: None,
        })
        .await
        .expect("second");
    assert!(second.reused, "same open content reuses the card");
    assert_eq!(second.task_id, first.task_id);
    assert_eq!(h.engine.list().expect("list").len(), 1);

    h.engine.set_status(&first.task_id, Status::Done, None).await.expect("done");
    let third = h.engine
        .dispatch_to_project(DispatchProjectInput {
            text,
            project: Some(path_str(&project)),
            sources: None,
            situation: None,
        })
        .await
        .expect("third");
    assert!(!third.reused, "a closed card no longer absorbs the same content");
    assert_ne!(third.task_id, first.task_id);
    assert_eq!(h.engine.list().expect("list").len(), 2);
}

#[tokio::test]
async fn dispatch_rejects_body_with_only_url_and_missing_project() {
    let h = Harness::new();
    let err = h.engine
        .dispatch_to_project(DispatchProjectInput {
            text: "see https://example.com/a/b for details".to_string(),
            project: None,
            sources: None,
            situation: None,
        })
        .await
        .unwrap_err();
    assert_eq!(err.code, ErrorCode::InvalidInput);
    assert!(err.message.contains("a project"), "got {}", err.message);
}

// ---------------------------------------------------------------- set_status (C9/merge/concurrency)

#[tokio::test]
async fn set_status_captain_cannot_close_final_review_task() {
    let h = Harness::new();
    let dir = h.plain_dir("work");
    let mut task = new_task("task-review", &dir);
    task.status = Status::InProgress;
    task.needs_final_review = true;
    task.captain_session_id = Some("session-captain".to_string());
    seed(&h.engine, task);

    let err = h.engine
        .set_status("task-review", Status::Done, Some("session-captain"))
        .await
        .unwrap_err();
    assert_eq!(err.code, ErrorCode::NotCaptain);
    assert!(err.message.contains("final human review"), "got {}", err.message);
    let after = h.engine.load_task("task-review").expect("load");
    assert_eq!(after.status, Status::InProgress, "status must be untouched");

    // A different caller (the human / console) may still close it.
    let closed = h.engine.set_status("task-review", Status::Done, None).await.expect("human close");
    assert_eq!(closed.status, Status::Done);

    // Without needsFinalReview the captain may close its own card.
    let h2 = Harness::new();
    let dir2 = h2.plain_dir("work");
    let mut t2 = new_task("task-plain", &dir2);
    t2.status = Status::InProgress;
    t2.captain_session_id = Some("session-captain".to_string());
    seed(&h2.engine, t2);
    let ok = h2
        .engine
        .set_status("task-plain", Status::Done, Some("session-captain"))
        .await
        .expect("captain close allowed");
    assert_eq!(ok.status, Status::Done);
}

#[tokio::test]
async fn set_status_done_merges_branch() {
    let h = Harness::new();
    let repo = h.repo("merge-repo").await;
    commit_file(&repo, "base.txt", "base\n", "base").await;
    let wt = h.path("merge-wt");
    git::add_worktree(&repo, &wt, "task/merge1").await.expect("worktree");
    commit_file(&wt, "feature.txt", "from worktree\n", "feature").await;

    let mut task = new_task("task-merge", &path_str(&wt));
    task.status = Status::InProgress;
    task.run_mode = RunMode::NewWorktree;
    task.worktree_branch = Some("task/merge1".to_string());
    task.project = Some(path_str(&repo));
    seed(&h.engine, task);

    let done = h.engine.set_status("task-merge", Status::Done, None).await.expect("done");
    assert_eq!(done.status, Status::Done);
    let merge_commit = done.merge_commit.clone().expect("merge_commit recorded on the card");
    assert!(!merge_commit.is_empty());
    assert_eq!(done.merge_error, None);
    // The branch really landed in the main worktree.
    assert_eq!(fs::read_to_string(repo.join("feature.txt")).expect("merged file"), "from worktree\n");
}

#[tokio::test]
async fn set_status_done_records_merge_error_on_conflict() {
    let h = Harness::new();
    let repo = h.repo("conflict-repo").await;
    commit_file(&repo, "shared.txt", "base\n", "base").await;
    let wt = h.path("conflict-wt");
    git::add_worktree(&repo, &wt, "task/conflict1").await.expect("worktree");
    commit_file(&repo, "shared.txt", "main-side\n", "main").await;
    commit_file(&wt, "shared.txt", "branch-side\n", "branch").await;

    let mut task = new_task("task-conflict", &path_str(&wt));
    task.status = Status::InProgress;
    task.run_mode = RunMode::NewWorktree;
    task.worktree_branch = Some("task/conflict1".to_string());
    task.project = Some(path_str(&repo));
    seed(&h.engine, task);

    let done = h.engine.set_status("task-conflict", Status::Done, None).await.expect("done");
    assert_eq!(done.status, Status::Done);
    assert_eq!(done.merge_commit, None, "conflict must not record a merge commit");
    let err = done.merge_error.clone().expect("merge_error recorded");
    assert!(err.contains("merge") || err.contains("CONFLICT"), "got {err}");
    assert_eq!(
        fs::read_to_string(repo.join("shared.txt")).expect("main file"),
        "main-side\n",
        "merge must be aborted cleanly"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn concurrent_set_status_same_task_serialised() {
    let h = Harness::new();
    let dir = h.plain_dir("work");
    let mut task = new_task("task-concurrent", &dir);
    task.status = Status::InProgress;
    seed(&h.engine, task);

    let e1 = h.engine.clone();
    let e2 = h.engine.clone();
    let a = tokio::spawn(async move { e1.set_status("task-concurrent", Status::WaitingCheck, None).await });
    let b = tokio::spawn(async move { e2.set_status("task-concurrent", Status::Done, None).await });
    let (ra, rb) = (a.await.expect("join a"), b.await.expect("join b"));
    assert!(ra.is_ok(), "first concurrent set_status must succeed: {:?}", ra.err());
    assert!(rb.is_ok(), "second concurrent set_status must succeed: {:?}", rb.err());

    // Whatever the interleaving, the stored card equals one of the two writes and keeps
    // the field written by the last committed mutation (no lost updates, no panics).
    let after = h.engine.load_task("task-concurrent").expect("load after concurrency");
    assert!(
        after.status == Status::WaitingCheck || after.status == Status::Done,
        "unexpected status {:?}",
        after.status
    );
    assert_eq!(
        after.status,
        *[ra.unwrap().status, rb.unwrap().status].last().expect("one writer"),
        "last committed write wins"
    );
}

// ---------------------------------------------------------------- start_execution (I1/I3/C3)

#[tokio::test]
async fn start_execution_delivery_failure_leaves_state_untouched() {
    let h = Harness::new();
    let dir = h.plain_dir("work");
    let task = new_task("task-delivery-fail", &dir);
    seed(&h.engine, task);
    h.bridge.config(|st| st.deliver_ok = false);

    let err = h.engine.start_execution("task-delivery-fail", None).await.unwrap_err();
    assert_eq!(err.code, ErrorCode::DeliveryUnavailable);
    assert!(err.message.contains("could not be briefed"), "got {}", err.message);

    let after = h.engine.load_task("task-delivery-fail").expect("load");
    assert_eq!(after.status, Status::NotStarted, "no fake in-progress on delivery failure");
    assert_eq!(after.captain_session_id, None);
    assert_eq!(after.execution_started_at, None);
    assert_eq!(after.conversations, None);
    // The session was created but must not be recorded on the card.
    assert_eq!(h.bridge.creates().len(), 1);
}

#[tokio::test]
async fn start_execution_reuses_existing_captain_session() {
    let h = Harness::new();
    let dir = h.plain_dir("work");
    let mut task = new_task("task-reuse", &dir);
    task.status = Status::WaitingReply;
    task.captain_session_id = Some("session-reuse".to_string());
    seed(&h.engine, task);
    h.bridge.config(|st| st.deliver_transport = DeliveryTransport::Live);

    let r = h.engine.start_execution("task-reuse", None).await.expect("start");
    assert!(r.reused_session, "existing session must be reused");
    assert_eq!(r.session_id, "session-reuse");
    assert_eq!(r.status, Status::InProgress);
    assert_eq!(h.bridge.creates().len(), 0, "no new session is created when reuse succeeds");
    let delivered = h.bridge.delivers();
    assert_eq!(delivered.len(), 1);
    assert_eq!(delivered[0].session_id, "session-reuse");
    assert!(delivered[0].text.contains("task-reuse"), "brief names the task");

    let after = h.engine.load_task("task-reuse").expect("load");
    assert_eq!(after.status, Status::InProgress);
    assert_eq!(after.captain_session_id.as_deref(), Some("session-reuse"));
    assert!(after.execution_started_at.is_some());
}

#[tokio::test]
async fn start_execution_creates_session_and_records_conversation() {
    let h = Harness::new();
    let dir = h.plain_dir("work");
    let task = new_task("task-new-session", &dir);
    seed(&h.engine, task);

    let r = h.engine.start_execution("task-new-session", Some("task-exec")).await.expect("start");
    assert!(!r.reused_session);
    assert_eq!(r.session_id, "session-mock-1");
    let created = h.bridge.creates();
    assert_eq!(created.len(), 1);
    assert_eq!(created[0].agent_preset, "task-exec");
    assert_eq!(created[0].session_id, None);
    assert_eq!(created[0].cwd, r.directory);
    let after = h.engine.load_task("task-new-session").expect("load");
    let conversations = after.conversations.as_ref().expect("conversation recorded");
    assert_eq!(conversations.len(), 1);
    assert_eq!(conversations[0].id, "session-mock-1");
    assert_eq!(conversations[0].short_id, "mock-1");
    assert_eq!(conversations[0].cwd.as_deref(), Some(r.directory.as_str()));
}

#[tokio::test]
async fn start_execution_reuse_worktree_skips_sibling_owned_by_open_task() {
    let h = Harness::new();
    let repo = h.repo("reuse-wt-repo").await;
    commit_file(&repo, "base.txt", "base\n", "base").await;

    // The unfinished sibling still owns its worktree: reuse must skip it (C3).
    let busy_wt = h.path("reuse-wt-busy");
    git::add_worktree(&repo, &busy_wt, "task/reuse-b").await.expect("wt busy");
    let mut busy_task = new_task("task-busy-wt", &path_str(&busy_wt));
    busy_task.status = Status::InProgress;
    busy_task.run_mode = RunMode::NewWorktree;
    busy_task.worktree_branch = Some("task/reuse-b".to_string());
    seed(&h.engine, busy_task);

    // A finished, clean worktree that is still a reuse candidate and newer-agnostic.
    let done_wt = h.path("reuse-wt-done");
    git::add_worktree(&repo, &done_wt, "task/reuse-a").await.expect("wt done");
    let mut done_task = new_task("task-done-wt", &path_str(&done_wt));
    done_task.status = Status::Done;
    done_task.run_mode = RunMode::NewWorktree;
    done_task.worktree_branch = Some("task/reuse-a".to_string());
    done_task.updated_at = busy_task_stamp(&h, "task-busy-wt") + 1;
    seed(&h.engine, done_task);

    let mut newbie = new_task("task-newbie", &path_str(&repo));
    newbie.project = Some(path_str(&repo));
    seed(&h.engine, newbie);

    let r = h.engine.start_execution("task-newbie", None).await.expect("start");
    let dir = r.directory.clone();
    assert_eq!(r.worktree_branch.as_deref(), Some("task/task-new"), "branch is task/<id8>");
    assert_eq!(
        Path::new(&dir).canonicalize().expect("dir"),
        done_wt.canonicalize().expect("done wt"),
        "reuse takes the free finished worktree, never the in-progress one"
    );
    // The in-progress card keeps its own worktree and branch untouched.
    let busy_after = h.engine.load_task("task-busy-wt").expect("load");
    assert_eq!(busy_after.worktree_branch.as_deref(), Some("task/reuse-b"));
    assert_eq!(busy_after.status, Status::InProgress);
    assert_eq!(busy_after.directory, path_str(&busy_wt));
    assert!(
        git::is_registered_worktree(&repo, &busy_wt).await,
        "the in-progress worktree stays registered"
    );
}

/// Read back the stamp of a seeded task so ordering between cards is deterministic.
fn busy_task_stamp(engine_h: &Harness, task_id: &str) -> i64 {
    engine_h.engine.load_task(task_id).expect("stamp").updated_at
}

#[tokio::test]
async fn start_execution_reuses_free_done_worktree_and_hands_over_branch() {
    let h = Harness::new();
    let repo = h.repo("takeover-repo").await;
    commit_file(&repo, "base.txt", "base\n", "base").await;
    let wt = h.path("takeover-wt");
    git::add_worktree(&repo, &wt, "task/old-branch").await.expect("wt");

    let mut old = new_task("task-old-done", &path_str(&wt));
    old.status = Status::Done;
    old.run_mode = RunMode::NewWorktree;
    old.worktree_branch = Some("task/old-branch".to_string());
    seed(&h.engine, old);
    let mut newbie = new_task("task-takeover", &path_str(&repo));
    newbie.project = Some(path_str(&repo));
    seed(&h.engine, newbie);

    let r = h.engine.start_execution("task-takeover", None).await.expect("start");
    assert_eq!(r.directory, path_str(&wt), "the finished task's clean worktree is reused");
    let after_new = h.engine.load_task("task-takeover").expect("load");
    assert_eq!(after_new.worktree_branch.as_deref(), Some("task/task-tak"));
    // Ownership moved: the old card no longer claims the branch.
    let after_old = h.engine.load_task("task-old-done").expect("load old");
    assert_eq!(after_old.worktree_branch, None, "branch handed over to the new card");
}

// ---------------------------------------------------------------- reply / nudge (I1)

#[tokio::test]
async fn reply_nudge_use_deliver_message_live() {
    let h = Harness::new();
    let dir = h.plain_dir("work");
    let mut task = new_task("task-reply", &dir);
    task.status = Status::InProgress;
    task.captain_session_id = Some("session-reply".to_string());
    task.category = Some("ops".to_string());
    seed(&h.engine, task);

    let reply = h.engine.reply("task-reply", "continue please", None).await.expect("reply");
    assert_eq!(reply.delivery, DeliveryTransport::Live);
    assert_eq!(reply.task_id, "task-reply");
    let calls = h.bridge.delivers();
    assert_eq!(calls.len(), 1);
    assert_eq!(calls[0].session_id, "session-reply");
    assert_eq!(calls[0].source, MessageSourceKind::TaskManager);
    assert!(calls[0].text.contains("continue please"));
    assert!(calls[0].text.starts_with("【用户回复】"));
    let after = h.engine.load_task("task-reply").expect("load");
    assert_eq!(after.last_reply.as_ref().map(|s| s.text.as_str()), Some("continue please"));
    assert_eq!(h.bridge.followups().len(), 0, "live delivery needs no followup");

    // Nudge needs both a captain session and a category.
    let nudge = h.engine.nudge("task-reply", None).await.expect("nudge");
    assert!(nudge.last_nudge_at > 0);
    let calls = h.bridge.delivers();
    assert_eq!(calls.len(), 2);
    assert!(calls[1].text.starts_with("【催办】"), "got {:?}", calls[1].text);
    assert_eq!(h.engine.load_task("task-reply").expect("load").last_nudge_at, Some(nudge.last_nudge_at));
}

#[tokio::test]
async fn reply_falls_back_to_subagent_followup_when_delivery_fails() {
    let h = Harness::new();
    let dir = h.plain_dir("work");
    let mut task = new_task("task-reply-fallback", &dir);
    task.status = Status::InProgress;
    task.captain_session_id = Some("session-gone".to_string());
    seed(&h.engine, task);
    h.bridge.config(|st| st.deliver_ok = false);

    let reply = h.engine
        .reply("task-reply-fallback", "resume work", Some("session-manager"))
        .await
        .expect("reply via followup");
    assert_eq!(reply.delivery, DeliveryTransport::Resumed);
    let followups = h.bridge.followups();
    assert_eq!(followups.len(), 1);
    assert_eq!(followups[0].manager_session_id, "session-manager");
    assert_eq!(followups[0].session_id, "session-gone");
    assert!(followups[0].text.contains("resume work"));
    assert_eq!(h.bridge.delivers().len(), 0);

    // Both transports down: reply must surface the failure, not claim a delivery.
    let h2 = Harness::new();
    let dir2 = h2.plain_dir("work");
    let mut t2 = new_task("task-reply-dead", &dir2);
    t2.status = Status::InProgress;
    t2.captain_session_id = Some("session-dead".to_string());
    seed(&h2.engine, t2);
    h2.bridge.config(|st| {
        st.deliver_ok = false;
        st.followup_ok = false;
    });
    let err = h2
        .engine
        .reply("task-reply-dead", "try again", Some("session-manager"))
        .await
        .unwrap_err();
    assert_eq!(err.code, ErrorCode::DeliveryUnavailable);
    assert!(err.message.contains("mock deliver_message failed"), "got {}", err.message);
    let after = h2.engine.load_task("task-reply-dead").expect("load");
    assert_eq!(after.last_reply, None, "no last_reply when nothing was delivered");
}

#[tokio::test]
async fn nudge_rejects_task_without_captain_or_category() {
    let h = Harness::new();
    let dir = h.plain_dir("work");
    let mut task = new_task("task-nudge-bare", &dir);
    task.captain_session_id = Some("session-bare".to_string());
    // category missing -> still not dispatched to a captain category.
    task.category = None;
    seed(&h.engine, task);
    let err = h.engine.nudge("task-nudge-bare", None).await.unwrap_err();
    assert_eq!(err.code, ErrorCode::NotDispatched);
    assert_eq!(h.bridge.delivers().len(), 0);
}

// ---------------------------------------------------------------- set_test_doc / open_test_round (I5)

#[tokio::test]
async fn set_test_doc_rejects_non_captain() {
    let h = Harness::new();
    let dir = h.plain_dir("work");
    let mut task = new_task("task-doc", &dir);
    task.status = Status::WaitingCheck;
    task.captain_session_id = Some("session-captain".to_string());
    seed(&h.engine, task);

    let err = h.engine.set_test_doc("session-stranger", "task-doc", "doc body").await.unwrap_err();
    assert_eq!(err.code, ErrorCode::NotCaptain);
    assert!(err.message.contains("session-stranger"), "got {}", err.message);
    let after = h.engine.load_task("task-doc").expect("load");
    assert_eq!(after.test_doc, None, "rejected caller must not write the doc");

    // Empty caller and empty body are rejected before the captain check.
    let err = h.engine.set_test_doc("  ", "task-doc", "doc body").await.unwrap_err();
    assert_eq!(err.code, ErrorCode::NotCaptain);
    let err = h.engine.set_test_doc("session-captain", "task-doc", "   ").await.unwrap_err();
    assert_eq!(err.code, ErrorCode::InvalidInput);

    // The captain may write it.
    let ok = h.engine.set_test_doc("session-captain", "task-doc", "  official doc  ").await.expect("captain doc");
    let doc = ok.test_doc.expect("doc stored");
    assert_eq!(doc.text, "official doc", "text is trimmed");
    assert_eq!(doc.origin, TestDocOrigin::Session);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn set_test_doc_captain_check_is_inside_the_transaction() {
    let h = Harness::new();
    let dir = h.plain_dir("work");
    let mut task = new_task("task-doc-race", &dir);
    task.status = Status::WaitingCheck;
    task.captain_session_id = Some("session-a".to_string());
    seed(&h.engine, task);

    // Flip the captain concurrently with a doc write: the guard is read in the same
    // transaction that writes, so either the doc lands under session-a or is refused.
    let e1 = h.engine.clone();
    let e2 = h.engine.clone();
    let writer = tokio::spawn(async move { e1.set_test_doc("session-a", "task-doc-race", "body a").await });
    let flipper = tokio::spawn(async move {
        e2.store.mutate_tasks(|tasks| {
            if let Some(t) = tasks.iter_mut().find(|t| t.id == "task-doc-race") {
                t.captain_session_id = Some("session-b".to_string());
            }
            Ok(())
        })
    });
    let (writer, flipper) = (writer.await.expect("join writer"), flipper.await.expect("join flipper"));
    flipper.expect("flip captain");
    let after = h.engine.load_task("task-doc-race").expect("load");
    assert_eq!(after.captain_session_id.as_deref(), Some("session-b"));
    // Whatever the order, the stored doc must never belong to a caller who is no longer captain.
    match writer {
        Ok(task) => {
            assert_eq!(after.test_doc.as_ref().map(|d| d.text.as_str()), Some("body a"));
            assert_eq!(task.test_doc.as_ref().map(|d| d.text.as_str()), Some("body a"));
        }
        Err(e) => {
            assert_eq!(e.code, ErrorCode::NotCaptain);
            assert_eq!(after.test_doc, None, "a refused write must leave no doc behind");
        }
    }
}

#[tokio::test]
async fn open_test_round_dedup_and_force() {
    let h = Harness::new();
    let dir = h.plain_dir("work");
    let mut task = new_task("task-round", &dir);
    task.status = Status::WaitingCheck;
    task.captain_session_id = Some("session-round".to_string());
    seed(&h.engine, task);

    // First round: doc generated once and briefed once.
    h.engine.open_test_round("task-round", true).await.expect("round 1");
    let after = h.engine.load_task("task-round").expect("load");
    let doc_at = after.test_doc.as_ref().expect("doc generated").at;
    assert_eq!(after.test_doc.as_ref().map(|d| d.origin), Some(TestDocOrigin::Generated));
    assert!(after.test_started_at.is_some(), "first brief records a start stamp");
    let delivers = h.bridge.delivers().len();
    assert_eq!(delivers, 1, "one brief per round");

    // A second non-forced round with the same skilldoc/report must not re-deliver.
    h.engine.open_test_round("task-round", false).await.expect("round 2");
    assert_eq!(h.bridge.delivers().len(), 1, "same round must not deliver twice");
    let again = h.engine.load_task("task-round").expect("load");
    assert_eq!(again.test_doc.as_ref().map(|d| d.at), Some(doc_at));

    // force_new_round regenerates the doc; the brief stays deduped until a newer report exists.
    h.engine.open_test_round("task-round", true).await.expect("forced round");
    assert_eq!(
        h.bridge.delivers().len(),
        1,
        "a round with no new report has nothing new to brief"
    );
    let forced = h.engine.load_task("task-round").expect("load");
    let forced_doc_at = forced.test_doc.as_ref().expect("doc").at;
    assert!(forced_doc_at >= doc_at, "doc regenerated with a fresh stamp");

    // A report newer than the last brief opens a genuinely new round.
    // Strictly newer: the gate is `testStart >= report.at`, so same-ms would count as briefed.
    let last_brief = after.test_started_at.expect("first brief stamp");
    let reported_at = last_brief + 1;
    h.engine
        .mutate_task("task-round", move |t| {
            // report written by the execution session
            t.report = Some(TaskReport {
                text: "second round report".to_string(),
                at: reported_at,
                evidence: Some(vec!["branch x".to_string()]),
                status: Some(Status::WaitingCheck),
            });
            Ok(())
        })
        .expect("write report");
    h.engine.open_test_round("task-round", true).await.expect("new round");
    assert_eq!(h.bridge.delivers().len(), 2, "a new report re-briefs the session");
    let fresh = h.engine.load_task("task-round").expect("load");
    assert!(fresh.test_started_at.expect("stamp") > forced.test_started_at.expect("stamp"));
    // build_test_brief carries the evidence lines (not the report body).
    let brief = &h.bridge.delivers()[1].text;
    assert!(brief.contains("证据：branch x"), "brief carries the new evidence: {brief}");
    assert!(brief.contains("进入待测试"), "brief is the waiting-check kickoff");
}

#[tokio::test]
async fn open_test_round_survives_delivery_failure() {
    // (a) Live delivery fails but the console fallback works: the doc is briefed and stamped.
    let h = Harness::new();
    let dir = h.plain_dir("work");
    let mut task = new_task("task-round-fallback", &dir);
    task.status = Status::WaitingCheck;
    task.captain_session_id = Some("session-round-cold".to_string());
    task.console_session_id = Some("session-console".to_string());
    seed(&h.engine, task);
    h.bridge.config(|st| st.deliver_ok = false);

    h.engine.open_test_round("task-round-fallback", true).await.expect("no error surfaces");
    let after = h.engine.load_task("task-round-fallback").expect("load");
    assert_eq!(after.test_doc.as_ref().map(|d| d.origin), Some(TestDocOrigin::Generated));
    assert!(after.test_started_at.is_some(), "cold-resumed brief still stamps the round");
    assert_eq!(h.bridge.delivers().len(), 0, "only the followup path ran");
    let followups = h.bridge.followups();
    assert_eq!(followups.len(), 1, "console fallback is used when the session is cold");
    assert_eq!(followups[0].manager_session_id, "session-console");
    assert_eq!(followups[0].session_id, "session-round-cold");
    assert!(followups[0].text.contains("进入待测试"));

    // (b) Both transports fail: the doc stays on the card, nothing is stamped, no error escapes.
    let h2 = Harness::new();
    let dir2 = h2.plain_dir("work");
    let mut t2 = new_task("task-round-fail", &dir2);
    t2.status = Status::WaitingCheck;
    t2.captain_session_id = Some("session-round-gone".to_string());
    t2.console_session_id = Some("session-console".to_string());
    seed(&h2.engine, t2);
    h2.bridge.config(|st| {
        st.deliver_ok = false;
        st.followup_ok = false;
    });
    h2.engine.open_test_round("task-round-fail", true).await.expect("no error surfaces");
    let after2 = h2.engine.load_task("task-round-fail").expect("load");
    assert_eq!(after2.test_doc.as_ref().map(|d| d.origin), Some(TestDocOrigin::Generated));
    assert_eq!(after2.test_started_at, None, "no start stamp without any delivery");
    assert_eq!(h2.bridge.delivers().len(), 0);
    assert_eq!(h2.bridge.followups().len(), 0, "the failed fallback records nothing");
}

// ---------------------------------------------------------------- create_task guards

#[tokio::test]
async fn create_task_rejects_root_cwd_and_empty_content() {
    let h = Harness::new();

    let err = h.engine
        .create_task(CreateTaskInput {
            title: None,
            content: "do it".to_string(),
            run_mode: Some(RunMode::Cwd),
            directory: Some("/".to_string()),
            worktree_branch: None,
            needs_final_review: None,
            situation: None,
        })
        .await
        .unwrap_err();
    assert_eq!(err.code, ErrorCode::InvalidInput);
    assert!(err.message.contains("filesystem root"), "got {}", err.message);

    for blank in ["", "   ", "\n\t "] {
        let err = h.engine
            .create_task(CreateTaskInput {
                title: Some("t".to_string()),
                content: blank.to_string(),
                run_mode: Some(RunMode::Cwd),
                directory: Some(h.plain_dir("ok")),
                worktree_branch: None,
                needs_final_review: None,
                situation: None,
            })
            .await
            .unwrap_err();
        assert_eq!(err.code, ErrorCode::InvalidInput, "blank content {blank:?}");
        assert!(err.message.contains("content is required"), "got {}", err.message);
    }

    // Missing directory is invalid too.
    let err = h.engine
        .create_task(CreateTaskInput {
            title: None,
            content: "do it".to_string(),
            run_mode: Some(RunMode::Cwd),
            directory: None,
            worktree_branch: None,
            needs_final_review: None,
            situation: None,
        })
        .await
        .unwrap_err();
    assert_eq!(err.code, ErrorCode::InvalidInput);

    // A bad situation is rejected before anything is written.
    let err = h.engine
        .create_task(CreateTaskInput {
            title: None,
            content: "do it".to_string(),
            run_mode: Some(RunMode::Cwd),
            directory: Some(h.plain_dir("ok2")),
            worktree_branch: None,
            needs_final_review: None,
            situation: Some("weird".to_string()),
        })
        .await
        .unwrap_err();
    assert_eq!(err.code, ErrorCode::InvalidInput);
    assert_eq!(h.engine.list().expect("list").len(), 0, "no card was created");
}

#[tokio::test]
async fn create_task_new_worktree_requires_branch_and_repo() {
    let h = Harness::new();
    let err = h.engine
        .create_task(CreateTaskInput {
            title: None,
            content: "do it".to_string(),
            run_mode: Some(RunMode::NewWorktree),
            directory: Some(h.plain_dir("no-branch")),
            worktree_branch: None,
            needs_final_review: None,
            situation: None,
        })
        .await
        .unwrap_err();
    assert_eq!(err.code, ErrorCode::InvalidInput);
    assert!(err.message.contains("worktreeBranch"), "got {}", err.message);
}

#[tokio::test]
async fn create_task_new_worktree_rejects_non_repo_then_creates_worktree() {
    let h = Harness::new();
    let err = h.engine
        .create_task(CreateTaskInput {
            title: None,
            content: "do it".to_string(),
            run_mode: Some(RunMode::NewWorktree),
            directory: Some(h.plain_dir("not-a-repo")),
            worktree_branch: Some("feat-1".to_string()),
            needs_final_review: None,
            situation: None,
        })
        .await
        .unwrap_err();
    assert_eq!(err.code, ErrorCode::InvalidInput);
    assert!(err.message.contains("not a git repository"), "got {}", err.message);

    // Happy path: a real worktree is created next to the repo and recorded on the card.
    let repo = h.repo("wt-create").await;
    commit_file(&repo, "base.txt", "base\n", "base").await;
    let task = h.engine
        .create_task(CreateTaskInput {
            title: Some("wt task".to_string()),
            content: "do it in a worktree".to_string(),
            run_mode: Some(RunMode::NewWorktree),
            directory: Some(path_str(&repo)),
            worktree_branch: Some("feat-1".to_string()),
            needs_final_review: Some(true),
            situation: Some("simple".to_string()),
        })
        .await
        .expect("create worktree task");
    assert_eq!(task.worktree_branch.as_deref(), Some("feat-1"));
    assert!(task.needs_final_review);
    assert_eq!(task.situation, Some(TaskSituation::Simple));
    assert_eq!(task.status, Status::NotStarted);
    let dir = PathBuf::from(&task.directory);
    assert!(dir.exists(), "worktree directory created: {}", task.directory);
    assert_eq!(
        dir.file_name().map(|n| n.to_string_lossy().to_string()).as_deref(),
        Some("wt-create-feat-1"),
        "worktree dir is <repo>-<branch dir name>"
    );
    assert!(git::is_registered_worktree(&repo, &dir).await);
}

// ---------------------------------------------------------------- assign

#[tokio::test]
async fn assign_reuses_captain_and_bumps_dispatch_round() {
    let h = Harness::new();
    let dir = h.plain_dir("work");
    let task = new_task("task-assign", &dir);
    seed(&h.engine, task);
    h.engine.set_charter("ops", "keep the fleet green").expect("charter");

    let first = h.engine.assign("task-assign", "ops", None, Some("session-manager")).await.expect("assign");
    assert!(first.created);
    assert_eq!(first.captain_session_id.len(), 36, "reserved id is a uuid");
    assert_eq!(first.dispatch_round, 1);
    assert_eq!(first.charter, "keep the fleet green");
    let starts = h.bridge.config(|st| st.subagent_starts.clone());
    assert_eq!(starts.len(), 1);
    assert_eq!(starts[0].manager_session_id, "session-manager");
    assert_eq!(starts[0].deny_tools.len(), 11, "full management deny-list");
    assert!(starts[0].deny_tools.contains(&"task_assign".to_string()));
    assert!(starts[0].persona.contains("ops"));
    let after = h.engine.load_task("task-assign").expect("load");
    assert_eq!(after.status, Status::InProgress);
    assert_eq!(after.category.as_deref(), Some("ops"));
    assert_eq!(after.captain_session_id.as_deref(), Some(first.captain_session_id.as_str()));
    let captains = h.engine.captains().expect("captains");
    assert_eq!(captains.len(), 1);
    assert_eq!(captains[0].session_id.as_deref(), Some(first.captain_session_id.as_str()));
    assert_eq!(captains[0].task_count, 1);

    // Second dispatch to the same category reuses the captain and bumps the round.
    let second = h.engine.assign("task-assign", "ops", None, Some("session-manager")).await.expect("assign 2");
    assert!(!second.created);
    assert_eq!(second.captain_session_id, first.captain_session_id);
    assert_eq!(second.dispatch_round, 2);
    let after2 = h.engine.load_task("task-assign").expect("load 2");
    assert_eq!(after2.dispatch_round, 2);
    assert_eq!(h.bridge.config(|st| st.subagent_starts.len()), 1, "no second session");
    assert_eq!(h.bridge.delivers().len(), 1, "reuse delivers the dispatch brief");
    assert!(h.bridge.delivers()[0].text.starts_with("【任务派发】"));
}

#[tokio::test]
async fn assign_requires_manager_for_new_captain() {
    let h = Harness::new();
    let dir = h.plain_dir("work");
    let task = new_task("task-assign-bare", &dir);
    seed(&h.engine, task);
    let err = h.engine.assign("task-assign-bare", "qa", None, None).await.unwrap_err();
    assert_eq!(err.code, ErrorCode::ManagerAgentRequired);
    assert_eq!(h.bridge.config(|st| st.subagent_starts.len()), 0);

    let err = h.engine.assign("task-assign-bare", "   ", None, Some("m")).await.unwrap_err();
    assert_eq!(err.code, ErrorCode::InvalidInput);
}

// ---------------------------------------------------------------- tools_api / http_router contract

#[tokio::test]
async fn tools_api_specs_and_route_contract() {
    use crate::http_router::{handle_http, HttpRequest, BASE, ROUTE_SUFFIXES};
    use crate::tools_api::{call_tool, tool_specs};

    let specs = tool_specs();
    assert_eq!(specs.len(), 14, "exactly 14 model-facing tools");
    let names: Vec<&str> = specs.iter().map(|s| s.name.as_str()).collect();
    assert_eq!(ALL_TOOL_NAMES.map(str::to_string).to_vec(), names, "spec order matches ALL_TOOL_NAMES");
    let mut unique: std::collections::BTreeSet<&str> = std::collections::BTreeSet::new();
    for spec in &specs {
        assert!(unique.insert(spec.name.as_str()), "duplicate tool name {}", spec.name);
        assert!(spec.parameters.is_object(), "{} parameters must be an object", spec.name);
        assert!(
            spec.output_schema.get("type").and_then(Value::as_str) == Some("object"),
            "{} output schema must be an object",
            spec.name
        );
        assert!(!spec.description.trim().is_empty(), "{} needs a description", spec.name);
    }
    // Roles partition the 14 names into 11 management + 3 exec.
    assert_eq!(
        specs.iter().filter(|s| s.role == crate::tools_api::ToolRole::Exec).count(),
        3
    );

    let h = Harness::new();
    let err = call_tool(&h.engine, "task_not_a_tool", serde_json::json!({}), None)
        .await
        .unwrap_err();
    assert_eq!(err.code, ErrorCode::InvalidInput);
    assert!(err.message.contains("unknown task tool"), "got {}", err.message);
    assert!(err.message.contains("task_not_a_tool"));

    // A real tool works end to end: task_create then task_list.
    let dir = h.plain_dir("work");
    let created = call_tool(
        &h.engine,
        "task_create",
        serde_json::json!({ "content": "写一个工具测试", "directory": dir, "title": "工具测试" }),
        None,
    )
    .await
    .expect("task_create");
    assert_eq!(created.data["title"], "工具测试");
    assert_eq!(created.data["directory"], dir);
    assert!(created.text.contains("已建单"), "got {}", created.text);
    let listed = call_tool(&h.engine, "task_list", serde_json::json!({}), None)
        .await
        .expect("task_list");
    assert_eq!(listed.data["total"], 1);
    assert_eq!(listed.data["tasks"][0]["title"], "工具测试");

    // HTTP: /state and /settings are 200, an unknown route is 404.
    let state = handle_http(
        &h.engine,
        HttpRequest {
            method: "GET".to_string(),
            path: format!("{BASE}/state"),
            query: String::new(),
            accept: None,
            body: String::new(),
        },
    )
    .await;
    assert_eq!(state.status, 200);
    assert!(state.content_type.starts_with("application/json"));
    let body: Value = serde_json::from_str(&state.body).expect("state json");
    assert_eq!(body["tasks"].as_array().map(Vec::len), Some(1));
    assert!(body["projects"].is_array());

    let settings = handle_http(
        &h.engine,
        HttpRequest {
            method: "GET".to_string(),
            path: format!("{BASE}/settings"),
            query: String::new(),
            accept: None,
            body: String::new(),
        },
    )
    .await;
    assert_eq!(settings.status, 200);
    let body: Value = serde_json::from_str(&settings.body).expect("settings json");
    assert!(body["settings"].is_object());
    assert!(body["models"].is_array());

    // The route table is the contract the TS glue forwards against.
    assert_eq!(ROUTE_SUFFIXES.len(), 18, "18 plugin routes");
    let mut seen_routes: std::collections::BTreeSet<&str> = std::collections::BTreeSet::new();
    for route in ROUTE_SUFFIXES {
        assert!(route.starts_with('/'), "{route} must be absolute");
        assert!(seen_routes.insert(route), "duplicate route {route}");
    }
    assert_eq!(
        handle_http(
            &h.engine,
            HttpRequest {
                method: "GET".to_string(),
                path: format!("{BASE}/reconcile"),
                query: String::new(),
                accept: None,
                body: String::new(),
            },
        )
        .await
        .status,
        405,
        "a GET must never trigger a write-side sweep"
    );
    let reconciled = handle_http(
        &h.engine,
        HttpRequest {
            method: "POST".to_string(),
            path: format!("{BASE}/reconcile"),
            query: String::new(),
            accept: None,
            body: String::new(),
        },
    )
    .await;
    assert_eq!(reconciled.status, 200);

    let missing = handle_http(
        &h.engine,
        HttpRequest {
            method: "GET".to_string(),
            path: format!("{BASE}/nope"),
            query: String::new(),
            accept: None,
            body: String::new(),
        },
    )
    .await;
    assert_eq!(missing.status, 404);
    let body: Value = serde_json::from_str(&missing.body).expect("404 json");
    assert_eq!(body["code"], "TASK_NOT_FOUND");
}

// ---------------------------------------------------------------- concurrent dispatch

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn concurrent_dispatch_to_project_does_not_duplicate_cards() {
    let h = Harness::new();
    let project = h.repo("concurrent-dispatch").await;
    let text = "same requirement, two callers at once".to_string();

    let e1 = h.engine.clone();
    let e2 = h.engine.clone();
    let t1 = text.clone();
    let t2 = text.clone();
    let p1 = path_str(&project);
    let p2 = p1.clone();
    let a = tokio::spawn(async move {
        e1.dispatch_to_project(DispatchProjectInput {
            text: t1,
            project: Some(p1),
            sources: None,
            situation: None,
        })
        .await
    });
    let b = tokio::spawn(async move {
        e2.dispatch_to_project(DispatchProjectInput {
            text: t2,
            project: Some(p2),
            sources: None,
            situation: None,
        })
        .await
    });
    let ra = a.await.expect("join a").expect("dispatch a");
    let rb = b.await.expect("join b").expect("dispatch b");

    // The console lock serialises the two callers: one card is created and the other reuses it.
    assert_eq!(ra.task_id, rb.task_id, "both callers must land on one card");
    assert!(ra.reused ^ rb.reused, "exactly one caller creates, the other reuses");
    assert_eq!(h.engine.list().expect("list").len(), 1, "no duplicate cards");
    let task = h.engine.load_task(&ra.task_id).expect("load");
    assert_eq!(task.content.trim(), text);
    assert_eq!(task.project.as_deref(), Some(path_str(&project).as_str()));
    // One manager session per project, not one per caller.
    let console = h.engine.console_state().expect("console");
    let projects = console.projects.expect("projects");
    assert_eq!(projects.len(), 1);
    assert_eq!(
        projects.values().next().map(|r| r.session_id.clone()).as_deref(),
        Some(ra.manager_session_id.as_str())
    );
}


// ---------------------------------------------------------------- extract_abs_path (C8 root cause)

#[test]
fn extract_abs_path_skips_url_segments_and_existing_files() {
    use crate::orchestrator::extract_abs_path;

    // A URL path segment must never be mistaken for a project directory.
    assert_eq!(extract_abs_path("see https://example.com/a/b for details"), None);
    assert_eq!(extract_abs_path("http://host/x and ssh://g/r"), None);

    // The first real directory after a URL still wins.
    assert_eq!(
        extract_abs_path("see https://example.com/a/b then run /tmp/real-project"),
        Some("/tmp/real-project".to_string())
    );
    // Trailing punctuation is trimmed, not part of the path.
    assert_eq!(
        extract_abs_path("work in /tmp/proj, please"),
        Some("/tmp/proj".to_string())
    );

    // An existing regular file is not a project directory candidate.
    let tmp = TempDir::new().expect("tempdir");
    let file = tmp.path().join("notes.md");
    fs::write(&file, "x").expect("write");
    let file_s = path_str(&file);
    let dir = tmp.path().join("real");
    fs::create_dir_all(&dir).expect("dir");
    let dir_s = path_str(&dir);
    assert_eq!(
        extract_abs_path(&format!("read {file_s} then work in {dir_s}")),
        Some(dir_s.clone())
    );
    assert_eq!(extract_abs_path(&format!("only {file_s}")), None);

    // No absolute path at all.
    assert_eq!(extract_abs_path("fix the login button"), None);
}

