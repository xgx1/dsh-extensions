/**
 * Per-project interactive DAG view (Feature Goal Circles + Acceptance Circles),
 * lower real-time progress chart (read-only official @deepseek-ai/dsh-timeline sync),
 * Goal/Acceptance/Refactor modals, and Model Routing v1 settings modal.
 */
import { useEffect, useId, useMemo, useState } from 'react'
import type { FormEvent, ReactNode } from 'react'
import {
  METRO_GATE_HALF,
  METRO_GOAL_R,
  computeGanttPlan,
  computeMetroLayout,
  computeProjectGraphLayout,
  goalStatusLabel,
  type GateComputed,
  type GoalComputed,
} from './graph-layout.ts'
import {
  READER_FONT_SIZES,
  apiJson,
  gateReviewWindowLabel,
  isGateGoalAutoAccepted,
  lookupTranslation,
  nextEscalatedModel,
  openQuestions,
  shortModelName,
  shortPath,
  statusLabel,
  type LocaleId,
  type AutonomyLevel,
  type ModelCatalogEntry,
  type ModelRoutingConfig,
  type ProjectGraph,
  type ReaderFontSize,
  type TaskRecord,
  type TimelineSessionSummary,
} from './model.ts'
import { ManualGuideView } from './AcceptancePanel.tsx'

interface GraphActionResponse {
  ok: boolean
  graph?: ProjectGraph
  autoStarted?: string[]
  managerSessionId?: string
  reworkedTaskId?: string
  escalatedModel?: string
}

