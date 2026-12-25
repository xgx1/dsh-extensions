//! Pure resume decision policy ported from `dsh-resume-sessions`:
//! shutdown detection, goal holds, writer-held errors, session-event
//! disposition, and boot-sweep partitioning.

use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{HashMap, HashSet};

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
#[serde(rename_all = "camelCase")]
pub struct StoredHeader {
    pub id: String,
    #[serde(default)]
    pub origin: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_session: Option<String>,
}

/// A live agent observed in the host's Agents registry during sweep selection.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LiveAgent {
    pub id: String,
    #[serde(default)]
    pub status: Option<String>,
}

/// Partitioned tracked rows from a boot sweep.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResumeSelection {
    /// Sessions to cold-resume in deterministic order.
    pub resume: Vec<String>,
    /// Sessions to retire from SQLite (vanished, archived, archived root).
    pub drop: Vec<String>,
    /// Sessions already actively running in this host (skipped, row preserved).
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
    aborted_with_kind_value(reason, "disposed")
}

fn aborted_with_kind_value(reason: Option<&Value>, kind: &str) -> bool {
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

/// Whether a live agent still needs boot resume delivery. Only `running` is
/// active work in progress; `idle` or unreadable (`None`) must still resume.
pub fn live_agent_needs_resume(status: Option<&str>) -> bool {
    status != Some("running")
}

/// Whether a `resolveAgent` failure means another writer owns the session lock.
pub fn is_writer_held_error(code: Option<&str>, name: Option<&str>, message: Option<&str>) -> bool {
    if code == Some("session/writer-held") || name == Some("SessionAlreadyOwnedError") {
        return true;
    }
    message.is_some_and(|msg| {
        msg.contains("session/writer-held") || msg.contains("SessionAlreadyOwnedError")
    })
}

/// Decide how to update tracking for one session event.
/// Subagent children are tracked too; at host shutdown they end `aborted`/`parent`
/// (shortcut: an ancestor's tool interrupt uses the same reason and is also resumed
/// on the next boot), while a user stop (`aborted`/`user`) still retires the row.
pub fn decide_session_event(
    origin: Option<&str>,
    event_type: &str,
    reason: Option<&Value>,
) -> EventDecision {
    match event_type {
        "turn/start" => EventDecision::Kept,
        "turn/end" => {
            if interrupted_by_shutdown_value(reason)
                || (origin == Some("subagent") && aborted_with_kind_value(reason, "parent"))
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
/// preserving the tracked order.
pub fn partition_resumes_with_agents(
    tracked: &[String],
    headers: Option<&[StoredHeader]>,
    archived_ids: &[String],
    live_ids: &[String],
    live_agents: &[LiveAgent],
) -> ResumeSelection {
    let header_map: Option<HashMap<&str, &StoredHeader>> =
        headers.map(|list| list.iter().map(|h| (h.id.as_str(), h)).collect());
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
        let root = match &header_map {
            Some(map) => {
                if map.get(key).is_none() {
                    selection.drop.push(id.clone());
                    continue;
                }
                root_id(key, map)
            }
            None => key,
        };
        if archived.contains(key) || archived.contains(root) {
            selection.drop.push(id.clone());
        } else if live_running.contains(key) {
            selection.live.push(id.clone());
        } else {
            selection.resume.push(id.clone());
        }
    }
    selection
}

/// Topmost stored ancestor of `id` through `parentSession` edges (cycle-guarded).
fn root_id<'a>(id: &'a str, map: &HashMap<&'a str, &'a StoredHeader>) -> &'a str {
    let mut current = id;
    for _ in 0..64 {
        let Some(header) = map.get(current) else {
            break;
        };
        let Some(parent) = header.parent_session.as_deref() else {
            break;
        };
        if !map.contains_key(parent) {
            break;
        }
        current = parent;
    }
    current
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

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn shutdown_detection_matches_only_aborted_disposed() {
        let shutdown = TurnEndReason {
            kind: "aborted".into(),
            reason: Some(InnerReason {
                kind: Some("disposed".into()),
            }),
        };
        assert!(interrupted_by_shutdown(Some(&shutdown)));
        assert!(!interrupted_by_shutdown(None));
        assert!(!interrupted_by_shutdown(Some(&TurnEndReason {
            kind: "aborted".into(),
            reason: Some(InnerReason {
                kind: Some("user".into()),
            }),
        })));

        assert!(interrupted_by_shutdown_value(Some(
            &json!({"kind": "aborted", "reason": {"kind": "disposed"}})
        )));
        assert!(!interrupted_by_shutdown_value(Some(
            &json!({"kind": "completed"})
        )));
        assert!(!interrupted_by_shutdown_value(Some(
            &json!({"kind": "aborted", "reason": {"kind": "cancelled"}})
        )));
        assert!(!interrupted_by_shutdown_value(None));
    }

    #[test]
    fn goal_blocks_and_live_agent_and_writer_held_rules() {
        assert!(goal_blocks_resume(Some("paused")));
        assert!(goal_blocks_resume(Some("blocked")));
        assert!(!goal_blocks_resume(Some("active")));
        assert!(!goal_blocks_resume(Some("complete")));
        assert!(!goal_blocks_resume(None));

        assert!(!live_agent_needs_resume(Some("running")));
        assert!(live_agent_needs_resume(Some("idle")));
        assert!(live_agent_needs_resume(None));

        assert!(is_writer_held_error(
            Some("session/writer-held"),
            None,
            None
        ));
        assert!(is_writer_held_error(
            None,
            Some("SessionAlreadyOwnedError"),
            None
        ));
        assert!(is_writer_held_error(
            None,
            None,
            Some("wrapped session/writer-held failure")
        ));
        assert!(!is_writer_held_error(
            Some("OTHER"),
            Some("Error"),
            Some("network timeout")
        ));
    }

    #[test]
    fn decide_session_event_tracks_subagent_children_and_keeps_shutdown_turns() {
        assert_eq!(
            decide_session_event(Some("subagent"), "turn/start", None),
            EventDecision::Kept
        );
        assert_eq!(
            decide_session_event(Some("side"), "turn/start", None),
            EventDecision::Kept
        );
        assert_eq!(
            decide_session_event(None, "turn/start", None),
            EventDecision::Kept
        );
        assert_eq!(
            decide_session_event(None, "turn/end", Some(&json!({"kind": "completed"}))),
            EventDecision::Dropped
        );
        assert_eq!(
            decide_session_event(
                None,
                "turn/end",
                Some(&json!({"kind": "aborted", "reason": {"kind": "disposed"}}))
            ),
            EventDecision::Kept
        );
        assert_eq!(
            decide_session_event(
                Some("subagent"),
                "turn/end",
                Some(&json!({"kind": "aborted", "reason": {"kind": "parent"}}))
            ),
            EventDecision::Kept
        );
        assert_eq!(
            decide_session_event(
                None,
                "turn/end",
                Some(&json!({"kind": "aborted", "reason": {"kind": "parent"}}))
            ),
            EventDecision::Dropped
        );
        assert_eq!(
            decide_session_event(
                Some("subagent"),
                "turn/end",
                Some(&json!({"kind": "aborted", "reason": {"kind": "user"}}))
            ),
            EventDecision::Dropped
        );
        assert_eq!(
            decide_session_event(
                Some("subagent"),
                "turn/end",
                Some(&json!({"kind": "completed"}))
            ),
            EventDecision::Dropped
        );
        assert_eq!(
            decide_session_event(None, "message/delta", None),
            EventDecision::Ignored
        );
    }

    #[test]
    fn partition_resumes_preserves_order_and_respects_idle_agents() {
        let tracked: Vec<String> = vec![
            "s-resume".into(),
            "s-idle-agent".into(),
            "s-running".into(),
            "s-archived".into(),
            "s-subagent".into(),
            "s-archived-child".into(),
            "s-vanished".into(),
        ];
        let headers = vec![
            StoredHeader {
                id: "s-resume".into(),
                origin: None,
                parent_session: None,
            },
            StoredHeader {
                id: "s-idle-agent".into(),
                origin: None,
                parent_session: None,
            },
            StoredHeader {
                id: "s-running".into(),
                origin: None,
                parent_session: None,
            },
            StoredHeader {
                id: "s-archived".into(),
                origin: None,
                parent_session: None,
            },
            StoredHeader {
                id: "s-subagent".into(),
                origin: Some("subagent".into()),
                parent_session: Some("s-resume".into()),
            },
            StoredHeader {
                id: "s-archived-child".into(),
                origin: Some("subagent".into()),
                parent_session: Some("s-archived".into()),
            },
        ];
        let archived = vec!["s-archived".to_string()];
        let live_agents = vec![
            LiveAgent {
                id: "s-idle-agent".into(),
                status: Some("idle".into()),
            },
            LiveAgent {
                id: "s-running".into(),
                status: Some("running".into()),
            },
        ];
        let sel =
            partition_resumes_with_agents(&tracked, Some(&headers), &archived, &[], &live_agents);
        assert_eq!(sel.resume, vec!["s-resume", "s-idle-agent", "s-subagent"]);
        assert_eq!(sel.live, vec!["s-running"]);
        assert_eq!(
            sel.drop,
            vec!["s-archived", "s-archived-child", "s-vanished"]
        );

        let plain = partition_resumes(&["a".into(), "b".into()], None, &[], &["b".into()]);
        assert_eq!(plain.resume, vec!["a"]);
        assert_eq!(plain.live, vec!["b"]);
        assert!(plain.drop.is_empty());
    }
}
