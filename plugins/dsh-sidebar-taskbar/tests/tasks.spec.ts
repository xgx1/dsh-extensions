import { describe, expect, it } from 'vitest'
import type { SessionListState, SessionSummary } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionStatus, SessionStatusSnapshot } from '@deepseek-ai/dsh-client-ui-session-status/client'
import type { ToolCallId } from '@deepseek-ai/dsh-llm/types'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { classifyTasks, runningRoots, waitingRoots } from '../src/client/tasks.ts'
import {
  dismissAllDone,
  dismissDone,
  EMPTY_DONE,
  recordRunning,
  reduceDone,
  sameDone,
  type DoneState,
} from '../src/client/dismissals.ts'

/** Brand a spec-local string literal as a Session identity. */
const sid = (value: string): SessionId => value as SessionId

function summary(overrides: Omit<Partial<SessionSummary>, 'id'> & { id: string }): SessionSummary {
  return {
    displayTitle: overrides.id,
    running: false,
    blank: false,
    updatedAt: 0,
    retainedBy: {},
    ...overrides,
    id: sid(overrides.id),
  }
}

function list(rows: SessionSummary[]): SessionListState {
  return {
    ids: rows.map((row) => row.id),
    byId: Object.fromEntries(rows.map((row) => [row.id, row])),
    phase: 'ready',
    projectionsBySession: {},
  }
}

function statusOf(entries: Record<string, Partial<SessionStatus>>): SessionStatusSnapshot {
  const snapshot = new Map<SessionId, SessionStatus>()
  for (const [id, facts] of Object.entries(entries)) {
    snapshot.set(sid(id), {
      running: undefined,
      pendingInteraction: undefined,
      completionUnread: false,
      completionFailed: false,
      ...facts,
    })
  }
  return snapshot
}

function pending(sessionId: string): NonNullable<SessionStatus['pendingInteraction']> {
  return { key: 'k', kind: 'question', sessionId: sid(sessionId) }
}

const openQuestion = {
  callId: 'call-1' as ToolCallId,
  questions: [{ id: 'q', question: 'Which?' }],
  state: 'continued' as const,
}

function questions(active: boolean): SessionSummary['projectionValues'] {
  return { userQuestions: { active: active ? [openQuestion] : [], settled: [] } }
}

