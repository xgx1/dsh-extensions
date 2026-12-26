import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  API_BASE,
  AUTO_DECISION_SOURCES,
  DICTS,
  EMPTY_DONE,
  SIDEBAR_CHANNEL,
  SIDEBAR_DONE_PATH,
  STATUSES,
  ApiError,
  MAX_TASK_ATTACHMENTS,
  attachmentDisplayName,
  attachmentKindForFile,
  attachmentReadUrl,
  attachmentUploadUrl,
  answerSourceLabel,
  buildSessionTaskMap,
  classifySidebarSessions,
  collectPendingAcceptanceGates,
  createPollGuard,
  createSaveQueue,
  dismissAllDone,
  dismissDone,
  filterTasks,
  formatRelativeTime,
  formatBytes,
  gateGoalDecision,
  gateReviewWindowLabel,
  gateReviewWindowRemainingMs,
  isAutoAnsweredQuestion,
  isAutoDecisionSource,
  isGateGoalAutoAccepted,
  isNeedsAttention,
  isVideoFileName,
  isAwaitingAcceptance,
  isAutoPausedTask,
  isSafeHttpUrl,
  isSubagentSession,
  isTaskManagerSession,
  isUnreadDone,
  isWaitingReply,
  linkedGatesForTask,
  loadSidebarDone,
  lookupTranslation,
  openQuestions,
  parseApiError,
  parseDoneState,
  parseMarkdown,
  readyGoalKeysFromGraphs,
  recordRunning,
  reduceDone,
  resolveLocaleId,
  runningRoots,
  sameDone,
  saveSidebarDone,
  nextEscalatedModel,
  questionAnswerSource,
  questionDefaultAnswer,
  shortModelName,
  shortPath,
  waitingRoots,
  type SessionListState,
  type SessionStatus,
  type SessionStatusSnapshot,
  type SessionSummary,
  type SidebarDoneState,
  type ProjectGraph,
  type TaskAttachment,
  type TaskRecord,
} from '../src/client/model.ts'
import { computeGanttPlan, computeMetroLayout, computeProjectGraphLayout } from '../src/client/graph-layout.ts'

function makeSummary(id: string, overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id,
    displayTitle: id,
    running: false,
    updatedAt: 100,
    retainedBy: {},
    ...overrides,
  }
}

function makeList(rows: SessionSummary[], phase = 'ready'): SessionListState {
  return {
    ids: rows.map((r) => r.id),
    byId: Object.fromEntries(rows.map((r) => [r.id, r])),
    phase,
  }
}

function makeStatus(entries: Record<string, Partial<SessionStatus>>): SessionStatusSnapshot {
  const map = new Map<string, SessionStatus>()
  for (const [id, facts] of Object.entries(entries)) {
    map.set(id, {
      running: undefined,
      pendingInteraction: undefined,
      completionUnread: false,
      completionFailed: false,
      ...facts,
    })
  }
  return map
}

function makeTask(overrides: Partial<TaskRecord> = {}): TaskRecord {
  return {
    id: 't1',
    title: 'Fix login',
    content: 'Fix OAuth callback',
    status: 'queued',
    project: '/home/sx/projects/alpha',
    directory: '/home/sx/projects/alpha',
    runMode: 'cwd',
    needsReview: false,
    acknowledged: false,
    autoRetries: 0,
    questions: [],
    createdAt: 1000,
    updatedAt: 2000,
    ...overrides,
  }
}

const origFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = origFetch
})

describe('Domain constants & i18n dictionary', () => {
  it('matches 6-state contract (with paused) and endpoints', () => {
    expect(STATUSES).toEqual(['queued', 'running', 'waiting', 'paused', 'done', 'failed'])
    expect(API_BASE).toBe('/plugins/dsh-task-manager')
    expect(SIDEBAR_DONE_PATH).toBe('/plugins/dsh-task-manager/sidebar-done')
    expect(SIDEBAR_CHANNEL).toBe('dsh-task-manager-sidebar')
  })

  it('keeps zh and en dictionaries 100% key-identical with non-empty values', () => {
    const zhKeys = Object.keys(DICTS.zh).sort()
    const enKeys = Object.keys(DICTS.en).sort()
    expect(enKeys).toEqual(zhKeys)
    expect(zhKeys.length).toBeGreaterThan(30)
    for (const k of zhKeys) {
      expect(DICTS.zh[k]?.trim(), `zh.${k}`).not.toBe('')
      expect(DICTS.en[k]?.trim(), `en.${k}`).not.toBe('')
    }
    expect(resolveLocaleId({ active: 'en-US' })).toBe('en')
    expect(resolveLocaleId({ id: 'zh-CN' })).toBe('zh')
    expect(resolveLocaleId(undefined)).toBe('zh')
    expect(lookupTranslation('en', 'missingKeyFallback')).toBe('missingKeyFallback')
    for (const k of ['structureReviewBtn', 'structureReviewSent', 'structureReviewPending', 'structureReviewPendingCount', 'structureReviewLast', 'structureReviewCleared']) {
      expect(DICTS.zh[k]?.trim(), `zh.${k}`).toBeTruthy()
      expect(DICTS.en[k]?.trim(), `en.${k}`).toBeTruthy()
    }
    expect(lookupTranslation('zh', 'structureReviewBtn')).toBe('结构审视')
    expect(lookupTranslation('en', 'structureReviewBtn')).toBe('Structure Review')
  })
})

