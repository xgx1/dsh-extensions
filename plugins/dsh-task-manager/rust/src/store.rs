use crate::models::{
    CaptainRegistryData, CaptainSummary, ConsoleState, ErrorCode,
    OrchestratorError, Result, TaskRecord, TaskSettings, normalize_captain_entry,
    normalize_console_state, normalize_settings, normalize_task, now_ms,
};
use rusqlite::{Connection, OptionalExtension, Transaction, TransactionBehavior, params};
use serde_json::Value;
use std::collections::{BTreeMap, HashMap};
use std::fs::{self, DirBuilder};
#[cfg(unix)]
use std::os::unix::fs::DirBuilderExt;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard};

const DB_FILE: &str = "task-manager.db";
const LEGACY_IMPORT_KEY: &str = "legacy-import";
const LEGACY_DOCS: [(&str, &str); 4] = [
    ("tasks", "tasks.json"),
    ("captains", "captains.json"),
    ("console", "console.json"),
    ("settings", "settings.json"),
];

const PRAGMAS: &str = "\
PRAGMA journal_mode = WAL;
PRAGMA busy_timeout = 5000;
PRAGMA synchronous = NORMAL;
";

const DDL: &str = "\
CREATE TABLE IF NOT EXISTS docs (kind TEXT PRIMARY KEY, body TEXT NOT NULL) STRICT;
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
";

pub struct Store {
    state_dir: PathBuf,
    #[cfg(test)]
    db_path: PathBuf,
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
        conn.execute_batch(DDL).map_err(|e| db_err("initialize schema", e))?;
        import_legacy(&mut conn, &canonical_dir)?;
        Ok(Self {
            state_dir: canonical_dir,
            #[cfg(test)]
            db_path,
            conn: Mutex::new(conn),
        })
    }

    pub fn state_dir(&self) -> &Path {
        &self.state_dir
    }

    #[cfg(test)]
    pub(crate) fn db_path(&self) -> &Path {
        &self.db_path
    }

    fn checkpoint(&self) {
        if let Ok(conn) = self.conn.lock() {
            let _ = conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);");
        }
    }

    pub(crate) fn load_tasks(&self) -> Result<Vec<TaskRecord>> {
        let raw = self.read_doc("tasks")?;
        parse_tasks_doc(raw.as_deref())
    }

    pub(crate) fn mutate_tasks<R, F>(&self, f: F) -> Result<R>
    where
        F: FnOnce(&mut Vec<TaskRecord>) -> Result<R>,
    {
        self.mutate_doc("tasks", parse_tasks_doc, f)
    }

    pub(crate) fn load_captains(&self) -> Result<CaptainRegistryData> {
        let raw = self.read_doc("captains")?;
        parse_captains_doc(raw.as_deref())
    }

    pub(crate) fn mutate_captains<R, F>(&self, f: F) -> Result<R>
    where
        F: FnOnce(&mut CaptainRegistryData) -> Result<R>,
    {
        self.mutate_doc("captains", parse_captains_doc, f)
    }

    pub(crate) fn load_console(&self) -> Result<ConsoleState> {
        let raw = self.read_doc("console")?;
        parse_console_doc(raw.as_deref())
    }

    pub(crate) fn mutate_console<R, F>(&self, f: F) -> Result<R>
    where
        F: FnOnce(&mut ConsoleState) -> Result<R>,
    {
        self.mutate_doc("console", parse_console_doc, f)
    }

    pub(crate) fn load_settings(&self) -> Result<TaskSettings> {
        let raw = self.read_doc("settings")?;
        parse_settings_doc(raw.as_deref())
    }

    pub(crate) fn save_settings(&self, settings: &TaskSettings) -> Result<TaskSettings> {
        let normalized = canonicalize_settings(settings)?;
        with_blocking(|| {
            let mut conn = self.lock_conn()?;
            let tx = conn
                .transaction_with_behavior(TransactionBehavior::Immediate)
                .map_err(|e| db_err("begin immediate transaction", e))?;
            write_doc_tx(&tx, "settings", &normalized)?;
            tx.commit().map_err(|e| db_err("commit settings", e))?;
            Ok(normalized)
        })
    }

    #[cfg(test)]
    pub(crate) fn mutate_settings<R, F>(&self, f: F) -> Result<R>
    where
        F: FnOnce(&mut TaskSettings) -> Result<R>,
    {
        with_blocking(|| {
            let mut conn = self.lock_conn()?;
            let tx = conn
                .transaction_with_behavior(TransactionBehavior::Immediate)
                .map_err(|e| db_err("begin immediate transaction", e))?;
            let raw = read_doc_tx(&tx, "settings")?;
            let mut state = parse_settings_doc(raw.as_deref())?;
            let out = f(&mut state)?;
            let normalized = canonicalize_settings(&state)?;
            write_doc_tx(&tx, "settings", &normalized)?;
            tx.commit().map_err(|e| db_err("commit settings", e))?;
            Ok(out)
        })
    }

    fn read_doc(&self, kind: &str) -> Result<Option<String>> {
        with_blocking(|| {
            let conn = self.lock_conn()?;
            read_doc_conn(&conn, kind)
        })
    }

    fn lock_conn(&self) -> Result<MutexGuard<'_, Connection>> {
        self.conn.lock().map_err(|_| {
            OrchestratorError::new(ErrorCode::InternalError, "store database mutex poisoned")
        })
    }

    fn mutate_doc<T, R, P, F>(&self, kind: &str, parse: P, f: F) -> Result<R>
    where
        T: serde::Serialize,
        P: FnOnce(Option<&str>) -> Result<T>,
        F: FnOnce(&mut T) -> Result<R>,
    {
        with_blocking(|| {
            let mut conn = self.lock_conn()?;
            let tx = conn
                .transaction_with_behavior(TransactionBehavior::Immediate)
                .map_err(|e| db_err("begin immediate transaction", e))?;
            let raw = read_doc_tx(&tx, kind)?;
            let mut state = parse(raw.as_deref())?;
            let out = f(&mut state)?;
            write_doc_tx(&tx, kind, &state)?;
            tx.commit().map_err(|e| db_err("commit transaction", e))?;
            Ok(out)
        })
    }
}

