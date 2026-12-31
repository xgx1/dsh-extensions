//! Plain-text / Markdown prompt builders for two-layer managers and execution sessions.

use crate::models::{
    AcceptanceGate, GoalNode, ManualAcceptanceGuide, StructureDiagnostics,
    TaskAttachment, TaskQuestion, TaskRecord, TaskReport, WorkspaceBrief,
};
use crate::structure::STRUCTURE_REVIEW_DIRECTIVE;
use std::fmt::Write;

const QUESTION_RULE: &str = "提问一律用卡片，不在正文提问。普通询问用 `ask_user_question`，默认不等，可多次新增，用户随时补答；只有必须立即由本人决定时显式传 `wait: true`，无限等待全部答完。需留在任务记录的问题改用 `task_question`，默认不阻塞，仅必须立即回答时传 `blocking: true`，不可逆操作另标 `safety`（如 `irreversible`）。`recommendation`、`defaultAnswer` 和候选项仅供参考，不得代答或把未答视为同意。";

/// Shared negative instruction for task-dispatched sessions: all structured reporting goes through
/// `task_report` / `task_acceptance_submit`, so the chat reply itself must not repeat it as a summary.
const NO_SUMMARY_RULE: &str = "最终答复不要在对话正文写「结论」「总结」「回顾」「小结」之类的收尾段落或客套句；任务结果只通过 `task_report` / `task_acceptance_submit` 写回任务卡片，对话正文非必要不输出文字，需要时只写一句极简说明";

/// 用户验收时唯一会看的东西：人工测试文档（manualGuide）的硬要求，验收圈简报与批量验收简报共用。
const MANUAL_GUIDE_RUBRIC: &str = r#"「人工测试文档」（`manualGuide`，`verdict: "pass"` 时必填）是用户验收时唯一会看的材料：用户不看代码、不读日志，要能照着它自己启动、自己动手测、自己判断过没过。逐字段写清：
- `launch`（必填，字符串数组，至少 1 条）：用户点「一键启动」时逐条执行的命令，一个程序/服务一条，写你冒烟时实际跑通的那条，**必须可重复执行**。网页用 `xdg-open <地址>`，常驻服务用 `systemctl --user start <unit>`，后台程序用 `setsid nohup <命令> &`；命令由后台自动在项目目录里执行（不用写 cd），也不用写桌面环境变量、sleep 或窗口聚焦（启动后新窗口会自动切到前台并聚焦）。**禁止用「跑门禁脚本 / 跑单测 / 打开报告」充当启动命令**——用户要点得到能上手的东西。
- `features`（必填，数组，至少 1 项，本次做了哪些功能就写几项）：每项三个字段都必填——`name` 用用户语言写功能名（不要写类名、文件名、commit）；`howToTest` 写用户怎么操作（点哪个按钮、按什么键、输入什么、打开哪个地址；纯用户视角，禁止编译/单测等 AI 内部操作）；`expected` 写操作后应该看到什么（具体文案、数字、退出码、文件名）。禁止「符合预期」「全部通过」「功能正常」这类空话。
- `passCriteria`（必填，字符串数组，至少 1 条）：逐条可核对的判定条件，用具体数字或文案写死，全部满足才算通过。
- `readingList`（必填，数组，至少 1 项）：验收前要先读的材料，每项必填：`title` 材料名称；`location` 在哪读（项目相对/绝对路径+行号或小节、URL、任务卡片或汇报标题）；`focus` 重点看什么 / 读完要核对哪些信息。
- `changedFiles`：本次改动了哪些文件；`notDone`：本次没做或没覆盖的范围（没有就写「无」）。
- `deviceNotes`：需要用户亲手连的设备（接什么、怎么接、接好怎么确认）；不需要就填空串。"#;

/// Shorter variant used by one-shot verdict nudges.
const NO_SUMMARY_NUDGE: &str =
    "提交后立即结束本轮，不要写「结论」「总结」等收尾段落或客套句；对话正文只作必要说明。";

/// 按三位分组格式化字节数（例如 `12,345`），便于简报列表阅读。
fn format_byte_count(bytes: u64) -> String {
    let raw = bytes.to_string();
    let mut out = String::with_capacity(raw.len() + raw.len() / 3);
    for (idx, ch) in raw.chars().enumerate() {
        if idx > 0 && (raw.len() - idx).is_multiple_of(3) {
            out.push(',');
        }
        out.push(ch);
    }
    out
}

