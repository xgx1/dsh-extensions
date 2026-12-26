//! Clean greenfield SQLite WAL store for dsh-task-manager v0.8.
//!
//! Tables (all STRICT):
//! - `meta(key, value)` — tracks schema_version = "2"
//! - `tasks(id, project, status, updated_at, body)` — canonical task records
//! - `console_managers(scope, session_id, cwd, preset, created_at, updated_at)`
//! - `sidebar_done(session_id, shown, unread)`
//! - `active_turns(session_id, started_at)`
//! - `processed_triggers(fingerprint, processed_at)`
//! - `dispatch_bundles(id, session_id, text_hash, attachments, created_at)` — 快速派发附件暂存
//!
//! When opening a legacy v0.7 database (missing schema_version=2), legacy tables
//! (`docs`) are dropped cleanly so old tasks are wiped per ADR-0017.

use crate::alerts::{AlertStateRow, NotifyConfig};
use crate::models::{
    AcceptanceBatchRecord, AutoDecision, ConsoleState, DispatchBundle, DocFingerprint, ErrorCode,
    ManagerEntry, ModelRoutingConfig, OrchestratorError, OwnerSessionRecord, PendingDecision,
    ProjectGraph, RequirementGroup, Result, SidebarDoneState, Status, SystemModeKind, SystemModeState,
    TaskAttachment, TaskEvidence, TaskRecord, TaskWorkflowStage, now_ms,
};
use rusqlite::{Connection, OptionalExtension, Transaction, TransactionBehavior, params};
use std::collections::{BTreeMap, BTreeSet};
use std::fs::{self, DirBuilder};
#[cfg(unix)]
use std::os::unix::fs::DirBuilderExt;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard};

const DB_FILE: &str = "task-manager.db";
const SCHEMA_VERSION_KEY: &str = "schema_version";
const MODEL_ROUTING_KEY: &str = "model_routing";
const NOTIFY_CONFIG_KEY: &str = "notify_config";
const SCHEMA_VERSION_V2: &str = "2";
const SCHEMA_VERSION_V3: &str = "3";
pub const LEGACY_REQUIREMENT_ID: &str = "req-000";
pub const LEGACY_REQUIREMENT_CODE: &str = "REQ-000";

const PRAGMAS: &str = "\
PRAGMA journal_mode = WAL;
PRAGMA busy_timeout = 5000;
PRAGMA synchronous = NORMAL;
";

const DDL_V2: &str = "\
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  project TEXT NOT NULL,
  status TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  body TEXT NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS idx_tasks_updated ON tasks(updated_at DESC);
