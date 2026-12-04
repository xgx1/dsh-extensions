//! Host-side store for the sidebar task bar's finished group: one NDJSON
//! request per line in, one JSON response per line out.

use std::collections::HashSet;
use std::io::{self, BufRead};
use std::path::Path;
use std::time::Duration;

pub mod http;

use rusqlite::{Connection, TransactionBehavior, params};
use serde::Deserialize;

pub use http::{HttpRequest, HttpResponse, MAX_BODY_BYTES, handle_http};

/// Maximum accepted NDJSON request line length in bytes (4 MiB — fits a 512 KiB
/// HTTP body even under worst-case JSON string escaping).
pub const MAX_LINE_BYTES: usize = 4 * 1024 * 1024;

/// Maximum number of session IDs accepted in either `shown` or `unread`.
pub const MAX_IDS_PER_SET: usize = 500;

/// Maximum length of a single session ID in Unicode scalar values.
pub const MAX_ID_CHARS: usize = 256;

/// Table layout compatible with existing `taskbar.db` databases.
const CREATE_TABLE: &str = "CREATE TABLE IF NOT EXISTS done (
  session_id TEXT PRIMARY KEY,
  shown      INTEGER NOT NULL,
  unread     INTEGER NOT NULL
) STRICT";

/// Protocol-level failure, reported to the caller as `{"ok":false,"error":…}`.
#[derive(Debug, thiserror::Error)]
pub enum Error {
    /// The database refused an operation.
    #[error("sqlite: {0}")]
    Sqlite(#[from] rusqlite::Error),
    /// The database file or its directory could not be touched.
    #[error("io: {0}")]
    Io(#[from] std::io::Error),
    /// The request line was not valid protocol JSON.
    #[error("json: {0}")]
    Json(#[from] serde_json::Error),
    /// Request payload violated trust-boundary bounds.
    #[error("invalid input: {0}")]
    InvalidInput(String),
}

/// The finished-group state: the two sets the client folds. `shown`/`unread`
/// are per-session flags, so a session may appear in both lists.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct DoneState {
    /// Sessions still listed in the finished group.
    pub shown: Vec<String>,
    /// Sessions whose completion the bar already announced.
    pub unread: Vec<String>,
}

/// Validate one ID list against trust-boundary limits.
pub fn validate_ids(ids: &[String], field: &str) -> Result<(), Error> {
    if ids.len() > MAX_IDS_PER_SET {
        return Err(Error::InvalidInput(format!(
            "{field} exceeds {MAX_IDS_PER_SET} ids"
        )));
    }
    for id in ids {
        if id.trim().is_empty() {
            return Err(Error::InvalidInput(format!("{field} contains empty id")));
        }
        if id.chars().count() > MAX_ID_CHARS {
            return Err(Error::InvalidInput(format!(
                "{field} id exceeds {MAX_ID_CHARS} chars"
            )));
        }
        if id.chars().any(char::is_control) {
            return Err(Error::InvalidInput(format!(
                "{field} id contains control character"
            )));
        }
    }
    Ok(())
}

/// Result of reading one newline-delimited request with a strict byte cap.
#[derive(Debug, PartialEq, Eq)]
pub enum LineRead {
    /// Clean end-of-stream before any bytes of a new line.
    Eof,
    /// One complete line within the byte cap (newline stripped).
    Line(String),
    /// Line exceeded `max_bytes`; remainder through the next newline was drained.
    TooLong,
    /// Line contained invalid UTF-8 bytes.
    InvalidUtf8,
}

/// Read one line from `reader` without buffering more than `max_bytes`.
pub fn read_bounded_line<R: BufRead>(reader: &mut R, max_bytes: usize) -> io::Result<LineRead> {
    let mut buf = Vec::new();
    let mut overflow = false;
    loop {
        let available = match reader.fill_buf() {
            Ok(slice) => slice,
            Err(err) if err.kind() == io::ErrorKind::Interrupted => continue,
            Err(err) => return Err(err),
        };
        if available.is_empty() {
            if overflow {
                return Ok(LineRead::TooLong);
            }
            if buf.is_empty() {
                return Ok(LineRead::Eof);
            }
            if buf.last() == Some(&b'\r') {
                buf.pop();
            }
            return Ok(match String::from_utf8(buf) {
                Ok(line) => LineRead::Line(line),
                Err(_) => LineRead::InvalidUtf8,
            });
        }
        if let Some(newline_pos) = available.iter().position(|&b| b == b'\n') {
            let chunk = &available[..newline_pos];
            if !overflow {
                if buf.len().saturating_add(chunk.len()) > max_bytes {
                    overflow = true;
                    buf.clear();
                } else {
                    buf.extend_from_slice(chunk);
                }
            }
            reader.consume(newline_pos + 1);
            if overflow {
                return Ok(LineRead::TooLong);
            }
            if buf.last() == Some(&b'\r') {
                buf.pop();
            }
            return Ok(match String::from_utf8(buf) {
                Ok(line) => LineRead::Line(line),
                Err(_) => LineRead::InvalidUtf8,
            });
        }
        let len = available.len();
        if !overflow {
            if buf.len().saturating_add(len) > max_bytes {
                overflow = true;
                buf.clear();
            } else {
                buf.extend_from_slice(available);
            }
        }
        reader.consume(len);
    }
}

/// The `done` table, opened once per process.
pub struct Store {
    conn: Connection,
}

impl Store {
    /// Open `path`, creating its parent directory 0700, configuring busy
    /// timeout, WAL + NORMAL sync, and creating the `done` table when missing.
    pub fn open(path: &Path) -> Result<Self, Error> {
        if let Some(dir) = path.parent().filter(|dir| !dir.as_os_str().is_empty()) {
            // Owner-only: the bar's state is per-user.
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
        // `journal_mode` answers with a row, so it cannot go through `execute`.
        conn.query_row("PRAGMA journal_mode = WAL", [], |row| row.get::<_, String>(0))?;
        conn.execute_batch("PRAGMA synchronous = NORMAL;")?;
        conn.execute_batch(CREATE_TABLE)?;
        Ok(Self { conn })
    }

    /// Read every stored session; the two sets come back in no promised order.
    pub fn read(&self) -> Result<DoneState, Error> {
        let mut statement = self
            .conn
            .prepare("SELECT session_id, shown, unread FROM done")?;
        let rows = statement.query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, i64>(1)?,
                row.get::<_, i64>(2)?,
            ))
        })?;
        let mut state = DoneState::default();
        for row in rows {
            let (id, shown, unread) = row?;
            if shown != 0 {
                state.shown.push(id.clone());
            }
            if unread != 0 {
                state.unread.push(id);
            }
        }
        Ok(state)
    }

    /// Replace the whole table with `state` in one `BEGIN IMMEDIATE`
    /// transaction; a failure rolls back, so a half-write never lands.
    pub fn write(&mut self, state: &DoneState) -> Result<(), Error> {
        validate_ids(&state.shown, "shown")?;
        validate_ids(&state.unread, "unread")?;
        let shown: HashSet<&str> = state.shown.iter().map(String::as_str).collect();
        let unread: HashSet<&str> = state.unread.iter().map(String::as_str).collect();
        let ids: HashSet<&str> = shown.iter().copied().chain(unread.iter().copied()).collect();
        let tx = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        tx.execute("DELETE FROM done", [])?;
        {
            let mut insert =
                tx.prepare("INSERT INTO done (session_id, shown, unread) VALUES (?1, ?2, ?3)")?;
            for id in ids {
                insert.execute(params![
                    id,
                    if shown.contains(id) { 1 } else { 0 },
                    if unread.contains(id) { 1 } else { 0 }
                ])?;
            }
        }
        tx.commit()?;
        Ok(())
    }
}

