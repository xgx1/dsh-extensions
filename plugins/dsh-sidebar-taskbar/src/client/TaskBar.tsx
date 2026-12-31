/**
 * Sidebar task bar: three collapsible groups (waiting-for-reply, running,
 * finished) above the workspace browser. Uses only DSH semantic CSS
 * tokens so it adapts natively to Dracula, Dark, and Light themes. Auto-hides
 * when the sidebar collapses to a narrow rail or `[data-sidebar-collapsed]`.
 */
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { SessionListState } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionStatusSnapshot } from '@deepseek-ai/dsh-client-ui-session-status/client'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { classifyTasks, type TaskRow } from './tasks.ts'
import { EMPTY_BUSY } from './jobActivity.ts'
import { TaskBarPrefetcher, type RetainedSessionRef } from './prefetch.ts'
import {
  createSaveQueue,
  dismissAllDone,
  dismissDone,
  EMPTY_DONE,
  loadDone,
  parseDoneState,
  recordRunning,
  reduceDone,
  sameDone,
  saveDone,
  type DoneState,
  type SaveQueue,
} from './dismissals.ts'

/** Read-only observable source of one snapshot. */
export interface SnapshotSource<Value> {
  getSnapshot(): Value
  subscribe(callback: () => void): () => void
}

/** Sessions face the bar needs (structural, duck-typed against ctx.sessions and uiSession). */
export interface TaskBarSessions {
  list: SnapshotSource<SessionListState>
  /** Unified UI status snapshot from the `uiSession` client service. */
  status: SnapshotSource<SessionStatusSnapshot>
  /** Sessions owning unfinished background jobs (optional; absent = none). */
  jobs?: SnapshotSource<ReadonlySet<SessionId>>
  open(id: SessionId): void
  /** Optional non-activating background retention keeping visible taskbar sessions warm. */
  retain?(id: SessionId): RetainedSessionRef
}

/** A right-clicked task row, shaped for the shell's `contextMenus` session target. */
export interface SessionMenuTarget {
  kind: 'session'
  value: { sessionId: SessionId; displayTitle: string }
}

/** Opens the shell context menu for one task row; false keeps the browser default menu. */
export type OpenRowMenu = (target: SessionMenuTarget, point: { x: number; y: number }) => boolean

/** Semantic group identifier. */
export type TaskGroupKind = 'done' | 'running' | 'waiting'

/** Host persistence lifecycle state. */
export type PersistenceState = 'loading' | 'ready' | 'offline'

/** Sidebar column width below which the rail is considered collapsed. */
const COLLAPSED_WIDTH = 100

/** BroadcastChannel name for cross-tab finished-group consistency. */
const CHANNEL_NAME = 'dsh-sidebar-taskbar'

/** Bounded backoff retry parameters for failed initial/visibility GET. */
const RETRY_BASE_MS = 2000
const RETRY_MAX_MS = 30_000
const RETRY_MAX_ATTEMPTS = 8

/** Group copy (product copy is Chinese). */
const GROUP_LABELS: Record<TaskGroupKind, string> = {
  done: '运行结束',
  running: '运行中',
  waiting: '等待回复',
}

const CLOSE_LABEL = '关闭'
const CLEAR_LABEL = '清空'
const NAV_LABEL = '会话任务栏'

/**
 * Deduplicated head stylesheet injected once by `mount.tsx`.
 * Zero hardcoded hex/rgb values — uses only `--dsw-*` / `--dsh-*` theme tokens.
 */