describe('Sidebar session classification & subagent folding', () => {
  it('classifies waiting -> running -> done-unread with proper sort orders and active/failed flags', () => {
    const list = makeList([
      makeSummary('s-wait-2', { updatedAt: 20 }),
      makeSummary('s-wait-1', { updatedAt: 10 }),
      makeSummary('s-run-2', { updatedAt: 40, running: true }),
      makeSummary('s-run-1', { updatedAt: 30, running: true, retainedBy: { mainView: 1 } }),
      makeSummary('s-done-1', { updatedAt: 50 }),
      makeSummary('s-done-2', { updatedAt: 60 }),
      makeSummary('s-idle', { updatedAt: 70 }),
    ])
    const status = makeStatus({
      's-wait-1': { pendingInteraction: { kind: 'ask' }, running: true },
      's-wait-2': { pendingInteraction: { kind: 'ask' } },
      's-run-1': { running: true },
      's-run-2': { running: true },
      's-done-1': { completionFailed: true },
    })
    const tasks = [
      makeTask({ id: 't-exec', title: 'Build API', execSessionId: 's-run-1', updatedAt: 500 }),
      makeTask({ id: 't-proj', title: 'Project Lead', projectSessionId: 's-wait-1', updatedAt: 400 }),
    ]
    const taskMap = buildSessionTaskMap(tasks)
    const groups = classifySidebarSessions(list, status, new Set(['s-done-1', 's-done-2', 's-run-1']), taskMap)

    // Waiting oldest-first, beats running
    expect(groups.waiting.map((r) => r.id)).toEqual(['s-wait-1', 's-wait-2'])
    expect(groups.waiting[0]?.taskTitle).toBe('Project Lead')
    // Running oldest-first, carries active flag & exec task title
    expect(groups.running.map((r) => r.id)).toEqual(['s-run-1', 's-run-2'])
    expect(groups.running[0]?.active).toBe(true)
    expect(groups.running[0]?.taskTitle).toBe('Build API')
    // Done newest-first, carries failed flag; running session excluded from done
    expect(groups.done.map((r) => r.id)).toEqual(['s-done-2', 's-done-1'])
    expect(groups.done[1]?.failed).toBe(true)
  })

  it('folds origin===subagent into root parent via parentId and guards parent cycles', () => {
    const root = makeSummary('root', { displayTitle: 'Main Chat', updatedAt: 10 })
    const child = makeSummary('child', { origin: 'subagent', parentId: 'root', running: true })
    const grandchild = makeSummary('grand', { origin: 'subagent', parentId: 'child' })
    const cycA = makeSummary('cyc-a', { origin: 'subagent', parentId: 'cyc-b', running: true })
    const cycB = makeSummary('cyc-b', { origin: 'subagent', parentId: 'cyc-a', running: true })
    const orphan = makeSummary('orphan', { origin: 'subagent', parentId: 'missing', running: true })
    // Subagent exists in byId even if absent from list.ids
    const list: SessionListState = {
      ids: ['root', 'child', 'cyc-a'],
      byId: { root, child, grand: grandchild, 'cyc-a': cycA, 'cyc-b': cycB, orphan },
      phase: 'ready',
    }
    const status = makeStatus({
      child: { running: true },
      grand: { pendingInteraction: { id: 'q' } },
    })
    expect(isSubagentSession(child)).toBe(true)
    expect(isSubagentSession(root)).toBe(false)
    expect(runningRoots(list, status)).toEqual(new Set(['root']))
    expect(waitingRoots(list, status)).toEqual(new Set(['root']))

    const groups = classifySidebarSessions(list, status, new Set())
    expect(groups.waiting.map((r) => r.id)).toEqual(['root'])
    expect(groups.running).toEqual([])
    expect(groups.done).toEqual([])
  })

  it('keeps the task console presets out of the taskbar and its done state', () => {
    const list = makeList([
      makeSummary('s-user', { updatedAt: 10, running: true, projectionValues: { agentPreset: 'all' } }),
      makeSummary('s-global', { updatedAt: 20, running: true, projectionValues: { agentPreset: 'task-console-global' } }),
      makeSummary('s-project', { updatedAt: 30, running: true, projectionValues: { agentPreset: 'task-console-project' } }),
      makeSummary('s-exec', { updatedAt: 40, projectionValues: { agentPreset: 'task-exec' } }),
      makeSummary('s-user-done', { updatedAt: 50, projectionValues: { agentPreset: 'all' } }),
      makeSummary('s-child', { updatedAt: 60, origin: 'subagent', parentId: 's-exec', running: true, projectionValues: { agentPreset: 'all' } }),
    ])
    const status = makeStatus({
      's-user': { running: true },
      's-child': { pendingInteraction: { id: 'q1' } },
    })
    expect(isTaskManagerSession(list.byId['s-exec']!)).toBe(true)
    expect(isTaskManagerSession(list.byId['s-user']!)).toBe(false)
    expect(isTaskManagerSession(list.byId['s-child']!)).toBe(false)

    // A subagent child of a task session folds into no taskbar root either.
    expect(runningRoots(list, status)).toEqual(new Set(['s-user']))
    expect(waitingRoots(list, status)).toEqual(new Set())

    const groups = classifySidebarSessions(list, status, new Set(['s-exec', 's-user-done']))
    expect(groups.waiting).toEqual([])
    expect(groups.running.map((r) => r.id)).toEqual(['s-user'])
    expect(groups.done.map((r) => r.id)).toEqual(['s-user-done'])

    // Persisted done state written before the filter applied drops the task sessions instead of resurfacing them.
    const seen = new Set<string>(['s-exec'])
    const next = reduceDone(
      { shown: ['s-exec', 's-user-done'], unread: ['s-exec', 's-user-done'] },
      list, status, seen,
    )
    expect(next).toEqual({ shown: ['s-user-done'], unread: ['s-user-done'] })
  })
})

