/**
 * Polls the host-side list of sessions that own unfinished background jobs.
 * The task bar treats those sessions as running (a background job the user
 * started is still work in progress, even after the turn ended).
 *
 * shortcut: polls the host route every 1.5s while a subscriber is attached,
 * switch to an event stream if instant updates matter.
 */
import type { SessionId } from '@deepseek-ai/dsh-session'

/** Same-origin host endpoint listing sessions with running/stopping jobs. */
export const JOBS_PATH = '/plugins/dsh-sidebar-taskbar/jobs'

/** Shared empty snapshot so an absent source keeps a stable identity. */
export const EMPTY_BUSY: ReadonlySet<SessionId> = new Set()

/** Snapshot source of the sessions that own unfinished background jobs. */
export interface JobActivitySource {
  getSnapshot(): ReadonlySet<SessionId>
  subscribe(listener: () => void): () => void
}

/** Validate a host payload into the busy-session set, or undefined when malformed. */
export function parseBusy(value: unknown): ReadonlySet<SessionId> | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const sessions = (value as { sessions?: unknown }).sessions
  if (!Array.isArray(sessions) || !sessions.every(item => typeof item === 'string')) return undefined
  return new Set(sessions as SessionId[])
}

function sameSet(left: ReadonlySet<SessionId>, right: ReadonlySet<SessionId>): boolean {
  if (left.size !== right.size) return false
  for (const id of left) if (!right.has(id)) return false
  return true
}

/**
 * Create the polling source. Polling runs only while at least one subscriber
 * is attached and the page is visible.
 * @param pollMs - polling interval in milliseconds.
 * @param fetcher - fetch implementation (tests inject a stub).
 */
export function createJobActivitySource(pollMs = 1500, fetcher: typeof fetch = fetch): JobActivitySource {
  let current: ReadonlySet<SessionId> = EMPTY_BUSY
  const listeners = new Set<() => void>()
  let timer: ReturnType<typeof setInterval> | undefined
  let inFlight = false

  const refresh = async (): Promise<void> => {
    if (inFlight) return
    inFlight = true
    try {
      const response = await fetcher(JOBS_PATH, { credentials: 'same-origin' })
      if (!response.ok) return
      const next = parseBusy(await response.json() as unknown)
      if (next === undefined || sameSet(current, next)) return
      current = next
      for (const listener of [...listeners]) listener()
    } catch {
      // Keep the last known set; a transient host failure must not hide rows.
    } finally {
      inFlight = false
    }
  }

  const tick = (): void => {
    if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return
    void refresh()
  }

  const onVisibility = (): void => { tick() }

  return {
    getSnapshot: () => current,
    subscribe(listener) {
      listeners.add(listener)
      if (listeners.size === 1) {
        void refresh()
        timer = setInterval(tick, pollMs)
        if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisibility)
      }
      return () => {
        listeners.delete(listener)
        if (listeners.size > 0) return
        if (timer !== undefined) clearInterval(timer)
        timer = undefined
        if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisibility)
      }
    },
  }
}
