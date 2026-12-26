//! Pure DAG validation, cascading pause/block propagation, acceptance-gate
//! evaluation, and bounded-concurrency ready-task scheduling.

use crate::models::{
    AcceptanceGate, AcceptanceState, ErrorCode, GateVerdict, GoalNode, OrchestratorError,
    ProjectGraph, Result, Status, StructureReviewReport, TaskRecord, TaskWorkflowStage,
    detect_safety_category, now_ms,
};
use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};

/// Prefix for automatically materialized goal circles synced from plain tasks.
pub const AUTO_GOAL_PREFIX: &str = "goal-auto-";
/// Default soft acceptance gate ID automatically created alongside auto-goals.
pub const AUTO_GATE_ID: &str = "gate-auto-accept";

/// Return true when a graph contains only automatically materialized nodes.
pub fn is_auto_only_graph(graph: &ProjectGraph) -> bool {
    graph
        .goals
        .iter()
        .all(|g| g.id.starts_with(AUTO_GOAL_PREFIX))
        && graph.gates.iter().all(|g| g.id == AUTO_GATE_ID)
}

/// 任务文本/问题声明的安全门信号（安全门判定 fail-closed 的补充规则）。
pub fn task_safety_signal(task: &TaskRecord) -> Option<String> {
    detect_safety_category(&format!("{} {}", task.title, task.content)).map(str::to_string)
        .or_else(|| {
            task.questions
                .iter()
                .find_map(|q| q.safety_category().map(str::to_string))
        })
}