describe('Sidebar done reducer, dismissals, and serialized save queue', () => {
  it('announces done when seenRunning falls even if status entry disappears, and clears when running again', () => {
    const seen = new Set<string>()
    const runningList = makeList([makeSummary('s1', { running: true })])
    const runningStatus = makeStatus({ s1: { running: true } })

    // Record running while list is hydrating
    recordRunning({ ...runningList, phase: 'loading' }, runningStatus, seen)
    expect(seen.has('s1')).toBe(true)

    // Loading list must NOT mutate persisted state
    const pre: SidebarDoneState = { shown: ['persisted'], unread: ['persisted'] }
    expect(reduceDone(pre, { ...runningList, phase: 'loading' }, runningStatus, seen)).toBe(pre)

    // Turn finishes and main-view drops status map entry completely
    const idleList = makeList([makeSummary('s1', { running: false })])
    const emptyStatus = makeStatus({})
    const afterDone = reduceDone(EMPTY_DONE, idleList, emptyStatus, seen)
    expect(afterDone).toEqual({ shown: ['s1'], unread: ['s1'] })

    // Dismissing hides it from shown while keeping unread so it does not bounce back
    const dismissed = dismissDone(afterDone, 's1')
    expect(dismissed).toEqual({ shown: [], unread: ['s1'] })
    expect(reduceDone(dismissed, idleList, emptyStatus, seen)).toBe(dismissed)

    // Running again resets announced so next completion announces again
    const rerun = reduceDone(dismissed, runningList, runningStatus, seen)
    expect(rerun).toEqual({ shown: [], unread: [] })
    expect(seen.has('s1')).toBe(true)
    const secondDone = reduceDone(rerun, idleList, emptyStatus, seen)
    expect(secondDone).toEqual({ shown: ['s1'], unread: ['s1'] })

    // dismissAllDone clears all shown while keeping unread
    const cleared = dismissAllDone({ shown: ['s1', 's2'], unread: ['s1', 's2'] })
    expect(cleared).toEqual({ shown: [], unread: ['s1', 's2'] })
    expect(sameDone(cleared, { shown: [], unread: ['s2', 's1'] })).toBe(true)
  })

  it('caps unread at 500 without dropping shown entries when a completion overflows the server limit', () => {
    const rows = Array.from({ length: 500 }, (_, i) => makeSummary(`old-${i}`, { updatedAt: i + 1 }))
    const list = makeList([...rows, makeSummary('newest', { updatedAt: 1000 })])
    const full: SidebarDoneState = { shown: ['old-0'], unread: rows.map((r) => r.id) }
    const seen = new Set<string>(['newest'])
    const next = reduceDone(full, list, makeStatus({}), seen)
    expect(next.unread).toHaveLength(500)
    expect(next.unread).toContain('newest')
    expect(next.unread).toContain('old-0')
    expect(next.shown).toEqual(['old-0', 'newest'])
    expect(next.unread).not.toContain('old-1')
    expect(sameDone(next, reduceDone(next, list, makeStatus({}), seen))).toBe(true)
  })

  it('does not announce done while root or subagent is waiting on user input', () => {
    const seen = new Set<string>(['root'])
    const list = makeList([
      makeSummary('root', { running: false }),
      makeSummary('sub', { origin: 'subagent', parentId: 'root', running: false }),
    ])
    const status = makeStatus({ sub: { pendingInteraction: { id: 'p1' } } })
    const next = reduceDone(EMPTY_DONE, list, status, seen)
    expect(next).toBe(EMPTY_DONE)
  })

  it('coalesces concurrent writes in createSaveQueue and targets /plugins/dsh-task-manager/sidebar-done', async () => {
    const written: SidebarDoneState[] = []
    let releaseFirst!: () => void
    const queue = createSaveQueue(async (state) => {
      written.push(state)
      if (written.length === 1) {
        await new Promise<void>((resolve) => { releaseFirst = resolve })
      }
    })
    const savedCalls: SidebarDoneState[] = []
    queue.enqueue({ shown: ['a'], unread: ['a'] }, (s) => savedCalls.push(s))
    queue.enqueue({ shown: ['b'], unread: ['b'] }, (s) => savedCalls.push(s))
    queue.enqueue({ shown: ['c'], unread: ['c'] }, (s) => savedCalls.push(s))
    releaseFirst()
    await new Promise((r) => setTimeout(r, 15))
    expect(written).toEqual([{ shown: ['a'], unread: ['a'] }, { shown: ['c'], unread: ['c'] }])
    expect(savedCalls).toEqual([{ shown: ['a'], unread: ['a'] }, { shown: ['c'], unread: ['c'] }])

    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ shown: ['x'], unread: ['x'] }),
    })
    globalThis.fetch = fetchMock as unknown as typeof fetch
    expect(await loadSidebarDone()).toEqual({ shown: ['x'], unread: ['x'] })
    expect(fetchMock).toHaveBeenCalledWith(SIDEBAR_DONE_PATH, { credentials: 'same-origin' })

    await saveSidebarDone({ shown: [], unread: ['x'] })
    expect(fetchMock).toHaveBeenLastCalledWith(SIDEBAR_DONE_PATH, expect.objectContaining({
      method: 'PUT',
      credentials: 'same-origin',
      body: JSON.stringify({ shown: [], unread: ['x'] }),
    }))
    expect(parseDoneState({ shown: ['a'], unread: [1] })).toBeUndefined()
  })
})

