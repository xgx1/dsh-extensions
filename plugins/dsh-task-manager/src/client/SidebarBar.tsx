/**
 * Live sidebar status bar mounted above `[data-slot="sidebar.workspaces"]`.
 * Preserves every battle-tested dsh-sidebar-taskbar edge case: waiting -> running -> done
 * priority, subagent folding, seenRunning-before-facts, serialized PUT queue, offline no-wipe,
 * bounded backoff retry, BroadcastChannel cross-tab sync, ResizeObserver collapse hide, and
 * linked task-title annotation.
 */
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import {
  API_BASE,
  EMPTY_DONE,
  SIDEBAR_CHANNEL,
  classifySidebarSessions,
  createSaveQueue,
  dismissAllDone,
  dismissDone,
  getSharedAlertCounts,
  getSharedTaskTitles,
  loadSidebarDone,
  parseDoneState,
  publishTasks,
  recordRunning,
  reduceDone,
  sameDone,
  saveSidebarDone,
  subscribeSharedAlertCounts,
  subscribeSharedTaskTitles,
  subscribeSidebarAck,
  type RetainedSessionRef,
  type SaveQueue,
  type SessionId,
  type SidebarDoneState,
  type SidebarGroupKind,
  type SidebarRow,
  type SidebarSessions,
  type StateSnapshot,
} from './model.ts'

export type PersistenceState = 'loading' | 'ready' | 'offline'
const COLLAPSED_WIDTH = 100
const RETRY_BASE_MS = 2000
const RETRY_MAX_MS = 30_000
const RETRY_MAX_ATTEMPTS = 8
const PREFETCH_MAX = 25
const PREFETCH_CONCURRENCY = 2
const PREFETCH_STAGGER_MS = 40

const GROUP_LABELS: Record<SidebarGroupKind, string> = {
  waiting: '等待回复',
  running: '运行中',
  done: '运行结束',
}

class SidebarPrefetcher {
  private held = new Map<SessionId, RetainedSessionRef>()
  private inFlight = new Set<SessionId>()
  private queue: SessionId[] = []
  private timer: ReturnType<typeof setTimeout> | undefined
  private disposed = false
  constructor(private readonly retain: (id: SessionId) => RetainedSessionRef) {}
  sync(orderedIds: readonly SessionId[], ready: boolean): void {
    if (this.disposed || !ready) return
    const wanted: SessionId[] = []
    const set = new Set<SessionId>()
    for (const id of orderedIds) {
      if (set.has(id)) continue
      set.add(id); wanted.push(id)
      if (wanted.length >= PREFETCH_MAX) break
    }
    for (const [id, ref] of [...this.held]) {
      if (!set.has(id)) { this.held.delete(id); this.inFlight.delete(id); ref.release() }
    }
    this.queue = wanted.filter((id) => !this.held.has(id) && !this.inFlight.has(id))
    this.pump()
  }
  dispose(): void {
    if (this.disposed) return; this.disposed = true
    if (this.timer !== undefined) { clearTimeout(this.timer); this.timer = undefined }
    this.queue = []; this.inFlight.clear()
    for (const ref of this.held.values()) ref.release()
    this.held.clear()
  }
  private pump(): void {
    if (this.disposed) return
    while (this.inFlight.size < PREFETCH_CONCURRENCY && this.queue.length > 0) {
      const id = this.queue.shift()!
      if (this.held.has(id) || this.inFlight.has(id)) continue
      let ref: RetainedSessionRef
      try { ref = this.retain(id) } catch { continue }
      this.held.set(id, ref); this.inFlight.add(id)
      void ref.ready.catch(() => {}).finally(() => {
        this.inFlight.delete(id)
        if (this.disposed || this.queue.length === 0 || this.timer !== undefined) return
        this.timer = setTimeout(() => { this.timer = undefined; this.pump() }, PREFETCH_STAGGER_MS)
      })
    }
  }
}

