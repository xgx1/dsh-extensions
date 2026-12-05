//! Host-side Rust core for `dsh-resume-sessions`: config validation, resume
//! policy, SQLite `active` persistence, and bounded NDJSON stdio protocol.

pub mod config;
pub mod policy;
pub mod store;

use std::io::{self, BufRead};

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

pub use config::{
    DEFAULT_DELAY_MS, DEFAULT_RESUME_PROMPT, MAX_DB_PATH_CHARS, MAX_DELAY_MS, MAX_PROMPT_CHARS,
    ResolvedConfig, resolve_config, resolve_config_with_undefined_keys,
};
pub use policy::{
    EventDecision, InnerReason, LiveAgent, ResumeSelection, StoredHeader, TurnEndReason,
    decide_session_event, goal_blocks_resume, interrupted_by_shutdown,
    interrupted_by_shutdown_value, is_writer_held_error, live_agent_needs_resume,
    partition_resumes, partition_resumes_with_agents,
};
pub use store::{MAX_ID_CHARS, MAX_IDS_BATCH, Store, validate_session_id, validate_session_ids};

/// Maximum accepted NDJSON request line length in bytes (1 MiB).
pub const MAX_LINE_BYTES: usize = 1024 * 1024;

/// Protocol-level failure, reported to the caller as `{"ok":false,"error":…}`.
#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error("sqlite: {0}")]
    Sqlite(#[from] rusqlite::Error),
    #[error("io: {0}")]
    Io(#[from] io::Error),
    #[error("json: {0}")]
    Json(#[from] serde_json::Error),
    #[error("invalid input: {0}")]
    InvalidInput(String),
    #[error("{0}")]
    InvalidConfig(String),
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

fn default_empty_object() -> Value {
    Value::Object(Map::new())
}

#[derive(Debug, Deserialize)]
#[serde(tag = "cmd", rename_all = "snake_case")]
enum Request {
    ResolveConfig {
        #[serde(default = "default_empty_object")]
        config: Value,
        #[serde(default, rename = "undefinedKeys")]
        undefined_keys: Vec<String>,
    },
    InterruptedByShutdown {
        #[serde(default)]
        reason: Option<Value>,
    },
    GoalBlocksResume {
        #[serde(default)]
        phase: Option<String>,
    },
    LiveAgentNeedsResume {
        #[serde(default)]
        status: Option<String>,
    },
    IsWriterHeldError {
        #[serde(default)]
        code: Option<String>,
        #[serde(default)]
        name: Option<String>,
        #[serde(default)]
        message: Option<String>,
    },
    SelectResumes {
        #[serde(default)]
        headers: Option<Vec<StoredHeader>>,
        #[serde(default, rename = "archivedIds")]
        archived_ids: Vec<String>,
        #[serde(default, rename = "liveIds")]
        live_ids: Vec<String>,
        #[serde(default, rename = "liveAgents")]
        live_agents: Vec<LiveAgent>,
    },
    RecordSessionEvent {
        #[serde(rename = "sessionId")]
        session_id: String,
        #[serde(default)]
        origin: Option<String>,
        #[serde(rename = "eventType")]
        event_type: String,
        #[serde(default)]
        reason: Option<Value>,
        #[serde(default, rename = "nowMs")]
        now_ms: Option<i64>,
    },
    Keep {
        #[serde(rename = "sessionId")]
        session_id: String,
        #[serde(default, rename = "startedAt")]
        _started_at: Option<i64>,
    },
    Drop {
        #[serde(rename = "sessionId")]
        session_id: String,
    },
    DropAll {
        #[serde(default, rename = "sessionIds")]
        session_ids: Option<Vec<String>>,
    },
    List,
    Close,
}

/// One-shot request envelope for `--resolve-config` mode.
#[derive(Debug, Deserialize)]
struct ResolveConfigInput {
    #[serde(default = "default_empty_object")]
    config: Value,
    #[serde(default, rename = "undefinedKeys")]
    undefined_keys: Vec<String>,
}

/// One protocol exchange: the line to print back, and whether to exit afterwards.
#[derive(Debug, PartialEq, Eq)]
pub struct Step {
    /// The single-line JSON response for this request.
    pub response: String,
    /// Set by `close`: print `response`, then exit 0.
    pub exit: bool,
}

#[derive(Serialize)]
struct Failure {
    ok: bool,
    error: String,
}

/// Format `{"ok":false,"error":…}` for any protocol-level error.
pub fn error_line(error: &(impl std::fmt::Display + ?Sized)) -> String {
    serde_json::to_string(&Failure {
        ok: false,
        error: error.to_string(),
    })
    .expect("failure line is serializable")
}

fn failure(error: &(impl std::fmt::Display + ?Sized)) -> Step {
    Step {
        response: error_line(error),
        exit: false,
    }
}

fn ok_step(body: Value, exit: bool) -> Step {
    Step {
        response: body.to_string(),
        exit,
    }
}

/// Stateless config validation for `--resolve-config` CLI mode.
pub fn step_resolve_config_only(line: &str) -> String {
    if line.len() > MAX_LINE_BYTES {
        return error_line(&Error::InvalidInput(format!(
            "request line exceeds {MAX_LINE_BYTES} bytes"
        )));
    }
    let input: ResolveConfigInput = match serde_json::from_str(line) {
        Ok(input) => input,
        Err(error) => return error_line(&error),
    };
    match resolve_config_with_undefined_keys(&input.config, &input.undefined_keys) {
        Ok(config) => serde_json::json!({ "ok": true, "config": config }).to_string(),
        Err(error) => error_line(&error),
    }
}

/// Answer one NDJSON request line without crashing the loop on bad input.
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
        Request::ResolveConfig {
            config,
            undefined_keys,
        } => match resolve_config_with_undefined_keys(&config, &undefined_keys) {
            Ok(resolved) => ok_step(serde_json::json!({ "ok": true, "config": resolved }), false),
            Err(error) => failure(&error),
        },
        Request::InterruptedByShutdown { reason } => ok_step(
            serde_json::json!({ "ok": true, "interrupted": interrupted_by_shutdown_value(reason.as_ref()) }),
            false,
        ),
        Request::GoalBlocksResume { phase } => ok_step(
            serde_json::json!({ "ok": true, "blocks": goal_blocks_resume(phase.as_deref()) }),
            false,
        ),
        Request::LiveAgentNeedsResume { status } => ok_step(
            serde_json::json!({ "ok": true, "needsResume": live_agent_needs_resume(status.as_deref()) }),
            false,
        ),
        Request::IsWriterHeldError {
            code,
            name,
            message,
        } => ok_step(
            serde_json::json!({ "ok": true, "writerHeld": is_writer_held_error(code.as_deref(), name.as_deref(), message.as_deref()) }),
            false,
        ),
        Request::SelectResumes {
            headers,
            archived_ids,
            live_ids,
            live_agents,
        } => match store.select_resumes_with_agents(
            headers.as_deref(),
            &archived_ids,
            &live_ids,
            &live_agents,
        ) {
            Ok(sel) => ok_step(
                serde_json::json!({ "ok": true, "resume": sel.resume, "drop": sel.drop, "live": sel.live }),
                false,
            ),
            Err(error) => failure(&error),
        },
        Request::RecordSessionEvent {
            session_id,
            origin,
            event_type,
            reason,
            now_ms,
        } => match store.record_session_event(
            &session_id,
            origin.as_deref(),
            &event_type,
            reason.as_ref(),
            now_ms,
        ) {
            Ok(action) => ok_step(serde_json::json!({ "ok": true, "action": action }), false),
            Err(error) => failure(&error),
        },
        Request::Keep { session_id, .. } => match store.keep(&session_id) {
            Ok(()) => ok_step(serde_json::json!({ "ok": true }), false),
            Err(error) => failure(&error),
        },
        Request::Drop { session_id } => match store.drop_one(&session_id) {
            Ok(()) => ok_step(serde_json::json!({ "ok": true }), false),
            Err(error) => failure(&error),
        },
        Request::DropAll { session_ids } => {
            let result = match session_ids {
                Some(ids) => store.drop_many(&ids),
                None => store.drop_all(),
            };
            match result {
                Ok(()) => ok_step(serde_json::json!({ "ok": true }), false),
                Err(error) => failure(&error),
            }
        }
        Request::List => match store.list() {
            Ok(sessions) => ok_step(serde_json::json!({ "ok": true, "sessions": sessions }), false),
            Err(error) => failure(&error),
        },
        Request::Close => {
            let _ = store.checkpoint_truncate();
            ok_step(serde_json::json!({ "ok": true }), true)
        }
    }
}
