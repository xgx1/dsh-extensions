//! Core engine and NDJSON stdio protocol for `dsh-llm-retry-schedule`.

pub mod engine;
pub mod schedule;

use std::io::{self, BufRead};

use serde::{Deserialize, Deserializer, Serialize};
use serde_json::Value;

pub use engine::{
    DecideRetryInput, EngineError, GiveUpReason, LlmRetryEventData, LlmRetryStartedEventData,
    RetryDecision, RetryEngine, RetryOutcome, RetryPolicyInput,
};
pub use schedule::{
    DEFAULT_CONFIG_PATH, DEFAULT_JITTER_RATIO, DEFAULT_MAX_RETRIES, DEFAULT_RETRYABLE_CODES,
    DEFAULT_SCHEDULE, MAX_SAFE_INTEGER, MAX_TIMER_DELAY_MS, ResolvedRetrySchedule, ScheduleError,
    ScheduleTier, build_policy_key, compute_delay_ms, max_scheduled_delay, resolve_schedule,
};

/// Maximum accepted NDJSON request line length in bytes (1 MiB).
pub const MAX_LINE_BYTES: usize = 1024 * 1024;

/// Result of reading one newline-delimited request with a strict byte cap.
#[derive(Debug, PartialEq, Eq)]
pub enum LineRead {
    /// Clean end-of-stream before any bytes of a new line.
    Eof,
    /// One complete line within the byte cap (trailing LF/CRLF stripped).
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

/// Preserve distinction between an absent key (`None`) and an explicit `null` (`Some(Value::Null)`).
fn deserialize_present_value<'de, D>(deserializer: D) -> Result<Option<Value>, D::Error>
where
    D: Deserializer<'de>,
{
    Value::deserialize(deserializer).map(Some)
}

#[derive(Debug, Deserialize)]
#[serde(tag = "cmd", rename_all = "snake_case")]
enum Request {
    Defaults,
    Configure {
        #[serde(default, deserialize_with = "deserialize_present_value")]
        config: Option<Value>,
        #[serde(default)]
        path: Option<String>,
    },
    ComputeDelay {
        retry: u64,
        #[serde(default, rename = "randomUnit")]
        random_unit: Option<f64>,
    },
    DecideRetry(DecideRetryInput),
    ClearSession {
        #[serde(rename = "sessionId")]
        session_id: String,
    },
    ClearAll,
    Close,
}

/// One protocol exchange: the JSON response line and whether to exit 0 after writing it.
#[derive(Debug, PartialEq, Eq)]
pub struct Step {
    pub response: String,
    pub exit: bool,
}

#[derive(Serialize)]
struct FailureLine {
    ok: bool,
    error: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct DefaultsReply {
    ok: bool,
    max_retries: u64,
    schedule: &'static [ScheduleTier],
    retryable_codes: &'static [&'static str],
    #[serde(serialize_with = "schedule::serialize_js_number")]
    jitter_ratio: f64,
    #[serde(serialize_with = "schedule::serialize_js_number")]
    max_timer_delay_ms: f64,
}

#[derive(Serialize)]
struct ConfigureReply {
    ok: bool,
    schedule: ResolvedRetrySchedule,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct DelayReply {
    ok: bool,
    #[serde(serialize_with = "schedule::serialize_js_number")]
    delay_ms: f64,
}

#[derive(Serialize)]
struct DecisionReply {
    ok: bool,
    #[serde(flatten)]
    decision: RetryDecision,
}

/// Encode one `{"ok":false,"error":...}` protocol failure line.
pub fn error_line(error: &(impl std::fmt::Display + ?Sized)) -> String {
    serde_json::to_string(&FailureLine {
        ok: false,
        error: error.to_string(),
    })
    .expect("failure line serialization cannot fail")
}

fn ok_step(response: Result<String, serde_json::Error>, exit: bool) -> Step {
    match response {
        Ok(line) => Step { response: line, exit },
        Err(err) => Step {
            response: error_line(&err),
            exit: false,
        },
    }
}

fn fail_step(error: &(impl std::fmt::Display + ?Sized)) -> Step {
    Step {
        response: error_line(error),
        exit: false,
    }
}

/// Process one NDJSON request line against `engine`.
pub fn step(engine: &mut RetryEngine, line: &str) -> Step {
    if line.len() > MAX_LINE_BYTES {
        return fail_step(&format!(
            "invalid input: request line exceeds {MAX_LINE_BYTES} bytes"
        ));
    }
    let request: Request = match serde_json::from_str(line) {
        Ok(req) => req,
        Err(err) => return fail_step(&err),
    };
    match request {
        Request::Defaults => ok_step(
            serde_json::to_string(&DefaultsReply {
                ok: true,
                max_retries: DEFAULT_MAX_RETRIES,
                schedule: DEFAULT_SCHEDULE,
                retryable_codes: DEFAULT_RETRYABLE_CODES,
                jitter_ratio: DEFAULT_JITTER_RATIO,
                max_timer_delay_ms: MAX_TIMER_DELAY_MS,
            }),
            false,
        ),
        Request::Configure { config, path } => {
            match engine.configure(config.as_ref(), path.as_deref()) {
                Ok(schedule) => ok_step(
                    serde_json::to_string(&ConfigureReply { ok: true, schedule }),
                    false,
                ),
                Err(err) => fail_step(&err),
            }
        }
        Request::ComputeDelay { retry, random_unit } => ok_step(
            serde_json::to_string(&DelayReply {
                ok: true,
                delay_ms: engine.compute_delay(retry, random_unit),
            }),
            false,
        ),
        Request::DecideRetry(input) => match engine.decide_retry(input) {
            Ok(decision) => ok_step(
                serde_json::to_string(&DecisionReply { ok: true, decision }),
                false,
            ),
            Err(err) => fail_step(&err),
        },
        Request::ClearSession { session_id } => {
            engine.clear_session(&session_id);
            Step { response: "{\"ok\":true}".to_owned(), exit: false }
        }
        Request::ClearAll => {
            engine.clear_all();
            Step { response: "{\"ok\":true}".to_owned(), exit: false }
        }
        Request::Close => Step {
            response: "{\"ok\":true}".to_owned(),
            exit: true,
        },
    }
}