describe('classifyTasks', () => {
  it('excludes task-console roots, descendants and stale completions', () => {
    const preset = (agentPreset: string): SessionSummary['projectionValues'] & { agentPreset: string } => ({ agentPreset })
    const state = list([
      summary({ id: 'global', running: true, projectionValues: preset('task-console-global') }),
      summary({ id: 'project', projectionValues: preset('task-console-project') }),
      summary({ id: 'exec', projectionValues: preset('task-exec') }),
      summary({ id: 'child', origin: 'subagent', parentId: sid('project') }),
    ])
    const status = statusOf({ child: { pendingInteraction: pending('child') } })
    const stale = { shown: state.ids, unread: state.ids }
    const seen = new Set(state.ids)
    recordRunning(state, status, seen)
    expect(seen.size).toBe(0)
    expect(waitingRoots(state, status).size).toBe(0)
    expect(classifyTasks(state, status, new Set(state.ids))).toEqual({ done: [], running: [], waiting: [] })
    expect(reduceDone(stale, state, status)).toEqual(EMPTY_DONE)
  })

  it('groups done, running and waiting sessions', () => {
    const state = list([
      summary({ id: 'running-a', updatedAt: 3 }),
      summary({ id: 'done-a', updatedAt: 2 }),
      summary({ id: 'wait-a', updatedAt: 1 }),
    ])
    const groups = classifyTasks(state, statusOf({
      'running-a': { running: true },
      'done-a': { completionUnread: true },
      'wait-a': { pendingInteraction: pending('wait-a') },
    }), new Set([sid('done-a')]))
    expect(groups.done.map((row) => row.id)).toEqual(['done-a'])
    expect(groups.running.map((row) => row.id)).toEqual(['running-a'])
    expect(groups.waiting.map((row) => row.id)).toEqual(['wait-a'])
  })

  it('takes the waiting group from the pending-interaction fact, ranked above running', () => {
    const state = list([summary({ id: 'busy-but-asking', running: true, updatedAt: 1 })])
    const groups = classifyTasks(state, statusOf({
      'busy-but-asking': { running: true, pendingInteraction: pending('busy-but-asking') },
    }), new Set())
    expect(groups.waiting.map((row) => row.id)).toEqual(['busy-but-asking'])
    expect(groups.running).toEqual([])
  })

  it('takes the waiting group from an unanswered card-mode question too, ranked above running', () => {
    const state = list([
      summary({ id: 'asking', running: true, updatedAt: 1, projectionValues: questions(true) }),
      summary({ id: 'answered', running: false, updatedAt: 2, projectionValues: questions(false) }),
    ])
    const groups = classifyTasks(state, statusOf({
      asking: { running: true },
      answered: { running: false, completionUnread: true },
    }), new Set([sid('answered')]))
    expect(groups.waiting.map((row) => row.id)).toEqual(['asking'])
    expect(groups.running).toEqual([])
    expect(groups.done.map((row) => row.id)).toEqual(['answered'])
  })

  it('sorts finished rows newest-first by updatedAt', () => {
    const state = list([
      summary({ id: 'old', updatedAt: 100 }),
      summary({ id: 'new', updatedAt: 300 }),
      summary({ id: 'mid', updatedAt: 200 }),
    ])
    const groups = classifyTasks(state, statusOf({}), new Set([sid('old'), sid('new'), sid('mid')]))
    expect(groups.done.map((row) => row.id)).toEqual(['new', 'mid', 'old'])
  })

  it('sorts running rows oldest-first by updatedAt', () => {
    const state = list([
      summary({ id: 'late', updatedAt: 50 }),
      summary({ id: 'early', updatedAt: 10 }),
    ])
    const groups = classifyTasks(state, statusOf({ late: { running: true }, early: { running: true } }), new Set())
    expect(groups.running.map((row) => row.id)).toEqual(['early', 'late'])
  })

  it('sorts waiting rows oldest-first by updatedAt', () => {
    const state = list([
      summary({ id: 'wait-late', updatedAt: 80 }),
      summary({ id: 'wait-early', updatedAt: 20 }),
      summary({ id: 'wait-mid', updatedAt: 50 }),
    ])
    const groups = classifyTasks(state, statusOf({
      'wait-late': { pendingInteraction: pending('wait-late') },
      'wait-early': { pendingInteraction: pending('wait-early') },
      'wait-mid': { pendingInteraction: pending('wait-mid') },
    }), new Set())
    expect(groups.waiting.map((row) => row.id)).toEqual(['wait-early', 'wait-mid', 'wait-late'])
  })

  it('carries failed: true on done rows when completionFailed is true', () => {
    const state = list([
      summary({ id: 'ok-done', updatedAt: 1 }),
      summary({ id: 'err-done', updatedAt: 2 }),
    ])
    const groups = classifyTasks(state, statusOf({
      'ok-done': { completionFailed: false },
      'err-done': { completionFailed: true },
    }), new Set([sid('ok-done'), sid('err-done')]))
    expect(groups.done).toEqual([
      { id: sid('err-done'), title: 'err-done', failed: true },
      { id: sid('ok-done'), title: 'ok-done' },
    ])
  })

  it('marks rows with retainedBy.mainView > 0 as active', () => {
    const state = list([
      summary({ id: 'current', retainedBy: { mainView: 1 }, updatedAt: 2 }),
      summary({ id: 'other', retainedBy: { mainView: 0 }, updatedAt: 1 }),
    ])
    const groups = classifyTasks(state, statusOf({
      current: { running: true },
      other: { running: true },
    }), new Set())
    expect(groups.running.find(r => r.id === sid('current'))?.active).toBe(true)
    expect(groups.running.find(r => r.id === sid('other'))?.active).toBeUndefined()
  })

  it('excludes sessions with no status entry', () => {
    const state = list([
      summary({ id: 'quiet', updatedAt: 5 }),
      summary({ id: 'blank', blank: true, updatedAt: 6 }),
    ])
    const groups = classifyTasks(state, statusOf({}), new Set())
    expect(groups.done).toEqual([])
    expect(groups.running).toEqual([])
    expect(groups.waiting).toEqual([])
  })

  it('excludes status entries absent from the Session list membership', () => {
    const state = list([summary({ id: 'in-list', updatedAt: 1 })])
    const groups = classifyTasks(state, statusOf({
      ghost: { running: true },
      'in-list': { running: true },
    }), new Set())
    expect(groups.running.map((row) => row.id)).toEqual(['in-list'])
  })

  it('keeps a finished row the caller still owes a look at, even once acknowledged', () => {
    const state = list([summary({ id: 'seen', updatedAt: 7 })])
    const groups = classifyTasks(state, statusOf({ seen: { completionUnread: false } }), new Set([sid('seen')]))
    expect(groups.done.map((row) => row.id)).toEqual(['seen'])
  })

  it('drops a finished row the caller no longer owes a look at', () => {
    const state = list([summary({ id: 'closed', updatedAt: 7 })])
    const groups = classifyTasks(state, statusOf({ closed: { completionUnread: true } }), new Set())
    expect(groups.done).toEqual([])
  })

  it('moves a finished row into the running group once it runs again', () => {
    const state = list([summary({ id: 'again', updatedAt: 7 })])
    const groups = classifyTasks(state, statusOf({ again: { running: true } }), new Set([sid('again')]))
    expect(groups.done).toEqual([])
    expect(groups.running.map((row) => row.id)).toEqual(['again'])
  })

  it('carries the display title into each row', () => {
    const state = list([summary({ id: 's1', displayTitle: '我的会话', updatedAt: 1 })])
    expect(classifyTasks(state, statusOf({ s1: { running: true } }), new Set()).running[0]?.title).toBe('我的会话')
  })

  it('excludes subagent-origin sessions from every group', () => {
    const state = list([
      summary({ id: 'sub-done', origin: 'subagent', updatedAt: 4 }),
      summary({ id: 'sub-running', origin: 'subagent', updatedAt: 3 }),
      summary({ id: 'sub-waiting', origin: 'subagent', updatedAt: 2 }),
      summary({ id: 'plain-done', updatedAt: 1 }),
    ])
    const groups = classifyTasks(state, statusOf({
      'sub-done': { completionUnread: true },
      'sub-running': { running: true },
      'sub-waiting': { pendingInteraction: pending('sub-waiting') },
      'plain-done': { completionUnread: true },
    }), new Set([sid('sub-done'), sid('plain-done')]))
    expect(groups.done.map((row) => row.id)).toEqual(['plain-done'])
    expect(groups.running).toEqual([])
    expect(groups.waiting).toEqual([])
  })

  it('keeps a forked session whose parent left the list on its own row', () => {
    const state = list([summary({ id: 'forked', parentId: sid('parent'), updatedAt: 1 })])
    const groups = classifyTasks(state, statusOf({ forked: { running: true } }), new Set())
    expect(groups.running.map((row) => row.id)).toEqual(['forked'])
  })

  it('rolls a forked session up to its root row instead of listing it twice', () => {
    const state = list([
      summary({ id: 'root', updatedAt: 1 }),
      summary({ id: 'fork', parentId: sid('root'), updatedAt: 2 }),
    ])
    const groups = classifyTasks(state, statusOf({
      root: { running: false },
      fork: { running: true },
    }), new Set())
    expect(groups.running.map((row) => row.id)).toEqual(['root'])
    expect(groups.waiting).toEqual([])
    expect(groups.done).toEqual([])
  })

  it('keeps a fork conversation\'s unanswered card off the root waiting row', () => {
    const state = list([
      summary({ id: 'root', updatedAt: 1 }),
      summary({ id: 'fork', parentId: sid('root'), updatedAt: 2, projectionValues: questions(true) }),
    ])
    const groups = classifyTasks(state, statusOf({
      root: { running: true },
      fork: { running: false },
    }), new Set())
    expect(groups.waiting).toEqual([])
    expect(groups.running.map((row) => row.id)).toEqual(['root'])
  })

  it('still rolls a fork conversation\'s pending interaction to its own row only', () => {
    const state = list([
      summary({ id: 'root', updatedAt: 1 }),
      summary({ id: 'fork', parentId: sid('root'), updatedAt: 2 }),
    ])
    const waiting = waitingRoots(state, statusOf({ fork: { pendingInteraction: pending('fork') } }))
    expect(waiting.has(sid('root'))).toBe(false)
    expect(waiting.has(sid('fork'))).toBe(true)
  })
})

