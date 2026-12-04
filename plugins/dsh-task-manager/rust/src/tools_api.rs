//! Model-facing tool layer: the 14 `task_*` specs + dispatcher onto TaskManagerEngine.

use crate::bridge::DeliveryTransport;
use crate::models::*;
use crate::orchestrator::*;
use serde::Serialize;
use serde_json::Value;

const STATUS_VALUES: [&str; 6] = [
    "not-started", "in-progress", "waiting-reply", "problem", "waiting-check", "done",
];

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum ToolRole {
    Management,
    Exec,
}

/// One tool, shaped for the thin TS glue to feed into DSH `defineTool`.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolSpec {
    pub(crate) name: String,
    pub(crate) description: String,
    /// DSH defineTool `parameters` object.
    pub(crate) parameters: Value,
    /// DSH defineTool `output.schema` object.
    pub(crate) output_schema: Value,
    pub(crate) role: ToolRole,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolOutput {
    /// Canonical JSON object validated against output_schema (includes required `text`).
    pub(crate) data: Value,
    /// Human-readable text (port of the old TS `output.render`).
    pub(crate) text: String,
}

impl ToolOutput {
    fn new(mut data: Value, text: String) -> Self {
        if let Some(map) = data.as_object_mut() {
            map.insert("text".into(), Value::String(text.clone()));
        }
        Self { data, text }
    }
}

fn p_text(desc: &str) -> Value {
    serde_json::json!({ "type": "string", "description": desc })
}
fn p_req(desc: &str) -> Value {
    serde_json::json!({ "type": "string", "required": true, "description": desc })
}
fn p_arr(desc: &str) -> Value {
    serde_json::json!({ "type": "array", "items": { "type": "string" }, "description": desc })
}
fn p_arr_req(desc: &str) -> Value {
    serde_json::json!({ "type": "array", "items": { "type": "string" }, "required": true, "description": desc })
}
fn p_bool(desc: &str) -> Value {
    serde_json::json!({ "type": "boolean", "description": desc })
}
fn p_int_req() -> Value {
    serde_json::json!({ "type": "integer", "required": true })
}
fn p_status(required: bool, desc: &str) -> Value {
    let mut obj = serde_json::Map::new();
    obj.insert("type".into(), Value::String("string".into()));
    obj.insert("enum".into(), serde_json::json!(STATUS_VALUES));
    if required {
        obj.insert("required".into(), Value::Bool(true));
    }
    if !desc.is_empty() {
        obj.insert("description".into(), Value::String(desc.into()));
    }
    Value::Object(obj)
}
fn params(entries: Vec<(&str, Value)>) -> Value {
    let mut map = serde_json::Map::new();
    for (k, v) in entries {
        map.insert(k.to_string(), v);
    }
    Value::Object(map)
}
fn obj(props: Vec<(&str, Value)>) -> Value {
    let mut properties = serde_json::Map::new();
    for (k, v) in props {
        properties.insert(k.to_string(), v);
    }
    serde_json::json!({ "type": "object", "additionalProperties": false, "properties": properties })
}
/// Top-level tool output schema: every tool carries a required `text` summary rendered to the model.
fn out_obj(mut props: Vec<(&str, Value)>) -> Value {
    props.push(("text", p_req("面向模型的摘要正文")));
    obj(props)
}
fn spec(name: &str, description: &str, parameters: Value, output_schema: Value, role: ToolRole) -> ToolSpec {
    ToolSpec {
        name: name.to_string(),
        description: description.to_string(),
        parameters,
        output_schema,
        role,
    }
}
fn short(id: &str) -> String {
    let trimmed = id.strip_prefix("session-").unwrap_or(id);
    let taken: String = trimmed.chars().take(8).collect();
    if taken.is_empty() { id.chars().take(8).collect() } else { taken }
}
fn transport_label(t: DeliveryTransport) -> &'static str {
    match t {
        DeliveryTransport::Live => "在线",
        DeliveryTransport::Resumed => "冷恢复",
    }
}