CREATE TABLE IF NOT EXISTS console_managers (
  scope TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  cwd TEXT NOT NULL,
  preset TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS sidebar_done (
  session_id TEXT PRIMARY KEY,
  shown INTEGER NOT NULL,
  unread INTEGER NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS active_turns (
  session_id TEXT PRIMARY KEY,
  started_at INTEGER NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS processed_triggers (
  fingerprint TEXT PRIMARY KEY,
  processed_at INTEGER NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS project_graphs (
  project TEXT PRIMARY KEY,
  body TEXT NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT;
";

const DDL_V3_EXTENSIONS: &str = "CREATE TABLE IF NOT EXISTS requirements (
  id TEXT NOT NULL,
  project TEXT NOT NULL,
  display_code TEXT NOT NULL,
  title TEXT NOT NULL,
  collapsed INTEGER NOT NULL DEFAULT 0,
  archived INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  body TEXT NOT NULL,
  PRIMARY KEY (project, id)
) STRICT;
CREATE INDEX IF NOT EXISTS idx_requirements_project_code ON requirements(project, display_code);

CREATE TABLE IF NOT EXISTS task_evidence (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  project TEXT NOT NULL,
  kind TEXT NOT NULL,
  exit_code INTEGER,
  created_at INTEGER NOT NULL,
  body TEXT NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS idx_task_evidence_task ON task_evidence(task_id, created_at ASC);

CREATE TABLE IF NOT EXISTS doc_fingerprints (
  id TEXT PRIMARY KEY,
  project TEXT NOT NULL,
  doc_path TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  locked_by_task_id TEXT,
  UNIQUE(project, doc_path)
) STRICT;

CREATE TABLE IF NOT EXISTS pending_decisions (
  id TEXT PRIMARY KEY,
  project TEXT NOT NULL,
  task_id TEXT NOT NULL,
  risk_level TEXT NOT NULL,
  status TEXT NOT NULL,
  auto_applied INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  resolved_at INTEGER,
  body TEXT NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS idx_pending_decisions_project_status ON pending_decisions(project, status, created_at DESC);

CREATE TABLE IF NOT EXISTS system_mode (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  mode TEXT NOT NULL,
  work_start_hour INTEGER NOT NULL,
  work_end_hour INTEGER NOT NULL,
  acceptance_slots TEXT NOT NULL,
  auto_ts_enabled INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  updated_by TEXT NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS decisions_audit (
  id TEXT PRIMARY KEY,
  at INTEGER NOT NULL,
  project TEXT,
  task_id TEXT,
  gate_id TEXT,
  action TEXT NOT NULL,
  source TEXT NOT NULL,
  safety_level TEXT NOT NULL,
  body TEXT NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS idx_decisions_audit_at ON decisions_audit(at DESC);
CREATE INDEX IF NOT EXISTS idx_decisions_audit_task ON decisions_audit(task_id);

CREATE TABLE IF NOT EXISTS acceptance_batches (
  id TEXT PRIMARY KEY,
  slot_hour INTEGER NOT NULL,
  project TEXT NOT NULL,
  trigger TEXT NOT NULL,
  status TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  completed_at INTEGER,
  body TEXT NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS idx_acceptance_batches_started ON acceptance_batches(started_at DESC);

CREATE TABLE IF NOT EXISTS owner_sessions (
  project TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  cwd TEXT NOT NULL,
  rollover_count INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  body TEXT NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS dispatch_bundles (
  id TEXT PRIMARY KEY,
  session_id TEXT,
  text_hash TEXT,
  attachments TEXT NOT NULL,
  created_at INTEGER NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS idx_dispatch_bundles_match ON dispatch_bundles(session_id, text_hash, created_at DESC);

CREATE TABLE IF NOT EXISTS alert_state (
  key TEXT PRIMARY KEY,
  alert_json TEXT NOT NULL,
  first_seen_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  last_notified_at INTEGER,
  notify_count INTEGER NOT NULL DEFAULT 0,
  acked_at INTEGER,
  acked_by TEXT,
  snoozed_until INTEGER,
  next_remind_at INTEGER,
  resolved_at INTEGER,
  resolve_reason TEXT
) STRICT;

CREATE TABLE IF NOT EXISTS alert_device_status (
  device_id TEXT PRIMARY KEY,
  project TEXT NOT NULL,
  task_id TEXT,
  online INTEGER NOT NULL,
  note TEXT,
  updated_at INTEGER NOT NULL
) STRICT;

CREATE TRIGGER IF NOT EXISTS trg_tasks_locked_done_immutable
BEFORE UPDATE ON tasks
WHEN OLD.locked_done = 1 AND (NEW.status != 'done' OR NEW.locked_done != 1)
BEGIN
  SELECT RAISE(ABORT, 'task is locked_done and immutable; create a rework_of task instead');
END;

CREATE TRIGGER IF NOT EXISTS trg_task_evidence_no_update
BEFORE UPDATE ON task_evidence
BEGIN
  SELECT RAISE(ABORT, 'task_evidence is append-only and immutable');
END;
";

/// External device online/offline push (authoritative over TCP probe).
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceStatusRow {
    pub device_id: String,
    pub project: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub task_id: Option<String>,
    pub online: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
    pub updated_at: i64,
}

pub struct Store {
    state_dir: PathBuf,
    conn: Mutex<Connection>,
}

type DispatchBundleRow = (String, Option<String>, Option<String>, String, i64);

impl Store {
    pub fn open(state_dir: impl AsRef<Path>) -> Result<Self> {
        let raw_dir = state_dir.as_ref();
        create_state_dir(raw_dir)?;
        let canonical_dir = fs::canonicalize(raw_dir).map_err(|e| {
            OrchestratorError::new(
                ErrorCode::InternalError,
                format!(
                    "failed to canonicalize state dir {}: {e}",
                    raw_dir.display()
                ),
            )
        })?;
        let db_path = canonical_dir.join(DB_FILE);
        let mut conn = Connection::open(&db_path).map_err(|e| {
            OrchestratorError::new(
                ErrorCode::InternalError,
                format!("failed to open database {}: {e}", db_path.display()),
            )
        })?;
        conn.execute_batch(PRAGMAS)
            .map_err(|e| db_err("apply pragmas", e))?;
        init_v3_schema(&mut conn, &db_path)?;
        Ok(Self {
            state_dir: canonical_dir,
            conn: Mutex::new(conn),
        })
    }

    pub fn state_dir(&self) -> &Path {
        &self.state_dir
    }

    fn lock_conn(&self) -> MutexGuard<'_, Connection> {
        self.conn.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub fn checkpoint_truncate(&self) {
        let conn = self.lock_conn();
        let _ = conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);");
    }

    // --- Tasks ---

    pub fn list_tasks(&self) -> Result<Vec<TaskRecord>> {
        let conn = self.lock_conn();
        let mut stmt = conn
            .prepare("SELECT body FROM tasks ORDER BY updated_at DESC, id ASC")
            .map_err(|e| db_err("prepare list_tasks", e))?;
        let rows = stmt
            .query_map([], |row| row.get::<_, String>(0))
            .map_err(|e| db_err("query list_tasks", e))?;
        let mut out = Vec::new();
        for row in rows {
            let body = row.map_err(|e| db_err("read task row", e))?;
            let record: TaskRecord = serde_json::from_str(&body).map_err(|e| {
                OrchestratorError::new(ErrorCode::InternalError, format!("corrupt task row: {e}"))
            })?;
            out.push(record);
        }
        Ok(out)
    }

    pub fn get_task(&self, task_id: &str) -> Result<Option<TaskRecord>> {
        let conn = self.lock_conn();
        let body: Option<String> = conn
            .query_row(
                "SELECT body FROM tasks WHERE id = ?1",
                params![task_id],
                |r| r.get(0),
            )
            .optional()
            .map_err(|e| db_err("get_task", e))?;
        match body {
            Some(raw) => serde_json::from_str(&raw).map(Some).map_err(|e| {
                OrchestratorError::new(ErrorCode::InternalError, format!("corrupt task row: {e}"))
            }),
            None => Ok(None),
        }
    }

    pub fn upsert_task(&self, task: &TaskRecord) -> Result<()> {
        let mut task_to_save = task.clone();
        if task_to_save.legacy_id.is_none() {
            task_to_save.legacy_id = Some(task_to_save.id.clone());
        }
        let mut conn = self.lock_conn();
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|e| db_err("begin upsert_task", e))?;
        if task_to_save.display_code.is_none() {
            let existing_code: Option<String> = tx
                .query_row(
                    "SELECT display_code FROM tasks WHERE id = ?1",
                    params![task_to_save.id],
                    |r| r.get(0),
                )
                .optional()
                .map_err(|e| db_err("read existing display_code", e))?
                .flatten();
            task_to_save.display_code = Some(match existing_code {
                Some(c) if !c.is_empty() => c,
                _ => alloc_display_code_tx(&tx, "TASK")?,
            });
        }
        let body = serde_json::to_string(&task_to_save).map_err(|e| {
            OrchestratorError::new(ErrorCode::InternalError, format!("serialize task: {e}"))
        })?;
        tx.execute(
            "INSERT INTO tasks (id, project, status, updated_at, body, display_code, legacy_id, requirement_id, locked_done) \
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9) \
             ON CONFLICT(id) DO UPDATE SET project = excluded.project, status = excluded.status, \
             updated_at = excluded.updated_at, body = excluded.body, \
             display_code = COALESCE(excluded.display_code, tasks.display_code), \
             legacy_id = COALESCE(excluded.legacy_id, tasks.legacy_id), \
             requirement_id = excluded.requirement_id, \
             locked_done = excluded.locked_done",
            params![
                task_to_save.id,
                task_to_save.project,
                task_to_save.status.as_str(),
                task_to_save.updated_at,
                body,
                task_to_save.display_code,
                task_to_save.legacy_id,
                task_to_save.requirement_id,
                i64::from(task_to_save.locked_done),
            ],
        )
        .map_err(|e| {
            if e.to_string().contains("locked_done") {
                OrchestratorError::new(
                    ErrorCode::LockedDone,
                    "task is locked_done and immutable; create a rework_of task instead",
                )
            } else {
                db_err("upsert_task", e)
            }
        })?;
        tx.commit().map_err(|e| db_err("commit upsert_task", e))
    }

    pub fn mutate_task<F>(&self, task_id: &str, f: F) -> Result<TaskRecord>
    where
        F: FnOnce(&mut TaskRecord) -> Result<()>,
    {
        let mut conn = self.lock_conn();
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|e| db_err("begin mutate_task", e))?;
        let raw: Option<String> = tx
            .query_row(
                "SELECT body FROM tasks WHERE id = ?1",
                params![task_id],
                |r| r.get(0),
            )
            .optional()
            .map_err(|e| db_err("read mutate_task", e))?;
        let Some(raw) = raw else {
            return Err(OrchestratorError::new(
                ErrorCode::TaskNotFound,
                format!("task {task_id} not found"),
            ));
        };
        let mut task: TaskRecord = serde_json::from_str(&raw).map_err(|e| {
            OrchestratorError::new(ErrorCode::InternalError, format!("corrupt task row: {e}"))
        })?;
        let was_locked_done = task.locked_done;
        f(&mut task)?;
        if was_locked_done && (!task.locked_done || task.status != Status::Done) {
            return Err(OrchestratorError::new(
                ErrorCode::LockedDone,
                format!(
                    "task {} is locked_done after human approval and cannot be reopened; create a rework_of task instead",
                    task.display_code.as_deref().unwrap_or(&task.id)
                ),
            ));
        }
        task.updated_at = now_ms();
        let body = serde_json::to_string(&task).map_err(|e| {
            OrchestratorError::new(ErrorCode::InternalError, format!("serialize task: {e}"))
        })?;
        tx.execute(
            "UPDATE tasks SET project = ?2, status = ?3, updated_at = ?4, body = ?5, \
             display_code = ?6, legacy_id = ?7, requirement_id = ?8, locked_done = ?9 WHERE id = ?1",
            params![
                task.id,
                task.project,
                task.status.as_str(),
                task.updated_at,
                body,
                task.display_code,
                task.legacy_id,
                task.requirement_id,
                i64::from(task.locked_done),
            ],
        )
        .map_err(|e| {
            if e.to_string().contains("locked_done") {
                OrchestratorError::new(
                    ErrorCode::LockedDone,
                    "task is locked_done and immutable; create a rework_of task instead",
                )
            } else {
                db_err("update mutate_task", e)
            }
        })?;
        tx.commit().map_err(|e| db_err("commit mutate_task", e))?;
        Ok(task)
    }

    pub fn delete_task(&self, task_id: &str) -> Result<bool> {
        let mut conn = self.lock_conn();
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|e| db_err("begin delete_task", e))?;
        let n = tx
            .execute("DELETE FROM tasks WHERE id = ?1", params![task_id])
            .map_err(|e| db_err("delete_task", e))?;
        tx.commit().map_err(|e| db_err("commit delete_task", e))?;
        Ok(n > 0)
    }

    // --- Console Managers (global + per-project) ---

    pub fn load_console(&self) -> Result<ConsoleState> {
        let conn = self.lock_conn();
        let mut stmt = conn
            .prepare(
                "SELECT scope, session_id, cwd, preset, created_at, updated_at FROM console_managers",
            )
            .map_err(|e| db_err("prepare load_console", e))?;
        let rows = stmt
            .query_map([], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    ManagerEntry {
                        session_id: row.get(1)?,
                        cwd: row.get(2)?,
                        preset: row.get(3)?,
                        created_at: row.get(4)?,
                        updated_at: row.get(5)?,
                    },
                ))
            })
            .map_err(|e| db_err("query load_console", e))?;
        let mut global = None;
        let mut projects = BTreeMap::new();
        for row in rows {
            let (scope, entry) = row.map_err(|e| db_err("read manager row", e))?;
            if scope == "global" {
                global = Some(entry);
            } else {
                projects.insert(scope, entry);
            }
        }
        Ok(ConsoleState { global, projects })
    }

    pub fn save_manager(&self, scope: &str, entry: &ManagerEntry) -> Result<()> {
        let mut conn = self.lock_conn();
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|e| db_err("begin save_manager", e))?;
        tx.execute(
            "INSERT INTO console_managers (scope, session_id, cwd, preset, created_at, updated_at) \
             VALUES (?1, ?2, ?3, ?4, ?5, ?6) \
             ON CONFLICT(scope) DO UPDATE SET session_id = excluded.session_id, cwd = excluded.cwd, \
             preset = excluded.preset, created_at = excluded.created_at, updated_at = excluded.updated_at",
            params![scope, entry.session_id, entry.cwd, entry.preset, entry.created_at, entry.updated_at],
        )
        .map_err(|e| db_err("save_manager", e))?;
        tx.commit().map_err(|e| db_err("commit save_manager", e))
    }

    // --- Sidebar Done State (replaces taskbar.db) ---

    pub fn load_sidebar_done(&self) -> Result<SidebarDoneState> {
        let conn = self.lock_conn();
        let mut stmt = conn
            .prepare("SELECT session_id, shown, unread FROM sidebar_done ORDER BY session_id ASC")
            .map_err(|e| db_err("prepare load_sidebar_done", e))?;
        let rows = stmt
            .query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, i64>(1)?,
                    r.get::<_, i64>(2)?,
                ))
            })
            .map_err(|e| db_err("query load_sidebar_done", e))?;
        let mut shown = Vec::new();
        let mut unread = Vec::new();
        for row in rows {
            let (id, s, u) = row.map_err(|e| db_err("read sidebar_done", e))?;
            if s != 0 {
                shown.push(id.clone());
            }
            if u != 0 {
                unread.push(id);
            }
        }
        Ok(SidebarDoneState { shown, unread })
    }

    pub fn save_sidebar_done(&self, state: &SidebarDoneState) -> Result<()> {
        let mut conn = self.lock_conn();
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|e| db_err("begin save_sidebar_done", e))?;
        tx.execute("DELETE FROM sidebar_done", [])
            .map_err(|e| db_err("clear sidebar_done", e))?;
        let mut flags: BTreeMap<&str, (i64, i64)> = BTreeMap::new();
        for id in &state.shown {
            flags.entry(id.as_str()).or_insert((0, 0)).0 = 1;
        }
        for id in &state.unread {
            flags.entry(id.as_str()).or_insert((0, 0)).1 = 1;
        }
        {
            let mut stmt = tx
                .prepare("INSERT INTO sidebar_done (session_id, shown, unread) VALUES (?1, ?2, ?3)")
                .map_err(|e| db_err("prepare insert sidebar_done", e))?;
            for (id, (shown, unread)) in flags {
                stmt.execute(params![id, shown, unread])
                    .map_err(|e| db_err("insert sidebar_done", e))?;
            }
        }
        tx.commit()
            .map_err(|e| db_err("commit save_sidebar_done", e))
    }

    // --- Active Turns (replaces resume.db) ---

    pub fn track_turn(&self, session_id: &str) -> Result<()> {
        let conn = self.lock_conn();
        conn.execute(
            "INSERT INTO active_turns (session_id, started_at) VALUES (?1, ?2) \
             ON CONFLICT(session_id) DO UPDATE SET started_at = excluded.started_at",
            params![session_id, now_ms()],
        )
        .map_err(|e| db_err("track_turn", e))?;
        Ok(())
    }

    pub fn get_turn_started_at(&self, session_id: &str) -> Result<Option<i64>> {
        let conn = self.lock_conn();
        conn.query_row(
            "SELECT started_at FROM active_turns WHERE session_id = ?1",
            params![session_id],
            |r| r.get(0),
        )
        .optional()
        .map_err(|e| db_err("get_turn_started_at", e))
    }

    pub fn drop_turn(&self, session_id: &str) -> Result<()> {
        let conn = self.lock_conn();
        conn.execute(
            "DELETE FROM active_turns WHERE session_id = ?1",
            params![session_id],
        )
        .map_err(|e| db_err("drop_turn", e))?;
        Ok(())
    }

    pub fn list_active_turns(&self) -> Result<Vec<String>> {
        let conn = self.lock_conn();
        let mut stmt = conn
            .prepare("SELECT session_id FROM active_turns ORDER BY started_at ASC, session_id ASC")
            .map_err(|e| db_err("prepare list_active_turns", e))?;
        let rows = stmt
            .query_map([], |r| r.get::<_, String>(0))
            .map_err(|e| db_err("query list_active_turns", e))?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row.map_err(|e| db_err("read active_turn", e))?);
        }
        Ok(out)
    }

    // --- Project Graphs ---

    pub fn list_graphs(&self) -> Result<Vec<ProjectGraph>> {
        let conn = self.lock_conn();
        let mut stmt = conn
            .prepare("SELECT body FROM project_graphs ORDER BY updated_at DESC, project ASC")
            .map_err(|e| db_err("prepare list_graphs", e))?;
        let rows = stmt
            .query_map([], |row| row.get::<_, String>(0))
            .map_err(|e| db_err("query list_graphs", e))?;
        let mut out = Vec::new();
        for row in rows {
            let body = row.map_err(|e| db_err("read graph row", e))?;
            let graph: ProjectGraph = serde_json::from_str(&body).map_err(|e| {
                OrchestratorError::new(ErrorCode::InternalError, format!("corrupt graph row: {e}"))
            })?;
            out.push(graph);
        }
        Ok(out)
    }

    pub fn get_graph(&self, project: &str) -> Result<Option<ProjectGraph>> {
        let conn = self.lock_conn();
        let body: Option<String> = conn
            .query_row(
                "SELECT body FROM project_graphs WHERE project = ?1",
                params![project],
                |r| r.get(0),
            )
            .optional()
            .map_err(|e| db_err("get_graph", e))?;
        match body {
            Some(raw) => {
                let graph: ProjectGraph = serde_json::from_str(&raw).map_err(|e| {
                    OrchestratorError::new(
                        ErrorCode::InternalError,
                        format!("corrupt graph row: {e}"),
                    )
                })?;
                Ok(Some(graph))
            }
            None => Ok(None),
        }
    }

    pub fn upsert_graph(&self, graph: &ProjectGraph) -> Result<()> {
        let body = serde_json::to_string(graph).map_err(|e| {
            OrchestratorError::new(ErrorCode::InternalError, format!("serialize graph: {e}"))
        })?;
        let conn = self.lock_conn();
        conn.execute(
            "INSERT INTO project_graphs (project, body, updated_at) VALUES (?1, ?2, ?3) \
             ON CONFLICT(project) DO UPDATE SET body = excluded.body, updated_at = excluded.updated_at",
            params![graph.project, body, graph.updated_at],
        )
        .map_err(|e| db_err("upsert_graph", e))?;
        Ok(())
    }

    pub fn delete_graph(&self, project: &str) -> Result<()> {
        let conn = self.lock_conn();
        conn.execute(
            "DELETE FROM project_graphs WHERE project = ?1",
            params![project],
        )
        .map_err(|e| db_err("delete_graph", e))?;
        Ok(())
    }

    // --- Model Routing Config (persisted in meta table) ---

    pub fn load_routing(&self) -> Result<ModelRoutingConfig> {
        let conn = self.lock_conn();
        let raw: Option<String> = conn
            .query_row(
                "SELECT value FROM meta WHERE key = ?1",
                params![MODEL_ROUTING_KEY],
                |r| r.get(0),
            )
            .optional()
            .map_err(|e| db_err("load_routing", e))?;
        match raw {
            Some(json_str) => serde_json::from_str(&json_str).map_err(|e| {
                OrchestratorError::new(
                    ErrorCode::InternalError,
                    format!("corrupt model_routing: {e}"),
                )
            }),
            None => Ok(ModelRoutingConfig::default()),
        }
    }

    pub fn save_routing(&self, cfg: &ModelRoutingConfig) -> Result<()> {
        let body = serde_json::to_string(cfg).map_err(|e| {
            OrchestratorError::new(
                ErrorCode::InternalError,
                format!("serialize model_routing: {e}"),
            )
        })?;
        let conn = self.lock_conn();
        conn.execute(
            "INSERT INTO meta (key, value) VALUES (?1, ?2) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            params![MODEL_ROUTING_KEY, body],
        )
        .map_err(|e| db_err("save_routing", e))?;
        Ok(())
    }


    // --- Stuck-task alert state (delivery/ack overlay; active alerts are always re-derived) ---

    pub fn load_alert_states(&self) -> Result<std::collections::HashMap<String, AlertStateRow>> {
        let conn = self.lock_conn();
        let mut stmt = conn
            .prepare(
                "SELECT key, alert_json, first_seen_at, last_seen_at, last_notified_at, notify_count, \
                 acked_at, acked_by, snoozed_until, next_remind_at, resolved_at, resolve_reason \
                 FROM alert_state",
            )
            .map_err(|e| db_err("prepare load_alert_states", e))?;
        let rows = stmt
            .query_map([], |row| {
                Ok(AlertStateRow {
                    key: row.get(0)?,
                    alert_json: row.get(1)?,
                    first_seen_at: row.get(2)?,
                    last_seen_at: row.get(3)?,
                    last_notified_at: row.get(4)?,
                    notify_count: row.get::<_, i64>(5)?.max(0) as u32,
                    acked_at: row.get(6)?,
                    acked_by: row.get(7)?,
                    snoozed_until: row.get(8)?,
                    next_remind_at: row.get(9)?,
                    resolved_at: row.get(10)?,
                    resolve_reason: row.get(11)?,
                })
            })
            .map_err(|e| db_err("query load_alert_states", e))?;
        let mut out = std::collections::HashMap::new();
        for row in rows {
            let row = row.map_err(|e| db_err("read alert_state row", e))?;
            out.insert(row.key.clone(), row);
        }
        Ok(out)
    }

    pub fn upsert_alert_state(&self, row: &AlertStateRow) -> Result<()> {
        let conn = self.lock_conn();
        conn.execute(
            "INSERT INTO alert_state (key, alert_json, first_seen_at, last_seen_at, last_notified_at, \
             notify_count, acked_at, acked_by, snoozed_until, next_remind_at, resolved_at, \
             resolve_reason) \
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12) \
             ON CONFLICT(key) DO UPDATE SET alert_json = excluded.alert_json, \
             last_seen_at = excluded.last_seen_at, last_notified_at = excluded.last_notified_at, \
             notify_count = excluded.notify_count, acked_at = excluded.acked_at, \
             acked_by = excluded.acked_by, snoozed_until = excluded.snoozed_until, \
             next_remind_at = excluded.next_remind_at, resolved_at = excluded.resolved_at, \
             resolve_reason = excluded.resolve_reason",
            params![
                row.key,
                row.alert_json,
                row.first_seen_at,
                row.last_seen_at,
                row.last_notified_at,
                i64::from(row.notify_count),
                row.acked_at,
                row.acked_by,
                row.snoozed_until,
                row.next_remind_at,
                row.resolved_at,
                row.resolve_reason,
            ],
        )
        .map_err(|e| db_err("upsert_alert_state", e))?;
        Ok(())
    }

    /// Persist one derivation pass: changed/new rows upserted, vanished keys resolved.
    pub fn sync_alert_states(
        &self,
        upserts: &[AlertStateRow],
        resolved: &[AlertStateRow],
    ) -> Result<()> {
        if upserts.is_empty() && resolved.is_empty() {
            return Ok(());
        }
        let mut conn = self.lock_conn();
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|e| db_err("begin sync_alert_states", e))?;
        for row in upserts {
            tx.execute(
                "INSERT INTO alert_state (key, alert_json, first_seen_at, last_seen_at, last_notified_at, \
                 notify_count, acked_at, acked_by, snoozed_until, next_remind_at, resolved_at, \
                 resolve_reason) \
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12) \
                 ON CONFLICT(key) DO UPDATE SET alert_json = excluded.alert_json, \
                 last_seen_at = excluded.last_seen_at, last_notified_at = excluded.last_notified_at, \
                 notify_count = excluded.notify_count, acked_at = excluded.acked_at, \
                 acked_by = excluded.acked_by, snoozed_until = excluded.snoozed_until, \
                 next_remind_at = excluded.next_remind_at, resolved_at = excluded.resolved_at, \
                 resolve_reason = excluded.resolve_reason",
                params![
                    row.key,
                    row.alert_json,
                    row.first_seen_at,
                    row.last_seen_at,
                    row.last_notified_at,
                    i64::from(row.notify_count),
                    row.acked_at,
                    row.acked_by,
                    row.snoozed_until,
                    row.next_remind_at,
                    row.resolved_at,
                    row.resolve_reason,
                ],
            )
            .map_err(|e| db_err("upsert alert_state in sync", e))?;
        }
        for row in resolved {
            tx.execute(
                "UPDATE alert_state SET resolved_at = ?2, resolve_reason = ?3 WHERE key = ?1",
                params![row.key, row.resolved_at, row.resolve_reason],
            )
            .map_err(|e| db_err("resolve alert_state", e))?;
        }
        tx.commit().map_err(|e| db_err("commit sync_alert_states", e))
    }

    pub fn ack_alert(&self, key: &str, by: Option<&str>, now: i64) -> Result<bool> {
        let conn = self.lock_conn();
        let n = conn
            .execute(
                "UPDATE alert_state SET acked_at = ?2, acked_by = ?3 WHERE key = ?1 AND acked_at IS NULL",
                params![key, now, by],
            )
            .map_err(|e| db_err("ack_alert", e))?;
        Ok(n > 0)
    }

    pub fn ack_all_alerts(&self, by: Option<&str>, now: i64, active_keys: &[String]) -> Result<usize> {
        let mut conn = self.lock_conn();
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|e| db_err("begin ack_all_alerts", e))?;
        let mut n = 0usize;
        for key in active_keys {
            n += tx
                .execute(
                    "UPDATE alert_state SET acked_at = ?2, acked_by = ?3 WHERE key = ?1 AND acked_at IS NULL",
                    params![key, now, by],
                )
                .map_err(|e| db_err("ack_all_alerts row", e))?;
        }
        tx.commit().map_err(|e| db_err("commit ack_all_alerts", e))?;
        Ok(n)
    }

    pub fn snooze_alert(&self, key: &str, until: i64) -> Result<bool> {
        let conn = self.lock_conn();
        let n = conn
            .execute(
                "UPDATE alert_state SET snoozed_until = ?2, next_remind_at = ?2 WHERE key = ?1",
                params![key, until],
            )
            .map_err(|e| db_err("snooze_alert", e))?;
        Ok(n > 0)
    }

    /// Record that one delivery attempt fired for this alert key.
    pub fn record_alert_notified(
        &self,
        key: &str,
        now: i64,
        next_remind_at: Option<i64>,
    ) -> Result<bool> {
        let conn = self.lock_conn();
        let n = conn
            .execute(
                "UPDATE alert_state SET notify_count = notify_count + 1, last_notified_at = ?2, \
                 next_remind_at = ?3 WHERE key = ?1",
                params![key, now, next_remind_at],
            )
            .map_err(|e| db_err("record_alert_notified", e))?;
        Ok(n > 0)
    }

    pub fn load_notify_config(&self) -> Result<NotifyConfig> {
        let raw = self.get_meta(NOTIFY_CONFIG_KEY)?;
        match raw {
            Some(json_str) => match serde_json::from_str::<NotifyConfig>(&json_str) {
                Ok(cfg) => Ok(cfg),
                Err(e) => {
                    // Corrupt config falls back to defaults instead of breaking alerts.
                    eprintln!("[notify] corrupt notify_config, using defaults: {e}");
                    Ok(NotifyConfig::default())
                }
            },
            None => Ok(NotifyConfig::default()),
        }
    }

    pub fn save_notify_config(&self, cfg: &NotifyConfig) -> Result<()> {
        let body = serde_json::to_string(cfg).map_err(|e| {
            OrchestratorError::new(
                ErrorCode::InternalError,
                format!("serialize notify_config: {e}"),
            )
        })?;
        self.set_meta(NOTIFY_CONFIG_KEY, &body)
    }

    // --- External device status pushes (device-status endpoint) ---

    pub fn upsert_device_status(&self, row: &DeviceStatusRow) -> Result<()> {
        let conn = self.lock_conn();
        conn.execute(
            "INSERT INTO alert_device_status (device_id, project, task_id, online, note, updated_at) \
             VALUES (?1, ?2, ?3, ?4, ?5, ?6) \
             ON CONFLICT(device_id) DO UPDATE SET project = excluded.project, \
             task_id = excluded.task_id, online = excluded.online, note = excluded.note, \
             updated_at = excluded.updated_at",
            params![
                row.device_id,
                row.project,
                row.task_id,
                i64::from(row.online),
                row.note,
                row.updated_at,
            ],
        )
        .map_err(|e| db_err("upsert_device_status", e))?;
        Ok(())
    }

    pub fn list_device_status(&self) -> Result<Vec<DeviceStatusRow>> {
        let conn = self.lock_conn();
        let mut stmt = conn
            .prepare(
                "SELECT device_id, project, task_id, online, note, updated_at FROM alert_device_status",
            )
            .map_err(|e| db_err("prepare list_device_status", e))?;
        let rows = stmt
            .query_map([], |row| {
                Ok(DeviceStatusRow {
                    device_id: row.get(0)?,
                    project: row.get(1)?,
                    task_id: row.get(2)?,
                    online: row.get::<_, i64>(3)? != 0,
                    note: row.get(4)?,
                    updated_at: row.get(5)?,
                })
            })
            .map_err(|e| db_err("query list_device_status", e))?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row.map_err(|e| db_err("read device_status row", e))?);
        }
        Ok(out)
    }

    // --- External Trigger Deduplication ---

    pub fn mark_trigger_seen(&self, fingerprint: &str) -> Result<bool> {
        let conn = self.lock_conn();
        let n = conn
            .execute(
                "INSERT OR IGNORE INTO processed_triggers (fingerprint, processed_at) VALUES (?1, ?2)",
                params![fingerprint, now_ms()],
            )
            .map_err(|e| db_err("mark_trigger_seen", e))?;
        Ok(n > 0)
    }

    // --- Schema v3: Display Codes, Requirements, Evidence, Doc Fingerprints, Pending Decisions, System Mode, Audits, Batches, Owner Sessions ---

    pub fn schema_version(&self) -> Result<String> {
        let conn = self.lock_conn();
        let v: Option<String> = conn
            .query_row(
                "SELECT value FROM meta WHERE key = ?1",
                params![SCHEMA_VERSION_KEY],
                |r| r.get(0),
            )
            .optional()
            .map_err(|e| db_err("read schema_version", e))?;
        Ok(v.unwrap_or_else(|| SCHEMA_VERSION_V3.into()))
    }

    pub fn next_display_code(&self, prefix: &str) -> Result<String> {
        let mut conn = self.lock_conn();
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|e| db_err("begin next_display_code", e))?;
        let code = alloc_display_code_tx(&tx, prefix)?;
        tx.commit()
            .map_err(|e| db_err("commit next_display_code", e))?;
        Ok(code)
    }

    pub fn upsert_requirement(&self, req: &RequirementGroup) -> Result<()> {
        let body = serde_json::to_string(req).map_err(|e| {
            OrchestratorError::new(
                ErrorCode::InternalError,
                format!("serialize requirement: {e}"),
            )
        })?;
        let conn = self.lock_conn();
        conn.execute(
            "INSERT INTO requirements (id, project, display_code, title, collapsed, archived, updated_at, body) \
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8) \
             ON CONFLICT(project, id) DO UPDATE SET display_code = excluded.display_code, title = excluded.title, \
             collapsed = excluded.collapsed, archived = excluded.archived, updated_at = excluded.updated_at, body = excluded.body",
            params![
                req.id,
                req.project,
                req.display_code,
                req.title,
                i64::from(req.collapsed),
                i64::from(req.archived),
                req.updated_at,
                body,
            ],
        )
        .map_err(|e| db_err("upsert_requirement", e))?;
        Ok(())
    }

    pub fn list_requirements(&self, project: Option<&str>) -> Result<Vec<RequirementGroup>> {
        let conn = self.lock_conn();
        let mut out = Vec::new();
        if let Some(proj) = project {
            let mut stmt = conn
                .prepare("SELECT body FROM requirements WHERE project = ?1 ORDER BY display_code ASC, id ASC")
                .map_err(|e| db_err("prepare list_requirements", e))?;
            let rows = stmt
                .query_map(params![proj], |r| r.get::<_, String>(0))
                .map_err(|e| db_err("query list_requirements", e))?;
            for row in rows {
                let raw = row.map_err(|e| db_err("read requirement", e))?;
                let item: RequirementGroup = serde_json::from_str(&raw).map_err(|e| {
                    OrchestratorError::new(
                        ErrorCode::InternalError,
                        format!("corrupt requirement: {e}"),
                    )
                })?;
                out.push(item);
            }
        } else {
            let mut stmt = conn
                .prepare(
                    "SELECT body FROM requirements ORDER BY project ASC, display_code ASC, id ASC",
                )
                .map_err(|e| db_err("prepare list_requirements_all", e))?;
            let rows = stmt
                .query_map([], |r| r.get::<_, String>(0))
                .map_err(|e| db_err("query list_requirements_all", e))?;
            for row in rows {
                let raw = row.map_err(|e| db_err("read requirement", e))?;
                let item: RequirementGroup = serde_json::from_str(&raw).map_err(|e| {
                    OrchestratorError::new(
                        ErrorCode::InternalError,
                        format!("corrupt requirement: {e}"),
                    )
                })?;
                out.push(item);
            }
        }
        Ok(out)
    }

    pub fn append_evidence(&self, ev: &TaskEvidence) -> Result<()> {
        let body = serde_json::to_string(ev).map_err(|e| {
            OrchestratorError::new(
                ErrorCode::InternalError,
                format!("serialize task_evidence: {e}"),
            )
        })?;
        let conn = self.lock_conn();
        conn.execute(
            "INSERT INTO task_evidence (id, task_id, project, kind, exit_code, created_at, body) \
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            params![
                ev.id,
                ev.task_id,
                ev.project,
                ev.kind,
                ev.exit_code,
                ev.created_at,
                body,
            ],
        )
        .map_err(|e| db_err("append_evidence", e))?;
        Ok(())
    }

    pub fn list_evidence(&self, task_id: &str) -> Result<Vec<TaskEvidence>> {
        let conn = self.lock_conn();
        let mut stmt = conn
            .prepare(
                "SELECT body FROM task_evidence WHERE task_id = ?1 ORDER BY created_at ASC, id ASC",
            )
            .map_err(|e| db_err("prepare list_evidence", e))?;
        let rows = stmt
            .query_map(params![task_id], |r| r.get::<_, String>(0))
            .map_err(|e| db_err("query list_evidence", e))?;
        let mut out = Vec::new();
        for row in rows {
            let raw = row.map_err(|e| db_err("read evidence", e))?;
            let item: TaskEvidence = serde_json::from_str(&raw).map_err(|e| {
                OrchestratorError::new(ErrorCode::InternalError, format!("corrupt evidence: {e}"))
            })?;
            out.push(item);
        }
        Ok(out)
    }

    pub fn upsert_doc_fingerprint(&self, fp: &DocFingerprint) -> Result<()> {
        let conn = self.lock_conn();
        conn.execute(
            "INSERT INTO doc_fingerprints (id, project, doc_path, sha256, updated_at, locked_by_task_id) \
             VALUES (?1, ?2, ?3, ?4, ?5, ?6) \
             ON CONFLICT(project, doc_path) DO UPDATE SET sha256 = excluded.sha256, \
             updated_at = excluded.updated_at, locked_by_task_id = excluded.locked_by_task_id",
            params![
                fp.id,
                fp.project,
                fp.doc_path,
                fp.sha256,
                fp.updated_at,
                fp.locked_by_task_id,
            ],
        )
        .map_err(|e| db_err("upsert_doc_fingerprint", e))?;
        Ok(())
    }

    pub fn list_doc_fingerprints(&self, project: Option<&str>) -> Result<Vec<DocFingerprint>> {
        let conn = self.lock_conn();
        let mut out = Vec::new();
        let map_row = |row: &rusqlite::Row<'_>| -> rusqlite::Result<DocFingerprint> {
            Ok(DocFingerprint {
                id: row.get(0)?,
                project: row.get(1)?,
                doc_path: row.get(2)?,
                sha256: row.get(3)?,
                updated_at: row.get(4)?,
                locked_by_task_id: row.get(5)?,
            })
        };
        if let Some(proj) = project {
            let mut stmt = conn
                .prepare("SELECT id, project, doc_path, sha256, updated_at, locked_by_task_id FROM doc_fingerprints WHERE project = ?1 ORDER BY doc_path ASC")
                .map_err(|e| db_err("prepare list_doc_fingerprints", e))?;
            let rows = stmt
                .query_map(params![proj], map_row)
                .map_err(|e| db_err("query list_doc_fingerprints", e))?;
            for r in rows {
                out.push(r.map_err(|e| db_err("read doc_fingerprint", e))?);
            }
        } else {
            let mut stmt = conn
                .prepare("SELECT id, project, doc_path, sha256, updated_at, locked_by_task_id FROM doc_fingerprints ORDER BY project ASC, doc_path ASC")
                .map_err(|e| db_err("prepare list_doc_fingerprints_all", e))?;
            let rows = stmt
                .query_map([], map_row)
                .map_err(|e| db_err("query list_doc_fingerprints_all", e))?;
            for r in rows {
                out.push(r.map_err(|e| db_err("read doc_fingerprint", e))?);
            }
        }
        Ok(out)
    }

    pub fn upsert_pending_decision(&self, item: &PendingDecision) -> Result<()> {
        let body = serde_json::to_string(item).map_err(|e| {
            OrchestratorError::new(
                ErrorCode::InternalError,
                format!("serialize pending_decision: {e}"),
            )
        })?;
        let conn = self.lock_conn();
        conn.execute(
            "INSERT INTO pending_decisions (id, project, task_id, risk_level, status, auto_applied, created_at, resolved_at, body) \
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9) \
             ON CONFLICT(id) DO UPDATE SET risk_level = excluded.risk_level, status = excluded.status, \
             auto_applied = excluded.auto_applied, resolved_at = excluded.resolved_at, body = excluded.body",
            params![
                item.id,
                item.project,
                item.task_id,
                item.risk_level.as_str(),
                item.status.as_str(),
                i64::from(item.auto_applied),
                item.created_at,
                item.resolved_at,
                body,
            ],
        )
        .map_err(|e| db_err("upsert_pending_decision", e))?;
        Ok(())
    }

    pub fn get_pending_decision(&self, id: &str) -> Result<Option<PendingDecision>> {
        let conn = self.lock_conn();
        let raw: Option<String> = conn
            .query_row(
                "SELECT body FROM pending_decisions WHERE id = ?1",
                params![id],
                |r| r.get(0),
            )
            .optional()
            .map_err(|e| db_err("get_pending_decision", e))?;
        match raw {
            Some(s) => serde_json::from_str(&s).map(Some).map_err(|e| {
                OrchestratorError::new(
                    ErrorCode::InternalError,
                    format!("corrupt pending_decision: {e}"),
                )
            }),
            None => Ok(None),
        }
    }

    pub fn list_pending_decisions(
        &self,
        project: Option<&str>,
        only_unresolved: bool,
    ) -> Result<Vec<PendingDecision>> {
        let conn = self.lock_conn();
        let mut out = Vec::new();
        let sql = match (project.is_some(), only_unresolved) {
            (true, true) => {
                "SELECT body FROM pending_decisions WHERE project = ?1 AND status IN ('pending', 'auto_applied') ORDER BY created_at DESC"
            }
            (true, false) => {
                "SELECT body FROM pending_decisions WHERE project = ?1 ORDER BY created_at DESC"
            }
            (false, true) => {
                "SELECT body FROM pending_decisions WHERE status IN ('pending', 'auto_applied') ORDER BY created_at DESC"
            }
            (false, false) => "SELECT body FROM pending_decisions ORDER BY created_at DESC",
        };
        let mut stmt = conn
            .prepare(sql)
            .map_err(|e| db_err("prepare list_pending_decisions", e))?;
        let mut parse_push = |raw: String| -> Result<()> {
            let item: PendingDecision = serde_json::from_str(&raw).map_err(|e| {
                OrchestratorError::new(
                    ErrorCode::InternalError,
                    format!("corrupt pending_decision: {e}"),
                )
            })?;
            out.push(item);
            Ok(())
        };
        if let Some(proj) = project {
            let rows = stmt
                .query_map(params![proj], |r| r.get::<_, String>(0))
                .map_err(|e| db_err("query list_pending_decisions", e))?;
            for r in rows {
                parse_push(r.map_err(|e| db_err("read pending_decision", e))?)?;
            }
        } else {
            let rows = stmt
                .query_map([], |r| r.get::<_, String>(0))
                .map_err(|e| db_err("query list_pending_decisions_all", e))?;
            for r in rows {
                parse_push(r.map_err(|e| db_err("read pending_decision", e))?)?;
            }
        }
        Ok(out)
    }

    pub fn load_system_mode(&self) -> Result<SystemModeState> {
        let conn = self.lock_conn();
        let row: Option<(String, i64, i64, String, i64, i64, String)> = conn
            .query_row(
                "SELECT mode, work_start_hour, work_end_hour, acceptance_slots, auto_ts_enabled, updated_at, updated_by FROM system_mode WHERE id = 1",
                [],
                |r| {
                    Ok((
                        r.get(0)?,
                        r.get(1)?,
                        r.get(2)?,
                        r.get(3)?,
                        r.get(4)?,
                        r.get(5)?,
                        r.get(6)?,
                    ))
                },
            )
            .optional()
            .map_err(|e| db_err("load_system_mode", e))?;
        let Some((mode_str, start_h, end_h, slots_json, auto_ts, updated_at, updated_by)) = row
        else {
            return Ok(SystemModeState::default());
        };
        let slots: Vec<u8> =
            serde_json::from_str(&slots_json).unwrap_or_else(|_| vec![7, 11, 14, 19]);
        Ok(SystemModeState {
            mode: SystemModeKind::parse(&mode_str).unwrap_or(SystemModeKind::AutoByTime),
            work_start_hour: start_h.clamp(0, 23) as u8,
            work_end_hour: end_h.clamp(0, 23) as u8,
            acceptance_slots: if slots.is_empty() {
                vec![7, 11, 14, 19]
            } else {
                slots
            },
            auto_ts_enabled: auto_ts != 0,
            updated_at,
            updated_by,
        })
    }

    pub fn save_system_mode(&self, state: &SystemModeState) -> Result<()> {
        let slots_json = serde_json::to_string(&state.acceptance_slots).map_err(|e| {
            OrchestratorError::new(
                ErrorCode::InternalError,
                format!("serialize acceptance_slots: {e}"),
            )
        })?;
        let conn = self.lock_conn();
        conn.execute(
            "INSERT INTO system_mode (id, mode, work_start_hour, work_end_hour, acceptance_slots, auto_ts_enabled, updated_at, updated_by) \
             VALUES (1, ?1, ?2, ?3, ?4, ?5, ?6, ?7) \
             ON CONFLICT(id) DO UPDATE SET mode = excluded.mode, work_start_hour = excluded.work_start_hour, \
             work_end_hour = excluded.work_end_hour, acceptance_slots = excluded.acceptance_slots, \
             auto_ts_enabled = excluded.auto_ts_enabled, updated_at = excluded.updated_at, updated_by = excluded.updated_by",
            params![
                state.mode.as_str(),
                i64::from(state.work_start_hour),
                i64::from(state.work_end_hour),
                slots_json,
                i64::from(state.auto_ts_enabled),
                state.updated_at,
                state.updated_by,
            ],
        )
        .map_err(|e| db_err("save_system_mode", e))?;
        Ok(())
    }

    pub fn append_decision_audit(&self, decision: &AutoDecision) -> Result<()> {
        let body = serde_json::to_string(decision).map_err(|e| {
            OrchestratorError::new(
                ErrorCode::InternalError,
                format!("serialize decision audit: {e}"),
            )
        })?;
        let conn = self.lock_conn();
        conn.execute(
            "INSERT OR REPLACE INTO decisions_audit (id, at, project, task_id, gate_id, action, source, safety_level, body) \
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
            params![
                decision.id,
                decision.at,
                decision.project,
                decision.task_id,
                decision.gate_id,
                decision.action,
                decision.source,
                decision.safety_level.as_str(),
                body,
            ],
        )
        .map_err(|e| db_err("append_decision_audit", e))?;
        Ok(())
    }

    pub fn list_decision_audits(&self, limit: usize) -> Result<Vec<AutoDecision>> {
        let conn = self.lock_conn();
        let mut stmt = conn
            .prepare("SELECT body FROM decisions_audit ORDER BY at DESC LIMIT ?1")
            .map_err(|e| db_err("prepare list_decision_audits", e))?;
        let rows = stmt
            .query_map(params![limit.clamp(1, 500) as i64], |r| {
                r.get::<_, String>(0)
            })
            .map_err(|e| db_err("query list_decision_audits", e))?;
        let mut out = Vec::new();
        for r in rows {
            let raw = r.map_err(|e| db_err("read decision audit", e))?;
            let item: AutoDecision = serde_json::from_str(&raw).map_err(|e| {
                OrchestratorError::new(
                    ErrorCode::InternalError,
                    format!("corrupt decision audit: {e}"),
                )
            })?;
            out.push(item);
        }
        Ok(out)
    }

    /// Append an autonomy/v3 decision into the unified `decisions_audit` table.
    pub fn append_decision(&self, decision: &AutoDecision) -> Result<()> {
        self.append_decision_audit(decision)
    }

    pub fn list_decisions(&self, limit: usize) -> Result<Vec<AutoDecision>> {
        self.list_decision_audits(limit)
    }

    pub fn list_decisions_for_task(&self, task_id: &str, limit: usize) -> Result<Vec<AutoDecision>> {
        let conn = self.lock_conn();
        let mut stmt = conn
            .prepare("SELECT body FROM decisions_audit WHERE task_id = ?1 ORDER BY at DESC, id DESC LIMIT ?2")
            .map_err(|e| db_err("prepare list_decisions_for_task", e))?;
        let rows = stmt
            .query_map(params![task_id, limit.clamp(1, 500) as i64], |r| {
                r.get::<_, String>(0)
            })
            .map_err(|e| db_err("list_decisions_for_task", e))?;
        let mut out = Vec::new();
        for row in rows {
            let body = row.map_err(|e| db_err("list_decisions_for_task row", e))?;
            if let Ok(decision) = serde_json::from_str::<AutoDecision>(&body) {
                out.push(decision);
            }
        }
        Ok(out)
    }

    pub fn upsert_acceptance_batch(&self, batch: &AcceptanceBatchRecord) -> Result<()> {
        let body = serde_json::to_string(batch).map_err(|e| {
            OrchestratorError::new(
                ErrorCode::InternalError,
                format!("serialize acceptance_batch: {e}"),
            )
        })?;
        let conn = self.lock_conn();
        conn.execute(
            "INSERT INTO acceptance_batches (id, slot_hour, project, trigger, status, started_at, completed_at, body) \
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8) \
             ON CONFLICT(id) DO UPDATE SET status = excluded.status, completed_at = excluded.completed_at, body = excluded.body",
            params![
                batch.id,
                i64::from(batch.slot_hour),
                batch.project,
                batch.trigger,
                batch.status,
                batch.started_at,
                batch.completed_at,
                body,
            ],
        )
        .map_err(|e| db_err("upsert_acceptance_batch", e))?;
        Ok(())
    }

    pub fn get_acceptance_batch(&self, batch_id: &str) -> Result<Option<AcceptanceBatchRecord>> {
        let conn = self.lock_conn();
        let raw: Option<String> = conn
            .query_row(
                "SELECT body FROM acceptance_batches WHERE id = ?1",
                params![batch_id],
                |r| r.get(0),
            )
            .optional()
            .map_err(|e| db_err("get_acceptance_batch", e))?;
        match raw {
            Some(s) => serde_json::from_str(&s).map(Some).map_err(|e| {
                OrchestratorError::new(
                    ErrorCode::InternalError,
                    format!("corrupt acceptance_batch: {e}"),
                )
            }),
            None => Ok(None),
        }
    }

    pub fn list_acceptance_batches(&self, limit: usize) -> Result<Vec<AcceptanceBatchRecord>> {
        let conn = self.lock_conn();
        let mut stmt = conn
            .prepare("SELECT body FROM acceptance_batches ORDER BY started_at DESC LIMIT ?1")
            .map_err(|e| db_err("prepare list_acceptance_batches", e))?;
        let rows = stmt
            .query_map(params![limit.clamp(1, 200) as i64], |r| {
                r.get::<_, String>(0)
            })
            .map_err(|e| db_err("query list_acceptance_batches", e))?;
        let mut out = Vec::new();
        for r in rows {
            let raw = r.map_err(|e| db_err("read acceptance_batch", e))?;
            let item: AcceptanceBatchRecord = serde_json::from_str(&raw).map_err(|e| {
                OrchestratorError::new(
                    ErrorCode::InternalError,
                    format!("corrupt acceptance_batch: {e}"),
                )
            })?;
            out.push(item);
        }
        Ok(out)
    }

    pub fn upsert_owner_session(&self, owner: &OwnerSessionRecord) -> Result<()> {
        let body = serde_json::to_string(owner).map_err(|e| {
            OrchestratorError::new(
                ErrorCode::InternalError,
                format!("serialize owner_session: {e}"),
            )
        })?;
        let conn = self.lock_conn();
        conn.execute(
            "INSERT INTO owner_sessions (project, session_id, cwd, rollover_count, updated_at, body) \
             VALUES (?1, ?2, ?3, ?4, ?5, ?6) \
             ON CONFLICT(project) DO UPDATE SET session_id = excluded.session_id, cwd = excluded.cwd, \
             rollover_count = excluded.rollover_count, updated_at = excluded.updated_at, body = excluded.body",
            params![
                owner.project,
                owner.session_id,
                owner.cwd,
                i64::from(owner.rollover_count),
                owner.updated_at,
                body,
            ],
        )
        .map_err(|e| db_err("upsert_owner_session", e))?;
        Ok(())
    }

    pub fn get_owner_session(&self, project: &str) -> Result<Option<OwnerSessionRecord>> {
        let conn = self.lock_conn();
        let raw: Option<String> = conn
            .query_row(
                "SELECT body FROM owner_sessions WHERE project = ?1",
                params![project],
                |r| r.get(0),
            )
            .optional()
            .map_err(|e| db_err("get_owner_session", e))?;
        match raw {
            Some(s) => serde_json::from_str(&s).map(Some).map_err(|e| {
                OrchestratorError::new(
                    ErrorCode::InternalError,
                    format!("corrupt owner_session: {e}"),
                )
            }),
            None => Ok(None),
        }
    }

    pub fn list_owner_sessions(&self) -> Result<Vec<OwnerSessionRecord>> {
        let conn = self.lock_conn();
        let mut stmt = conn
            .prepare("SELECT body FROM owner_sessions ORDER BY updated_at DESC, project ASC")
            .map_err(|e| db_err("prepare list_owner_sessions", e))?;
        let rows = stmt
            .query_map([], |r| r.get::<_, String>(0))
            .map_err(|e| db_err("query list_owner_sessions", e))?;
        let mut out = Vec::new();
        for r in rows {
            let raw = r.map_err(|e| db_err("read owner_session", e))?;
            let item: OwnerSessionRecord = serde_json::from_str(&raw).map_err(|e| {
                OrchestratorError::new(
                    ErrorCode::InternalError,
                    format!("corrupt owner_session: {e}"),
                )
            })?;
            out.push(item);
        }
        Ok(out)
    }

    pub fn get_meta(&self, key: &str) -> Result<Option<String>> {
        let conn = self.lock_conn();
        conn.query_row("SELECT value FROM meta WHERE key = ?1", params![key], |r| {
            r.get(0)
        })
        .optional()
        .map_err(|e| db_err("get_meta", e))
    }

    pub fn set_meta(&self, key: &str, value: &str) -> Result<()> {
        let conn = self.lock_conn();
        conn.execute(
            "INSERT INTO meta (key, value) VALUES (?1, ?2) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            params![key, value],
        )
        .map_err(|e| db_err("set_meta", e))?;
        Ok(())
    }

    /// Resolve a task by either canonical id, display_code (e.g. TASK-001), or legacy_id.
    pub fn find_task_any_id(&self, id_or_code: &str) -> Result<Option<TaskRecord>> {
        let trimmed = id_or_code.trim();
        if trimmed.is_empty() {
            return Ok(None);
        }
        if let Some(direct) = self.get_task(trimmed)? {
            return Ok(Some(direct));
        }
        let conn = self.lock_conn();
        let raw: Option<String> = conn
            .query_row(
                "SELECT body FROM tasks WHERE display_code = ?1 OR legacy_id = ?1 LIMIT 1",
                params![trimmed],
                |r| r.get(0),
            )
            .optional()
            .map_err(|e| db_err("find_task_any_id", e))?;
        match raw {
            Some(s) => serde_json::from_str(&s).map(Some).map_err(|e| {
                OrchestratorError::new(ErrorCode::InternalError, format!("corrupt task row: {e}"))
            }),
            None => Ok(None),
        }
    }

    /// Delete all pending_decisions for a given status helper (unused outside tests).
    pub fn count_pending_decisions(&self) -> Result<usize> {
        let conn = self.lock_conn();
        let cnt: i64 = conn
            .query_row(
                "SELECT count(*) FROM pending_decisions WHERE status IN ('pending', 'auto_applied')",
                [],
                |r| r.get(0),
            )
            .map_err(|e| db_err("count_pending_decisions", e))?;
        Ok(cnt.max(0) as usize)
    }

    // --- Dispatch Bundles (fast-dispatch attachment handoff) ---

    pub fn insert_dispatch_bundle(&self, bundle: &DispatchBundle) -> Result<()> {
        let attachments = serde_json::to_string(&bundle.attachments).map_err(|e| {
            OrchestratorError::new(
                ErrorCode::InternalError,
                format!("serialize dispatch bundle: {e}"),
            )
        })?;
        let conn = self.lock_conn();
        conn.execute(
            "INSERT INTO dispatch_bundles (id, session_id, text_hash, attachments, created_at) \
             VALUES (?1, ?2, ?3, ?4, ?5)",
            params![
                bundle.id,
                bundle.session_id,
                bundle.text_hash,
                attachments,
                bundle.created_at
            ],
        )
        .map_err(|e| db_err("insert_dispatch_bundle", e))?;
        Ok(())
    }

    pub fn take_dispatch_bundle(&self, id: &str) -> Result<Option<DispatchBundle>> {
        let mut conn = self.lock_conn();
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|e| db_err("begin take_dispatch_bundle", e))?;
        let row: Option<DispatchBundleRow> = tx
            .query_row(
                "SELECT id, session_id, text_hash, attachments, created_at FROM dispatch_bundles WHERE id = ?1",
                params![id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
            )
            .optional()
            .map_err(|e| db_err("query take_dispatch_bundle", e))?;
        let Some((id, session_id, text_hash, raw, created_at)) = row else {
            return Ok(None);
        };
        tx.execute("DELETE FROM dispatch_bundles WHERE id = ?1", params![id])
            .map_err(|e| db_err("delete dispatch_bundle", e))?;
        tx.commit()
            .map_err(|e| db_err("commit take_dispatch_bundle", e))?;
        Ok(Some(decode_dispatch_bundle(
            id, session_id, text_hash, raw, created_at,
        )?))
    }

    pub fn take_matching_dispatch_bundle(
        &self,
        session_id: &str,
        text_hash: &str,
        since_ms: i64,
    ) -> Result<Option<DispatchBundle>> {
        let mut conn = self.lock_conn();
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|e| db_err("begin take_matching_dispatch_bundle", e))?;
        let row: Option<DispatchBundleRow> = tx
            .query_row(
                "SELECT id, session_id, text_hash, attachments, created_at FROM dispatch_bundles \
                 WHERE session_id = ?1 AND text_hash = ?2 AND created_at >= ?3 \
                 ORDER BY created_at DESC, id DESC LIMIT 1",
                params![session_id, text_hash, since_ms],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
            )
            .optional()
            .map_err(|e| db_err("query take_matching_dispatch_bundle", e))?;
        let Some((id, session_id, text_hash, raw, created_at)) = row else {
            return Ok(None);
        };
        tx.execute("DELETE FROM dispatch_bundles WHERE id = ?1", params![id])
            .map_err(|e| db_err("delete matching dispatch_bundle", e))?;
        tx.commit()
            .map_err(|e| db_err("commit take_matching_dispatch_bundle", e))?;
        Ok(Some(decode_dispatch_bundle(
            id, session_id, text_hash, raw, created_at,
        )?))
    }

    /// 只读查最近一条同会话同文本的派发批次（用于超窗/漏传时给模型提示，不消费）。
    pub fn find_matching_dispatch_bundle(
        &self,
        session_id: &str,
        text_hash: &str,
    ) -> Result<Option<DispatchBundle>> {
        let conn = self.lock_conn();
        let row: Option<DispatchBundleRow> = conn
            .query_row(
                "SELECT id, session_id, text_hash, attachments, created_at FROM dispatch_bundles \
                 WHERE session_id = ?1 AND text_hash = ?2 \
                 ORDER BY created_at DESC, id DESC LIMIT 1",
                params![session_id, text_hash],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
            )
            .optional()
            .map_err(|e| db_err("query find_matching_dispatch_bundle", e))?;
        match row {
            Some((id, session_id, text_hash, raw, created_at)) => Ok(Some(decode_dispatch_bundle(
                id, session_id, text_hash, raw, created_at,
            )?)),
            None => Ok(None),
        }
    }
}