export const TASKBAR_CSS = [
  '[data-sidebar-collapsed="true"] [data-dsh-taskbar-anchor],[data-sidebar-collapsed="true"] [data-dsh-taskbar]{display:none!important;}',
  '[data-dsh-taskbar]{',
  'display:flex;flex-direction:column;min-width:0;box-sizing:border-box;',
  'padding:6px var(--dsh-sidebar-paint-inset,6px);',
  'background:transparent;',
  'border-bottom:var(--dsh-hairline-width,1px) solid var(--dsw-alias-border-l1);',
  '}',
  '[data-dsh-taskbar] .dsh-tb-group + .dsh-tb-group{margin-top:6px;}',
  '[data-dsh-taskbar] .dsh-tb-group-header{',
  'display:flex;align-items:center;gap:4px;min-height:22px;margin-bottom:2px;',
  'padding-inline-start:calc(var(--dsh-sidebar-row-padding,12px) - var(--dsh-sidebar-paint-inset,6px));',
  'padding-inline-end:2px;',
  '}',
  '[data-dsh-taskbar] .dsh-tb-group-toggle{',
  'display:inline-flex;align-items:center;gap:5px;flex:1;min-width:0;',
  'padding:2px 4px;margin-inline-start:-4px;border:none;',
  'border-radius:var(--dsw-radius-sm,4px);background:transparent;',
  'color:var(--dsw-alias-label-secondary);font:inherit;font-size:11px;',
  'font-weight:500;line-height:16px;text-align:left;cursor:pointer;',
  'transition:background-color 120ms ease,color 120ms ease;',
  '}',
  '[data-dsh-taskbar] .dsh-tb-chevron{',
  'flex:none;color:var(--dsw-alias-label-tertiary);',
  'transition:transform 140ms cubic-bezier(0.22,1,0.36,1);',
  '}',
  '[data-dsh-taskbar] .dsh-tb-group-toggle[aria-expanded="false"] .dsh-tb-chevron{',
  'transform:rotate(-90deg);',
  '}',
  '[data-dsh-taskbar] .dsh-tb-count{',
  'font-variant-numeric:tabular-nums;font-size:11px;line-height:16px;',
  'padding:0 5px;min-width:16px;text-align:center;border-radius:999px;',
  'color:var(--dsw-alias-label-tertiary);',
  'background:color-mix(in srgb,var(--dsw-alias-border-l1) 50%,transparent);',
  '}',
  '[data-dsh-taskbar] .dsh-tb-clear{',
  'flex:none;padding:1px 6px;border:none;border-radius:var(--dsw-radius-sm,4px);',
  'background:transparent;color:var(--dsw-alias-label-tertiary);',
  'font:inherit;font-size:11px;line-height:16px;cursor:pointer;',
  'transition:background-color 120ms ease,color 120ms ease;',
  '}',
  '[data-dsh-taskbar] .dsh-tb-list{',
  'list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:1px;',
  '}',
  '[data-dsh-taskbar] .dsh-tb-row-wrap{',
  'display:flex;align-items:center;gap:2px;min-height:28px;min-width:0;box-sizing:border-box;',
  'border-radius:var(--dsw-radius-md,6px);border:1px solid transparent;',
  'padding-inline-start:calc(var(--dsh-sidebar-row-padding,12px) - var(--dsh-sidebar-paint-inset,6px));',
  'padding-inline-end:2px;',
  'transition:background-color 120ms ease,border-color 120ms ease;',
  '}',
  '[data-dsh-taskbar] .dsh-tb-row-wrap[data-taskbar-active="true"]{',
  'background:color-mix(in srgb,var(--dsw-alias-brand-primary) 12%,transparent);',
  'border-color:color-mix(in srgb,var(--dsw-alias-brand-primary) 38%,transparent);',
  '}',
  '[data-dsh-taskbar] .dsh-tb-row{',
  'display:flex;align-items:center;gap:var(--dsh-sidebar-label-gap,8px);',
  'flex:1;min-width:0;min-height:26px;padding:3px 4px 3px 0;border:none;',
  'border-radius:var(--dsw-radius-md,6px);background:transparent;',
  'font:inherit;font-size:13px;line-height:20px;color:var(--dsw-alias-label-primary);',
  'text-align:left;cursor:pointer;',
  '}',
  '[data-dsh-taskbar] .dsh-tb-row:active,',
  '[data-dsh-taskbar] .dsh-tb-close:active,',
  '[data-dsh-taskbar] .dsh-tb-group-toggle:active,',
  '[data-dsh-taskbar] .dsh-tb-clear:active{',
  'background:var(--dsw-alias-interactive-bg-active);',
  '}',
  '[data-dsh-taskbar] .dsh-tb-icon{',
  'flex:none;display:inline-flex;align-items:center;justify-content:center;',
  'width:14px;height:14px;',
  '}',
  '[data-dsh-taskbar] .dsh-tb-icon[data-status="done"]{color:var(--dsw-alias-state-success-primary);}',
  '[data-dsh-taskbar] .dsh-tb-icon[data-status="failed"]{color:var(--dsw-alias-state-error-primary);}',
  '[data-dsh-taskbar] .dsh-tb-icon[data-status="running"]{color:var(--dsw-alias-state-error-primary);}',
  '[data-dsh-taskbar] .dsh-tb-icon[data-status="waiting"]{color:var(--dsw-alias-state-warn-label,var(--dsw-alias-state-warn-primary));}',
  '@keyframes dsh-tb-pulse{0%,100%{opacity:0.25;transform:scale(0.9);}50%{opacity:0.65;transform:scale(1.12);}}',
  '[data-dsh-taskbar] .dsh-tb-pulse-ring{',
  'transform-box:fill-box;transform-origin:center;',
  'animation:dsh-tb-pulse 1.8s cubic-bezier(0.22,1,0.36,1) infinite;',
  '}',
  '[data-dsh-taskbar] .dsh-tb-title{',
  'flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;',
  '}',
  '[data-dsh-taskbar] .dsh-tb-close{',
  'display:inline-flex;align-items:center;justify-content:center;flex:none;',
  'width:24px;height:24px;padding:0;border:none;border-radius:var(--dsw-radius-sm,4px);',
  'background:transparent;color:var(--dsw-alias-label-tertiary);cursor:pointer;',
  'transition:background-color 120ms ease,color 120ms ease;',
  '}',
  '@media (hover: hover){',
  '[data-dsh-taskbar] .dsh-tb-group-toggle:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary);}',
  '[data-dsh-taskbar] .dsh-tb-clear:hover{background:var(--dsw-alias-interactive-bg-hover-danger,var(--dsw-alias-interactive-bg-hover));color:var(--dsw-alias-state-error-primary);}',
  '[data-dsh-taskbar] .dsh-tb-row-wrap:hover{background:var(--dsw-alias-interactive-bg-hover);}',
  '[data-dsh-taskbar] .dsh-tb-row-wrap[data-taskbar-active="true"]:hover{background:color-mix(in srgb,var(--dsw-alias-brand-primary) 16%,transparent);}',
  '[data-dsh-taskbar] .dsh-tb-close:hover{background:var(--dsw-alias-interactive-bg-hover-danger,var(--dsw-alias-interactive-bg-hover));color:var(--dsw-alias-state-error-primary);}',
  '}',
  '[data-dsh-taskbar] :is(.dsh-tb-group-toggle,.dsh-tb-clear,.dsh-tb-row,.dsh-tb-close):focus-visible{',
  'outline:2px solid var(--dsw-alias-brand-primary);outline-offset:-2px;',
  '}',
  '@media (prefers-reduced-motion: reduce){',
  '[data-dsh-taskbar] .dsh-tb-pulse-ring{animation:none;opacity:0.35;}',
  '[data-dsh-taskbar] :is(.dsh-tb-chevron,.dsh-tb-group-toggle,.dsh-tb-clear,.dsh-tb-row-wrap,.dsh-tb-close){transition:none;}',
  '}',
].join('')

