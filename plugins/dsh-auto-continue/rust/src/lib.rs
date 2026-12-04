//! Host-side core for `dsh-auto-continue`: strict config validation,
//! per-session continuation state machine, and bounded NDJSON stdio protocol.

use std::collections::HashMap;
use std::io::{self, BufRead};

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

/// Maximum accepted NDJSON request line length in bytes (1 MiB).
pub const MAX_LINE_BYTES: usize = 1024 * 1024;

/// Default value for `enabled`.
pub const DEFAULT_ENABLED: bool = true;

/// Default maximum consecutive `max-tokens` continuations per session.
pub const DEFAULT_MAX_CONTINUES: u32 = 5;

/// Upper bound for `maxContinues`.
pub const MAX_CONTINUES_CAP: u32 = 50;

/// Default user follow-up prompt text.
pub const DEFAULT_PROMPT: &str = "Continue";

/// Protocol- and domain-level failures returned as `{"ok":false,"error":...}`.
#[derive(Debug, thiserror::Error)]
pub enum Error {
    /// Configuration validation failure.
    #[error("{0}")]
    Config(String),
    /// Request line was not valid protocol JSON.
    #[error("json: {0}")]
    Json(#[from] serde_json::Error),
    /// Request payload violated trust-boundary validation.
    #[error("invalid input: {0}")]
    InvalidInput(String),
}

/// Validated, immutable auto-continue plugin configuration.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AutoContinueConfig {
    /// Enable automatic continuation on `max-tokens` turns.
    pub enabled: bool,
    /// Maximum consecutive `max-tokens` continuations per session (`0..=50`).
    pub max_continues: u32,
    /// Non-empty follow-up user prompt.
    pub prompt: String,
}

impl Default for AutoContinueConfig {
    fn default() -> Self {
        Self {
            enabled: DEFAULT_ENABLED,
            max_continues: DEFAULT_MAX_CONTINUES,
            prompt: DEFAULT_PROMPT.to_string(),
        }
    }
}

/// Validate and resolve a raw JSON configuration value.
///
/// Rejects non-object values, unknown keys, non-boolean `enabled`,
/// out-of-range or non-integer `maxContinues`, and empty/whitespace `prompt`.
pub fn resolve_config(raw: &Value) -> Result<AutoContinueConfig, Error> {
    let Some(map) = raw.as_object() else {
        return Err(Error::Config(
            "auto-continue: config must be a plain object".to_string(),
        ));
    };
    for key in map.keys() {
        if !matches!(key.as_str(), "enabled" | "maxContinues" | "prompt") {
            return Err(Error::Config(format!(
                "auto-continue: unknown config key \"{key}\""
            )));
        }
    }

    let enabled = match map.get("enabled") {
        None => DEFAULT_ENABLED,
        Some(Value::Bool(b)) => *b,
        Some(_) => {
            return Err(Error::Config(
                "auto-continue: enabled must be a boolean".to_string(),
            ));
        }
    };

    let max_continues = match map.get("maxContinues") {
        None => DEFAULT_MAX_CONTINUES,
        Some(Value::Number(n)) => match n.as_u64() {
            Some(v) if v <= u64::from(MAX_CONTINUES_CAP) => v as u32,
            _ => {
                return Err(Error::Config(format!(
                    "auto-continue: maxContinues must be an integer between 0 and {MAX_CONTINUES_CAP}"
                )));
            }
        },
        Some(_) => {
            return Err(Error::Config(format!(
                "auto-continue: maxContinues must be an integer between 0 and {MAX_CONTINUES_CAP}"
            )));
        }
    };

    let prompt = match map.get("prompt") {
        None => DEFAULT_PROMPT.to_string(),
        Some(Value::String(s)) if !s.trim().is_empty() => s.clone(),
        Some(_) => {
            return Err(Error::Config(
                "auto-continue: prompt must be a non-empty string".to_string(),
            ));
        }
    };

    Ok(AutoContinueConfig {
        enabled,
        max_continues,
        prompt,
    })
}

/// Decision emitted by [`AutoContinueEngine`] on session and agent events.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "action", rename_all = "lowercase")]
pub enum Action {
    /// No follow-up should be enqueued right now.
    None {
        /// Optional machine-readable explanation for no-op (e.g. `max-continues`).
        #[serde(skip_serializing_if = "Option::is_none")]
        reason: Option<&'static str>,
    },
    /// Agent is still running; follow-up is queued until `agent/status` -> `idle`.
    Defer {
        /// Consecutive continuation count after this turn.
        count: u32,
    },
    /// Enqueue `prompt` via `agent.followup` immediately.
    Followup {
        /// Prompt text to deliver.
        prompt: String,
        /// Consecutive continuation count for this delivery.
        #[serde(skip_serializing_if = "Option::is_none")]
        count: Option<u32>,
    },
}

