/**
 * Mounts SidebarBar directly above `[data-slot="sidebar.workspaces"]` with
 * ErrorBoundary, deduplicated stylesheet, and non-subtree parent re-attach observer.
 */
import { Component, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { SidebarBar, type OpenRowMenu } from './SidebarBar.tsx'
import { installStyles } from './styles.ts'
import type { SidebarSessions } from './model.ts'

const WORKSPACES_SELECTOR = '[data-slot="sidebar.workspaces"]'

export class SidebarErrorBoundary extends Component<{ children: ReactNode }, { hasError: boolean }> {
  override state = { hasError: false }
  static getDerivedStateFromError(): { hasError: boolean } { return { hasError: true } }
  override componentDidCatch(): void { /* Degrade silently without impacting DSH shell. */ }
  override render(): ReactNode { return this.state.hasError ? null : this.props.children }
}

export function mountSidebarBar(sessions: SidebarSessions, openMenu?: OpenRowMenu): () => void {
  if (typeof document === 'undefined' || document.body === null) return () => {}
  let root: Root | undefined
  let anchor: HTMLDivElement | undefined
  let disposed = false
  let bodyObserver: MutationObserver | undefined
  let parentObserver: MutationObserver | undefined
  const releaseStyle = installStyles()

  const disconnectBody = (): void => { bodyObserver?.disconnect(); bodyObserver = undefined }
  const unmountCurrent = (): void => {
    parentObserver?.disconnect(); parentObserver = undefined
    root?.unmount(); root = undefined
    anchor?.remove(); anchor = undefined
  }
  const watchBody = (): void => {
    if (disposed || bodyObserver !== undefined || typeof MutationObserver !== 'function') return
    bodyObserver = new MutationObserver(tryAttach)
    bodyObserver.observe(document.body, { childList: true, subtree: true })
  }
  const tryAttach = (): void => {
    if (disposed) return
    if (anchor !== undefined && anchor.isConnected) return
    if (anchor !== undefined) unmountCurrent()
    const slot = document.querySelector<HTMLElement>(WORKSPACES_SELECTOR)
    if (slot === null || slot.parentElement === null) { watchBody(); return }
    disconnectBody()
    const parent = slot.parentElement
    anchor = document.createElement('div')
    anchor.setAttribute('data-dsh-taskbar-anchor', '')
    parent.insertBefore(anchor, slot)
    root = createRoot(anchor)
    root.render(<SidebarErrorBoundary><SidebarBar sessions={sessions} host={anchor} openMenu={openMenu} /></SidebarErrorBoundary>)
    if (typeof MutationObserver === 'function') {
      parentObserver = new MutationObserver(() => {
        if (!disposed && (anchor === undefined || !anchor.isConnected)) { unmountCurrent(); tryAttach() }
      })
      parentObserver.observe(parent, { childList: true })
    }
  }

  tryAttach()
  return () => { disposed = true; disconnectBody(); unmountCurrent(); releaseStyle() }
}