/// 追加任务附件清单文本；无附件且无派发批次时完全不输出，保持既有简报不变。
fn push_attachment_section(
    out: &mut String,
    attachments: &[TaskAttachment],
    dispatch_id: Option<&str>,
) {
    if attachments.is_empty() && dispatch_id.is_none() {
        return;
    }
    let _ = writeln!(
        out,
        "## 任务附件（{} 个，已随本消息以附件块送达）",
        attachments.len()
    );
    if let Some(id) = dispatch_id {
        let _ = writeln!(
            out,
            "- 派发批次 ID：`{id}`（附件 {} 个；调用 `task_dispatch` 时原样传 `dispatchId`，附件会随卡片转交项目管理器）",
            attachments.len()
        );
    }
    for item in attachments {
        match item {
            TaskAttachment::Image { attachment, .. } => {
                let name = attachment
                    .name
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or("未命名图片");
                let _ = writeln!(
                    out,
                    "- [图片] {name}（{}×{}，{} 字节）",
                    attachment.width,
                    attachment.height,
                    format_byte_count(attachment.bytes)
                );
            }
            TaskAttachment::File { attachment, .. } => {
                let _ = writeln!(
                    out,
                    "- [文件] {}（{} 字节）",
                    attachment.name,
                    format_byte_count(attachment.bytes)
                );
            }
        }
    }
    if dispatch_id.is_some() {
        out.push_str("附件已随本条消息送达，请勿再向用户索要附件；调用 `task_dispatch` 时务必传入上述 `dispatchId`。\n");
    }
    out.push('\n');
}

/// Routing brief delivered to the global console manager.
pub fn global_manager_brief(
    text: &str,
    project_hint: Option<&str>,
    source: Option<&str>,
    workspaces: &[WorkspaceBrief],
    attachments: &[TaskAttachment],
    dispatch_id: Option<&str>,
) -> String {
    let mut out = String::from("# 新任务派发（大管理器路由）\n\n");
    if let Some(src) = source {
        let _ = writeln!(out, "- 来源：{src}");
    }
    if let Some(hint) = project_hint {
        let _ = writeln!(out, "- 指定/建议项目目录：{hint}");
    }
    let _ = writeln!(out, "\n## 任务需求\n{text}\n");
    push_attachment_section(&mut out, attachments, dispatch_id);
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
        2. 能判断归属时直接派发，并写明假设。\n",
    );
    out.push_str(QUESTION_RULE);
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
    push_attachment_section(&mut out, &task.attachments, None);
    out.push_str(
        "## 执行要求\n\
        1. 先用 `task_list` 查看该项目已有任务清单与编排图（`graphs`），检查与现有批次是否重复、重叠或存在先后依赖。\n\
        2. 用 `task_refactor` 自主重构项目编排图（若发现系统自动生成的 `goal-auto-*` 占位节点，可直接用正式功能目标圆圈替换，引擎会自动清理空占位节点）：按功能点合并去重、梳理先后依赖、重排插队顺序并拆分为多执行会话；重构后引擎会自动按依赖链拉起就绪任务。\n\
        3. **不要创建阶段验收圈（`upsertGates` 已停用）**；所有任务完成本地确定性自检并调用 `task_report(status=\"done\")` 后自动进入「待 AI 验收」队列并放行下游，由系统在每日固定时段（默认 07:00 / 11:00 / 14:00 / 19:00）自动发起批量 AI 验收会话统一核验。\n\
        4. 任务与目标标题只写事项本身，不要在标题里追加「（已完成）」「（进行中）」等状态文字（界面会自动展示实时状态徽章）。\n\
        5. 自治范围内可继续推进并写明假设。\n",
    );
    out.push_str(QUESTION_RULE);
    // 新任务默认进入「先审视、后启动」hold（默认 120s 到期自动放行）；审视后传 reviewSummary 立即放行。
    out.push_str("\n> 本任务已进入结构审视 hold：先审视并调用 `task_refactor(reviewSummary: ...)` 留痕，再自动启动；超时自动放行。\n\n");
    out.push_str(STRUCTURE_REVIEW_DIRECTIVE);
    out.push('\n');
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
    push_attachment_section(&mut out, &task.attachments, None);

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
        2. 在不依赖答案的范围内继续推进，写明假设。{QUESTION_RULE}\n\
        3. 全部完成后必须调用 `task_report`（`taskId: \"{}\"`, `status: \"done\" | \"failed\"`）提交 Markdown 汇报（含改动文件、实现要点、已做自检与未做项）；{}本工具支持多次/再次汇报，每次响应返工后都必须再次调用 `task_report`。\n\
        4. 若在 worktree 分支工作，严禁自动 `git merge` 到主分支。\n\
        5. `task_report` 已承载面向任务的完整汇报；{}。",
        task.id,
        if task.skip_test {
            ""
        } else {
            "提交 `done` 后系统会自动拉起更高一档模型的独立测试会话进行测试与补测，发现问题会直接打回本会话修复；"
        },
        NO_SUMMARY_RULE
    );
    out
}