/// Automatically materialize or synchronize a project's DAG directly from its tasks.
///
/// - Every task without a valid `goal_id` receives a deterministic `goal-auto-*` node.
/// - Already-active/finished tasks start `finalized = true`; unstarted `queued` tasks stay
///   `finalized = false` so `reconcile` never unexpectedly auto-starts manual `startNow: false` cards.
/// - When `auto_finalize` is true (autonomy L2+), pure-queued auto-goals are finalized immediately
///   too (S10：草稿目标自动定型), so the scheduler no longer stalls behind draft goals.
/// - Task-level `depends_on` edges are projected onto auto-goals whenever acyclic.
/// - When no acceptance gate exists yet, a soft `gate-auto-accept` ("阶段验收") is added covering all goals.
/// - Empty `goal-auto-*` nodes (whose tasks were deleted) are pruned automatically.
/// - Returns `None` when nothing changed (zero redundant writes on steady-state polls).
pub fn sync_graph_with_tasks(
    project: &str,
    existing: Option<ProjectGraph>,
    tasks: &[TaskRecord],
    now: i64,
    auto_finalize: bool,
) -> Option<(ProjectGraph, Vec<(String, String)>)> {
    if tasks.is_empty() {
        return None;
    }

    let mut graph_changed = existing.is_none();
    let mut graph = existing.unwrap_or_else(|| ProjectGraph {
        project: project.to_string(),
        requirements: Vec::new(),
        goals: Vec::new(),
        gates: Vec::new(),
        updated_at: now,

        ..Default::default()
    });

    // 1. Prune orphaned auto-goals (e.g. after task deletion).
    let referenced_goals: HashSet<&str> =
        tasks.iter().filter_map(|t| t.goal_id.as_deref()).collect();
    let orphan_auto: HashSet<String> = graph
        .goals
        .iter()
        .filter(|g| g.id.starts_with(AUTO_GOAL_PREFIX) && !referenced_goals.contains(g.id.as_str()))
        .map(|g| g.id.clone())
        .collect();
    if !orphan_auto.is_empty() {
        graph.goals.retain(|g| !orphan_auto.contains(&g.id));
        for g in &mut graph.goals {
            g.depends_on.retain(|d| !orphan_auto.contains(d));
        }
        for gate in &mut graph.gates {
            gate.goal_ids.retain(|gid| !orphan_auto.contains(gid));
            for gid in &orphan_auto {
                gate.decisions.remove(gid);
            }
        }
        graph_changed = true;
    }

    // 2. Ensure every task belongs to a valid goal node (stable order by created_at).
    let mut ordered: Vec<&TaskRecord> = tasks.iter().collect();
    ordered.sort_by(|a, b| {
        a.created_at
            .cmp(&b.created_at)
            .then_with(|| a.id.cmp(&b.id))
    });

    let mut known_goals: HashSet<String> = graph.goals.iter().map(|g| g.id.clone()).collect();
    let mut task_to_goal: HashMap<String, String> = HashMap::new();
    for t in &ordered {
        if let Some(gid) = t.goal_id.as_deref()
            && known_goals.contains(gid)
        {
            task_to_goal.insert(t.id.clone(), gid.to_string());
        }
    }

    let mut next_order = graph.goals.iter().map(|g| g.order).max().unwrap_or(0);
    let mut new_auto_pairs: Vec<(String, String)> = Vec::new();
    let mut task_updates: Vec<(String, String)> = Vec::new();

    for t in &ordered {
        if let Some(existing_gid) = task_to_goal.get(&t.id) {
            // Promote draft auto-goal to finalized once its task is no longer queued.
            if existing_gid.starts_with(AUTO_GOAL_PREFIX)
                && (auto_finalize || t.status != Status::Queued)
                && let Some(g) = graph.goals.iter_mut().find(|g| g.id == *existing_gid)
                && !g.finalized
            {
                g.finalized = true;
                g.updated_at = now;
                graph_changed = true;
            }
            continue;
        }

        let short: String = t.id.chars().take(8).collect();
        let candidate = format!("{AUTO_GOAL_PREFIX}{short}");
        let gid = if known_goals.contains(&candidate) {
            format!("{AUTO_GOAL_PREFIX}{}", t.id)
        } else {
            candidate
        };
        next_order += 10;
        graph.goals.push(GoalNode {
            id: gid.clone(),
            display_code: None,
            requirement_id: t.requirement_id.clone(),
            title: t.title.clone(),
            description: None,
            batch: t.batch.clone(),
            depends_on: Vec::new(),
            finalized: auto_finalize || t.status != Status::Queued,
            paused: t.status == Status::Paused,
            pause_reason: t.pause_reason.clone(),
            order: next_order,
            created_at: t.created_at,
            updated_at: now,
        });
        known_goals.insert(gid.clone());
        task_to_goal.insert(t.id.clone(), gid.clone());
        new_auto_pairs.push((t.id.clone(), gid.clone()));
        task_updates.push((t.id.clone(), gid));
        graph_changed = true;
    }

    // 3. Project task-level depends_on onto newly created auto-goals (acyclic only).
    if !new_auto_pairs.is_empty() {
        let task_by_id: HashMap<&str, &TaskRecord> =
            ordered.iter().map(|t| (t.id.as_str(), *t)).collect();
        for (tid, gid) in &new_auto_pairs {
            let Some(t) = task_by_id.get(tid.as_str()) else {
                continue;
            };
            for dep_tid in &t.depends_on {
                let Some(dep_gid) = task_to_goal.get(dep_tid) else {
                    continue;
                };
                if dep_gid == gid {
                    continue;
                }
                if let Some(goal) = graph.goals.iter_mut().find(|g| g.id == *gid)
                    && !goal.depends_on.contains(dep_gid)
                {
                    goal.depends_on.push(dep_gid.clone());
                    if validate_graph(&graph).is_err() {
                        if let Some(g_back) = graph.goals.iter_mut().find(|g| g.id == *gid) {
                            g_back.depends_on.pop();
                        }
                    } else {
                        graph_changed = true;
                    }
                }
            }
        }
    }

    // 4. Ensure an acceptance gate exists and auto-gate stays synced with goals.
    let all_goal_ids: Vec<String> = graph.goals.iter().map(|g| g.id.clone()).collect();
    if graph.gates.is_empty() && !all_goal_ids.is_empty() {
        graph.gates.push(AcceptanceGate {
            id: AUTO_GATE_ID.to_string(),
            title: "阶段验收".to_string(),
            goal_ids: all_goal_ids,
            blocking: false,
            decisions: BTreeMap::new(),
            order: 1000,
            acceptance_session_id: None,
            acceptance_model: None,
            acceptance_state: AcceptanceState::Idle,
            acceptance_round: 0,
            acceptance_nudge_count: 0,
            acceptance_auto_retries: 0,
            acceptance_last_note: None,
            manual_guide: None,
            skip_acceptance: false,
            auto_accept: true,
            review_window_until: None,
            risk_notes: Vec::new(),
            safety_sensitive: false,
            created_at: now,
            updated_at: now,
        });
        graph_changed = true;
    } else if let Some(auto_gate_idx) = graph.gates.iter().position(|g| g.id == AUTO_GATE_ID) {
        let covered_elsewhere: HashSet<String> = graph
            .gates
            .iter()
            .enumerate()
            .filter(|(idx, _)| *idx != auto_gate_idx)
            .flat_map(|(_, g)| g.goal_ids.iter().cloned())
            .collect();
        let desired: Vec<String> = all_goal_ids
            .into_iter()
            .filter(|gid| !covered_elsewhere.contains(gid))
            .collect();
        if graph.gates[auto_gate_idx].goal_ids != desired {
            graph.gates[auto_gate_idx].goal_ids = desired;
            graph.gates[auto_gate_idx].updated_at = now;
            graph_changed = true;
        }
    }
    // 安全门：验收圈关联任务文本/问题命中安全类别时，gate 必须保持人工验收（永不自动接受）。
    for gate in &mut graph.gates {
        if gate.safety_sensitive {
            continue;
        }
        let touched = ordered.iter().any(|t| {
            let Some(gid) = task_to_goal.get(&t.id) else {
                return false;
            };
            gate.goal_ids.iter().any(|x| x == gid) && task_safety_signal(t).is_some()
        });
        if touched {
            gate.safety_sensitive = true;
            gate.updated_at = now;
            graph_changed = true;
        }
    }

    if !graph_changed && task_updates.is_empty() {
        return None;
    }
    if validate_graph(&graph).is_err() {
        return None;
    }
    graph.updated_at = now;
    Some((graph, task_updates))
}