fn p_tasks_summary_list() -> Value {
    serde_json::json!({
        "type": "array",
        "required": true,
        "items": obj(vec![
            ("id", p_req("任务 id")),
            ("title", p_req("任务标题")),
            ("status", p_status(true, "")),
            ("category", p_text("队长类别")),
            ("captainSessionId", p_text("执行/队长会话 id")),
            ("dispatchRound", p_int_req()),
            ("needsFinalReview", serde_json::json!({ "type": "boolean", "required": true })),
            ("reportText", p_text("最近一次回报正文")),
            ("directory", p_req("任务目录")),
        ]),
    })
}

fn p_claim_task_list() -> Value {
    serde_json::json!({
        "type": "array",
        "required": true,
        "items": obj(vec![
            ("id", p_req("任务 id")),
            ("title", p_req("任务标题")),
            ("status", p_status(true, "")),
            ("content", p_req("任务需求正文")),
            ("directory", p_req("任务目录")),
            ("needsFinalReview", serde_json::json!({ "type": "boolean", "required": true })),
            ("dispatchRound", p_int_req()),
        ]),
    })
}

pub fn tool_specs() -> Vec<ToolSpec> {
    vec![
        spec("task_console_state", "查任务台的管理器注册表：全局大管理器是哪个会话、每个项目（git 仓库根）的项目管理器是哪个会话、以及各项目现有几张未关单的任务。", params(vec![]), out_obj(vec![
            ("global", p_text("大管理器会话 id；尚未创建时缺失。")),
            ("projects", serde_json::json!({ "type": "array", "required": true, "items": obj(vec![
                ("project", p_req("项目主键")),
                ("sessionId", p_req("项目管理器会话 id")),
                ("open", p_int_req()),
                ("sources", p_arr("订阅的触发器键")),
            ]) })),
        ]), ToolRole::Management),
        spec("task_dispatch_project", "把用户的原始需求派给某个项目的项目管理器（按项目隔离任务卡）。项目路径要原样传，不要向上找仓库根。", params(vec![
            ("text", p_req("任务正文（用户的原始描述，不要改写需求）。")),
            ("project", p_text("项目主键（绝对路径）；省略时从 cwd 或正文探测。")),
            ("cwd", p_text("项目目录（原样传；host 会 git init）。")),
            ("title", p_text("短标题（40 字内）；省略时取正文首行。")),
            ("sources", p_arr("本单订阅的触发器键。")),
            ("situation", p_text("任务情形：simple / complex / long-running。")),
        ]), out_obj(vec![
            ("project", p_req("项目主键")),
            ("managerSessionId", p_req("项目管理器会话 id")),
            ("taskId", p_req("任务 id")),
            ("delivered", p_req("live | resumed")),
            ("reused", serde_json::json!({ "type": "boolean", "required": true })),
        ]), ToolRole::Management),
        spec("task_project_sources", "改某个项目的触发器订阅（传空数组表示取消订阅）。", params(vec![
            ("project", p_req("项目主键：git 仓库根路径。")),
            ("sources", p_arr_req("订阅的触发器键；空数组表示取消订阅。")),
        ]), out_obj(vec![
            ("project", p_req("项目主键")),
            ("sources", p_arr_req("当前订阅的触发器键")),
        ]), ToolRole::Management),
        spec("task_question", "把一条待用户拍板的问题落到任务卡上（附推荐答案），卡片进入 waiting-reply。问清就停手等人答。", params(vec![
            ("taskId", p_req("任务 id。")),
            ("text", p_req("问题正文。")),
            ("recommendation", p_text("你推荐的答案。")),
        ]), out_obj(vec![
            ("taskId", p_req("任务 id")),
            ("status", p_req("卡片当前状态")),
            ("openQuestions", p_int_req()),
        ]), ToolRole::Management),
        spec("task_next_step", "把一条已裁决的下一步动作记到任务卡上（写清是谁定的）。", params(vec![
            ("taskId", p_req("任务 id。")),
            ("text", p_req("下一步动作（动词开头）。")),
            ("decidedBy", serde_json::json!({ "type": "string", "enum": ["project-manager", "human"], "description": "谁裁决的；默认 project-manager。" })),
        ]), out_obj(vec![
            ("taskId", p_req("任务 id")),
            ("nextSteps", p_int_req()),
        ]), ToolRole::Management),
        spec("task_start_execution", "给任务卡起执行会话（在任务工作区里干活，干完自己 task_report 回报）。已有执行会话就接着它跑。", params(vec![
            ("taskId", p_req("任务 id。")),
            ("agentPreset", p_text("执行会话的预设 id；省略用 task-exec。")),
        ]), out_obj(vec![
            ("taskId", p_req("任务 id")),
            ("sessionId", p_req("执行会话 id")),
            ("status", p_req("卡片状态")),
            ("directory", p_req("执行会话的工作目录")),
        ]), ToolRole::Management),
        spec("task_assign", "把任务派给某个类别的队长（新类别建子会话，已有则复用并加一轮）。优先用 task_start_execution。", params(vec![
            ("taskId", p_req("要派发的任务 id。")),
            ("category", p_req("队长类别。")),
            ("charter", p_text("新类别的类别章程全文；仅创建新队长时生效。")),
            ("managerSessionId", p_text("派发父会话；缺省用你自己的会话。")),
        ]), out_obj(vec![
            ("taskId", p_req("任务 id")),
            ("category", p_req("队长类别")),
            ("captainSessionId", p_req("队长会话 id")),
            ("dispatchRound", p_int_req()),
            ("created", serde_json::json!({ "type": "boolean", "required": true })),
            ("charter", p_text("类别章程")),
        ]), ToolRole::Management),
        spec("task_create", "建一张任务卡（不派发）。要派发用 task_assign；要交接给项目用 task_dispatch_project。", params(vec![
            ("content", p_req("任务需求正文。")),
            ("title", p_text("标题；缺省取正文第一行前 60 字。")),
            ("directory", p_text("任务目录；缺省当前会话工作目录。")),
            ("needsFinalReview", p_bool("是否需用户终审后才能关单。")),
            ("situation", p_text("任务情形：simple / complex / long-running。")),
        ]), out_obj(vec![
            ("id", p_req("任务 id")),
            ("title", p_req("任务标题")),
            ("status", p_status(true, "")),
            ("directory", p_req("任务目录")),
            ("needsFinalReview", serde_json::json!({ "type": "boolean", "required": true })),
        ]), ToolRole::Management),
        spec("task_set_status", "改任务卡状态。需终审的任务以执行会话身份关单会被拒绝（改用 task_report）。", params(vec![
            ("taskId", p_req("任务 id。")),
            ("status", p_status(true, "not-started|in-progress|waiting-reply|problem|waiting-check|done。")),
        ]), out_obj(vec![
            ("id", p_req("任务 id")),
            ("title", p_req("任务标题")),
            ("status", p_status(true, "")),
        ]), ToolRole::Management),
        spec("task_list", "列出任务清单（可按类别/状态过滤，最近更新在前）。", params(vec![
            ("category", p_text("只列该队长类别的任务。")),
            ("status", p_status(false, "只列该状态的任务。")),
        ]), out_obj(vec![
            ("total", p_int_req()),
            ("tasks", p_tasks_summary_list()),
        ]), ToolRole::Management),
        spec("task_nudge", "催一下执行会话/队长，附上卡片现状。不改状态。", params(vec![
            ("taskId", p_req("任务 id。")),
        ]), out_obj(vec![
            ("taskId", p_req("任务 id")),
            ("lastNudgeAt", p_int_req()),
        ]), ToolRole::Management),
        spec("task_claim", "领取派发给本会话的任务（你的工作队列）。完成后用 task_report 回报。", params(vec![]), out_obj(vec![
            ("tasks", p_claim_task_list()),
        ]), ToolRole::Exec),
        spec("task_report", "把「做了什么/结论/遗留」连同证据写回卡片并改状态。需终审任务的 done 会停在 waiting-check。", params(vec![
            ("taskId", p_req("任务 id。")),
            ("status", p_status(true, "回报状态。")),
            ("text", p_req("报告正文：做了什么、结论、遗留。")),
            ("evidence", p_arr("证据（提交号、文件路径、日志行）。")),
        ]), out_obj(vec![
            ("id", p_req("任务 id")),
            ("title", p_req("任务标题")),
            ("status", p_status(true, "")),
            ("evidenceCount", p_int_req()),
        ]), ToolRole::Exec),
        spec("task_test_doc", "把人工测试文档写回任务卡（待测试阶段由执行会话交回）。", params(vec![
            ("taskId", p_req("任务 id。")),
            ("text", p_req("测试文档正文（Markdown）。")),
        ]), out_obj(vec![
            ("id", p_req("任务 id")),
            ("at", p_int_req()),
        ]), ToolRole::Exec),
    ]
}