fn alloc_display_code_tx(tx: &Transaction<'_>, prefix: &str) -> Result<String> {
    let key = format!("display_seq_{}", prefix.to_ascii_lowercase());
    let cur: u64 = tx
        .query_row("SELECT value FROM meta WHERE key = ?1", params![key], |r| {
            r.get::<_, String>(0)
        })
        .optional()
        .map_err(|e| db_err("read display_seq", e))?
        .and_then(|s| s.parse::<u64>().ok())
        .unwrap_or(0);
    let next = cur + 1;
    tx.execute(
        "INSERT INTO meta (key, value) VALUES (?1, ?2) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        params![key, next.to_string()],
    )
    .map_err(|e| db_err("write display_seq", e))?;
    Ok(format!("{}-{:03}", prefix.to_ascii_uppercase(), next))
}

fn ensure_v3_task_columns(tx: &Transaction<'_>) -> Result<()> {
    let mut existing = BTreeSet::new();
    {
        let mut stmt = tx
            .prepare("PRAGMA table_info(tasks)")
            .map_err(|e| db_err("pragma table_info(tasks)", e))?;
        let rows = stmt
            .query_map([], |r| r.get::<_, String>(1))
            .map_err(|e| db_err("query table_info(tasks)", e))?;
        for r in rows {
            existing.insert(r.map_err(|e| db_err("read col name", e))?);
        }
    }
    if !existing.contains("display_code") {
        tx.execute("ALTER TABLE tasks ADD COLUMN display_code TEXT", [])
            .map_err(|e| db_err("add tasks.display_code", e))?;
    }
    if !existing.contains("legacy_id") {
        tx.execute("ALTER TABLE tasks ADD COLUMN legacy_id TEXT", [])
            .map_err(|e| db_err("add tasks.legacy_id", e))?;
    }
    if !existing.contains("requirement_id") {
        tx.execute("ALTER TABLE tasks ADD COLUMN requirement_id TEXT", [])
            .map_err(|e| db_err("add tasks.requirement_id", e))?;
    }
    if !existing.contains("locked_done") {
        tx.execute(
            "ALTER TABLE tasks ADD COLUMN locked_done INTEGER NOT NULL DEFAULT 0",
            [],
        )
        .map_err(|e| db_err("add tasks.locked_done", e))?;
    }
    tx.execute_batch(
        "CREATE INDEX IF NOT EXISTS idx_tasks_display_code ON tasks(display_code);\
         CREATE INDEX IF NOT EXISTS idx_tasks_requirement ON tasks(project, requirement_id);",
    )
    .map_err(|e| db_err("create v3 task indexes", e))?;
    Ok(())
}

