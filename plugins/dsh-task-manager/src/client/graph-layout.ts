/**
 * Pure deterministic DAG layout (Kahn longest-path layering), effective node status,
 * acceptance gate aggregation, and read-only official Timeline progress projection.
 */
import {
  isGateReadyForHuman,
  shortModelName,
  type AcceptanceGate,
  type AcceptanceState,
  type GoalNode,
  type ProjectGraph,
  type TaskRecord,
  type TimelineSessionSummary,
  type Translate,
} from './model.ts'

export type GoalEffectiveStatus =
  | 'draft'
  | 'empty'
  | 'ready'
  | 'running'
  | 'waiting'
  | 'paused'
  | 'blocked'
  | 'awaiting-acceptance'
  | 'accepted'
  | 'rejected'
  | 'failed'

export type GoalActivePhase = 'dev' | 'testing' | 'done' | 'idle'

export interface GoalComputed {
  readonly goal: GoalNode
  readonly status: GoalEffectiveStatus
  readonly activePhase: GoalActivePhase
  readonly tasks: readonly TaskRecord[]
  readonly runningCount: number
  readonly doneCount: number
  readonly totalCount: number
  readonly progressPct: number
  readonly timeline?: TimelineSessionSummary
  readonly primaryExecSessionId?: string
  readonly primaryTestSessionId?: string
  readonly primaryModel?: string
  readonly primaryTestModel?: string
  readonly testRound: number
  readonly hasTestCircuitBreak: boolean
  readonly awaitingHumanAcceptance: boolean
  readonly linkedAcceptanceState?: AcceptanceState
  readonly stageText: string
  readonly blockedReason?: string
  readonly rejectedNote?: string
  readonly layer: number
  readonly row: number
  readonly x: number
  readonly y: number
}

export interface GateComputed {
  readonly gate: AcceptanceGate
  readonly readyGoalIds: readonly string[]
  readonly acceptedGoalIds: readonly string[]
  readonly rejectedGoalIds: readonly string[]
  readonly pendingGoalIds: readonly string[]
  readonly totalGoals: number
  readonly satisfied: boolean
  readonly acceptanceState: AcceptanceState
  readonly acceptanceSessionId?: string
  readonly acceptanceModel?: string
  readonly acceptanceRound: number
  readonly hasManualGuide: boolean
  readonly acceptanceTimeline?: TimelineSessionSummary
  readonly acceptanceProgressPct: number
  readonly acceptanceStageText: string
  readonly layer: number
  readonly row: number
  readonly x: number
  readonly y: number
}

export interface GraphEdge {
  readonly id: string
  readonly fromId: string
  readonly toId: string
  readonly pathD: string
  readonly kind: 'normal' | 'active' | 'testing' | 'accepting' | 'done' | 'blocked' | 'gate' | 'rework'
}

export interface GraphSummaryCounts {
  readonly total: number
  readonly accepted: number
  readonly awaitingAcceptance: number
  readonly running: number
  readonly blockedOrPaused: number
  readonly pending: number
}

export interface ProjectGraphLayout {
  readonly goals: readonly GoalComputed[]
  readonly gates: readonly GateComputed[]
  readonly edges: readonly GraphEdge[]
  readonly width: number
  readonly height: number
  readonly summary: GraphSummaryCounts
}

export const GOAL_RADIUS = 32
export const GATE_RADIUS = 34
const COL_GAP = 238
const ROW_GAP = 186
const PAD_X = 118
const PAD_Y = 88

function goalTasksOf(goalId: string, tasks: readonly TaskRecord[]): TaskRecord[] {
  return tasks.filter((t) => t.goalId === goalId)
}

export function isGoalDone(goalId: string, tasks: readonly TaskRecord[]): boolean {
  const list = goalTasksOf(goalId, tasks)
  return list.length > 0 && list.every((t) => t.status === 'done')
}

function ownIssueOf(goal: GoalNode, tasks: readonly TaskRecord[]): string | undefined {
  if (goal.paused) return goal.pauseReason ?? goal.title
  for (const t of goalTasksOf(goal.id, tasks)) {
    if (t.status === 'failed') return t.title
    if (t.status === 'paused') return t.pauseReason ?? t.title
    if (t.status === 'waiting' && (t.questions ?? []).some((q) => q.answer === undefined && (q.blocking || q.safety))) {
      return t.pauseReason ?? t.title
    }
  }
  return undefined
}

function isGateSatisfied(gate: AcceptanceGate, tasks: readonly TaskRecord[]): boolean {
  if (gate.goalIds.length === 0) return true
  if (gate.blocking) {
    return gate.goalIds.every((gid) => isGoalDone(gid, tasks) && gate.decisions[gid]?.verdict === 'accepted')
  }
  return gate.goalIds.every((gid) => isGoalDone(gid, tasks))
}

function upstreamIssueOf(goal: GoalNode, graph: ProjectGraph, tasks: readonly TaskRecord[]): string | undefined {
  const goalMap = new Map(graph.goals.map((g) => [g.id, g]))
  const gateMap = new Map(graph.gates.map((g) => [g.id, g]))
  const visited = new Set<string>()
  const stack = [...goal.dependsOn]
  while (stack.length > 0) {
    const dep = stack.pop()!
    if (visited.has(dep)) continue
    visited.add(dep)
    const g = goalMap.get(dep)
    if (g !== undefined) {
      const issue = ownIssueOf(g, tasks)
      if (issue !== undefined) return issue
      for (const next of g.dependsOn) stack.push(next)
      continue
    }
    const gate = gateMap.get(dep)
    if (gate !== undefined) {
      for (const gid of gate.goalIds) {
        if (gate.decisions[gid]?.verdict === 'rejected') return gate.title
        stack.push(gid)
      }
    }
  }
  return undefined
}