fn validate_session_id(session_id: &str) -> Result<(), Error> {
    if session_id.trim().is_empty() {
        return Err(Error::InvalidInput(
            "sessionId must be a non-empty string".to_string(),
        ));
    }
    Ok(())
}

fn validate_agent_status(status: &str) -> Result<(), Error> {
    if matches!(status, "idle" | "running") {
        Ok(())
    } else {
        Err(Error::InvalidInput(format!(
            "unknown agent status \"{status}\""
        )))
    }
}

/// Stateful per-session continuation engine.
#[derive(Debug, Default)]
pub struct AutoContinueEngine {
    config: AutoContinueConfig,
    counts: HashMap<String, u32>,
    pending: HashMap<String, String>,
}

impl AutoContinueEngine {
    /// Create a new engine with default configuration and empty session state.
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// Current validated configuration.
    #[must_use]
    pub fn config(&self) -> &AutoContinueConfig {
        &self.config
    }

    /// Validate and install a new configuration, returning the resolved value.
    pub fn configure(&mut self, raw: &Value) -> Result<AutoContinueConfig, Error> {
        let resolved = resolve_config(raw)?;
        self.config = resolved.clone();
        if !self.config.enabled {
            self.counts.clear();
            self.pending.clear();
        }
        Ok(resolved)
    }

    /// Clear any pending deferred continuation when a new turn starts first.
    /// If a deferred continuation was preempted, also roll back its reserved budget.
    pub fn on_turn_start(&mut self, session_id: &str) -> Result<Action, Error> {
        validate_session_id(session_id)?;
        if self.pending.remove(session_id).is_some() {
            self.decrement_count(session_id);
        }
        Ok(Action::None { reason: None })
    }

    /// Process a `turn/end` session event and decide whether to ignore, defer, or follow up.
    pub fn on_turn_end(
        &mut self,
        session_id: &str,
        origin: Option<&str>,
        reason_kind: &str,
        agent_status: Option<&str>,
    ) -> Result<Action, Error> {
        validate_session_id(session_id)?;
        if let Some(status) = agent_status {
            validate_agent_status(status)?;
        }
        if !self.config.enabled {
            return Ok(Action::None { reason: Some("disabled") });
        }
        if origin.is_some() {
            return Ok(Action::None { reason: Some("non-root") });
        }
        if reason_kind != "max-tokens" {
            self.counts.remove(session_id);
            self.pending.remove(session_id);
            return Ok(Action::None { reason: Some("reset") });
        }

        let count = self.counts.get(session_id).copied().unwrap_or(0);
        if count >= self.config.max_continues {
            return Ok(Action::None {
                reason: Some("max-continues"),
            });
        }

        let Some(status) = agent_status else {
            return Ok(Action::None {
                reason: Some("no-agent"),
            });
        };

        let next_count = count + 1;
        self.counts.insert(session_id.to_string(), next_count);
        if status == "running" {
            self.pending
                .insert(session_id.to_string(), self.config.prompt.clone());
            Ok(Action::Defer { count: next_count })
        } else {
            self.pending.remove(session_id);
            Ok(Action::Followup {
                prompt: self.config.prompt.clone(),
                count: Some(next_count),
            })
        }
    }

    /// Deliver a deferred continuation when the agent transitions to `idle`.
    pub fn on_agent_status(&mut self, session_id: &str, status: &str) -> Result<Action, Error> {
        validate_session_id(session_id)?;
        validate_agent_status(status)?;
        if !self.config.enabled || status != "idle" {
            return Ok(Action::None { reason: None });
        }
        if let Some(prompt) = self.pending.remove(session_id) {
            let count = self.counts.get(session_id).copied();
            return Ok(Action::Followup { prompt, count });
        }
        Ok(Action::None { reason: None })
    }

    /// Roll back one reserved continuation when host delivery (`agent.followup`) fails or aborts.
    pub fn on_followup_failed(&mut self, session_id: &str) -> Result<(), Error> {
        validate_session_id(session_id)?;
        self.decrement_count(session_id);
        Ok(())
    }

    /// Remove all tracked state for a disposed session.
    pub fn on_session_disposed(&mut self, session_id: &str) -> Result<(), Error> {
        validate_session_id(session_id)?;
        self.counts.remove(session_id);
        self.pending.remove(session_id);
        Ok(())
    }

    /// Clear all per-session counters and pending continuations.
    pub fn reset(&mut self) {
        self.counts.clear();
        self.pending.clear();
    }

    fn decrement_count(&mut self, session_id: &str) {
        match self.counts.get(session_id).copied() {
            Some(count) if count > 1 => {
                self.counts.insert(session_id.to_string(), count - 1);
            }
            Some(_) => {
                self.counts.remove(session_id);
            }
            None => {}
        }
    }
}

