//! Retry schedule configuration validation, canonical policy key encoding,
//! and tiered delay / jitter calculation.

use std::collections::HashSet;

use serde::{Deserialize, Serialize, Serializer};
use serde_json::{Number, Value};

/// Default diagnostic prefix for configuration validation errors.
pub const DEFAULT_CONFIG_PATH: &str = "llm-retry-schedule config";

/// Retry budget applied when the configuration omits `maxRetries`.
pub const DEFAULT_MAX_RETRIES: u64 = 1000;

/// Jitter applied when the configuration omits `jitterRatio`.
pub const DEFAULT_JITTER_RATIO: f64 = 0.0;

/// Largest delay `setTimeout` accepts (2^31 - 1 ms), matching the harness timer bound.
pub const MAX_TIMER_DELAY_MS: f64 = 2_147_483_647.0;

/// JavaScript `Number.MAX_SAFE_INTEGER` (2^53 - 1).
pub const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;

/// Default tiered delay table: retries 1-4 wait 5s, 5-19 wait 10s, 20+ wait 60s.
pub const DEFAULT_SCHEDULE: &[ScheduleTier] = &[
    ScheduleTier { from_retry: 1, delay_ms: 5_000.0 },
    ScheduleTier { from_retry: 5, delay_ms: 10_000.0 },
    ScheduleTier { from_retry: 20, delay_ms: 60_000.0 },
];

/// Default failure codes owned when neither config nor provider policy specifies a set.
pub const DEFAULT_RETRYABLE_CODES: &[&str] = &[
    "EMPTY_RESPONSE",
    "INVALID_TOOL_ARGUMENTS",
    "RATE_LIMIT",
    "SERVER",
    "TIMEOUT",
    "TRANSPORT",
    "QUOTA",
];

const CONFIG_KEYS: &[&str] = &["maxRetries", "schedule", "retryableCodes", "jitterRatio"];
const TIER_KEYS: &[&str] = &["fromRetry", "delayMs"];

/// Validation error returned when a schedule configuration is invalid.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[error("{0}")]
pub struct ScheduleError(pub String);

/// One tier in the ascending delay table.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScheduleTier {
    /// 1-based retry number from which this delay applies.
    pub from_retry: u64,
    /// Delay in milliseconds before sending the retry.
    #[serde(serialize_with = "serialize_js_number")]
    pub delay_ms: f64,
}

/// Validated, immutable retry schedule captured when configured.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolvedRetrySchedule {
    pub max_retries: u64,
    pub tiers: Vec<ScheduleTier>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub retryable_codes: Option<Vec<String>>,
    #[serde(serialize_with = "serialize_js_number")]
    pub jitter_ratio: f64,
    pub policy_key: String,
    #[serde(serialize_with = "serialize_js_number")]
    pub max_scheduled_delay_ms: f64,
}

impl Default for ResolvedRetrySchedule {
    fn default() -> Self {
        let tiers = DEFAULT_SCHEDULE.to_vec();
        let policy_key = build_policy_key(DEFAULT_MAX_RETRIES, &tiers, None, DEFAULT_JITTER_RATIO);
        let max_scheduled_delay_ms = max_scheduled_delay(&tiers);
        Self {
            max_retries: DEFAULT_MAX_RETRIES,
            tiers,
            retryable_codes: None,
            jitter_ratio: DEFAULT_JITTER_RATIO,
            policy_key,
            max_scheduled_delay_ms,
        }
    }
}

/// Format a finite `f64` to a JSON number matching JavaScript's `JSON.stringify`
/// (integral values serialize without `.0`, `-0.0` normalizes to `0`).
pub(crate) fn js_json_number(value: f64) -> Option<Number> {
    if !value.is_finite() {
        return None;
    }
    if value == 0.0 {
        return Some(Number::from(0_u64));
    }
    if value.fract() == 0.0
        && value >= -(MAX_SAFE_INTEGER as f64)
        && value <= MAX_SAFE_INTEGER as f64
    {
        if value > 0.0 {
            return Some(Number::from(value as u64));
        }
        return Some(Number::from(value as i64));
    }
    Number::from_f64(value)
}

pub(crate) fn serialize_js_number<S>(value: &f64, serializer: S) -> Result<S::Ok, S::Error>
where
    S: Serializer,
{
    match js_json_number(*value) {
        Some(num) => num.serialize(serializer),
        None => serializer.serialize_none(),
    }
}