impl Drop for Store {
    fn drop(&mut self) {
        self.checkpoint();
    }
}

pub(crate) fn summarize_captains(
    captains: &CaptainRegistryData,
    tasks: &[TaskRecord],
) -> Vec<CaptainSummary> {
    let mut counts: HashMap<&str, usize> = HashMap::new();
    for task in tasks {
        if let Some(cat) = task.category.as_deref() {
            *counts.entry(cat).or_insert(0) += 1;
        }
    }
    // CaptainRegistryData is a BTreeMap, so iteration is already sorted by category.
    captains
        .iter()
        .map(|(category, rec)| CaptainSummary {
            category: category.clone(),
            charter: rec.charter.clone(),
            session_id: rec.session_id.clone(),
            created_at: rec.created_at,
            last_dispatch_at: rec.last_dispatch_at,
            task_count: counts.get(category.as_str()).copied().unwrap_or(0),
        })
        .collect()
}

fn create_state_dir(dir: &Path) -> Result<()> {
    let mut builder = DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    builder.mode(0o700);
    builder.create(dir).map_err(|e| {
        OrchestratorError::new(
            ErrorCode::InternalError,
            format!("failed to create state dir {}: {e}", dir.display()),
        )
    })
}

fn import_legacy(conn: &mut Connection, state_dir: &Path) -> Result<()> {
    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(|e| db_err("begin legacy import transaction", e))?;
    let already_imported: Option<String> = tx
        .query_row(
            "SELECT value FROM meta WHERE key = ?1",
            params![LEGACY_IMPORT_KEY],
            |row| row.get(0),
        )
        .optional()
        .map_err(|e| db_err("query legacy-import marker", e))?;
    if already_imported.is_some() {
        tx.commit().map_err(|e| db_err("commit legacy import check", e))?;
        return Ok(());
    }
    for (kind, file_name) in LEGACY_DOCS {
        let file_path = state_dir.join(file_name);
        let Ok(body) = fs::read_to_string(&file_path) else {
            continue;
        };
        if body.trim().is_empty() {
            continue;
        }
        if serde_json::from_str::<Value>(&body).is_err() {
            continue;
        }
        tx.execute(
            "INSERT OR IGNORE INTO docs (kind, body) VALUES (?1, ?2)",
            params![kind, body],
        )
        .map_err(|e| db_err("insert legacy doc", e))?;
    }
    tx.execute(
        "INSERT OR REPLACE INTO meta (key, value) VALUES (?1, ?2)",
        params![LEGACY_IMPORT_KEY, now_ms().to_string()],
    )
    .map_err(|e| db_err("write legacy-import marker", e))?;
    tx.commit().map_err(|e| db_err("commit legacy import", e))?;
    Ok(())
}

