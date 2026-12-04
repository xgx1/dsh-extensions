use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::cmp::Ordering;
use std::collections::HashMap;
use std::fmt;

use crate::render::{
    escape_html, md_inline_code, render_markdown_safe_html, sanitize_heading, REPORT_HTML_STYLE,
};

const SHORT_ID_LENGTH: usize = 8;
const TITLE_MAX_CHARS: usize = 60;
const REPORT_LIMIT: usize = 5;

/// Managed conversation card status (compatible with `managed.ts`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum ManagedStatus {
    #[serde(rename = "paused")]
    Paused,
    #[serde(rename = "problem")]
    Problem,
    #[serde(rename = "in-progress")]
    InProgress,
    #[serde(rename = "done")]
    Done,
}

impl ManagedStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            ManagedStatus::Paused => "paused",
            ManagedStatus::Problem => "problem",
            ManagedStatus::InProgress => "in-progress",
            ManagedStatus::Done => "done",
        }
    }

    /// Canonical display ordering (`STATUS_ORDER`): paused -> problem -> in-progress -> done.
    pub fn order(self) -> u8 {
        match self {
            ManagedStatus::Paused => 0,
            ManagedStatus::Problem => 1,
            ManagedStatus::InProgress => 2,
            ManagedStatus::Done => 3,
        }
    }
}

impl fmt::Display for ManagedStatus {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

/// One pending question item extracted from `session_manager` state.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ManagedQuestionItem {
    pub id: String,
    pub question: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub header: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub options: Option<Vec<String>>,
}

/// Most recent pending question batch for a managed worker (matches `managed.ts` `card.question`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ManagedQuestionSummary {
    pub id: String,
    pub items: Vec<ManagedQuestionItem>,
}

/// Summary of the latest explicit report overlaid from manager session events.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ManagedReportSummary {
    pub kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub outcome: Option<String>,
    pub summary: String,
}

/// Managed conversation card (camelCase JSON compatible with legacy `managed.ts`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ManagedCard {
    pub worker_id: String,
    pub manager_id: String,
    pub workspace_id: String,
    pub preset: String,
    pub title: String,
    pub status: ManagedStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub question: Option<ManagedQuestionSummary>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pending_questions: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_turn_outcome: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub latest_report: Option<ManagedReportSummary>,
}

/// Managed view envelope returned by `/plugins/dsh-task-manager/managed`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ManagedView {
    pub cards: Vec<ManagedCard>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unavailable: Option<bool>,
}

fn non_empty_str(v: Option<&Value>) -> Option<&str> {
    v.and_then(Value::as_str).filter(|s| !s.is_empty())
}

fn as_i64_metric(v: Option<&Value>) -> Option<i64> {
    let v = v?;
    if let Some(i) = v.as_i64() {
        return Some(i);
    }
    if let Some(u) = v.as_u64() {
        return i64::try_from(u).ok();
    }
    if let Some(f) = v.as_f64()
        && f.is_finite()
        && (i64::MIN as f64) <= f
        && f <= (i64::MAX as f64)
    {
        return Some(f.trunc() as i64);
    }
    None
}

fn short_id(session_id: &str) -> String {
    let stripped = session_id.strip_prefix("session-").unwrap_or(session_id);
    let base = if stripped.is_empty() {
        session_id
    } else {
        stripped
    };
    base.chars().take(SHORT_ID_LENGTH).collect()
}

fn truncate_chars(s: &str, max_chars: usize) -> String {
    let mut iter = s.chars();
    let prefix: String = iter.by_ref().take(max_chars).collect();
    if iter.next().is_some() {
        format!("{prefix}…")
    } else {
        prefix
    }
}

fn title_for(worker_id: &str, creations: Option<&serde_json::Map<String, Value>>) -> String {
    if let Some(map) = creations {
        for value in map.values() {
            let Some(obj) = value.as_object() else {
                continue;
            };
            if non_empty_str(obj.get("workerId")) != Some(worker_id) {
                continue;
            }
            let Some(message) = non_empty_str(obj.get("message")) else {
                continue;
            };
            if let Some(first) = message.lines().map(str::trim).find(|line| !line.is_empty()) {
                return truncate_chars(first, TITLE_MAX_CHARS);
            }
        }
    }
    short_id(worker_id)
}