describe('Task filtering, progress, PollGuard, and API errors', () => {
  it('filters by status tab and project while preserving per-status counts', () => {
    const tasks = [
      makeTask({ id: 'q1', status: 'queued', project: '/p/a', updatedAt: 10 }),
      makeTask({ id: 'r1', status: 'running', project: '/p/a', updatedAt: 30 }),
      makeTask({ id: 'w1', status: 'waiting', project: '/p/a', updatedAt: 20, questions: [{ id: 'q', text: '?', at: 1 }] }),
      makeTask({ id: 'd1', status: 'done', project: '/p/a', acknowledged: false, updatedAt: 40 }),
      makeTask({ id: 'f1', status: 'failed', project: '/p/b', updatedAt: 50 }),
    ]
    const allA = filterTasks(tasks, { project: '/p/a', status: 'all' })
    expect(allA.counts).toEqual({ all: 4, queued: 1, running: 1, waiting: 1, awaitingAcceptance: 1, needsAttention: 0, paused: 0, done: 1, failed: 0 })
    expect(allA.filtered.map((t) => t.id)).toEqual(['d1', 'r1', 'w1', 'q1'])

    const onlyWait = filterTasks(tasks, { project: '/p/a', status: 'waiting' })
    expect(onlyWait.filtered.map((t) => t.id)).toEqual(['w1'])
    const onlyAccept = filterTasks(tasks, { project: '/p/a', status: 'awaitingAcceptance' })
    expect(onlyAccept.filtered.map((t) => t.id)).toEqual(['d1'])
    expect(openQuestions(tasks[2]!)).toHaveLength(1)
    expect(isUnreadDone(tasks[3]!)).toBe(true)
    expect(isAwaitingAcceptance(tasks[3]!)).toBe(true)
    expect(shortPath('/mnt/Storage/projects-legacy/MyAI/')).toBe('projects-legacy/MyAI')
    expect(formatRelativeTime(Date.now() - 120_000, 'en')).toContain('2')
  })

  it('marks automatically paused tasks for the notice banner without flagging manual pauses', () => {
    expect(isAutoPausedTask(makeTask({ status: 'paused', pauseSource: 'engine', pauseReason: '测试会话未提交裁决' }))).toBe(true)
    expect(isAutoPausedTask(makeTask({ status: 'paused', pauseSource: 'manager', pauseReason: '盘点已交付两轮' }))).toBe(true)
    expect(isAutoPausedTask(makeTask({ status: 'paused', pauseSource: 'user', pauseReason: '用户手动暂停' }))).toBe(false)
    expect(isAutoPausedTask(makeTask({ status: 'paused', pauseSource: 'user', pauseReason: '临时停一下' }))).toBe(false)
    expect(isAutoPausedTask(makeTask({ status: 'paused', pauseReason: '盘点成果已交付两轮，停止重复重试' }))).toBe(true)
    expect(isAutoPausedTask(makeTask({ status: 'paused', pauseReason: '用户手动暂停' }))).toBe(false)
    expect(isAutoPausedTask(makeTask({ status: 'paused' }))).toBe(false)
    expect(isAutoPausedTask(makeTask({ status: 'running', pauseSource: 'engine', pauseReason: 'x' }))).toBe(false)
  })

  it('includes tasks with open questions under waiting filter even when status is done/running, and separates awaitingAcceptance from acknowledged done', () => {
    const tasks = [
      makeTask({
        id: 'done-open-q', status: 'done', acknowledged: false, project: '/p/v', updatedAt: 50,
        questions: [
          { id: 'q1', text: 'Q1', at: 1, answer: { text: 'A1', at: 2 } },
          { id: 'q2', text: 'Need API key', blocking: false, at: 3 },
        ],
      }),
      makeTask({ id: 'done-unack', status: 'done', acknowledged: false, project: '/p/v', updatedAt: 40 }),
      makeTask({ id: 'done-ack', status: 'done', acknowledged: true, project: '/p/v', updatedAt: 30 }),
      makeTask({
        id: 'run-open-q', status: 'running', project: '/p/v', updatedAt: 20,
        questions: [{ id: 'q3', text: 'Confirm path?', blocking: false, at: 4 }],
      }),
      makeTask({ id: 'wait-pure', status: 'waiting', project: '/p/v', updatedAt: 10 }),
    ]
    expect(isWaitingReply(tasks[0]!)).toBe(true)
    expect(isAwaitingAcceptance(tasks[0]!)).toBe(true)
    expect(isWaitingReply(tasks[2]!)).toBe(false)
    expect(isAwaitingAcceptance(tasks[2]!)).toBe(false)

    const all = filterTasks(tasks, { project: '/p/v', status: 'all' })
    expect(all.counts).toEqual({
      all: 5, queued: 0, running: 1, waiting: 3, awaitingAcceptance: 2, needsAttention: 0, paused: 0, done: 3, failed: 0,
    })
    expect(filterTasks(tasks, { project: '/p/v', status: 'waiting' }).filtered.map((t) => t.id)).toEqual([
      'done-open-q', 'run-open-q', 'wait-pure',
    ])
    expect(filterTasks(tasks, { project: '/p/v', status: 'awaitingAcceptance' }).filtered.map((t) => t.id)).toEqual([
      'done-open-q', 'done-unack',
    ])
    // Count parity invariant: every filter tab count matches its filtered length.
    for (const tab of ['all', 'queued', 'running', 'waiting', 'awaitingAcceptance', 'needsAttention', 'paused', 'done', 'failed'] as const) {
      expect(filterTasks(tasks, { project: '/p/v', status: tab }).filtered).toHaveLength(all.counts[tab])
    }
  })

  it('surfaces graph-ready acceptance gates under awaitingAcceptance even after tasks are acknowledged, and clears once all gates accept', () => {
    const tasks = [
      makeTask({ id: 't-flow-1', title: '工程基座', status: 'done', acknowledged: true, goalId: 'g-flow', project: '/p/ss', directory: '/p/ss', updatedAt: 50 }),
      makeTask({ id: 't-flow-2', title: '仓库收尾', status: 'done', acknowledged: true, goalId: 'g-flow', project: '/p/ss', directory: '/p/ss', updatedAt: 40 }),
      makeTask({ id: 't-slice-1', title: '素材手接入', status: 'running', acknowledged: false, goalId: 'g-slice', project: '/p/ss', directory: '/p/ss', updatedAt: 30 }),
      makeTask({ id: 't-voice-1', title: '战争素材搜集', status: 'done', acknowledged: true, goalId: 'g-voice', project: '/p/ss', directory: '/p/ss', updatedAt: 20 }),
    ]
    const graph: ProjectGraph = {
      project: '/p/ss', updatedAt: 100,
      goals: [
        { id: 'g-flow', title: '流程与工程基座', batch: '第1批', dependsOn: [], finalized: true, paused: false, order: 1, createdAt: 1, updatedAt: 1 },
        { id: 'g-slice', title: '首个可玩切片', batch: '第2批', dependsOn: ['g-flow'], finalized: true, paused: false, order: 2, createdAt: 1, updatedAt: 1 },
        { id: 'g-voice', title: '素材储备', batch: '第1批', dependsOn: [], finalized: true, paused: false, order: 3, createdAt: 1, updatedAt: 1 },
      ],
      gates: [
        { id: 'gate-base', title: '中途软验收', goalIds: ['g-flow'], blocking: false, acceptanceState: 'ready-for-human', decisions: {}, order: 1, createdAt: 1, updatedAt: 1 },
        { id: 'gate-final', title: '最终硬门控', goalIds: ['g-flow', 'g-slice'], blocking: true, acceptanceState: 'ready-for-human', decisions: {}, order: 2, createdAt: 1, updatedAt: 1 },
      ],
    }

    const pending = collectPendingAcceptanceGates(tasks, [graph], '/p/ss')
    expect(pending.map((g) => g.gate.id)).toEqual(['gate-base', 'gate-final'])
    expect(pending[0]!.readyGoalIds).toEqual(['g-flow'])
    expect(pending[1]!.readyGoalIds).toEqual(['g-flow'])
    expect(pending[1]!.pendingGoalIds).toEqual(['g-slice'])
    expect(readyGoalKeysFromGraphs(tasks, [graph]).size).toBe(1)

    const res = filterTasks(tasks, { project: '/p/ss', status: 'awaitingAcceptance', graphs: [graph] })
    expect(res.counts.awaitingAcceptance).toBe(2)
    expect(res.filtered.map((t) => t.id)).toEqual(['t-flow-1', 't-flow-2'])
    expect(linkedGatesForTask(tasks[0]!, tasks, [graph]).map((l) => [l.gate.id, l.state])).toEqual([
      ['gate-base', 'ready'],
      ['gate-final', 'ready'],
    ])

    // Accept gate-base -> gate-final still pending so g-flow tasks remain in awaitingAcceptance
    const afterBase: ProjectGraph = {
      ...graph,
      gates: [
        { ...graph.gates[0]!, decisions: { 'g-flow': { verdict: 'accepted', at: 200 } } },
        graph.gates[1]!,
      ],
    }
    expect(collectPendingAcceptanceGates(tasks, [afterBase]).map((g) => g.gate.id)).toEqual(['gate-final'])
    expect(filterTasks(tasks, { project: '/p/ss', status: 'awaitingAcceptance', graphs: [afterBase] }).counts.awaitingAcceptance).toBe(2)
    expect(linkedGatesForTask(tasks[0]!, tasks, [afterBase]).map((l) => [l.gate.id, l.state])).toEqual([
      ['gate-final', 'ready'],
      ['gate-base', 'accepted'],
    ])

    // Accept gate-final too -> pending gates empty and awaitingAcceptance drops to 0
    const afterBoth: ProjectGraph = {
      ...graph,
      gates: graph.gates.map((gt) => ({ ...gt, decisions: { 'g-flow': { verdict: 'accepted', at: 201 } } })),
    }
    expect(collectPendingAcceptanceGates(tasks, [afterBoth])).toEqual([])
    expect(filterTasks(tasks, { project: '/p/ss', status: 'awaitingAcceptance', graphs: [afterBoth] }).counts.awaitingAcceptance).toBe(0)
  })

  it('hides gates and unacknowledged done tasks from awaitingAcceptance while AI acceptance is still running/idle/rejected/blocked', () => {
    const tasks = [
      makeTask({ id: 't-done-unack', title: '未确认但待AI验收', status: 'done', acknowledged: false, goalId: 'g-1', project: '/p/ai', directory: '/p/ai' }),
      makeTask({ id: 't-standalone', title: '无门控独立任务', status: 'done', acknowledged: false, project: '/p/ai', directory: '/p/ai' }),
    ]
    for (const accState of ['idle', 'running', 'rejected', 'blocked'] as const) {
      const graph: ProjectGraph = {
        project: '/p/ai', updatedAt: 100,
        goals: [{ id: 'g-1', title: '模块1', dependsOn: [], finalized: true, paused: false, order: 1, createdAt: 1, updatedAt: 1 }],
        gates: [{ id: 'gate-1', title: 'AI验收圈', goalIds: ['g-1'], blocking: true, acceptanceState: accState, decisions: {}, order: 1, createdAt: 1, updatedAt: 1 }],
      }
      expect(collectPendingAcceptanceGates(tasks, [graph], '/p/ai')).toEqual([])
      const res = filterTasks(tasks, { project: '/p/ai', status: 'awaitingAcceptance', graphs: [graph] })
      expect(res.filtered.map((t) => t.id)).toEqual(['t-standalone'])
      expect(res.counts.awaitingAcceptance).toBe(1)
      const layout = computeProjectGraphLayout(graph, tasks, {})
      expect(layout.gates[0]!.readyGoalIds).toEqual([])
      expect(layout.summary.awaitingAcceptance).toBe(0)
      if (accState === 'running') expect(layout.summary.running).toBe(1)
    }
  })

  it('filters needsAttention tasks, derives question defaults/sources and gate auto-accept helpers', () => {
    const tasks = [
      makeTask({ id: 'att-1', status: 'running', project: '/p/n', needsAttention: true, attentionReason: '预算耗尽', updatedAt: 20 }),
      makeTask({ id: 'att-2', status: 'failed', project: '/p/n', updatedAt: 10 }),
    ]
    const res = filterTasks(tasks, { project: '/p/n', status: 'needsAttention' })
    expect(res.filtered.map((t) => t.id)).toEqual(['att-1'])
    expect(res.counts.needsAttention).toBe(1)
    expect(isNeedsAttention(tasks[0]!)).toBe(true)
    expect(isNeedsAttention(tasks[1]!)).toBe(false)

    expect(questionDefaultAnswer({ recommendation: '推荐', defaultAnswer: '默认' })).toBe('推荐')
    expect(questionDefaultAnswer({ defaultAnswer: ' 默认 ', options: [{ label: '选项', isDefault: true }] })).toBe('默认')
    expect(questionDefaultAnswer({ options: [{ label: '选项一' }, { label: '选项二', isDefault: true }] })).toBe('选项二')
    expect(questionDefaultAnswer({})).toBeUndefined()
    expect(questionAnswerSource({})).toBeUndefined()
    expect(isAutoAnsweredQuestion({ answer: { text: 'A', at: 1 } })).toBe(false)
    expect(isAutoAnsweredQuestion({ answer: { text: 'A', at: 1, source: 'recommendation' } })).toBe(true)
    const t = (k: string) => lookupTranslation('zh', k)
    expect(answerSourceLabel(t, 'default')).toBe('自动：按默认')
    expect(answerSourceLabel(t, 'timeout-default')).toBe('自动：超时默认')
    expect(answerSourceLabel(t, undefined)).toBe('人工答复')

    expect(AUTO_DECISION_SOURCES).toEqual(['auto', 'auto-risk', 'timeout-default'])
    expect(isAutoDecisionSource('auto')).toBe(true)
    expect(isAutoDecisionSource('auto-risk')).toBe(true)
    expect(isAutoDecisionSource('timeout-default')).toBe(true)
    expect(isAutoDecisionSource('user')).toBe(false)
    expect(isAutoDecisionSource(undefined)).toBe(false)

    const gate = {
      id: 'g', title: '门控', goalIds: ['g1', 'g2'], blocking: true,
      decisions: {
        g1: { verdict: 'accepted' as const, at: 1, source: 'auto' },
        g2: { verdict: 'accepted' as const, at: 1, source: 'user' },
      },
      order: 1, createdAt: 1, updatedAt: 1, reviewWindowUntil: 1_000 + 5 * 60_000,
    }
    expect(gateGoalDecision(gate, 'g1')).toEqual({ verdict: 'accepted', at: 1, source: 'auto' })
    expect(isGateGoalAutoAccepted(gate, 'g1')).toBe(true)
    expect(isGateGoalAutoAccepted(gate, 'g2')).toBe(false)
    expect(gateReviewWindowRemainingMs(gate, 1_000)).toBe(5 * 60_000)
    expect(gateReviewWindowLabel(t, gate, 1_000)).toBe('复议窗口剩余 5 分钟')
    expect(gateReviewWindowLabel(t, gate, 1_000 + 6 * 60_000)).toBe('复议窗口已结束（仍可人工打回覆写）')
  })

  it('invalidates stale polls and parses structured API error codes', () => {
    const guard = createPollGuard()
    const p1 = guard.begin()
    expect(guard.isCurrent(p1.seq, p1.controller.signal)).toBe(true)
    guard.invalidate()
    expect(p1.controller.signal.aborted).toBe(true)
    expect(guard.isCurrent(p1.seq, p1.controller.signal)).toBe(false)

    const err = parseApiError(409, { code: 'TASK_RUNNING', error: 'running task cannot be deleted' })
    expect(err).toBeInstanceOf(ApiError)
    expect(err.status).toBe(409)
    expect(err.code).toBe('TASK_RUNNING')
  })
})

