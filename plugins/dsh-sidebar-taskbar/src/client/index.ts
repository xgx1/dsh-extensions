/**
 * dsh-sidebar-taskbar — browser half: mounts the task bar above the
 * workspace browser. Data comes from two official sources only: the Session
 * list snapshot (`ctx.sessions.list`, titles and update order) and the
 * `uiSession.sessionStatus` service's unified UI status snapshot (running,
 * pending interaction, completion acknowledgement), so this package holds no
 * business state of its own. Navigation uses the `uiWorkspace` service's
 * session-open action, which is where selection belongs after
 * `ctx.sessions.open` moved out of the Session face.
 */
import type { Context as ClientContext } from '@deepseek-ai/cordis'
// Type-only: pulls the sessions service merge (ctx.sessions).
import type {} from '@deepseek-ai/dsh-api-session-controller/client'
// Type-only: the unified UI status snapshot and the `uiSession.sessionStatus`
// service merge (ctx.uiSession.sessionStatus).
import type { SessionStatusSnapshot } from '@deepseek-ai/dsh-client-ui-session-status/client'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { mountTaskBar } from './mount.tsx'
import { createJobActivitySource } from './jobActivity.ts'
import type { SessionMenuTarget } from './TaskBar.tsx'

declare module '@deepseek-ai/dsh-api-session-controller/client' {
  interface SessionReferenceSourceMap {
    /** Task-bar background retention keeping visible tasks warm for instant switches. */
    taskbar: unknown
  }
  interface SessionRetainFacetMap {
    conversation: unknown
  }
}

/**
 * Required services: the Session list, the `uiSession` status sub-service, and navigation.
 * `uiSession.sessionStatus` is a Cordis sub-service of its own (provided by
 * `@deepseek-ai/dsh-client-ui-session-status`); 0.2.2 and later reject the
 * property read unless it is declared here, so it must stay in this list.
 */
export const inject = ['sessions', 'uiSession', 'uiSession.sessionStatus', 'uiWorkspace']

/** The `uiWorkspace` service's session navigation entry. */
interface UiWorkspaceNavigation {
  openSession(sessionId: SessionId): void
}

/** The shell `contextMenus` face this package calls (open only). */
interface ContextMenusService {
  open(target: SessionMenuTarget, point: { x: number; y: number }): void
}

/**
 * Read the optional `contextMenus` service: hosts without it keep the browser menu.
 * @param ctx - client root context.
 * @returns the service face, or undefined when the host provides none.
 */
function readContextMenus(ctx: ClientContext): ContextMenusService | undefined {
  try {
    const viaGet = (ctx as unknown as { get?: (name: string) => unknown }).get?.('contextMenus')
    if (viaGet !== undefined) return viaGet as ContextMenusService
    return (ctx as unknown as { contextMenus?: ContextMenusService }).contextMenus
  } catch {
    return undefined
  }
}

/**
 * Mount the browser half.
 * @param ctx - client root context.
 */
export function apply(ctx: ClientContext): void {
  // uiWorkspace has no published Context merge, so its declared injection is
  // read structurally against the service face.
  const uiWorkspace = (ctx as unknown as { uiWorkspace: UiWorkspaceNavigation }).uiWorkspace
  ctx.effect(() => mountTaskBar({
    list: ctx.sessions.list,
    status: ctx.uiSession.sessionStatus,
    jobs: createJobActivitySource(),
    open: (id) => { uiWorkspace.openSession(id) },
    retain: (id) => ctx.sessions.retain(id, { source: 'taskbar', facets: { conversation: true } }),
  }, (target, point) => {
    // Resolve per click: the host provides `contextMenus` after this plugin mounts.
    const contextMenus = readContextMenus(ctx)
    if (contextMenus === undefined) return false
    contextMenus.open(target, point)
    return true
  }), 'dsh-sidebar-taskbar: mount')
}