/// Natural-order string comparator so ids like `"q10"` sort after `"q2"`.
fn natural_cmp(a: &str, b: &str) -> Ordering {
    let (mut ai, mut bi) = (a.chars().peekable(), b.chars().peekable());
    loop {
        match (ai.peek(), bi.peek()) {
            (None, None) => return Ordering::Equal,
            (None, Some(_)) => return Ordering::Less,
            (Some(_), None) => return Ordering::Greater,
            (Some(&ac), Some(&bc)) if ac.is_ascii_digit() && bc.is_ascii_digit() => {
                let mut an = String::new();
                while let Some(&c) = ai.peek() {
                    if c.is_ascii_digit() {
                        an.push(c);
                        ai.next();
                    } else {
                        break;
                    }
                }
                let mut bn = String::new();
                while let Some(&c) = bi.peek() {
                    if c.is_ascii_digit() {
                        bn.push(c);
                        bi.next();
                    } else {
                        break;
                    }
                }
                let at = an.trim_start_matches('0');
                let bt = bn.trim_start_matches('0');
                let ord = at
                    .len()
                    .cmp(&bt.len())
                    .then_with(|| at.cmp(bt))
                    .then_with(|| an.len().cmp(&bn.len()));
                if ord != Ordering::Equal {
                    return ord;
                }
            }
            (Some(&ac), Some(&bc)) => {
                if ac != bc {
                    return ac.cmp(&bc);
                }
                ai.next();
                bi.next();
            }
        }
    }
}

fn extract_question_timestamp(obj: &serde_json::Map<String, Value>) -> Option<i64> {
    ["updatedAt", "createdAt", "at", "timestamp"]
        .iter()
        .filter_map(|key| as_i64_metric(obj.get(*key)))
        .max()
}

struct PendingCandidate {
    summary: ManagedQuestionSummary,
    timestamp: Option<i64>,
    seq: Option<i64>,
    generation: Option<i64>,
    map_key: String,
}

fn cmp_candidate_recency(a: &PendingCandidate, b: &PendingCandidate) -> Ordering {
    a.timestamp
        .cmp(&b.timestamp)
        .then_with(|| a.seq.cmp(&b.seq))
        .then_with(|| a.generation.cmp(&b.generation))
        .then_with(|| natural_cmp(&a.summary.id, &b.summary.id))
        .then_with(|| natural_cmp(&a.map_key, &b.map_key))
}

fn parse_question_items(raw: Option<&Value>) -> Vec<ManagedQuestionItem> {
    let Some(arr) = raw.and_then(Value::as_array) else {
        return Vec::new();
    };
    let mut items = Vec::new();
    for item in arr {
        let Some(obj) = item.as_object() else {
            continue;
        };
        let Some(id) = non_empty_str(obj.get("id")) else {
            continue;
        };
        let Some(question) = non_empty_str(obj.get("question")) else {
            continue;
        };
        let header = non_empty_str(obj.get("header")).map(ToString::to_string);
        let options = obj
            .get("options")
            .and_then(Value::as_array)
            .map(|opts| {
                opts.iter()
                    .filter_map(|opt| opt.as_object().and_then(|o| non_empty_str(o.get("label"))))
                    .map(ToString::to_string)
                    .collect::<Vec<_>>()
            })
            .filter(|v| !v.is_empty());
        items.push(ManagedQuestionItem {
            id: id.to_string(),
            question: question.to_string(),
            header,
            options,
        });
    }
    items
}

/// Find the MOST RECENT unanswered pending question for `worker_id` AND total count of
/// pending question items across all pending records for that worker (fixes I7).
fn question_for(
    worker_id: &str,
    questions: Option<&Value>,
) -> (Option<ManagedQuestionSummary>, usize) {
    let Some(questions_val) = questions else {
        return (None, 0);
    };

    let mut total_pending_items: usize = 0;
    let mut latest: Option<PendingCandidate> = None;

    let mut visit = |map_key: String, value: &Value| {
        let Some(obj) = value.as_object() else {
            return;
        };
        if non_empty_str(obj.get("workerId")) != Some(worker_id) {
            return;
        }
        if non_empty_str(obj.get("status")) != Some("pending") {
            return;
        }
        let items = parse_question_items(obj.get("questions"));
        if items.is_empty() {
            return;
        }
        total_pending_items += items.len();
        let id = non_empty_str(obj.get("id"))
            .unwrap_or(worker_id)
            .to_string();
        let candidate = PendingCandidate {
            summary: ManagedQuestionSummary { id, items },
            timestamp: extract_question_timestamp(obj),
            seq: as_i64_metric(obj.get("seq")),
            generation: as_i64_metric(obj.get("generation")),
            map_key,
        };
        match &latest {
            None => latest = Some(candidate),
            Some(current) => {
                if cmp_candidate_recency(&candidate, current) != Ordering::Less {
                    latest = Some(candidate);
                }
            }
        }
    };

    match questions_val {
        Value::Object(map) => {
            for (k, v) in map {
                visit(k.clone(), v);
            }
        }
        Value::Array(arr) => {
            for (idx, v) in arr.iter().enumerate() {
                visit(idx.to_string(), v);
            }
        }
        _ => {}
    }

    (latest.map(|c| c.summary), total_pending_items)
}