/// Result of reading one newline-delimited request with a strict byte cap.
#[derive(Debug, PartialEq, Eq)]
pub enum LineRead {
    /// Clean end-of-stream before any bytes of a new line.
    Eof,
    /// One complete line within the byte cap (trailing `\r`/`\n` stripped).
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
#[serde(tag = "cmd", rename_all = "snake_case", deny_unknown_fields)]
enum Request {
    Configure {
        #[serde(default = "default_empty_object")]
        config: Value,
    },
    #[serde(rename_all = "camelCase")]
    OnTurnStart {
        session_id: String,
    },
    #[serde(rename_all = "camelCase")]
    OnTurnEnd {
        session_id: String,
        #[serde(default)]
        origin: Option<String>,
        reason_kind: String,
        #[serde(default)]
        agent_status: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    OnAgentStatus {
        session_id: String,
        status: String,
    },
    #[serde(rename_all = "camelCase")]
    OnFollowupFailed {
        session_id: String,
    },
    #[serde(rename_all = "camelCase")]
    OnSessionDisposed {
        session_id: String,
    },
    Reset {},
    Close {},
}

/// One protocol exchange: the single-line JSON reply and whether the loop should exit 0.
#[derive(Debug, PartialEq, Eq)]
pub struct Step {
    /// Single-line JSON response to write to stdout.
    pub response: String,
    /// True on `close`: flush `response`, then exit 0.
    pub exit: bool,
}

#[derive(Serialize)]
struct Failure {
    ok: bool,
    error: String,
}

#[derive(Serialize)]
struct OkOnly {
    ok: bool,
}

#[derive(Serialize)]
struct ConfigReply {
    ok: bool,
    config: AutoContinueConfig,
}

#[derive(Serialize)]
struct ActionReply {
    ok: bool,
    #[serde(flatten)]
    action: Action,
}

/// Serialize any displayable error as `{"ok":false,"error":...}`.
pub fn error_line(error: &(impl std::fmt::Display + ?Sized)) -> String {
    serde_json::to_string(&Failure {
        ok: false,
        error: error.to_string(),
    })
    .expect("serializing Failure is infallible")
}

fn ok_line() -> String {
    serde_json::to_string(&OkOnly { ok: true }).expect("serializing OkOnly is infallible")
}

fn action_line(action: Action) -> String {
    serde_json::to_string(&ActionReply { ok: true, action })
        .expect("serializing ActionReply is infallible")
}

/// Parse and execute one NDJSON request line against `engine`.
pub fn step(engine: &mut AutoContinueEngine, line: &str) -> Step {
    let request: Request = match serde_json::from_str(line) {
        Ok(req) => req,
        Err(err) => {
            return Step {
                response: error_line(&Error::Json(err)),
                exit: false,
            };
        }
    };

    match request {
        Request::Configure { config } => match engine.configure(&config) {
            Ok(resolved) => Step {
                response: serde_json::to_string(&ConfigReply {
                    ok: true,
                    config: resolved,
                })
                .expect("serializing ConfigReply is infallible"),
                exit: false,
            },
            Err(err) => Step {
                response: error_line(&err),
                exit: false,
            },
        },
        Request::OnTurnStart { session_id } => match engine.on_turn_start(&session_id) {
            Ok(action) => Step {
                response: action_line(action),
                exit: false,
            },
            Err(err) => Step {
                response: error_line(&err),
                exit: false,
            },
        },
        Request::OnTurnEnd {
            session_id,
            origin,
            reason_kind,
            agent_status,
        } => match engine.on_turn_end(
            &session_id,
            origin.as_deref(),
            &reason_kind,
            agent_status.as_deref(),
        ) {
            Ok(action) => Step {
                response: action_line(action),
                exit: false,
            },
            Err(err) => Step {
                response: error_line(&err),
                exit: false,
            },
        },
        Request::OnAgentStatus { session_id, status } => {
            match engine.on_agent_status(&session_id, &status) {
                Ok(action) => Step {
                    response: action_line(action),
                    exit: false,
                },
                Err(err) => Step {
                    response: error_line(&err),
                    exit: false,
                },
            }
        }
        Request::OnFollowupFailed { session_id } => match engine.on_followup_failed(&session_id) {
            Ok(()) => Step {
                response: ok_line(),
                exit: false,
            },
            Err(err) => Step {
                response: error_line(&err),
                exit: false,
            },
        },
        Request::OnSessionDisposed { session_id } => {
            match engine.on_session_disposed(&session_id) {
                Ok(()) => Step {
                    response: ok_line(),
                    exit: false,
                },
                Err(err) => Step {
                    response: error_line(&err),
                    exit: false,
                },
            }
        }
        Request::Reset {} => {
            engine.reset();
            Step {
                response: ok_line(),
                exit: false,
            }
        }
        Request::Close {} => Step {
            response: ok_line(),
            exit: true,
        },
    }
}