fn seed_default_system_mode(tx: &Transaction<'_>) -> Result<()> {
    let default_mode = SystemModeState::default();
    let slots_json = serde_json::to_string(&default_mode.acceptance_slots)
        .unwrap_or_else(|_| "[7,11,14,19]".into());
    tx.execute(
        "INSERT OR IGNORE INTO system_mode (id, mode, work_start_hour, work_end_hour, acceptance_slots, auto_ts_enabled, updated_at, updated_by) \
         VALUES (1, ?1, ?2, ?3, ?4, ?5, ?6, ?7)",
        params![
            default_mode.mode.as_str(),
            i64::from(default_mode.work_start_hour),
            i64::from(default_mode.work_end_hour),
            slots_json,
            i64::from(default_mode.auto_ts_enabled),
            default_mode.updated_at,
            default_mode.updated_by,
        ],
    )
    .map_err(|e| db_err("seed system_mode", e))?;
    Ok(())
}

fn init_v3_schema(conn: &mut Connection, db_path: &Path) -> Result<()> {
    // Detect current schema version first (outside write tx so we can safely back up v2 file before migrating).
    let has_meta: bool = conn
        .query_row(
            "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'meta'",
            [],
            |_| Ok(true),
        )
        .optional()
        .map_err(|e| db_err("check meta table", e))?
        .unwrap_or(false);
    let version: Option<String> = if has_meta {
        conn.query_row(
            "SELECT value FROM meta WHERE key = ?1",
            params![SCHEMA_VERSION_KEY],
            |r| r.get(0),
        )
        .optional()
        .map_err(|e| db_err("read schema_version", e))?
    } else {
        None
    };

    if version.as_deref() == Some(SCHEMA_VERSION_V2) {
        // Auto-backup v2 database file once before lossless migration.
        let backup_path = db_path.with_extension("db.v2.bak");
        if db_path.is_file() && !backup_path.exists() {
            let _ = conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);");
            let _ = fs::copy(db_path, &backup_path);
        }
    }

    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(|e| db_err("begin schema v3 init", e))?;

    match version.as_deref() {
        Some(SCHEMA_VERSION_V3) => {
            tx.execute_batch(DDL_V2)
                .map_err(|e| db_err("ensure v2 base tables", e))?;
            ensure_v3_task_columns(&tx)?;
            tx.execute_batch(DDL_V3_EXTENSIONS)
                .map_err(|e| db_err("ensure v3 tables", e))?;
            seed_default_system_mode(&tx)?;
        }
        Some(SCHEMA_VERSION_V2) => {
            migrate_v2_to_v3_tx(&tx)?;
        }
        _ => {
            // Fresh DB or legacy v0.7 docs table: clean v3 init.
            tx.execute_batch(
                "DROP TABLE IF EXISTS docs;\
                 DROP TABLE IF EXISTS tasks;\
                 DROP TABLE IF EXISTS console_managers;\
                 DROP TABLE IF EXISTS sidebar_done;\
                 DROP TABLE IF EXISTS active_turns;\
                 DROP TABLE IF EXISTS processed_triggers;\
                 DROP TABLE IF EXISTS project_graphs;\
                 DROP TABLE IF EXISTS requirements;\
                 DROP TABLE IF EXISTS task_evidence;\
                 DROP TABLE IF EXISTS doc_fingerprints;\
                 DROP TABLE IF EXISTS pending_decisions;\
                 DROP TABLE IF EXISTS system_mode;\
                 DROP TABLE IF EXISTS decisions_audit;\
                 DROP TABLE IF EXISTS acceptance_batches;\
                 DROP TABLE IF EXISTS owner_sessions;\
                 DROP TABLE IF EXISTS alert_state;\
                 DROP TABLE IF EXISTS alert_device_status;\
                 DROP TABLE IF EXISTS meta;",
            )
            .map_err(|e| db_err("drop legacy schema", e))?;
            tx.execute_batch(DDL_V2)
                .map_err(|e| db_err("create v2 base tables", e))?;
            ensure_v3_task_columns(&tx)?;
            tx.execute_batch(DDL_V3_EXTENSIONS)
                .map_err(|e| db_err("create v3 tables", e))?;
            seed_default_system_mode(&tx)?;
            tx.execute(
                "INSERT INTO meta (key, value) VALUES (?1, ?2)",
                params![SCHEMA_VERSION_KEY, SCHEMA_VERSION_V3],
            )
            .map_err(|e| db_err("write schema_version v3", e))?;
        }
    }

    tx.commit().map_err(|e| db_err("commit schema v3 init", e))
}