/// Sort cards by canonical `STATUS_ORDER`, then by title, then by workerId.
pub(crate) fn sort_managed_cards(cards: &mut [ManagedCard]) {
    cards.sort_by(|a, b| {
        a.status
            .order()
            .cmp(&b.status.order())
            .then_with(|| a.title.cmp(&b.title))
            .then_with(|| a.worker_id.cmp(&b.worker_id))
    });
}

/// Wrap `read_managed_cards` with the `unavailable` sentinel when the `session_manager`
/// storage domain is absent (`None` or non-object).
pub fn read_managed_view(raw_state: Option<&Value>) -> ManagedView {
    match raw_state {
        Some(val) if val.is_object() => ManagedView {
            cards: read_managed_cards(val),
            unavailable: None,
        },
        _ => ManagedView {
            cards: Vec::new(),
            unavailable: Some(true),
        },
    }
}

/// Derive managed conversation cards from `session_manager` global state (fixes I7).
pub fn read_managed_cards(raw_state: &Value) -> Vec<ManagedCard> {
    let Some(state) = raw_state.as_object() else {
        return Vec::new();
    };
    let Some(links) = state.get("links").and_then(Value::as_object) else {
        return Vec::new();
    };
    let creations = state.get("creations").and_then(Value::as_object);
    let questions = state.get("questions");

    let mut cards = Vec::new();
    for value in links.values() {
        let Some(link) = value.as_object() else {
            continue;
        };
        let Some(worker_id) = non_empty_str(link.get("workerId")) else {
            continue;
        };
        let Some(manager_id) = non_empty_str(link.get("managerId")) else {
            continue;
        };
        if link.get("detached").and_then(Value::as_bool) == Some(true) {
            continue;
        }
        let (question, total_pending) = question_for(worker_id, questions);
        let status = if link.get("paused").and_then(Value::as_bool) == Some(true) {
            ManagedStatus::Paused
        } else {
            ManagedStatus::InProgress
        };
        cards.push(ManagedCard {
            worker_id: worker_id.to_string(),
            manager_id: manager_id.to_string(),
            workspace_id: non_empty_str(link.get("workspaceId"))
                .unwrap_or("")
                .to_string(),
            preset: non_empty_str(link.get("agentPreset"))
                .unwrap_or("")
                .to_string(),
            title: title_for(worker_id, creations),
            status,
            question,
            pending_questions: if total_pending > 0 {
                Some(total_pending)
            } else {
                None
            },
            last_turn_outcome: None,
            latest_report: None,
        });
    }
    sort_managed_cards(&mut cards);
    cards
}

fn routed_event_body(event: &Value) -> Option<(String, String)> {
    let obj = event.as_object()?;
    if non_empty_str(obj.get("type")) != Some("user/message") {
        return None;
    }
    let data = obj.get("data")?.as_object()?;
    let source = data.get("source")?.as_object()?;
    if non_empty_str(source.get("kind")) != Some("session-manager") {
        return None;
    }
    let worker_id = non_empty_str(source.get("workerSessionId"))?.to_string();
    let content = data.get("content")?.as_array()?;
    let parts: Vec<&str> = content
        .iter()
        .filter_map(|block| block.as_object().and_then(|b| non_empty_str(b.get("text"))))
        .collect();
    let joined = parts.join("\n");
    let trimmed = joined.trim();
    if trimmed.is_empty() {
        return None;
    }
    Some((worker_id, trimmed.to_string()))
}

