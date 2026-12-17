//! Plain-text / Markdown prompt builders for two-layer managers and execution sessions.

use crate::models::{
    AcceptanceGate, GoalNode, ManualAcceptanceGuide, QuestionAnswer, TaskQuestion, TaskRecord,
    TaskReport, WorkspaceBrief,
};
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
        2. 能从需求与工作区列表判断归属时直接调用 `task_dispatch`；确有多种可能时按最匹配的目录派发并在说明里写明假设，不要停下来等用户确认；仅当需求会触及不可逆操作（删除数据、改生产配置、对外发布、凭据或金钱）时才用 `task_question` 传 `safety` 等人工。\n",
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
        3. 代码任务默认走「开发 ↔ 更高一档模型测试 → 验收圈冒烟与人工测试文档」闭环；仅纯文档/配置改动可对任务传 `skipTest: true`，仅免人工验收的门控可传 `skipAcceptance: true`。\n\
        4. 任务与目标标题只写事项本身，不要在标题里追加「（已完成）」「（进行中）」等状态文字（界面会自动展示实时状态徽章）。\n\
        5. 调度核心默认按自治等级自动推进：有歧义时自行选择折中方案并在任务内容/汇报里写明假设，不要停下等用户；确需人工只有两类——(a) 不可逆/安全门（删除数据、改动生产配置、对外发布、凭据、金钱）：`task_question` 传 `safety: \"irreversible\"|\"data-loss\"|\"credentials\"|\"production\"|\"external\"|\"money\"` 且 `blocking: true`，系统不会自动答复；(b) 普通问题：登记时给出 `recommendation`、`defaultAnswer` 或带 `options[].isDefault` 的选项，系统会按默认自动答复并记录，不会阻塞任务。\n",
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
        2. 不要停下来等用户：遇到需要决定的点时自行按最保守可行方案推进，并把假设写进汇报。确有不可逆操作（删除数据、改生产配置、对外发布、凭据、金钱）时调用 `task_question` 并传 `safety: \"irreversible\"|\"data-loss\"|\"credentials\"|\"production\"|\"external\"|\"money\"`（系统只对安全门等人工）；普通问题请带 `recommendation` / `defaultAnswer` / 带 `isDefault` 的 `options`，系统会按默认自动答复并继续，不阻塞。\n\
        3. 全部完成后必须调用 `task_report`（`taskId: \"{}\"`, `status: \"done\" | \"failed\"`）提交 Markdown 汇报（含改动文件、实现要点、已做自检与未做项）；{}本工具支持多次/再次汇报，每次响应返工后都必须再次调用 `task_report`。\n\
        4. 若在 worktree 分支工作，严禁自动 `git merge` 到主分支。",
        task.id,
        if task.skip_test {
            ""
        } else {
            "提交 `done` 后系统会自动拉起更高一档模型的独立测试会话进行测试与补测，发现问题会直接打回本会话修复；"
        }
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

/// Auto-answer handoff delivered when the engine answers a task question on the user's behalf.
pub fn auto_answer_brief(task: &TaskRecord, question: &TaskQuestion, answer: &QuestionAnswer) -> String {
    format!(
        "# 系统已自动答复任务问题（{}）\n\n\
        - 任务 ID：`{}`\n\
        - 标题：{}\n\
        - 问题 ID：`{}`\n\
        - 原问题：{}\n\n\
        ## 自动采用的答案\n{}\n\n\
        这是按自治等级自动做出的默认决策（来源：{}），用户之后仍可覆盖该答案。请直接依据上述答案继续推进，不要停下来等待用户回复。",
        question.id,
        task.id,
        task.title,
        question.id,
        question.text,
        answer.text,
        answer.source.as_str()
    )
}

/// Attention queue notification delivered to the project manager (non-blocking).
pub fn attention_brief(project: &str, items: &[String]) -> String {
    let mut out = format!("# 需关注事项（自动编排，非阻塞）\n\n- 项目目录：`{project}`\n\n");
    for item in items {
        let _ = writeln!(out, "- {item}");
    }
    out.push_str(
        "\n## 处理要求\n\
        1. 这些事项由调度核心自动决策后标记为需人工关注（needsAttention），任务流程不会被阻塞。\n\
        2. 请用 `task_list` 查看对应任务/验收圈，能自行修复的按最保守方案处理并更新汇报；确属不可逆或需用户拍板的，才用 `task_question` 传 `safety` 等人工。\n",
    );
    out
}