/// Handoff message sent when the user answers an open question on a task card.
pub fn question_answer_brief(
    task: &TaskRecord,
    question: &TaskQuestion,
    answer_text: &str,
) -> String {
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

/// Attention queue notification delivered to the project manager (non-blocking).
pub fn attention_brief(project: &str, items: &[String]) -> String {
    let mut out = format!("# 需关注事项（自动编排，非阻塞）\n\n- 项目目录：`{project}`\n\n");
    for item in items {
        let _ = writeln!(out, "- {item}");
    }
    out.push_str(
        "\n## 处理要求\n\
        1. 这些事项标为 needsAttention。请用 `task_list` 查看对应任务/验收圈，能自行修复的按最保守方案处理并更新汇报。\n",
    );
    out.push_str(QUESTION_RULE);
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
        task.id,
        task.title,
        task.status.as_str(),
        report.text
    );
    if let Some(evidence) = &report.evidence
        && !evidence.is_empty()
    {
        out.push_str("\n## 证据路径\n");
        for item in evidence {
            let _ = writeln!(out, "- {item}");
        }
    }
    out.push_str("\n> 结论出来后会空出并发槽/解锁下游：请复核未开始（queued）任务结构，能并行/拆单/提前的立即调整（无需用户批准）。\n\n");
    out.push_str(STRUCTURE_REVIEW_DIRECTIVE);
    out.push('\n');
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
    let mut out =
        format!("{heading}\n\n- 项目目录：`{project}`\n\n## 待处理空目标（0 张关联任务）\n");
    for g in goals {
        let batch = g
            .batch
            .as_deref()
            .map(|b| format!(" [{b}]"))
            .unwrap_or_default();
        let _ = writeln!(out, "- `{}` · {}{}", g.id, g.title, batch);
        if let Some(desc) = g
            .description
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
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
    out.push('\n');
    out.push_str(STRUCTURE_REVIEW_DIRECTIVE);
    out.push('\n');
    out
}

/// Refactor request brief delivered to the project manager from the Project Graph UI.
pub fn refactor_request_brief(project: &str, request_text: &str) -> String {
    let mut out = format!(
        "# 用户发起项目任务重构请求\n\n\
        - 项目目录：`{}`\n\n\
        ## 重构诉求\n{}\n\n\
        ## 执行要求\n\
        1. 先调用 `task_list`（`project: \"{}\"`）查看现有任务清单与编排图。\n\
        2. 调用 `task_refactor` 合并重复项、调整依赖与插队顺序、更新目标圆圈（`goals`）；禁止创建阶段验收圈（统一走固定时段批量 AI 验收）。\n\
        3. 重构完成后把调整摘要写进 `reviewSummary` 留痕（无需用户批准）；仅当需求本身存在真实歧义时才走既有提问机制。",
        project, request_text, project
    );
    out.push('\n');
    out.push_str(STRUCTURE_REVIEW_DIRECTIVE);
    out.push('\n');
    out
}

/// 「结构审视」按钮（T5）：发送固定清单请求，即使无需改动也必须用 reviewSummary 留痕。
pub fn structure_review_request_brief(project: &str, extra_text: Option<&str>) -> String {
    let mut out = format!("# 用户发起结构审视请求\n\n- 项目目录：`{project}`\n");
    if let Some(extra) = extra_text.map(str::trim).filter(|s| !s.is_empty()) {
        let _ = writeln!(out, "\n## 补充说明\n{extra}");
    }
    out.push('\n');
    out.push_str(STRUCTURE_REVIEW_DIRECTIVE);
    out.push_str(
        "\n6. 本次是「结构审视」动作：即使判断无需改动，也要调用一次 `task_refactor(project, reviewSummary: ...)` 说明为何无需调整，用于关闭待审视 hold 并写入 lastStructureReview。\n",
    );
    out
}

/// 结构机会看门狗提醒（防抖）；只是提示，不改任务、不阻塞。
pub fn structure_review_nudge_brief(project: &str, diag: &StructureDiagnostics) -> String {
    let mut out = format!(
        "# 结构审视提醒（调度核心诊断到可优化机会）\n\n- 项目目录：`{project}`\n\n## 结构诊断\n{}",
        diag.render()
    );
    out.push('\n');
    out.push_str(STRUCTURE_REVIEW_DIRECTIVE);
    out.push_str(
        "\n6. 以上只是提醒，可能你最近已处理过；如诊断已过期可忽略。若确有可调整项，同样一次 `task_refactor(reviewSummary: ...)` 落地。\n",
    );
    out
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
    let _ = writeln!(
        out,
        "- 工作目录：`{}`（与开发会话共享同一工作树，请直接在此目录跑测与补测）",
        task.directory
    );
    if let Some(branch) = task.worktree_branch.as_deref() {
        let _ = writeln!(out, "- 隔离分支：`{branch}`（严禁自动 `git merge`）");
    }
    if let Some(m) = task.test_model.as_deref() {
        let _ = writeln!(out, "- 测试会话模型：`{m}`");
    }
    let _ = writeln!(out, "- 当前测试返工轮次：{}", task.test_round);
    let _ = writeln!(out, "\n## 任务需求\n{}\n", task.content);
    push_attachment_section(&mut out, &task.attachments, None);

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
        4. **严禁**直接输出文字就结束而不调 `task_report`；测试会话可补写测试代码，但业务功能缺陷请打回开发会话修复，不要替开发掩盖问题。\n\
        5. **最终答复不写结尾总结**：{}。",
        task.id, task.id, NO_SUMMARY_RULE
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
    attachments: &[TaskAttachment],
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
        let _ = writeln!(
            out,
            "### 目标 `{}` · {}\n{}",
            g.goal_id, g.goal_title, g.tasks_summary
        );
    }
    push_attachment_section(&mut out, attachments, None);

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
        4. **若全部模块冒烟通过**：调用 `task_acceptance_submit`（`project: \"{project}\"`, `gateId: \"{}\"`, `verdict: \"pass\"`, `manualGuide: {{ ... }}`）提交**人工测试文档**（结构硬要求见文末）。\n\
           **不要**提前在用户生产桌面启动待验收程序：用户在验收面板点「一键启动」自己启动（也是意外关闭后的重启方式）。\n\
        5. **严禁**只发文字而不调用 `task_acceptance_submit`。\n\
        6. **最终答复不写结尾总结**：{}。\n\n## 人工测试文档（manualGuide）硬要求\n{MANUAL_GUIDE_RUBRIC}\n",
        gate.id, gate.id, NO_SUMMARY_RULE
    );
    out
}

