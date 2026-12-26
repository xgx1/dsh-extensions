//! 结构审视（structure review）：固定检查清单 C1–C9、结构诊断、未开始任务守卫与新任务审视 hold。
//!
//! 判定逻辑集中在本模块，`orchestrator` / `tools` / `briefs` 只留少量调用点，
//! 降低与并行改造（goal-task-auto-full 等）在同一函数内的冲突面。

use crate::graph;
use crate::models::{ProjectGraph, Status, StructureDiagnostics, TaskRecord, now_ms};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::fmt::Write;

/// 新任务「先审视、后启动」hold 时长：到期自动放行，不等人，也不会永久卡住调度。
pub const STRUCTURE_REVIEW_HOLD_MS: i64 = 120_000;
/// `task_refactor.reviewSummary` 允许的最大字符数。
pub const MAX_REVIEW_SUMMARY_CHARS: usize = 2000;

/// 固定检查清单 C1–C9（压缩版，常驻 persona 与每次简报都会重申）。
pub const STRUCTURE_REVIEW_CHECKLIST: &str = "\
C1 依赖链解耦：区分真实数据/接口/验收依赖与「习惯顺序」，能去的假依赖去掉；共享同一批文件或同一 worktree 的改动不要硬并行。
C2 串行改并行：找单链 ≥2 的串行链，把互不依赖的子项放同层，别让并发空槽空转。
C3 可提前做的事：只依赖某 running 任务结果一小部分的前置调研/脚手架/接口定义/测试夹具/文档，独立成不依赖它的任务提前排队。
C4 可加速的拆分：单任务跨多个模块或含多个可独立验收交付物时，用 splitTasks 拆开（一个任务一个可验收结果），下游依赖重连到拆分后的终态。
C5 合并重复：跨批次重复/重叠/互为子集的 queued 任务用 mergeTasks 合并（保留最完整内容，依赖取并集）；running/waiting/done/failed 不合并。
C6 模型与资源：按复杂度设 model（重活/返工高档，轻量文档/配置低档）；不要超出并发容量空排队。
C7 优先级/排序：给排队任务设 priority（P0 最高..P3）/order，让无依赖且高价值的先占空槽；清理草案目标、孤儿 queued 任务（无 goal 且无依赖）与空目标。
C8 定时验收收敛：禁止创建阶段验收圈（upsertGates 已停用）；所有任务开发自检完成后自动进入「待 AI 验收」，由系统在每日固定时段（默认 07:00/11:00/14:00/19:00）统一发起批量 AI 验收会话。
C9 只动未开始 + 留痕：只对 queued 未启动或结构暂停的任务做拆分/合并/重排/优先级/暂停/改派，绝不改动 running/waiting/done/failed；改完一次 task_refactor(autoStart: true, reviewSummary: 改了哪些/为什么/并行度变化) 提交。";

/// 每次简报都会追加的结构审视指令（persona 常驻同一份清单）。
pub const STRUCTURE_REVIEW_DIRECTIVE: &str = "\
## 结构审视（每次必做，先审视再改图）\n\
1. 先调用 `task_list`（含结构审视诊断）看容量、就绪未启动、被阻塞、孤儿、串行链与待审视数。\n\
2. 再按固定清单过一遍：\n\
C1 依赖链解耦（假依赖去掉）· C2 串行改并行（≥2 的串行链放同层）· C3 只依赖 running 任务结果一小部分的前置调研/脚手架/接口/夹具先独立排队 · C4 跨模块或多交付物的任务用 `splitTasks` 拆分并重连下游 · C5 重复/重叠 queued 任务用 `mergeTasks` 合并（依赖并集）· C6 按复杂度设 model（测试模型严格高于开发，纯文档/配置才 skipTest）· C7 给排队任务设 priority/order，清理孤儿 queued、草案与空目标 · C8 配好中途软验收/最终硬门控 · C9 只动未开始任务并留痕。\n\
3. 一次原子 `task_refactor` 提交全部调整，传 `reviewSummary`（改了哪些/为什么/并行度变化）；无需改动也要传 `reviewSummary` 留痕并清掉待审视 hold。\n\
4. 这些调整是可逆计划操作：**无需用户批准，不要调 `task_question`**；只有需求本身存在会改变交付目标的真实歧义时才走既有提问机制。\n\
5. 只调整 `queued` 未启动（或结构暂停）的任务；`running` / `waiting` / `done` / `failed` 一律不动。";