describe('Safe Markdown AST parser & XSS resistance', () => {
  it('parses headings, lists, fenced code, inline code, bold, and safe http/https links', () => {
    const md = [
      '# Summary',
      'Fixed **auth** in `login.ts` — see [docs](https://example.com/a?x=1).',
      '- Item one',
      '- Item `two`',
      '1. Step one',
      '2. Step two',
      '```ts',
      'const x = 1 < 2',
      '```',
    ].join('\n')
    const blocks = parseMarkdown(md)
    expect(blocks.map((b) => b.type)).toEqual(['heading', 'paragraph', 'ul', 'ol', 'code'])
    expect(blocks[0]).toEqual({ type: 'heading', level: 1, inlines: [{ type: 'text', text: 'Summary' }] })
    expect(blocks[1]).toEqual({
      type: 'paragraph',
      inlines: [
        { type: 'text', text: 'Fixed ' },
        { type: 'bold', text: 'auth' },
        { type: 'text', text: ' in ' },
        { type: 'code', text: 'login.ts' },
        { type: 'text', text: ' — see ' },
        { type: 'link', text: 'docs', href: 'https://example.com/a?x=1' },
        { type: 'text', text: '.' },
      ],
    })
    expect(blocks[4]).toEqual({ type: 'code', lang: 'ts', code: 'const x = 1 < 2' })
  })

  it('parses GFM pipe tables into structured table blocks with inline formatting', () => {
    const md = [
      '### 逐项状态',
      '| # | 要求 | 证据 |',
      '| --- | --- | --- |',
      '| 1 | **模板初始化** | `Scripts/build.sh` |',
      '| 2 | 本地 Git | [repo](https://example.com/r) |',
    ].join('\n')
    const blocks = parseMarkdown(md)
    expect(blocks.map((b) => b.type)).toEqual(['heading', 'table'])
    const tbl = blocks[1]!
    expect(tbl.type).toBe('table')
    if (tbl.type === 'table') {
      expect(tbl.headers).toHaveLength(3)
      expect(tbl.rows).toHaveLength(2)
      expect(tbl.rows[0]![1]).toEqual([{ type: 'bold', text: '模板初始化' }])
      expect(tbl.rows[0]![2]).toEqual([{ type: 'code', text: 'Scripts/build.sh' }])
      expect(tbl.rows[1]![2]).toEqual([{ type: 'link', text: 'repo', href: 'https://example.com/r' }])
    }
  })

  it('rejects javascript:, data:, vbscript:, file:, and obfuscated URLs while keeping raw HTML literal', () => {
    expect(isSafeHttpUrl('https://ok.dev/path')).toBe('https://ok.dev/path')
    expect(isSafeHttpUrl('http://127.0.0.1:3080')).toBe('http://127.0.0.1:3080/')
    expect(isSafeHttpUrl('javascript:alert(1)')).toBeNull()
    expect(isSafeHttpUrl('  JaVaScRiPt:alert(1)')).toBeNull()
    expect(isSafeHttpUrl('java\tscript:alert(1)')).toBeNull()
    expect(isSafeHttpUrl('data:text/html,<script>alert(1)</script>')).toBeNull()
    expect(isSafeHttpUrl('vbscript:msgbox(1)')).toBeNull()
    expect(isSafeHttpUrl('file:///etc/passwd')).toBeNull()
    expect(isSafeHttpUrl('//evil.example/x')).toBeNull()

    const blocks = parseMarkdown('[click](javascript:alert(1)) <script>evil()</script> <img src=x onerror=alert(1)>')
    expect(blocks).toHaveLength(1)
    const p = blocks[0]!
    expect(p.type).toBe('paragraph')
    if (p.type === 'paragraph') {
      // Unsafe link degraded to plain text, never a link node
      expect(p.inlines.some((n) => n.type === 'link')).toBe(false)
      const combined = p.inlines.map((n) => n.text).join('')
      expect(combined).toContain('click')
      expect(combined).toContain('<script>evil()</script>')
    }
  })
})