/// One-shot reminder when Test or Acceptance session ends a turn without submitting its formal verdict.
pub fn verdict_nudge_brief(is_acceptance: bool, id_desc: &str) -> String {
    if is_acceptance {
        format!(
            "# 提醒：请提交正式验收裁决\n\n\
            你刚结束本轮回复，但尚未调用 `task_acceptance_submit`（{id_desc}）。系统不会把纯文本回复当作验收通过。\n\
            请立即调用 `task_acceptance_submit` 提交 `verdict: \"pass\"`（附完整 `manualGuide`：启动命令 + 功能点清单 + 阅读清单 readingList + 验收通过标准 passCriteria + 改动文件 + 未做项）或 `verdict: \"reject\"`（附 `rejectGoals`）。\n\
            {NO_SUMMARY_NUDGE}"
        )
    } else {
        format!(
            "# 提醒：请提交正式测试裁决\n\n\
            你刚结束本轮回复，但尚未调用 `task_report` 提交 `verdict`（{id_desc}）。系统不会把纯文本回复当作测试通过。\n\
            请立即调用 `task_report` 并显式传入 `verdict: \"pass\"` 或 `verdict: \"reject\"`。\n\
            {NO_SUMMARY_NUDGE}"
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
        ## 要阅读哪些内容\n{}\n\n\
        ## 验收通过标准\n{}\n\n\
        ## 功能点\n{}\n\n\
        ## 未做项\n{}\n",
        gate.id,
        gate.title,
        guide
            .reading_list
            .iter()
            .map(|r| format!("- {}（{}）：{}", r.title, r.location, r.focus))
            .collect::<Vec<_>>()
            .join("\n"),
        guide
            .pass_criteria
            .iter()
            .map(|c| format!("- {}", c))
            .collect::<Vec<_>>()
            .join("\n"),
        guide
            .features
            .iter()
            .map(|f| format!("- {}", f.name))
            .collect::<Vec<_>>()
            .join("\n"),
        guide.not_done
    )
}

/// 4-slot batched AI acceptance brief for parallel verification of waiting_ai_acceptance tasks.
pub fn batch_acceptance_brief(
    project: &str,
    batch_id: &str,
    slot_hour: u8,
    tasks: &[TaskRecord],
) -> String {
    let mut lines = vec![
        format!("# 4档批量 AI 验收板（槽位 {:02}:00 · 批次 {batch_id}）", slot_hour),
        format!("项目目录：{project}"),
        String::new(),
        "请对下列已通过 0-Token 确定性自检门的待验收任务执行独立端到端验收（复用构建产物、核对需求行为、补缺漏测试、零历史包袱）：".into(),
    ];
    for t in tasks {
        let code = t.display_code.as_deref().unwrap_or(&t.id);
        let wt = t
            .worktree_path
            .as_deref()
            .map(|p| format!(" | worktree={p}"))
            .unwrap_or_default();
        lines.push(format!("- [{code}] ({}) {}{wt}", t.id, t.title));
        let content = t.content.split_whitespace().collect::<Vec<_>>().join(" ");
        if !content.is_empty() {
            lines.push(format!("  任务内容：{}", content.chars().take(300).collect::<String>()));
        }
    }
    lines.push(String::new());
    lines.push("判定与提交方式（逐卡调用 `task_acceptance_submit`）：".into());
    lines.push(format!(
        "1. 通过：`task_acceptance_submit({{ taskId: \"<任务ID>\", batchId: \"{batch_id}\", verdict: \"pass\", summary: \"核验要点与关键证据\", manualGuide: {{ ... }} }})` — 通过后自动推入人工勾选清单。`summary` 只写核验结论与证据；用户手要动的东西写进 `manualGuide`（结构硬要求见文末）。"
    ));
    lines.push(format!(
        "2. 打回：`task_acceptance_submit({{ taskId: \"<任务ID>\", batchId: \"{batch_id}\", verdict: \"reject\", summary: \"具体失败原因与复现步骤\" }})` — 自动通知原开发会话原地续修并级联暂停未完成下游。"
    ));
    lines.push("3. 严禁自动执行 git merge；若任务位于 worktree，请核验 diff 后保持 verified_unmerged 等待人类一键合入。".into());
    lines.push(format!("4. {}", NO_SUMMARY_RULE));
    lines.push(String::new());
    lines.push("## 人工测试文档（manualGuide）硬要求".into());
    lines.push(MANUAL_GUIDE_RUBRIC.to_string());
    lines.join("\n")
}

/// Wake-up brief sent to the project's single owner main session after user backfills pending_decisions.
pub fn decision_reval_brief(project: &str, resolved: &[crate::models::PendingDecision]) -> String {
    let mut lines = vec![
        format!("# 待审决策表已回填 · 请项目 Owner 主会话立刻重评（{project}）"),
        String::new(),
        "用户刚完成以下待审决策的确认/覆盖，请对照当前项目进度立即评估：① 是否修改目标；② 是否调整实现逻辑或触发返工卡；③ 是否重排后续并行依赖：".into(),
    ];
    for d in resolved {
        let Some(ans) = d.user_answer.as_deref() else { continue };
        lines.push(format!(
            "- [任务 {}] 状态={} | 问题：{} | 目的：{} | AI默认：{} | 用户决定：{}",
            d.task_id,
            d.status.as_str(),
            d.question,
            d.purpose,
            d.recommended_default,
            ans
        ));
    }
    lines.push(String::new());
    lines.push(QUESTION_RULE.into());
    lines.push(
        "约束提醒：Owner 主会话硬禁直接写代码，请仅通过只读调研 + subagent/任务台工具推进调整。"
            .into(),
    );
    lines.join("\n")
}

/// Silent owner session rollover brief written to rollover-brief.md when in_flight_subagents == 0.
pub fn owner_rollover_brief(
    project: &str,
    prev_session_id: &str,
    rollover_count: u32,
    active_tasks: &[TaskRecord],
    pending_decisions: usize,
) -> String {
    let mut lines = vec![
        format!("# Owner 主会话静默换代交接单（第 {rollover_count} 次）"),
        format!("- 项目：{project}"),
        format!("- 上一代只读归档主会话：{prev_session_id}"),
        format!("- 当前执行中任务：{}", active_tasks.iter().filter(|t| t.status == crate::models::Status::Running).count()),
        format!("- 未确认待审决策数：{pending_decisions}"),
        String::new(),
        "## 未完成任务快照".into(),
    ];
    if active_tasks.is_empty() {
        lines.push("- 暂无未完成任务".into());
    } else {
        for t in active_tasks.iter().take(30) {
            let code = t.display_code.as_deref().unwrap_or(&t.id);
            lines.push(format!(
                "- [{code}] ({}) {} — {}",
                t.id,
                t.title,
                t.status.as_str()
            ));
        }
    }
    lines.push(String::new());
    lines.push("## Owner 硬约束".into());
    lines.push("- 主会话硬禁直接写代码，仅负责只读调研、需求澄清、文档指纹锁定与派发/唤醒单任务 dev-tk 子代理。".into());
    lines.push(QUESTION_RULE.into());
    lines.join("\n")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::{FileAttachmentRef, ImageAttachmentRef, QuestionAnswer, RunMode, Status};

    fn sample_task() -> TaskRecord {
        TaskRecord {
            id: "task-12345678".into(),
            title: "修复编译错误".into(),
            content: "清理 clippy 告警并通过全部单测".into(),
            attachments: Vec::new(),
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
            ..Default::default()
        }
    }

    #[test]
    fn global_brief_includes_workspaces_and_hint() {
        let ws = vec![WorkspaceBrief {
            title: "MyAI".into(),
            path: "/mnt/Storage/projects-legacy/MyAI".into(),
        }];
        let brief = global_manager_brief(
            "修一下登录页",
            Some("/mnt/Storage/projects-legacy/MyAI"),
            Some("webhook"),
            &ws,
            &[],
            None,
        );
        assert!(brief.contains("MyAI"));
        assert!(brief.contains("/mnt/Storage/projects-legacy/MyAI"));
        assert!(brief.contains("webhook"));
        assert!(brief.contains("task_dispatch"));
        assert!(!brief.contains("任务附件"));
    }

    fn sample_attachments() -> Vec<TaskAttachment> {
        vec![
            TaskAttachment::Image {
                attachment: ImageAttachmentRef {
                    attachment_id: format!("sha256:{}", "a".repeat(64)),
                    media_type: "image/png".into(),
                    bytes: 12_345,
                    width: 800,
                    height: 600,
                    name: Some("shot.png".into()),
                },
                added_at: 100,
            },
            TaskAttachment::File {
                attachment: FileAttachmentRef {
                    attachment_id: format!("sha256:{}", "b".repeat(64)),
                    name: "demo.mp4".into(),
                    bytes: 52_428_800,
                },
                added_at: 200,
            },
        ]
    }

    #[test]
    fn attachment_sections_render_global_project_exec_and_test_briefs() {
        let atts = sample_attachments();
        let global = global_manager_brief(
            "派发带附件任务",
            None,
            None,
            &[],
            &atts,
            Some("dsp-test-123"),
        );
        assert!(global.contains("## 任务附件（2 个，已随本消息以附件块送达）"));
        assert!(global.contains("- 派发批次 ID：`dsp-test-123`"));
        assert!(global.contains("- [图片] shot.png（800×600，12,345 字节）"));
        assert!(global.contains("- [文件] demo.mp4（52,428,800 字节）"));
        assert!(global.contains("dispatchId"));
        assert!(global.contains("请勿再向用户索要附件"));

        let mut task = sample_task();
        task.attachments = atts.clone();
        let pm = project_manager_brief(&task, false);
        let exec = execution_brief(&task, false);
        let test = test_session_brief(&task, None, None, false, None);
        for brief in [&pm, &exec, &test] {
            assert!(brief.contains("## 任务附件（2 个，已随本消息以附件块送达）"));
            assert!(brief.contains("- [图片] shot.png（800×600，12,345 字节）"));
            assert!(brief.contains("- [文件] demo.mp4（52,428,800 字节）"));
        }
        let plain = sample_task();
        assert!(!project_manager_brief(&plain, false).contains("任务附件"));
        assert!(!execution_brief(&plain, false).contains("任务附件"));
        assert!(!test_session_brief(&plain, None, None, false, None).contains("任务附件"));

        let gate = AcceptanceGate {
            id: "gate-1".into(),
            title: "验收".into(),
            goal_ids: vec!["g1".into()],
            blocking: false,
            decisions: Default::default(),
            order: 0,
            acceptance_session_id: None,
            acceptance_model: None,
            acceptance_state: crate::models::AcceptanceState::Idle,
            acceptance_round: 0,
            acceptance_nudge_count: 0,
            acceptance_auto_retries: 0,
            acceptance_last_note: None,
            manual_guide: None,
            skip_acceptance: false,
            auto_accept: false,
            review_window_until: None,
            risk_notes: Vec::new(),
            safety_sensitive: false,
            created_at: 1,
            updated_at: 2,
        };
        let goals = vec![AcceptanceGoalBriefInput {
            goal_id: "g1".into(),
            goal_title: "目标一".into(),
            tasks_summary: "- 任务一\n".into(),
        }];
        let acc = acceptance_session_brief("/proj", &gate, &goals, &[], &[], false, &atts);
        assert!(acc.contains("## 任务附件（2 个，已随本消息以附件块送达）"));
        assert!(acc.contains("- [图片] shot.png（800×600，12,345 字节）"));
        assert!(acc.contains("- [文件] demo.mp4（52,428,800 字节）"));
        let acc_plain = acceptance_session_brief("/proj", &gate, &goals, &[], &[], false, &[]);
        assert!(!acc_plain.contains("任务附件"));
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
    fn all_roles_ask_via_cards_and_wait_only_when_required() {
        let ws = vec![WorkspaceBrief {
            title: "MyAI".into(),
            path: "/repo/demo".into(),
        }];
        let journal = global_manager_brief("修一下登录页", None, None, &ws, &[], None);
        let task = sample_task();
        for brief in [journal, project_manager_brief(&task, false), execution_brief(&task, false)] {
            for needle in ["ask_user_question", "wait: true", "task_question", "blocking: true", "不得代答"] {
                assert!(brief.contains(needle));
            }
        }
    }

    #[test]
    fn task_dispatched_briefs_forbid_trailing_summary_text() {
        assert!(NO_SUMMARY_RULE.contains("不要"));
        assert!(NO_SUMMARY_RULE.contains("结论"));
        assert!(NO_SUMMARY_RULE.contains("总结"));
        assert!(NO_SUMMARY_RULE.contains("task_report"));
        assert!(NO_SUMMARY_NUDGE.contains("不要"));
        assert!(NO_SUMMARY_NUDGE.contains("结论"));
        assert!(NO_SUMMARY_NUDGE.contains("总结"));

        let task = sample_task();
        let exec = execution_brief(&task, false);
        assert!(exec.contains(NO_SUMMARY_RULE));
        assert!(exec.contains("最终答复"));

        let test_brief = test_session_brief(&task, None, None, false, None);
        assert!(test_brief.contains("最终答复不写结尾总结"));
        assert!(test_brief.contains(NO_SUMMARY_RULE));

        let gate = AcceptanceGate {
            id: "gate-1".into(),
            title: "验收".into(),
            goal_ids: vec!["goal-1".into()],
            blocking: true,
            decisions: std::collections::BTreeMap::new(),
            order: 1,
            acceptance_session_id: None,
            acceptance_model: None,
            acceptance_state: crate::models::AcceptanceState::Idle,
            acceptance_round: 0,
            acceptance_nudge_count: 0,
            acceptance_auto_retries: 0,
            acceptance_last_note: None,
            manual_guide: None,
            skip_acceptance: false,
            auto_accept: false,
            review_window_until: None,
            risk_notes: Vec::new(),
            safety_sensitive: false,
            created_at: 1,
            updated_at: 1,
        };
        let goals = vec![AcceptanceGoalBriefInput {
            goal_id: "goal-1".into(),
            goal_title: "目标".into(),
            tasks_summary: "完成".into(),
        }];
        let acc = acceptance_session_brief("/repo/demo", &gate, &goals, &[], &[], false, &[]);
        assert!(acc.contains("最终答复不写结尾总结"));
        assert!(acc.contains(NO_SUMMARY_RULE));

        let test_nudge = verdict_nudge_brief(false, "任务 `task-12345678`");
        assert!(test_nudge.contains(NO_SUMMARY_NUDGE));
        let acc_nudge = verdict_nudge_brief(true, "验收圈 `gate-1`");
        assert!(acc_nudge.contains(NO_SUMMARY_NUDGE));
    }

    #[test]
    fn structure_review_directive_is_injected_into_all_manager_briefs() {
        let task = sample_task();
        let rep = TaskReport {
            text: "完成实现".into(),
            at: 1,
            evidence: None,
            status: Some("done".into()),
        };
        let pm = project_manager_brief(&task, false);
        assert!(pm.contains(STRUCTURE_REVIEW_DIRECTIVE));
        assert!(pm.contains("C1") && pm.contains("C9"));
        assert!(pm.contains("reviewSummary"));
        assert!(pm.contains("先审视、后启动") || pm.contains("审视 hold"));

        let notif = report_notification_brief(&task, &rep);
        assert!(notif.contains(STRUCTURE_REVIEW_DIRECTIVE));
        assert!(notif.contains("未开始"));

        let goal = crate::models::GoalNode {
            id: "g1".into(),
            title: "目标".into(),
            finalized: true,
            order: 1,
            created_at: 1,
            updated_at: 1,
            ..Default::default()
        };
        let empty_goal = empty_goal_attention_brief("/p", &[&goal], false);
        assert!(empty_goal.contains(STRUCTURE_REVIEW_DIRECTIVE));

        let refactor = refactor_request_brief("/p", "整理一下");
        assert!(refactor.contains(STRUCTURE_REVIEW_DIRECTIVE));
        assert!(refactor.contains("reviewSummary"));

        let review_req = structure_review_request_brief("/p", Some("补充"));
        assert!(review_req.contains("结构审视"));
        assert!(review_req.contains(STRUCTURE_REVIEW_DIRECTIVE));
        assert!(review_req.contains("即使判断无需改动"));
        assert!(review_req.contains("补充"));

        let diag = crate::structure::diagnose(None, &[], 3);
        let nudge = structure_review_nudge_brief("/p", &diag);
        assert!(nudge.contains("结构审视提醒"));
        assert!(nudge.contains("结构诊断"));
        assert!(nudge.contains(STRUCTURE_REVIEW_DIRECTIVE));
    }

    #[test]
    fn autonomy_briefs_carry_defaults_safety_and_attention() {
        let task = sample_task();
        let pm = project_manager_brief(&task, false);
        assert!(pm.contains("safety"), "manager brief should explain safety gates");
        assert!(pm.contains("defaultAnswer"));
        let exec = execution_brief(&task, false);
        assert!(exec.contains("默认不阻塞"));
        assert!(exec.contains("recommendation"));
        assert!(exec.contains("irreversible"));

        let att = attention_brief("/p", &["task-x 重试预算耗尽".to_string()]);
        assert!(att.contains("needsAttention"));
        assert!(att.contains("task-x"));

        let gate = AcceptanceGate {
            id: "gate-1".into(),
            title: "阶段验收".into(),
            goal_ids: vec!["g1".into()],
            blocking: false,
            decisions: Default::default(),
            order: 0,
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