/// Validate node ID uniqueness, reference integrity, and acyclicity across goals and gates.
pub fn validate_graph(graph: &ProjectGraph) -> Result<()> {
    let mut goal_ids = HashSet::new();
    let mut gate_ids = HashSet::new();

    for goal in &graph.goals {
        let id = goal.id.trim();
        if id.is_empty() {
            return Err(OrchestratorError::new(
                ErrorCode::InvalidInput,
                "goal id is required",
            ));
        }
        if goal.title.trim().is_empty() {
            return Err(OrchestratorError::new(
                ErrorCode::InvalidInput,
                format!("goal {id} title is required"),
            ));
        }
        if !goal_ids.insert(id.to_string()) {
            return Err(OrchestratorError::new(
                ErrorCode::InvalidInput,
                format!("duplicate goal id: {id}"),
            ));
        }
    }

    for gate in &graph.gates {
        let id = gate.id.trim();
        if id.is_empty() {
            return Err(OrchestratorError::new(
                ErrorCode::InvalidInput,
                "gate id is required",
            ));
        }
        if gate.title.trim().is_empty() {
            return Err(OrchestratorError::new(
                ErrorCode::InvalidInput,
                format!("gate {id} title is required"),
            ));
        }
        if goal_ids.contains(id) || !gate_ids.insert(id.to_string()) {
            return Err(OrchestratorError::new(
                ErrorCode::InvalidInput,
                format!("duplicate or colliding gate id: {id}"),
            ));
        }
    }

    // Build combined directed graph: upstream -> downstream
    let mut indegree: HashMap<String, usize> = HashMap::new();
    let mut adj: HashMap<String, Vec<String>> = HashMap::new();
    for id in goal_ids.iter().chain(gate_ids.iter()) {
        indegree.insert(id.clone(), 0);
        adj.insert(id.clone(), Vec::new());
    }

    for goal in &graph.goals {
        let mut seen_deps = HashSet::new();
        for raw_dep in &goal.depends_on {
            let dep = raw_dep.trim();
            if dep.is_empty() {
                continue;
            }
            if dep == goal.id {
                return Err(OrchestratorError::new(
                    ErrorCode::InvalidInput,
                    format!("goal {} cannot depend on itself", goal.id),
                ));
            }
            if !goal_ids.contains(dep) && !gate_ids.contains(dep) {
                return Err(OrchestratorError::new(
                    ErrorCode::InvalidInput,
                    format!("goal {} references unknown dependency {dep}", goal.id),
                ));
            }
            if seen_deps.insert(dep.to_string()) {
                if let Some(list) = adj.get_mut(dep) {
                    list.push(goal.id.clone());
                }
                if let Some(deg) = indegree.get_mut(&goal.id) {
                    *deg += 1;
                }
            }
        }
    }

    for gate in &graph.gates {
        let mut seen_goals = HashSet::new();
        for raw_gid in &gate.goal_ids {
            let gid = raw_gid.trim();
            if gid.is_empty() {
                continue;
            }
            if !goal_ids.contains(gid) {
                return Err(OrchestratorError::new(
                    ErrorCode::InvalidInput,
                    format!("gate {} references unknown goal {gid}", gate.id),
                ));
            }
            if seen_goals.insert(gid.to_string()) {
                if let Some(list) = adj.get_mut(gid) {
                    list.push(gate.id.clone());
                }
                if let Some(deg) = indegree.get_mut(&gate.id) {
                    *deg += 1;
                }
            }
        }
    }

    // Kahn cycle check
    let mut queue: VecDeque<String> = indegree
        .iter()
        .filter_map(|(k, &v)| if v == 0 { Some(k.clone()) } else { None })
        .collect();
    let mut visited = 0usize;
    while let Some(node) = queue.pop_front() {
        visited += 1;
        if let Some(children) = adj.get(&node) {
            for child in children {
                if let Some(deg) = indegree.get_mut(child) {
                    *deg -= 1;
                    if *deg == 0 {
                        queue.push_back(child.clone());
                    }
                }
            }
        }
    }

    if visited != indegree.len() {
        return Err(OrchestratorError::new(
            ErrorCode::InvalidInput,
            "dependency cycle detected in project graph",
        ));
    }
    Ok(())
}

/// Validate acyclicity of task-level `depends_on` edges within a project.
pub fn validate_task_dependencies(tasks: &[TaskRecord]) -> Result<()> {
    let ids: HashSet<&str> = tasks.iter().map(|t| t.id.as_str()).collect();
    let mut indegree: HashMap<&str, usize> = ids.iter().map(|&id| (id, 0)).collect();
    let mut adj: HashMap<&str, Vec<&str>> = ids.iter().map(|&id| (id, Vec::new())).collect();

    for task in tasks {
        let mut seen = HashSet::new();
        for dep in &task.depends_on {
            let d = dep.trim();
            if d.is_empty() {
                continue;
            }
            if d == task.id {
                return Err(OrchestratorError::new(
                    ErrorCode::InvalidInput,
                    format!("task {} cannot depend on itself", task.id),
                ));
            }
            if !ids.contains(d) {
                return Err(OrchestratorError::new(
                    ErrorCode::InvalidInput,
                    format!("task {} references unknown dependency {d}", task.id),
                ));
            }
            if seen.insert(d) {
                if let Some(list) = adj.get_mut(d) {
                    list.push(task.id.as_str());
                }
                if let Some(deg) = indegree.get_mut(task.id.as_str()) {
                    *deg += 1;
                }
            }
        }
    }

    let mut queue: VecDeque<&str> = indegree
        .iter()
        .filter_map(|(&k, &v)| if v == 0 { Some(k) } else { None })
        .collect();
    let mut visited = 0usize;
    while let Some(node) = queue.pop_front() {
        visited += 1;
        if let Some(children) = adj.get(node) {
            for &child in children {
                if let Some(deg) = indegree.get_mut(child) {
                    *deg -= 1;
                    if *deg == 0 {
                        queue.push_back(child);
                    }
                }
            }
        }
    }

    if visited != indegree.len() {
        return Err(OrchestratorError::new(
            ErrorCode::InvalidInput,
            "dependency cycle detected in task dependencies",
        ));
    }
    Ok(())
}

/// Tasks linked to a goal.
pub fn goal_tasks<'a>(goal_id: &str, tasks: &'a [TaskRecord]) -> Vec<&'a TaskRecord> {
    tasks
        .iter()
        .filter(|t| t.goal_id.as_deref() == Some(goal_id))
        .collect()
}

/// A goal is considered completed once it has at least one task and every linked task is Done.
pub fn is_goal_done(goal_id: &str, tasks: &[TaskRecord]) -> bool {
    let linked = goal_tasks(goal_id, tasks);
    !linked.is_empty() && linked.iter().all(|t| t.status == Status::Done)
}