/// Lossless v2 -> v3 migration:
/// - Preserves 100% of tasks, project_graphs, sidebar_done (500 rows), console_managers, active_turns, meta.
/// - Wraps all existing projects & tasks into collapsible REQ-000.
/// - Assigns monotonic TASK-001..TASK-N and GOAL-001..GOAL-M display codes while preserving legacy_id.
/// - Migrates historical task.reports into append-only task_evidence table.
fn migrate_v2_to_v3_tx(tx: &Transaction<'_>) -> Result<()> {
    let stamp = now_ms();
    tx.execute_batch(DDL_V2)
        .map_err(|e| db_err("ensure v2 tables before v3 migrate", e))?;
    ensure_v3_task_columns(tx)?;
    tx.execute_batch(DDL_V3_EXTENSIONS)
        .map_err(|e| db_err("create v3 tables during migrate", e))?;
    seed_default_system_mode(tx)?;

    // 1. Load all existing tasks and graphs without dropping a single row.
    let mut all_tasks: Vec<TaskRecord> = Vec::new();
    {
        let mut stmt = tx
            .prepare("SELECT body FROM tasks ORDER BY updated_at ASC, id ASC")
            .map_err(|e| db_err("migrate read tasks", e))?;
        let rows = stmt
            .query_map([], |r| r.get::<_, String>(0))
            .map_err(|e| db_err("migrate query tasks", e))?;
        for r in rows {
            let raw = r.map_err(|e| db_err("migrate task row", e))?;
            let task: TaskRecord = serde_json::from_str(&raw).map_err(|e| {
                OrchestratorError::new(
                    ErrorCode::InternalError,
                    format!("corrupt v2 task row: {e}"),
                )
            })?;
            all_tasks.push(task);
        }
    }
    all_tasks.sort_by(|a, b| {
        a.created_at
            .cmp(&b.created_at)
            .then_with(|| a.id.cmp(&b.id))
    });

    let mut all_graphs: Vec<ProjectGraph> = Vec::new();
    {
        let mut stmt = tx
            .prepare("SELECT body FROM project_graphs ORDER BY project ASC")
            .map_err(|e| db_err("migrate read graphs", e))?;
        let rows = stmt
            .query_map([], |r| r.get::<_, String>(0))
            .map_err(|e| db_err("migrate query graphs", e))?;
        for r in rows {
            let raw = r.map_err(|e| db_err("migrate graph row", e))?;
            let graph: ProjectGraph = serde_json::from_str(&raw).map_err(|e| {
                OrchestratorError::new(
                    ErrorCode::InternalError,
                    format!("corrupt v2 graph row: {e}"),
                )
            })?;
            all_graphs.push(graph);
        }
    }

    let mut projects: BTreeSet<String> = BTreeSet::new();
    for g in &all_graphs {
        projects.insert(g.project.clone());
    }
    for t in &all_tasks {
        projects.insert(t.project.clone());
    }

    // 2. Create collapsible REQ-000 for every historical project and wrap goals.
    let mut graph_map: BTreeMap<String, ProjectGraph> = all_graphs
        .into_iter()
        .map(|g| (g.project.clone(), g))
        .collect();

    let mut goal_seq: u64 = 0;
    for proj in &projects {
        let req = RequirementGroup {
            id: LEGACY_REQUIREMENT_ID.into(),
            display_code: LEGACY_REQUIREMENT_CODE.into(),
            project: proj.clone(),
            title: "历史需求归档 (REQ-000)".into(),
            description: Some("Schema v2 无损迁移自动归档的历史目标与任务".into()),
            doc_path: None,
            doc_fingerprint: None,
            collapsed: true,
            archived: false,
            order: 0,
            created_at: stamp,
            updated_at: stamp,
        };
        let req_body = serde_json::to_string(&req).map_err(|e| {
            OrchestratorError::new(ErrorCode::InternalError, format!("serialize REQ-000: {e}"))
        })?;
        tx.execute(
            "INSERT INTO requirements (id, project, display_code, title, collapsed, archived, updated_at, body) \
             VALUES (?1, ?2, ?3, ?4, 1, 0, ?5, ?6) \
             ON CONFLICT(project, id) DO UPDATE SET body = excluded.body, updated_at = excluded.updated_at",
            params![req.id, req.project, req.display_code, req.title, stamp, req_body],
        )
        .map_err(|e| db_err("migrate insert REQ-000", e))?;

        let graph = graph_map
            .entry(proj.clone())
            .or_insert_with(|| ProjectGraph {
                project: proj.clone(),
                requirements: Vec::new(),
                goals: Vec::new(),
                gates: Vec::new(),
                updated_at: stamp,

                ..Default::default()
            });
        if !graph
            .requirements
            .iter()
            .any(|r| r.id == LEGACY_REQUIREMENT_ID)
        {
            graph.requirements.insert(0, req);
        }
        for goal in &mut graph.goals {
            if goal.requirement_id.is_none() {
                goal.requirement_id = Some(LEGACY_REQUIREMENT_ID.into());
            }
            if goal.display_code.is_none() {
                goal_seq += 1;
                goal.display_code = Some(format!("GOAL-{goal_seq:03}"));
            }
        }
        let g_body = serde_json::to_string(graph).map_err(|e| {
            OrchestratorError::new(
                ErrorCode::InternalError,
                format!("serialize migrated graph: {e}"),
            )
        })?;
        tx.execute(
            "INSERT INTO project_graphs (project, body, updated_at) VALUES (?1, ?2, ?3) \
             ON CONFLICT(project) DO UPDATE SET body = excluded.body, updated_at = excluded.updated_at",
            params![graph.project, g_body, graph.updated_at],
        )
        .map_err(|e| db_err("migrate update project_graph", e))?;
    }

    // 3. Migrate all tasks with monotonic TASK-NNN, legacy_id, REQ-000, locked_done, and backfill task_evidence.
    let mut task_seq: u64 = 0;
    for mut task in all_tasks {
        task_seq += 1;
        if task.legacy_id.is_none() {
            task.legacy_id = Some(task.id.clone());
        }
        if task.display_code.is_none() {
            task.display_code = Some(format!("TASK-{task_seq:03}"));
        }
        if task.requirement_id.is_none() {
            task.requirement_id = Some(LEGACY_REQUIREMENT_ID.into());
        }
        let is_locked = task.status == Status::Done && task.acknowledged;
        task.locked_done = is_locked;
        if task.workflow_stage.is_none() {
            task.workflow_stage = Some(match task.status {
                Status::Queued => TaskWorkflowStage::Queued,
                Status::Running => TaskWorkflowStage::Running,
                Status::Waiting => TaskWorkflowStage::Running,
                Status::Paused => TaskWorkflowStage::Paused,
                Status::Failed => TaskWorkflowStage::Failed,
                Status::Done => {
                    if is_locked {
                        TaskWorkflowStage::LockedDone
                    } else {
                        TaskWorkflowStage::WaitingHumanAcceptance
                    }
                }
            });
        }
        let t_body = serde_json::to_string(&task).map_err(|e| {
            OrchestratorError::new(
                ErrorCode::InternalError,
                format!("serialize migrated task: {e}"),
            )
        })?;
        tx.execute(
            "UPDATE tasks SET body = ?2, display_code = ?3, legacy_id = ?4, requirement_id = ?5, locked_done = ?6 WHERE id = ?1",
            params![
                task.id,
                t_body,
                task.display_code,
                task.legacy_id,
                task.requirement_id,
                i64::from(task.locked_done),
            ],
        )
        .map_err(|e| db_err("migrate update task", e))?;

        // Backfill reports into append-only task_evidence table.
        let mut hist = task.reports.clone();
        if hist.is_empty()
            && let Some(r) = task.report.clone()
        {
            hist.push(r);
        }
        for (idx, rep) in hist.into_iter().enumerate() {
            let ev = TaskEvidence {
                id: format!("ev-mig-{}-{idx}", task.id),
                task_id: task.id.clone(),
                project: task.project.clone(),
                kind: "report".into(),
                summary: rep.text,
                exit_code: None,
                commands: Vec::new(),
                evidence: rep.evidence.unwrap_or_default(),
                created_at: rep.at,
            };
            let ev_body = serde_json::to_string(&ev).map_err(|e| {
                OrchestratorError::new(
                    ErrorCode::InternalError,
                    format!("serialize migrated evidence: {e}"),
                )
            })?;
            tx.execute(
                "INSERT OR IGNORE INTO task_evidence (id, task_id, project, kind, exit_code, created_at, body) \
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                params![ev.id, ev.task_id, ev.project, ev.kind, ev.exit_code, ev.created_at, ev_body],
            )
            .map_err(|e| db_err("migrate insert task_evidence", e))?;
        }
    }

    // 4. Mirror per-project console_managers into owner_sessions.
    let mut managers: Vec<(String, String, String, i64)> = Vec::new();
    {
        let mut stmt = tx
            .prepare("SELECT scope, session_id, cwd, updated_at FROM console_managers")
            .map_err(|e| db_err("migrate read console_managers", e))?;
        let rows = stmt
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))
            .map_err(|e| db_err("migrate query console_managers", e))?;
        for r in rows {
            managers.push(r.map_err(|e| db_err("migrate read manager row", e))?);
        }
    }
    for (scope, session_id, cwd, updated_at) in managers {
        if scope != "global" {
            let proj = scope.strip_prefix("project:").unwrap_or(&scope);
            let owner = OwnerSessionRecord {
                project: proj.to_string(),
                session_id,
                cwd,
                rollover_count: 0,
                context_tokens: 0,
                in_flight_subagents: 0,
                last_fingerprint: None,
                rollover_brief_path: None,
                updated_at,
            };
            let o_body = serde_json::to_string(&owner).map_err(|e| {
                OrchestratorError::new(
                    ErrorCode::InternalError,
                    format!("serialize owner_session: {e}"),
                )
            })?;
            tx.execute(
                "INSERT OR IGNORE INTO owner_sessions (project, session_id, cwd, rollover_count, updated_at, body) \
                 VALUES (?1, ?2, ?3, 0, ?4, ?5)",
                params![owner.project, owner.session_id, owner.cwd, owner.updated_at, o_body],
            )
            .map_err(|e| db_err("migrate insert owner_session", e))?;
        }
    }

    // 5. Persist monotonic counters & bump schema_version to 3.
    for (k, v) in [
        ("display_seq_req", "0".to_string()),
        ("display_seq_goal", goal_seq.to_string()),
        ("display_seq_task", task_seq.to_string()),
        (SCHEMA_VERSION_KEY, SCHEMA_VERSION_V3.to_string()),
    ] {
        tx.execute(
            "INSERT INTO meta (key, value) VALUES (?1, ?2) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            params![k, v],
        )
        .map_err(|e| db_err("migrate update meta", e))?;
    }

    Ok(())
}