function truncate(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max - 1)}…` : s
}

function formatErr(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

type GraphViewMode = 'metro' | 'gantt'
const GRAPH_MODE_KEY = 'dsh-taskm-graph-mode'
/** 新任务「先审视、后启动」hold 时长，与 Rust structure::STRUCTURE_REVIEW_HOLD_MS 一致。 */
const STRUCTURE_HOLD_MS = 120_000

function safeLocalStorage(): Storage | undefined {
  if (typeof window === 'undefined') return undefined
  try {
    const desc = Object.getOwnPropertyDescriptor(window, 'localStorage')
    if (!desc && !('localStorage' in window)) return undefined
    const st = window.localStorage
    return st && typeof st.getItem === 'function' ? st : undefined
  } catch { return undefined }
}

function loadGraphMode(): GraphViewMode {
  try {
    if (safeLocalStorage()?.getItem(GRAPH_MODE_KEY) === 'gantt') return 'gantt'
  } catch { /* ignore storage unavailable */ }
  return 'metro'
}

export interface ProjectGraphViewProps {
  readonly project: string
  readonly graph?: ProjectGraph
  readonly tasks: readonly TaskRecord[]
  readonly timeline: Readonly<Record<string, TimelineSessionSummary>>
  readonly routing?: ModelRoutingConfig
  readonly localeId: LocaleId
  readonly onOpenSession: (sessionId: string) => void
  readonly onSelectTask: (taskId: string) => void
  readonly onRefresh: () => void
  readonly renderMarkdown: (text: string) => ReactNode
  readonly readerFontSize?: ReaderFontSize
  readonly onReaderFontChange?: (size: ReaderFontSize) => void
}

export function ProjectGraphView(props: ProjectGraphViewProps) {
  const { project, graph, tasks, timeline, routing, localeId, onOpenSession, onSelectTask, onRefresh, renderMarkdown, readerFontSize = 20 } = props
  const t = (key: string): string => lookupTranslation(localeId, key)
  const graphScale = readerFontSize / 12
  const goalR = METRO_GOAL_R * graphScale
  const gateHalf = METRO_GATE_HALF * graphScale
  const ganttRowH = Math.round(readerFontSize * 2.2)

  const [activeGoalId, setActiveGoalId] = useState<string | null>(null)
  const [activeGateId, setActiveGateId] = useState<string | null>(null)
  const [refactorOpen, setRefactorOpen] = useState(false)
  const [refactorText, setRefactorText] = useState('')
  const [busy, setBusy] = useState<string | null>(null)
  const [notice, setNotice] = useState<{ text: string; managerSessionId?: string } | null>(null)
  const [err, setErr] = useState<string | null>(null)
  const [rejectDrafts, setRejectDrafts] = useState<Record<string, string>>({})
  const [rejectTargetGoal, setRejectTargetGoal] = useState<string | null>(null)
  const [replyDrafts, setReplyDrafts] = useState<Record<string, string>>({})
  const [graphMode, setGraphMode] = useState<GraphViewMode>(loadGraphMode)
  const [hoveredNodeId, setHoveredNodeId] = useState<string | null>(null)
  const [ganttExpanded, setGanttExpanded] = useState<Record<string, boolean>>({})

  const switchGraphMode = (mode: GraphViewMode): void => {
    setGraphMode(mode)
    setHoveredNodeId(null)
    try {
      safeLocalStorage()?.setItem(GRAPH_MODE_KEY, mode)
    } catch { /* ignore */ }
  }

  const projectTasks = useMemo(
    () => tasks.filter((x) => x.project === project || x.directory === project),
    [tasks, project],
  )

  const layout = useMemo(
    () => (graph ? computeProjectGraphLayout(graph, projectTasks, timeline, t) : null),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [graph, projectTasks, timeline, localeId],
  )
  const metro = useMemo(() => (layout ? computeMetroLayout(layout, graphScale) : null), [layout, graphScale])
  const gantt = useMemo(
    () => (layout && graphMode === 'gantt' ? computeGanttPlan(layout, ganttExpanded, t, ganttRowH) : null),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [layout, graphMode, ganttExpanded, localeId, ganttRowH],
  )
  const connectedNodes = useMemo(() => {
    if (!hoveredNodeId || !metro) return null
    const set = new Set<string>([hoveredNodeId])
    for (const e of metro.edges) {
      if (e.fromId === hoveredNodeId) set.add(e.toId)
      if (e.toId === hoveredNodeId) set.add(e.fromId)
    }
    return set
  }, [hoveredNodeId, metro])

  const activeGoal: GoalComputed | null =
    activeGoalId && layout ? (layout.goals.find((g) => g.goal.id === activeGoalId) ?? null) : null
  const activeGate: GateComputed | null =
    activeGateId && layout ? (layout.gates.find((g) => g.gate.id === activeGateId) ?? null) : null
  const goalById = useMemo(
    () => new Map((layout?.goals ?? []).map((g) => [g.goal.id, g])),
    [layout],
  )

  useEffect(() => {
    if (!activeGoalId && !activeGateId && !refactorOpen) return
    const onKey = (ev: KeyboardEvent): void => {
      if (ev.key === 'Escape') {
        ev.preventDefault()
        setActiveGoalId(null)
        setActiveGateId(null)
        setRefactorOpen(false)
        setRejectTargetGoal(null)
      }
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [activeGoalId, activeGateId, refactorOpen])

  const runGraphAction = async (payload: Record<string, unknown>, busyKey: string): Promise<GraphActionResponse | null> => {
    setBusy(busyKey); setErr(null)
    try {
      const res = await apiJson<GraphActionResponse>('/graph/action', {
        method: 'POST',
        body: JSON.stringify({ project, ...payload }),
      })
      onRefresh()
      return res
    } catch (e) {
      setErr(formatErr(e))
      return null
    } finally {
      setBusy(null)
    }
  }

  const handleTaskStatus = async (taskId: string, action: string, reason?: string): Promise<void> => {
    setBusy(`task:${taskId}:${action}`); setErr(null)
    try {
      await apiJson('/status', {
        method: 'POST',
        body: JSON.stringify({ taskId, action, ...(reason ? { reason } : {}) }),
      })
      onRefresh()
    } catch (e) {
      setErr(formatErr(e))
    } finally {
      setBusy(null)
    }
  }

  const handleAnswer = async (taskId: string, questionId: string, text: string): Promise<void> => {
    const trimmed = text.trim()
    if (!trimmed) return
    setBusy(`ans:${questionId}`); setErr(null)
    try {
      await apiJson('/answer', {
        method: 'POST',
        body: JSON.stringify({ taskId, questionId, text: trimmed }),
      })
      setReplyDrafts((prev) => ({ ...prev, [questionId]: '' }))
      onRefresh()
    } catch (e) {
      setErr(formatErr(e))
    } finally {
      setBusy(null)
    }
  }

  const handleStartGoal = async (goalId: string, busyKey: string): Promise<void> => {
    const res = await runGraphAction({ action: 'start-goal', goalId }, busyKey)
    if (res?.ok && res.managerSessionId) {
      setNotice({ text: t('wakeManagerGoalSent'), managerSessionId: res.managerSessionId })
    }
  }

  const handleRefactorSubmit = async (ev: FormEvent): Promise<void> => {
    ev.preventDefault()
    const trimmed = refactorText.trim()
    if (!trimmed) return
    const res = await runGraphAction({ action: 'request-refactor', text: trimmed }, 'refactor')
    if (res?.ok) {
      setRefactorText('')
      setRefactorOpen(false)
      setNotice({ text: t('refactorSent'), ...(res.managerSessionId ? { managerSessionId: res.managerSessionId } : {}) })
    }
  }

  const handleAutoGenerateGraph = async (): Promise<void> => {
    const res = await runGraphAction(
      {
        action: 'request-refactor',
        text: '请盘点当前项目全部已有任务，去重并合并重叠项，调用 task_refactor 建立清晰的功能目标圆圈（goals）与先后依赖关系（禁止建阶段验收圈，统一走固定时段批量 AI 验收）。',
      },
      'auto-gen',
    )
    if (res?.ok) {
      setNotice({ text: t('refactorSent'), ...(res.managerSessionId ? { managerSessionId: res.managerSessionId } : {}) })
    }
  }

  const handleStructureReview = async (): Promise<void> => {
    const res = await runGraphAction({ action: 'structure-review' }, 'structure-review')
    if (res?.ok) {
      setNotice({ text: t('structureReviewSent'), ...(res.managerSessionId ? { managerSessionId: res.managerSessionId } : {}) })
    }
  }

  const pendingReviewCount = projectTasks.filter((x) =>
    Boolean(x.structureReview?.pending) && Date.now() - (x.structureReview?.since ?? 0) < STRUCTURE_HOLD_MS,
  ).length
  const lastReview = graph?.lastStructureReview

  if (!project) {
    return <div className="dsh-taskm-empty">{t('graphSelectProject')}</div>
  }

  const ladder = routing?.escalationLadder ?? []
  const circum = 2 * Math.PI * (goalR + 4 * graphScale)
  const gateCircum = 2 * Math.PI * (gateHalf + 8 * graphScale)
  const isAutoGraph = Boolean(graph && graph.goals.length > 0 && graph.goals.every((g) => g.id.startsWith('goal-auto-')))

  const gateVisualState = (gt: GateComputed): 'accepting' | 'blocked' | 'rejected' | 'accepted' | 'ready-human' | 'ready' | 'pending' => {
    if (gt.acceptanceState === 'running') return 'accepting'
    if (gt.acceptanceState === 'blocked') return 'blocked'
    if (gt.acceptanceState === 'rejected' || gt.rejectedGoalIds.length > 0) return 'rejected'
    if (gt.totalGoals > 0 && gt.acceptedGoalIds.length === gt.totalGoals) return 'accepted'
    if (gt.acceptanceState === 'ready-for-human' || gt.hasManualGuide) return 'ready-human'
    if (gt.readyGoalIds.length > 0) return 'ready'
    return 'pending'
  }

  const gateStateBadgeLabel = (gt: GateComputed, state: ReturnType<typeof gateVisualState>): string => {
    switch (state) {
      case 'accepting': return gt.acceptanceRound > 0 ? `${t('pillAccepting')} #${gt.acceptanceRound + 1}` : t('pillAccepting')
      case 'ready-human': return t('pillGuideReady')
      case 'blocked': return t('pillAccBlocked')
      case 'rejected': return `${t('pillAccRejected')}${gt.acceptanceRound > 0 ? ` #${gt.acceptanceRound}` : ''}`
      case 'accepted': return t('gateAcceptedLabel')
      case 'ready': return `${t('gateReadyPrefix')} ${gt.readyGoalIds.length}`
      default: return t('gatePendingLabel')
    }
  }

  const visibleChartGates = layout ? layout.gates.filter((gt) => gt.acceptanceState !== 'idle' || gt.hasManualGuide || gt.readyGoalIds.length > 0 || gt.rejectedGoalIds.length > 0) : []

  return (
    <div className="dsh-taskm-graph-wrap" data-project-graph={project} data-graph-mode={graphMode}>
      <div className="dsh-taskm-graph-bar">
        <div className="dsh-taskm-graph-bar-left">
          <span className="dsh-taskm-pill">{shortPath(project)}</span>
          <div className="dsh-taskm-mode-switch" role="tablist" aria-label={t('viewGraph')}>
            <button
              type="button"
              role="tab"
              aria-selected={graphMode === 'metro'}
              data-graph-mode-btn="metro"
              className={graphMode === 'metro' ? 'dsh-taskm-mode-btn is-active' : 'dsh-taskm-mode-btn'}
              onClick={() => switchGraphMode('metro')}
            >{t('graphModeMetro')}</button>
            <button
              type="button"
              role="tab"
              aria-selected={graphMode === 'gantt'}
              data-graph-mode-btn="gantt"
              className={graphMode === 'gantt' ? 'dsh-taskm-mode-btn is-active' : 'dsh-taskm-mode-btn'}
              onClick={() => switchGraphMode('gantt')}
            >{t('graphModeGantt')}</button>
          </div>
          {isAutoGraph ? <span className="dsh-taskm-pill" data-auto-graph-badge="">{t('graphAutoTag')}</span> : null}
          <span className="dsh-taskm-legend">
            <span className="dsh-taskm-legend-dot" data-kind="dev" />
            <span>{t('graphLegendDev')}</span>
          </span>
          <span className="dsh-taskm-legend">
            <span className="dsh-taskm-legend-dot" data-kind="testing" />
            <span>{t('graphLegendTest')}</span>
          </span>
          <span className="dsh-taskm-legend">
            <span className="dsh-taskm-legend-dot" data-kind="accepting" />
            <span>{t('graphLegendAccepting')}</span>
          </span>
          <span className="dsh-taskm-legend">
            <span className="dsh-taskm-legend-dot" data-kind="rework" />
            <span>{t('graphLegendRework')}</span>
          </span>
        </div>
        <div className="dsh-taskm-top-actions">
          {isAutoGraph ? (
            <button type="button" data-ai-refine-graph="" className="dsh-taskm-btn" disabled={busy !== null} onClick={() => { void handleAutoGenerateGraph() }}>
              {t('graphAiRefineBtn')}
            </button>
          ) : null}
          {pendingReviewCount > 0 ? (
            <span className="dsh-taskm-pill is-warn" data-structure-review-pending={pendingReviewCount}>
              {t('structureReviewPendingCount').replace('{count}', String(pendingReviewCount))}
            </span>
          ) : null}
          <button type="button" data-structure-review="" className="dsh-taskm-btn" disabled={busy !== null} onClick={() => { void handleStructureReview() }}>
            {t('structureReviewBtn')}
          </button>
          <button type="button" data-request-refactor="" className="dsh-taskm-btn dsh-taskm-btn-primary" disabled={busy !== null} onClick={() => setRefactorOpen(true)}>
            {t('requestRefactor')}
          </button>
        </div>
      </div>

      {lastReview ? (
        <div className="dsh-taskm-banner is-notice" data-structure-review-summary="" role="status">
          <span className="dsh-taskm-pill">{t('structureReviewLast')}</span>
          <span className="dsh-taskm-banner-text" title={lastReview.summary}>{truncate(lastReview.summary, 120)}</span>
          {lastReview.clearedReviewCount ? (
            <span className="dsh-taskm-pill">{t('structureReviewCleared').replace('{count}', String(lastReview.clearedReviewCount))}</span>
          ) : null}
        </div>
      ) : null}

      {err ? <div className="dsh-taskm-banner is-error" role="alert">{err}</div> : null}
      {notice ? (
        <div className="dsh-taskm-banner is-notice" role="status">
          <span className="dsh-taskm-banner-text">{notice.text}</span>
          {notice.managerSessionId ? (
            <button type="button" className="dsh-taskm-btn" onClick={() => onOpenSession(notice.managerSessionId!)}>{t('openProject')}</button>
          ) : null}
          <button type="button" className="dsh-taskm-btn" onClick={() => setNotice(null)}>{t('close')}</button>
        </div>
      ) : null}

      <section className="dsh-taskm-graph-stage" aria-label={t('viewGraph')}>
        {!layout || !metro || (layout.goals.length === 0 && layout.gates.length === 0) ? (
          <div className="dsh-taskm-graph-empty">
            <h3 className="dsh-taskm-section-title">{t('graphEmptyTitle')}</h3>
            <p className="dsh-taskm-hint-inline">{t('graphEmptyDesc')}</p>
          </div>
        ) : graphMode === 'metro' ? (
          <div className="dsh-taskm-svg-scroll">
            <svg className="dsh-taskm-dag-svg dsh-taskm-metro-svg" width={metro.width} height={metro.height} viewBox={`0 0 ${metro.width} ${metro.height}`}>
              <defs>
                <marker id="tm-arrow-rework" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
                  <path d="M 0 1 L 10 5 L 0 9 z" className="dsh-taskm-arrow-rework" />
                </marker>
              </defs>

              {metro.trackYs.map((ty, idx) => (
                <g key={`track-${idx}`} className="dsh-taskm-metro-guide" aria-hidden="true">
                  <line x1={38 * graphScale} y1={ty} x2={metro.width - 24 * graphScale} y2={ty} className="dsh-taskm-metro-guide-line" />
                  <text x={14 * graphScale} y={ty + 4 * graphScale} className="dsh-taskm-metro-track-lbl" data-rail-lane={idx % 4}>{`L${idx + 1}`}</text>
                </g>
              ))}

              {metro.edges.map((e) => {
                const dimmed = connectedNodes !== null && !(e.fromId === hoveredNodeId || e.toId === hoveredNodeId)
                const isFlow = e.kind === 'active' || e.kind === 'testing' || e.kind === 'accepting'
                return (
                  <g key={e.id} className={dimmed ? 'dsh-taskm-metro-edge-wrap is-dimmed' : 'dsh-taskm-metro-edge-wrap'}>
                    <path
                      d={e.pathD}
                      className={e.kind === 'rework' ? 'dsh-taskm-edge dsh-taskm-metro-rework' : 'dsh-taskm-edge dsh-taskm-metro-rail'}
                      data-edge-kind={e.kind}
                      data-rail-lane={e.railLane}
                      fill="none"
                      markerEnd={e.kind === 'rework' ? 'url(#tm-arrow-rework)' : undefined}
                    />
                    {isFlow ? <path d={e.pathD} className="dsh-taskm-metro-flow" data-flow-kind={e.kind} fill="none" /> : null}
                    {e.kind === 'rework' && e.labelX !== undefined && e.labelY !== undefined ? (
                      <g transform={`translate(${e.labelX}, ${e.labelY})`}>
                        <rect x={-42 * graphScale} y={-9 * graphScale} width={84 * graphScale} height={18 * graphScale} rx={9 * graphScale} className="dsh-taskm-pill-bg" data-pill-kind="rework" />
                        <text className="dsh-taskm-pill-txt" textAnchor="middle" dominantBaseline="central">{`◀ ${t('pillRework')} #${e.round ?? 1}`}</text>
                      </g>
                    ) : null}
                  </g>
                )
              })}

              {layout.goals.map((g) => {
                const pos = metro.goalPos.get(g.goal.id) ?? { x: g.x, y: g.y, track: 0 }
                const dashOffset = circum * (1 - g.progressPct / 100)
                const isLive = g.runningCount > 0
                const isTesting = g.activePhase === 'testing'
                const pulseKind = isTesting ? 'testing' : 'dev'
                const dimmed = connectedNodes !== null && !connectedNodes.has(g.goal.id)
                const centerText = isLive
                  ? (g.timeline && g.timeline.total > 0 ? `${g.timeline.done}/${g.timeline.total}` : g.progressPct > 0 ? `${g.progressPct}%` : isTesting ? t('pillTest') : t('pillDev'))
                  : (g.status === 'accepted' ? '✓' : g.status === 'failed' ? '!' : g.status === 'paused' ? '‖' : `${g.doneCount}/${g.totalCount}`)
                const goalPill = g.hasTestCircuitBreak
                  ? { kind: 'breaker', text: t('pillBreaker') }
                  : isLive && isTesting
                    ? { kind: 'testing', text: g.testRound > 0 ? `${t('pillTest')} #${g.testRound}` : t('pillTest') }
                    : isLive && g.activePhase === 'dev' && (g.testRound > 0 || g.status === 'rejected')
                      ? { kind: 'rework', text: g.testRound > 0 ? `${t('pillRework')} #${g.testRound}` : t('pillRework') }
                      : isLive && g.activePhase === 'dev'
                        ? { kind: 'dev', text: t('pillDev') }
                        : null
                const devDotState = isLive && g.activePhase === 'dev'
                  ? 'dev'
                  : isTesting || g.activePhase === 'done' || (g.totalCount > 0 && g.doneCount === g.totalCount)
                    ? 'done'
                    : g.status === 'failed' || g.status === 'rejected'
                      ? 'failed'
                      : g.status === 'paused' || g.status === 'waiting'
                        ? 'paused'
                        : 'idle'
                const testDotState = isLive && isTesting
                  ? 'testing'
                  : g.status === 'accepted' || g.status === 'awaiting-acceptance'
                    ? 'done'
                    : g.hasTestCircuitBreak
                      ? 'failed'
                      : isTesting && (g.status === 'paused' || g.status === 'waiting')
                        ? 'paused'
                        : 'idle'
                const subParts: string[] = [goalStatusLabel(t, g.status)]
                if (isLive && g.timeline?.currentStep) subParts[0] = g.timeline.currentStep
                else if (isTesting && g.primaryTestModel) subParts.push(shortModelName(g.primaryTestModel))
                else if (g.primaryModel) subParts.push(shortModelName(g.primaryModel))
                else if (g.goal.batch) subParts.push(g.goal.batch)
                const liveSubText = subParts.join(' · ')
                return (
                  <g
                    key={g.goal.id}
                    className={dimmed ? 'dsh-taskm-node-goal is-dimmed' : 'dsh-taskm-node-goal'}
                    data-goal-circle={g.goal.id}
                    data-goal-status={g.status}
                    data-goal-phase={g.activePhase}
                    transform={`translate(${pos.x}, ${pos.y})`}
                    role="button"
                    tabIndex={0}
                    aria-label={`${g.goal.title} (${goalStatusLabel(t, g.status)})`}
                    onMouseEnter={() => setHoveredNodeId(g.goal.id)}
                    onMouseLeave={() => setHoveredNodeId(null)}
                    onClick={() => setActiveGoalId(g.goal.id)}
                    onKeyDown={(ev) => { if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); setActiveGoalId(g.goal.id) } }}
                  >
                    <title>{`${g.goal.title} — ${g.stageText}`}</title>
                    {isLive ? <circle r={goalR + 10 * graphScale} className="dsh-taskm-node-pulse" data-pulse-kind={pulseKind} fill="none" /> : null}
                    <circle r={goalR + 4 * graphScale} className="dsh-taskm-node-track" fill="none" />
                    {g.progressPct > 0 ? (
                      <circle
                        r={goalR + 4 * graphScale}
                        className="dsh-taskm-node-arc"
                        data-arc-phase={isTesting ? 'testing' : 'dev'}
                        fill="none"
                        strokeDasharray={circum}
                        strokeDashoffset={dashOffset}
                        transform="rotate(-90)"
                      />
                    ) : isLive ? (
                      <circle
                        r={goalR + 4 * graphScale}
                        className="dsh-taskm-node-spinner"
                        data-spinner-kind={pulseKind}
                        fill="none"
                        strokeDasharray="36 140"
                      />
                    ) : null}
                    <circle r={goalR} className="dsh-taskm-node-body" />
                    <text className="dsh-taskm-node-metric" textAnchor="middle" dominantBaseline="central">{centerText}</text>
                    {goalPill ? (
                      <g transform={`translate(0, ${-goalR - 17 * graphScale})`} data-goal-pill={goalPill.kind}>
                        <rect x={-34 * graphScale} y={-10 * graphScale} width={68 * graphScale} height={19 * graphScale} rx={9 * graphScale} className="dsh-taskm-pill-bg" data-pill-kind={goalPill.kind} />
                        <text className="dsh-taskm-pill-txt" textAnchor="middle" dominantBaseline="central">{goalPill.text}</text>
                      </g>
                    ) : null}
                    <g transform={`translate(0, ${goalR + 10 * graphScale})`} className="dsh-taskm-metro-plaque">
                      <rect x={-90 * graphScale} y="0" width={180 * graphScale} height={52 * graphScale} rx={9 * graphScale} className="dsh-taskm-plaque-box" />
                      <text className="dsh-taskm-node-label" x="0" y={17 * graphScale} textAnchor="middle">{truncate(g.goal.title, 15)}</text>
                      <g transform={`translate(${-76 * graphScale}, ${36 * graphScale})`} aria-hidden="true">
                        <circle cx="0" cy="0" r={3 * graphScale} className="dsh-taskm-pipe-dot" data-dot-state={devDotState} />
                        <line x1={5 * graphScale} y1="0" x2={13 * graphScale} y2="0" className="dsh-taskm-pipe-line" />
                        <circle cx={18 * graphScale} cy="0" r={3 * graphScale} className="dsh-taskm-pipe-dot" data-dot-state={testDotState} />
                      </g>
                      <text className="dsh-taskm-node-sub" data-live={isLive ? 'true' : undefined} x={12 * graphScale} y={39 * graphScale} textAnchor="middle">{truncate(liveSubText, 16)}</text>
                    </g>
                  </g>
                )
              })}

              {layout.gates.map((gt) => {
                const pos = metro.gatePos.get(gt.gate.id) ?? { x: gt.x, y: gt.y, track: 0 }
                const allAccepted = gt.totalGoals > 0 && gt.acceptedGoalIds.length === gt.totalGoals
                const gateState = gateVisualState(gt)
                const isAccepting = gateState === 'accepting'
                const isGuideReady = gateState === 'ready-human'
                const dimmed = connectedNodes !== null && !connectedNodes.has(gt.gate.id)
                const gateDashOffset = gateCircum * (1 - gt.acceptanceProgressPct / 100)
                const gatePill = gateState === 'accepting'
                  ? { kind: 'accepting', text: gateStateBadgeLabel(gt, gateState), width: 74 }
                  : gateState === 'ready-human'
                    ? { kind: 'ready-human', text: t('pillGuideReady'), width: 74 }
                    : gateState === 'blocked'
                      ? { kind: 'blocked', text: t('pillAccBlocked'), width: 72 }
                      : gateState === 'rejected'
                        ? { kind: 'rejected', text: gateStateBadgeLabel(gt, gateState), width: 76 }
                        : gt.readyGoalIds.length > 0 && !allAccepted
                          ? { kind: 'ready', text: `${t('gateReadyPrefix')} ${gt.readyGoalIds.length}`, width: 68 }
                          : null
                const gateCenter = isAccepting
                  ? (gt.acceptanceTimeline && gt.acceptanceTimeline.total > 0 ? `${gt.acceptanceTimeline.done}/${gt.acceptanceTimeline.total}` : t('pillAccepting'))
                  : allAccepted ? '✓' : gateState === 'rejected' ? '!' : `${gt.acceptedGoalIds.length + gt.readyGoalIds.length}/${gt.totalGoals}`
                const gateSub1 = isAccepting
                  ? (gt.acceptanceTimeline?.currentStep ?? (gt.acceptanceModel ? shortModelName(gt.acceptanceModel) : t('accStateRunning')))
                  : isGuideReady
                    ? t('pillGuideReady')
                    : gateState === 'blocked'
                      ? t('pillAccBlocked')
                      : gateState === 'rejected'
                        ? t('pillAccRejected')
                        : (gt.gate.blocking ? t('gateHard') : t('gateSoft'))
                return (
                  <g
                    key={gt.gate.id}
                    className={dimmed ? 'dsh-taskm-node-gate is-dimmed' : 'dsh-taskm-node-gate'}
                    data-gate-circle={gt.gate.id}
                    data-gate-state={gateState}
                    data-acceptance-state={gt.acceptanceState}
                    data-gate-ready={gt.readyGoalIds.length}
                    data-gate-blocking={gt.gate.blocking ? 'true' : 'false'}
                    transform={`translate(${pos.x}, ${pos.y})`}
                    role="button"
                    tabIndex={0}
                    aria-label={`${gt.gate.title} (${gateStateBadgeLabel(gt, gateState)})`}
                    onMouseEnter={() => setHoveredNodeId(gt.gate.id)}
                    onMouseLeave={() => setHoveredNodeId(null)}
                    onClick={() => { setActiveGateId(gt.gate.id); setRejectTargetGoal(null) }}
                    onKeyDown={(ev) => { if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); setActiveGateId(gt.gate.id); setRejectTargetGoal(null) } }}
                  >
                    <title>{`${gt.gate.title} (${gt.gate.blocking ? t('gateHard') : t('gateSoft')}) — ${gt.acceptanceStageText}`}</title>
                    {isAccepting ? <circle r={gateHalf + 13 * graphScale} className="dsh-taskm-node-pulse" data-pulse-kind="accepting" fill="none" /> : null}
                    {isAccepting && gt.acceptanceProgressPct > 0 ? (
                      <circle
                        r={gateHalf + 8 * graphScale}
                        className="dsh-taskm-node-arc"
                        data-arc-phase="accepting"
                        fill="none"
                        strokeDasharray={gateCircum}
                        strokeDashoffset={gateDashOffset}
                        transform="rotate(-90)"
                      />
                    ) : isAccepting ? (
                      <circle
                        r={gateHalf + 8 * graphScale}
                        className="dsh-taskm-node-spinner"
                        data-spinner-kind="accepting"
                        fill="none"
                        strokeDasharray="36 140"
                      />
                    ) : null}
                    <rect
                      x={-gateHalf}
                      y={-gateHalf}
                      width={gateHalf * 2}
                      height={gateHalf * 2}
                      rx="6"
                      transform="rotate(45)"
                      className="dsh-taskm-gate-outer"
                      strokeDasharray={gt.gate.blocking ? undefined : '5 3'}
                    />
                    <text className="dsh-taskm-node-metric" textAnchor="middle" dominantBaseline="central">{gateCenter}</text>
                    {gatePill ? (
                      <g transform={`translate(0, ${-gateHalf - 20 * graphScale})`} data-gate-pill={gatePill.kind}>
                        <rect x={-gatePill.width * graphScale / 2} y={-10 * graphScale} width={gatePill.width * graphScale} height={19 * graphScale} rx={9 * graphScale} className="dsh-taskm-pill-bg" data-pill-kind={gatePill.kind} />
                        <text className="dsh-taskm-pill-txt" textAnchor="middle" dominantBaseline="central">{gatePill.text}</text>
                      </g>
                    ) : null}
                    <g transform={`translate(0, ${gateHalf + 14 * graphScale})`} className="dsh-taskm-metro-plaque">
                      <rect x={-84 * graphScale} y="0" width={168 * graphScale} height={46 * graphScale} rx={8 * graphScale} className="dsh-taskm-plaque-box is-gate" />
                      <text className="dsh-taskm-node-label" x="0" y={17 * graphScale} textAnchor="middle">{truncate(gt.gate.title, 14)}</text>
                      <text className="dsh-taskm-node-sub" data-live={isAccepting ? 'true' : undefined} x="0" y={35 * graphScale} textAnchor="middle">{truncate(gateSub1, 17)}</text>
                    </g>
                  </g>
                )
              })}
            </svg>
          </div>
        ) : gantt ? (
          <div className="dsh-taskm-gantt" data-gantt-view="">
            <div className="dsh-taskm-gantt-scroll">
              <div className="dsh-taskm-gantt-grid">
                <div className="dsh-taskm-gantt-head">
                  <div className="dsh-taskm-gantt-head-left">
                    <span>{t('ganttTreeCol')}</span>
                    <div className="dsh-taskm-gantt-head-acts">
                      <button
                        type="button"
                        data-gantt-expand-all=""
                        className="dsh-taskm-btn dsh-taskm-btn-xs"
                        onClick={() => {
                          const next: Record<string, boolean> = {}
                          for (const g of layout.goals) next[g.goal.id] = true
                          setGanttExpanded(next)
                        }}
                      >{t('ganttExpandAll')}</button>
                      <button
                        type="button"
                        data-gantt-collapse-all=""
                        className="dsh-taskm-btn dsh-taskm-btn-xs"
                        onClick={() => {
                          const next: Record<string, boolean> = {}
                          for (const g of layout.goals) next[g.goal.id] = false
                          setGanttExpanded(next)
                        }}
                      >{t('ganttCollapseAll')}</button>
                    </div>
                  </div>
                  <div className="dsh-taskm-gantt-head-cols" style={{ gridTemplateColumns: `repeat(${gantt.columns.length}, minmax(0, 1fr))` }}>
                    {gantt.columns.map((c) => (
                      <div key={c.index} className={c.isFinal ? 'dsh-taskm-gantt-head-col is-final' : 'dsh-taskm-gantt-head-col'}>{c.label}</div>
                    ))}
                  </div>
                </div>
                <div className="dsh-taskm-gantt-rows">
                  <svg
                    className="dsh-taskm-gantt-svg"
                    viewBox={`0 0 1000 ${gantt.totalHeight}`}
                    preserveAspectRatio="none"
                    style={{ height: `${gantt.totalHeight}px` }}
                    aria-hidden="true"
                  >
                    {gantt.connectors.map((cn) => (
                      <path
                        key={cn.id}
                        d={cn.pathD}
                        className={cn.kind === 'rework' ? 'dsh-taskm-gantt-edge is-rework' : 'dsh-taskm-gantt-edge'}
                        data-edge-kind={cn.kind === 'rework' ? 'rework' : 'normal'}
                        fill="none"
                        vectorEffect="non-scaling-stroke"
                      />
                    ))}
                  </svg>
                  {gantt.rows.map((row) => {
                    if (row.kind === 'goal') {
                      const g = row.goal
                      const isLive = g.runningCount > 0
                      const isTesting = g.activePhase === 'testing'
                      const devW = g.status === 'draft' || g.status === 'blocked' ? 0 : Math.max(28, Math.min(54, Math.round(g.progressPct * 0.54)))
                      const testW = isTesting || g.status === 'paused' ? 28 : (g.doneCount === g.totalCount && g.totalCount > 0 ? 24 : 0)
                      const accW = g.status === 'accepted' || g.status === 'rejected' ? 22 : 0
                      const remW = Math.max(0, 100 - devW - testW - accW)
                      return (
                        <div
                          key={`gg-${g.goal.id}`}
                          className="dsh-taskm-gantt-row is-goal"
                          data-gantt-goal={g.goal.id}
                          data-goal-circle={g.goal.id}
                          data-goal-status={g.status}
                          data-goal-phase={g.activePhase}
                          style={{ height: `${ganttRowH}px` }}
                          onClick={() => setActiveGoalId(g.goal.id)}
                        >
                          <div className="dsh-taskm-gantt-left">
                            <button
                              type="button"
                              className="dsh-taskm-gantt-toggle"
                              data-gantt-toggle={g.goal.id}
                              aria-expanded={row.expanded}
                              onClick={(ev) => {
                                ev.stopPropagation()
                                setGanttExpanded((prev) => ({ ...prev, [g.goal.id]: !row.expanded }))
                              }}
                            >{row.expanded ? '▾' : '▸'}</button>
                            {g.goal.batch ? <span className="dsh-taskm-pill">{g.goal.batch}</span> : null}
                            <span className="dsh-taskm-gantt-name" title={g.goal.title}>{g.goal.title}</span>
                            <span className="dsh-taskm-goal-badge" data-goal-status={g.status} data-goal-phase={isLive && isTesting ? 'testing' : undefined}>
                              {isLive && isTesting ? `${t('phaseTesting')}${g.testRound > 0 ? ` #${g.testRound}` : ''}` : goalStatusLabel(t, g.status)}
                            </span>
                          </div>
                          <div className="dsh-taskm-gantt-track">
                            <div className="dsh-taskm-gantt-guides" style={{ gridTemplateColumns: `repeat(${gantt.columns.length}, minmax(0, 1fr))` }}>
                              {gantt.columns.map((c) => <div key={c.index} className="dsh-taskm-gantt-guide" />)}
                            </div>
                            {gantt.gateLines.map((gl) => (
                              <div key={gl.id} className={`dsh-taskm-gantt-vline${gl.blocking ? ' is-hard' : ''}${gl.rejected ? ' is-rejected' : ''}`} style={{ left: `${gl.xPct.toFixed(2)}%` }} />
                            ))}
                            <div className="dsh-taskm-gantt-bar" style={{ left: `${row.leftPct.toFixed(2)}%`, width: `${row.widthPct.toFixed(2)}%` }} title={g.stageText}>
                              {devW > 0 ? <span className="dsh-taskm-gantt-seg is-dev" style={{ width: `${devW}%` }}>{`${t('pillDev')} ${g.doneCount}/${g.totalCount}`}</span> : null}
                              {testW > 0 ? <span className="dsh-taskm-gantt-seg is-test" style={{ width: `${testW}%` }}>{`${t('pillTest')}${g.testRound > 0 ? ` #${g.testRound}` : ''}`}</span> : null}
                              {g.status === 'accepted' ? <span className="dsh-taskm-gantt-seg is-done" style={{ width: `${accW}%` }}>{`✓`}</span> : null}
                              {g.status === 'rejected' ? <span className="dsh-taskm-gantt-seg is-rework" style={{ width: `${accW}%` }}>{`↩ ${t('pillRework')}`}</span> : null}
                              {remW > 0 ? <span className="dsh-taskm-gantt-seg is-idle" style={{ width: `${remW}%` }}>{devW === 0 ? goalStatusLabel(t, g.status) : ''}</span> : null}
                            </div>
                          </div>
                        </div>
                      )
                    }
                    if (row.kind === 'task') {
                      const task = row.task
                      const tl = task.phase === 'testing' && task.testSessionId ? timeline[task.testSessionId] : (task.execSessionId ? timeline[task.execSessionId] : undefined)
                      const segKind = task.status === 'done' ? 'is-done' : (task.status === 'paused' || task.status === 'failed' ? 'is-rework' : (task.phase === 'testing' ? 'is-test' : (task.status === 'running' ? 'is-dev' : 'is-idle')))
                      const taskBarText = tl?.currentStep ?? (task.status === 'done' ? `✓ ${statusLabel(t, task.status)}` : (task.phase === 'testing' ? `${t('phaseTesting')}${task.testRound ? ` #${task.testRound}` : ''}` : statusLabel(t, task.status)))
                      return (
                        <div
                          key={`gt-${task.id}`}
                          className="dsh-taskm-gantt-row is-task"
                          data-gantt-task={task.id}
                          style={{ height: `${ganttRowH}px` }}
                          onClick={() => onSelectTask(task.id)}
                        >
                          <div className="dsh-taskm-gantt-left is-child">
                            <span className="dsh-taskm-gantt-dot" data-status={task.phase === 'testing' && task.status === 'running' ? 'testing' : task.status} />
                            <span className="dsh-taskm-gantt-name" title={task.title}>{task.title}</span>
                            {task.model ? <span className="dsh-taskm-pill" title={task.model}>{shortModelName(task.model)}</span> : null}
                            {task.testSessionId && task.phase === 'testing' ? (
                              <button type="button" className="dsh-taskm-btn dsh-taskm-btn-xs" onClick={(ev) => { ev.stopPropagation(); onOpenSession(task.testSessionId!) }}>{t('openTest')}</button>
                            ) : task.execSessionId ? (
                              <button type="button" className="dsh-taskm-btn dsh-taskm-btn-xs" onClick={(ev) => { ev.stopPropagation(); onOpenSession(task.execSessionId!) }}>{t('openExec')}</button>
                            ) : null}
                          </div>
                          <div className="dsh-taskm-gantt-track">
                            <div className="dsh-taskm-gantt-guides" style={{ gridTemplateColumns: `repeat(${gantt.columns.length}, minmax(0, 1fr))` }}>
                              {gantt.columns.map((c) => <div key={c.index} className="dsh-taskm-gantt-guide" />)}
                            </div>
                            {gantt.gateLines.map((gl) => (
                              <div key={gl.id} className={`dsh-taskm-gantt-vline${gl.blocking ? ' is-hard' : ''}${gl.rejected ? ' is-rejected' : ''}`} style={{ left: `${gl.xPct.toFixed(2)}%` }} />
                            ))}
                            <div className="dsh-taskm-gantt-bar is-task" style={{ left: `${row.leftPct.toFixed(2)}%`, width: `${row.widthPct.toFixed(2)}%` }} title={taskBarText}>
                              <span className={`dsh-taskm-gantt-seg ${segKind}`} style={{ width: '100%' }}>{truncate(taskBarText, 24)}</span>
                            </div>
                          </div>
                        </div>
                      )
                    }
                    const gt = row.gate
                    const gState = gateVisualState(gt)
                    return (
                      <div
                        key={`gm-${gt.gate.id}`}
                        className="dsh-taskm-gantt-row is-gate"
                        data-gantt-gate={gt.gate.id}
                        data-gate-circle={gt.gate.id}
                        data-gate-state={gState}
                        data-acceptance-state={gt.acceptanceState}
                        data-gate-ready={gt.readyGoalIds.length}
                        style={{ height: `${ganttRowH}px` }}
                        onClick={() => { setActiveGateId(gt.gate.id); setRejectTargetGoal(null) }}
                      >
                        <div className="dsh-taskm-gantt-left">
                          <span className="dsh-taskm-pill" data-gate-kind={gt.gate.blocking ? 'hard' : 'soft'}>{gt.gate.blocking ? t('gateHard') : t('gateSoft')}</span>
                          <span className="dsh-taskm-gantt-name" title={gt.gate.title}>{gt.gate.title}</span>
                          <span className="dsh-taskm-goal-badge" data-gate-state={gState}>{gateStateBadgeLabel(gt, gState)}</span>
                          {gt.acceptanceSessionId ? (
                            <button type="button" className="dsh-taskm-btn dsh-taskm-btn-xs" onClick={(ev) => { ev.stopPropagation(); onOpenSession(gt.acceptanceSessionId!) }}>{t('openAcceptance')}</button>
                          ) : null}
                        </div>
                        <div className="dsh-taskm-gantt-track">
                          <div className="dsh-taskm-gantt-guides" style={{ gridTemplateColumns: `repeat(${gantt.columns.length}, minmax(0, 1fr))` }}>
                            {gantt.columns.map((c) => <div key={c.index} className="dsh-taskm-gantt-guide" />)}
                          </div>
                          {gantt.gateLines.map((gl) => (
                            <div key={gl.id} className={`dsh-taskm-gantt-vline${gl.blocking ? ' is-hard' : ''}${gl.rejected ? ' is-rejected' : ''}`} style={{ left: `${gl.xPct.toFixed(2)}%` }} />
                          ))}
                          <div className="dsh-taskm-gantt-milestone" style={{ left: `${row.xPct.toFixed(2)}%` }} title={gt.acceptanceStageText}>
                            <span className={`dsh-taskm-gantt-diamond${gt.gate.blocking ? ' is-hard' : ''}`} data-gate-state={gState} />
                            <span className="dsh-taskm-gantt-milestone-lbl">{truncate(gt.acceptanceStageText, 24)}</span>
                          </div>
                        </div>
                      </div>
                    )
                  })}
                </div>
              </div>
            </div>
          </div>
        ) : null}
      </section>
      {graphMode === 'metro' ? (
      <section className="dsh-taskm-chart-panel" data-progress-chart="" aria-label={t('progressChartTitle')}>
        <div className="dsh-taskm-chart-head">
          <h3 className="dsh-taskm-section-title">{t('progressChartTitle')}</h3>
          {layout && layout.summary.total > 0 ? (
            <div className="dsh-taskm-chart-stats">
              <span className="dsh-taskm-pill" data-stat="accepted">{`${t('summaryAccepted')} ${layout.summary.accepted}`}</span>
              <span className="dsh-taskm-pill" data-stat="await">{`${t('summaryAwait')} ${layout.summary.awaitingAcceptance}`}</span>
              <span className="dsh-taskm-pill" data-stat="running">{`${t('summaryRunning')} ${layout.summary.running}`}</span>
              <span className="dsh-taskm-pill" data-stat="blocked">{`${t('summaryBlocked')} ${layout.summary.blockedOrPaused}`}</span>
              <span className="dsh-taskm-pill" data-stat="pending">{`${t('summaryPending')} ${layout.summary.pending}`}</span>
            </div>
          ) : null}
        </div>

        {layout && layout.summary.total > 0 ? (
          <div className="dsh-taskm-stacked-bar" aria-hidden="true">
            {layout.summary.accepted > 0 ? <div className="dsh-taskm-seg" data-seg="accepted" style={{ flex: layout.summary.accepted }} /> : null}
            {layout.summary.awaitingAcceptance > 0 ? <div className="dsh-taskm-seg" data-seg="await" style={{ flex: layout.summary.awaitingAcceptance }} /> : null}
            {layout.summary.running > 0 ? <div className="dsh-taskm-seg" data-seg="running" style={{ flex: layout.summary.running }} /> : null}
            {layout.summary.blockedOrPaused > 0 ? <div className="dsh-taskm-seg" data-seg="blocked" style={{ flex: layout.summary.blockedOrPaused }} /> : null}
            {layout.summary.pending > 0 ? <div className="dsh-taskm-seg" data-seg="pending" style={{ flex: layout.summary.pending }} /> : null}
          </div>
        ) : null}

        <div className="dsh-taskm-chart-rows">
          {layout && layout.goals.length > 0 ? (
            layout.goals.map((g) => {
              const isIndet = g.runningCount > 0 && g.progressPct === 0
              const phaseTag = g.activePhase === 'testing'
                ? `${t('phaseTesting')}${g.testRound > 0 ? ` #${g.testRound}` : ''}`
                : g.runningCount > 0 && g.activePhase === 'dev'
                  ? (g.testRound > 0 || g.status === 'rejected' ? `${t('pillRework')}${g.testRound > 0 ? ` #${g.testRound}` : ''}` : t('phaseDev'))
                  : null
              return (
                <div key={g.goal.id} className="dsh-taskm-chart-row" data-chart-goal={g.goal.id} data-goal-phase={g.activePhase}>
                  <div className="dsh-taskm-chart-name">
                    <button type="button" className="dsh-taskm-link-btn" onClick={() => setActiveGoalId(g.goal.id)}>{g.goal.title}</button>
                    <div className="dsh-taskm-meta-row">
                      {g.goal.batch ? <span className="dsh-taskm-pill">{g.goal.batch}</span> : null}
                      {phaseTag ? <span className="dsh-taskm-pill" data-phase-pill={g.activePhase}>{phaseTag}</span> : null}
                      {g.primaryModel ? <span className="dsh-taskm-pill" title={g.primaryModel}>{shortModelName(g.primaryModel)}</span> : null}
                      {g.primaryTestModel ? <span className="dsh-taskm-pill" title={g.primaryTestModel}>{`→ ${shortModelName(g.primaryTestModel)}`}</span> : null}
                    </div>
                  </div>
                  <span className="dsh-taskm-goal-badge" data-goal-status={g.status === 'awaiting-acceptance' && !g.awaitingHumanAcceptance && g.linkedAcceptanceState === 'running' ? 'running' : g.status} data-goal-phase={g.activePhase}>
                    {phaseTag ?? (g.status === 'awaiting-acceptance' && !g.awaitingHumanAcceptance
                      ? (g.linkedAcceptanceState === 'running' ? t('accStateRunning') : g.linkedAcceptanceState === 'blocked' ? t('accStateBlocked') : t('gatePendingLabel'))
                      : goalStatusLabel(t, g.status))}
                  </span>
                  <div className="dsh-taskm-bar-wrap" role="progressbar" aria-valuenow={g.progressPct} aria-valuemin={0} aria-valuemax={100}>
                    <div className="dsh-taskm-bar-track"><div className={isIndet ? 'dsh-taskm-bar-fill is-indeterminate' : 'dsh-taskm-bar-fill'} data-goal-status={g.status} data-goal-phase={g.activePhase} style={isIndet ? undefined : { width: `${g.progressPct}%` }} /></div>
                    <span className="dsh-taskm-bar-pct">{isIndet ? '···' : `${g.progressPct}%`}</span>
                  </div>
                  <span className="dsh-taskm-chart-stage" title={g.stageText}>{g.stageText}</span>
                  <div className="dsh-taskm-chart-acts">
                    {g.primaryExecSessionId ? (
                      <button type="button" className={g.runningCount > 0 && g.activePhase === 'dev' ? 'dsh-taskm-btn dsh-taskm-btn-primary' : 'dsh-taskm-btn'} onClick={() => onOpenSession(g.primaryExecSessionId!)}>{t('openExec')}</button>
                    ) : g.status === 'empty' ? (
                      <button type="button" className="dsh-taskm-btn dsh-taskm-btn-primary" disabled={busy !== null} onClick={() => { void handleStartGoal(g.goal.id, `startg:${g.goal.id}`) }}>{t('wakeManagerForGoal')}</button>
                    ) : null}
                    {g.primaryTestSessionId ? (
                      <button type="button" data-open-test-session={g.goal.id} className={g.runningCount > 0 && g.activePhase === 'testing' ? 'dsh-taskm-btn dsh-taskm-btn-primary' : 'dsh-taskm-btn'} onClick={() => onOpenSession(g.primaryTestSessionId!)}>{t('openTest')}</button>
                    ) : null}
                    {g.status === 'paused' ? (
                      <button type="button" className="dsh-taskm-btn" disabled={busy !== null} onClick={() => { void runGraphAction({ action: 'resume', goalId: g.goal.id }, `resume:${g.goal.id}`) }}>{t('resumeTask')}</button>
                    ) : g.status !== 'accepted' && g.status !== 'awaiting-acceptance' ? (
                      <button type="button" className="dsh-taskm-btn" disabled={busy !== null} onClick={() => { void runGraphAction({ action: 'pause', goalId: g.goal.id }, `pause:${g.goal.id}`) }}>{t('pauseTask')}</button>
                    ) : null}
                  </div>
                </div>
              )
            })
          ) : projectTasks.length > 0 ? (
            projectTasks.map((task) => {
              const tl = task.execSessionId ? timeline[task.execSessionId] : undefined
              const pct = task.status === 'done' ? 100 : tl && tl.total > 0 ? Math.round((tl.done / tl.total) * 100) : task.status === 'running' ? 15 : 0
              const stage = tl && tl.total > 0
                ? (tl.currentStep ? `${tl.done}/${tl.total} · ${tl.currentStep}` : `${tl.done}/${tl.total} · ${tl.treeTitle}`)
                : statusLabel(t, task.status)
              return (
                <div key={task.id} className="dsh-taskm-chart-row" data-chart-task={task.id}>
                  <div className="dsh-taskm-chart-name">
                    <button type="button" className="dsh-taskm-link-btn" onClick={() => onSelectTask(task.id)}>{task.title}</button>
                    {task.model ? <span className="dsh-taskm-pill" title={task.model}>{shortModelName(task.model)}</span> : null}
                  </div>
                  <span className="dsh-taskm-badge" data-status={task.status}>{statusLabel(t, task.status)}</span>
                  <div className="dsh-taskm-bar-wrap" role="progressbar" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100}>
                    <div className="dsh-taskm-bar-track"><div className="dsh-taskm-bar-fill" data-goal-status={task.status === 'done' ? 'accepted' : task.status} style={{ width: `${pct}%` }} /></div>
                    <span className="dsh-taskm-bar-pct">{`${pct}%`}</span>
                  </div>
                  <span className="dsh-taskm-chart-stage" title={stage}>{stage}</span>
                  <div className="dsh-taskm-chart-acts">
                    {task.execSessionId ? (
                      <button type="button" className="dsh-taskm-btn" onClick={() => onOpenSession(task.execSessionId!)}>{t('openExec')}</button>
                    ) : null}
                  </div>
                </div>
              )
            })
          ) : (
            <div className="dsh-taskm-empty">{t('emptyTasks')}</div>
          )}
        </div>
        {visibleChartGates.length > 0 ? (
          <div className="dsh-taskm-chart-gates" data-chart-gates="">
            <h4 className="dsh-taskm-section-title dsh-taskm-chart-subhead">{t('chartGatesTitle')}</h4>
            <div className="dsh-taskm-chart-rows">
              {visibleChartGates.map((gt) => {
                const gState = gateVisualState(gt)
                const isAccIndet = gt.acceptanceState === 'running' && gt.acceptanceProgressPct === 0
                return (
                  <div key={gt.gate.id} className="dsh-taskm-chart-row" data-chart-gate={gt.gate.id} data-acceptance-state={gt.acceptanceState}>
                    <div className="dsh-taskm-chart-name">
                      <button type="button" className="dsh-taskm-link-btn" onClick={() => { setActiveGateId(gt.gate.id); setRejectTargetGoal(null) }}>{gt.gate.title}</button>
                      <div className="dsh-taskm-meta-row">
                        <span className="dsh-taskm-pill">{gt.gate.blocking ? t('gateHard') : t('gateSoft')}</span>
                        {gt.acceptanceModel ? <span className="dsh-taskm-pill" title={gt.acceptanceModel}>{shortModelName(gt.acceptanceModel)}</span> : null}
                      </div>
                    </div>
                    <span className="dsh-taskm-goal-badge" data-gate-state={gState}>{gateStateBadgeLabel(gt, gState)}</span>
                    <div className="dsh-taskm-bar-wrap" role="progressbar" aria-valuenow={gt.acceptanceProgressPct} aria-valuemin={0} aria-valuemax={100}>
                      <div className="dsh-taskm-bar-track"><div className={isAccIndet ? 'dsh-taskm-bar-fill is-indeterminate' : 'dsh-taskm-bar-fill'} data-gate-state={gState} style={isAccIndet ? undefined : { width: `${gt.acceptanceProgressPct}%` }} /></div>
                      <span className="dsh-taskm-bar-pct">{isAccIndet ? '···' : `${gt.acceptanceProgressPct}%`}</span>
                    </div>
                    <span className="dsh-taskm-chart-stage" title={gt.acceptanceStageText}>{gt.acceptanceStageText}</span>
                    <div className="dsh-taskm-chart-acts">
                      {gt.acceptanceSessionId ? (
                        <button type="button" data-open-acceptance-session={gt.gate.id} className={gt.acceptanceState === 'running' ? 'dsh-taskm-btn dsh-taskm-btn-primary' : 'dsh-taskm-btn'} onClick={() => onOpenSession(gt.acceptanceSessionId!)}>{t('openAcceptance')}</button>
                      ) : null}
                      <button type="button" className={gState === 'ready-human' ? 'dsh-taskm-btn dsh-taskm-btn-primary' : 'dsh-taskm-btn'} onClick={() => { setActiveGateId(gt.gate.id); setRejectTargetGoal(null) }}>{t('openManualGuide')}</button>
                    </div>
                  </div>
                )
              })}
            </div>
          </div>
        ) : null}
      </section>
      ) : null}

      {activeGoal ? (
        <div className="dsh-taskm-scrim" onClick={(e) => { if (e.target === e.currentTarget) setActiveGoalId(null) }}>
          <div className="dsh-taskm-dialog dsh-taskm-dialog-wide" role="dialog" aria-modal="true" data-goal-dialog={activeGoal.goal.id}>
            <div className="dsh-taskm-dialog-head">
              <div className="dsh-taskm-meta-row">
                <span className="dsh-taskm-goal-badge" data-goal-status={activeGoal.status}>{goalStatusLabel(t, activeGoal.status)}</span>
                <strong>{activeGoal.goal.title}</strong>
                {activeGoal.goal.batch ? <span className="dsh-taskm-pill">{activeGoal.goal.batch}</span> : null}
              </div>
              <button type="button" className="dsh-taskm-btn" onClick={() => setActiveGoalId(null)} aria-label={t('close')}>×</button>
            </div>
            <div className="dsh-taskm-dialog-body">
              {activeGoal.goal.description ? <p className="dsh-taskm-content">{activeGoal.goal.description}</p> : null}
              <div className="dsh-taskm-actions">
                {!activeGoal.goal.finalized ? (
                  <button type="button" data-goal-action="finalize" className="dsh-taskm-btn dsh-taskm-btn-primary" disabled={busy !== null} onClick={() => { void runGraphAction({ action: 'finalize', goalId: activeGoal.goal.id }, 'fin') }}>{t('finalizeGoal')}</button>
                ) : (
                  <button type="button" data-goal-action="unfinalize" className="dsh-taskm-btn" disabled={busy !== null} onClick={() => { void runGraphAction({ action: 'unfinalize', goalId: activeGoal.goal.id }, 'unfin') }}>{t('unfinalizeGoal')}</button>
                )}
                {activeGoal.status === 'ready' || activeGoal.status === 'draft' || activeGoal.status === 'empty' ? (
                  <button type="button" data-goal-action="start-goal" className="dsh-taskm-btn dsh-taskm-btn-primary" disabled={busy !== null} onClick={() => { void handleStartGoal(activeGoal.goal.id, 'startg') }}>{activeGoal.status === 'empty' ? t('wakeManagerForGoal') : t('startGoal')}</button>
                ) : null}
                {activeGoal.goal.paused ? (
                  <button type="button" data-goal-action="resume" className="dsh-taskm-btn dsh-taskm-btn-primary" disabled={busy !== null} onClick={() => { void runGraphAction({ action: 'resume', goalId: activeGoal.goal.id }, 'resg') }}>{t('resumeTask')}</button>
                ) : (
                  <button type="button" data-goal-action="pause" className="dsh-taskm-btn" disabled={busy !== null} onClick={() => { void runGraphAction({ action: 'pause', goalId: activeGoal.goal.id }, 'pauseg') }}>{t('pauseTask')}</button>
                )}
              </div>

              <h4 className="dsh-taskm-section-title">{`${t('goalTasksTitle')} (${activeGoal.tasks.length})`}</h4>
              {activeGoal.tasks.length === 0 ? (
                <div className="dsh-taskm-hint-inline">{t('goalNoTasks')}</div>
              ) : (
                activeGoal.tasks.map((task) => {
                  const activeSid = task.phase === 'testing' ? (task.testSessionId ?? task.execSessionId) : task.execSessionId
                  const tl = activeSid ? timeline[activeSid] : undefined
                  const openQ = openQuestions(task)
                  return (
                    <div key={task.id} className="dsh-taskm-q-card" data-goal-task={task.id}>
                      <div className="dsh-taskm-meta-row">
                        <span className="dsh-taskm-badge" data-status={task.status}>{statusLabel(t, task.status)}</span>
                        {task.phase === 'testing' ? <span className="dsh-taskm-pill" data-phase-pill="testing">{`${t('phaseTesting')}${(task.testRound ?? 0) > 0 ? ` #${task.testRound}` : ''}`}</span> : task.status === 'running' ? <span className="dsh-taskm-pill" data-phase-pill="dev">{t('phaseDev')}</span> : null}
                        <strong>{task.title}</strong>
                        {task.model ? <span className="dsh-taskm-pill" title={task.model}>{shortModelName(task.model)}</span> : null}
                        {task.testModel ? <span className="dsh-taskm-pill" title={task.testModel}>{`→ ${shortModelName(task.testModel)}`}</span> : null}
                        {tl && tl.total > 0 ? <span className="dsh-taskm-pill">{`${tl.done}/${tl.total}${tl.currentStep ? ` · ${tl.currentStep}` : ''}`}</span> : null}
                      </div>
                      <div className="dsh-taskm-actions">
                        {task.execSessionId ? (
                          <button type="button" className={task.phase !== 'testing' ? 'dsh-taskm-btn dsh-taskm-btn-primary' : 'dsh-taskm-btn'} onClick={() => onOpenSession(task.execSessionId!)}>{t('openExec')}</button>
                        ) : null}
                        {task.testSessionId ? (
                          <button type="button" className={task.phase === 'testing' ? 'dsh-taskm-btn dsh-taskm-btn-primary' : 'dsh-taskm-btn'} onClick={() => onOpenSession(task.testSessionId!)}>{t('openTest')}</button>
                        ) : null}
                        <button type="button" className="dsh-taskm-btn" onClick={() => { setActiveGoalId(null); onSelectTask(task.id) }}>{t('viewList')}</button>
                        {task.phase === 'testing' && (task.status === 'paused' || task.status === 'waiting') ? (
                          <button type="button" className="dsh-taskm-btn" disabled={busy !== null} onClick={() => { void handleTaskStatus(task.id, 'continue_test') }}>{t('continueTest')}</button>
                        ) : null}
                        {task.phase === 'testing' && task.status !== 'done' ? (
                          <button type="button" className="dsh-taskm-btn" disabled={busy !== null} onClick={() => { void handleTaskStatus(task.id, 'skip_test') }}>{t('skipTest')}</button>
                        ) : null}
                        {task.status === 'paused' ? (
                          <button type="button" className="dsh-taskm-btn" disabled={busy !== null} onClick={() => { void handleTaskStatus(task.id, 'resume') }}>{t('resumeTask')}</button>
                        ) : task.status === 'queued' || task.status === 'running' ? (
                          <button type="button" className="dsh-taskm-btn" disabled={busy !== null} onClick={() => { void handleTaskStatus(task.id, 'pause') }}>{t('pauseTask')}</button>
                        ) : null}
                      </div>
                      {openQ.map((q) => (
                        <div key={q.id} className="dsh-taskm-q-open" data-goal-question={q.id}>
                          <div className="dsh-taskm-meta-row">
                            {q.safety ? <span className="dsh-taskm-pill is-warn" data-goal-question-safety={q.safety}>{`${t('safetyGateLabel')}: ${q.safety}`}</span> : null}
                            {q.blocking || q.safety ? <span className="dsh-taskm-pill is-warn" data-goal-question-blocking="true">{t('pendingHumanTag')}</span> : null}
                          </div>
                          <div className="dsh-taskm-q-text">{renderMarkdown(q.text)}</div>
                          {q.recommendation ? (
                            <div className="dsh-taskm-q-rec">
                              <span className="dsh-taskm-q-label">{`${t('recommendation')}: `}</span>
                              {renderMarkdown(q.recommendation)}
                            </div>
                          ) : null}
                          <div className="dsh-taskm-q-reply">
                            {q.options?.filter((o) => o.label.trim()).map(({ label }, i) => (
                              <button type="button" className="dsh-taskm-btn" key={i} data-reply-option={label} disabled={busy !== null}
                                onClick={() => setReplyDrafts((prev) => ({ ...prev, [q.id]: label }))}>{label}</button>
                            ))}
                            <input className="dsh-taskm-input" aria-label={q.text} value={replyDrafts[q.id] ?? ''} placeholder={t('replyPlaceholder')} onChange={(e) => setReplyDrafts((prev) => ({ ...prev, [q.id]: e.target.value }))} />
                            <button type="button" className="dsh-taskm-btn dsh-taskm-btn-primary" disabled={busy !== null || !(replyDrafts[q.id] ?? '').trim()} onClick={() => { void handleAnswer(task.id, q.id, replyDrafts[q.id] ?? '') }}>{t('sendReply')}</button>
                            {q.recommendation ? (
                              <button type="button" className="dsh-taskm-btn" disabled={busy !== null} onClick={() => { void handleAnswer(task.id, q.id, q.recommendation!) }}>{t('acceptRec')}</button>
                            ) : null}
                          </div>
                        </div>
                      ))}
                    </div>
                  )
                })
              )}
            </div>
          </div>
        </div>
      ) : null}

      {activeGate ? (
        <div className="dsh-taskm-scrim" onClick={(e) => { if (e.target === e.currentTarget) { setActiveGateId(null); setRejectTargetGoal(null) } }}>
          <div className="dsh-taskm-dialog dsh-taskm-dialog-wide" role="dialog" aria-modal="true" data-gate-dialog={activeGate.gate.id}>
            <div className="dsh-taskm-dialog-head">
              <div className="dsh-taskm-meta-row">
                <strong>{activeGate.gate.title}</strong>
                <span className="dsh-taskm-pill">{activeGate.gate.blocking ? t('gateHard') : t('gateSoft')}</span>
                {activeGate.gate.safetySensitive ? (
                  <span className="dsh-taskm-pill is-warn" data-gate-dialog-safety-sensitive="true">{t('gateSafetySensitive')}</span>
                ) : null}
                {activeGate.gate.autoAccept === false ? (
                  <span className="dsh-taskm-pill" data-gate-dialog-auto-accept="off">{t('gateManualAccept')}</span>
                ) : null}
                {gateReviewWindowLabel(t, activeGate.gate) !== undefined ? (
                  <span className="dsh-taskm-pill is-await-accept" data-gate-dialog-review-window="">{gateReviewWindowLabel(t, activeGate.gate)}</span>
                ) : null}
                {activeGate.acceptanceState !== 'idle' ? (
                  <span className="dsh-taskm-pill" data-gate-dialog-acc-state={activeGate.acceptanceState}>{gateStateBadgeLabel(activeGate, gateVisualState(activeGate))}</span>
                ) : null}
                {activeGate.readyGoalIds.length > 0 ? (
                  <span className="dsh-taskm-pill is-warn">{`${t('gateReadyPrefix')} ${activeGate.readyGoalIds.length}/${activeGate.totalGoals}`}</span>
                ) : null}
              </div>
              <button type="button" className="dsh-taskm-btn" onClick={() => { setActiveGateId(null); setRejectTargetGoal(null) }} aria-label={t('close')}>×</button>
            </div>
            <div className="dsh-taskm-dialog-body">
              <div className="dsh-taskm-actions">
                {activeGate.readyGoalIds.length > 0 ? (
                  <button
                    type="button"
                    data-gate-accept-all=""
                    className="dsh-taskm-btn dsh-taskm-btn-primary"
                    disabled={busy !== null}
                    onClick={() => { void runGraphAction({ action: 'accept', gateId: activeGate.gate.id }, 'acc-all') }}
                  >
                    {`${t('acceptAllReady')} (${activeGate.readyGoalIds.length})`}
                  </button>
                ) : null}
                {activeGate.gate.acceptanceSessionId ? (
                  <button
                    type="button"
                    className="dsh-taskm-btn"
                    onClick={() => onOpenSession(activeGate.gate.acceptanceSessionId!)}
                  >
                    {t('openAcceptance')}
                  </button>
                ) : null}
                <button
                  type="button"
                  data-gate-rerun-acceptance=""
                  className="dsh-taskm-btn"
                  disabled={busy !== null}
                  onClick={() => { void runGraphAction({ action: 'rerun_acceptance', gateId: activeGate.gate.id }, 'rerun-acc') }}
                >
                  {t('rerunAcceptance')}
                </button>
                {(activeGate.gate.acceptanceState === 'running' || activeGate.gate.acceptanceState === 'blocked') ? (
                  <button
                    type="button"
                    data-gate-skip-acceptance=""
                    className="dsh-taskm-btn"
                    disabled={busy !== null}
                    onClick={() => { void runGraphAction({ action: 'skip_acceptance', gateId: activeGate.gate.id }, 'skip-acc') }}
                  >
                    {t('skipAcceptance')}
                  </button>
                ) : null}
              </div>
              {activeGate.gate.manualGuide ? (
                <div className="dsh-taskm-guide" data-gate-manual-guide="true">
                  <h4 className="dsh-taskm-section-title">{t('manualGuideTitle')}</h4>
                  <ManualGuideView guide={activeGate.gate.manualGuide} project={project} gateId={activeGate.gate.id} t={t} renderMarkdown={(md) => <div className="dsh-taskm-content">{md}</div>} />
                </div>
              ) : null}

              {(activeGate.gate.riskNotes?.length ?? 0) > 0 ? (
                <div className="dsh-taskm-section" data-gate-dialog-risk-notes="">
                  <h4 className="dsh-taskm-section-title">{t('gateRiskNotesTitle')}</h4>
                  <ul className="dsh-taskm-evidence">
                    {activeGate.gate.riskNotes!.map((note, idx) => <li key={idx}>{note}</li>)}
                  </ul>
                </div>
              ) : null}

              <h4 className="dsh-taskm-section-title">{t('gateGoalsTitle')}</h4>
              {activeGate.gate.goalIds.length === 0 ? (
                <div className="dsh-taskm-hint-inline">{t('gateNoGoals')}</div>
              ) : (
                activeGate.gate.goalIds.map((gid) => {
                  const g = goalById.get(gid)
                  const isReady = activeGate.readyGoalIds.includes(gid)
                  const isAccepted = activeGate.acceptedGoalIds.includes(gid)
                  const isRejected = activeGate.rejectedGoalIds.includes(gid)
                  const pillText = isAccepted ? t('gateAcceptedLabel') : isReady ? t('gateReadyLabel') : isRejected ? t('gateRejectedLabel') : t('gatePendingLabel')
                  const firstTask = g?.tasks[0]
                  const nextModel = firstTask ? nextEscalatedModel(firstTask, ladder) : ladder[1] ?? ladder[0]
                  const reportTask = g?.tasks.find((x) => x.report)
                  return (
                    <div key={gid} className="dsh-taskm-q-card" data-gate-goal-row={gid}>
                      <div className="dsh-taskm-meta-row">
                        <strong>{g?.goal.title ?? gid}</strong>
                        <span className="dsh-taskm-pill">{pillText}</span>
                        {isGateGoalAutoAccepted(activeGate.gate, gid) ? (
                          <span className="dsh-taskm-pill is-await-accept" data-gate-dialog-auto-accepted={gid}>{t('gateAutoAcceptedTag')}</span>
                        ) : null}
                        {g?.primaryModel ? <span className="dsh-taskm-pill" title={g.primaryModel}>{shortModelName(g.primaryModel)}</span> : null}
                      </div>
                      {reportTask?.report ? <div className="dsh-taskm-gate-report">{renderMarkdown(reportTask.report.text)}</div> : null}
                      <div className="dsh-taskm-actions">
                        {isReady ? (
                          <button
                            type="button"
                            data-gate-accept={gid}
                            className="dsh-taskm-btn dsh-taskm-btn-primary"
                            disabled={busy !== null}
                            onClick={() => { void runGraphAction({ action: 'accept', gateId: activeGate.gate.id, goalId: gid }, `acc:${gid}`) }}
                          >
                            {t('acceptGoal')}
                          </button>
                        ) : null}
                        {(isReady || isAccepted) ? (
                          <button
                            type="button"
                            data-gate-reject-toggle={gid}
                            className="dsh-taskm-btn dsh-taskm-btn-danger"
                            disabled={busy !== null}
                            onClick={() => setRejectTargetGoal((cur) => (cur === gid ? null : gid))}
                          >
                            {t('rejectGoal')}
                          </button>
                        ) : null}
                        {g?.primaryExecSessionId ? (
                          <button type="button" className="dsh-taskm-btn" onClick={() => onOpenSession(g.primaryExecSessionId!)}>{t('openExec')}</button>
                        ) : null}
                      </div>
                      {rejectTargetGoal === gid ? (
                        <div className="dsh-taskm-field">
                          {nextModel ? (
                            <span className="dsh-taskm-hint-inline">{`${t('nextModelHint')}：${nextModel}`}</span>
                          ) : null}
                          <textarea
                            className="dsh-taskm-textarea"
                            rows={3}
                            data-gate-reject-input={gid}
                            value={rejectDrafts[gid] ?? ''}
                            placeholder={t('rejectPlaceholder')}
                            onChange={(e) => setRejectDrafts((prev) => ({ ...prev, [gid]: e.target.value }))}
                          />
                          <div className="dsh-taskm-actions">
                            <button
                              type="button"
                              data-gate-reject-submit={gid}
                              className="dsh-taskm-btn dsh-taskm-btn-danger"
                              disabled={busy !== null || !(rejectDrafts[gid] ?? '').trim()}
                              onClick={async () => {
                                const note = (rejectDrafts[gid] ?? '').trim()
                                const res = await runGraphAction({ action: 'reject', gateId: activeGate.gate.id, goalId: gid, note }, `rej:${gid}`)
                                if (res?.ok) {
                                  setRejectDrafts((prev) => ({ ...prev, [gid]: '' }))
                                  setRejectTargetGoal(null)
                                }
                              }}
                            >
                              {t('submitReject')}
                            </button>
                          </div>
                        </div>
                      ) : null}
                    </div>
                  )
                })
              )}
            </div>
          </div>
        </div>
      ) : null}

      {refactorOpen ? (
        <div className="dsh-taskm-scrim" onClick={(e) => { if (e.target === e.currentTarget) setRefactorOpen(false) }}>
          <div className="dsh-taskm-dialog dsh-taskm-dialog-wide" role="dialog" aria-modal="true" data-refactor-dialog="">
            <div className="dsh-taskm-dialog-head">
              <strong>{t('refactorModalTitle')}</strong>
              <button type="button" className="dsh-taskm-btn" onClick={() => setRefactorOpen(false)} aria-label={t('close')}>×</button>
            </div>
            <form onSubmit={(e) => { void handleRefactorSubmit(e) }}>
              <div className="dsh-taskm-dialog-body">
                <div className="dsh-taskm-field">
                  <textarea
                    className="dsh-taskm-textarea dsh-taskm-textarea-lg"
                    rows={8}
                    data-refactor-textarea=""
                    value={refactorText}
                    placeholder={t('refactorPlaceholder')}
                    onChange={(e) => setRefactorText(e.target.value)}
                  />
                </div>
              </div>
              <div className="dsh-taskm-dialog-foot">
                <button type="button" className="dsh-taskm-btn" onClick={() => setRefactorOpen(false)}>{t('cancel')}</button>
                <button type="submit" className="dsh-taskm-btn dsh-taskm-btn-primary" disabled={busy !== null || !refactorText.trim()}>{t('requestRefactor')}</button>
              </div>
            </form>
          </div>
        </div>
      ) : null}
    </div>
  )
}

export interface ModelRoutingModalProps {
  readonly localeId: LocaleId
  readonly initialRouting: ModelRoutingConfig
  readonly availableModels: readonly ModelCatalogEntry[]
  readonly warnings: readonly string[]
  readonly onClose: () => void
  readonly onSaved: (routing: ModelRoutingConfig, warnings: readonly string[]) => void
  readonly readerFontSize?: ReaderFontSize
  readonly onReaderFontChange?: (size: ReaderFontSize) => void
}

export function ModelRoutingModal(props: ModelRoutingModalProps) {
  const { localeId, initialRouting, availableModels, warnings, onClose, onSaved, readerFontSize = 20, onReaderFontChange } = props
  const t = (key: string): string => lookupTranslation(localeId, key)
  const titleId = useId()
  const [managerModel, setManagerModel] = useState(initialRouting.managerModel ?? '')
  const [acceptanceModel, setAcceptanceModel] = useState(initialRouting.acceptanceModel ?? '')
  const [autonomyLevel, setAutonomyLevel] = useState<AutonomyLevel>(initialRouting.autonomy?.level ?? 'l2')
  const [aiAutoSelect, setAiAutoSelect] = useState(initialRouting.aiAutoSelect)
  const [ladder, setLadder] = useState<string[]>(initialRouting.escalationLadder)
  const [addChoice, setAddChoice] = useState('')
  const [saving, setSaving] = useState(false)
  const [err, setErr] = useState<string | null>(null)

  useEffect(() => {
    const onKey = (ev: KeyboardEvent): void => {
      if (ev.key === 'Escape') { ev.preventDefault(); onClose() }
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [onClose])

  const applyRecommended = (): void => {
    const allowedProviders = new Set(['auto-router', 'sensenova', 'nvidia-nim', 'agy-acp'])
    const working = availableModels.filter((m) => allowedProviders.has(m.provider))
    const has = (route: string): boolean => working.some((m) => m.route === route)
    const auto = working.find((m) => m.provider === 'auto-router')?.route
    const ds = has('sensenova/deepseek-flash') ? 'sensenova/deepseek-flash' : (working.find((m) => m.provider === 'sensenova')?.route ?? 'sensenova/deepseek-flash')
    const kimi = working.find((m) => m.provider === 'nvidia-nim')?.route ?? 'nvidia-nim/moonshotai/kimi-k3.1-pro'
    const preferredAgy = ['agy-acp/claude-sonnet-5-5', 'agy-acp/gemini-4-neon', 'agy-acp/claude-opus-5-5']
    const agyPicked = preferredAgy.filter(has)
    const agyFallback = agyPicked.length > 0 ? agyPicked : working.filter((m) => m.provider === 'agy-acp').slice(0, 3).map((m) => m.route)
    const next = Array.from(new Set([auto, ds, kimi, ...agyFallback].filter((r): r is string => typeof r === 'string')))
    setManagerModel(auto ?? ds)
    setAiAutoSelect(true)
    setLadder(next)
  }

  const move = (idx: number, delta: number): void => {
    const target = idx + delta
    if (target < 0 || target >= ladder.length) return
    const copy = [...ladder]
    const [item] = copy.splice(idx, 1)
    copy.splice(target, 0, item!)
    setLadder(copy)
  }

  const allChoices = useMemo(() => {
    const map = new Map<string, string>()
    for (const m of availableModels) map.set(m.route, `${m.providerName || m.provider} · ${m.name} (${m.route})`)
    for (const r of [managerModel, acceptanceModel, ...ladder]) {
      if (r && !map.has(r)) map.set(r, r)
    }
    return [...map.entries()]
  }, [availableModels, managerModel, acceptanceModel, ladder])

  const handleSave = async (ev: FormEvent): Promise<void> => {
    ev.preventDefault()
    setSaving(true); setErr(null)
    try {
      const res = await apiJson<{ ok: boolean; routing: ModelRoutingConfig; warnings?: string[] }>('/routing', {
        method: 'PUT',
        body: JSON.stringify({
          ...(managerModel.trim() ? { managerModel: managerModel.trim() } : {}),
          ...(acceptanceModel.trim() ? { acceptanceModel: acceptanceModel.trim() } : {}),
          aiAutoSelect,
          escalationLadder: ladder,
          autonomy: { ...(initialRouting.autonomy ?? {}), level: autonomyLevel },
        }),
      })
      onSaved(res.routing, Array.isArray(res.warnings) ? res.warnings : [])
      onClose()
    } catch (e) {
      setErr(formatErr(e))
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="dsh-taskm-scrim" onClick={(e) => { if (e.target === e.currentTarget) onClose() }}>
      <div className="dsh-taskm-dialog dsh-taskm-dialog-wide" role="dialog" aria-modal="true" aria-labelledby={titleId} data-routing-dialog="">
        <div className="dsh-taskm-dialog-head">
          <strong id={titleId}>{t('routingModalTitle')}</strong>
          <button type="button" className="dsh-taskm-btn" onClick={onClose} aria-label={t('close')}>×</button>
        </div>
        <form onSubmit={(e) => { void handleSave(e) }}>
          <div className="dsh-taskm-dialog-body">
            {err ? <div className="dsh-taskm-banner is-error" role="alert">{err}</div> : null}
            {warnings.length > 0 ? (
              <div className="dsh-taskm-banner is-warn" role="status" data-routing-warnings="">
                <span className="dsh-taskm-banner-text">{warnings.join('；')}</span>
              </div>
            ) : null}
            <div className="dsh-taskm-field">
              <label htmlFor="tm-mgr-model">{t('routingManagerLabel')}</label>
              <select id="tm-mgr-model" data-routing-manager="" className="dsh-taskm-select" value={managerModel} onChange={(e) => setManagerModel(e.target.value)}>
                <option value="">—</option>
                {allChoices.map(([route, label]) => <option key={route} value={route}>{label}</option>)}
              </select>
              <span className="dsh-taskm-hint-inline">{t('routingManagerHint')}</span>
            </div>

            <div className="dsh-taskm-field">
              <label htmlFor="tm-acc-model">{t('routingAcceptanceLabel')}</label>
              <select id="tm-acc-model" data-routing-acceptance="" className="dsh-taskm-select" value={acceptanceModel} onChange={(e) => setAcceptanceModel(e.target.value)}>
                <option value="">{t('routingAcceptanceAuto')}</option>
                {allChoices.map(([route, label]) => <option key={route} value={route}>{label}</option>)}
              </select>
              <span className="dsh-taskm-hint-inline">{t('routingAcceptanceHint')}</span>
            </div>

            <div className="dsh-taskm-field">
              <label htmlFor="tm-autonomy-level">{t('routingAutonomyLabel')}</label>
              <select id="tm-autonomy-level" data-routing-autonomy="" className="dsh-taskm-select" value={autonomyLevel} onChange={(e) => setAutonomyLevel(e.target.value as AutonomyLevel)}>
                <option value="l0">{t('autonomyLevelL0')}</option>
                <option value="l1">{t('autonomyLevelL1')}</option>
                <option value="l2">{t('autonomyLevelL2')}</option>
                <option value="l3">{t('autonomyLevelL3')}</option>
              </select>
              <span className="dsh-taskm-hint-inline">{t('routingAutonomyHint')}</span>
            </div>

            <div className="dsh-taskm-field" data-display-settings="">
              <label>{t('readerFontLabel')}</label>
              <div className="dsh-taskm-font-switch" role="group" aria-label={t('readerFontLabel')} data-reader-font-control="">
                {READER_FONT_SIZES.map((sz) => (
                  <button
                    key={sz}
                    type="button"
                    data-reader-font-size={sz}
                    aria-pressed={readerFontSize === sz}
                    className={readerFontSize === sz ? 'dsh-taskm-font-btn is-on' : 'dsh-taskm-font-btn'}
                    onClick={() => onReaderFontChange?.(sz)}
                  >
                    {`${sz}px`}
                  </button>
                ))}
              </div>
              <span className="dsh-taskm-hint-inline">{t('readerFontHint')}</span>
            </div>

            <label className="dsh-taskm-check">
              <input type="checkbox" data-routing-autoselect="" checked={aiAutoSelect} onChange={(e) => setAiAutoSelect(e.target.checked)} />
              <span>{t('routingAutoSelect')}</span>
            </label>

            <div className="dsh-taskm-field">
              <div className="dsh-taskm-meta-row">
                <label>{t('routingLadderLabel')}</label>
                <button type="button" data-routing-recommend="" className="dsh-taskm-btn" onClick={applyRecommended}>{t('routingApplyRecommended')}</button>
              </div>
              <span className="dsh-taskm-hint-inline">{t('routingLadderHint')}</span>
              {ladder.length < 2 && (
                <span className="dsh-taskm-hint-inline" data-routing-ladder-single="">{t('routingLadderSingleTier')}</span>
              )}
              <div className="dsh-taskm-ladder-list">
                {ladder.map((route, idx) => (
                  <div key={route} className="dsh-taskm-ladder-row" data-ladder-item={route}>
                    <span className="dsh-taskm-pill">{`${t('routingTier')} ${idx + 1}`}</span>
                    <span className="dsh-taskm-ladder-route">{route}</span>
                    <div className="dsh-taskm-actions">
                      <button type="button" className="dsh-taskm-btn" disabled={idx === 0} onClick={() => move(idx, -1)} aria-label={t('moveUp')}>↑</button>
                      <button type="button" className="dsh-taskm-btn" disabled={idx === ladder.length - 1} onClick={() => move(idx, 1)} aria-label={t('moveDown')}>↓</button>
                      <button type="button" className="dsh-taskm-btn dsh-taskm-btn-danger" onClick={() => setLadder((prev) => prev.filter((x) => x !== route))} aria-label={t('deleteTask')}>×</button>
                    </div>
                  </div>
                ))}
              </div>
              <div className="dsh-taskm-q-reply">
                <select className="dsh-taskm-select" data-routing-add-select="" value={addChoice} onChange={(e) => setAddChoice(e.target.value)}>
                  <option value="">{t('routingAddModel')}</option>
                  {allChoices.filter(([r]) => !ladder.includes(r)).map(([route, label]) => <option key={route} value={route}>{label}</option>)}
                </select>
                <button
                  type="button"
                  data-routing-add-btn=""
                  className="dsh-taskm-btn"
                  disabled={!addChoice}
                  onClick={() => { if (addChoice && !ladder.includes(addChoice)) { setLadder((prev) => [...prev, addChoice]); setAddChoice('') } }}
                >
                  +
                </button>
              </div>
            </div>
          </div>
          <div className="dsh-taskm-dialog-foot">
            <button type="button" className="dsh-taskm-btn" onClick={onClose}>{t('cancel')}</button>
            <button type="submit" data-routing-save="" className="dsh-taskm-btn dsh-taskm-btn-primary" disabled={saving}>{saving ? t('routingSaving') : t('routingSave')}</button>
          </div>
        </form>
      </div>
    </div>
  )
}