function StatusIcon({ kind, failed }: { kind: TaskGroupKind; failed?: boolean }) {
  const status = kind === 'done' && failed === true ? 'failed' : kind
  if (status === 'done') {
    return (
      <span className="dsh-tb-icon" data-status="done" aria-hidden="true">
        <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" focusable="false">
          <circle cx="8" cy="8" r="6" fill="none" stroke="currentColor" strokeWidth="1.75" />
          <path d="M5.4 8.2L7.2 10l3.5-3.8" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </span>
    )
  }
  if (status === 'failed') {
    return (
      <span className="dsh-tb-icon" data-status="failed" aria-hidden="true">
        <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" focusable="false">
          <circle cx="8" cy="8" r="6" fill="none" stroke="currentColor" strokeWidth="1.75" />
          <path d="M8 5.1v3.4" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" />
          <circle cx="8" cy="11" r="0.85" fill="currentColor" />
        </svg>
      </span>
    )
  }
  if (status === 'running') {
    return (
      <span className="dsh-tb-icon" data-status="running" aria-hidden="true">
        <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" focusable="false">
          <circle className="dsh-tb-pulse-ring" cx="8" cy="8" r="5.5" fill="none" stroke="currentColor" strokeWidth="1.75" />
          <circle cx="8" cy="8" r="2.8" fill="currentColor" />
        </svg>
      </span>
    )
  }
  return (
    <span className="dsh-tb-icon" data-status="waiting" aria-hidden="true">
      <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" focusable="false">
        <circle cx="8" cy="8" r="6" fill="none" stroke="currentColor" strokeWidth="1.75" />
        <path d="M8 4.8V8l2.2 1.4" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    </span>
  )
}

