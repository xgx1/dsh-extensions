//! Pure resume decision policy: shutdown detection, goal holds, writer-held
//! errors, session-event disposition, and sweep partitioning.

use std::collections::{HashMap, HashSet};

use serde::{Deserialize, Serialize};
use serde_json::Value;

/// Nested abort reason inside a `turn/end` payload.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct InnerReason {
    #[serde(default)]
    pub kind: Option<String>,
}

/// A `turn/end` reason, read only for the host-stop case.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct TurnEndReason {
    #[serde(default)]
    pub kind: String,
    #[serde(default)]
    pub reason: Option<InnerReason>,
}

/// Stored session header fields used during sweep selection.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct StoredHeader {
    pub id: String,
    #[serde(default)]
    pub origin: Option<String>,
}

/// A live agent observed in the host's Agents registry during sweep selection.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LiveAgent {
    pub id: String,
    #[serde(default)]
    pub status: Option<String>,
}

/// Partitioned tracked rows from a boot sweep.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ResumeSelection {
    /// Sessions to cold-resume in deterministic order.
    pub resume: Vec<String>,
    /// Sessions to retire from SQLite (vanished, unknown origin, archived).
    pub drop: Vec<String>,
    /// Sessions already live in this host (skipped, row preserved).
    pub live: Vec<String>,
}

/// Disposition of one incoming `session/event`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum EventDecision {
    Kept,
    Dropped,
    Ignored,
}

/// Whether a typed `turn/end` reason represents host shutdown (`aborted`/`disposed`).
pub fn interrupted_by_shutdown(reason: Option<&TurnEndReason>) -> bool {
    matches!(
        reason,
        Some(r) if r.kind == "aborted"
            && r.reason.as_ref().and_then(|inner| inner.kind.as_deref()) == Some("disposed")
    )
}

/// Lenient JSON variant of [`interrupted_by_shutdown`] for raw DSH event payloads.
pub fn interrupted_by_shutdown_value(reason: Option<&Value>) -> bool {
    aborted_with_kind(reason, "disposed")
}

fn aborted_with_kind(reason: Option<&Value>, kind: &str) -> bool {
    let Some(obj) = reason.and_then(Value::as_object) else {
        return false;
    };
    if obj.get("kind").and_then(Value::as_str) != Some("aborted") {
        return false;
    }
    obj.get("reason")
        .and_then(Value::as_object)
        .and_then(|inner| inner.get("kind"))
        .and_then(Value::as_str)
        == Some(kind)
}

/// Only `paused` and `blocked` goals deliberately hold a session; `active`,
/// `complete`, and absent goals allow resume.
pub fn goal_blocks_resume(phase: Option<&str>) -> bool {
    matches!(phase, Some("paused" | "blocked"))
}

/// Whether a live agent still needs the boot resume delivery.
/// Being loaded is not proof of working: a startup hook seed loads a stored
/// conversation in `idle` state without opening a turn. Only `running` (an
/// active turn or post-turn maintenance) is real work in progress; an `idle`
/// or unreadable (`None`) status must still be resumed so the conversation is
/// never parked forever.
pub fn live_agent_needs_resume(status: Option<&str>) -> bool {
    status != Some("running")
}

/// Whether a `resolveAgent` failure means another writer owns the session lock.
pub fn is_writer_held_error(
    code: Option<&str>,
    name: Option<&str>,
    message: Option<&str>,
) -> bool {
    if code == Some("session/writer-held") || name == Some("SessionAlreadyOwnedError") {
        return true;
    }
    message.is_some_and(|msg| {
        msg.contains("session/writer-held") || msg.contains("SessionAlreadyOwnedError")
    })
}

/// Decide how to update tracking for one session event.
/// shortcut: parent interrupts and shutdown look alike until the host distinguishes them.
pub fn decide_session_event(
    origin: Option<&str>,
    event_type: &str,
    reason: Option<&Value>,
) -> EventDecision {
    if !matches!(origin, None | Some("subagent" | "side" | "rewind")) {
        return EventDecision::Ignored;
    }
    match event_type {
        "turn/start" => EventDecision::Kept,
        "turn/end" => {
            if interrupted_by_shutdown_value(reason)
                || (origin == Some("subagent") && aborted_with_kind(reason, "parent"))
            {
                EventDecision::Kept
            } else {
                EventDecision::Dropped
            }
        }
        _ => EventDecision::Ignored,
    }
}

/// Partition tracked session IDs into `resume`, `drop`, and `live` sets while
/// preserving the tracked order. `live_ids` are sessions known to be actively
/// running; `live_agents` carry their optional status and only skip when
/// `!live_agent_needs_resume(agent.status)`.
pub fn partition_resumes_with_agents(
    tracked: &[String],
    headers: Option<&[StoredHeader]>,
    archived_ids: &[String],
    live_ids: &[String],
    live_agents: &[LiveAgent],
) -> ResumeSelection {
    let header_map: Option<HashMap<&str, Option<&str>>> = headers.map(|list| {
        list.iter()
            .map(|h| (h.id.as_str(), h.origin.as_deref()))
            .collect()
    });
    let archived: HashSet<&str> = archived_ids.iter().map(String::as_str).collect();
    let mut live_running: HashSet<&str> = live_ids.iter().map(String::as_str).collect();
    for agent in live_agents {
        if !live_agent_needs_resume(agent.status.as_deref()) {
            live_running.insert(agent.id.as_str());
        }
    }

    let mut selection = ResumeSelection::default();
    for id in tracked {
        let key = id.as_str();
        let header_disqualifies = match &header_map {
            Some(map) => match map.get(key) {
                None => true,
                Some(origin) => !matches!(origin, None | Some("subagent" | "side" | "rewind")),
            },
            None => false,
        };
        if header_disqualifies || archived.contains(key) {
            selection.drop.push(id.clone());
        } else if live_running.contains(key) {
            selection.live.push(id.clone());
        } else {
            selection.resume.push(id.clone());
        }
    }
    selection
}

/// Partition tracked session IDs using an explicit list of already-running IDs.
pub fn partition_resumes(
    tracked: &[String],
    headers: Option<&[StoredHeader]>,
    archived_ids: &[String],
    live_ids: &[String],
) -> ResumeSelection {
    partition_resumes_with_agents(tracked, headers, archived_ids, live_ids, &[])
}