/// Manager notification when a gate is auto-accepted under the autonomy policy.
pub fn acceptance_auto_accepted_pm_brief(
    project: &str,
    gate: &AcceptanceGate,
    guide: Option<&ManualAcceptanceGuide>,
    review_window_until: Option<i64>,
) -> String {
    let window = review_window_until
        .map(|t| format!("复议窗口截止：{t}（毫秒时间戳），窗口内用户可打回覆写。"))
        .unwrap_or_else(|| "未保留复议窗口。".to_string());
    let features = guide
        .map(|g| g.features.iter().map(|f| format!("- {}", f.name)).collect::<Vec<_>>().join("\n"))
        .unwrap_or_default();
    format!(
        "# 验收圈已自动接受\n\n\
        - 项目目录：`{project}`\n\
        - 验收圈：`{}` · {}\n\
        - {window}\n\n\
        验收会话已提交冒烟与人工测试文档，调度核心按自治等级自动接受并放行下游（记录在审计中）。\n\n\
        ## 功能点\n{}",
        gate.id, gate.title, features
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

/// Brief delivered to the per-task independent Test Session (strictly higher model tier).
pub fn test_session_brief(
    task: &TaskRecord,
    dev_report: Option<&TaskReport>,
    diff_summary: Option<&str>,
    is_followup: bool,
    acceptance_feedback: Option<&str>,
) -> String {
    let heading = if acceptance_feedback.is_some() {
        "# 验收打回：测试会话补复现与复查"
    } else if is_followup {
        "# 开发已返工修复：测试会话复测"
    } else {
        "# 独立测试会话简报（开发完成后核验）"
    };
    let mut out = format!("{heading}\n\n");
    let _ = writeln!(out, "- 任务 ID：`{}`", task.id);
    let _ = writeln!(out, "- 标题：{}", task.title);
    let _ = writeln!(out, "- 项目目录：`{}`", task.project);
    let _ = writeln!(out, "- 工作目录：`{}`（与开发会话共享同一工作树，请直接在此目录跑测与补测）", task.directory);
    if let Some(branch) = task.worktree_branch.as_deref() {
        let _ = writeln!(out, "- 隔离分支：`{branch}`（严禁自动 `git merge`）");
    }
    if let Some(m) = task.test_model.as_deref() {
        let _ = writeln!(out, "- 测试会话模型：`{m}`");
    }
    let _ = writeln!(out, "- 当前测试返工轮次：{}", task.test_round);
    let _ = writeln!(out, "\n## 任务需求\n{}\n", task.content);

    if let Some(fb) = acceptance_feedback.map(str::trim).filter(|s| !s.is_empty()) {
        let _ = writeln!(
            out,
            "## 验收会话打回意见（必须先补复现测试）\n{fb}\n\n\
            > **硬性要求**：验收会话在用户路径冒烟中发现了上述问题。你必须先定位为何现有测试漏掉了该问题、补写能够稳定复现该缺陷的测试代码并运行确认其暴露问题，再带着复现用例与错误证据调用 `task_report(taskId: \"{}\", status: \"done\", verdict: \"reject\", text: ...)` 打回开发会话修复（切忌只做空转传话）。\n",
            task.id
        );
    }

    if let Some(rep) = dev_report {
        let _ = writeln!(out, "## 上一阶段（开发会话）完成内容\n{}\n", rep.text);
        if let Some(ev) = &rep.evidence
            && !ev.is_empty()
        {
            out.push_str("### 开发附带证据\n");
            for item in ev {
                let _ = writeln!(out, "- {item}");
            }
            out.push('\n');
        }
    }

    if let Some(diff) = diff_summary.map(str::trim).filter(|s| !s.is_empty()) {
        let _ = writeln!(out, "## 当前工作区改动摘要（Git）\n```text\n{diff}\n```\n");
    }

    let _ = writeln!(
        out,
        "## 测试会话执行步骤与裁决要求\n\
        1. **第一步（跑现有测试）**：完整运行本任务相关的既有测试代码与静态检查，核对是否全部通过。\n\
        2. **第二步（补齐缺漏测试并复测）**：逐项对照需求与改动代码，若有缺少测试覆盖的逻辑、边界条件或回归场景，直接在当前目录补齐测试代码，然后重新完整运行测试。\n\
        3. **第三步（提交正式裁决）**：\n\
           - 若发现**任何**测试失败、代码缺陷、行为不符或需求遗漏：调用 `task_report`（`taskId: \"{}\"`, `status: \"done\"`, `verdict: \"reject\"`, `text`: 写清具体失败原因、复现步骤、相关文件/测试名与修复要点），系统会自动打回原开发会话修复后再交回本会话复测。\n\
           - 若确认**零问题**且所有测试（含新补测试）全绿：调用 `task_report`（`taskId: \"{}\"`, `status: \"done\"`, `verdict: \"pass\"`, `text`: 测试通过摘要与补测清单, `evidence`: 关键命令与结果），系统将正式放行下游任务。\n\
        4. **严禁**直接输出文字就结束而不调 `task_report`；测试会话可补写测试代码，但业务功能缺陷请打回开发会话修复，不要替开发掩盖问题。",
        task.id, task.id
    );
    out
}

/// Rework brief sent from Test Session back to the existing Dev Session.
pub fn test_rejection_to_dev_brief(
    task: &TaskRecord,
    test_report: &TaskReport,
    round: u32,
    max_rounds: u32,
    escalated_model: Option<&str>,
) -> String {
    let model_line = match escalated_model {
        Some(m) => format!("- 模型路由：连续返工已自动原地升级至 `{m}`\n"),
        None => String::new(),
    };
    let mut out = format!(
        "# 测试会话打回返工（第 {round}/{max_rounds} 轮）\n\n\
        - 任务 ID：`{}`\n\
        - 标题：{}\n\
        - 工作目录：`{}`\n\
        {model_line}\n\
        ## 测试会话发现的问题与复现信息\n{}\n",
        task.id, task.title, task.directory, test_report.text
    );
    if let Some(ev) = &test_report.evidence
        && !ev.is_empty()
    {
        out.push_str("\n### 测试证据\n");
        for item in ev {
            let _ = writeln!(out, "- {item}");
        }
    }
    let _ = writeln!(
        out,
        "\n## 修复要求\n\
        1. 请在当前会话完整上下文基础上彻底修复上述全部问题（保留测试会话新补的回归测试，确保它们全部通过）。\n\
        2. 修复并自检完成后，再次调用 `task_report`（`taskId: \"{}\"`, `status: \"done\"`, `text`: 修复说明与改动文件），系统会自动交回测试会话复测。",
        task.id
    );
    out
}

/// Summary of one goal handed over into an Acceptance Session.
pub struct AcceptanceGoalBriefInput {
    pub goal_id: String,
    pub goal_title: String,
    pub tasks_summary: String,
}

/// Brief delivered to the per-gate Acceptance Session (user-path smoke check + Manual Acceptance Guide).
pub fn acceptance_session_brief(
    project: &str,
    gate: &AcceptanceGate,
    goals: &[AcceptanceGoalBriefInput],
    worktree_notes: &[String],
    diff_summaries: &[(String, String)],
    is_followup: bool,
) -> String {
    let heading = if is_followup {
        "# 验收会话复验（返工后重新冒烟）"
    } else {
        "# 专门验收会话简报（逐模块冒烟与人工测试文档）"
    };
    let mut out = format!("{heading}\n\n");
    let _ = writeln!(out, "- 项目目录：`{project}`");
    let _ = writeln!(out, "- 验收圈 ID：`{}`", gate.id);
    let _ = writeln!(out, "- 验收圈名称：{}", gate.title);
    let _ = writeln!(out, "- 当前外环返工轮次：{}", gate.acceptance_round);

    if !worktree_notes.is_empty() {
        out.push_str("\n## 多 worktree 提示（严禁自动 git merge）\n");
        out.push_str("本验收圈包含多个尚未合并的 worktree 分支；请按以下目录分别核验，并在最终人工测试文档中明确标注「各分支尚未合并」：\n");
        for line in worktree_notes {
            let _ = writeln!(out, "- {line}");
        }
    }

    out.push_str("\n## 本次待验收的功能目标与已完成改动\n");
    for g in goals {
        let _ = writeln!(out, "### 目标 `{}` · {}\n{}", g.goal_id, g.goal_title, g.tasks_summary);
    }

    if !diff_summaries.is_empty() {
        out.push_str("\n## 工作区改动摘要（Git）\n");
        for (dir, diff) in diff_summaries {
            let _ = writeln!(out, "### `{dir}`\n```text\n{diff}\n```");
        }
    }

    let _ = writeln!(
        out,
        "\n## 验收会话严格纪律与执行步骤\n\
        1. **不跑单元测试**：前置测试会话已完成单测与补测，本会话专注按真实用户路径逐模块冒烟。\n\
        2. **逐模块简单点一遍**：针对上面每个新增/改动模块，在隔离的 **agent 桌面**（网页优先 `ego-browser`，原生窗口用 `agent-seat-probe`/`scoped-shot`；纯后端/CLI 做黑盒命令冒烟）把核心用户入口简单点一遍、跑一遍，确认无报错、无明显断链即可，不必重复做细粒度全覆盖测试。\n\
        3. **若发现任何问题**：立即调用 `task_acceptance_submit`（`project: \"{project}\"`, `gateId: \"{}\"`, `verdict: \"reject\"`, `rejectGoals: [{{ \"goalId\": \"...\", \"reason\": \"清晰的问题描述与复现操作\" }}]`），系统会自动打回对应测试会话补复现用例并返工开发。\n\
        4. **若全部模块冒烟通过**：调用 `task_acceptance_submit`（`project: \"{project}\"`, `gateId: \"{}\"`, `verdict: \"pass\"`, `manualGuide: {{ ... }}`）提交**人工测试文档**——这是用户验收时唯一会看的东西，只写用户看得懂、用得上的内容：\n\
           - `launch`（必填，字符串数组）：用户点「一键启动」时逐条执行的命令，写你冒烟时实际跑通的那条启动命令，一条一个程序/服务。**必须可重复执行**（用户可能关掉窗口后再点一次）：后台程序用 `setsid nohup … &`，服务用 `systemctl --user start …`，网页用 `xdg-open <地址>`；不要写会一直占着不退出的命令。按钮由后台服务在用户生产桌面执行，会自动切到生产桌面，命令里不用写桌面环境变量；启动后新出现的窗口会自动切到前台并聚焦，命令里也不要再写聚焦/sleep 等待。\n\
           - `deviceNotes`（必填字符串，不需要就填空串）：需要用户亲手连接或操作的设备说明（接什么、怎么接、接好怎么确认）。\n\
           - `features`（必填，数组，至少 1 项）：要用户验收的功能点，每项三个字段都必填：`name` 功能点名称；`howToTest` 用户怎么操作（点哪里、按什么键、输入什么）；`expected` 操作后应该看到什么。\n\
           - `changedFiles`：本次改动了哪些文件。\n\
           - `notDone`：本次哪些东西没有做或存在未覆盖范围（若无请明确写「无」）。\n\
           **不要**提前在用户生产桌面启动待验收程序：用户在验收面板点「一键启动」自己启动（也是意外关闭后的重启方式）。\n\
        5. **严禁**只发文字而不调用 `task_acceptance_submit`。",
        gate.id, gate.id
    );
    out
}

/// One-shot reminder when Test or Acceptance session ends a turn without submitting its formal verdict.
pub fn verdict_nudge_brief(is_acceptance: bool, id_desc: &str) -> String {
    if is_acceptance {
        format!(
            "# 提醒：请提交正式验收裁决\n\n\
            你刚结束本轮回复，但尚未调用 `task_acceptance_submit`（{id_desc}）。系统不会把纯文本回复当作验收通过。\n\
            请立即调用 `task_acceptance_submit` 提交 `verdict: \"pass\"`（附完整 `manualGuide`：启动命令 + 功能点清单 + 改动文件 + 未做项）或 `verdict: \"reject\"`（附 `rejectGoals`）。"
        )
    } else {
        format!(
            "# 提醒：请提交正式测试裁决\n\n\
            你刚结束本轮回复，但尚未调用 `task_report` 提交 `verdict`（{id_desc}）。系统不会把纯文本回复当作测试通过。\n\
            请立即调用 `task_report` 并显式传入 `verdict: \"pass\"` 或 `verdict: \"reject\"`。"
        )
    }
}

/// Notification delivered to Project Manager when Acceptance Session passes and Manual Acceptance Guide is ready.
pub fn acceptance_ready_pm_brief(
    project: &str,
    gate: &AcceptanceGate,
    guide: &ManualAcceptanceGuide,
) -> String {
    format!(
        "# 验收会话通过：人工测试文档已就绪\n\n\
        - 项目目录：`{project}`\n\
        - 验收圈：`{}` · {}\n\n\
        验收会话已完成逐模块冒烟并提交了人工测试文档。当前验收圈已进入「待人工验收」，无需再打扰开发会话。\n\n\
        ## 功能点\n{}\n\n\
        ## 未做项\n{}\n",
        gate.id,
        gate.title,
        guide.features.iter().map(|f| format!("- {}", f.name)).collect::<Vec<_>>().join("\n"),
        guide.not_done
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
            phase: crate::models::TaskPhase::Dev,
            test_session_id: None,
            test_model: None,
            test_round: 0,
            test_nudge_count: 0,
            skip_test: false,
            pending_acceptance_feedback: None,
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
            needs_attention: false,
            attention_reason: None,
            risk_notes: Vec::new(),
            assumptions: Vec::new(),
            next_retry_at: None,
            retry_budget_used: 0,
            questions: vec![TaskQuestion {
                id: "q-1".into(),
                text: "是否保留旧接口？".into(),
                recommendation: Some("直接删除".into()),
                blocking: false,
                at: 100,
                answer: Some(QuestionAnswer {
                    text: "删除旧接口".into(),
                    at: 200,
                    source: crate::models::AnswerSource::User,
                    overridden_from: None,
                }),
                safety: None,
                default_answer: None,
                options: Vec::new(),
                deadline_at: None,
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
            path: "/mnt/Storage/projects-legacy/MyAI".into(),
        }];
        let brief = global_manager_brief("修一下登录页", Some("/mnt/Storage/projects-legacy/MyAI"), Some("webhook"), &ws);
        assert!(brief.contains("MyAI"));
        assert!(brief.contains("/mnt/Storage/projects-legacy/MyAI"));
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

    #[test]
    fn autonomy_briefs_carry_defaults_safety_and_attention() {
        let task = sample_task();
        let pm = project_manager_brief(&task, false);
        assert!(pm.contains("safety"), "manager brief should explain safety gates");
        assert!(pm.contains("defaultAnswer"));
        let exec = execution_brief(&task, false);
        assert!(exec.contains("不要停下来等用户"), "exec brief should forbid waiting");
        assert!(exec.contains("recommendation"));
        assert!(exec.contains("irreversible"));

        let auto = crate::models::QuestionAnswer::auto(
            "按推荐：删除旧接口",
            300,
            crate::models::AnswerSource::Recommendation,
        );
        let brief = auto_answer_brief(&task, &task.questions[0], &auto);
        assert!(brief.contains("自动答复"));
        assert!(brief.contains("recommendation"));
        assert!(brief.contains("删除旧接口"));

        let att = attention_brief("/p", &["task-x 重试预算耗尽".to_string()]);
        assert!(att.contains("needsAttention"));
        assert!(att.contains("task-x"));

        let gate = AcceptanceGate {
            id: "gate-1".into(),
            title: "阶段验收".into(),
            goal_ids: vec!["g1".into()],
            blocking: true,
            decisions: std::collections::BTreeMap::new(),
            order: 1,
            acceptance_session_id: None,
            acceptance_model: None,
            acceptance_state: crate::models::AcceptanceState::ReadyForHuman,
            acceptance_round: 0,
            acceptance_nudge_count: 0,
            acceptance_auto_retries: 0,
            acceptance_last_note: None,
            manual_guide: None,
            skip_acceptance: false,
            auto_accept: true,
            review_window_until: Some(1234),
            risk_notes: Vec::new(),
            safety_sensitive: false,
            created_at: 1,
            updated_at: 1,
        };
        let auto_gate = acceptance_auto_accepted_pm_brief("/p", &gate, None, gate.review_window_until);
        assert!(auto_gate.contains("自动接受"));
        assert!(auto_gate.contains("1234"));
    }
}
