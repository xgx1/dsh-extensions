//! SQLite persistence for tracked in-progress sessions (`resume.db`).
//! Schema matches the original `active(session_id TEXT PRIMARY KEY) STRICT` table
//! verbatim so existing `resume.db` files open with zero migration.

use std::path::Path;
use std::time::Duration;

use rusqlite::{Connection, TransactionBehavior, params};
use serde_json::Value;

use crate::Error;
use crate::policy::{
    EventDecision, LiveAgent, ResumeSelection, StoredHeader, decide_session_event,
    partition_resumes_with_agents,
};

/// Maximum length of one session ID in Unicode scalar values.
pub const MAX_ID_CHARS: usize = 256;

/// Maximum batch size accepted in a single `drop_all` ID list.
pub const MAX_IDS_BATCH: usize = 10_000;

/// Exact table layout compatible with existing `resume.db` databases.
const CREATE_TABLE: &str = "CREATE TABLE IF NOT EXISTS active (
  session_id TEXT PRIMARY KEY
) STRICT";

/// Validate one session ID at the Rust trust boundary.
pub fn validate_session_id(id: &str) -> Result<(), Error> {
    if id.trim().is_empty() {
        return Err(Error::InvalidInput("sessionId must not be empty".to_string()));
    }
    if id.chars().count() > MAX_ID_CHARS {
        return Err(Error::InvalidInput(format!(
            "sessionId exceeds {MAX_ID_CHARS} chars"
        )));
    }
    if id.chars().any(char::is_control) {
        return Err(Error::InvalidInput(
            "sessionId contains control character".to_string(),
        ));
    }
    Ok(())
}

/// Validate a batch of session IDs.
pub fn validate_session_ids(ids: &[String]) -> Result<(), Error> {
    if ids.len() > MAX_IDS_BATCH {
        return Err(Error::InvalidInput(format!(
            "sessionIds exceeds {MAX_IDS_BATCH} items"
        )));
    }
    for id in ids {
        validate_session_id(id)?;
    }
    Ok(())
}

/// Persistent in-progress session set backed by `resume.db`.
pub struct Store {
    conn: Connection,
    checkpointed: bool,
}

impl Store {
    /// Open `path`, creating its parent directory `0700` on Unix, configuring
    /// `busy_timeout = 5s`, `WAL`, `synchronous = NORMAL`, and the `active` table.
    pub fn open(path: &Path) -> Result<Self, Error> {
        if let Some(dir) = path.parent().filter(|dir| !dir.as_os_str().is_empty()) {
            let mut builder = std::fs::DirBuilder::new();
            builder.recursive(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::DirBuilderExt;
                builder.mode(0o700);
            }
            builder.create(dir)?;
        }
        let conn = Connection::open(path)?;
        conn.busy_timeout(Duration::from_secs(5))?;
        conn.query_row("PRAGMA journal_mode = WAL", [], |row| {
            row.get::<_, String>(0)
        })?;
        conn.execute_batch("PRAGMA synchronous = NORMAL;")?;
        conn.execute_batch(CREATE_TABLE)?;
        Ok(Self {
            conn,
            checkpointed: false,
        })
    }

    /// List every tracked session ID in insertion (`rowid`) order.
    pub fn list(&self) -> Result<Vec<String>, Error> {
        let mut stmt = self
            .conn
            .prepare("SELECT session_id FROM active ORDER BY rowid ASC")?;
        let rows = stmt.query_map([], |row| row.get::<_, String>(0))?;
        let mut ids = Vec::new();
        for row in rows {
            ids.push(row?);
        }
        Ok(ids)
    }

    /// Record one session as in progress. Idempotent; preserves original row order.
    pub fn keep(&mut self, session_id: &str) -> Result<(), Error> {
        validate_session_id(session_id)?;
        self.checkpointed = false;
        self.conn.execute(
            "INSERT INTO active (session_id) VALUES (?1) ON CONFLICT(session_id) DO NOTHING",
            params![session_id],
        )?;
        Ok(())
    }

    /// Remove one session from the tracked set. Idempotent.
    pub fn drop_one(&mut self, session_id: &str) -> Result<(), Error> {
        validate_session_id(session_id)?;
        self.checkpointed = false;
        self.conn
            .execute("DELETE FROM active WHERE session_id = ?1", params![session_id])?;
        Ok(())
    }

    /// Remove a specific batch of sessions in one `BEGIN IMMEDIATE` transaction.
    pub fn drop_many(&mut self, session_ids: &[String]) -> Result<(), Error> {
        validate_session_ids(session_ids)?;
        if session_ids.is_empty() {
            return Ok(());
        }
        self.checkpointed = false;
        let tx = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        {
            let mut stmt = tx.prepare("DELETE FROM active WHERE session_id = ?1")?;
            for id in session_ids {
                stmt.execute(params![id])?;
            }
        }
        tx.commit()?;
        Ok(())
    }

    /// Clear every tracked row in one transaction.
    pub fn drop_all(&mut self) -> Result<(), Error> {
        self.checkpointed = false;
        self.conn.execute("DELETE FROM active", [])?;
        Ok(())
    }

    /// Read tracked rows and partition them into `resume`, `drop`, and `live`.
    pub fn select_resumes(
        &self,
        headers: Option<&[StoredHeader]>,
        archived_ids: &[String],
        live_ids: &[String],
    ) -> Result<ResumeSelection, Error> {
        self.select_resumes_with_agents(headers, archived_ids, live_ids, &[])
    }

    /// Read tracked rows and partition them using both explicit running IDs and
    /// live agent status entries (skipping only agents with `status == "running"`).
    pub fn select_resumes_with_agents(
        &self,
        headers: Option<&[StoredHeader]>,
        archived_ids: &[String],
        live_ids: &[String],
        live_agents: &[LiveAgent],
    ) -> Result<ResumeSelection, Error> {
        let tracked = self.list()?;
        Ok(partition_resumes_with_agents(
            &tracked,
            headers,
            archived_ids,
            live_ids,
            live_agents,
        ))
    }

    /// Apply policy + SQLite mutation for one `session/event`.
    pub fn record_session_event(
        &mut self,
        session_id: &str,
        origin: Option<&str>,
        event_type: &str,
        reason: Option<&Value>,
        _now_ms: Option<i64>,
    ) -> Result<EventDecision, Error> {
        validate_session_id(session_id)?;
        let decision = decide_session_event(origin, event_type, reason);
        match decision {
            EventDecision::Kept => self.keep(session_id)?,
            EventDecision::Dropped => self.drop_one(session_id)?,
            EventDecision::Ignored => {}
        }
        Ok(decision)
    }

    /// Flush and truncate the WAL before clean exit.
    pub fn checkpoint_truncate(&mut self) -> Result<(), Error> {
        self.conn
            .query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |_| Ok(()))?;
        self.checkpointed = true;
        Ok(())
    }
}

impl Drop for Store {
    fn drop(&mut self) {
        if !self.checkpointed {
            let _ = self.checkpoint_truncate();
        }
    }
}