fn parse_safe_nonneg_int(value: &Value) -> Option<u64> {
    let num = value.as_number()?;
    if let Some(u) = num.as_u64() {
        return (u <= MAX_SAFE_INTEGER).then_some(u);
    }
    if let Some(i) = num.as_i64() {
        return (i >= 0 && (i as u64) <= MAX_SAFE_INTEGER).then_some(i as u64);
    }
    let f = num.as_f64()?;
    if f.is_finite() && f >= 0.0 && f.fract() == 0.0 && f <= MAX_SAFE_INTEGER as f64 {
        Some(f as u64)
    } else {
        None
    }
}

fn positive_finite_delay(value: Option<&Value>, path: &str) -> Result<f64, ScheduleError> {
    let delay = value
        .and_then(Value::as_f64)
        .filter(|v| v.is_finite() && *v > 0.0)
        .ok_or_else(|| ScheduleError(format!("{path} must be a positive finite number")))?;
    if delay > MAX_TIMER_DELAY_MS {
        return Err(ScheduleError(format!(
            "{path} must be no greater than {}",
            MAX_TIMER_DELAY_MS as u64
        )));
    }
    Ok(delay)
}

fn reject_unknown_keys(
    map: &serde_json::Map<String, Value>,
    allowed: &[&str],
    path: &str,
) -> Result<(), ScheduleError> {
    for key in map.keys() {
        if !allowed.contains(&key.as_str()) {
            return Err(ScheduleError(format!("{path}: unknown key \"{key}\"")));
        }
    }
    Ok(())
}

fn resolve_tiers(input: Option<&Value>, path: &str) -> Result<Vec<ScheduleTier>, ScheduleError> {
    let Some(raw) = input else {
        return Ok(DEFAULT_SCHEDULE.to_vec());
    };
    let items = raw.as_array().filter(|arr| !arr.is_empty()).ok_or_else(|| {
        ScheduleError(format!(
            "{path} must be a non-empty list of {{ fromRetry, delayMs }} entries"
        ))
    })?;

    let mut tiers = Vec::with_capacity(items.len());
    let mut previous = 0_u64;
    for (index, item) in items.iter().enumerate() {
        let tier_path = format!("{path}[{index}]");
        let map = item
            .as_object()
            .ok_or_else(|| ScheduleError(format!("{tier_path} must be an object")))?;
        reject_unknown_keys(map, TIER_KEYS, &tier_path)?;

        let from_retry = map
            .get("fromRetry")
            .and_then(parse_safe_nonneg_int)
            .filter(|&n| n >= 1)
            .ok_or_else(|| {
                ScheduleError(format!("{tier_path}.fromRetry must be an integer of at least 1"))
            })?;
        if index == 0 && from_retry != 1 {
            return Err(ScheduleError(format!(
                "{path}[0].fromRetry must be 1 so the first retry has a wait"
            )));
        }
        if from_retry <= previous {
            return Err(ScheduleError(format!(
                "{tier_path}.fromRetry must be greater than the previous tier's fromRetry"
            )));
        }
        previous = from_retry;
        let delay_ms = positive_finite_delay(map.get("delayMs"), &format!("{tier_path}.delayMs"))?;
        tiers.push(ScheduleTier { from_retry, delay_ms });
    }
    Ok(tiers)
}

fn resolve_codes(input: Option<&Value>, path: &str) -> Result<Option<Vec<String>>, ScheduleError> {
    let Some(raw) = input else {
        return Ok(None);
    };
    let items = raw.as_array().filter(|arr| !arr.is_empty()).ok_or_else(|| {
        ScheduleError(format!("{path} must be a non-empty list of failure codes"))
    })?;
    let mut seen = HashSet::with_capacity(items.len());
    let mut codes = Vec::with_capacity(items.len());
    for item in items {
        let code = item
            .as_str()
            .filter(|s| !s.is_empty())
            .ok_or_else(|| ScheduleError(format!("{path} must contain only non-empty strings")))?;
        if !seen.insert(code) {
            return Err(ScheduleError(format!("{path} must not contain duplicates")));
        }
        codes.push(code.to_owned());
    }
    Ok(Some(codes))
}