struct ExtractedWorkerSignals {
    last_turn_outcome: Option<String>,
    latest_status: Option<ManagedStatus>,
    latest_report: Option<ManagedReportSummary>,
}

fn extract_signals_from_events(events: &[Value]) -> HashMap<String, ExtractedWorkerSignals> {
    let mut signals: HashMap<String, ExtractedWorkerSignals> = HashMap::new();
    for event in events {
        let Some((worker_id, body)) = routed_event_body(event) else {
            continue;
        };
        let Ok(parsed) = serde_json::from_str::<Value>(&body) else {
            continue;
        };
        let Some(obj) = parsed.as_object() else {
            continue;
        };
        match non_empty_str(obj.get("type")) {
            Some("turn-ended") => {
                if let Some(outcome) = non_empty_str(obj.get("outcome")) {
                    let entry = signals.entry(worker_id).or_insert(ExtractedWorkerSignals {
                        last_turn_outcome: None,
                        latest_status: None,
                        latest_report: None,
                    });
                    entry.last_turn_outcome = Some(outcome.to_string());
                }
            }
            Some("explicit-report") => {
                let Some(raw_status) = non_empty_str(obj.get("status")) else {
                    continue;
                };
                let mapped = match raw_status {
                    "completed" => ManagedStatus::Done,
                    "blocked" => ManagedStatus::Problem,
                    "progress" => ManagedStatus::InProgress,
                    _ => continue,
                };
                let summary = non_empty_str(obj.get("summary"))
                    .unwrap_or("")
                    .to_string();
                let entry = signals.entry(worker_id).or_insert(ExtractedWorkerSignals {
                    last_turn_outcome: None,
                    latest_status: None,
                    latest_report: None,
                });
                entry.latest_status = Some(mapped);
                entry.latest_report = Some(ManagedReportSummary {
                    kind: "explicit-report".to_string(),
                    status: Some(raw_status.to_string()),
                    outcome: None,
                    summary,
                });
            }
            _ => {}
        }
    }
    signals
}

fn overlay_signals_on_card(card: &mut ManagedCard, sig: &ExtractedWorkerSignals) {
    if let Some(outcome) = &sig.last_turn_outcome {
        card.last_turn_outcome = Some(outcome.clone());
    }
    if card.status == ManagedStatus::Paused {
        return;
    }
    if let Some(status) = sig.latest_status {
        card.status = status;
    }
    if let Some(report) = &sig.latest_report {
        card.latest_report = Some(report.clone());
    }
}

/// Overlay explicit reports and `turn-ended` outcomes from manager logs onto cards,
/// then re-sort cards by `STATUS_ORDER` (fixes I7).
///
/// Design red line: `turn-ended` only updates `last_turn_outcome`, NEVER marks a card `done`.
/// Paused cards keep `ManagedStatus::Paused`.
pub fn apply_latest_reports(
    cards: &mut [ManagedCard],
    events_by_manager: &HashMap<String, Vec<Value>>,
) {
    let mut per_manager: HashMap<&str, HashMap<String, ExtractedWorkerSignals>> = HashMap::new();
    for (manager_id, events) in events_by_manager {
        let signals = extract_signals_from_events(events);
        if !signals.is_empty() {
            per_manager.insert(manager_id.as_str(), signals);
        }
    }

    for card in cards.iter_mut() {
        if let Some(manager_signals) = per_manager.get(card.manager_id.as_str())
            && let Some(sig) = manager_signals.get(&card.worker_id)
        {
            overlay_signals_on_card(card, sig);
        }
    }

    sort_managed_cards(cards);
}

fn format_report_body(body: &str) -> String {
    let Ok(parsed) = serde_json::from_str::<Value>(body) else {
        return body.to_string();
    };
    let Some(obj) = parsed.as_object() else {
        return body.to_string();
    };
    let Some(summary) = non_empty_str(obj.get("summary")) else {
        return body.to_string();
    };
    let kind = non_empty_str(obj.get("type"));
    let outcome = non_empty_str(obj.get("outcome"));
    let status = non_empty_str(obj.get("status"));
    let headline = match kind {
        Some("turn-ended") => match outcome {
            Some(o) => format!("本轮结束（{o}）"),
            None => "本轮结束".to_string(),
        },
        Some("explicit-report") => match status {
            Some(s) => format!("explicit-report（{s}）"),
            None => "explicit-report".to_string(),
        },
        Some(other) => other.to_string(),
        None => String::new(),
    };
    if headline.is_empty() {
        summary.to_string()
    } else {
        format!("**{}**\n\n{}", sanitize_heading(&headline), summary)
    }
}

