/**
 * Acknowledgement state for the finished group of the sidebar task bar.
 *
 * A finished session stays in the bar until the user closes it. The official
 * `completionUnread` flag is suppressed while the session is focused in the
 * main view, so a completion is announced on either signal — the official flag
 * rising, or the session's `running` flag falling after this browser saw it
 * running. The host persists this state in SQLite via the Rust sidecar
 * (`../store.ts`), so every browser and host restart see the same rows.
 */
import type { SessionListState } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionStatusSnapshot } from '@deepseek-ai/dsh-client-ui-session-status/client'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { EMPTY_BUSY } from './jobActivity.ts'
import { isTaskbarRoot, runningRoots, waitingRoots } from './tasks.ts'

/** Finished-group state, JSON-shaped so the host can store it. */
export interface DoneState {
  /** Sessions shown in the finished group until closed. */
  readonly shown: readonly SessionId[]
  /**
   * Sessions whose current completion this bar has already announced. Keeps a
   * closed row from re-appearing while the session stays idle; cleared once
   * the session runs again or leaves the list.
   */
  readonly unread: readonly SessionId[]
}

/** Nothing finished and nothing observed yet. */
export const EMPTY_DONE: DoneState = { shown: [], unread: [] }

/** Same-origin host endpoint serving the persisted finished-group state. */
export const DONE_PATH = '/plugins/dsh-sidebar-taskbar/done'

/**
 * Record currently running roots into `seenRunning` immediately — safe to call
 * even before initial host hydration completes so main-view turns that start
 * (or finish) while `GET` is in flight are never missed.
 */
export function recordRunning(
  list: SessionListState,
  status: SessionStatusSnapshot,
  seenRunning: Set<SessionId>,
  busyJobs: ReadonlySet<SessionId> = EMPTY_BUSY,
): void {
  if (list.phase === 'ready') {
    const listedIds = new Set(list.ids)
    for (const id of [...seenRunning]) {
      const summary = list.byId[id]
      if (!listedIds.has(id) || summary === undefined || !isTaskbarRoot(list, summary)) {
        seenRunning.delete(id)
      }
    }
  }
  for (const id of runningRoots(list, status, busyJobs)) {
    seenRunning.add(id)
  }
}

/**
 * Fold one live snapshot pair into the finished-group state.
 * @param state - current finished-group state.
 * @param list - live sessions list snapshot (only ready snapshots mutate state).
 * @param status - live unified UI status snapshot.
 * @param seenRunning - sessions this browser has observed running.
 * @returns the next state, or the same reference when nothing changed.
 */
export function reduceDone(
  state: DoneState,
  list: SessionListState,
  status: SessionStatusSnapshot,
  seenRunning: Set<SessionId> = new Set(),
  busyJobs: ReadonlySet<SessionId> = EMPTY_BUSY,
): DoneState {
  // A list still arriving is empty, not truly empty: folding it would drop
  // persisted rows before the session list hydrates.
  if (list.phase !== 'ready') return state
  const shown = new Set(state.shown)
  const announced = new Set(state.unread)
  const running = runningRoots(list, status, busyJobs)
  const waiting = waitingRoots(list, status)
  const listedIds = new Set(list.ids)
  for (const id of [...seenRunning]) {
    if (!listedIds.has(id) || list.byId[id] === undefined) seenRunning.delete(id)
  }
  for (const id of list.ids) {
    const summary = list.byId[id]
    if (summary === undefined || !isTaskbarRoot(list, summary)) {
      shown.delete(id)
      announced.delete(id)
      seenRunning.delete(id)
      continue
    }
    if (running.has(id)) {
      // Running again: the last completion is spent, a new one will be owed.
      shown.delete(id)
      announced.delete(id)
      seenRunning.add(id)
      continue
    }
    if (waiting.has(id)) {
      // Waiting on user input (root or subagent): do not announce done.
      continue
    }
    const facts = status.get(id)
    if (announced.has(id)) {
      seenRunning.delete(id)
      continue
    }
    // Check seenRunning BEFORE bailing on facts === undefined: an idle
    // main-view session may drop its status map entry once its turn ends.
    const wasRunning = seenRunning.has(id)
    if (!wasRunning && facts === undefined) continue
    // shortcut: a turn that ends while this page is closed leaves neither
    // signal here, so only the official completionUnread flag can cover it.
    if (wasRunning || facts?.completionUnread === true) {
      shown.add(id)
      announced.add(id)
      seenRunning.delete(id)
    }
  }
  const next: DoneState = {
    shown: list.ids.filter(id => shown.has(id)),
    unread: list.ids.filter(id => announced.has(id)),
  }
  return sameDone(state, next) ? state : next
}

