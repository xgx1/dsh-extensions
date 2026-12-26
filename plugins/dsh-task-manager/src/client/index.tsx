/**
 * dsh-task-manager — unified browser plugin entry.
 * Mounts styles, locale, live SidebarBar above `[data-slot="sidebar.workspaces"]`,
 * sidebar panel icon (`task-manager`, order 12), and the main master-detail TaskPanel.
 */
import { useSyncExternalStore } from 'react'
import {
  DICTS,
  LOCALE_NS,
  lookupTranslation,
  resetSharedAlerts,
  resetSharedTaskTitles,
  resolveLocaleId,
  type ClientContext,
  type LocaleId,
  type LocaleSnapshot,
  type RetainedSessionRef,
  type SessionId,
  type SessionListState,
  type SessionStatusSnapshot,
  type SnapshotSource,
  type UiWorkspaceNavigation,
} from './model.ts'
import { mountSidebarBar } from './sidebar-mount.tsx'
import { CLIENT_CSS, installStyles, resetStyleMounts } from './styles.ts'
import { CreateTaskModal, MarkdownView, StatusBadge, TaskPanel } from './TaskPanel.tsx'
import { TaskAttachmentPicker, TaskAttachments } from './attachments.tsx'
import { SidebarBar, SidebarGroup } from './SidebarBar.tsx'

/** Required DSH client services (`uiSession.sessionStatus` MUST be declared in 0.2.2+). */
export const inject = ['slots', 'locale', 'sessions', 'uiSession', 'uiSession.sessionStatus', 'uiWorkspace'] as const

const PANEL_ID = 'task-manager'
const PANEL_ORDER = 12

let currentLocaleId: LocaleId = 'zh'
const localeListeners = new Set<() => void>()
function subscribeLocale(cb: () => void): () => void { localeListeners.add(cb); return () => { localeListeners.delete(cb) } }
function getLocaleId(): LocaleId { return currentLocaleId }

export function resetClientModuleState(): void {
  currentLocaleId = 'zh'
  localeListeners.clear()
  resetStyleMounts()
  resetSharedTaskTitles()
  resetSharedAlerts()
}

function SidebarPanelIcon({ size = 18 }: { size?: number }) {
  return (
    <svg viewBox="0 0 20 20" width={size} height={size} fill="none" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      <rect x="3" y="3.5" width="14" height="13" rx="2.5" />
      <path d="M6.5 8h7M6.5 11.5h4.5" />
    </svg>
  )
}

function LiveTaskPanel({ onOpenSession, openUrlMenu }: {
  onOpenSession: (id: string) => void
  openUrlMenu: (href: string, point: { x: number; y: number }, sessionId: string | undefined) => boolean
}) {
  const localeId = useSyncExternalStore(subscribeLocale, getLocaleId, getLocaleId)
  return <TaskPanel localeId={localeId} onOpenSession={onOpenSession} openUrlMenu={openUrlMenu} />
}

function readService<T>(ctx: ClientContext, key: string): T | undefined {
  try {
    if (typeof ctx.get === 'function') {
      const viaGet = ctx.get(key)
      if (viaGet !== undefined) return viaGet as T
    }
    return (ctx as unknown as Record<string, unknown>)[key] as T | undefined
  } catch {
    return undefined
  }
}