fn resolve_card_and_reports(
    card: &ManagedCard,
    manager_events: &[Value],
) -> (ManagedCard, Vec<String>) {
    let mut effective = card.clone();
    let signals = extract_signals_from_events(manager_events);
    if let Some(sig) = signals.get(&effective.worker_id) {
        overlay_signals_on_card(&mut effective, sig);
    }

    let mut raw_reports = Vec::new();
    for event in manager_events {
        if let Some((worker_id, body)) = routed_event_body(event)
            && worker_id == effective.worker_id
        {
            raw_reports.push(body);
        }
    }
    let start = raw_reports.len().saturating_sub(REPORT_LIMIT);
    let tail = raw_reports[start..]
        .iter()
        .map(|b| format_report_body(b))
        .collect();
    (effective, tail)
}

/// Render a managed conversation's latest reports as Markdown (overlays latest status first).
pub fn build_managed_report_markdown(
    card: &ManagedCard,
    manager_events: &[Value],
) -> String {
    let (effective, tail) = resolve_card_and_reports(card, manager_events);
    let title = sanitize_heading(&effective.title);
    let preset_display = if effective.preset.trim().is_empty() {
        "（未知）".to_string()
    } else {
        md_inline_code(&effective.preset)
    };
    let mut lines = vec![
        format!("# {title}"),
        String::new(),
        format!("- 执行对话: {}", md_inline_code(&effective.worker_id)),
        format!("- 管理对话: {}", md_inline_code(&effective.manager_id)),
        format!("- 状态: {}", md_inline_code(effective.status.as_str())),
        format!("- 预设: {preset_display}"),
    ];
    if let Some(outcome) = &effective.last_turn_outcome {
        lines.push(format!("- 最近一轮结束: {}", md_inline_code(outcome)));
    }
    if let Some(count) = effective.pending_questions
        && count > 0
    {
        lines.push(format!("- 待答问题数: {count}"));
    }
    lines.push(String::new());
    lines.push("## 执行汇报".to_string());
    lines.push(String::new());
    if tail.is_empty() {
        lines.push("暂无回报。".to_string());
    } else {
        for report in tail {
            lines.push(report);
            lines.push(String::new());
        }
    }
    lines.push(String::new());
    lines.join("\n")
}