function depsMetOf(goal: GoalNode, graph: ProjectGraph, tasks: readonly TaskRecord[]): { met: boolean; waitingOn?: string } {
  const goalMap = new Map(graph.goals.map((g) => [g.id, g]))
  const gateMap = new Map(graph.gates.map((g) => [g.id, g]))
  for (const dep of goal.dependsOn) {
    const gate = gateMap.get(dep)
    if (gate !== undefined) {
      if (!isGateSatisfied(gate, tasks)) return { met: false, waitingOn: gate.title }
      continue
    }
    if (!isGoalDone(dep, tasks)) {
      return { met: false, waitingOn: goalMap.get(dep)?.title ?? dep }
    }
  }
  return { met: true }
}

export function goalStatusLabel(t: Translate, status: GoalEffectiveStatus): string {
  switch (status) {
    case 'draft': return t('goalDraft')
    case 'empty': return t('goalEmpty')
    case 'ready': return t('goalReady')
    case 'running': return t('goalRunning')
    case 'waiting': return t('goalWaiting')
    case 'paused': return t('goalPaused')
    case 'blocked': return t('goalBlocked')
    case 'awaiting-acceptance': return t('goalAwaitingAcceptance')
    case 'accepted': return t('goalAccepted')
    case 'rejected': return t('goalRejected')
    case 'failed': return t('goalFailed')
  }
}

