//! Stateful retry engine tracking per-session, per-provider retry counters
//! and producing DSH durable `llm/retry` and `llm/retry-started` payloads.

use std::collections::HashMap;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use uuid::Uuid;

use crate::schedule::{
    DEFAULT_CONFIG_PATH, DEFAULT_RETRYABLE_CODES, ResolvedRetrySchedule, ScheduleError,
    compute_delay_ms, resolve_schedule, serialize_js_number,
};

/// Engine-level failure returned on invalid protocol inputs.
#[derive(Debug, thiserror::Error)]
pub enum EngineError {
    #[error("{0}")]
    Schedule(#[from] ScheduleError),
    #[error("invalid input: {0}")]
    InvalidInput(String),
}

/// Provider route retry policy slice read by the engine.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RetryPolicyInput {
    #[serde(default)]
    pub mode: Option<String>,
    #[serde(default)]
    pub retryable_codes: Option<Vec<String>>,
}

/// Inputs required to make one retry decision.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DecideRetryInput {
    pub session_id: String,
    pub provider: String,
    #[serde(default)]
    pub turn: u64,
    #[serde(default)]
    pub step: u64,
    pub failure: Value,
    #[serde(default)]
    pub retry_policy: Option<RetryPolicyInput>,
    #[serde(default)]
    pub random_unit: Option<f64>,
}

/// Reason the engine declined to schedule a retry.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum GiveUpReason {
    NonRetryable,
    BudgetExhausted,
}

/// Durable `llm/retry` session event payload (mode = "normal").
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LlmRetryEventData {
    pub retry_id: String,
    pub turn: u64,
    pub step: u64,
    pub provider: String,
    pub mode: &'static str,
    pub policy_key: String,
    pub retry: u64,
    pub max_retries: u64,
    #[serde(serialize_with = "serialize_js_number")]
    pub delay_ms: f64,
    pub failure: Value,
}

/// Durable `llm/retry-started` session event payload.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LlmRetryStartedEventData {
    pub retry_id: String,
    pub turn: u64,
    pub step: u64,
    pub retry: u64,
}

/// Payload for a scheduled retry decision.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RetryOutcome {
    #[serde(serialize_with = "serialize_js_number")]
    pub delay_ms: f64,
    pub retry: u64,
    pub max_retries: u64,
    pub retry_id: String,
    pub policy_key: String,
    pub retry_event_data: LlmRetryEventData,
    pub retry_started_event_data: LlmRetryStartedEventData,
}

/// Decision returned by `RetryEngine::decide_retry`.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(tag = "action", rename_all = "snake_case")]
pub enum RetryDecision {
    #[serde(rename_all = "camelCase")]
    GiveUp {
        reason: GiveUpReason,
        max_retries: u64,
        code: String,
    },
    Retry(Box<RetryOutcome>),
}

#[derive(Debug, Clone)]
struct RetryEntry {
    retry: u64,
    retry_id: String,
}

/// In-memory retry state machine keyed by `(session_id, provider)`.
#[derive(Debug, Default)]
pub struct RetryEngine {
    schedule: ResolvedRetrySchedule,
    states: HashMap<String, HashMap<String, RetryEntry>>,
}

impl RetryEngine {
    /// Create a new engine pre-loaded with the default retry schedule.
    pub fn new() -> Self {
        Self::default()
    }

    /// Validate and install a new schedule, resetting active step counters.
    pub fn configure(
        &mut self,
        raw_config: Option<&Value>,
        path: Option<&str>,
    ) -> Result<ResolvedRetrySchedule, EngineError> {
        let resolved = resolve_schedule(raw_config, path.unwrap_or(DEFAULT_CONFIG_PATH))?;
        self.schedule = resolved.clone();
        self.states.clear();
        Ok(resolved)
    }

    /// Currently installed schedule.
    pub fn schedule(&self) -> &ResolvedRetrySchedule {
        &self.schedule
    }