/// Check whether a goal itself currently has an active issue (paused, failed, or blocking question).
pub fn goal_own_issue(goal: &GoalNode, tasks: &[TaskRecord]) -> Option<String> {
    if goal.paused {
        return Some(
            goal.pause_reason
                .clone()
                .unwrap_or_else(|| format!("目标「{}」已暂停", goal.title)),
        );
    }
    for t in goal_tasks(&goal.id, tasks) {
        if t.status == Status::Failed {
            return Some(format!("任务「{}」执行失败", t.title));
        }
        if t.status == Status::Paused {
            return Some(
                t.pause_reason
                    .clone()
                    .unwrap_or_else(|| format!("任务「{}」已暂停", t.title)),
            );
        }
        if t.status == Status::Waiting && t.has_open_blocking_questions() {
            return Some(format!("任务「{}」有阻塞问题待回复", t.title));
        }
    }
    None
}

/// Check whether an acceptance gate allows downstream goals to proceed.
/// Soft gates (`blocking = false`) pass once all linked goals are done (or never block if empty);
/// Hard gates (`blocking = true`) require every linked goal to be explicitly Accepted.
pub fn is_gate_satisfied(gate: &AcceptanceGate, tasks: &[TaskRecord]) -> bool {
    if gate.goal_ids.is_empty() {
        return true;
    }
    if gate.blocking {
        gate.goal_ids.iter().all(|gid| {
            is_goal_done(gid, tasks)
                && gate
                    .decisions
                    .get(gid)
                    .is_some_and(|d| d.verdict == GateVerdict::Accepted)
        })
    } else {
        gate.goal_ids.iter().all(|gid| is_goal_done(gid, tasks))
    }
}

/// Return true when a gate is eligible for human acceptance (AI acceptance passed or explicitly skipped).
pub fn is_gate_ready_for_human(gate: &AcceptanceGate) -> bool {
    gate.skip_acceptance || gate.acceptance_state == AcceptanceState::ReadyForHuman
}

/// Return true if a goal is ready to be accepted by a human inside a gate.
pub fn is_goal_ready_for_gate(gate: &AcceptanceGate, goal_id: &str, tasks: &[TaskRecord]) -> bool {
    if !is_gate_ready_for_human(gate) || !is_goal_done(goal_id, tasks) {
        return false;
    }
    !matches!(
        gate.decisions.get(goal_id).map(|d| d.verdict),
        Some(GateVerdict::Accepted)
    )
}

/// Check whether a goal is blocked by any transitive upstream pause/failure/rejection/unmet dependency.
pub fn upstream_blocking_reason(
    goal_id: &str,
    graph: &ProjectGraph,
    tasks: &[TaskRecord],
) -> Option<String> {
    let goals_map: HashMap<&str, &GoalNode> =
        graph.goals.iter().map(|g| (g.id.as_str(), g)).collect();
    let gates_map: HashMap<&str, &AcceptanceGate> =
        graph.gates.iter().map(|g| (g.id.as_str(), g)).collect();
    let goal = goals_map.get(goal_id)?;
    let mut visited = HashSet::new();
    let mut stack: Vec<&str> = goal.depends_on.iter().map(String::as_str).collect();

    while let Some(dep_id) = stack.pop() {
        if !visited.insert(dep_id) {
            continue;
        }
        if let Some(up_goal) = goals_map.get(dep_id) {
            if let Some(issue) = goal_own_issue(up_goal, tasks) {
                return Some(issue);
            }
            for next in &up_goal.depends_on {
                stack.push(next.as_str());
            }
        } else if let Some(gate) = gates_map.get(dep_id) {
            for gid in &gate.goal_ids {
                if matches!(
                    gate.decisions.get(gid).map(|d| d.verdict),
                    Some(GateVerdict::Rejected)
                ) {
                    return Some(format!("验收圈「{}」已打回上游目标", gate.title));
                }
                stack.push(gid.as_str());
            }
        }
    }
    None
}

/// Return true iff all direct dependencies of `goal` (goals and gates) are satisfied
/// and no transitive upstream node has a pause/failure/blocking-question issue.
pub fn is_goal_ready_to_run(goal: &GoalNode, graph: &ProjectGraph, tasks: &[TaskRecord]) -> bool {
    if !goal.finalized || goal.paused {
        return false;
    }
    if goal_own_issue(goal, tasks).is_some() {
        return false;
    }
    if upstream_blocking_reason(&goal.id, graph, tasks).is_some() {
        return false;
    }
    let gates_map: HashMap<&str, &AcceptanceGate> =
        graph.gates.iter().map(|g| (g.id.as_str(), g)).collect();
    for dep in &goal.depends_on {
        if let Some(gate) = gates_map.get(dep.as_str()) {
            if !is_gate_satisfied(gate, tasks) {
                return false;
            }
        } else if !is_goal_done(dep, tasks) {
            return false;
        }
    }
    true
}

/// Return true if every direct task-level dependency in `task.depends_on` is Done
/// and no transitive task-level upstream is failed, paused, or blocked on a blocking question.
pub fn is_task_dependencies_met(task: &TaskRecord, project_tasks: &[TaskRecord]) -> bool {
    if task.depends_on.is_empty() {
        return true;
    }
    let by_id: HashMap<&str, &TaskRecord> =
        project_tasks.iter().map(|t| (t.id.as_str(), t)).collect();
    let mut visited = HashSet::new();
    let mut stack: Vec<&str> = task.depends_on.iter().map(String::as_str).collect();
    while let Some(dep_id) = stack.pop() {
        if !visited.insert(dep_id) {
            continue;
        }
        let Some(up) = by_id.get(dep_id) else {
            return false;
        };
        if up.status != Status::Done {
            return false;
        }
        for next in &up.depends_on {
            stack.push(next.as_str());
        }
    }
    true
}

/// Select ordered queued task IDs in a project eligible for automatic scheduling
/// up to `max_concurrent` total running tasks in the project.
pub fn select_ready_tasks(
    graph: Option<&ProjectGraph>,
    project_tasks: &[TaskRecord],
    max_concurrent: usize,
) -> Vec<String> {
    let running_count = project_tasks
        .iter()
        .filter(|t| t.status == Status::Running)
        .count();
    if running_count >= max_concurrent {
        return Vec::new();
    }
    let available = max_concurrent - running_count;
    ready_task_ids(graph, project_tasks, now_ms())
        .into_iter()
        .take(available)
        .collect()
}