/// Build the canonical JSON `policyKey` matching the original TS format:
/// `JSON.stringify([maxRetries, tiers.map(t => [t.fromRetry, t.delayMs]), sortedCodes, jitterRatio])`.
pub fn build_policy_key(
    max_retries: u64,
    tiers: &[ScheduleTier],
    retryable_codes: Option<&[String]>,
    jitter_ratio: f64,
) -> String {
    let tier_values: Vec<Value> = tiers
        .iter()
        .map(|tier| {
            let delay = js_json_number(tier.delay_ms)
                .map(Value::Number)
                .unwrap_or(Value::Null);
            Value::Array(vec![Value::Number(Number::from(tier.from_retry)), delay])
        })
        .collect();
    let sorted_codes = match retryable_codes {
        None => Value::Null,
        Some(codes) => {
            let mut sorted: Vec<&str> = codes.iter().map(String::as_str).collect();
            // Match JavaScript Array.prototype.sort() UTF-16 code-unit order.
            sorted.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
            Value::Array(
                sorted
                    .into_iter()
                    .map(|code| Value::String(code.to_owned()))
                    .collect(),
            )
        }
    };
    let jitter = js_json_number(jitter_ratio)
        .map(Value::Number)
        .unwrap_or(Value::Null);
    Value::Array(vec![
        Value::Number(Number::from(max_retries)),
        Value::Array(tier_values),
        sorted_codes,
        jitter,
    ])
    .to_string()
}

/// Validate and resolve one plugin configuration.
/// `None` represents omitted/`undefined` config and selects every default.
pub fn resolve_schedule(
    raw_config: Option<&Value>,
    path: &str,
) -> Result<ResolvedRetrySchedule, ScheduleError> {
    let Some(raw) = raw_config else {
        return Ok(ResolvedRetrySchedule::default());
    };
    let map = raw
        .as_object()
        .ok_or_else(|| ScheduleError(format!("{path} must be an object")))?;
    reject_unknown_keys(map, CONFIG_KEYS, path)?;

    let max_retries = match map.get("maxRetries") {
        None => DEFAULT_MAX_RETRIES,
        Some(v) => parse_safe_nonneg_int(v).ok_or_else(|| {
            ScheduleError(format!("{path}.maxRetries must be a non-negative integer"))
        })?,
    };
    let tiers = resolve_tiers(map.get("schedule"), &format!("{path}.schedule"))?;
    let retryable_codes = resolve_codes(map.get("retryableCodes"), &format!("{path}.retryableCodes"))?;
    let jitter_ratio = match map.get("jitterRatio") {
        None => DEFAULT_JITTER_RATIO,
        Some(v) => {
            let ratio = v
                .as_f64()
                .filter(|r| r.is_finite() && (0.0..=1.0).contains(r))
                .ok_or_else(|| {
                    ScheduleError(format!("{path}.jitterRatio must be a number between 0 and 1"))
                })?;
            if ratio == 0.0 { 0.0 } else { ratio }
        }
    };

    let policy_key = build_policy_key(
        max_retries,
        &tiers,
        retryable_codes.as_deref(),
        jitter_ratio,
    );
    let max_scheduled_delay_ms = max_scheduled_delay(&tiers);
    Ok(ResolvedRetrySchedule {
        max_retries,
        tiers,
        retryable_codes,
        jitter_ratio,
        policy_key,
        max_scheduled_delay_ms,
    })
}

/// Largest wait across the resolved schedule tiers.
pub fn max_scheduled_delay(tiers: &[ScheduleTier]) -> f64 {
    tiers
        .iter()
        .fold(0.0_f64, |acc, tier| acc.max(tier.delay_ms))
}

/// Resolve the wait in milliseconds before a 1-based retry index, applying
/// symmetric jitter from `random_unit` (clamped to `[0.0, 1.0]`, non-finite/None -> `0.5`)
/// and clamping the final result to `[0.0, MAX_TIMER_DELAY_MS]`.
pub fn compute_delay_ms(
    schedule: &ResolvedRetrySchedule,
    retry_index: u64,
    random_unit: Option<f64>,
) -> f64 {
    let Some(first) = schedule.tiers.first() else {
        return 0.0;
    };
    let mut tier = *first;
    for candidate in &schedule.tiers {
        if retry_index < candidate.from_retry {
            break;
        }
        tier = *candidate;
    }
    let sample = match random_unit {
        Some(raw) if raw.is_finite() => raw.clamp(0.0, 1.0),
        _ => 0.5,
    };
    let jitter = 1.0 - schedule.jitter_ratio + 2.0 * schedule.jitter_ratio * sample;
    let computed = (tier.delay_ms * jitter).clamp(0.0, MAX_TIMER_DELAY_MS);
    if computed == 0.0 { 0.0 } else { computed }
}
