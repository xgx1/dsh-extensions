//! Plain-text / Markdown prompt builders for two-layer managers and execution sessions.

use crate::models::{GoalNode, TaskQuestion, TaskRecord, TaskReport, WorkspaceBrief};
use std::fmt::Write;

/// Routing brief delivered to the global console manager.
pub fn global_manager_brief(
    text: &str,
    project_hint: Option<&str>,
    source: Option<&str>,
    workspaces: &[WorkspaceBrief],
) -> String {
    let mut out = String::from("# 新任务派发（大管理器路由）\n\n");
    if let Some(src) = source {
        let _ = writeln!(out, "- 来源：{src}");
    }
    if let Some(hint) = project_hint {
        let _ = writeln!(out, "- 指定/建议项目目录：{hint}");
    }
    let _ = writeln!(out, "\n## 任务需求\n{text}\n");
    out.push_str("## 可用工作区列表\n");
    if workspaces.is_empty() {
        out.push_str("- （当前无已登记工作区）\n");
    } else {
        for ws in workspaces {
            let _ = writeln!(out, "- {} : `{}`", ws.title, ws.path);
        }
    }
    out.push_str(
        "\n## 执行要求\n\
        1. 判断该需求归属的项目目录，调用 `task_dispatch` 转交对应项目管理器。\n\
        2. 若无法从需求中确定目标项目，请直接向用户确认，不要猜测目录。\n",
    );
    out
}

/// Project brief delivered to a per-project manager session.
pub fn project_manager_brief(task: &TaskRecord, reused: bool) -> String {
    let heading = if reused {
        "# 项目任务提醒（复用已有卡片）"
    } else {
        "# 新项目任务指派"
    };
    let mut out = format!("{heading}\n\n");
    let _ = writeln!(out, "- 任务 ID：`{}`", task.id);
    let _ = writeln!(out, "- 标题：{}", task.title);
    let _ = writeln!(out, "- 项目目录：`{}`", task.project);
    let _ = writeln!(out, "- 运行方式：`{}`", task.run_mode.as_str());
    if task.needs_review {
        out.push_str("- 人工确认：完成后需用户确认\n");
    }
    if let Some(src) = task.source.as_deref() {
        let _ = writeln!(out, "- 来源：{src}");
    }
    let _ = writeln!(out, "\n## 任务内容\n{}\n", task.content);
    out.push_str(
        "## 执行要求\n\
        1. 先用 `task_list` 查看该项目已有任务清单与编排图（`graphs`），检查与现有批次是否重复、重叠或存在先后依赖。\n\
        2. 用 `task_refactor` 自主重构项目编排图（若发现系统自动生成的 `goal-auto-*` / `gate-auto-accept` 占位节点，可直接用正式功能目标圆圈与软/硬验收圈替换，引擎会自动清理空占位节点）：按功能点合并去重、梳理先后依赖、重排插队顺序并拆分为多执行会话；重构后引擎会自动按依赖链拉起就绪任务。\n\
        3. 任务与目标标题只写事项本身，不要在标题里追加「（已完成）」「（进行中）」等状态文字（界面会自动展示实时状态徽章）。\n\
        4. 仅当需求本身存在歧义或冲突时，调用 `task_question`（阻塞问题传 `blocking: true`）挂在卡片上向用户确认。\n",
    );
    out
}