describe('reduceDone', () => {
  it('adds a session whose unread flag rises', () => {
    const state = list([summary({ id: 'a', updatedAt: 1 })])
    const next = reduceDone(EMPTY_DONE, state, statusOf({ a: { completionUnread: true } }))
    expect(next.shown).toEqual([sid('a')])
    expect(next.unread).toEqual([sid('a')])
  })

  it('keeps a finished row once the harness acknowledges it by opening the session', () => {
    const state = list([summary({ id: 'a', updatedAt: 1 })])
    const first = reduceDone(EMPTY_DONE, state, statusOf({ a: { completionUnread: true } }))
    const second = reduceDone(first, state, statusOf({ a: { completionUnread: false } }))
    expect(second.shown).toEqual([sid('a')])
    expect(second.unread).toEqual([sid('a')])
  })

  it('does not re-add a row the user closed while the flag stays raised', () => {
    const state = list([summary({ id: 'a', updatedAt: 1 })])
    const raised = statusOf({ a: { completionUnread: true } })
    const first = reduceDone(EMPTY_DONE, state, raised)
    const closed = dismissDone(first, sid('a'))
    expect(reduceDone(closed, state, raised).shown).toEqual([])
  })

  it('re-announces a session that finishes again after being closed', () => {
    const state = list([summary({ id: 'a', updatedAt: 1 })])
    const first = reduceDone(EMPTY_DONE, state, statusOf({ a: { completionUnread: true } }))
    const closed = dismissDone(first, sid('a'))
    const idle = reduceDone(closed, state, statusOf({ a: { completionUnread: false } }))
    const running = reduceDone(idle, state, statusOf({ a: { running: true } }))
    expect(running.shown).toEqual([])
    const again = reduceDone(running, state, statusOf({ a: { completionUnread: true } }))
    expect(again.shown).toEqual([sid('a')])
  })

  it('populates seenRunning from an empty Set, announces completion, and clears seenRunning', () => {
    const state = list([summary({ id: 'watched', updatedAt: 1 })])
    const seen = new Set<SessionId>()
    const running = reduceDone(EMPTY_DONE, state, statusOf({ watched: { running: true } }), seen)
    expect(running.shown).toEqual([])
    expect(seen.has(sid('watched'))).toBe(true)
    const finished = reduceDone(running, state, statusOf({ watched: { running: false } }), seen)
    expect(finished.shown).toEqual([sid('watched')])
    expect(finished.unread).toEqual([sid('watched')])
    expect(seen.has(sid('watched'))).toBe(false)
  })

  it('announces done when seenRunning has the session even if status facts become undefined', () => {
    const state = list([summary({ id: 'watched', updatedAt: 1 })])
    const seen = new Set<SessionId>()
    const running = reduceDone(EMPTY_DONE, state, statusOf({ watched: { running: true } }), seen)
    expect(seen.has(sid('watched'))).toBe(true)
    // Status map entry removed entirely once the turn completes.
    const finished = reduceDone(running, state, statusOf({}), seen)
    expect(finished.shown).toEqual([sid('watched')])
    expect(finished.unread).toEqual([sid('watched')])
    expect(seen.has(sid('watched'))).toBe(false)
  })

  it('does not announce done while pendingInteraction is set on the session', () => {
    const state = list([summary({ id: 'ask', updatedAt: 1 })])
    const seen = new Set<SessionId>()
    const running = reduceDone(EMPTY_DONE, state, statusOf({ ask: { running: true } }), seen)
    const paused = reduceDone(running, state, statusOf({
      ask: { running: false, pendingInteraction: pending('ask'), completionUnread: true },
    }), seen)
    expect(paused.shown).toEqual([])
    expect(paused.unread).toEqual([])
    // Still tracked in seenRunning so completing after the answer announces done.
    expect(seen.has(sid('ask'))).toBe(true)
    const completed = reduceDone(paused, state, statusOf({ ask: { running: false } }), seen)
    expect(completed.shown).toEqual([sid('ask')])
  })

  it('does not announce done while an unanswered card-mode question remains', () => {
    const state = list([summary({ id: 'ask', updatedAt: 1, projectionValues: questions(true) })])
    const seen = new Set<SessionId>()
    const running = reduceDone(EMPTY_DONE, state, statusOf({ ask: { running: true } }), seen)
    const paused = reduceDone(running, state, statusOf({ ask: { running: false, completionUnread: true } }), seen)
    expect(paused.shown).toEqual([])
    expect(paused.unread).toEqual([])
  })

  it('prunes seenRunning against list.ids even when stale entries remain in byId', () => {
    const kept = summary({ id: 'kept', updatedAt: 1 })
    const unlisted = summary({ id: 'unlisted', updatedAt: 2 })
    const state: SessionListState = {
      ids: [kept.id],
      byId: { [kept.id]: kept, [unlisted.id]: unlisted },
      phase: 'ready',
      projectionsBySession: {},
    }
    const seen = new Set<SessionId>([kept.id, unlisted.id])
    reduceDone(EMPTY_DONE, state, statusOf({ kept: { running: true } }), seen)
    expect(seen.has(kept.id)).toBe(true)
    expect(seen.has(unlisted.id)).toBe(false)
  })

  it('recordRunning captures running sessions before hydration completes', () => {
    const state = list([summary({ id: 'early-run', updatedAt: 1 })])
    const seen = new Set<SessionId>()
    recordRunning(state, statusOf({ 'early-run': { running: true } }), seen)
    expect(seen.has(sid('early-run'))).toBe(true)
    // Even if the session stops running right before hydration finishes, fold announces it.
    const folded = reduceDone(EMPTY_DONE, state, statusOf({ 'early-run': { running: false } }), seen)
    expect(folded.shown).toEqual([sid('early-run')])
  })

  it('keeps a main-view row closed while the session stays idle', () => {
    const state = list([summary({ id: 'watched', updatedAt: 1 })])
    const seen = new Set([sid('watched')])
    const finished = reduceDone(EMPTY_DONE, state, statusOf({ watched: { running: false } }), seen)
    const closed = dismissDone(finished, sid('watched'))
    expect(reduceDone(closed, state, statusOf({ watched: { running: false } }), seen).shown).toEqual([])
  })

  it('announces again when a main-view session runs and finishes a second time', () => {
    const state = list([summary({ id: 'watched', updatedAt: 1 })])
    const seen = new Set([sid('watched')])
    const first = reduceDone(EMPTY_DONE, state, statusOf({ watched: { running: false } }), seen)
    const again = reduceDone(first, state, statusOf({ watched: { running: true } }), seen)
    expect(again.shown).toEqual([])
    expect(again.unread).toEqual([])
    const second = reduceDone(again, state, statusOf({ watched: { running: false } }), seen)
    expect(second.shown).toEqual([sid('watched')])
  })

  it('does not announce an idle session this browser never saw running', () => {
    const state = list([summary({ id: 'asleep', updatedAt: 1 })])
    const seen = new Set<SessionId>()
    expect(reduceDone(EMPTY_DONE, state, statusOf({ asleep: { running: false } }), seen).shown).toEqual([])
  })

  it('moves a finished row out once the session runs again', () => {
    const state = list([summary({ id: 'a', updatedAt: 1 })])
    const first = reduceDone(EMPTY_DONE, state, statusOf({ a: { completionUnread: true } }))
    expect(reduceDone(first, state, statusOf({ a: { running: true } })).shown).toEqual([])
  })

  it('forgets a session that leaves the list', () => {
    const state = list([summary({ id: 'a', updatedAt: 1 })])
    const first = reduceDone(EMPTY_DONE, state, statusOf({ a: { completionUnread: true } }))
    const emptied = reduceDone(first, list([]), statusOf({}))
    expect(emptied.shown).toEqual([])
    expect(emptied.unread).toEqual([])
  })

  it('returns the same reference when nothing moved', () => {
    const state = list([summary({ id: 'a', updatedAt: 1 })])
    const first = reduceDone(EMPTY_DONE, state, statusOf({ a: { running: true } }))
    expect(reduceDone(first, state, statusOf({ a: { running: true } }))).toBe(first)
  })

  it('reports set equality across shown and unread without duplicate false positives', () => {
    const state = list([summary({ id: 'a', updatedAt: 1 })])
    const first = reduceDone(EMPTY_DONE, state, statusOf({ a: { completionUnread: true } }))
    expect(sameDone(first, { shown: [sid('a')], unread: [sid('a')] })).toBe(true)
    expect(sameDone(first, { shown: [sid('a')], unread: [] })).toBe(false)
    expect(sameDone(first, { shown: [], unread: [sid('a')] })).toBe(false)
    // Duplicate elements must not falsely match a distinct two-element array.
    expect(sameDone({ shown: [sid('a'), sid('a')], unread: [] }, { shown: [sid('a'), sid('b')], unread: [] })).toBe(false)
    expect(sameDone({ shown: [sid('a'), sid('a')], unread: [] }, { shown: [sid('a')], unread: [] })).toBe(true)
  })

  it('keeps a closed row hidden across a reload while the flag stays raised', () => {
    const state = list([summary({ id: 'a', updatedAt: 1 })])
    const raised = statusOf({ a: { completionUnread: true } })
    const closed = dismissDone(reduceDone(EMPTY_DONE, state, raised), sid('a'))
    const restored = JSON.parse(JSON.stringify(closed)) as typeof closed
    expect(reduceDone(restored, state, raised).shown).toEqual([])
  })

  it('announces a completion that happened while the bar was not loaded', () => {
    const state = list([summary({ id: 'a', updatedAt: 1 })])
    const raised = statusOf({ a: { completionUnread: true } })
    expect(reduceDone(EMPTY_DONE, state, raised).shown).toEqual([sid('a')])
  })

  it('never announces a subagent-origin completion', () => {
    const state = list([summary({ id: 'sub', origin: 'subagent', updatedAt: 1 })])
    const next = reduceDone(EMPTY_DONE, state, statusOf({ sub: { completionUnread: true } }))
    expect(next.shown).toEqual([])
    expect(next.unread).toEqual([])
  })

  it('does not wipe persisted rows while the session list is still arriving', () => {
    const arriving: SessionListState = { ...list([summary({ id: 'a', updatedAt: 1 })]), ids: [], byId: {}, phase: 'pending' }
    const state: DoneState = { shown: [sid('a')], unread: [sid('a')] }
    expect(reduceDone(state, arriving, statusOf({}))).toBe(state)
  })
})