fn read_doc_conn(conn: &Connection, kind: &str) -> Result<Option<String>> {
    conn.query_row(
        "SELECT body FROM docs WHERE kind = ?1",
        params![kind],
        |row| row.get(0),
    )
    .optional()
    .map_err(|e| db_err("read doc", e))
}

fn read_doc_tx(tx: &Transaction<'_>, kind: &str) -> Result<Option<String>> {
    tx.query_row(
        "SELECT body FROM docs WHERE kind = ?1",
        params![kind],
        |row| row.get(0),
    )
    .optional()
    .map_err(|e| db_err("read doc", e))
}

/// Offload blocking SQLite work off Tokio's multi-threaded async worker pool.
fn with_blocking<R>(f: impl FnOnce() -> R) -> R {
    if tokio::runtime::Handle::try_current()
        .is_ok_and(|h| h.runtime_flavor() == tokio::runtime::RuntimeFlavor::MultiThread)
    {
        tokio::task::block_in_place(f)
    } else {
        f()
    }
}

fn write_doc_tx<T: serde::Serialize>(tx: &Transaction<'_>, kind: &str, value: &T) -> Result<()> {
    let body = serde_json::to_string(value).map_err(|e| {
        OrchestratorError::new(
            ErrorCode::InternalError,
            format!("failed to serialize docs.{kind}: {e}"),
        )
    })?;
    tx.execute(
        "INSERT OR REPLACE INTO docs (kind, body) VALUES (?1, ?2)",
        params![kind, body],
    )
    .map_err(|e| db_err("write doc", e))?;
    Ok(())
}

fn parse_json_value(kind: &str, raw: &str) -> Result<Value> {
    serde_json::from_str::<Value>(raw).map_err(|e| {
        OrchestratorError::new(
            ErrorCode::InternalError,
            format!("corrupt JSON in docs.{kind}: {e}"),
        )
    })
}

fn parse_tasks_doc(raw: Option<&str>) -> Result<Vec<TaskRecord>> {
    let Some(body) = raw else {
        return Ok(Vec::new());
    };
    let val = parse_json_value("tasks", body)?;
    let arr = val.as_array().ok_or_else(|| {
        OrchestratorError::new(
            ErrorCode::InternalError,
            "corrupt docs.tasks: expected JSON array",
        )
    })?;
    Ok(arr.iter().filter_map(normalize_task).collect())
}

fn parse_captains_doc(raw: Option<&str>) -> Result<CaptainRegistryData> {
    let Some(body) = raw else {
        return Ok(BTreeMap::new());
    };
    let val = parse_json_value("captains", body)?;
    let obj = val.as_object().ok_or_else(|| {
        OrchestratorError::new(
            ErrorCode::InternalError,
            "corrupt docs.captains: expected JSON object",
        )
    })?;
    let mut out: CaptainRegistryData = BTreeMap::new();
    for (category, entry) in obj {
        if category == "__proto__" || category == "constructor" || category == "prototype" {
            continue;
        }
        if let Some(rec) = normalize_captain_entry(entry) {
            out.insert(category.clone(), rec);
        }
    }
    Ok(out)
}