describe('Project DAG layout, official Timeline projection, and model escalation helpers', () => {
  it('layers goals and acceptance gates, projects official Timeline progress, and computes next escalation tier', () => {
    const graph = {
      project: '/p/game',
      updatedAt: 100,
      goals: [
        { id: 'g1', title: '基座', batch: '第1批', dependsOn: [], finalized: true, paused: false, order: 1, createdAt: 1, updatedAt: 1 },
        { id: 'g2', title: '首屏', batch: '第1批', dependsOn: ['g1'], finalized: true, paused: false, order: 2, createdAt: 1, updatedAt: 1 },
        { id: 'g3', title: '发布', batch: '第2批', dependsOn: ['gate-1'], finalized: true, paused: false, order: 3, createdAt: 1, updatedAt: 1 },
      ],
      gates: [
        { id: 'gate-1', title: '统一验收圈', goalIds: ['g1', 'g2'], blocking: true, acceptanceState: 'ready-for-human' as const, decisions: {}, order: 1, createdAt: 1, updatedAt: 1 },
      ],
    }
    const tasks = [
      makeTask({ id: 't1', goalId: 'g1', status: 'done', project: '/p/game', directory: '/p/game', model: 'sensenova/deepseek-flash' }),
      makeTask({ id: 't2', goalId: 'g2', status: 'running', execSessionId: 'exec-2', project: '/p/game', directory: '/p/game', model: 'nvidia-nim/moonshotai/kimi-k3.1-pro' }),
      makeTask({ id: 't3', goalId: 'g3', status: 'queued', project: '/p/game', directory: '/p/game' }),
    ]
    const tl = {
      'exec-2': { treeTitle: '首屏渲染', done: 3, total: 5, currentStep: '接入 VR 相机', currentStatus: 'active' },
    }
    const layout = computeProjectGraphLayout(graph, tasks, tl)
    const g1 = layout.goals.find((g) => g.goal.id === 'g1')!
    const g2 = layout.goals.find((g) => g.goal.id === 'g2')!
    const g3 = layout.goals.find((g) => g.goal.id === 'g3')!
    const gate = layout.gates[0]!
    expect(g1.layer).toBe(0)
    expect(g2.layer).toBe(1)
    expect(gate.layer).toBe(2)
    expect(g3.layer).toBe(3)
    expect(g1.status).toBe('awaiting-acceptance')
    expect(g2.status).toBe('running')
    expect(g2.progressPct).toBe(60)
    expect(g2.stageText).toContain('3/5 · 接入 VR 相机')
    expect(g3.status).toBe('blocked')
    expect(gate.readyGoalIds).toEqual(['g1'])
    expect(layout.edges).toHaveLength(4)

    const ladder = ['sensenova/deepseek-flash', 'nvidia-nim/moonshotai/kimi-k3.1-pro', 'agy-acp/gemini-3-pro']
    expect(shortModelName('nvidia-nim/moonshotai/kimi-k3.1-pro')).toBe('kimi-k3.1-pro')
    expect(nextEscalatedModel({ model: 'sensenova/deepseek-flash' }, ladder)).toBe('nvidia-nim/moonshotai/kimi-k3.1-pro')
    expect(nextEscalatedModel({ model: 'nvidia-nim/moonshotai/kimi-k3.1-pro' }, ladder)).toBe('agy-acp/gemini-3-pro')
    expect(nextEscalatedModel({ model: 'agy-acp/gemini-3-pro' }, ladder)).toBe('agy-acp/gemini-3-pro')
    // Out-of-ladder task cards must never be re-selected; empty ladder yields no model at all.
    expect(nextEscalatedModel({ model: 'deepseek-account/deepseek-v4-pro' }, ladder)).toBe('nvidia-nim/moonshotai/kimi-k3.1-pro')
    expect(nextEscalatedModel({ model: 'sensenova/deepseek-flash' }, [])).toBeUndefined()
    expect(nextEscalatedModel({ model: 'deepseek-account/deepseek-v4-pro', escalationIndex: 99 }, ladder)).toBe('agy-acp/gemini-3-pro')
  })

  it('marks finalized dependency-met goal with zero tasks as empty instead of misleading ready', () => {
    const graph = {
      project: '/p/ss',
      updatedAt: 100,
      goals: [
        { id: 'g-flow', title: '工程基座', batch: '第1批', dependsOn: [], finalized: true, paused: false, order: 1, createdAt: 1, updatedAt: 1 },
        { id: 'g-present', title: '画面呈现', batch: '第2批', dependsOn: ['g-flow'], finalized: true, paused: false, order: 2, createdAt: 1, updatedAt: 1 },
      ],
      gates: [],
    }
    const tasks = [makeTask({ id: 't1', goalId: 'g-flow', status: 'done', acknowledged: true, project: '/p/ss', directory: '/p/ss' })]
    const layout = computeProjectGraphLayout(graph, tasks, {})
    const present = layout.goals.find((g) => g.goal.id === 'g-present')!
    expect(present.status).toBe('empty')
    expect(present.stageText).toBe('stageEmpty')
  })

  it('computes deterministic Metro Circuit tracks (chaining deps on same rail, parallel roots on new rails, rework bypass) and Gantt plan', () => {
    const graph: ProjectGraph = {
      project: '/p/mg',
      goals: [
        { id: 'g-base', title: '工程基座', batch: '第1批', dependsOn: [], finalized: true, paused: false, order: 1, createdAt: 1, updatedAt: 1 },
        { id: 'g-branch', title: '并行支线', batch: '第1批', dependsOn: [], finalized: true, paused: false, order: 2, createdAt: 1, updatedAt: 1 },
        { id: 'g-slice', title: '核心切片', batch: '第2批', dependsOn: ['g-base'], finalized: true, paused: false, order: 3, createdAt: 1, updatedAt: 1 },
      ],
      gates: [
        { id: 'gate-soft', title: '阶段1软验收', goalIds: ['g-base'], blocking: false, decisions: { 'g-base': { verdict: 'rejected', at: 20, note: '补单测' } }, acceptanceState: 'rejected', acceptanceRound: 2, order: 1, createdAt: 1, updatedAt: 20 },
        { id: 'gate-final', title: '终验硬门控', goalIds: ['g-base', 'g-slice'], blocking: true, decisions: {}, order: 2, createdAt: 1, updatedAt: 1 },
      ],
      updatedAt: 20,
    }
    const tasks = [
      makeTask({ id: 't-1', goalId: 'g-base', status: 'running', phase: 'testing', testRound: 2, project: '/p/mg', directory: '/p/mg' }),
      makeTask({ id: 't-2', goalId: 'g-branch', status: 'done', project: '/p/mg', directory: '/p/mg' }),
      makeTask({ id: 't-3', goalId: 'g-slice', status: 'queued', project: '/p/mg', directory: '/p/mg' }),
    ]
    const layout = computeProjectGraphLayout(graph, tasks, {})
    const metro = computeMetroLayout(layout)
    expect(metro.trackCount).toBe(2)
    expect(metro.goalPos.get('g-base')?.track).toBe(0)
    expect(metro.goalPos.get('g-slice')?.track).toBe(0)
    expect(metro.goalPos.get('g-branch')?.track).toBe(1)
    const rw = metro.edges.find((e) => e.kind === 'rework')
    expect(rw).toBeDefined()
    expect(rw?.labelY).toBeGreaterThan(metro.goalPos.get('g-branch')!.y)

    const gantt = computeGanttPlan(layout, { 'g-base': true, 'g-branch': false })
    expect(gantt.columns).toHaveLength(3)
    expect(gantt.rows.some((r) => r.kind === 'task' && r.task.id === 't-1')).toBe(true)
    expect(gantt.rows.some((r) => r.kind === 'task' && r.task.id === 't-2')).toBe(false)
    expect(gantt.gateLines).toHaveLength(2)
    expect(gantt.connectors.some((c) => c.kind === 'dep')).toBe(true)
    expect(gantt.connectors.some((c) => c.kind === 'rework')).toBe(true)
  })
})

