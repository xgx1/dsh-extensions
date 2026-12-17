//! Clean greenfield SQLite WAL store for dsh-task-manager v0.8.
//!
//! Tables (all STRICT):
//! - `meta(key, value)` — tracks schema_version = "2"
//! - `tasks(id, project, status, updated_at, body)` — canonical task records
//! - `console_managers(scope, session_id, cwd, preset, created_at, updated_at)`
//! - `sidebar_done(session_id, shown, unread)`
//! - `active_turns(session_id, started_at)`
//! - `processed_triggers(fingerprint, processed_at)`
//!
//! When opening a legacy v0.7 database (missing schema_version=2), legacy tables
//! (`docs`) are dropped cleanly so old tasks are wiped per ADR-0017.

use crate::models::{
    AutoDecision, ConsoleState, ErrorCode, ManagerEntry, ModelRoutingConfig, OrchestratorError,
    ProjectGraph, Result, SidebarDoneState, TaskRecord, now_ms,
};
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use std::collections::BTreeMap;
use std::fs::{self, DirBuilder};
#[cfg(unix)]
use std::os::unix::fs::DirBuilderExt;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard};

const DB_FILE: &str = "task-manager.db";
const SCHEMA_VERSION_KEY: &str = "schema_version";
const MODEL_ROUTING_KEY: &str = "model_routing";
const SCHEMA_VERSION_V2: &str = "2";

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
CREATE TABLE IF NOT EXISTS decisions (
  id TEXT PRIMARY KEY,
  at INTEGER NOT NULL,
  project TEXT,
  task_id TEXT,
  gate_id TEXT,
  action TEXT NOT NULL,
  source TEXT NOT NULL,
  body TEXT NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS idx_decisions_at ON decisions(at DESC);
CREATE INDEX IF NOT EXISTS idx_decisions_task ON decisions(task_id);
";

pub struct Store {
    state_dir: PathBuf,
    conn: Mutex<Connection>,
}

impl Store {
    pub fn open(state_dir: impl AsRef<Path>) -> Result<Self> {
        let raw_dir = state_dir.as_ref();
        create_state_dir(raw_dir)?;
        let canonical_dir = fs::canonicalize(raw_dir).map_err(|e| {
            OrchestratorError::new(
                ErrorCode::InternalError,
                format!("failed to canonicalize state dir {}: {e}", raw_dir.display()),
            )
        })?;
        let db_path = canonical_dir.join(DB_FILE);
        let mut conn = Connection::open(&db_path).map_err(|e| {
            OrchestratorError::new(
                ErrorCode::InternalError,
                format!("failed to open database {}: {e}", db_path.display()),
            )
        })?;
        conn.execute_batch(PRAGMAS).map_err(|e| db_err("apply pragmas", e))?;
        init_v2_schema(&mut conn)?;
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
            .query_row("SELECT body FROM tasks WHERE id = ?1", params![task_id], |r| r.get(0))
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
        let body = serde_json::to_string(task).map_err(|e| {
            OrchestratorError::new(ErrorCode::InternalError, format!("serialize task: {e}"))
        })?;
        let mut conn = self.lock_conn();
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|e| db_err("begin upsert_task", e))?;
        tx.execute(
            "INSERT INTO tasks (id, project, status, updated_at, body) VALUES (?1, ?2, ?3, ?4, ?5) \
             ON CONFLICT(id) DO UPDATE SET project = excluded.project, status = excluded.status, \
             updated_at = excluded.updated_at, body = excluded.body",
            params![task.id, task.project, task.status.as_str(), task.updated_at, body],
        )
        .map_err(|e| db_err("upsert_task", e))?;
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
            .query_row("SELECT body FROM tasks WHERE id = ?1", params![task_id], |r| r.get(0))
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
        f(&mut task)?;
        task.updated_at = now_ms();
        let body = serde_json::to_string(&task).map_err(|e| {
            OrchestratorError::new(ErrorCode::InternalError, format!("serialize task: {e}"))
        })?;
        tx.execute(
            "UPDATE tasks SET project = ?2, status = ?3, updated_at = ?4, body = ?5 WHERE id = ?1",
            params![task.id, task.project, task.status.as_str(), task.updated_at, body],
        )
        .map_err(|e| db_err("update mutate_task", e))?;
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
                Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?, r.get::<_, i64>(2)?))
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
        tx.commit().map_err(|e| db_err("commit save_sidebar_done", e))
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
        conn.execute("DELETE FROM active_turns WHERE session_id = ?1", params![session_id])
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
                    OrchestratorError::new(ErrorCode::InternalError, format!("corrupt graph row: {e}"))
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
        conn.execute("DELETE FROM project_graphs WHERE project = ?1", params![project])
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
                OrchestratorError::new(ErrorCode::InternalError, format!("corrupt model_routing: {e}"))
            }),
            None => Ok(ModelRoutingConfig::default()),
        }
    }

    pub fn save_routing(&self, cfg: &ModelRoutingConfig) -> Result<()> {
        let body = serde_json::to_string(cfg).map_err(|e| {
            OrchestratorError::new(ErrorCode::InternalError, format!("serialize model_routing: {e}"))
        })?;
        let conn = self.lock_conn();
        conn.execute(
            "INSERT INTO meta (key, value) VALUES (?1, ?2) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            params![MODEL_ROUTING_KEY, body],
        )
        .map_err(|e| db_err("save_routing", e))?;
        Ok(())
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

    // --- Auto Decision Audit (append-only, never blocks task flow) ---

    pub fn append_decision(&self, decision: &AutoDecision) -> Result<()> {
        let body = serde_json::to_string(decision).map_err(|e| {
            OrchestratorError::new(ErrorCode::InternalError, format!("serialize decision: {e}"))
        })?;
        let conn = self.lock_conn();
        conn.execute(
            "INSERT OR REPLACE INTO decisions (id, at, project, task_id, gate_id, action, source, body) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
            params![
                decision.id,
                decision.at,
                decision.project,
                decision.task_id,
                decision.gate_id,
                decision.action,
                decision.source,
                body,
            ],
        )
        .map_err(|e| db_err("append_decision", e))?;
        Ok(())
    }

    /// 最近 `limit` 条审计记录（按时间倒序）。
    pub fn list_decisions(&self, limit: usize) -> Result<Vec<AutoDecision>> {
        let conn = self.lock_conn();
        let mut stmt = conn
            .prepare("SELECT body FROM decisions ORDER BY at DESC, id DESC LIMIT ?1")
            .map_err(|e| db_err("prepare list_decisions", e))?;
        let rows = stmt
            .query_map(params![limit as i64], |r| r.get::<_, String>(0))
            .map_err(|e| db_err("list_decisions", e))?;
        let mut out = Vec::new();
        for row in rows {
            let body = row.map_err(|e| db_err("list_decisions row", e))?;
            if let Ok(decision) = serde_json::from_str::<AutoDecision>(&body) {
                out.push(decision);
            }
        }
        Ok(out)
    }

    pub fn list_decisions_for_task(&self, task_id: &str, limit: usize) -> Result<Vec<AutoDecision>> {
        let conn = self.lock_conn();
        let mut stmt = conn
            .prepare("SELECT body FROM decisions WHERE task_id = ?1 ORDER BY at DESC, id DESC LIMIT ?2")
            .map_err(|e| db_err("prepare list_decisions_for_task", e))?;
        let rows = stmt
            .query_map(params![task_id, limit as i64], |r| r.get::<_, String>(0))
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
}

fn init_v2_schema(conn: &mut Connection) -> Result<()> {
    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(|e| db_err("begin schema init", e))?;
    let has_meta: bool = tx
        .query_row(
            "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'meta'",
            [],
            |_| Ok(true),
        )
        .optional()
        .map_err(|e| db_err("check meta table", e))?
        .unwrap_or(false);
    let version: Option<String> = if has_meta {
        tx.query_row(
            "SELECT value FROM meta WHERE key = ?1",
            params![SCHEMA_VERSION_KEY],
            |r| r.get(0),
        )
        .optional()
        .map_err(|e| db_err("read schema_version", e))?
    } else {
        None
    };
    if version.as_deref() != Some(SCHEMA_VERSION_V2) {
        // Wipe legacy v0.7 docs table and any stale tables per ADR-0017.
        tx.execute_batch(
            "DROP TABLE IF EXISTS docs;\
             DROP TABLE IF EXISTS tasks;\
             DROP TABLE IF EXISTS console_managers;\
             DROP TABLE IF EXISTS sidebar_done;\
             DROP TABLE IF EXISTS active_turns;\
             DROP TABLE IF EXISTS processed_triggers;\
             DROP TABLE IF EXISTS project_graphs;\
             DROP TABLE IF EXISTS decisions;\
             DROP TABLE IF EXISTS meta;",
        )
        .map_err(|e| db_err("drop legacy schema", e))?;
        tx.execute_batch(DDL_V2).map_err(|e| db_err("create v2 schema", e))?;
        tx.execute(
            "INSERT INTO meta (key, value) VALUES (?1, ?2)",
            params![SCHEMA_VERSION_KEY, SCHEMA_VERSION_V2],
        )
        .map_err(|e| db_err("write schema_version", e))?;
    } else {
        tx.execute_batch(DDL_V2).map_err(|e| db_err("ensure v2 schema", e))?;
    }
    tx.commit().map_err(|e| db_err("commit schema init", e))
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
    OrchestratorError::new(ErrorCode::InternalError, format!("sqlite {action} failed: {err}"))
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
            needs_attention: false,
            attention_reason: None,
            risk_notes: Vec::new(),
            assumptions: Vec::new(),
            next_retry_at: None,
            retry_budget_used: 0,
            questions: vec![],
            report: None,
            reports: Vec::new(),
            created_at: now,
            updated_at: now,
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
}