/// Render a managed conversation's latest reports as a styled, XSS-safe HTML5 page.
pub fn build_managed_report_html(
    card: &ManagedCard,
    manager_events: &[Value],
) -> String {
    let (effective, tail) = resolve_card_and_reports(card, manager_events);
    let title = sanitize_heading(&effective.title);
    let preset_display = if effective.preset.trim().is_empty() {
        "（未知）"
    } else {
        effective.preset.as_str()
    };

    let mut html = String::with_capacity(2048);
    html.push_str("<!doctype html><html lang=\"zh-CN\"><head><meta charset=\"utf-8\">");
    html.push_str("<meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">");
    html.push_str("<title>");
    html.push_str(&escape_html(&title));
    html.push_str(" · 执行汇报</title><style>");
    html.push_str(REPORT_HTML_STYLE);
    html.push_str("</style></head><body><main><h1>");
    html.push_str(&escape_html(&title));
    html.push_str("</h1><dl>");

    let mut meta: Vec<(&str, String)> = vec![
        ("执行对话", effective.worker_id.clone()),
        ("管理对话", effective.manager_id.clone()),
        ("状态", effective.status.as_str().to_string()),
        ("预设", preset_display.to_string()),
    ];
    if let Some(outcome) = &effective.last_turn_outcome {
        meta.push(("最近一轮结束", outcome.clone()));
    }
    if let Some(count) = effective.pending_questions
        && count > 0
    {
        meta.push(("待答问题数", count.to_string()));
    }
    for (key, value) in meta {
        html.push_str("<dt>");
        html.push_str(&escape_html(key));
        html.push_str("</dt><dd><code>");
        html.push_str(&escape_html(&value));
        html.push_str("</code></dd>");
    }
    html.push_str("</dl><h2>执行汇报</h2>");

    if tail.is_empty() {
        html.push_str("<p>暂无回报。</p>");
    } else {
        let combined_md = tail.join("\n\n---\n\n");
        html.push_str("<div class=\"md-body\">");
        html.push_str(&render_markdown_safe_html(&combined_md));
        html.push_str("</div>");
    }
    html.push_str("</main></body></html>");
    html
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn sample_state() -> Value {
        json!({
            "links": {
                "session-a": {
                    "workerId": "session-a", "managerId": "session-m", "workspaceId": "ws",
                    "agentPreset": "js", "generation": 0, "paused": false, "detached": false
                },
                "session-b": {
                    "workerId": "session-b", "managerId": "session-m", "workspaceId": "ws",
                    "agentPreset": "js", "generation": 0, "paused": false, "detached": false
                },
                "session-c": {
                    "workerId": "session-c", "managerId": "session-m", "workspaceId": "ws",
                    "agentPreset": "js", "generation": 0, "paused": true, "detached": false
                },
                "session-d": {
                    "workerId": "session-d", "managerId": "session-m", "workspaceId": "ws",
                    "agentPreset": "js", "generation": 0, "paused": false, "detached": true
                }
            },
            "creations": {
                "session-a": {
                    "managerId": "session-m", "workerId": "session-a",
                    "message": "整理任务清单\n第二行细节"
                }
            },
            "questions": {
                "q1": {
                    "id": "q1", "workerId": "session-b", "managerId": "session-m",
                    "generation": 0, "status": "pending", "createdAt": 1000,
                    "questions": [{
                        "id": "old-choice", "question": "旧问题 1？", "header": "旧",
                        "options": [{ "label": "A" }, { "label": "B" }]
                    }, {
                        "id": "old-choice-2", "question": "旧问题 2？"
                    }]
                },
                "q2": {
                    "id": "q2", "workerId": "session-a", "managerId": "session-m",
                    "generation": 0, "status": "answered",
                    "questions": [{ "id": "x", "question": "已经答过的问题" }]
                },
                "q3": {
                    "id": "q3", "workerId": "session-b", "managerId": "session-m",
                    "generation": 1, "status": "pending", "createdAt": 2000,
                    "questions": [{
                        "id": "latest-choice", "question": "最新问题：用方案 A 还是 B？",
                        "header": "选择", "options": [{ "label": "A" }, { "label": "B" }]
                    }]
                }
            }
        })
    }

    fn explicit_report_event(worker_id: &str, status: &str, summary: &str) -> Value {
        let payload = json!({
            "type": "explicit-report",
            "workerSessionId": worker_id,
            "status": status,
            "summary": summary,
        })
        .to_string();
        json!({
            "type": "user/message",
            "data": {
                "source": { "kind": "session-manager", "workerSessionId": worker_id },
                "content": [{ "type": "text", "text": payload }]
            }
        })
    }

    fn turn_end_event(worker_id: &str, outcome: &str, summary: &str) -> Value {
        let payload = json!({
            "type": "turn-ended",
            "workerSessionId": worker_id,
            "outcome": outcome,
            "taskCompleted": false,
            "summary": summary,
        })
        .to_string();
        json!({
            "type": "user/message",
            "data": {
                "source": { "kind": "session-manager", "workerSessionId": worker_id },
                "content": [{ "type": "text", "text": payload }]
            }
        })
    }

    #[test]
    fn read_managed_cards_picks_latest_pending_question_and_counts_all_pending_items() {
        let cards = read_managed_cards(&sample_state());
        assert_eq!(cards.len(), 3);
        assert!(cards.iter().all(|c| c.worker_id != "session-d"));
        assert_eq!(cards[0].worker_id, "session-c");
        assert_eq!(cards[0].status, ManagedStatus::Paused);

        let card_b = cards.iter().find(|c| c.worker_id == "session-b").unwrap();
        assert_eq!(card_b.status, ManagedStatus::InProgress);
        // I7 fix: q1 (2 items, t=1000) + q3 (1 item, t=2000) => latest is q3, total pending = 3.
        assert_eq!(card_b.pending_questions, Some(3));
        let q = card_b.question.as_ref().unwrap();
        assert_eq!(q.id, "q3");
        assert_eq!(q.items.len(), 1);
        assert_eq!(q.items[0].id, "latest-choice");
        assert_eq!(q.items[0].options.as_deref(), Some(&["A".to_string(), "B".to_string()][..]));

        let card_a = cards.iter().find(|c| c.worker_id == "session-a").unwrap();
        assert_eq!(card_a.title, "整理任务清单");
        assert!(card_a.question.is_none());
        assert!(card_a.pending_questions.is_none());

        // Verify camelCase JSON compatibility with legacy managed.ts.
        let serialized = serde_json::to_value(card_b).unwrap();
        assert_eq!(serialized["workerId"], "session-b");
        assert_eq!(serialized["managerId"], "session-m");
        assert_eq!(serialized["pendingQuestions"], 3);
        assert_eq!(serialized["status"], "in-progress");
        assert!(serialized.get("lastTurnOutcome").is_none());
    }

    #[test]
    fn read_managed_cards_handles_utf8_title_truncation_and_unavailable_view() {
        let long_cn = "中".repeat(70);
        let st = json!({
            "links": {
                "s1": { "workerId": "session-long", "managerId": "m1", "paused": false }
            },
            "creations": {
                "c1": { "workerId": "session-long", "message": long_cn }
            }
        });
        let cards = read_managed_cards(&st);
        assert_eq!(cards[0].title.chars().count(), 61);
        assert!(cards[0].title.ends_with('…'));

        assert_eq!(read_managed_view(None).unavailable, Some(true));
        assert_eq!(read_managed_view(Some(&json!(null))).unavailable, Some(true));
        assert_eq!(read_managed_view(Some(&json!({"nonsense": true}))).unavailable, None);
    }

    #[test]
    fn apply_latest_reports_overlays_status_preserves_paused_and_resorts_by_status_order() {
        let mut cards = read_managed_cards(&sample_state());
        // Initially: session-c (Paused), session-b (InProgress, "b"), session-a (InProgress, "整理任务清单")
        // Overlay: session-b -> completed (Done), session-a -> blocked (Problem), session-c -> completed (stays Paused)
        let mut events_by_manager = HashMap::new();
        events_by_manager.insert(
            "session-m".to_string(),
            vec![
                turn_end_event("session-b", "completed", "本轮结束"),
                explicit_report_event("session-b", "completed", "全部搞定"),
                explicit_report_event("session-a", "completed", "先报完成"),
                explicit_report_event("session-a", "blocked", "后来被阻塞"),
                explicit_report_event("session-c", "completed", "暂停卡片不应被覆盖"),
            ],
        );

        apply_latest_reports(&mut cards, &events_by_manager);

        // I7 fix: cards MUST be re-sorted by STATUS_ORDER: Paused -> Problem -> InProgress -> Done.
        let order: Vec<(&str, ManagedStatus)> = cards
            .iter()
            .map(|c| (c.worker_id.as_str(), c.status))
            .collect();
        assert_eq!(
            order,
            vec![
                ("session-c", ManagedStatus::Paused),
                ("session-a", ManagedStatus::Problem),
                ("session-b", ManagedStatus::Done),
            ]
        );
        assert_eq!(cards[2].last_turn_outcome.as_deref(), Some("completed"));
        assert_eq!(
            cards[1].latest_report.as_ref().map(|r| r.summary.as_str()),
            Some("后来被阻塞")
        );
    }

    #[test]
    fn turn_ended_alone_never_marks_card_done() {
        let mut cards = read_managed_cards(&sample_state());
        let mut events_by_manager = HashMap::new();
        events_by_manager.insert(
            "session-m".to_string(),
            vec![turn_end_event("session-a", "completed", "本轮结束")],
        );
        apply_latest_reports(&mut cards, &events_by_manager);
        let card_a = cards.iter().find(|c| c.worker_id == "session-a").unwrap();
        assert_eq!(card_a.status, ManagedStatus::InProgress);
        assert_eq!(card_a.last_turn_outcome.as_deref(), Some("completed"));
    }

    #[test]
    fn build_managed_report_markdown_and_html_overlay_status_and_sanitize_xss() {
        let card = ManagedCard {
            worker_id: "session-b".to_string(),
            manager_id: "session-m".to_string(),
            workspace_id: "ws".to_string(),
            preset: "js".to_string(),
            title: "整理任务清单 <script>alert(1)</script>".to_string(),
            status: ManagedStatus::InProgress,
            question: None,
            pending_questions: Some(2),
            last_turn_outcome: None,
            latest_report: None,
        };
        let events = vec![
            turn_end_event("session-b", "completed", "先写文档"),
            explicit_report_event(
                "session-b",
                "completed",
                "已改完 3 个文件 <img src=\"/plugins/csrf\" onerror=\"alert(1)\"> [bad](javascript:alert(1)) [ok](https://example.com)",
            ),
            explicit_report_event("session-other", "blocked", "别的工作的汇报"),
        ];

        let md = build_managed_report_markdown(&card, &events);
        // Latest status overlaid before generating Markdown!
        assert!(md.contains("- 状态: `done`"));
        assert!(md.contains("本轮结束（completed）"));
        assert!(md.contains("先写文档"));
        assert!(md.contains("已改完 3 个文件"));
        assert!(!md.contains("别的工作的汇报"));

        let html = build_managed_report_html(&card, &events);
        assert!(html.starts_with("<!doctype html>"));
        assert!(html.contains("<code>done</code>"));
        assert!(html.contains("target=\"_blank\" rel=\"noopener noreferrer\""));
        assert!(!html.contains("<script>"));
        assert!(!html.contains("<img"));
        assert!(!html.contains("javascript:"));

        let empty_md = build_managed_report_markdown(&card, &[]);
        assert!(empty_md.contains("暂无回报。"));
        let empty_html = build_managed_report_html(&card, &[]);
        assert!(empty_html.contains("暂无回报。"));
    }

    #[test]
    fn pending_questions_recency_without_timestamps_and_report_limit_of_five() {
        let st = json!({
            "links": {
                "w1": { "workerId": "session-w1", "managerId": "m1", "paused": false },
                "w2": { "workerId": "session-w2", "managerId": "m2", "paused": false }
            },
            "questions": {
                "q2": {
                    "id": "q2", "workerId": "session-w1", "status": "pending",
                    "questions": [{ "id": "i2", "question": "问题 2" }]
                },
                "q10": {
                    "id": "q10", "workerId": "session-w1", "status": "pending",
                    "questions": [{ "id": "i10", "question": "问题 10" }]
                },
                "q1": {
                    "id": "q1", "workerId": "session-w1", "status": "pending",
                    "questions": [{ "id": "i1a", "question": "问题 1a" }, { "id": "i1b", "question": "问题 1b" }]
                },
                "t_old": {
                    "id": "q99", "workerId": "session-w2", "status": "pending", "createdAt": 1000,
                    "questions": [{ "id": "old", "question": "早一点" }]
                },
                "t_new": {
                    "id": "q01", "workerId": "session-w2", "status": "pending", "createdAt": 5000,
                    "questions": [{ "id": "new", "question": "晚一点" }]
                }
            }
        });
        let mut cards = read_managed_cards(&st);
        let w1 = cards.iter().find(|c| c.worker_id == "session-w1").unwrap();
        assert_eq!(w1.pending_questions, Some(4));
        assert_eq!(w1.question.as_ref().unwrap().id, "q10");

        let w2 = cards.iter().find(|c| c.worker_id == "session-w2").unwrap();
        assert_eq!(w2.pending_questions, Some(2));
        assert_eq!(w2.question.as_ref().unwrap().id, "q01");

        // Manager isolation: m1 events must not mutate m2 cards.
        let mut by_mgr = HashMap::new();
        by_mgr.insert(
            "m1".to_string(),
            vec![
                explicit_report_event("session-w2", "completed", "越权回报"),
                explicit_report_event("session-w1", "blocked", "真阻塞"),
            ],
        );
        apply_latest_reports(&mut cards, &by_mgr);
        assert_eq!(cards[0].worker_id, "session-w1");
        assert_eq!(cards[0].status, ManagedStatus::Problem);
        assert_eq!(cards[1].worker_id, "session-w2");
        assert_eq!(cards[1].status, ManagedStatus::InProgress);

        // REPORT_LIMIT = 5: only the last 5 reports appear in Markdown/HTML.
        let seven_events: Vec<Value> = (1..=7)
            .map(|i| explicit_report_event("session-w1", "progress", &format!("step-{i}")))
            .collect();
        let md = build_managed_report_markdown(&cards[0], &seven_events);
        assert!(!md.contains("step-1"));
        assert!(!md.contains("step-2"));
        assert!(md.contains("step-3"));
        assert!(md.contains("step-7"));
        assert!(md.contains("- 状态: `in-progress`"));
        assert!(md.contains("- 预设: （未知）"));
    }
}