export function computeProjectGraphLayout(
  graph: ProjectGraph,
  projectTasks: readonly TaskRecord[],
  timeline: Readonly<Record<string, TimelineSessionSummary>> = {},
  t: Translate = (k) => k,
): ProjectGraphLayout {
  const nodeIds: string[] = [
    ...graph.goals.map((g) => g.id),
    ...graph.gates.map((g) => g.id),
  ]
  const nodeSet = new Set(nodeIds)
  const preds = new Map<string, string[]>(nodeIds.map((id) => [id, []]))
  const succs = new Map<string, string[]>(nodeIds.map((id) => [id, []]))
  const rawEdges: Array<{ fromId: string; toId: string; isGate: boolean }> = []

  for (const goal of graph.goals) {
    for (const dep of goal.dependsOn) {
      if (!nodeSet.has(dep)) continue
      preds.get(goal.id)!.push(dep)
      succs.get(dep)!.push(goal.id)
      rawEdges.push({ fromId: dep, toId: goal.id, isGate: false })
    }
  }
  for (const gate of graph.gates) {
    for (const gid of gate.goalIds) {
      if (!nodeSet.has(gid)) continue
      preds.get(gate.id)!.push(gid)
      succs.get(gid)!.push(gate.id)
      rawEdges.push({ fromId: gid, toId: gate.id, isGate: true })
    }
  }

  const indeg = new Map<string, number>(nodeIds.map((id) => [id, preds.get(id)!.length]))
  const layerOf = new Map<string, number>(nodeIds.map((id) => [id, 0]))
  const queue: string[] = nodeIds.filter((id) => indeg.get(id) === 0)
  let qi = 0
  while (qi < queue.length) {
    const cur = queue[qi++]!
    const curLayer = layerOf.get(cur) ?? 0
    for (const nxt of succs.get(cur) ?? []) {
      if ((layerOf.get(nxt) ?? 0) < curLayer + 1) layerOf.set(nxt, curLayer + 1)
      const rem = (indeg.get(nxt) ?? 1) - 1
      indeg.set(nxt, rem)
      if (rem === 0) queue.push(nxt)
    }
  }

  const orderOf = new Map<string, number>()
  for (const g of graph.goals) orderOf.set(g.id, g.order)
  for (const g of graph.gates) orderOf.set(g.id, g.order + 10_000)
  const byLayer = new Map<number, string[]>()
  let maxLayer = 0
  for (const id of nodeIds) {
    const l = layerOf.get(id) ?? 0
    if (l > maxLayer) maxLayer = l
    const bucket = byLayer.get(l) ?? []
    bucket.push(id)
    byLayer.set(l, bucket)
  }
  let maxRows = 1
  for (const [, bucket] of byLayer) {
    bucket.sort((a, b) => (orderOf.get(a) ?? 0) - (orderOf.get(b) ?? 0) || a.localeCompare(b))
    if (bucket.length > maxRows) maxRows = bucket.length
  }

  const width = Math.max(560, PAD_X * 2 + maxLayer * COL_GAP)
  const height = Math.max(270, PAD_Y * 2 + (maxRows - 1) * ROW_GAP + 68)
  const posOf = new Map<string, { layer: number; row: number; x: number; y: number }>()
  for (const [layer, bucket] of byLayer) {
    const colSpan = (bucket.length - 1) * ROW_GAP
    const totalSpan = (maxRows - 1) * ROW_GAP
    const offsetY = Math.round((totalSpan - colSpan) / 2)
    bucket.forEach((id, row) => {
      posOf.set(id, {
        layer,
        row,
        x: PAD_X + layer * COL_GAP,
        y: PAD_Y + offsetY + row * ROW_GAP,
      })
    })
  }

  const goalStatusMap = new Map<string, GoalEffectiveStatus>()
  const goals: GoalComputed[] = graph.goals.map((goal) => {
    const tasks = goalTasksOf(goal.id, projectTasks)
    const runningCount = tasks.filter((x) => x.status === 'running').length
    const doneCount = tasks.filter((x) => x.status === 'done').length
    const totalCount = tasks.length
    const linkedGates = graph.gates.filter((gt) => gt.goalIds.includes(goal.id))
    const rejectedDecision = linkedGates.map((gt) => gt.decisions[goal.id]).find((d) => d?.verdict === 'rejected')
    const allLinkedAccepted =
      linkedGates.length > 0 &&
      linkedGates.every((gt) => gt.decisions[goal.id]?.verdict === 'accepted')
    const anyAccepted =
      linkedGates.some((gt) => gt.decisions[goal.id]?.verdict === 'accepted')
    const done = isGoalDone(goal.id, projectTasks)
    const upIssue = upstreamIssueOf(goal, graph, projectTasks)
    const depCheck = depsMetOf(goal, graph, projectTasks)

    const primaryTask =
      tasks.find((x) => x.status === 'running' && x.phase === 'testing')
      ?? tasks.find((x) => x.status === 'running' && x.execSessionId)
      ?? tasks.find((x) => x.status === 'waiting' && (x.testSessionId || x.execSessionId))
      ?? tasks.find((x) => x.status === 'paused' && (x.testSessionId || x.execSessionId))
      ?? tasks.find((x) => x.testSessionId || x.execSessionId)
      ?? tasks[0]
    const primaryExecSessionId = primaryTask?.execSessionId
    const primaryTestSessionId = primaryTask?.testSessionId ?? tasks.find((x) => x.testSessionId)?.testSessionId
    const primaryModel = primaryTask?.model
    const primaryTestModel = primaryTask?.testModel ?? tasks.find((x) => x.testModel)?.testModel
    const testRound = tasks.reduce((mx, x) => Math.max(mx, x.testRound ?? 0), 0)
    const hasTestCircuitBreak = tasks.some((x) => x.status === 'paused' && x.phase === 'testing' && (x.testRound ?? 0) >= 3)
    const activePhase: GoalActivePhase = tasks.some((x) => (x.status === 'running' || x.status === 'paused') && x.phase === 'testing')
      ? 'testing'
      : runningCount > 0
        ? 'dev'
        : done
          ? 'done'
          : 'idle'
    const activeSid = activePhase === 'testing'
      ? (primaryTestSessionId ?? primaryExecSessionId)
      : primaryExecSessionId
    const tl = activeSid ? timeline[activeSid] : undefined

    let status: GoalEffectiveStatus
    let blockedReason: string | undefined
    if (tasks.some((x) => x.status === 'failed')) {
      status = 'failed'
    } else if (goal.paused || tasks.some((x) => x.status === 'paused')) {
      status = 'paused'
      blockedReason = goal.pauseReason ?? tasks.find((x) => x.status === 'paused')?.pauseReason
    } else if (tasks.some((x) => x.status === 'waiting')) {
      status = 'waiting'
      blockedReason = tasks.find((x) => x.status === 'waiting')?.pauseReason
    } else if (rejectedDecision !== undefined && !done) {
      status = 'rejected'
    } else if (runningCount > 0) {
      status = 'running'
    } else if (done) {
      status = allLinkedAccepted || (linkedGates.length === 0 && tasks.every((x) => x.acknowledged))
        ? 'accepted'
        : anyAccepted && linkedGates.length === 1
          ? 'accepted'
          : 'awaiting-acceptance'
    } else if (!goal.finalized) {
      status = 'draft'
    } else if (upIssue !== undefined) {
      status = 'blocked'
      blockedReason = upIssue
    } else if (!depCheck.met) {
      status = 'blocked'
      blockedReason = depCheck.waitingOn
    } else if (totalCount === 0) {
      status = 'empty'
    } else {
      status = 'ready'
    }

    goalStatusMap.set(goal.id, status)

    let progressPct = 0
    if (status === 'accepted' || status === 'awaiting-acceptance') {
      progressPct = 100
    } else if (tl !== undefined && tl.total > 0) {
      progressPct = Math.round((tl.done / tl.total) * 100)
    } else if (totalCount > 0) {
      progressPct = Math.round((doneCount / totalCount) * 100)
    }

    const phasePrefix = activePhase === 'testing'
      ? `${t('phaseTesting')}${testRound > 0 ? ` #${testRound}` : ''}`
      : activePhase === 'dev' && testRound > 0
        ? `${t('pillRework')} #${testRound}`
        : activePhase === 'dev'
          ? t('phaseDev')
          : ''
    let stageText: string
    if (tl !== undefined && tl.total > 0 && (status === 'running' || status === 'waiting' || status === 'rejected' || status === 'paused')) {
      const stepBody = tl.currentStep ? `${tl.done}/${tl.total} · ${tl.currentStep}` : `${tl.done}/${tl.total} · ${tl.treeTitle}`
      stageText = phasePrefix ? `${phasePrefix} · ${stepBody}` : stepBody
    } else if (status === 'accepted') {
      stageText = t('stageAccepted')
    } else if (status === 'awaiting-acceptance') {
      const acceptingGate = linkedGates.find((gt) => gt.acceptanceState === 'running')
      const guideGate = linkedGates.find((gt) => gt.acceptanceState === 'ready-for-human' || gt.manualGuide !== undefined)
      const blockedGate = linkedGates.find((gt) => gt.acceptanceState === 'blocked')
      if (acceptingGate) {
        const accTl = acceptingGate.acceptanceSessionId ? timeline[acceptingGate.acceptanceSessionId] : undefined
        const step = accTl?.currentStep ? ` · ${accTl.currentStep}` : ''
        stageText = `${t('accStateRunning')} (${acceptingGate.title})${step}`
      } else if (guideGate) {
        stageText = `${t('stageGuideReady')} (${guideGate.title})`
      } else if (blockedGate) {
        stageText = `${t('accStateBlocked')} (${blockedGate.title})`
      } else {
        const gateNames = linkedGates.map((gt) => gt.title).join(' / ')
        stageText = gateNames ? `${t('stageDoneWaitAccept')} (${gateNames})` : t('stageDoneWaitAccept')
      }
    } else if (status === 'running') {
      if (activePhase === 'testing') {
        const m = primaryTestModel ? ` · ${shortModelName(primaryTestModel)}` : ''
        stageText = `${phasePrefix}${m} · ${t('stageTestingNoTl')}`
      } else {
        stageText = phasePrefix ? `${phasePrefix} · ${t('stageRunningNoTl')}` : t('stageRunningNoTl')
      }
    } else if (status === 'rejected') {
      const note = rejectedDecision?.note ?? t('goalRejected')
      stageText = runningCount > 0 && phasePrefix ? `${phasePrefix} · ${note}` : note
    } else if (status === 'failed') {
      stageText = t('stageFailed')
    } else if (status === 'paused' || status === 'waiting' || status === 'blocked') {
      stageText = blockedReason ? `${goalStatusLabel(t, status)}: ${blockedReason}` : goalStatusLabel(t, status)
    } else if (status === 'draft') {
      stageText = t('stageDraft')
    } else if (status === 'empty') {
      stageText = t('stageEmpty')
    } else {
      stageText = t('stageReady')
    }

    const awaitingHumanAcceptance = status === 'awaiting-acceptance' && (
      linkedGates.length === 0
      || linkedGates.some((gt) => isGateReadyForHuman(gt) && gt.decisions[goal.id]?.verdict !== 'accepted')
    )
    const linkedAcceptanceState: AcceptanceState | undefined = linkedGates.find((gt) => gt.acceptanceState === 'running')?.acceptanceState
      ?? linkedGates.find((gt) => gt.acceptanceState === 'blocked')?.acceptanceState
      ?? linkedGates.find((gt) => gt.acceptanceState === 'ready-for-human')?.acceptanceState
      ?? linkedGates.find((gt) => gt.acceptanceState === 'rejected')?.acceptanceState
    const pos = posOf.get(goal.id) ?? { layer: 0, row: 0, x: PAD_X, y: PAD_Y }
    return {
      goal,
      status,
      activePhase,
      tasks,
      runningCount,
      doneCount,
      totalCount,
      progressPct,
      ...(tl !== undefined ? { timeline: tl } : {}),
      ...(primaryExecSessionId !== undefined ? { primaryExecSessionId } : {}),
      ...(primaryTestSessionId !== undefined ? { primaryTestSessionId } : {}),
      ...(primaryModel !== undefined ? { primaryModel } : {}),
      ...(primaryTestModel !== undefined ? { primaryTestModel } : {}),
      testRound,
      hasTestCircuitBreak,
      awaitingHumanAcceptance,
      ...(linkedAcceptanceState !== undefined ? { linkedAcceptanceState } : {}),
      stageText,
      ...(blockedReason !== undefined ? { blockedReason } : {}),
      ...(rejectedDecision?.note !== undefined ? { rejectedNote: rejectedDecision.note } : {}),
      ...pos,
    }
  })

  const gates: GateComputed[] = graph.gates.map((gate) => {
    const readyGoalIds: string[] = []
    const acceptedGoalIds: string[] = []
    const rejectedGoalIds: string[] = []
    const pendingGoalIds: string[] = []
    const humanReady = isGateReadyForHuman(gate)
    for (const gid of gate.goalIds) {
      const dec = gate.decisions[gid]
      const done = isGoalDone(gid, projectTasks)
      if (dec?.verdict === 'accepted' && done) acceptedGoalIds.push(gid)
      else if (dec?.verdict === 'rejected') rejectedGoalIds.push(gid)
      else if (done && humanReady) readyGoalIds.push(gid)
      else pendingGoalIds.push(gid)
    }
    const acceptanceState: AcceptanceState = gate.acceptanceState ?? 'idle'
    const acceptanceSessionId = gate.acceptanceSessionId
    const acceptanceModel = gate.acceptanceModel
    const acceptanceRound = gate.acceptanceRound ?? 0
    const hasManualGuide = gate.manualGuide !== undefined
    const acceptanceTimeline = acceptanceSessionId ? timeline[acceptanceSessionId] : undefined
    const allAccepted = gate.goalIds.length > 0 && acceptedGoalIds.length === gate.goalIds.length
    const acceptanceProgressPct = allAccepted || acceptanceState === 'ready-for-human'
      ? 100
      : acceptanceTimeline && acceptanceTimeline.total > 0
        ? Math.round((acceptanceTimeline.done / acceptanceTimeline.total) * 100)
        : 0
    let acceptanceStageText: string
    if (acceptanceState === 'running') {
      if (acceptanceTimeline && acceptanceTimeline.total > 0) {
        acceptanceStageText = acceptanceTimeline.currentStep
          ? `${acceptanceTimeline.done}/${acceptanceTimeline.total} · ${acceptanceTimeline.currentStep}`
          : `${acceptanceTimeline.done}/${acceptanceTimeline.total} · ${acceptanceTimeline.treeTitle}`
      } else {
        const m = acceptanceModel ? ` (${shortModelName(acceptanceModel)})` : ''
        acceptanceStageText = `${t('stageAcceptingNoTl')}${m}`
      }
    } else if (acceptanceState === 'ready-for-human' || hasManualGuide) {
      acceptanceStageText = t('stageGuideReady')
    } else if (acceptanceState === 'rejected') {
      acceptanceStageText = gate.acceptanceLastNote ?? `${t('accStateRejected')}${acceptanceRound > 0 ? ` #${acceptanceRound}` : ''}`
    } else if (acceptanceState === 'blocked') {
      acceptanceStageText = gate.acceptanceLastNote ?? t('accStateBlocked')
    } else if (allAccepted) {
      acceptanceStageText = t('stageAccepted')
    } else if (readyGoalIds.length > 0) {
      acceptanceStageText = `${t('gateReadyPrefix')} ${readyGoalIds.length}/${gate.goalIds.length}`
    } else {
      acceptanceStageText = t('gatePendingLabel')
    }
    const pos = posOf.get(gate.id) ?? { layer: maxLayer, row: 0, x: PAD_X + maxLayer * COL_GAP, y: PAD_Y }
    return {
      gate,
      readyGoalIds,
      acceptedGoalIds,
      rejectedGoalIds,
      pendingGoalIds,
      totalGoals: gate.goalIds.length,
      satisfied: isGateSatisfied(gate, projectTasks),
      acceptanceState,
      ...(acceptanceSessionId !== undefined ? { acceptanceSessionId } : {}),
      ...(acceptanceModel !== undefined ? { acceptanceModel } : {}),
      acceptanceRound,
      hasManualGuide,
      ...(acceptanceTimeline !== undefined ? { acceptanceTimeline } : {}),
      acceptanceProgressPct,
      acceptanceStageText,
      ...pos,
    }
  })

  const goalPhaseMap = new Map(goals.map((g) => [g.goal.id, g.activePhase]))
  const gateStateMap = new Map(gates.map((gt) => [gt.gate.id, gt.acceptanceState]))
  const gateIdSet = new Set(graph.gates.map((g) => g.id))
  const edges: GraphEdge[] = rawEdges.map((edge, idx) => {
    const from = posOf.get(edge.fromId)!
    const to = posOf.get(edge.toId)!
    const fromR = gateIdSet.has(edge.fromId) ? GATE_RADIUS : GOAL_RADIUS
    const toR = gateIdSet.has(edge.toId) ? GATE_RADIUS : GOAL_RADIUS
    const x1 = from.x + fromR + 3
    const y1 = from.y
    const x2 = to.x - toR - 6
    const y2 = to.y
    const dx = Math.max(36, Math.round((x2 - x1) * 0.5))
    const pathD = `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`
    const fromSt = goalStatusMap.get(edge.fromId)
    const toSt = goalStatusMap.get(edge.toId)
    const fromPhase = goalPhaseMap.get(edge.fromId)
    const toPhase = goalPhaseMap.get(edge.toId)
    const toGateAcc = gateStateMap.get(edge.toId)
    let kind: GraphEdge['kind'] = edge.isGate ? 'gate' : 'normal'
    if (toGateAcc === 'running') {
      kind = 'accepting'
    } else if (fromSt === 'failed' || fromSt === 'paused' || toSt === 'blocked' || toGateAcc === 'blocked') {
      kind = 'blocked'
    } else if ((fromPhase === 'testing' && (fromSt === 'running' || fromSt === 'rejected')) || (toPhase === 'testing' && (toSt === 'running' || toSt === 'rejected'))) {
      kind = 'testing'
    } else if (fromSt === 'running' || toSt === 'running' || fromSt === 'rejected') {
      kind = 'active'
    } else if (!edge.isGate && (fromSt === 'accepted' || fromSt === 'awaiting-acceptance')) {
      kind = 'done'
    }
    return { id: `e-${idx}-${edge.fromId}-${edge.toId}`, fromId: edge.fromId, toId: edge.toId, pathD, kind }
  })

  // Add curved rework return arcs when a Gate has rejected a Goal back to Test -> Dev.
  for (const gt of gates) {
    const rejectedSet = new Set(gt.rejectedGoalIds)
    for (const gid of rejectedSet) {
      const from = posOf.get(gt.gate.id)
      const to = posOf.get(gid)
      if (!from || !to) continue
      const x1 = from.x - 10
      const y1 = from.y + GATE_RADIUS + 4
      const x2 = to.x + 10
      const y2 = to.y + GOAL_RADIUS + 8
      const bendY = Math.max(y1, y2) + 42
      const pathD = `M ${x1} ${y1} C ${x1} ${bendY}, ${x2} ${bendY}, ${x2} ${y2}`
      edges.push({ id: `e-rework-${gt.gate.id}-${gid}`, fromId: gt.gate.id, toId: gid, pathD, kind: 'rework' })
    }
  }

  let accepted = 0
  let awaitingAcceptance = 0
  let running = 0
  let blockedOrPaused = 0
  let pending = 0
  for (const g of goals) {
    if (g.status === 'accepted') accepted += 1
    else if (g.status === 'awaiting-acceptance') {
      if (g.awaitingHumanAcceptance) awaitingAcceptance += 1
      else if (g.linkedAcceptanceState === 'running') running += 1
      else if (g.linkedAcceptanceState === 'blocked') blockedOrPaused += 1
      else pending += 1
    } else if (g.status === 'running' || g.status === 'rejected') running += 1
    else if (g.status === 'paused' || g.status === 'blocked' || g.status === 'waiting' || g.status === 'failed') blockedOrPaused += 1
    else pending += 1
  }

  return {
    goals,
    gates,
    edges,
    width,
    height,
    summary: { total: goals.length, accepted, awaitingAcceptance, running, blockedOrPaused, pending },
  }
}