/// The request grammar: `{"cmd":"read"}`, `{"cmd":"write","shown":[…],"unread":[…]}`,
/// `{"cmd":"http","method":…,"contentType":…,"body":…,"bodyTooLarge":…}`,
/// `{"cmd":"close"}`.
#[derive(Debug, Deserialize)]
#[serde(tag = "cmd", rename_all = "lowercase")]
enum Request {
    Read,
    Write { shown: Vec<String>, unread: Vec<String> },
    Http(http::HttpRequest),
    Close,
}

/// One protocol exchange: the line to print back, and whether to exit afterwards.
#[derive(Debug, PartialEq, Eq)]
pub struct Step {
    /// The single-line JSON response for this request.
    pub response: String,
    /// Set by `close`: print `response`, then exit 0.
    pub exit: bool,
}

/// The failure line, field order as documented on the wire.
#[derive(serde::Serialize)]
struct Failure {
    ok: bool,
    error: String,
}

/// The `{"ok":false,"error":…}` line for any failure.
pub fn error_line(error: &(impl std::fmt::Display + ?Sized)) -> String {
    serde_json::to_string(&Failure {
        ok: false,
        error: error.to_string(),
    })
    // Serializing two owned fields cannot fail.
    .expect("failure line is serializable")
}

/// Answer one request line. A parse, validation, or store failure answers
/// `ok:false` and leaves the store usable, so the loop never wedges.
pub fn step(store: &mut Store, line: &str) -> Step {
    if line.len() > MAX_LINE_BYTES {
        return failure(&Error::InvalidInput(format!(
            "request line exceeds {MAX_LINE_BYTES} bytes"
        )));
    }
    let request: Request = match serde_json::from_str(line) {
        Ok(request) => request,
        Err(error) => return failure(&error),
    };
    match request {
        Request::Read => match store.read() {
            Ok(state) => Step {
                response: serde_json::json!({
                    "ok": true,
                    "shown": state.shown,
                    "unread": state.unread,
                })
                .to_string(),
                exit: false,
            },
            Err(error) => failure(&error),
        },
        Request::Write { shown, unread } => {
            let state = DoneState { shown, unread };
            match store.write(&state) {
                Ok(()) => Step {
                    response: serde_json::json!({ "ok": true }).to_string(),
                    exit: false,
                },
                Err(error) => failure(&error),
            }
        }
        Request::Http(http_req) => match http::handle_http(store, &http_req) {
            Ok(resp) => Step {
                response: serde_json::json!({
                    "ok": true,
                    "status": resp.status,
                    "headers": resp.headers,
                    "body": resp.body,
                })
                .to_string(),
                exit: false,
            },
            Err(error) => failure(&error),
        },
        Request::Close => Step {
            response: serde_json::json!({ "ok": true }).to_string(),
            exit: true,
        },
    }
}

/// A failed exchange: report, keep running.
fn failure(error: &(impl std::fmt::Display + ?Sized)) -> Step {
    Step {
        response: error_line(error),
        exit: false,
    }
}
