/**
 * Pure task classification for the sidebar task bar. One row per Session that
 * currently signals activity, from the official unified UI status source:
 * waiting for a reply (amber) or running (red). The finished (green) group
 * comes from the caller's acknowledgement state instead, because the official
 * completion flag is cleared by the harness as soon as the session is opened.
 * Waiting outranks running — the user owes an answer and should see it first
 * in its own group.
 */
import type { SessionListState, SessionSummary } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionStatusSnapshot } from '@deepseek-ai/dsh-client-ui-session-status/client'
import type { SessionId } from '@deepseek-ai/dsh-session'

/** One task-bar row. */
export interface TaskRow {
  /** The session id (jump target). */
  id: SessionId
  /** Human-facing session label. */
  title: string
}

/**
 * Whether one Session is a subagent child rather than a conversation of its own.
 *
 * The bar lists conversations a human acts on, so a subagent's running, waiting,
 * or finished state belongs to its parent's row, not to a row of its own. The
 * test is the durable `origin` marker, the same one the official workspace
 * browser filters on.
 * @param session - one Session list row.
 * @returns whether the row is subagent-origin.
 */
export function isSubagentSession(session: SessionSummary): boolean {
  return session.origin === 'subagent'
}

/**
 * Root conversations that count as running, including work their subagent
 * descendants are still doing.
 *
 * A root's own `running` flag says nothing about the children it started: the
 * turn that spawned them ends when the tool call returns, which can be well
 * before those children finish. A conversation whose descendants still run has
 * not finished its round, so the bar keeps it in the running group and holds
 * back its completion announcement.
 *
 * A child row may be absent from `ids` while still present in `byId` (the
 * official list carries the Host's list order, while the subagent catalog
 * projects children into `byId` only), so this reads `byId`. Live status wins
 * over the row's own flag, as it does in the official subagent catalog.
 * @param list - the sessions list snapshot; `parentId` links form the tree.
 * @param status - the `uiSession.sessionStatus` snapshot.
 * @returns ids of roots that run themselves or have a running descendant.
 */
export function runningRoots(
  list: SessionListState,
  status: SessionStatusSnapshot,
): ReadonlySet<SessionId> {
  const running = new Set<SessionId>()
  for (const row of Object.values(list.byId)) {
    if ((status.get(row.id)?.running ?? row.running) !== true) continue
    if (!isSubagentSession(row)) {
      running.add(row.id)
      continue
    }
    const root = rootOf(list, row)
    if (root !== undefined) running.add(root)
  }
  return running
}

/**
 * Walk `parentId` links up to the first conversation that is not a subagent.
 * @param list - the sessions list snapshot.
 * @param start - the subagent row to start from.
 * @returns the root conversation, or `undefined` when a link leaves the list
 *   or the chain loops.
 */
function rootOf(list: SessionListState, start: SessionSummary): SessionId | undefined {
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
  return summary?.id
}

/** The three task-bar groups, in display order. */
export interface TaskGroups {
  /** Finished outside the main view and not yet closed — green, newest first. */
  done: TaskRow[]
  /** Currently running, running descendants included — red, oldest first. */
  running: TaskRow[]
  /** Waiting for a reply (pending interaction) — amber, oldest first. */
  waiting: TaskRow[]
}

/**
 * Classify the Session list snapshot and the unified UI status snapshot into
 * the three task-bar groups.
 *
 * The finished group is not read from the status snapshot: `completionUnread`
 * is the harness's own acknowledgement, which opening a session clears. The
 * caller passes the ids its acknowledgement state still holds, so a finished
 * row survives the click that opens its conversation. Subagent-origin sessions
 * are excluded from every group; a root with running descendants is running
 * ({@link runningRoots}).
 * @param list - the sessions list snapshot (titles and update order).
 * @param status - the `uiSession.sessionStatus` snapshot: per-Session running
 *   and pending-interaction facts.
 * @param finished - ids the caller still owes a look at.
 * @returns the three groups (each empty when nothing signals).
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
  for (const id of list.ids) {
    const summary = list.byId[id]
    if (summary === undefined || isSubagentSession(summary)) continue
    const facts = status.get(id)
    const row: TaskRow = { id, title: summary.displayTitle }
    if (facts?.pendingInteraction !== undefined) {
      waiting.push(row)
    } else if (busy.has(id)) {
      running.push(row)
    } else if (finished.has(id)) {
      done.push(row)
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