fn parse_console_doc(raw: Option<&str>) -> Result<ConsoleState> {
    let Some(body) = raw else {
        return Ok(ConsoleState::default());
    };
    let val = parse_json_value("console", body)?;
    if !val.is_object() {
        return Err(OrchestratorError::new(
            ErrorCode::InternalError,
            "corrupt docs.console: expected JSON object",
        ));
    }
    Ok(normalize_console_state(&val))
}

fn parse_settings_doc(raw: Option<&str>) -> Result<TaskSettings> {
    let Some(body) = raw else {
        return Ok(TaskSettings::default());
    };
    let val = parse_json_value("settings", body)?;
    if !val.is_object() {
        return Err(OrchestratorError::new(
            ErrorCode::InternalError,
            "corrupt docs.settings: expected JSON object",
        ));
    }
    Ok(normalize_settings(&val))
}

fn canonicalize_settings(settings: &TaskSettings) -> Result<TaskSettings> {
    let val = serde_json::to_value(settings).map_err(|e| {
        OrchestratorError::new(
            ErrorCode::InternalError,
            format!("failed to normalize settings: {e}"),
        )
    })?;
    Ok(normalize_settings(&val))
}

fn db_err(op: &str, err: rusqlite::Error) -> OrchestratorError {
    OrchestratorError::new(ErrorCode::InternalError, format!("sqlite {op} failed: {err}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::{CaptainRecord, ConsoleManagerRecord, RunMode, Status, TaskSituation};
    use std::sync::Arc;
    use std::thread;
    use tempfile::TempDir;

    fn assert_send_sync<T: Send + Sync>() {}

    fn sample_task(id: &str, category: Option<&str>) -> TaskRecord {
        TaskRecord {
            id: id.to_string(),
            title: format!("task-{id}"),
            content: String::new(),
            status: Status::NotStarted,
            run_mode: RunMode::Cwd,
            directory: "/tmp".to_string(),
            situation: None,
            worktree_branch: None,
            merge_commit: None,
            merge_error: None,
            auto_retries: None,
            conversations: None,
            category: category.map(ToString::to_string),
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
            created_at: 1,
            updated_at: 1,
            extra: BTreeMap::new(),
        }
    }

    #[test]
    fn store_is_send_sync_and_opens_wal_with_0700_dir() {
        assert_send_sync::<Store>();
        let tmp = TempDir::new().unwrap();
        let nested = tmp.path().join("state");
        let store = Store::open(&nested).unwrap();
        assert_eq!(store.state_dir(), fs::canonicalize(&nested).unwrap());
        assert_eq!(store.db_path(), store.state_dir().join("task-manager.db"));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(store.state_dir()).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o700);
        }
        let journal_mode: String = {
            let conn = store.conn.lock().unwrap();
            conn.query_row("PRAGMA journal_mode", [], |r| r.get(0)).unwrap()
        };
        assert_eq!(journal_mode.to_ascii_lowercase(), "wal");
        store.checkpoint();
    }

    #[test]
    fn legacy_import_is_idempotent_skips_corrupt_and_preserves_disk_files() {
        let tmp = TempDir::new().unwrap();
        let tasks_json = serde_json::to_string(&vec![sample_task("legacy-1", Some("ops"))]).unwrap();
        fs::write(tmp.path().join("tasks.json"), &tasks_json).unwrap();
        fs::write(tmp.path().join("captains.json"), "{not valid json").unwrap();
        fs::write(tmp.path().join("console.json"), "   ").unwrap();
        fs::write(
            tmp.path().join("settings.json"),
            r#"{"allowedModels":["p/m"],"situationModels":{"simple":"p/m"}}"#, 
        )
        .unwrap();

        let store = Store::open(tmp.path()).unwrap();
        let tasks = store.load_tasks().unwrap();
        assert_eq!(tasks.len(), 1);
        assert_eq!(tasks[0].id, "legacy-1");
        // Corrupt captains.json was skipped instead of poisoning docs.
        assert!(store.load_captains().unwrap().is_empty());
        assert!(store.load_console().unwrap().global.is_none());
        assert_eq!(store.load_settings().unwrap().allowed_models, vec!["p/m"]);

        // Mutate DB and reopen: legacy files must neither be overwritten nor re-imported.
        store
            .mutate_tasks(|list| {
                list[0].title = "updated".to_string();
                Ok(())
            })
            .unwrap();
        assert_eq!(fs::read_to_string(tmp.path().join("tasks.json")).unwrap(), tasks_json);
        drop(store);

        let reopened = Store::open(tmp.path()).unwrap();
        assert_eq!(reopened.load_tasks().unwrap()[0].title, "updated");
    }

    #[test]
    fn corrupt_db_json_returns_internal_error_and_refuses_overwrite() {
        let tmp = TempDir::new().unwrap();
        let store = Store::open(tmp.path()).unwrap();
        {
            let conn = store.conn.lock().unwrap();
            conn.execute(
                "INSERT OR REPLACE INTO docs (kind, body) VALUES ('tasks', '{corrupt')",
                [],
            )
            .unwrap();
        }
        let load_err = store.load_tasks().unwrap_err();
        assert_eq!(load_err.code, ErrorCode::InternalError);

        let mut called = false;
        let mutate_err = store
            .mutate_tasks(|tasks| {
                called = true;
                tasks.push(sample_task("new", None));
                Ok(())
            })
            .unwrap_err();
        assert_eq!(mutate_err.code, ErrorCode::InternalError);
        assert!(!called);

        // Verify the corrupt payload was NOT silently overwritten.
        let raw: String = {
            let conn = store.conn.lock().unwrap();
            conn.query_row("SELECT body FROM docs WHERE kind = 'tasks'", [], |r| r.get(0))
                .unwrap()
        };
        assert_eq!(raw, "{corrupt");
    }

    #[test]
    fn failed_mutation_rolls_back_transaction() {
        let tmp = TempDir::new().unwrap();
        let store = Store::open(tmp.path()).unwrap();
        store
            .mutate_tasks(|list| {
                list.push(sample_task("t1", None));
                Ok(())
            })
            .unwrap();
        let err = store
            .mutate_tasks(|list| {
                list[0].title = "should-not-persist".to_string();
                Err::<(), _>(OrchestratorError::new(ErrorCode::InvalidInput, "abort"))
            })
            .unwrap_err();
        assert_eq!(err.code, ErrorCode::InvalidInput);
        assert_eq!(store.load_tasks().unwrap()[0].title, "task-t1");
    }

    #[test]
    fn concurrent_mutations_across_threads_and_handles_never_lose_updates() {
        let tmp = TempDir::new().unwrap();
        let store = Arc::new(Store::open(tmp.path()).unwrap());
        store
            .mutate_tasks(|list| {
                list.push(sample_task("counter", None));
                Ok(())
            })
            .unwrap();

        let mut handles = Vec::new();
        for i in 0..30 {
            let s = Arc::clone(&store);
            handles.push(thread::spawn(move || {
                s.mutate_tasks(|list| {
                    list[0].dispatch_round += 1;
                    Ok(())
                })
                .unwrap();
                s.mutate_captains(|reg| {
                    reg.insert(
                        format!("cat-{i:02}"),
                        CaptainRecord {
                            charter: format!("charter-{i}"),
                            session_id: None,
                            created_at: i as i64,
                            last_dispatch_at: None,
                        },
                    );
                    Ok(())
                })
                .unwrap();
            }));
        }
        // Also spawn a second Store handle against the same DB to verify busy_timeout + BEGIN IMMEDIATE.
        let path_clone = tmp.path().to_path_buf();
        handles.push(thread::spawn(move || {
            let other = Store::open(&path_clone).unwrap();
            for _ in 0..10 {
                other
                    .mutate_tasks(|list| {
                        list[0].dispatch_round += 1;
                        Ok(())
                    })
                    .unwrap();
            }
        }));

        for h in handles {
            h.join().unwrap();
        }
        assert_eq!(store.load_tasks().unwrap()[0].dispatch_round, 40);
        assert_eq!(store.load_captains().unwrap().len(), 30);
    }

    #[test]
    fn settings_save_and_mutate_normalize_routes() {
        let tmp = TempDir::new().unwrap();
        let store = Store::open(tmp.path()).unwrap();
        let mut situation_models = BTreeMap::new();
        situation_models.insert(TaskSituation::Simple, "p/a".into());
        situation_models.insert(TaskSituation::Complex, "p/unlisted".into());
        let input = TaskSettings {
            allowed_models: vec!["p/a".into(), "p/a".into(), "bad-route".into()],
            situation_models,
        };
        let saved = store.save_settings(&input).unwrap();
        assert_eq!(saved.allowed_models, vec!["p/a"]);
        assert_eq!(saved.situation_models.get(&TaskSituation::Simple).map(String::as_str), Some("p/a"));
        assert!(!saved.situation_models.contains_key(&TaskSituation::Complex));

        store
            .mutate_settings(|s| {
                s.allowed_models.push("p/b".into());
                s.situation_models.insert(TaskSituation::Complex, "p/b".into());
                Ok(())
            })
            .unwrap();
        let loaded = store.load_settings().unwrap();
        assert_eq!(loaded.allowed_models, vec!["p/a", "p/b"]);
        assert_eq!(loaded.situation_models.get(&TaskSituation::Complex).map(String::as_str), Some("p/b"));
    }

    #[test]
    fn summarize_captains_is_sorted_and_counts_accurately() {
        let mut captains = CaptainRegistryData::new();
        captains.insert(
            "zeta".into(),
            CaptainRecord {
                charter: "z".into(),
                session_id: Some("s-z".into()),
                created_at: 10,
                last_dispatch_at: Some(20),
            },
        );
        captains.insert(
            "alpha".into(),
            CaptainRecord {
                charter: "a".into(),
                session_id: None,
                created_at: 5,
                last_dispatch_at: None,
            },
        );
        let tasks = vec![
            sample_task("1", Some("zeta")),
            sample_task("2", Some("zeta")),
            sample_task("3", Some("unregistered")),
            sample_task("4", None),
        ];
        let summary = summarize_captains(&captains, &tasks);
        assert_eq!(summary.len(), 2);
        assert_eq!(summary[0].category, "alpha");
        assert_eq!(summary[0].task_count, 0);
        assert_eq!(summary[1].category, "zeta");
        assert_eq!(summary[1].task_count, 2);
    }

    #[test]
    fn compat_open_copy_of_dsh_dev_task_manager_db_readonly() {
        let Ok(home) = std::env::var("HOME") else {
            return;
        };
        let src_dir = PathBuf::from(home).join(".dsh-dev/task-manager");
        let src_db = src_dir.join(DB_FILE);
        if !src_db.exists() {
            return;
        }
        let tmp = TempDir::new().unwrap();
        for suffix in ["", "-wal", "-shm"] {
            let name = format!("{DB_FILE}{suffix}");
            let src = src_dir.join(&name);
            if src.exists() {
                fs::copy(&src, tmp.path().join(&name)).unwrap();
            }
        }
        // Open the copied database and verify all four document kinds load cleanly.
        let store = Store::open(tmp.path()).unwrap();
        let tasks = store.load_tasks().unwrap();
        let captains = store.load_captains().unwrap();
        let console = store.load_console().unwrap();
        let settings = store.load_settings().unwrap();
        // Only schema/round-trip is asserted: the dev instance rewrites (and may clear) tasks at runtime.
        for task in &tasks {
            assert!(!task.id.is_empty(), "every stored task keeps its id");
        }
        let _ = console.global.as_ref();
        let _ = &settings.allowed_models;
        let _ = summarize_captains(&captains, &tasks);
    }

    /// The PRODUCTION home's database, opened by the Rust core (read-only copy).
    ///
    /// A cutover fails loudly if the core cannot read the live `~/.dsh` store; this
    /// test proves the schema/round-trip before anyone restarts 3080.
    #[test]
    fn compat_open_copy_of_production_task_manager_db_readonly() {
        let Ok(home) = std::env::var("HOME") else {
            return;
        };
        let src_dir = PathBuf::from(home).join(".dsh/task-manager");
        let src_db = src_dir.join(DB_FILE);
        if !src_db.exists() {
            return;
        }
        let tmp = TempDir::new().unwrap();
        for suffix in ["", "-wal", "-shm"] {
            let name = format!("{DB_FILE}{suffix}");
            let src = src_dir.join(&name);
            if src.exists() {
                fs::copy(&src, tmp.path().join(&name)).unwrap();
            }
        }
        let store = Store::open(tmp.path()).unwrap();
        let tasks = store.load_tasks().unwrap();
        let captains = store.load_captains().unwrap();
        let console = store.load_console().unwrap();
        let settings = store.load_settings().unwrap();
        // Content changes at runtime; schema and round-trip are what matter here.
        for task in &tasks {
            assert!(!task.id.is_empty(), "every stored task keeps its id");
        }
        let _ = console.global.as_ref();
        let _ = &settings.allowed_models;
        let _ = summarize_captains(&captains, &tasks);
    }

    #[test]
    fn console_mutation_and_wrong_json_shape_rejection() {
        let tmp = TempDir::new().unwrap();
        let store = Store::open(tmp.path()).unwrap();
        store
            .mutate_console(|c| {
                c.global = Some(ConsoleManagerRecord {
                    session_id: "s-global".into(),
                    created_at: 42,
                    last_used_at: Some(99),
                    sources: Some(vec!["inbox".into()]),
                    ..Default::default()
                });
                Ok(())
            })
            .unwrap();
        let loaded = store.load_console().unwrap();
        assert_eq!(loaded.global.as_ref().unwrap().session_id, "s-global");

        // Wrong top-level JSON types must also return InternalError and never wipe.
        {
            let conn = store.conn.lock().unwrap();
            conn.execute("INSERT OR REPLACE INTO docs (kind, body) VALUES ('tasks', '{}')", []).unwrap();
            conn.execute("INSERT OR REPLACE INTO docs (kind, body) VALUES ('captains', '[]')", []).unwrap();
            conn.execute("INSERT OR REPLACE INTO docs (kind, body) VALUES ('console', '123')", []).unwrap();
            conn.execute("INSERT OR REPLACE INTO docs (kind, body) VALUES ('settings', '[]')", []).unwrap();
        }
        assert_eq!(store.load_tasks().unwrap_err().code, ErrorCode::InternalError);
        assert_eq!(store.load_captains().unwrap_err().code, ErrorCode::InternalError);
        assert_eq!(store.load_console().unwrap_err().code, ErrorCode::InternalError);
        assert_eq!(store.load_settings().unwrap_err().code, ErrorCode::InternalError);
    }

    #[test]
    fn stored_docs_use_compact_json_without_pretty_newlines() {
        let tmp = TempDir::new().unwrap();
        let store = Store::open(tmp.path()).unwrap();
        store
            .mutate_tasks(|tasks| {
                tasks.push(sample_task("compact-1", Some("ops")));
                Ok(())
            })
            .unwrap();
        let conn = store.conn.lock().unwrap();
        let raw: String = conn
            .query_row("SELECT body FROM docs WHERE kind = 'tasks'", [], |r| r.get(0))
            .unwrap();
        assert!(!raw.contains('\n'), "stored blob should be compact JSON: {raw}");
    }
}
