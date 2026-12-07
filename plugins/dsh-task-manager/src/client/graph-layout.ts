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
    if (t.status === 'waiting' && (t.questions ?? []).some((q) => q.answer === undefined && q.blocking)) {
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