/// 未开始任务：`queued` 且从未启动过执行会话（含本轮刚建、尚未启动的卡片）。
pub fn is_unstarted(task: &TaskRecord) -> bool {
    task.status == Status::Queued && task.exec_session_id.is_none()
}

/// 已开始任务：running/waiting/done/failed，或已有执行会话记录。
pub fn is_started(task: &TaskRecord) -> bool {
    matches!(
        task.status,
        Status::Running | Status::Waiting | Status::Done | Status::Failed
    ) || task.exec_session_id.is_some()
}

/// 结构操作允许触及的范围：未开始 queued 任务，或因结构/调度原因暂停的任务。
pub fn is_structure_adjustable(task: &TaskRecord) -> bool {
    is_unstarted(task) || task.status == Status::Paused
}

/// 新任务审视 hold 是否仍在生效（到期即视为已放行）。
pub fn review_hold_active(task: &TaskRecord, now: i64) -> bool {
    task.structure_review.as_ref().is_some_and(|hold| {
        hold.pending && now.saturating_sub(hold.since) < STRUCTURE_REVIEW_HOLD_MS
    })
}

/// 清掉到期或已处理的审视 hold，返回清理数量（只清 pending 标记，保留时间戳用于回溯）。
pub fn expire_review_holds(tasks: &mut [TaskRecord], now: i64) -> usize {
    let mut cleared = 0usize;
    for task in tasks.iter_mut() {
        let Some(hold) = task.structure_review.as_mut() else {
            continue;
        };
        if !hold.pending {
            continue;
        }
        if now.saturating_sub(hold.since) >= STRUCTURE_REVIEW_HOLD_MS {
            hold.pending = false;
            cleared += 1;
        }
    }
    cleared
}

/// 仍依赖 `task_id` 的任务 ID（用于删除守卫：不允许静默丢掉下游依赖）。
pub fn dependents_of(tasks: &[TaskRecord], task_id: &str) -> Vec<String> {
    let mut out: Vec<String> = tasks
        .iter()
        .filter(|t| t.id != task_id && t.depends_on.iter().any(|d| d == task_id))
        .map(|t| t.id.clone())
        .collect();
    out.sort();
    out
}