/// Execution brief delivered to a task's execution session.
pub fn execution_brief(task: &TaskRecord, is_retry: bool) -> String {
    let heading = if is_retry {
        "# 任务恢复执行简报"
    } else {
        "# 任务执行简报"
    };
    let mut out = format!("{heading}\n\n");
    let _ = writeln!(out, "- 任务 ID：`{}`", task.id);
    let _ = writeln!(out, "- 标题：{}", task.title);
    let _ = writeln!(out, "- 项目目录：`{}`", task.project);
    let _ = writeln!(out, "- 工作目录：`{}`", task.directory);
    let _ = writeln!(out, "- 运行方式：`{}`", task.run_mode.as_str());
    if let Some(branch) = task.worktree_branch.as_deref() {
        let _ = writeln!(out, "- 隔离分支：`{branch}`（严禁自动执行 `git merge`）");
    }
    let _ = writeln!(out, "\n## 任务需求\n{}\n", task.content);

    if !task.questions.is_empty() {
        out.push_str("## 问答记录\n");
        for q in &task.questions {
            let _ = writeln!(out, "- Q({}): {}", q.id, q.text);
            if let Some(ans) = &q.answer {
                let _ = writeln!(out, "  - A: {}", ans.text);
            }
        }
        out.push('\n');
    }
    let _ = writeln!(
        out,
        "## 约束与交付要求\n\
        1. 多步骤拆解与进度请使用官方 `@deepseek-ai/dsh-timeline` 工具管理；任务台只维护任务清单。\n\
        2. 遇需用户决策的问题调用 `task_question` 挂在卡片上；若问题导致当前及后续依赖无法继续，传 `blocking: true` 暂停当前与下游链条等待用户回复。\n\
        3. 全部完成后必须调用 `task_report`（`taskId: \"{}\"`, `status: \"done\" | \"failed\"`）提交 Markdown 汇报（含改动、验证命令/结果、证据路径与遗留项）；本工具支持多次/再次汇报，后续每次响应用户追问、回答或返工后都必须再次调用 `task_report`，让最新答复直接展示在任务管理面板。\n\
        4. 若在 worktree 分支工作，严禁自动 `git merge` 到主分支。",
        task.id
    );
    out
}

/// Handoff message sent when the user answers an open question on a task card.
pub fn question_answer_brief(task: &TaskRecord, question: &TaskQuestion, answer_text: &str) -> String {
    format!(
        "# 用户已回复任务问题\n\n\
        - 任务 ID：`{}`\n\
        - 标题：{}\n\
        - 问题 ID：`{}`\n\
        - 原问题：{}\n\n\
        ## 用户回复\n{}\n\n\
        请依据上述回复继续推进该任务；处理完毕后请调用 `task_report`（`taskId: \"{}\"`, `status: \"done\" | \"failed\"`）更新最终汇报与完成状态。",
        task.id, task.title, question.id, question.text, answer_text, task.id
    )
}

/// Summary notification sent to the project manager when an execution session submits a report.
pub fn report_notification_brief(task: &TaskRecord, report: &TaskReport) -> String {
    let mut out = format!(
        "# 执行会话已提交任务汇报\n\n\
        - 任务 ID：`{}`\n\
        - 标题：{}\n\
        - 状态：`{}`\n\n\
        ## 汇报摘要\n{}\n",
        task.id, task.title, task.status.as_str(), report.text
    );
    if let Some(evidence) = &report.evidence
        && !evidence.is_empty()
    {
        out.push_str("\n## 证据路径\n");
        for item in evidence {
            let _ = writeln!(out, "- {item}");
        }
    }
    out
}

/// Rework message delivered to an existing execution session when an acceptance gate rejects a goal.
pub fn rejection_rework_brief(
    task: &TaskRecord,
    gate_title: &str,
    goal_title: &str,
    note: &str,
    escalated_model: Option<&str>,
) -> String {
    let model_line = match escalated_model {
        Some(m) => format!("- 返工交接模型：已升级切换至 `{m}`\n"),
        None => String::new(),
    };
    format!(
        "# 验收打回：交接返工\n\n\
        - 任务 ID：`{}`\n\
        - 功能目标：{}\n\
        - 验收圈：{}\n\
        {model_line}\n\
        ## 用户检查与打回意见\n{}\n\n\
        你已接手该任务的返工，请基于当前会话完整历史审查先前实现、彻底修复上述问题并重新自测；完成后再次调用 `task_report`（`taskId: \"{}\"`, `status: \"done\"`）提交验收。",
        task.id, goal_title, gate_title, note, task.id
    )
}

/// Attention brief delivered to the project manager when ready goals have 0 linked tasks.
pub fn empty_goal_attention_brief(
    project: &str,
    goals: &[&GoalNode],
    explicit_user_start: bool,
) -> String {
    let heading = if explicit_user_start {
        "# 用户触发空目标执行（需拆单或清理）"
    } else {
        "# 编排图存在已就绪的空目标（项目已无运行中会话）"
    };
    let mut out = format!("{heading}\n\n- 项目目录：`{project}`\n\n## 待处理空目标（0 张关联任务）\n");
    for g in goals {
        let batch = g.batch.as_deref().map(|b| format!(" [{b}]")).unwrap_or_default();
        let _ = writeln!(out, "- `{}` · {}{}", g.id, g.title, batch);
        if let Some(desc) = g.description.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            let _ = writeln!(out, "  说明：{desc}");
        }
    }
    let _ = write!(
        out,
        "\n## 执行要求\n\
        1. 先调用 `task_list`（`project: \"{project}\"`）查看当前全部任务、目标圆圈与验收圈状态。\n\
        2. 若上述目标的交付内容实际已由其他已完成任务覆盖，请调用 `task_refactor` 传 `removeGoalIds` 移除多余空目标（验收圈引用会同步清理）。\n\
        3. 若该目标确实尚未实施，请调用 `task_refactor` 传 `upsertTasks`（绑定对应 `goalId`）并设 `autoStart: true` 拆单拉起执行。\n"
    );
    out
}