function statusDescription(kind: TaskGroupKind, failed?: boolean): string {
  if (kind === 'done') return failed === true ? '运行失败' : '运行结束'
  if (kind === 'running') return '运行中'
  return '等待回复'
}

/** Props for one collapsible task-bar group. */
export interface GroupProps {
  kind: TaskGroupKind
  label: string
  rows: TaskRow[]
  collapsed?: boolean
  onToggle?: () => void
  onJump: (id: SessionId) => void
  onDismiss?: (id: SessionId, index: number) => void
  onClear?: () => void
  /** Right-click hook for rows; omitted keeps the browser menu. */
  openMenu?: OpenRowMenu
}

/** One collapsible group of task rows (exported for static and interactive render tests). */
export function Group({
  kind,
  label,
  rows,
  collapsed = false,
  onToggle,
  onJump,
  onDismiss,
  onClear,
  openMenu,
}: GroupProps) {
  if (rows.length === 0) return null
  const headingId = `dsh-tb-heading-${kind}`
  const listId = `dsh-tb-list-${kind}`
  return (
    <section className="dsh-tb-group" data-taskbar-group={kind} aria-labelledby={headingId}>
      <div className="dsh-tb-group-header">
        <button
          type="button"
          id={headingId}
          className="dsh-tb-group-toggle"
          data-taskbar-group-toggle={kind}
          aria-expanded={!collapsed}
          aria-controls={listId}
          onClick={onToggle}
        >
          <svg
            className="dsh-tb-chevron"
            viewBox="0 0 16 16"
            width="12"
            height="12"
            aria-hidden="true"
            focusable="false"
          >
            <path
              d="M4.5 6.2L8 9.8l3.5-3.6"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.75"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
          <span>{label}</span>
          <span className="dsh-tb-count" data-taskbar-count={kind}>{rows.length}</span>
        </button>
        {onClear !== undefined && rows.length > 1 ? (
          <button
            type="button"
            className="dsh-tb-clear"
            data-taskbar-clear=""
            onClick={onClear}
            aria-label={`${CLEAR_LABEL}全部${label}任务`}
          >
            {CLEAR_LABEL}
          </button>
        ) : null}
      </div>
      {collapsed ? null : (
        <ul id={listId} className="dsh-tb-list">
          {rows.map((row, index) => {
            const isFailed = kind === 'done' && row.failed === true
            const isActive = row.active === true
            const desc = statusDescription(kind, isFailed)
            return (
              <li
                key={row.id}
                className="dsh-tb-row-wrap"
                data-taskbar-active={isActive ? 'true' : undefined}
                data-taskbar-failed={isFailed ? 'true' : undefined}
              >
                <button
                  type="button"
                  className="dsh-tb-row"
                  data-taskbar-row=""
                  data-session-id={row.id}
                  aria-current={isActive ? 'page' : undefined}
                  aria-label={`${row.title}，${desc}`}
                  title={row.title}
                  onClick={() => { onJump(row.id) }}
                  onContextMenu={openMenu === undefined ? undefined : (event) => {
                    const handled = openMenu({ kind: 'session', value: { sessionId: row.id, displayTitle: row.title } }, { x: event.clientX, y: event.clientY })
                    if (handled) event.preventDefault()
                  }}
                >
                  <StatusIcon kind={kind} failed={isFailed} />
                  <span className="dsh-tb-title">{row.title}</span>
                </button>
                {onDismiss === undefined ? null : (
                  <button
                    type="button"
                    className="dsh-tb-close"
                    data-taskbar-close=""
                    data-session-id={row.id}
                    onClick={() => { onDismiss(row.id, index) }}
                    title={CLOSE_LABEL}
                    aria-label={`${CLOSE_LABEL}：${row.title}`}
                  >
                    <svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true" focusable="false">
                      <path
                        d="M4.2 4.2l7.6 7.6M11.8 4.2l-7.6 7.6"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="1.75"
                        strokeLinecap="round"
                      />
                    </svg>
                  </button>
                )}
              </li>
            )
          })}
        </ul>
      )}
    </section>
  )
}