describe('Task attachment helpers & metadata', () => {
  it('routes only the four raster image media types to kind=image', () => {
    expect(attachmentKindForFile({ type: 'image/png', name: 'a.png' })).toBe('image')
    expect(attachmentKindForFile({ type: 'image/jpeg', name: 'a.jpg' })).toBe('image')
    expect(attachmentKindForFile({ type: 'image/webp' })).toBe('image')
    expect(attachmentKindForFile({ type: 'IMAGE/GIF; charset=binary' })).toBe('image')
    expect(attachmentKindForFile({ type: 'image/heic', name: 'a.heic' })).toBe('file')
    expect(attachmentKindForFile({ type: 'video/mp4', name: 'a.mp4' })).toBe('file')
    expect(attachmentKindForFile({ type: '', name: 'a.png' })).toBe('file')
    expect(attachmentKindForFile({})).toBe('file')
  })

  it('detects video filenames and builds encoded upload/read URLs', () => {
    expect(isVideoFileName('clip.MP4')).toBe(true)
    expect(isVideoFileName('a.webm')).toBe(true)
    expect(isVideoFileName('a.mov')).toBe(true)
    expect(isVideoFileName('notes.txt')).toBe(false)
    expect(isVideoFileName('mp4')).toBe(false)
    expect(attachmentUploadUrl('shot 01.png', 'image'))
      .toBe('/plugins/dsh-task-manager/attachments/upload?name=shot%2001.png&kind=image')
    expect(attachmentReadUrl('task/1', 'sha256:' + 'a'.repeat(64)))
      .toBe('/plugins/dsh-task-manager/attachment?taskId=task%2F1&id=sha256%3A' + 'a'.repeat(64))
    expect(MAX_TASK_ATTACHMENTS).toBe(20)
  })

  it('formats byte sizes, resolves display names and round-trips TaskRecord.attachments', () => {
    expect(formatBytes(0)).toBe('0 B')
    expect(formatBytes(512)).toBe('512 B')
    expect(formatBytes(1536)).toBe('1.5 KB')
    expect(formatBytes(50 * 1024 * 1024)).toBe('50.0 MB')
    expect(formatBytes(200 * 1024 * 1024)).toBe('200 MB')
    const image: TaskAttachment = {
      kind: 'image',
      attachment: { attachmentId: 'sha256:aa', mediaType: 'image/png', bytes: 10, width: 2, height: 3, name: 'shot.png' },
    }
    expect(attachmentDisplayName(image)).toBe('shot.png')
    expect(attachmentDisplayName({ kind: 'image', attachment: { ...image.attachment, name: undefined } })).toBe('sha256:aa')
    expect(attachmentDisplayName({ kind: 'file', attachment: { attachmentId: 'sha256:bb', name: 'clip.mp4', bytes: 20 } })).toBe('clip.mp4')
    const task = makeTask({
      attachments: [image, { kind: 'file', attachment: { attachmentId: 'sha256:bb', name: 'clip.mp4', bytes: 20 } }],
    })
    expect(task.attachments).toHaveLength(2)
    expect(DICTS.zh['attachLargeVideoHint']).toContain('50 MiB')
    expect(DICTS.en['attachLargeVideoHint']).toContain('50 MiB')
  })

  it('handles byte formatting boundaries, blank image names and every supported video extension', () => {
    expect(formatBytes(-5)).toBe('0 B')
    expect(formatBytes(Number.NaN)).toBe('0 B')
    expect(formatBytes(1024 * 1024 * 1024)).toBe('1.0 GB')
    for (const ext of ['.mp4', '.webm', '.m4v', '.mov', '.mkv', '.avi', '.ogv']) {
      expect(isVideoFileName('clip' + ext)).toBe(true)
    }
    expect(isVideoFileName('clip.mp4.txt')).toBe(false)
    expect(attachmentDisplayName({
      kind: 'image',
      attachment: { attachmentId: 'sha256:cc', mediaType: 'image/png', bytes: 1, width: 1, height: 1, name: '   ' },
    })).toBe('sha256:cc')
  })
})