// --- Metro Circuit Topology layout (#3) & Dependency Pipeline Gantt plan (#4) ---
export const METRO_GOAL_R = 20
export const METRO_GATE_HALF = 19
export const GANTT_ROW_H = 44

export interface MetroNodePos {
  readonly x: number
  readonly y: number
  readonly track: number
}

export interface MetroEdge {
  readonly id: string
  readonly fromId: string
  readonly toId: string
  readonly pathD: string
  readonly kind: GraphEdge['kind']
  readonly railLane: number
  readonly labelX?: number
  readonly labelY?: number
  readonly round?: number
}

export interface MetroLayout {
  readonly width: number
  readonly height: number
  readonly trackCount: number
  readonly trackYs: readonly number[]
  readonly goalPos: ReadonlyMap<string, MetroNodePos>
  readonly gatePos: ReadonlyMap<string, MetroNodePos>
  readonly edges: readonly MetroEdge[]
}

function metroElbowPath(x1: number, y1: number, x2: number, y2: number): string {
  if (Math.abs(y1 - y2) < 2) return `M ${x1} ${y1} L ${x2} ${y2}`
  const diag = Math.min(Math.abs(y2 - y1), Math.max(24, Math.round(Math.abs(x2 - x1) * 0.34)))
  const midX = Math.round((x1 + x2) / 2)
  const b1 = Math.round(midX - diag / 2)
  const b2 = Math.round(midX + diag / 2)
  return `M ${x1} ${y1} L ${b1} ${y1} L ${b2} ${y2} L ${x2} ${y2}`
}