function isHostCollapsed(host: HTMLElement): boolean {
  const ancestor = typeof host.closest === 'function'
    ? host.closest('[data-sidebar-collapsed]')
    : null
  if (ancestor !== null) {
    const attr = ancestor.getAttribute('data-sidebar-collapsed')
    if (attr !== 'false') return true
  }
  const width = host.clientWidth > 0 ? host.clientWidth : (host.parentElement?.clientWidth ?? 0)
  return width < COLLAPSED_WIDTH
}

type PendingFocus =
  | { kind: 'row'; id: SessionId }
  | { kind: 'header' }

/** Props for the live sidebar task bar component. */
export interface TaskBarProps {
  sessions: TaskBarSessions
  /** Stable anchor element owned by `mount.tsx`, observed unconditionally for collapse. */
  host?: HTMLElement | null
  /** Right-click hook for rows; omitted keeps the browser menu. */
  openMenu?: OpenRowMenu
}

/**
 * Render the task bar from the live sessions snapshot.
 * Returns `null` when nothing signals or the sidebar is collapsed.
 */
export function TaskBar({ sessions, host, openMenu }: TaskBarProps) {
  const subscribeList = useCallback(
    (callback: () => void) => sessions.list.subscribe(callback),
    [sessions.list],
  )
  const getListSnapshot = useCallback(
    () => sessions.list.getSnapshot(),
    [sessions.list],
  )
  const subscribeStatus = useCallback(
    (callback: () => void) => sessions.status.subscribe(callback),
    [sessions.status],
  )
  const getStatusSnapshot = useCallback(
    () => sessions.status.getSnapshot(),
    [sessions.status],
  )
  const subscribeJobs = useCallback(
    (callback: () => void) => sessions.jobs?.subscribe(callback) ?? (() => {}),
    [sessions.jobs],
  )
  const getJobsSnapshot = useCallback(
    () => sessions.jobs?.getSnapshot() ?? EMPTY_BUSY,
    [sessions.jobs],
  )
  const list = useSyncExternalStore(subscribeList, getListSnapshot, getListSnapshot)
  const status = useSyncExternalStore(subscribeStatus, getStatusSnapshot, getStatusSnapshot)
  const busyJobs = useSyncExternalStore(subscribeJobs, getJobsSnapshot, getJobsSnapshot)

  const latestListRef = useRef(list)
  const latestStatusRef = useRef(status)
  const latestJobsRef = useRef(busyJobs)
  latestListRef.current = list
  latestStatusRef.current = status
  latestJobsRef.current = busyJobs

  const [done, setDone] = useState<DoneState>(EMPTY_DONE)
  const [persistence, setPersistence] = useState<PersistenceState>('loading')
  const persistenceRef = useRef<PersistenceState>('loading')
  const lastPersistedRef = useRef<DoneState>(EMPTY_DONE)
  const seenRunning = useRef<Set<SessionId>>(new Set())
  const saveQueueRef = useRef<SaveQueue | undefined>(undefined)
  const channelRef = useRef<BroadcastChannel | undefined>(undefined)

  // Hydrate persisted state from host with bounded backoff retry on failure,
  // plus BroadcastChannel & visibilitychange cross-tab re-sync.
  useEffect(() => {
    let alive = true
    let retryTimer: ReturnType<typeof setTimeout> | undefined
    let retryAttempt = 0
    const queue = createSaveQueue(saveDone)
    saveQueueRef.current = queue

    let channel: BroadcastChannel | undefined
    try {
      if (typeof BroadcastChannel === 'function') {
        channel = new BroadcastChannel(CHANNEL_NAME)
      }
    } catch {
      channel = undefined
    }
    channelRef.current = channel

    const clearRetry = (): void => {
      if (retryTimer !== undefined) {
        clearTimeout(retryTimer)
        retryTimer = undefined
      }
    }

    const hydrate = (): void => {
      clearRetry()
      void loadDone().then(
        (remote) => {
          if (!alive) return
          retryAttempt = 0
          lastPersistedRef.current = remote
          persistenceRef.current = 'ready'
          setPersistence('ready')
          setDone(reduceDone(remote, latestListRef.current, latestStatusRef.current, seenRunning.current, latestJobsRef.current))
        },
        () => {
          if (!alive) return
          if (persistenceRef.current === 'loading') {
            persistenceRef.current = 'offline'
            setPersistence('offline')
            setDone(previous => reduceDone(previous, latestListRef.current, latestStatusRef.current, seenRunning.current, latestJobsRef.current))
          }
          if (persistenceRef.current === 'offline' && retryAttempt < RETRY_MAX_ATTEMPTS) {
            const delay = Math.min(RETRY_MAX_MS, RETRY_BASE_MS * (2 ** retryAttempt))
            retryAttempt += 1
            retryTimer = setTimeout(hydrate, delay)
          }
        },
      )
    }

    if (channel !== undefined) {
      channel.onmessage = (event: MessageEvent<unknown>) => {
        if (!alive || persistenceRef.current !== 'ready') return
        const data = event.data as { type?: unknown; state?: unknown } | null
        if (data?.type !== 'done-updated') return
        const incoming = parseDoneState(data.state)
        if (incoming === undefined) return
        lastPersistedRef.current = incoming
        setDone(reduceDone(incoming, latestListRef.current, latestStatusRef.current, seenRunning.current, latestJobsRef.current))
      }
    }

    const onVisibilityChange = (): void => {
      if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
        retryAttempt = 0
        hydrate()
      }
    }
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibilityChange)
    }

    hydrate()

    return () => {
      alive = false
      clearRetry()
      queue.cancel()
      saveQueueRef.current = undefined
      channel?.close()
      channelRef.current = undefined
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibilityChange)
      }
    }
  }, [])

  // Populate seenRunning immediately even while loadDone() is in flight;
  // fold reduceDone once hydrated (or locally when offline).
  useEffect(() => {
    recordRunning(list, status, seenRunning.current, busyJobs)
    if (persistenceRef.current === 'loading') return
    setDone(previous => reduceDone(previous, list, status, seenRunning.current, busyJobs))
  }, [list, status, busyJobs])

  // Serialize writes through a single latest-state queue only when ready;
  // never fire PUT while loading/offline or when matching lastPersistedRef.
  useEffect(() => {
    if (persistence !== 'ready') return
    if (sameDone(done, lastPersistedRef.current)) return
    saveQueueRef.current?.enqueue(done, (saved) => {
      lastPersistedRef.current = saved
      try {
        channelRef.current?.postMessage({ type: 'done-updated', state: saved })
      } catch {
        // Ignore closed-channel errors.
      }
    })
  }, [done, persistence])

  // Observe the stable host anchor unconditionally (even when total === 0).
  const [collapsed, setCollapsed] = useState(false)
  useEffect(() => {
    if (host === undefined || host === null) return
    const update = (): void => { setCollapsed(isHostCollapsed(host)) }
    update()
    const resizeObserver = typeof ResizeObserver === 'function' ? new ResizeObserver(update) : undefined
    resizeObserver?.observe(host)
    const frame = typeof host.closest === 'function'
      ? (host.closest('[data-sidebar-collapsed], [data-rightbar-collapsed], [data-sidebar-drawer]')
        ?? host.closest('[data-slot="sidebar"]')?.parentElement?.parentElement
        ?? null)
      : null
    const attrObserver = frame !== null && typeof MutationObserver === 'function'
      ? new MutationObserver(update)
      : undefined
    if (frame !== null) {
      attrObserver?.observe(frame, { attributes: true, attributeFilter: ['data-sidebar-collapsed'] })
    }
    return () => {
      resizeObserver?.disconnect()
      attrObserver?.disconnect()
    }
  }, [host])

  const groups = classifyTasks(list, status, new Set(done.shown), busyJobs)
  const doneRowsRef = useRef(groups.done)
  doneRowsRef.current = groups.done

  const prefetchIds = [
    ...groups.waiting.map(row => row.id),
    ...groups.running.map(row => row.id),
    ...groups.done.map(row => row.id),
  ]
  const prefetchKey = prefetchIds.join('\n')
  const prefetcherRef = useRef<TaskBarPrefetcher | null>(null)
  useEffect(() => {
    if (sessions.retain === undefined) return
    const prefetcher = new TaskBarPrefetcher(sessions.retain)
    prefetcherRef.current = prefetcher
    return () => {
      if (prefetcherRef.current === prefetcher) prefetcherRef.current = null
      prefetcher.dispose()
    }
  }, [sessions.retain])
  useEffect(() => {
    prefetcherRef.current?.sync(prefetchIds, list.phase === 'ready' && persistence !== 'loading')
  }, [prefetchKey, list.phase, persistence, sessions.retain])

  const navRef = useRef<HTMLElement>(null)
  const pendingFocusRef = useRef<PendingFocus | null>(null)

  const [collapsedGroups, setCollapsedGroups] = useState<Record<TaskGroupKind, boolean>>({
    done: false,
    running: false,
    waiting: false,
  })

  const toggleDone = useCallback(() => {
    setCollapsedGroups(prev => ({ ...prev, done: !prev.done }))
  }, [])
  const toggleRunning = useCallback(() => {
    setCollapsedGroups(prev => ({ ...prev, running: !prev.running }))
  }, [])
  const toggleWaiting = useCallback(() => {
    setCollapsedGroups(prev => ({ ...prev, waiting: !prev.waiting }))
  }, [])

  const jump = useCallback((id: SessionId) => { sessions.open(id) }, [sessions])

  const dismiss = useCallback((id: SessionId, index: number) => {
    const remaining = doneRowsRef.current.filter(row => row.id !== id)
    if (remaining.length > 0) {
      const nextRow = remaining[Math.min(index, remaining.length - 1)]
      pendingFocusRef.current = nextRow !== undefined
        ? { kind: 'row', id: nextRow.id }
        : { kind: 'header' }
    } else {
      pendingFocusRef.current = { kind: 'header' }
    }
    setDone(previous => dismissDone(previous, id))
  }, [])

  const clearDone = useCallback(() => {
    pendingFocusRef.current = { kind: 'header' }
    setDone(previous => dismissAllDone(previous))
  }, [])

  // Restore keyboard focus to an adjacent row or group header after dismissal.
  useEffect(() => {
    const pending = pendingFocusRef.current
    if (pending === null) return
    pendingFocusRef.current = null
    const nav = navRef.current
    if (nav === null) return
    if (pending.kind === 'row') {
      const rows = nav.querySelectorAll<HTMLButtonElement>('button[data-taskbar-row]')
      for (const btn of rows) {
        if (btn.getAttribute('data-session-id') === pending.id) {
          btn.focus()
          return
        }
      }
    }
    const header = nav.querySelector<HTMLButtonElement>('button[data-taskbar-group-toggle]')
    header?.focus()
  }, [done.shown])

  const total = groups.done.length + groups.running.length + groups.waiting.length
  if (total === 0 || collapsed) return null

  return (
    <nav ref={navRef} data-dsh-taskbar="" aria-label={NAV_LABEL}>
      <Group
        kind="waiting"
        label={GROUP_LABELS.waiting}
        rows={groups.waiting}
        collapsed={collapsedGroups.waiting}
        onToggle={toggleWaiting}
        onJump={jump}
        openMenu={openMenu}
      />
      <Group
        kind="running"
        label={GROUP_LABELS.running}
        rows={groups.running}
        collapsed={collapsedGroups.running}
        onToggle={toggleRunning}
        onJump={jump}
        openMenu={openMenu}
      />
      <Group
        kind="done"
        label={GROUP_LABELS.done}
        rows={groups.done}
        collapsed={collapsedGroups.done}
        onToggle={toggleDone}
        onJump={jump}
        onDismiss={dismiss}
        onClear={clearDone}
        openMenu={openMenu}
      />
    </nav>
  )
}