/// 计算项目结构诊断（引擎事实，供 `task_list` 文本、看板与结构提醒使用）。
pub fn diagnose(
    graph: Option<&ProjectGraph>,
    tasks: &[TaskRecord],
    max_concurrent: usize,
) -> StructureDiagnostics {
    let now = now_ms();
    let running = tasks.iter().filter(|t| t.status == Status::Running).count();
    let queued: Vec<&TaskRecord> = tasks.iter().filter(|t| is_unstarted(t)).collect();
    let goal_map: HashMap<&str, &crate::models::GoalNode> = graph
        .map(|g| g.goals.iter().map(|n| (n.id.as_str(), n)).collect())
        .unwrap_or_default();
    let by_id: HashMap<&str, &TaskRecord> = tasks.iter().map(|t| (t.id.as_str(), t)).collect();
    let ready: HashSet<String> = graph::ready_task_ids(graph, tasks, now)
        .into_iter()
        .collect();

    let mut blocked_by_task = 0usize;
    let mut blocked_by_goal = 0usize;
    let mut orphan_queued = 0usize;
    let mut waiting_on_running = 0usize;
    let mut pending_review_task_ids: Vec<String> = Vec::new();
    let mut model_spread: BTreeMap<String, usize> = BTreeMap::new();
    for task in &queued {
        let deps_met = graph::is_task_dependencies_met(task, tasks);
        if !deps_met {
            blocked_by_task += 1;
            if depends_on_running(task, &by_id) {
                waiting_on_running += 1;
            }
        } else if task.goal_id.is_none() && task.depends_on.is_empty() {
            orphan_queued += 1;
        } else if let Some(gid) = task.goal_id.as_deref()
            && let (Some(g), Some(goal)) = (graph, goal_map.get(gid))
            && !graph::is_goal_ready_to_run(goal, g, tasks)
        {
            blocked_by_goal += 1;
        }
        if review_hold_active(task, now) {
            pending_review_task_ids.push(task.id.clone());
        }
        let route = task
            .model
            .clone()
            .unwrap_or_else(|| "(默认路由)".to_string());
        *model_spread.entry(route).or_insert(0) += 1;
    }
    let (serial_chain_max, serial_chain_task_ids) = longest_queued_chain(tasks);
    let (empty_goals, paused_goals, draft_goals) = match graph {
        Some(g) => {
            let empty = g
                .goals
                .iter()
                .filter(|goal| graph::goal_tasks(&goal.id, tasks).is_empty())
                .map(|goal| goal.id.clone())
                .collect();
            let paused = g
                .goals
                .iter()
                .filter(|goal| goal.paused)
                .map(|goal| goal.id.clone())
                .collect();
            let draft = g
                .goals
                .iter()
                .filter(|goal| !goal.finalized)
                .map(|goal| goal.id.clone())
                .collect();
            (empty, paused, draft)
        }
        None => (Vec::new(), Vec::new(), Vec::new()),
    };
    let last = graph.and_then(|g| g.last_structure_review.clone());
    StructureDiagnostics {
        capacity: max_concurrent,
        running,
        free_slots: max_concurrent.saturating_sub(running),
        queued_unstarted: queued.len(),
        ready_not_started: ready.len(),
        blocked_by_task,
        blocked_by_goal,
        orphan_queued,
        waiting_on_running,
        serial_chain_max,
        serial_chain_task_ids,
        pending_review_count: pending_review_task_ids.len(),
        pending_review_task_ids,
        last_review_at: last.as_ref().map(|r| r.at),
        last_review_summary: last.map(|r| r.summary),
        model_spread,
        empty_goals,
        paused_goals,
        draft_goals,
    }
}

fn depends_on_running(task: &TaskRecord, by_id: &HashMap<&str, &TaskRecord>) -> bool {
    let mut seen: HashSet<&str> = HashSet::new();
    let mut stack: Vec<&str> = task.depends_on.iter().map(String::as_str).collect();
    while let Some(dep) = stack.pop() {
        if !seen.insert(dep) {
            continue;
        }
        let Some(up) = by_id.get(dep) else {
            continue;
        };
        if up.status == Status::Running {
            return true;
        }
        stack.extend(up.depends_on.iter().map(String::as_str));
    }
    false
}

/// 未开始任务构成的最长串行链（深度, 链上任务 ID 从上游到下游）。
fn longest_queued_chain(tasks: &[TaskRecord]) -> (usize, Vec<String>) {
    let by_id: HashMap<&str, &TaskRecord> = tasks.iter().map(|t| (t.id.as_str(), t)).collect();
    let mut best: Vec<String> = Vec::new();
    for task in tasks.iter().filter(|t| is_unstarted(t)) {
        let mut chain: Vec<String> = Vec::new();
        let mut cursor = Some(task);
        let mut guard = 0usize;
        while let Some(cur) = cursor {
            guard += 1;
            if guard > 64 {
                break;
            }
            chain.push(cur.id.clone());
            cursor = cur
                .depends_on
                .iter()
                .filter_map(|d| by_id.get(d.as_str()).copied())
                .find(|up| is_unstarted(up));
        }
        if chain.len() > best.len() {
            chain.reverse();
            best = chain;
        }
    }
    (best.len(), best)
}

impl StructureDiagnostics {
    /// 是否存在值得提醒管理器的结构机会（空槽空转、错误串行、孤儿、待审视）。
    /// 空目标由专用的空目标提醒通道负责，不在这里重复提醒。
    pub fn has_opportunity(&self) -> bool {
        self.orphan_queued > 0
            || self.pending_review_count > 0
            || self.serial_chain_max >= 3
            || (self.free_slots > 0 && self.ready_not_started == 0 && self.queued_unstarted > 0)
    }