export function computeMetroLayout(layout: ProjectGraphLayout, scale = 1): MetroLayout {
  const goalById = new Map(layout.goals.map((g) => [g.goal.id, g]))
  const sortedGoals = [...layout.goals].sort((a, b) => a.layer - b.layer || a.goal.order - b.goal.order || a.goal.id.localeCompare(b.goal.id))
  const trackOf = new Map<string, number>()
  const usedByLayer = new Map<number, Set<number>>()
  const claim = (layer: number, pref: number): number => {
    let set = usedByLayer.get(layer)
    if (!set) { set = new Set(); usedByLayer.set(layer, set) }
    let t = pref
    while (set.has(t)) t += 1
    set.add(t)
    return t
  }
  for (const g of sortedGoals) {
    const depTracks = g.goal.dependsOn.map((d) => trackOf.get(d)).filter((v): v is number => v !== undefined)
    const pref = depTracks.length > 0 ? Math.min(...depTracks) : 0
    trackOf.set(g.goal.id, claim(g.layer, pref))
  }
  const maxTrack = Math.max(0, ...trackOf.values())
  const maxGoalLayer = layout.goals.reduce((mx, g) => Math.max(mx, g.layer), 0)

  // Slot assignment: goals at 2*layer, mid gates at 2*afterLayer+1, final hard gates rightmost
  const slotBuckets = new Map<number, string[]>()
  const pushSlot = (slot: number, id: string): void => {
    const list = slotBuckets.get(slot) ?? []
    list.push(id)
    slotBuckets.set(slot, list)
  }
  const gateSlotOf = new Map<string, number>()
  for (const g of sortedGoals) pushSlot(g.layer * 2, g.goal.id)
  const finalSlot = (maxGoalLayer + 1) * 2
  for (const gt of layout.gates) {
    const targetLayers = gt.gate.goalIds.map((id) => goalById.get(id)?.layer).filter((v): v is number => v !== undefined)
    const afterLayer = targetLayers.length > 0 ? Math.max(...targetLayers) : maxGoalLayer
    const isFinal = gt.gate.blocking && afterLayer >= maxGoalLayer
    const slot = isFinal ? finalSlot : afterLayer * 2 + 1
    gateSlotOf.set(gt.gate.id, slot)
    pushSlot(slot, gt.gate.id)
  }
  const orderedSlots = [...slotBuckets.keys()].sort((a, b) => a - b)
  const slotToCol = new Map(orderedSlots.map((s, idx) => [s, idx]))

  const goalR = METRO_GOAL_R * scale
  const gateHalf = METRO_GATE_HALF * scale
  const PAD_X = 122 * scale
  const COL_STEP = 224 * scale
  const TOP_Y = 74 * scale
  const TRACK_STEP = 148 * scale
  const goalPos = new Map<string, MetroNodePos>()
  for (const g of sortedGoals) {
    const col = slotToCol.get(g.layer * 2) ?? 0
    const tr = trackOf.get(g.goal.id) ?? 0
    goalPos.set(g.goal.id, { x: PAD_X + col * COL_STEP, y: TOP_Y + tr * TRACK_STEP, track: tr })
  }
  const gatePos = new Map<string, MetroNodePos>()
  const usedGateCols = new Map<number, number[]>()
  for (const gt of layout.gates) {
    const slot = gateSlotOf.get(gt.gate.id) ?? finalSlot
    const col = slotToCol.get(slot) ?? 0
    const ys = gt.gate.goalIds.map((id) => goalPos.get(id)?.y).filter((v): v is number => v !== undefined)
    let y = ys.length > 0 ? Math.round(ys.reduce((a, b) => a + b, 0) / ys.length) : TOP_Y
    const taken = usedGateCols.get(col) ?? []
    while (taken.some((ty) => Math.abs(ty - y) < 116 * scale)) y += TRACK_STEP
    taken.push(y)
    usedGateCols.set(col, taken)
    gatePos.set(gt.gate.id, { x: PAD_X + col * COL_STEP, y, track: 0 })
  }

  const allNodeYs = [...[...goalPos.values()].map((p) => p.y), ...[...gatePos.values()].map((p) => p.y)]
  const lowestNodeY = allNodeYs.length > 0 ? Math.max(...allNodeYs) : TOP_Y
  const baseBottomY = lowestNodeY + 96 * scale
  const reworkEdges = layout.edges.filter((e) => e.kind === 'rework')
  const height = Math.max(250 * scale, baseBottomY + (reworkEdges.length > 0 ? 44 * scale + Math.min(reworkEdges.length, 3) * 22 * scale : 16 * scale))
  const width = Math.max(640 * scale, PAD_X * 2 + Math.max(0, orderedSlots.length - 1) * COL_STEP + 36 * scale)
  const trackYs = Array.from({ length: maxTrack + 1 }, (_, i) => TOP_Y + i * TRACK_STEP)

  const posOf = (id: string): MetroNodePos | undefined => goalPos.get(id) ?? gatePos.get(id)
  const gateById = new Map(layout.gates.map((gt) => [gt.gate.id, gt]))
  const edges: MetroEdge[] = []
  let reworkIdx = 0
  for (const e of layout.edges) {
    const a = posOf(e.fromId)
    const b = posOf(e.toId)
    if (!a || !b) continue
    if (e.kind === 'rework') {
      const railY = baseBottomY + 12 * scale + (reworkIdx % 3) * 22 * scale
      reworkIdx += 1
      const sx = a.x
      const sy = a.y + gateHalf + 8 * scale
      const ex = b.x
      const ey = b.y + goalR + 72 * scale
      const dir = ex <= sx ? -1 : 1
      const r = 10 * scale
      const pathD = `M ${sx} ${sy} L ${sx} ${railY - r} Q ${sx} ${railY} ${sx + dir * r} ${railY} L ${ex - dir * r} ${railY} Q ${ex} ${railY} ${ex} ${railY - r} L ${ex} ${ey}`
      edges.push({
        id: e.id, fromId: e.fromId, toId: e.toId, pathD, kind: 'rework', railLane: 0,
        labelX: Math.round((sx + ex) / 2), labelY: railY, round: gateById.get(e.fromId)?.acceptanceRound || 1,
      })
      continue
    }
    edges.push({
      id: e.id, fromId: e.fromId, toId: e.toId,
      pathD: metroElbowPath(a.x, a.y, b.x, b.y),
      kind: e.kind, railLane: a.track % 4,
    })
  }

  return { width, height, trackCount: maxTrack + 1, trackYs, goalPos, gatePos, edges }
}