function StatusIcon({ kind, failed }: { kind: SidebarGroupKind; failed?: boolean }) {
  const st = kind === 'done' && failed === true ? 'failed' : kind
  if (st === 'done') {
    return (
      <span className="dsh-tb-icon" data-status="done" aria-hidden="true">
        <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" focusable="false">
          <circle cx="8" cy="8" r="6" fill="none" stroke="currentColor" strokeWidth="1.75" />
          <path d="M5.4 8.2L7.2 10l3.5-3.8" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </span>
    )
  }
  if (st === 'failed') {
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
  if (st === 'running') {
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

/** A right-clicked task row, shaped for the shell's `contextMenus` session target. */
export interface SidebarRowMenuTarget {
  kind: 'session'
  value: { sessionId: SessionId; displayTitle: string }
}

/** Opens the shell context menu for one row; false keeps the browser default menu. */
export type OpenRowMenu = (target: SidebarRowMenuTarget, point: { x: number; y: number }) => boolean

export interface SidebarGroupProps {
  kind: SidebarGroupKind; label: string; rows: SidebarRow[]
  collapsed?: boolean; onToggle?: () => void
  onJump: (id: SessionId) => void
  onDismiss?: (id: SessionId, index: number) => void
  onClear?: () => void
  openMenu?: OpenRowMenu
}

export function SidebarGroup({ kind, label, rows, collapsed = false, onToggle, onJump, onDismiss, onClear, openMenu }: SidebarGroupProps) {
  if (rows.length === 0) return null
  const headingId = `dsh-tb-heading-${kind}`
  const listId = `dsh-tb-list-${kind}`
  return (
    <section className="dsh-tb-group" data-taskbar-group={kind} aria-labelledby={headingId}>
      <div className="dsh-tb-group-header">
        <button type="button" id={headingId} className="dsh-tb-group-toggle" data-taskbar-group-toggle={kind} aria-expanded={!collapsed} aria-controls={listId} onClick={onToggle}>
          <svg className="dsh-tb-chevron" viewBox="0 0 16 16" width="12" height="12" aria-hidden="true" focusable="false">
            <path d="M4.5 6.2L8 9.8l3.5-3.6" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
          <span>{label}</span>
          <span className="dsh-tb-count" data-taskbar-count={kind}>{rows.length}</span>
        </button>
        {onClear !== undefined && rows.length > 1 ? (
          <button type="button" className="dsh-tb-clear" data-taskbar-clear="" onClick={onClear} aria-label={`清空全部${label}`}>清空</button>
        ) : null}
      </div>
      {collapsed ? null : (
        <ul id={listId} className="dsh-tb-list">
          {rows.map((row, index) => {
            const isFailed = kind === 'done' && row.failed === true
            const isActive = row.active === true
            const desc = kind === 'done' ? (isFailed ? '运行失败' : '运行结束') : GROUP_LABELS[kind]
            const showTask = row.taskTitle !== undefined && row.taskTitle !== '' && row.taskTitle !== row.title
            const fullTitle = showTask ? `${row.title} · ${row.taskTitle}` : row.title
            return (
              <li key={row.id} className="dsh-tb-row-wrap" data-taskbar-active={isActive ? 'true' : undefined} data-taskbar-failed={isFailed ? 'true' : undefined}>
                <button type="button" className="dsh-tb-row" data-taskbar-row="" data-session-id={row.id} aria-current={isActive ? 'page' : undefined} aria-label={`${fullTitle}，${desc}`} title={fullTitle} onClick={() => { onJump(row.id) }} onContextMenu={openMenu === undefined ? undefined : (event) => {
                  const handled = openMenu({ kind: 'session', value: { sessionId: row.id, displayTitle: fullTitle } }, { x: event.clientX, y: event.clientY })
                  if (handled) event.preventDefault()
                }}>
                  <StatusIcon kind={kind} failed={isFailed} />
                  <span className="dsh-tb-labels">
                    <span className="dsh-tb-title">{row.title}</span>
                    {showTask ? <span className="dsh-tb-task-tag" data-taskbar-task-title={row.taskTitle}>{row.taskTitle}</span> : null}
                  </span>
                </button>
                {onDismiss === undefined ? null : (
                  <button type="button" className="dsh-tb-close" data-taskbar-close="" data-session-id={row.id} onClick={() => { onDismiss(row.id, index) }} title="关闭" aria-label={`关闭：${row.title}`}>
                    <svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true" focusable="false">
                      <path d="M4.2 4.2l7.6 7.6M11.8 4.2l-7.6 7.6" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" />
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
  const ancestor = typeof host.closest === 'function' ? host.closest('[data-sidebar-collapsed]') : null
  if (ancestor !== null && ancestor.getAttribute('data-sidebar-collapsed') !== 'false') return true
  const w = host.clientWidth > 0 ? host.clientWidth : (host.parentElement?.clientWidth ?? 0)
  return w < COLLAPSED_WIDTH
}

export interface SidebarBarProps { sessions: SidebarSessions; host?: HTMLElement | null; openMenu?: OpenRowMenu }

export function SidebarBar({ sessions, host, openMenu }: SidebarBarProps) {
  const subList = useCallback((cb: () => void) => sessions.list.subscribe(cb), [sessions.list])
  const getList = useCallback(() => sessions.list.getSnapshot(), [sessions.list])
  const subStatus = useCallback((cb: () => void) => sessions.status.subscribe(cb), [sessions.status])
  const getStatus = useCallback(() => sessions.status.getSnapshot(), [sessions.status])
  const list = useSyncExternalStore(subList, getList, getList)
  const status = useSyncExternalStore(subStatus, getStatus, getStatus)
  const taskTitles = useSyncExternalStore(subscribeSharedTaskTitles, getSharedTaskTitles, getSharedTaskTitles)
  const alertCounts = useSyncExternalStore(subscribeSharedAlertCounts, getSharedAlertCounts, getSharedAlertCounts)

  const latestList = useRef(list); const latestStatus = useRef(status)
  latestList.current = list; latestStatus.current = status

  const [done, setDone] = useState<SidebarDoneState>(EMPTY_DONE)
  const [persistence, setPersistence] = useState<PersistenceState>('loading')
  const persistenceRef = useRef<PersistenceState>('loading')
  const lastPersistedRef = useRef<SidebarDoneState>(EMPTY_DONE)
  const seenRunning = useRef<Set<SessionId>>(new Set())
  const saveQueueRef = useRef<SaveQueue | undefined>(undefined)
  const channelRef = useRef<BroadcastChannel | undefined>(undefined)

  // Lazily hydrate task-to-session title map once if TaskPanel hasn't populated it yet.
  useEffect(() => {
    if (getSharedTaskTitles().size > 0 || typeof fetch !== 'function') return
    void fetch(`${API_BASE}/state`, { credentials: 'same-origin' })
      .then((r) => (r.ok ? (r.json() as Promise<StateSnapshot>) : null))
      .then((snap) => { if (snap && Array.isArray(snap.tasks) && snap.tasks.length > 0) publishTasks(snap.tasks) })
      .catch(() => {})
  }, [])

  useEffect(() => {
    let alive = true; let retryTimer: ReturnType<typeof setTimeout> | undefined; let attempt = 0
    const queue = createSaveQueue(saveSidebarDone)
    saveQueueRef.current = queue
    let ch: BroadcastChannel | undefined
    try { if (typeof BroadcastChannel === 'function') ch = new BroadcastChannel(SIDEBAR_CHANNEL) } catch { ch = undefined }
    channelRef.current = ch
    const clearRetry = (): void => { if (retryTimer !== undefined) { clearTimeout(retryTimer); retryTimer = undefined } }
    const hydrate = (): void => {
      clearRetry()
      void loadSidebarDone().then(
        (remote) => {
          if (!alive) return
          attempt = 0; lastPersistedRef.current = remote; persistenceRef.current = 'ready'; setPersistence('ready')
          setDone(reduceDone(remote, latestList.current, latestStatus.current, seenRunning.current))
        },
        () => {
          if (!alive) return
          if (persistenceRef.current === 'loading') {
            persistenceRef.current = 'offline'; setPersistence('offline')
            setDone((prev) => reduceDone(prev, latestList.current, latestStatus.current, seenRunning.current))
          }
          if (persistenceRef.current === 'offline' && attempt < RETRY_MAX_ATTEMPTS) {
            const delay = Math.min(RETRY_MAX_MS, RETRY_BASE_MS * (2 ** attempt))
            attempt += 1; retryTimer = setTimeout(hydrate, delay)
          }
        },
      )
    }
    if (ch !== undefined) {
      ch.onmessage = (ev: MessageEvent<unknown>) => {
        if (!alive || persistenceRef.current !== 'ready') return
        const data = ev.data as { type?: unknown; state?: unknown } | null
        if (data?.type !== 'done-updated') return
        const incoming = parseDoneState(data.state)
        if (!incoming) return
        lastPersistedRef.current = incoming
        setDone(reduceDone(incoming, latestList.current, latestStatus.current, seenRunning.current))
      }
    }
    const unsubAck = subscribeSidebarAck((sid) => {
      if (!alive) return
      setDone((prev) => {
        const next = dismissDone(prev, sid)
        if (!sameDone(prev, next)) lastPersistedRef.current = next
        return next
      })
    })
    const onVis = (): void => { if (typeof document !== 'undefined' && document.visibilityState === 'visible') { attempt = 0; hydrate() } }
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVis)
    hydrate()
    return () => {
      alive = false; unsubAck(); clearRetry(); queue.cancel(); saveQueueRef.current = undefined
      ch?.close(); channelRef.current = undefined
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVis)
    }
  }, [])

  useEffect(() => {
    recordRunning(list, status, seenRunning.current)
    if (persistenceRef.current === 'loading') return
    setDone((prev) => reduceDone(prev, list, status, seenRunning.current))
  }, [list, status])

  useEffect(() => {
    if (persistence !== 'ready' || sameDone(done, lastPersistedRef.current)) return
    saveQueueRef.current?.enqueue(done, (saved) => {
      lastPersistedRef.current = saved
      try { channelRef.current?.postMessage({ type: 'done-updated', state: saved }) } catch {}
    })
  }, [done, persistence])

  const [collapsed, setCollapsed] = useState(false)
  useEffect(() => {
    if (!host) return
    const update = (): void => { setCollapsed(isHostCollapsed(host)) }
    update()
    const ro = typeof ResizeObserver === 'function' ? new ResizeObserver(update) : undefined
    ro?.observe(host)
    const frame = typeof host.closest === 'function'
      ? (host.closest('[data-sidebar-collapsed],[data-rightbar-collapsed],[data-sidebar-drawer]') ?? host.closest('[data-slot="sidebar"]')?.parentElement?.parentElement ?? null)
      : null
    const mo = frame !== null && typeof MutationObserver === 'function' ? new MutationObserver(update) : undefined
    if (frame !== null) mo?.observe(frame, { attributes: true, attributeFilter: ['data-sidebar-collapsed'] })
    return () => { ro?.disconnect(); mo?.disconnect() }
  }, [host])

  const groups = classifySidebarSessions(list, status, new Set(done.shown), taskTitles)
  const doneRowsRef = useRef(groups.done); doneRowsRef.current = groups.done
  const prefetchIds = [...groups.waiting, ...groups.running, ...groups.done].map((r) => r.id)
  const prefetchKey = prefetchIds.join('\n')
  const prefetcherRef = useRef<SidebarPrefetcher | null>(null)
  useEffect(() => {
    if (!sessions.retain) return
    const pf = new SidebarPrefetcher(sessions.retain)
    prefetcherRef.current = pf
    return () => { if (prefetcherRef.current === pf) prefetcherRef.current = null; pf.dispose() }
  }, [sessions.retain])
  useEffect(() => {
    prefetcherRef.current?.sync(prefetchIds, list.phase === 'ready' && persistence !== 'loading')
  }, [prefetchKey, list.phase, persistence, sessions.retain])

  const navRef = useRef<HTMLElement>(null)
  const pendingFocusRef = useRef<{ kind: 'row'; id: SessionId } | { kind: 'header' } | null>(null)
  const [collapsedGroups, setCollapsedGroups] = useState<Record<SidebarGroupKind, boolean>>({ waiting: false, running: false, done: false })
  const toggle = useCallback((k: SidebarGroupKind) => { setCollapsedGroups((p) => ({ ...p, [k]: !p[k] })) }, [])
  const jump = useCallback((id: SessionId) => { sessions.open(id) }, [sessions])
  const dismiss = useCallback((id: SessionId, index: number) => {
    const rem = doneRowsRef.current.filter((r) => r.id !== id)
    pendingFocusRef.current = rem.length > 0 && rem[Math.min(index, rem.length - 1)]
      ? { kind: 'row', id: rem[Math.min(index, rem.length - 1)]!.id } : { kind: 'header' }
    setDone((prev) => dismissDone(prev, id))
  }, [])
  const clearDone = useCallback(() => { pendingFocusRef.current = { kind: 'header' }; setDone((prev) => dismissAllDone(prev)) }, [])

  useEffect(() => {
    const pending = pendingFocusRef.current
    if (!pending) return; pendingFocusRef.current = null
    const nav = navRef.current; if (!nav) return
    if (pending.kind === 'row') {
      for (const btn of nav.querySelectorAll<HTMLButtonElement>('button[data-taskbar-row]')) {
        if (btn.getAttribute('data-session-id') === pending.id) { btn.focus(); return }
      }
    }
    nav.querySelector<HTMLButtonElement>('button[data-taskbar-group-toggle]')?.focus()
  }, [done.shown])

  if (collapsed || (groups.waiting.length + groups.running.length + groups.done.length === 0 && alertCounts.unread === 0)) return null
  return (
    <nav ref={navRef} data-dsh-taskbar="" aria-label="会话任务栏">
      {alertCounts.unread > 0 ? (
        <div
          className="dsh-tb-alerts"
          data-taskbar-alerts=""
          data-taskbar-alerts-unread={alertCounts.unread}
          data-taskbar-alerts-urgent={alertCounts.urgent}
          role="status"
        >
          <span className="dsh-tb-alerts-label">待处理提醒</span>
          <span className="dsh-tb-alerts-count" data-taskbar-alerts-count="">{alertCounts.unread}</span>
          {alertCounts.urgent > 0 ? <span className="dsh-tb-alerts-urgent">{alertCounts.urgent} 紧急</span> : null}
        </div>
      ) : null}
      <SidebarGroup kind="waiting" label={GROUP_LABELS.waiting} rows={groups.waiting} collapsed={collapsedGroups.waiting} onToggle={() => toggle('waiting')} onJump={jump} openMenu={openMenu} />
      <SidebarGroup kind="running" label={GROUP_LABELS.running} rows={groups.running} collapsed={collapsedGroups.running} onToggle={() => toggle('running')} onJump={jump} openMenu={openMenu} />
      <SidebarGroup kind="done" label={GROUP_LABELS.done} rows={groups.done} collapsed={collapsedGroups.done} onToggle={() => toggle('done')} onJump={jump} onDismiss={dismiss} onClear={clearDone} openMenu={openMenu} />
    </nav>
  )
}