describe('dismissDone & dismissAllDone', () => {
  it('removes only the named session and preserves unread', () => {
    const state: DoneState = { shown: [sid('a'), sid('b')], unread: [sid('a'), sid('b')] }
    const next = dismissDone(state, sid('a'))
    expect(next.shown).toEqual([sid('b')])
    expect(next.unread).toEqual([sid('a'), sid('b')])
  })

  it('returns the same reference for a session that is not shown', () => {
    const state: DoneState = { shown: [sid('a')], unread: [sid('a')] }
    expect(dismissDone(state, sid('z'))).toBe(state)
  })

  it('dismissAllDone clears shown while preserving unread', () => {
    const state: DoneState = { shown: [sid('a'), sid('b')], unread: [sid('a'), sid('b')] }
    const cleared = dismissAllDone(state)
    expect(cleared.shown).toEqual([])
    expect(cleared.unread).toEqual([sid('a'), sid('b')])
    expect(dismissAllDone(cleared)).toBe(cleared)
  })
})

describe('subagent activity belongs to its root', () => {
  it('keeps a root in the running group while its subagent runs', () => {
    const state = list([
      summary({ id: 'root', updatedAt: 1 }),
      summary({ id: 'child', origin: 'subagent', parentId: sid('root'), updatedAt: 2 }),
    ])
    const groups = classifyTasks(state, statusOf({
      root: { running: false },
      child: { running: true },
    }), new Set())
    expect(groups.running.map((row) => row.id)).toEqual(['root'])
    expect(groups.done).toEqual([])
  })

  it('reads a child row that is missing from ids but present in byId', () => {
    const root = summary({ id: 'root', updatedAt: 1 })
    const child = summary({ id: 'child', origin: 'subagent', parentId: sid('root'), updatedAt: 2 })
    const onlyRootIds = list([root])
    onlyRootIds.byId[child.id] = child
    expect(runningRoots(onlyRootIds, statusOf({ child: { running: true } })).has(sid('root'))).toBe(true)
    expect(waitingRoots(onlyRootIds, statusOf({ child: { pendingInteraction: pending('child') } })).has(sid('root'))).toBe(true)
  })

  it('attributes a grandchild run and wait to the outermost root', () => {
    const state = list([
      summary({ id: 'root', updatedAt: 1 }),
      summary({ id: 'mid', origin: 'subagent', parentId: sid('root'), updatedAt: 2 }),
      summary({ id: 'leaf', origin: 'subagent', parentId: sid('mid'), updatedAt: 3 }),
    ])
    expect([...runningRoots(state, statusOf({ leaf: { running: true } }))]).toEqual([sid('root')])
    expect([...waitingRoots(state, statusOf({ leaf: { pendingInteraction: pending('leaf') } }))]).toEqual([sid('root')])
  })

  it('rolls up non-running subagent pendingInteraction to the root waiting group', () => {
    const state = list([
      summary({ id: 'root', updatedAt: 1 }),
      summary({ id: 'child', origin: 'subagent', parentId: sid('root'), updatedAt: 2 }),
    ])
    const status = statusOf({
      root: { running: false, completionUnread: true },
      child: { running: false, pendingInteraction: pending('child') },
    })
    const groups = classifyTasks(state, status, new Set([sid('root')]))
    expect(groups.waiting.map((row) => row.id)).toEqual(['root'])
    expect(groups.done).toEqual([])
    expect(groups.running).toEqual([])
    // reduceDone must not announce root as done while child waits on user.
    const next = reduceDone(EMPTY_DONE, state, status, new Set([sid('root')]))
    expect(next.shown).toEqual([])
  })

  it('rolls up a subagent unanswered card-mode question to the root waiting group', () => {
    const state = list([
      summary({ id: 'root', updatedAt: 1 }),
      summary({ id: 'child', origin: 'subagent', parentId: sid('root'), updatedAt: 2, projectionValues: questions(true) }),
    ])
    const status = statusOf({ root: { running: false }, child: { running: false } })
    const groups = classifyTasks(state, status, new Set([sid('root')]))
    expect(groups.waiting.map((row) => row.id)).toEqual(['root'])
    expect(groups.done).toEqual([])
  })

  it('terminates cleanly on cyclic parentId links', () => {
    const cyclic = list([
      summary({ id: 'a', origin: 'subagent', parentId: sid('b'), updatedAt: 1 }),
      summary({ id: 'b', origin: 'subagent', parentId: sid('a'), updatedAt: 2 }),
      summary({ id: 'self', origin: 'subagent', parentId: sid('self'), updatedAt: 3 }),
    ])
    expect(runningRoots(cyclic, statusOf({ a: { running: true }, self: { running: true } })).size).toBe(0)
    expect(waitingRoots(cyclic, statusOf({ b: { pendingInteraction: pending('b') } })).size).toBe(0)
  })

  it('drops a root whose parent link left the list', () => {
    const state = list([summary({ id: 'orphan', origin: 'subagent', parentId: sid('gone'), updatedAt: 1 })])
    expect(runningRoots(state, statusOf({ orphan: { running: true } })).size).toBe(0)
  })

  it('does not announce a completion while the subtree still runs', () => {
    const state = list([
      summary({ id: 'root', updatedAt: 1 }),
      summary({ id: 'child', origin: 'subagent', parentId: sid('root'), updatedAt: 2 }),
    ])
    const seen = new Set([sid('root')])
    const busy = statusOf({ root: { running: false }, child: { running: true } })
    expect(reduceDone(EMPTY_DONE, state, busy, seen).shown).toEqual([])
    const idle = statusOf({ root: { running: false }, child: { running: false } })
    expect(reduceDone(reduceDone(EMPTY_DONE, state, busy, seen), state, idle, seen).shown).toEqual([sid('root')])
  })

  it('keeps a root out of the finished group an earlier fold announced', () => {
    const state = list([
      summary({ id: 'root', updatedAt: 1 }),
      summary({ id: 'child', origin: 'subagent', parentId: sid('root'), updatedAt: 2 }),
    ])
    const finishedFirst = reduceDone(EMPTY_DONE, state, statusOf({ root: { running: false } }), new Set([sid('root')]))
    expect(finishedFirst.shown).toEqual([sid('root')])
    const next = reduceDone(finishedFirst, state, statusOf({
      root: { running: false },
      child: { running: true },
    }))
    expect(next.shown).toEqual([])
    expect(next.unread).toEqual([])
  })

  it('announces a forked session completion on its root row only', () => {
    const state = list([
      summary({ id: 'root', updatedAt: 1 }),
      summary({ id: 'fork', parentId: sid('root'), updatedAt: 2 }),
    ])
    const seen = new Set<SessionId>()
    recordRunning(state, statusOf({ fork: { running: true } }), seen)
    expect([...seen]).toEqual([sid('root')])
    const next = reduceDone(EMPTY_DONE, state, statusOf({
      root: { running: false },
      fork: { running: false },
    }), seen)
    expect(next.shown).toEqual([sid('root')])
    expect(next.shown).not.toContain(sid('fork'))
  })
})

