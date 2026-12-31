//! Configuration validation and defaults for `dsh-resume-sessions`.

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::Error;

/// Default serial spacing between two resumed conversations (ms).
pub const DEFAULT_DELAY_MS: u64 = 2_000;

/// Upper bound on serial sweep spacing (ms).
pub const MAX_DELAY_MS: u64 = 60_000;

/// Maximum accepted custom resume prompt length in Unicode scalar values.
pub const MAX_PROMPT_CHARS: usize = 16_384;

/// Maximum accepted custom `dbPath` length in Unicode scalar values.
pub const MAX_DB_PATH_CHARS: usize = 4_096;

/// Default model-visible account of the restart and half-finished steps.
pub const DEFAULT_RESUME_PROMPT: &str = "The Harness stopped while this turn was running and the process has restarted. The interrupted turn is closed; a tool call whose result was never recorded is reported as unknown. Continue the work from where it stopped. Re-check the external state of anything that may have been half-done instead of repeating a finished step.";

const CONFIG_KEYS: &[&str] = &["enabled", "delayMs", "prompt", "dbPath"];

/// Validated deployment configuration.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolvedConfig {
    pub enabled: bool,
    pub delay_ms: u64,
    pub prompt: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub db_path: Option<String>,
}

/// Validate and default raw JSON configuration.
pub fn resolve_config(raw: &Value) -> Result<ResolvedConfig, Error> {
    resolve_config_with_undefined_keys(raw, &[])
}

/// Validate and default raw JSON configuration, also checking keys whose JS
/// value was `undefined` so unknown keys cannot slip past JSON serialization.
pub fn resolve_config_with_undefined_keys(
    raw: &Value,
    undefined_keys: &[String],
) -> Result<ResolvedConfig, Error> {
    let Some(map) = raw.as_object() else {
        return Err(Error::InvalidConfig(
            "resume-sessions: config must be a plain object".to_string(),
        ));
    };

    for key in map.keys().chain(undefined_keys.iter()) {
        if !CONFIG_KEYS.contains(&key.as_str()) {
            return Err(Error::InvalidConfig(format!(
                "resume-sessions: unknown config key \"{key}\""
            )));
        }
    }

    let enabled = match map.get("enabled") {
        None => true,
        Some(Value::Bool(flag)) => *flag,
        Some(_) => {
            return Err(Error::InvalidConfig(
                "resume-sessions: enabled must be a boolean".to_string(),
            ));
        }
    };

    let delay_ms = match map.get("delayMs") {
        None => DEFAULT_DELAY_MS,
        Some(Value::Number(num)) => match num.as_u64() {
            Some(ms) if ms <= MAX_DELAY_MS => ms,
            _ => {
                return Err(Error::InvalidConfig(format!(
                    "resume-sessions: delayMs must be an integer between 0 and {MAX_DELAY_MS}"
                )));
            }
        },
        Some(_) => {
            return Err(Error::InvalidConfig(format!(
                "resume-sessions: delayMs must be an integer between 0 and {MAX_DELAY_MS}"
            )));
        }
    };

    let prompt = match map.get("prompt") {
        None => DEFAULT_RESUME_PROMPT.to_string(),
        Some(Value::String(text)) => {
            if text.trim().is_empty()
                || text.chars().count() > MAX_PROMPT_CHARS
                || text.contains('\0')
            {
                return Err(Error::InvalidConfig(format!(
                    "resume-sessions: prompt must be a non-empty string up to {MAX_PROMPT_CHARS} chars without NUL bytes"
                )));
            }
            text.clone()
        }
        Some(_) => {
            return Err(Error::InvalidConfig(
                "resume-sessions: prompt must be a non-empty string".to_string(),
            ));
        }
    };

    let db_path = match map.get("dbPath") {
        None => None,
        Some(Value::String(path)) => {
            if path.trim().is_empty()
                || path.chars().count() > MAX_DB_PATH_CHARS
                || path.chars().any(char::is_control)
            {
                return Err(Error::InvalidConfig(format!(
                    "resume-sessions: dbPath must be a non-empty path up to {MAX_DB_PATH_CHARS} chars without control characters"
                )));
            }
            Some(path.clone())
        }
        Some(_) => {
            return Err(Error::InvalidConfig(
                "resume-sessions: dbPath must be a non-empty string".to_string(),
            ));
        }
    };

    Ok(ResolvedConfig {
        enabled,
        delay_ms,
        prompt,
        db_path,
    })
}