/** Remove one session from the finished group, preserving `unread`. */
export function dismissDone(state: DoneState, id: SessionId): DoneState {
  if (!state.shown.includes(id)) return state
  return { shown: state.shown.filter(other => other !== id), unread: state.unread }
}

/** Clear all currently shown finished rows, preserving `unread`. */
export function dismissAllDone(state: DoneState): DoneState {
  if (state.shown.length === 0) return state
  return { shown: [], unread: state.unread }
}

/** Compare two states member by member as deduplicated sets. */
export function sameDone(left: DoneState, right: DoneState): boolean {
  return sameIds(left.shown, right.shown) && sameIds(left.unread, right.unread)
}

function sameIds(left: readonly SessionId[], right: readonly SessionId[]): boolean {
  const leftSet = new Set(left)
  const rightSet = new Set(right)
  if (leftSet.size !== rightSet.size) return false
  for (const id of leftSet) {
    if (!rightSet.has(id)) return false
  }
  return true
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isIdArray(value: unknown): value is SessionId[] {
  return Array.isArray(value) && value.every(id => typeof id === 'string')
}

/** Validate an unknown JSON payload as a `DoneState`. */
export function parseDoneState(value: unknown): DoneState | undefined {
  if (!isRecord(value)) return undefined
  if (!isIdArray(value['shown']) || !isIdArray(value['unread'])) return undefined
  return { shown: value['shown'], unread: value['unread'] }
}

/** Read the finished-group state persisted on the host. */
export async function loadDone(): Promise<DoneState> {
  const response = await fetch(DONE_PATH, { credentials: 'same-origin' })
  if (!response.ok) throw new Error(`taskbar: done state read failed (${response.status})`)
  const parsed = parseDoneState(await response.json() as unknown)
  if (parsed === undefined) throw new Error('taskbar: malformed done state payload')
  return parsed
}

/** Persist the finished-group state in the host SQLite database. */
export async function saveDone(state: DoneState): Promise<void> {
  const response = await fetch(DONE_PATH, {
    method: 'PUT',
    credentials: 'same-origin',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(state),
  })
  if (!response.ok) throw new Error(`taskbar: done state write failed (${response.status})`)
}

/** Single-flight latest-state writer preventing out-of-order PUT races. */
export interface SaveQueue {
  enqueue(
    state: DoneState,
    onSaved?: (saved: DoneState) => void,
    onError?: (error: unknown) => void,
  ): void
  cancel(): void
}

interface QueuedWrite {
  state: DoneState
  onSaved?: (saved: DoneState) => void
  onError?: (error: unknown) => void
}

/**
 * Create a serialized single-flight queue that coalesces intermediate writes
 * into the latest state so slower earlier PUTs can never overwrite newer ones.
 */
export function createSaveQueue(writer: (state: DoneState) => Promise<void> = saveDone): SaveQueue {
  let inFlight = false
  let cancelled = false
  let pending: QueuedWrite | undefined

  const drain = async (): Promise<void> => {
    if (inFlight) return
    inFlight = true
    try {
      while (!cancelled && pending !== undefined) {
        const next = pending
        pending = undefined
        try {
          await writer(next.state)
          if (!cancelled) next.onSaved?.(next.state)
        } catch (error: unknown) {
          if (!cancelled) next.onError?.(error)
        }
      }
    } finally {
      inFlight = false
    }
  }

  return {
    enqueue(state, onSaved, onError) {
      if (cancelled) return
      pending = { state, onSaved, onError }
      void drain()
    },
    cancel() {
      cancelled = true
      pending = undefined
    },
  }
}
