/**
 * Pure task classification for the sidebar task bar. One row per main
 * conversation that currently signals activity, from the official unified UI
 * status source: waiting for a reply (amber) or running (red). The finished
 * group comes from the caller's acknowledgement state instead, because the
 * official completion flag is cleared as soon as the session is opened.
 * Waiting outranks running — the user owes an answer and should see it first.
 */
import type { SessionListState, SessionSummary } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionStatusSnapshot } from '@deepseek-ai/dsh-client-ui-session-status/client'
import type { SessionId } from '@deepseek-ai/dsh-session'
// Brings the userQuestions projection entry into SessionProjectionSummaryValues.
import type {} from '@deepseek-ai/dsh-user-questions/types'

/** One task-bar row. */
export interface TaskRow {
  /** The session id (jump target). */
  id: SessionId
  /** Human-facing session label. */
  title: string
  /** Whether the finished turn ended with an error (`completionFailed === true`). */
  failed?: boolean
  /** Whether this session is currently active in the main view. */
  active?: boolean
}

/**
 * Whether one Session is a subagent child rather than a conversation of its own.
 * Uses the durable `origin` marker, matching the official workspace browser.
 */
export function isSubagentSession(session: SessionSummary): boolean {
  return session.origin === 'subagent'
}

function isTaskConsole(session: SessionSummary): boolean {
  const values = session.projectionValues
  const preset = values && 'agentPreset' in values ? values.agentPreset : undefined
  return preset === 'task-console-global' || preset === 'task-console-project' || preset === 'task-exec'
}

export function isTaskbarRoot(session: SessionSummary): boolean {
  return !isSubagentSession(session) && !isTaskConsole(session)
}

/**
 * Whether the Session still holds an unanswered ask_user_question card. Cards
 * mode leaves the question pending (in the projection's active list) while the
 * turn continues or ends, so no pendingInteraction exists for it.
 */
export function hasPendingQuestions(session: SessionSummary): boolean {
  return (session.projectionValues?.userQuestions?.active.length ?? 0) > 0
}

/**
 * Walk `parentId` links up to the first conversation that is not a subagent.
 * Returns `undefined` when a parent link leaves the list or cycles.
 */
function rootOf(list: SessionListState, start: SessionSummary): SessionId | undefined {
  if (!isSubagentSession(start)) return isTaskConsole(start) ? undefined : start.id
  const visited = new Set<SessionId>()
  let summary: SessionSummary | undefined = start
  while (summary !== undefined && isSubagentSession(summary)) {
    const parent: SessionSummary | undefined = summary.parentId === undefined
      ? undefined
      : list.byId[summary.parentId]
    if (parent === undefined || visited.has(summary.id)) return undefined
    visited.add(summary.id)
    summary = parent
  }
  return summary && !isTaskConsole(summary) ? summary.id : undefined
}

/**
 * Root conversations that count as running, including work their subagent
 * descendants are still doing. Reads `byId` because subagent rows may be
 * projected into `byId` without appearing in `ids`.
 */
export function runningRoots(
  list: SessionListState,
  status: SessionStatusSnapshot,
): ReadonlySet<SessionId> {
  const running = new Set<SessionId>()
  for (const row of Object.values(list.byId)) {
    if ((status.get(row.id)?.running ?? row.running) !== true) continue
    const root = rootOf(list, row)
    if (root !== undefined) running.add(root)
  }
  return running
}

/**
 * Root conversations waiting on user input, including any subagent descendant
 * with a pending interaction or an unanswered question card (so a root blocked
 * on a subagent question does not falsely look finished).
 */
export function waitingRoots(
  list: SessionListState,
  status: SessionStatusSnapshot,
): ReadonlySet<SessionId> {
  const waiting = new Set<SessionId>()
  for (const row of Object.values(list.byId)) {
    if (status.get(row.id)?.pendingInteraction === undefined && !hasPendingQuestions(row)) continue
    const root = rootOf(list, row)
    if (root !== undefined) waiting.add(root)
  }
  return waiting
}

/** The three task-bar groups, in display order. */
export interface TaskGroups {
  /** Finished and not yet closed — newest first. */
  done: TaskRow[]
  /** Currently running, running descendants included — oldest first. */
  running: TaskRow[]
  /** Waiting for a reply (root or subagent pending interaction) — oldest first. */
  waiting: TaskRow[]
}

/**
 * Classify the Session list snapshot and the unified UI status snapshot into
 * the three task-bar groups. Subagent-origin rows are rolled up to their root.
 */
export function classifyTasks(
  list: SessionListState,
  status: SessionStatusSnapshot,
  finished: ReadonlySet<SessionId>,
): TaskGroups {
  const done: TaskRow[] = []
  const running: TaskRow[] = []
  const waiting: TaskRow[] = []
  const busy = runningRoots(list, status)
  const pendingSet = waitingRoots(list, status)
  for (const id of list.ids) {
    const summary = list.byId[id]
    if (summary === undefined || !isTaskbarRoot(summary)) continue
    const facts = status.get(id)
    const active = (summary.retainedBy.mainView ?? 0) > 0
    const row: TaskRow = active
      ? { id, title: summary.displayTitle, active: true }
      : { id, title: summary.displayTitle }
    if (pendingSet.has(id)) {
      waiting.push(row)
    } else if (busy.has(id)) {
      running.push(row)
    } else if (finished.has(id)) {
      done.push(facts?.completionFailed === true ? { ...row, failed: true } : row)
    }
  }
  const byUpdatedAt = (rows: TaskRow[], newestFirst: boolean): TaskRow[] =>
    [...rows].sort((left, right) => {
      const a = list.byId[left.id]?.updatedAt ?? 0
      const b = list.byId[right.id]?.updatedAt ?? 0
      return newestFirst ? b - a : a - b
    })
  return {
    done: byUpdatedAt(done, true),
    running: byUpdatedAt(running, false),
    waiting: byUpdatedAt(waiting, false),
  }
}