/// 按优先级与目标顺序排序的就绪 queued 任务 ID（不设容量上限，可被结构诊断复用）。
/// 尊重新任务「先审视、后启动」hold：pending 未到期的任务先不自动调度。
pub fn ready_task_ids(
    graph: Option<&ProjectGraph>,
    project_tasks: &[TaskRecord],
    now: i64,
) -> Vec<String> {
    let goal_map: BTreeMap<&str, &GoalNode> = match graph {
        Some(g) => g.goals.iter().map(|n| (n.id.as_str(), n)).collect(),
        None => BTreeMap::new(),
    };

    let mut candidates: Vec<(u8, i32, i32, i64, &str)> = Vec::new();
    for task in project_tasks {
        if task.status != Status::Queued {
            continue;
        }
        if crate::structure::review_hold_active(task, now) {
            continue;
        }
        if !is_task_dependencies_met(task, project_tasks) {
            continue;
        }
        // Only auto-schedule tasks that participate in a graph goal OR have explicit task dependencies.
        let (goal_order, task_order) = if let Some(gid) = task.goal_id.as_deref() {
            let Some(g) = graph else {
                continue;
            };
            let Some(goal) = goal_map.get(gid) else {
                continue;
            };
            if !is_goal_ready_to_run(goal, g, project_tasks) {
                continue;
            }
            (goal.order, task.order)
        } else if !task.depends_on.is_empty() {
            (i32::MAX / 2, task.order)
        } else {
            continue;
        };
        let priority = crate::models::priority_rank(task.priority);
        candidates.push((
            priority,
            goal_order,
            task_order,
            task.created_at,
            task.id.as_str(),
        ));
    }

    candidates.sort_by(|a, b| {
        a.0.cmp(&b.0)
            .then_with(|| a.1.cmp(&b.1))
            .then_with(|| a.2.cmp(&b.2))
            .then_with(|| a.3.cmp(&b.3))
            .then_with(|| a.4.cmp(b.4))
    });
    candidates
        .into_iter()
        .map(|(_, _, _, _, id)| id.to_string())
        .collect()
}

/// Return finalized, unpaused, dependency-met goals that currently have 0 linked tasks.
pub fn select_ready_empty_goals<'a>(
    graph: &'a ProjectGraph,
    project_tasks: &[TaskRecord],
) -> Vec<&'a GoalNode> {
    let mut ready: Vec<&GoalNode> = graph
        .goals
        .iter()
        .filter(|g| {
            goal_tasks(&g.id, project_tasks).is_empty()
                && is_goal_ready_to_run(g, graph, project_tasks)
        })
        .collect();
    ready.sort_by(|a, b| a.order.cmp(&b.order).then_with(|| a.id.cmp(&b.id)));
    ready
}

/// Collect all unfinished downstream task IDs that transitively depend on `failed_task_id`.
pub fn find_downstream_task_ids(project_tasks: &[TaskRecord], failed_task_id: &str) -> Vec<String> {
    let mut visited: HashSet<String> = HashSet::new();
    let mut frontier: Vec<String> = vec![failed_task_id.to_string()];
    let mut downstream: Vec<String> = Vec::new();
    while let Some(cur) = frontier.pop() {
        for task in project_tasks {
            if task.id == failed_task_id || task.locked_done || task.status == Status::Done {
                continue;
            }
            if task.depends_on.iter().any(|d| d == &cur) && visited.insert(task.id.clone()) {
                downstream.push(task.id.clone());
                frontier.push(task.id.clone());
            }
        }
    }
    downstream
}

fn normalize_scope(raw: &str) -> String {
    raw.trim()
        .trim_start_matches("./")
        .trim_end_matches('/')
        .to_string()
}

/// True if two declared write_scopes sets overlap (prefix containment or equality).
/// Empty write_scopes on a concurrent task is treated conservatively as overlapping.
pub fn write_scopes_overlap(a: &[String], b: &[String]) -> bool {
    if a.is_empty() || b.is_empty() {
        return true;
    }
    for raw_a in a {
        let sa = normalize_scope(raw_a);
        if sa.is_empty() || sa == "." || sa == "*" {
            return true;
        }
        for raw_b in b {
            let sb = normalize_scope(raw_b);
            if sb.is_empty() || sb == "." || sb == "*" {
                return true;
            }
            if sa == sb || sa.starts_with(&format!("{sb}/")) || sb.starts_with(&format!("{sa}/")) {
                return true;
            }
        }
    }
    false
}

/// Hybrid isolation decision: single task or disjoint non-empty write_scopes stay in shared cwd;
/// concurrent overlapping/undeclared write tasks escalate automatically to Git worktree.
pub fn needs_worktree_isolation(
    is_git: bool,
    candidate: &TaskRecord,
    concurrent_peers: &[&TaskRecord],
) -> bool {
    if !is_git || concurrent_peers.is_empty() {
        return false;
    }
    concurrent_peers.iter().any(|peer| {
        peer.id != candidate.id && write_scopes_overlap(&candidate.write_scopes, &peer.write_scopes)
    })
}