/// Refactor request brief delivered to the project manager from the Project Graph UI.
pub fn refactor_request_brief(project: &str, request_text: &str) -> String {
    format!(
        "# 用户发起项目任务重构请求\n\n\
        - 项目目录：`{}`\n\n\
        ## 重构诉求\n{}\n\n\
        ## 执行要求\n\
        1. 先调用 `task_list`（`project: \"{}\"`）查看现有任务清单与编排图。\n\
        2. 调用 `task_refactor` 合并重复项、调整依赖与插队顺序、更新目标圆圈（`goals`）和验收圈（`gates`）。\n\
        3. 重构完成后简短汇报调整摘要；仅在存在真实歧义时提问。",
        project, request_text, project
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::{QuestionAnswer, RunMode, Status};

    fn sample_task() -> TaskRecord {
        TaskRecord {
            id: "task-12345678".into(),
            title: "修复编译错误".into(),
            content: "清理 clippy 告警并通过全部单测".into(),
            status: Status::Running,
            project: "/repo/demo".into(),
            directory: "/state/worktrees/task1234".into(),
            run_mode: RunMode::Worktree,
            worktree_branch: Some("task/task1234".into()),
            worktree_path: Some("/state/worktrees/task1234".into()),
            global_session_id: None,
            project_session_id: Some("pm-1".into()),
            exec_session_id: Some("exec-1".into()),
            source: Some("inbox:demo.md".into()),
            goal_id: None,
            batch: None,
            depends_on: Vec::new(),
            pause_reason: None,
            model: None,
            escalation_index: 0,
            model_history: Vec::new(),
            needs_review: true,
            acknowledged: false,
            auto_retries: 0,
            questions: vec![TaskQuestion {
                id: "q-1".into(),
                text: "是否保留旧接口？".into(),
                recommendation: Some("直接删除".into()),
                blocking: false,
                at: 100,
                answer: Some(QuestionAnswer {
                    text: "删除旧接口".into(),
                    at: 200,
                }),
            }],
            report: None,
            reports: Vec::new(),
            created_at: 1,
            updated_at: 2,
        }
    }

    #[test]
    fn global_brief_includes_workspaces_and_hint() {
        let ws = vec![WorkspaceBrief {
            title: "MyAI".into(),
            path: "/home/sx/projects/MyAI".into(),
        }];
        let brief = global_manager_brief("修一下登录页", Some("/home/sx/projects/MyAI"), Some("webhook"), &ws);
        assert!(brief.contains("MyAI"));
        assert!(brief.contains("/home/sx/projects/MyAI"));
        assert!(brief.contains("webhook"));
        assert!(brief.contains("task_dispatch"));
    }

    #[test]
    fn exec_project_qa_and_report_briefs_carry_required_context() {
        let task = sample_task();
        let pm = project_manager_brief(&task, false);
        assert!(pm.contains("task-12345678"));
        assert!(pm.contains("task_refactor"));

        let exec = execution_brief(&task, false);
        assert!(exec.contains("task-12345678"));
        assert!(exec.contains("@deepseek-ai/dsh-timeline"));
        assert!(exec.contains("task/task1234"));
        assert!(exec.contains("git merge"));
        assert!(exec.contains("task_report"));
        assert!(exec.contains("删除旧接口"));

        let qa = question_answer_brief(&task, &task.questions[0], "同意删除");
        assert!(qa.contains("q-1"));
        assert!(qa.contains("同意删除"));

        let rep = TaskReport {
            text: "全部测试通过".into(),
            at: 300,
            evidence: Some(vec!["cargo test: 42 passed".into()]),
            status: Some("done".into()),
        };
        let notif = report_notification_brief(&task, &rep);
        assert!(notif.contains("task-12345678"));
        assert!(notif.contains("全部测试通过"));
        assert!(notif.contains("cargo test: 42 passed"));
    }
}