pub async fn call_tool(
    engine: &TaskManagerEngine,
    name: &str,
    args: Value,
    caller_session_id: Option<&str>,
) -> Result<ToolOutput> {
    let caller = caller_session_id.map(str::trim).filter(|s| !s.is_empty());
    let s = |key: &str| -> Option<String> {
        args.get(key)
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|v| !v.is_empty())
            .map(ToString::to_string)
    };
    let required = |key: &str| -> Result<String> {
        s(key).ok_or_else(|| OrchestratorError::new(ErrorCode::InvalidInput, format!("{key} is required")))
    };
    let need_caller = || -> Result<String> {
        caller.map(ToString::to_string).ok_or_else(|| {
            OrchestratorError::new(ErrorCode::NotCaptain, "this tool requires a calling agent session")
        })
    };
    let bad_status = || {
        OrchestratorError::new(ErrorCode::InvalidStatus, "status must be one of not-started, in-progress, waiting-reply, problem, waiting-check, done")
    };
    let array_of = |key: &str| -> Vec<String> {
        args.get(key)
            .and_then(Value::as_array)
            .map(|a| {
                a.iter()
                    .filter_map(Value::as_str)
                    .map(str::trim)
                    .filter(|v| !v.is_empty())
                    .map(ToString::to_string)
                    .collect()
            })
            .unwrap_or_default()
    };
    let out = match name {
        "task_console_state" => {
            let state = engine.console_state()?;
            let mut open_counts: std::collections::BTreeMap<String, usize> = Default::default();
            for task in engine.list()?.iter().filter(|t| t.status != Status::Done) {
                let key = task.project.clone().unwrap_or_else(|| task.directory.clone());
                *open_counts.entry(key).or_insert(0) += 1;
            }
            let projects: Vec<Value> = state
                .projects
                .clone()
                .unwrap_or_default()
                .into_iter()
                .map(|(project, record)| {
                    serde_json::json!({
                        "project": project,
                        "sessionId": record.session_id,
                        "open": open_counts.get(&project).copied().unwrap_or(0),
                        "sources": record.sources.unwrap_or_default(),
                    })
                })
                .collect();
            let mut lines = vec![format!(
                "大管理器：{}",
                state.global.as_ref().map(|g| short(&g.session_id)).unwrap_or_else(|| "未创建".to_string())
            )];
            if projects.is_empty() {
                lines.push("项目管理器：还没有".to_string());
            }
            for row in projects.iter() {
                let sources = row["sources"].as_array().map(|a| a.len()).unwrap_or(0);
                lines.push(format!(
                    "- {}（{}）未关单 {} 张；触发器：{}",
                    row["project"].as_str().unwrap_or(""),
                    short(row["sessionId"].as_str().unwrap_or("")),
                    row["open"].as_u64().unwrap_or(0),
                    if sources == 0 { "无".to_string() } else { sources.to_string() }
                ));
            }
            let mut data = serde_json::Map::new();
            if let Some(g) = state.global.as_ref() {
                data.insert("global".into(), Value::String(g.session_id.clone()));
            }
            data.insert("projects".into(), Value::Array(projects));
            Ok(ToolOutput { data: Value::Object(data), text: lines.join("\n") })
        }
        "task_dispatch_project" => {
            let sources = array_of("sources");
            let input = DispatchProjectInput {
                text: required("text")?,
                title: s("title"),
                project: s("project").or_else(|| s("cwd")),
                sources: (!sources.is_empty()).then_some(sources),
                situation: s("situation"),
            };
            let r = engine.dispatch_to_project(input).await?;
            let text = format!(
                "已派给项目管理器：{}（会话 {}，任务 {}，投递 {}）。",
                r.project,
                short(&r.manager_session_id),
                r.task_id.chars().take(8).collect::<String>(),
                transport_label(r.delivered)
            );
            let data = serde_json::json!({
                "project": r.project,
                "managerSessionId": r.manager_session_id,
                "taskId": r.task_id,
                "delivered": r.delivered.as_str(),
                "reused": r.reused,
            });
            Ok(ToolOutput { data, text })
        }
        "task_project_sources" => {
            let r = engine.set_project_sources(&required("project")?, array_of("sources"))?;
            let text = format!(
                "{} 的触发器：{}",
                r.project,
                if r.sources.is_empty() { "（无）".to_string() } else { r.sources.join(" / ") }
            );
            let data = serde_json::json!({ "project": r.project, "sources": r.sources });
            Ok(ToolOutput { data, text })
        }
        "task_question" => {
            let task_id = required("taskId")?;
            let question = engine.add_question(&task_id, &required("text")?, s("recommendation").as_deref()).await?;
            let task = engine.load_task(&task_id)?;
            let open = task.questions.as_deref().map(|qs| qs.iter().filter(|q| q.answer.is_none()).count()).unwrap_or(0);
            let text = format!("已提问（{}）：{}。卡片转入 waiting-reply，等人答复。", short(&task_id), question.text);
            let data = serde_json::json!({ "taskId": task_id, "status": task.status.as_str(), "openQuestions": open });
            Ok(ToolOutput { data, text })
        }
        "task_next_step" => {
            let task_id = required("taskId")?;
            let decided_by = match s("decidedBy").as_deref() {
                Some("human") => DecidedBy::Human,
                _ => DecidedBy::ProjectManager,
            };
            engine.add_next_step(&task_id, &required("text")?, decided_by)?;
            let task = engine.load_task(&task_id)?;
            let count = task.next_steps.as_deref().map(<[TaskNextStep]>::len).unwrap_or(0);
            let text = format!("已记下一步：{}（共 {count} 条）。", task.title);
            let data = serde_json::json!({ "taskId": task_id, "nextSteps": count });
            Ok(ToolOutput { data, text })
        }
        "task_start_execution" => {
            let r = engine.start_execution(&required("taskId")?, s("agentPreset").as_deref()).await?;
            let text = format!(
                "执行会话：{}（{}），卡片状态 {}。",
                short(&r.session_id),
                if r.reused_session { "接着已有会话跑" } else { "新开" },
                r.status.as_str()
            );
            let data = serde_json::json!({
                "taskId": r.task_id,
                "sessionId": r.session_id,
                "status": r.status.as_str(),
                "directory": r.directory,
            });
            Ok(ToolOutput { data, text })
        }
        "task_assign" => {
            let manager = s("managerSessionId").or_else(|| caller.map(ToString::to_string));
            let r = engine.assign(&required("taskId")?, &required("category")?, s("charter").as_deref(), manager.as_deref()).await?;
            let text = format!(
                "已派发：任务 {} → 队长·{}（会话 {}，第 {} 轮，{}）。",
                r.task_id,
                r.category,
                short(&r.captain_session_id),
                r.dispatch_round,
                if r.created { "新建队长" } else { "复用队长" }
            );
            let data = serde_json::json!({
                "taskId": r.task_id,
                "category": r.category,
                "captainSessionId": r.captain_session_id,
                "dispatchRound": r.dispatch_round,
                "created": r.created,
                "charter": r.charter,
            });
            Ok(ToolOutput { data, text })
        }
        "task_create" => {
            let directory = s("directory").or_else(|| Some(engine.resolve_path(".").to_string_lossy().to_string()));
            let input = CreateTaskInput {
                title: s("title"),
                content: args.get("content").and_then(Value::as_str).unwrap_or("").to_string(),
                run_mode: Some(RunMode::Cwd),
                directory,
                worktree_branch: None,
                needs_final_review: args.get("needsFinalReview").and_then(Value::as_bool),
                situation: s("situation"),
            };
            let task = engine.create_task(input).await?;
            let text = format!(
                "已建单：「{}」（{}）状态 not-started{}。用 task_assign 派发给队长。",
                task.title,
                short(&task.id),
                if task.needs_final_review { "，需终审" } else { "" }
            );
            let data = serde_json::json!({
                "id": task.id,
                "title": task.title,
                "status": task.status.as_str(),
                "directory": task.directory,
                "needsFinalReview": task.needs_final_review,
            });
            Ok(ToolOutput { data, text })
        }
        "task_set_status" => {
            let status = s("status").as_deref().and_then(Status::parse).ok_or_else(bad_status)?;
            let task = engine.set_status(&required("taskId")?, status, caller).await?;
            let text = format!("任务「{}」状态 → {}。", task.title, task.status.as_str());
            let data = serde_json::json!({ "id": task.id, "title": task.title, "status": task.status.as_str() });
            Ok(ToolOutput { data, text })
        }
        "task_list" => {
            let category = s("category");
            let status = match s("status") {
                Some(raw) => Some(Status::parse(&raw).ok_or_else(bad_status)?),
                None => None,
            };
            let tasks: Vec<TaskRecord> = engine
                .list()?
                .into_iter()
                .filter(|t| category.as_deref().is_none_or(|c| t.category.as_deref() == Some(c)))
                .filter(|t| status.is_none_or(|s| t.status == s))
                .collect();
            let total = tasks.len();
            let shown: Vec<Value> = tasks
                .iter()
                .take(50)
                .map(|t| {
                    let mut row = serde_json::Map::new();
                    row.insert("id".into(), Value::String(t.id.clone()));
                    row.insert("title".into(), Value::String(t.title.clone()));
                    row.insert("status".into(), Value::String(t.status.as_str().into()));
                    if let Some(ref cat) = t.category {
                        row.insert("category".into(), Value::String(cat.clone()));
                    }
                    if let Some(ref sid) = t.captain_session_id {
                        row.insert("captainSessionId".into(), Value::String(sid.clone()));
                    }
                    row.insert("dispatchRound".into(), serde_json::json!(t.dispatch_round));
                    row.insert("needsFinalReview".into(), Value::Bool(t.needs_final_review));
                    if let Some(ref rep) = t.report {
                        row.insert("reportText".into(), Value::String(rep.text.clone()));
                    }
                    row.insert("directory".into(), Value::String(t.directory.clone()));
                    Value::Object(row)
                })
                .collect();
            let mut lines = Vec::new();
            for t in tasks.iter().take(50) {
                let report = match t.report.as_ref().map(|r| r.text.trim()) {
                    Some(text) if !text.is_empty() => format!(" — {text}"),
                    _ => String::new(),
                };
                let cat = t.category.as_deref().map(|c| format!("，{c}")).unwrap_or_default();
                lines.push(format!(
                    "- [{}] {}（{}{cat}，第 {} 轮{}）{report}",
                    t.status.as_str(),
                    t.title,
                    short(&t.id),
                    t.dispatch_round,
                    if t.needs_final_review { "，需终审" } else { "" }
                ));
            }
            let header = if shown.len() < total {
                format!("共 {total} 个任务（显示最近更新的前 50 个）：")
            } else {
                format!("共 {total} 个任务：")
            };
            let body = if lines.is_empty() { "（无）".to_string() } else { lines.join("\n") };
            Ok(ToolOutput {
                data: serde_json::json!({ "total": total, "tasks": shown }),
                text: format!("{header}\n{body}"),
            })
        }
        "task_nudge" => {
            let r = engine.nudge(&required("taskId")?, caller).await?;
            let data = serde_json::json!({ "taskId": r.task_id, "lastNudgeAt": r.last_nudge_at });
            Ok(ToolOutput { data, text: format!("已催办：任务 {}。", short(&r.task_id)) })
        }
        "task_claim" => {
            let caller = need_caller()?;
            let tasks = engine.list_mine(&caller)?;
            let data: Vec<Value> = tasks
                .iter()
                .map(|t| {
                    serde_json::json!({
                        "id": t.id,
                        "title": t.title,
                        "status": t.status.as_str(),
                        "content": t.content,
                        "directory": t.directory,
                        "needsFinalReview": t.needs_final_review,
                        "dispatchRound": t.dispatch_round,
                    })
                })
                .collect();
            let text = if tasks.is_empty() {
                "你名下暂无派发任务；等待 Manager 派发（task_assign）。".to_string()
            } else {
                let lines: Vec<String> = tasks.iter().map(|t| format!("- [{}] {}（{}）", t.status.as_str(), t.title, short(&t.id))).collect();
                format!("你名下 {} 个派发任务：\n{}\n\n开工后完成或受阻时务必 task_report 回报（状态 + 报告 + 证据路径）。", tasks.len(), lines.join("\n"))
            };
            Ok(ToolOutput { data: serde_json::json!({ "tasks": data }), text })
        }
        "task_report" => {
            let caller = need_caller()?;
            let status = s("status").as_deref().and_then(Status::parse).ok_or_else(bad_status)?;
            let evidence = {
                let collected = array_of("evidence");
                (!collected.is_empty()).then_some(collected)
            };
            let task = engine
                .report(&caller, &required("taskId")?, status, &required("text")?, evidence.clone())
                .await?;
            let count = evidence.as_ref().map(Vec::len).unwrap_or(0);
            let text = format!(
                "回报已记录：任务「{}」→ {}（证据 {count} 项）。等待 Manager 形式核验{}。",
                task.title,
                task.status.as_str(),
                if task.status == Status::WaitingCheck { "；需终审任务将等用户终审" } else { "" }
            );
            let data = serde_json::json!({
                "id": task.id,
                "title": task.title,
                "status": task.status.as_str(),
                "evidenceCount": count,
            });
            Ok(ToolOutput { data, text })
        }
        "task_test_doc" => {
            let caller = need_caller()?;
            let task = engine.set_test_doc(&caller, &required("taskId")?, &required("text")?).await?;
            let at = task.test_doc.as_ref().map(|d| d.at).unwrap_or_else(now_ms);
            let text = format!("测试文档已写回卡片（{}），任务 {}。", crate::render::format_local_cn(at), task.id);
            let data = serde_json::json!({ "id": task.id, "at": at });
            Ok(ToolOutput { data, text })
        }
        other => Err(OrchestratorError::new(ErrorCode::InvalidInput, format!("unknown task tool {other}"))),
    }?;
    Ok(ToolOutput::new(out.data, out.text))
}