fn create_state_dir(path: &Path) -> Result<()> {
    let mut builder = DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    builder.mode(0o700);
    builder.create(path).map_err(|e| {
        OrchestratorError::new(
            ErrorCode::InternalError,
            format!("failed to create state dir {}: {e}", path.display()),
        )
    })
}

fn db_err(action: &str, err: rusqlite::Error) -> OrchestratorError {
    OrchestratorError::new(
        ErrorCode::InternalError,
        format!("sqlite {action} failed: {err}"),
    )
}

fn decode_dispatch_bundle(
    id: String,
    session_id: Option<String>,
    text_hash: Option<String>,
    raw: String,
    created_at: i64,
) -> Result<DispatchBundle> {
    let attachments: Vec<TaskAttachment> = serde_json::from_str(&raw).map_err(|e| {
        OrchestratorError::new(
            ErrorCode::InternalError,
            format!("corrupt dispatch bundle attachments: {e}"),
        )
    })?;
    Ok(DispatchBundle {
        id,
        session_id,
        text_hash: text_hash.unwrap_or_default(),
        attachments,
        created_at,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::{RunMode, Status};
    use tempfile::TempDir;

    fn sample_task(id: &str) -> TaskRecord {
        let now = now_ms();
        TaskRecord {
            id: id.into(),
            title: "测试任务".into(),
            content: "做一件事".into(),
            attachments: Vec::new(),
            status: Status::Queued,
            project: "/tmp/proj".into(),
            directory: "/tmp/proj".into(),
            run_mode: RunMode::Cwd,
            worktree_branch: None,
            worktree_path: None,
            global_session_id: None,
            project_session_id: None,
            exec_session_id: None,
            phase: crate::models::TaskPhase::Dev,
            test_session_id: None,
            test_model: None,
            test_round: 0,
            test_nudge_count: 0,
            skip_test: false,
            pending_acceptance_feedback: None,
            source: None,
            goal_id: None,
            batch: None,
            depends_on: Vec::new(),
            pause_reason: None,
            model: None,
            escalation_index: 0,
            model_history: Vec::new(),
            needs_review: false,
            acknowledged: false,
            auto_retries: 0,
            questions: vec![],
            report: None,
            reports: Vec::new(),
            created_at: now,
            updated_at: now,
            ..Default::default()
        }
    }

    #[test]
    fn wipes_legacy_docs_table_cleanly_on_v2_open() {
        let dir = TempDir::new().unwrap();
        let db = dir.path().join(DB_FILE);
        {
            let conn = Connection::open(&db).unwrap();
            conn.execute_batch(
                "CREATE TABLE docs (kind TEXT PRIMARY KEY, body TEXT NOT NULL) STRICT;\
                 INSERT INTO docs VALUES ('tasks', '[{\"id\":\"old\"}]');",
            )
            .unwrap();
        }
        let store = Store::open(dir.path()).unwrap();
        assert!(store.list_tasks().unwrap().is_empty());
        // Re-opening keeps v2 data intact.
        store.upsert_task(&sample_task("t1")).unwrap();
        drop(store);
        let store2 = Store::open(dir.path()).unwrap();
        assert_eq!(store2.list_tasks().unwrap().len(), 1);
    }

    #[test]
    fn crud_tasks_managers_sidebar_turns_and_triggers() {
        let dir = TempDir::new().unwrap();
        let store = Store::open(dir.path()).unwrap();
        let t = sample_task("t-1");
        store.upsert_task(&t).unwrap();
        let updated = store
            .mutate_task("t-1", |rec| {
                rec.status = Status::Running;
                Ok(())
            })
            .unwrap();
        assert_eq!(updated.status, Status::Running);
        assert!(store.delete_task("t-1").unwrap());
        assert!(store.get_task("t-1").unwrap().is_none());

        store
            .save_manager(
                "global",
                &ManagerEntry {
                    session_id: "sg".into(),
                    cwd: "/tmp/c".into(),
                    preset: "task-console-global".into(),
                    created_at: 1,
                    updated_at: 2,
                },
            )
            .unwrap();
        let console = store.load_console().unwrap();
        assert_eq!(console.global.unwrap().session_id, "sg");

        let sd = SidebarDoneState {
            shown: vec!["s1".into()],
            unread: vec!["s1".into(), "s2".into()],
        };
        store.save_sidebar_done(&sd).unwrap();
        assert_eq!(store.load_sidebar_done().unwrap(), sd);

        store.track_turn("s-a").unwrap();
        assert_eq!(store.list_active_turns().unwrap(), vec!["s-a"]);
        store.drop_turn("s-a").unwrap();
        assert!(store.list_active_turns().unwrap().is_empty());

        assert!(store.mark_trigger_seen("fp1").unwrap());
        assert!(!store.mark_trigger_seen("fp1").unwrap());
        store.checkpoint_truncate();
    }

    #[test]
    fn dispatch_bundles_take_by_id_match_window_and_find_without_consuming() {
        let dir = TempDir::new().unwrap();
        let store = Store::open(dir.path()).unwrap();
        let file = TaskAttachment::File {
            attachment: crate::models::FileAttachmentRef {
                attachment_id: format!("sha256:{}", "b".repeat(64)),
                name: "demo.mp4".into(),
                bytes: 52_428_800,
            },
            added_at: 200,
        };
        let bundle = |id: &str, sid: &str, hash: &str, created: i64| DispatchBundle {
            id: id.into(),
            session_id: Some(sid.into()),
            text_hash: hash.into(),
            attachments: vec![file.clone()],
            created_at: created,
        };
        store
            .insert_dispatch_bundle(&bundle("dsp-1", "sg", "hash-a", 1_000))
            .unwrap();
        store
            .insert_dispatch_bundle(&bundle("dsp-2", "sg", "hash-a", 2_000))
            .unwrap();
        store
            .insert_dispatch_bundle(&bundle("dsp-3", "sg-other", "hash-b", 3_000))
            .unwrap();

        assert!(store.take_dispatch_bundle("missing").unwrap().is_none());
        let taken = store.take_dispatch_bundle("dsp-3").unwrap().unwrap();
        assert_eq!(taken.attachments.len(), 1);
        assert!(store.take_dispatch_bundle("dsp-3").unwrap().is_none());

        let matched = store
            .take_matching_dispatch_bundle("sg", "hash-a", 1_500)
            .unwrap()
            .unwrap();
        assert_eq!(matched.id, "dsp-2");
        assert!(
            store
                .take_matching_dispatch_bundle("sg", "hash-a", 1_500)
                .unwrap()
                .is_none()
        );
        let stale = store
            .find_matching_dispatch_bundle("sg", "hash-a")
            .unwrap()
            .unwrap();
        assert_eq!(stale.id, "dsp-1");
        assert!(store.take_dispatch_bundle("dsp-1").unwrap().is_some());
        assert!(
            store
                .find_matching_dispatch_bundle("sg", "hash-a")
                .unwrap()
                .is_none()
        );
    }
}