export function apply(ctx: ClientContext): void {
  ctx.effect(() => () => { resetClientModuleState() }, 'dsh-task-manager: reset')
  ctx.effect(() => installStyles(), 'dsh-task-manager: styles')
  ctx.effect(() => ctx.locale.register(LOCALE_NS, { zh: DICTS.zh, en: DICTS.en }), 'dsh-task-manager: locale')

  const syncLocale = (): void => {
    let snap: LocaleSnapshot | undefined
    try { snap = ctx.locale.getLocale?.() ?? ctx.locale.getSnapshot?.() } catch { snap = undefined }
    const next = resolveLocaleId(snap)
    if (next !== currentLocaleId) {
      currentLocaleId = next
      for (const cb of localeListeners) cb()
    }
  }
  syncLocale()
  ctx.effect(() => ctx.locale.subscribe(syncLocale), 'dsh-task-manager: locale sync')

  const openSession = (id: SessionId): void => {
    readService<UiWorkspaceNavigation>(ctx, 'uiWorkspace')?.openSession?.(id)
  }

  // Report links reuse the shell URL menu; hosts without that service keep the browser menu.
  const openUrlMenu = (href: string, point: { x: number; y: number }, sessionId: string | undefined): boolean => {
    // Resolve per click: the host provides `contextMenus` after this plugin mounts.
    const menuService = readService<{ open(target: unknown, point: { x: number; y: number }): void }>(ctx, 'contextMenus')
    if (menuService === undefined) return false
    menuService.open({ kind: 'url', value: { sessionId: sessionId ?? '', url: href } }, point)
    return true
  }

  // Mount live SidebarBar above sidebar.workspaces (skip gracefully in minimal harnesses).
  const sessionsSvc = readService<{ list?: SnapshotSource<SessionListState>; retain?: (id: SessionId, opts: unknown) => RetainedSessionRef }>(ctx, 'sessions')
  const uiSessionSvc = readService<{ sessionStatus?: SnapshotSource<SessionStatusSnapshot> }>(ctx, 'uiSession')
  const statusSource = uiSessionSvc?.sessionStatus ?? readService<SnapshotSource<SessionStatusSnapshot>>(ctx, 'uiSession.sessionStatus')
  if (sessionsSvc?.list !== undefined && statusSource !== undefined) {
    ctx.effect(() => mountSidebarBar({
      list: sessionsSvc.list!,
      status: statusSource,
      open: openSession,
      ...(typeof sessionsSvc.retain === 'function'
        ? { retain: (id) => sessionsSvc.retain!(id, { source: 'taskbar', facets: { conversation: true } }) }
        : {}),
    }, (target, point) => {
      // Resolve per click: the host provides `contextMenus` after this plugin mounts.
      const menuService = readService<{ open(target: unknown, point: { x: number; y: number }): void }>(ctx, 'contextMenus')
      if (menuService === undefined) return false
      menuService.open(target, point)
      return true
    }), 'dsh-task-manager: sidebar bar')
  }

  const seated = (slot: string, field: string, value: string): boolean => {
    try {
      const lines = ctx.slots.entries?.(slot)
      return Array.isArray(lines) && lines.some((line) => line?.options?.[field] === value)
    } catch { return false }
  }

  if (!seated('main', 'key', PANEL_ID)) {
    ctx.slots.inject('main', () => ctx.slots.register({
      name: 'main', key: PANEL_ID, locale: LOCALE_NS,
    }, () => <LiveTaskPanel onOpenSession={openSession} openUrlMenu={openUrlMenu} />))
  }

  if (!seated('sidebar.panellist', 'id', PANEL_ID)) {
    ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
      name: 'sidebar.panellist', id: PANEL_ID, order: PANEL_ORDER,
      label: () => lookupTranslation(currentLocaleId, 'sideLabel'), locale: LOCALE_NS,
    }, (props: { size?: number }) => <SidebarPanelIcon size={props?.size} />))
  }
}

export { AcceptanceWorkbenchView, PendingDecisionsSection, ProjectMasterControlBar, StuckAndPauseBanners } from './V3Workbench.tsx'
export { AlertCenter } from './AlertCenter.tsx'
export { CLIENT_CSS, CreateTaskModal, DICTS, MarkdownView, SidebarBar, SidebarGroup, StatusBadge, TaskAttachmentPicker, TaskAttachments, TaskPanel, installStyles, mountSidebarBar }
export { publishAlerts, getSharedAlertCounts, subscribeSharedAlertCounts, countActiveAlerts, isAlertSnoozed, EMPTY_ALERT_COUNTS } from './model.ts'