export interface GanttStageColumn {
  readonly index: number
  readonly label: string
  readonly isFinal: boolean
}

export type GanttRow =
  | { readonly kind: 'goal'; readonly rowIndex: number; readonly goal: GoalComputed; readonly expanded: boolean; readonly leftPct: number; readonly widthPct: number }
  | { readonly kind: 'task'; readonly rowIndex: number; readonly task: TaskRecord; readonly parentGoal: GoalComputed; readonly leftPct: number; readonly widthPct: number }
  | { readonly kind: 'gate'; readonly rowIndex: number; readonly gate: GateComputed; readonly xPct: number }

export interface GanttGateLine {
  readonly id: string
  readonly xPct: number
  readonly blocking: boolean
  readonly rejected: boolean
}

export interface GanttConnector {
  readonly id: string
  readonly kind: 'dep' | 'rework'
  readonly pathD: string
}

export interface GanttPlan {
  readonly columns: readonly GanttStageColumn[]
  readonly rows: readonly GanttRow[]
  readonly gateLines: readonly GanttGateLine[]
  readonly connectors: readonly GanttConnector[]
  readonly totalHeight: number
}

export function computeGanttPlan(
  layout: ProjectGraphLayout,
  expandedMap: Readonly<Record<string, boolean>>,
  t: Translate = (k) => k,
  rowHeight = GANTT_ROW_H,
): GanttPlan {
  const goalById = new Map(layout.goals.map((g) => [g.goal.id, g]))
  const stageCount = layout.goals.reduce((mx, g) => Math.max(mx, g.layer), 0) + 1
  const hasGates = layout.gates.length > 0
  const totalCols = stageCount + (hasGates ? 1 : 0)
  const columns: GanttStageColumn[] = []
  for (let lv = 0; lv < stageCount; lv++) {
    const batch = layout.goals.find((g) => g.layer === lv && g.goal.batch)?.goal.batch
    columns.push({ index: lv, label: batch ?? `${t('ganttStagePrefix')} ${lv + 1}`, isFinal: false })
  }
  if (hasGates) columns.push({ index: stageCount, label: t('ganttStageFinal'), isFinal: true })

  const colW = 100 / Math.max(1, totalCols)
  const gateMeta = layout.gates.map((gt) => {
    const targetLayers = gt.gate.goalIds.map((id) => goalById.get(id)?.layer).filter((v): v is number => v !== undefined)
    const afterLayer = targetLayers.length > 0 ? Math.max(...targetLayers) : stageCount - 1
    const isFinal = gt.gate.blocking && afterLayer >= stageCount - 1
    const xPct = isFinal ? ((stageCount + 0.36) / totalCols) * 100 : ((afterLayer + 0.94) / totalCols) * 100
    return { gt, afterLayer, isFinal, xPct }
  })

  const rows: GanttRow[] = []
  const rowOfNode = new Map<string, { rowIndex: number; leftPct: number; rightPct: number }>()
  for (let lv = 0; lv < stageCount; lv++) {
    const lvGoals = layout.goals.filter((g) => g.layer === lv).sort((a, b) => a.goal.order - b.goal.order || a.goal.id.localeCompare(b.goal.id))
    for (const g of lvGoals) {
      const defExp = g.tasks.length <= 4 || g.tasks.some((tk) => tk.status !== 'done')
      const expanded = expandedMap[g.goal.id] !== undefined ? Boolean(expandedMap[g.goal.id]) : defExp
      const leftPct = lv * colW + 1.4
      const widthPct = Math.max(8, colW - 3.2)
      const rowIndex = rows.length
      rows.push({ kind: 'goal', rowIndex, goal: g, expanded, leftPct, widthPct })
      rowOfNode.set(g.goal.id, { rowIndex, leftPct, rightPct: leftPct + widthPct })
      if (expanded) {
        for (const task of g.tasks) {
          const tRatio = task.status === 'done' ? 0.92 : task.status === 'running' ? 0.74 : task.status === 'paused' || task.status === 'waiting' ? 0.62 : 0.44
          rows.push({ kind: 'task', rowIndex: rows.length, task, parentGoal: g, leftPct: leftPct + 1.0, widthPct: Math.max(6, (widthPct - 2.0) * tRatio) })
        }
      }
    }
    for (const gm of gateMeta.filter((x) => !x.isFinal && x.afterLayer === lv)) {
      const rowIndex = rows.length
      rows.push({ kind: 'gate', rowIndex, gate: gm.gt, xPct: gm.xPct })
      rowOfNode.set(gm.gt.gate.id, { rowIndex, leftPct: gm.xPct, rightPct: gm.xPct })
    }
  }
  for (const gm of gateMeta.filter((x) => x.isFinal)) {
    const rowIndex = rows.length
    rows.push({ kind: 'gate', rowIndex, gate: gm.gt, xPct: gm.xPct })
    rowOfNode.set(gm.gt.gate.id, { rowIndex, leftPct: gm.xPct, rightPct: gm.xPct })
  }

  const gateLines: GanttGateLine[] = gateMeta.map((gm) => ({
    id: gm.gt.gate.id, xPct: gm.xPct, blocking: gm.gt.gate.blocking,
    rejected: gm.gt.acceptanceState === 'rejected' || gm.gt.rejectedGoalIds.length > 0,
  }))

  const connectors: GanttConnector[] = []
  const yOf = (rowIdx: number): number => rowIdx * rowHeight + Math.round(rowHeight / 2)
  for (const e of layout.edges) {
    if (e.kind === 'gate') continue
    const a = rowOfNode.get(e.fromId)
    const b = rowOfNode.get(e.toId)
    if (!a || !b) continue
    if (e.kind === 'rework') {
      const sx = Math.round(a.leftPct * 10)
      const sy = yOf(a.rowIndex)
      const ex = Math.round(b.rightPct * 10)
      const ey = yOf(b.rowIndex)
      const elbow = Math.min(992, Math.max(sx, ex) + 22)
      connectors.push({ id: e.id, kind: 'rework', pathD: `M ${sx} ${sy} L ${elbow} ${sy} L ${elbow} ${ey} L ${ex} ${ey}` })
      continue
    }
    const sx = Math.round(a.rightPct * 10)
    const sy = yOf(a.rowIndex)
    const ex = Math.round(b.leftPct * 10)
    const ey = yOf(b.rowIndex)
    const midX = sx + Math.max(10, Math.round((ex - sx) * 0.45))
    connectors.push({ id: e.id, kind: 'dep', pathD: `M ${sx} ${sy} L ${midX} ${sy} L ${midX} ${ey} L ${ex} ${ey}` })
  }

  return { columns, rows, gateLines, connectors, totalHeight: Math.max(rowHeight, rows.length * rowHeight) }
}