    /// 去重签名：同一份结构事实只提醒一次。
    pub fn signature(&self) -> String {
        format!(
            "cap={}/{} q={} ready={} bt={} bg={} orphan={} chain={} review={} empty={} draft={}",
            self.running,
            self.capacity,
            self.queued_unstarted,
            self.ready_not_started,
            self.blocked_by_task,
            self.blocked_by_goal,
            self.orphan_queued,
            self.serial_chain_max,
            self.pending_review_count,
            self.empty_goals.len(),
            self.draft_goals.len()
        )
    }

    /// 面向 manager 的紧凑诊断文本。
    pub fn render(&self) -> String {
        let mut out = String::new();
        let _ = writeln!(
            out,
            "- 并发容量 {}（运行 {} / 空槽 {}）；未开始 queued {}（就绪未启动 {} / 依赖任务阻塞 {} / 目标未就绪 {} / 孤儿 {}）",
            self.capacity,
            self.running,
            self.free_slots,
            self.queued_unstarted,
            self.ready_not_started,
            self.blocked_by_task,
            self.blocked_by_goal,
            self.orphan_queued
        );
        let _ = writeln!(
            out,
            "- 串行链最长 {}；等待运行中任务解锁 {}；待结构审视 {}",
            self.serial_chain_max, self.waiting_on_running, self.pending_review_count
        );
        if !self.serial_chain_task_ids.is_empty() {
            let _ = writeln!(
                out,
                "  - 串行链：{}",
                self.serial_chain_task_ids.join(" -> ")
            );
        }
        if !self.pending_review_task_ids.is_empty() {
            let _ = writeln!(
                out,
                "  - 待审视任务（{}s 后自动放行）：{}",
                STRUCTURE_REVIEW_HOLD_MS / 1000,
                self.pending_review_task_ids.join(", ")
            );
        }
        let goals_line = format!(
            "- 目标：空 {} 个 / 暂停 {} 个 / 草案 {} 个",
            self.empty_goals.len(),
            self.paused_goals.len(),
            self.draft_goals.len()
        );
        let _ = writeln!(out, "{goals_line}");
        if !self.empty_goals.is_empty() {
            let _ = writeln!(out, "  - 空目标：{}", self.empty_goals.join(", "));
        }
        if !self.model_spread.is_empty() {
            let spread: Vec<String> = self
                .model_spread
                .iter()
                .map(|(route, count)| format!("{route}×{count}"))
                .collect();
            let _ = writeln!(out, "- 未开始任务模型分布：{}", spread.join(", "));
        }
        match self.last_review_at {
            Some(at) => {
                let summary = self.last_review_summary.as_deref().unwrap_or("（无摘要）");
                let _ = writeln!(out, "- 最近一次审视：{at} · {summary}");
            }
            None => {
                let _ = writeln!(
                    out,
                    "- 最近一次审视：尚未进行（请审视后传 reviewSummary 留痕）"
                );
            }
        }
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::{GoalNode, Priority, StructureReviewHold};

    fn task(id: &str, status: Status, deps: &[&str], goal: Option<&str>) -> TaskRecord {
        TaskRecord {
            id: id.into(),
            title: id.into(),
            content: "do work".into(),
            status,
            project: "/p".into(),
            directory: "/p".into(),
            goal_id: goal.map(ToString::to_string),
            depends_on: deps.iter().map(|s| (*s).to_string()).collect(),
            created_at: 1,
            updated_at: 1,
            ..Default::default()
        }
    }

    fn graph_with(goals: Vec<GoalNode>) -> ProjectGraph {
        ProjectGraph {
            project: "/p".into(),
            goals,
            updated_at: 1,
            ..Default::default()
        }
    }

    fn goal(id: &str, order: i32) -> GoalNode {
        GoalNode {
            id: id.into(),
            title: id.into(),
            finalized: true,
            order,
            created_at: 1,
            updated_at: 1,
            ..Default::default()
        }
    }

    #[test]
    fn hold_blocks_then_expires() {
        let mut t = task("t1", Status::Queued, &[], None);
        t.structure_review = Some(StructureReviewHold {
            pending: true,
            since: 1_000,
        });
        assert!(review_hold_active(&t, 1_000 + STRUCTURE_REVIEW_HOLD_MS - 1));
        assert!(!review_hold_active(&t, 1_000 + STRUCTURE_REVIEW_HOLD_MS));
        let mut tasks = vec![t];
        let cleared = expire_review_holds(&mut tasks, 1_000 + STRUCTURE_REVIEW_HOLD_MS);
        assert_eq!(cleared, 1);
        assert!(!tasks[0].structure_review.as_ref().unwrap().pending);
    }

    #[test]
    fn unstarted_and_started_are_disjoint() {
        let mut q = task("t1", Status::Queued, &[], None);
        assert!(is_unstarted(&q));
        assert!(!is_started(&q));
        assert!(is_structure_adjustable(&q));
        q.exec_session_id = Some("s-1".into());
        assert!(!is_unstarted(&q));
        assert!(is_started(&q));
        let mut r = task("t2", Status::Running, &[], None);
        assert!(is_started(&r));
        assert!(!is_structure_adjustable(&r));
        r.status = Status::Paused;
        assert!(is_structure_adjustable(&r));
    }

    #[test]
    fn diagnose_reports_capacity_orphans_and_chain() {
        let mut t1 = task("t1", Status::Running, &[], Some("g1"));
        t1.exec_session_id = Some("s-1".into());
        let t2 = task("t2", Status::Queued, &["t1"], Some("g1"));
        let t3 = task("t3", Status::Queued, &["t2"], Some("g1"));
        let t4 = task("t4", Status::Queued, &[], None);
        let tasks = vec![t1, t2, t3, t4];
        let graph = graph_with(vec![goal("g1", 1)]);
        let diag = diagnose(Some(&graph), &tasks, 3);
        assert_eq!(diag.capacity, 3);
        assert_eq!(diag.running, 1);
        assert_eq!(diag.free_slots, 2);
        assert_eq!(diag.queued_unstarted, 3);
        assert_eq!(diag.blocked_by_task, 2);
        assert_eq!(diag.waiting_on_running, 2);
        assert_eq!(diag.orphan_queued, 1);
        assert_eq!(diag.serial_chain_max, 2);
        assert_eq!(diag.serial_chain_task_ids, vec!["t2", "t3"]);
        let text = diag.render();
        assert!(text.contains("并发容量 3"), "{text}");
        assert!(text.contains("孤儿 1"), "{text}");
        assert!(text.contains("尚未进行"), "{text}");
    }

    #[test]
    fn diagnose_counts_pending_reviews_and_ready_tasks() {
        let mut t1 = task("t1", Status::Queued, &[], Some("g1"));
        t1.structure_review = Some(StructureReviewHold {
            pending: true,
            since: now_ms(),
        });
        let mut t2 = task("t2", Status::Queued, &[], Some("g1"));
        t2.priority = Some(Priority::P0);
        let tasks = vec![t1, t2];
        let graph = graph_with(vec![goal("g1", 1)]);
        let diag = diagnose(Some(&graph), &tasks, 3);
        assert_eq!(diag.pending_review_count, 1);
        assert_eq!(
            diag.ready_not_started, 1,
            "held task must not count as ready"
        );
        assert_eq!(diag.queued_unstarted, 2);
    }

    #[test]
    fn dependents_and_chain_ignore_started_tasks() {
        let tasks = vec![
            task("t1", Status::Queued, &[], None),
            task("t2", Status::Queued, &["t1"], None),
            task("t3", Status::Running, &["t2"], None),
        ];
        assert_eq!(dependents_of(&tasks, "t1"), vec!["t2"]);
        let (depth, chain) = longest_queued_chain(&tasks);
        assert_eq!(depth, 2);
        assert_eq!(chain, vec!["t1", "t2"]);
    }
}