describe('unfinished background jobs keep a session running', () => {
  it('classifies an idle root that owns a running job as running', () => {
    const state = list([summary({ id: 'job-root', updatedAt: 1 })])
    const groups = classifyTasks(state, statusOf({}), new Set([sid('job-root')]), new Set([sid('job-root')]))
    expect(groups.running.map((row) => row.id)).toEqual(['job-root'])
    expect(groups.done).toEqual([])
  })

  it('rolls a subagent\'s running job up to its root row', () => {
    const state = list([
      summary({ id: 'root', updatedAt: 1 }),
      summary({ id: 'child', origin: 'subagent', parentId: sid('root'), updatedAt: 2 }),
    ])
    const groups = classifyTasks(state, statusOf({}), new Set(), new Set([sid('child')]))
    expect(groups.running.map((row) => row.id)).toEqual(['root'])
  })

  it('keeps an announced completion out of the finished group while a job runs', () => {
    const state = list([summary({ id: 'busy', updatedAt: 1 })])
    const busy = new Set([sid('busy')])
    const held = reduceDone(EMPTY_DONE, state, statusOf({ busy: { completionUnread: true } }), new Set(), busy)
    expect(held.shown).toEqual([])
    const earlier = reduceDone(EMPTY_DONE, state, statusOf({ busy: { completionUnread: true } }))
    expect(earlier.shown).toEqual([sid('busy')])
    const cleared = reduceDone(earlier, state, statusOf({}), new Set(), busy)
    expect(cleared.shown).toEqual([])
  })

  it('records a job-running session in seenRunning', () => {
    const state = list([summary({ id: 'busy', updatedAt: 1 })])
    const seen = new Set<SessionId>()
    recordRunning(state, statusOf({}), seen, new Set([sid('busy')]))
    expect([...seen]).toEqual([sid('busy')])
  })
})