/// Structure-review analysis for a project's graph and tasks.
pub fn analyze_structure_review(
    project: &str,
    graph: Option<&ProjectGraph>,
    tasks: &[TaskRecord],
) -> StructureReviewReport {
    let total_tasks = tasks.len();
    let ungrouped_tasks = tasks
        .iter()
        .filter(|t| t.requirement_id.is_none() || t.goal_id.is_none())
        .count();
    let stale_paused_tasks = tasks.iter().filter(|t| t.status == Status::Paused).count();
    let verified_unmerged_tasks = tasks
        .iter()
        .filter(|t| {
            t.verified_unmerged || t.workflow_stage == Some(TaskWorkflowStage::VerifiedUnmerged)
        })
        .count();

    let by_id: HashMap<&str, &TaskRecord> = tasks.iter().map(|t| (t.id.as_str(), t)).collect();
    let mut max_chain_depth = 0usize;
    for t in tasks {
        let mut depth = 1usize;
        let mut seen = HashSet::new();
        let mut stack: Vec<(&str, usize)> = t.depends_on.iter().map(|d| (d.as_str(), 2)).collect();
        while let Some((dep, d)) = stack.pop() {
            if !seen.insert(dep) {
                continue;
            }
            if d > depth {
                depth = d;
            }
            if let Some(up) = by_id.get(dep) {
                for next in &up.depends_on {
                    stack.push((next.as_str(), d + 1));
                }
            }
        }
        if depth > max_chain_depth {
            max_chain_depth = depth;
        }
    }

    let mut recommendations = Vec::new();
    if ungrouped_tasks > 0 {
        recommendations.push(format!(
            "有 {ungrouped_tasks} 张任务未绑定需求组(REQ)或目标(GOAL)，建议归并到对应 REQ-001 需求组下。"
        ));
    }
    if max_chain_depth >= 5 {
        recommendations.push(format!(
            "当前最长串行依赖链达 {max_chain_depth} 层，建议拆解中间接口契约以释放并行度。"
        ));
    }
    if verified_unmerged_tasks > 0 {
        recommendations.push(format!(
            "有 {verified_unmerged_tasks} 张 worktree 任务已验收但未合入主干（verified_unmerged），请在验收台一键预览并合入清理。"
        ));
    }
    if stale_paused_tasks > 0 {
        recommendations.push(format!(
            "有 {stale_paused_tasks} 张暂停任务待确认或清理，建议在任务台统一审视恢复或归档。"
        ));
    }
    if let Some(g) = graph
        && g.requirements.is_empty()
        && !g.goals.is_empty()
    {
        recommendations
            .push("项目编排图尚无 REQ 顶层需求组，建议建立 REQ-001 统一包裹目标。".into());
    }
    if recommendations.is_empty() {
        recommendations.push("结构健康：需求组、依赖深度与分支收口均处于良好状态。".into());
    }

    StructureReviewReport {
        project: project.to_string(),
        total_tasks,
        ungrouped_tasks,
        max_chain_depth,
        stale_paused_tasks,
        verified_unmerged_tasks,
        recommendations,
        generated_at: now_ms(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::{Priority, RunMode, StructureReviewHold, TaskQuestion};

    fn mk_goal(id: &str, deps: &[&str], finalized: bool, order: i32) -> GoalNode {
        GoalNode {
            id: id.into(),
            title: format!("Goal {id}"),
            description: None,
            batch: Some("B1".into()),
            depends_on: deps.iter().map(|s| (*s).to_string()).collect(),
            finalized,
            paused: false,
            pause_reason: None,
            order,
            created_at: 1,
            updated_at: 1,
            ..Default::default()
        }
    }

    fn mk_task(id: &str, goal_id: Option<&str>, status: Status, deps: &[&str]) -> TaskRecord {
        TaskRecord {
            id: id.into(),
            title: format!("Task {id}"),
            content: "do work".into(),
            attachments: Vec::new(),
            status,
            project: "/p".into(),
            directory: "/p".into(),
            run_mode: RunMode::Cwd,
            goal_id: goal_id.map(ToString::to_string),
            batch: Some("B1".into()),
            depends_on: deps.iter().map(|s| (*s).to_string()).collect(),

            created_at: 1,
            updated_at: 1,
            ..Default::default()
        }
    }

    #[test]
    fn validate_graph_rejects_cycles_and_dangling_refs() {
        let cyc = ProjectGraph {
            project: "/p".into(),
            requirements: Vec::new(),
            goals: vec![
                mk_goal("g1", &["g2"], true, 1),
                mk_goal("g2", &["g1"], true, 2),
            ],
            gates: vec![],
            updated_at: 1,

            ..Default::default()
        };
        assert_eq!(
            validate_graph(&cyc).unwrap_err().code,
            ErrorCode::InvalidInput
        );

        let gate_cyc = ProjectGraph {
            project: "/p".into(),
            requirements: Vec::new(),
            goals: vec![mk_goal("g1", &["gate-1"], true, 1)],
            gates: vec![AcceptanceGate {
                id: "gate-1".into(),
                title: "验收".into(),
                goal_ids: vec!["g1".into()],
                blocking: true,
                decisions: BTreeMap::new(),
                order: 2,
                acceptance_session_id: None,
                acceptance_model: None,
                acceptance_state: AcceptanceState::Idle,
                acceptance_round: 0,
                acceptance_nudge_count: 0,
                acceptance_auto_retries: 0,
                acceptance_last_note: None,
                manual_guide: None,
                skip_acceptance: false,
                auto_accept: true,
                review_window_until: None,
                risk_notes: Vec::new(),
                safety_sensitive: false,
                created_at: 1,
                updated_at: 1,
            }],
            updated_at: 1,

            ..Default::default()
        };
        assert_eq!(
            validate_graph(&gate_cyc).unwrap_err().code,
            ErrorCode::InvalidInput
        );

        let dangling = ProjectGraph {
            project: "/p".into(),
            requirements: Vec::new(),
            goals: vec![mk_goal("g1", &["missing"], true, 1)],
            gates: vec![],
            updated_at: 1,

            ..Default::default()
        };
        assert_eq!(
            validate_graph(&dangling).unwrap_err().code,
            ErrorCode::InvalidInput
        );
    }

    #[test]
    fn cascading_pause_blocks_only_dependents_not_parallel_branch() {
        let mut g1 = mk_goal("g1", &[], true, 1);
        g1.paused = false;
        let g2 = mk_goal("g2", &["g1"], true, 2);
        let g3 = mk_goal("g3", &[], true, 3);
        let graph = ProjectGraph {
            project: "/p".into(),
            requirements: Vec::new(),
            goals: vec![g1, g2, g3],
            gates: vec![],
            updated_at: 1,

            ..Default::default()
        };
        let mut t1 = mk_task("t1", Some("g1"), Status::Waiting, &[]);
        t1.questions.push(TaskQuestion {
            id: "q1".into(),
            text: "选哪套引擎？".into(),
            recommendation: Some("A".into()),
            blocking: true,
            at: 1,
            answer: None,
            safety: None,
            default_answer: None,
            options: Vec::new(),
            deadline_at: None,
        });
        let t2 = mk_task("t2", Some("g2"), Status::Queued, &[]);
        let t3 = mk_task("t3", Some("g3"), Status::Queued, &[]);
        let tasks = vec![t1, t2, t3];

        assert!(upstream_blocking_reason("g2", &graph, &tasks).is_some());
        assert!(upstream_blocking_reason("g3", &graph, &tasks).is_none());
        assert_eq!(select_ready_tasks(Some(&graph), &tasks, 3), vec!["t3"]);
    }

    #[test]
    fn hard_vs_soft_gate_controls_downstream_scheduling() {
        let g1 = mk_goal("g1", &[], true, 1);
        let g2 = mk_goal("g2", &["gate-mid"], true, 2);
        let mut gate = AcceptanceGate {
            id: "gate-mid".into(),
            title: "中途验收".into(),
            goal_ids: vec!["g1".into()],
            blocking: true,
            decisions: BTreeMap::new(),
            order: 1,
            acceptance_session_id: None,
            acceptance_model: None,
            acceptance_state: AcceptanceState::Idle,
            acceptance_round: 0,
            acceptance_nudge_count: 0,
            acceptance_auto_retries: 0,
            acceptance_last_note: None,
            manual_guide: None,
            skip_acceptance: false,
            auto_accept: true,
            review_window_until: None,
            risk_notes: Vec::new(),
            safety_sensitive: false,
            created_at: 1,
            updated_at: 1,
        };
        let tasks = vec![
            mk_task("t1", Some("g1"), Status::Done, &[]),
            mk_task("t2", Some("g2"), Status::Queued, &[]),
        ];

        // Hard gate blocks g2 until explicitly accepted.
        let hard = ProjectGraph {
            project: "/p".into(),
            requirements: Vec::new(),
            goals: vec![g1.clone(), g2.clone()],
            gates: vec![gate.clone()],
            updated_at: 1,

            ..Default::default()
        };
        assert!(select_ready_tasks(Some(&hard), &tasks, 3).is_empty());

        // Once accepted, g2 becomes ready.
        gate.decisions.insert(
            "g1".into(),
            crate::models::GateDecision {
                verdict: GateVerdict::Accepted,
                note: None,
                at: 2,
                source: Some("user".into()),
                approved_by: Some("test".into()),
            },
        );
        let accepted = ProjectGraph {
            project: "/p".into(),
            requirements: Vec::new(),
            goals: vec![g1.clone(), g2.clone()],
            gates: vec![gate.clone()],
            updated_at: 2,

            ..Default::default()
        };
        assert_eq!(select_ready_tasks(Some(&accepted), &tasks, 3), vec!["t2"]);

        // Soft gate does not require explicit acceptance once g1 is Done.
        gate.decisions.clear();
        gate.blocking = false;
        let soft = ProjectGraph {
            project: "/p".into(),
            requirements: Vec::new(),
            goals: vec![g1, g2],
            gates: vec![gate],
            updated_at: 3,

            ..Default::default()
        };
        assert_eq!(select_ready_tasks(Some(&soft), &tasks, 3), vec!["t2"]);
    }

    #[test]
    fn sync_graph_with_tasks_auto_generates_goals_and_soft_gate_and_tracks_deps() {
        let mut t1 = mk_task("aaaaaaaa-1111", None, Status::Done, &[]);
        t1.created_at = 10;
        let mut t2 = mk_task("bbbbbbbb-2222", None, Status::Running, &["aaaaaaaa-1111"]);
        t2.created_at = 20;
        let mut t3 = mk_task("cccccccc-3333", None, Status::Queued, &[]);
        t3.created_at = 30;
        let mut tasks = vec![t1, t2, t3];

        let (graph, updates) = sync_graph_with_tasks("/p", None, &tasks, 100, false).expect("must generate");
        assert!(is_auto_only_graph(&graph));
        assert_eq!(graph.goals.len(), 3);
        assert_eq!(graph.gates.len(), 1);
        assert_eq!(graph.gates[0].id, AUTO_GATE_ID);
        assert!(!graph.gates[0].blocking);
        assert_eq!(updates.len(), 3);
        assert!(graph.goals[0].finalized); // Done -> finalized
        assert!(graph.goals[1].finalized); // Running -> finalized
        assert!(!graph.goals[2].finalized); // Queued -> draft (never unexpectedly auto-started)
        assert_eq!(graph.goals[1].depends_on, vec!["goal-auto-aaaaaaaa"]);

        // Apply updates to tasks -> second sync is a no-op (idempotent)
        for (tid, gid) in updates {
            if let Some(t) = tasks.iter_mut().find(|x| x.id == tid) {
                t.goal_id = Some(gid);
            }
        }
        assert!(sync_graph_with_tasks("/p", Some(graph.clone()), &tasks, 200, false).is_none());

        // Deleting t3 prunes its auto-goal and removes it from the auto-gate
        tasks.retain(|t| t.id != "cccccccc-3333");
        let (pruned, updates2) = sync_graph_with_tasks("/p", Some(graph), &tasks, 300, false).expect("must prune");
        assert!(updates2.is_empty());
        assert_eq!(pruned.goals.len(), 2);
        assert_eq!(pruned.gates[0].goal_ids.len(), 2);
    }

    #[test]
    fn select_ready_empty_goals_returns_only_finalized_unpaused_dep_met_zero_task_goals() {
        let g_done = mk_goal("g-done", &[], true, 1);
        let g_empty_ready = mk_goal("g-ready", &["g-done"], true, 2);
        let g_draft = mk_goal("g-draft", &["g-done"], false, 3);
        let mut g_paused = mk_goal("g-paused", &["g-done"], true, 4);
        g_paused.paused = true;
        let g_blocked = mk_goal("g-blocked", &["g-ready"], true, 5);
        let graph = ProjectGraph {
            project: "/p".into(),
            requirements: Vec::new(),
            goals: vec![g_done, g_empty_ready, g_draft, g_paused, g_blocked],
            gates: vec![],
            updated_at: 1,

            ..Default::default()
        };
        let tasks = vec![mk_task("t1", Some("g-done"), Status::Done, &[])];
        let ready: Vec<&str> = select_ready_empty_goals(&graph, &tasks)
            .into_iter()
            .map(|g| g.id.as_str())
            .collect();
        assert_eq!(ready, vec!["g-ready"]);
    }

    fn mk_priority_task(
        id: &str,
        goal: Option<&str>,
        priority: Option<Priority>,
        order: i32,
        hold: Option<StructureReviewHold>,
    ) -> TaskRecord {
        let mut task = mk_task(id, goal, Status::Queued, &[]);
        task.priority = priority;
        task.order = order;
        task.structure_review = hold;
        task
    }

    #[test]
    fn select_ready_tasks_orders_by_priority_then_task_order() {
        let graph = ProjectGraph {
            project: "/p".into(),
            requirements: Vec::new(),
            goals: vec![mk_goal("g1", &[], true, 1)],
            gates: vec![],
            updated_at: 1,
            ..Default::default()
        };
        let mut plain = mk_priority_task("t-plain", Some("g1"), None, 0, None);
        plain.created_at = 1;
        let mut p2 = mk_priority_task("t-p2", Some("g1"), Some(Priority::P2), 0, None);
        p2.created_at = 2;
        let mut p0_late = mk_priority_task("t-p0-late", Some("g1"), Some(Priority::P0), 9, None);
        p0_late.created_at = 3;
        let mut p0_early = mk_priority_task("t-p0-early", Some("g1"), Some(Priority::P0), 1, None);
        p0_early.created_at = 4;
        let tasks = vec![plain, p2, p0_late, p0_early];
        assert_eq!(
            select_ready_tasks(Some(&graph), &tasks, 3),
            vec!["t-p0-early", "t-p0-late", "t-p2"]
        );
        // 未设 priority 的任务排在显式优先级之后。
        assert_eq!(
            ready_task_ids(Some(&graph), &tasks, 1)
                .last()
                .map(String::as_str),
            Some("t-plain")
        );
    }

    #[test]
    fn ready_tasks_skip_active_review_hold_until_expiry() {
        let graph = ProjectGraph {
            project: "/p".into(),
            requirements: Vec::new(),
            goals: vec![mk_goal("g1", &[], true, 1)],
            gates: vec![],
            updated_at: 1,
            ..Default::default()
        };
        let now = 1_000_000;
        let held = mk_priority_task(
            "t-held",
            Some("g1"),
            None,
            0,
            Some(StructureReviewHold {
                pending: true,
                since: now,
            }),
        );
        let fresh = mk_priority_task("t-ready", Some("g1"), None, 0, None);
        let tasks = vec![held.clone(), fresh];
        assert_eq!(
            ready_task_ids(Some(&graph), &tasks, now + 1_000),
            vec!["t-ready"],
            "unexpired hold must not be auto-scheduled"
        );
        assert_eq!(
            ready_task_ids(
                Some(&graph),
                &tasks,
                now + crate::structure::STRUCTURE_REVIEW_HOLD_MS
            ),
            vec!["t-held", "t-ready"],
            "hold expires after the timeout so scheduling never deadlocks"
        );
        // 已清 pending 的 hold 立即放行。
        let mut released = held;
        released.structure_review.as_mut().unwrap().pending = false;
        let tasks = vec![released];
        assert_eq!(
            ready_task_ids(Some(&graph), &tasks, now + 1),
            vec!["t-held"]
        );
    }

    #[test]
    fn sync_graph_with_tasks_auto_finalize_promotes_queued_draft_goals() {
        let mut t1 = mk_task("dddddddd-4444", None, Status::Queued, &[]);
        t1.created_at = 10;
        let mut tasks = vec![t1];

        // L0 fallback: pure-queued auto goals stay draft.
        let (draft_graph, updates) = sync_graph_with_tasks("/p", None, &tasks, 100, false).expect("generate");
        assert!(!draft_graph.goals[0].finalized);
        for (tid, gid) in &updates {
            if let Some(t) = tasks.iter_mut().find(|x| x.id == *tid) {
                t.goal_id = Some(gid.clone());
            }
        }

        // L2 auto-finalize: the same queued task's auto goal becomes finalized immediately.
        let (finalized, updates2) = sync_graph_with_tasks("/p", Some(draft_graph), &tasks, 200, true).expect("promote");
        assert!(updates2.is_empty());
        assert!(finalized.goals[0].finalized);
        // select_ready_tasks now sees the queued task as runnable behind a finalized goal.
        let ready = select_ready_tasks(Some(&finalized), &tasks, 3);
        assert_eq!(ready, vec!["dddddddd-4444"]);
    }
}