    /// Compute the scheduled delay for a 1-based retry index under the current schedule.
    pub fn compute_delay(&self, retry_index: u64, random_unit: Option<f64>) -> f64 {
        compute_delay_ms(&self.schedule, retry_index, random_unit)
    }

    /// Whether `code` is retryable under the configured schedule and optional provider policy.
    pub fn is_code_retryable(&self, code: &str, policy: Option<&RetryPolicyInput>) -> bool {
        if let Some(configured) = &self.schedule.retryable_codes {
            return configured.iter().any(|c| c == code);
        }
        if let Some(p) = policy
            && p.mode.as_deref() == Some("normal")
            && let Some(codes) = &p.retryable_codes
        {
            return codes.iter().any(|c| c == code);
        }
        DEFAULT_RETRYABLE_CODES.contains(&code)
    }

    /// Current retry count for `(session_id, provider)`.
    pub fn retries_so_far(&self, session_id: &str, provider: &str) -> u64 {
        self.states
            .get(session_id)
            .and_then(|providers| providers.get(provider))
            .map_or(0, |entry| entry.retry)
    }

    /// Evaluate one model-request failure, updating counters only when retrying.
    pub fn decide_retry(&mut self, input: DecideRetryInput) -> Result<RetryDecision, EngineError> {
        let failure_obj = input.failure.as_object().ok_or_else(|| {
            EngineError::InvalidInput("failure must be an object".to_owned())
        })?;
        let code = failure_obj
            .get("code")
            .and_then(Value::as_str)
            .ok_or_else(|| {
                EngineError::InvalidInput("failure.code must be a string".to_owned())
            })?
            .to_owned();
        let provider_retry_after_ms = failure_obj
            .get("providerRetryAfterMs")
            .and_then(Value::as_f64);

        if !self.is_code_retryable(&code, input.retry_policy.as_ref()) {
            return Ok(RetryDecision::GiveUp {
                reason: GiveUpReason::NonRetryable,
                max_retries: self.schedule.max_retries,
                code,
            });
        }

        if self.retries_so_far(&input.session_id, &input.provider) >= self.schedule.max_retries {
            return Ok(RetryDecision::GiveUp {
                reason: GiveUpReason::BudgetExhausted,
                max_retries: self.schedule.max_retries,
                code,
            });
        }

        let session_state = self.states.entry(input.session_id).or_default();
        let entry = session_state
            .entry(input.provider.clone())
            .or_insert_with(|| RetryEntry {
                retry: 0,
                retry_id: Uuid::new_v4().to_string(),
            });
        entry.retry += 1;
        let retry = entry.retry;
        let retry_id = entry.retry_id.clone();

        // Honor provider Retry-After only when positive, finite, and within this schedule's longest wait.
        let delay_ms = match provider_retry_after_ms {
            Some(delay) if delay.is_finite() && delay > 0.0 && delay <= self.schedule.max_scheduled_delay_ms => delay,
            _ => compute_delay_ms(&self.schedule, retry, input.random_unit),
        };

        let policy_key = self.schedule.policy_key.clone();
        let max_retries = self.schedule.max_retries;
        let retry_event_data = LlmRetryEventData {
            retry_id: retry_id.clone(),
            turn: input.turn,
            step: input.step,
            provider: input.provider,
            mode: "normal",
            policy_key: policy_key.clone(),
            retry,
            max_retries,
            delay_ms,
            failure: input.failure,
        };
        let retry_started_event_data = LlmRetryStartedEventData {
            retry_id: retry_id.clone(),
            turn: input.turn,
            step: input.step,
            retry,
        };

        Ok(RetryDecision::Retry(Box::new(RetryOutcome {
            delay_ms,
            retry,
            max_retries,
            retry_id,
            policy_key,
            retry_event_data,
            retry_started_event_data,
        })))
    }

    /// Drop retry counters for one session (step/turn/session boundary).
    pub fn clear_session(&mut self, session_id: &str) {
        self.states.remove(session_id);
    }

    /// Drop retry counters for all sessions.
    pub fn clear_all(&mut self) {
        self.states.clear();
    }
}
