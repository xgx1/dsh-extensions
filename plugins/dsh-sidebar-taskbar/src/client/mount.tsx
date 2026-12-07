/**
 * DOM mounting: injects one deduplicated `<style data-dsh-taskbar-style>` in
 * `document.head` and mounts one React root into an anchor inserted directly
 * above `[data-slot="sidebar.workspaces"]`. Disconnects the `document.body`
 * subtree observer as soon as the slot is found, watching only
 * `slot.parentElement` (non-subtree) to re-attach on sidebar remount.
 */
import { Component, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { TASKBAR_CSS, TaskBar, type OpenRowMenu, type TaskBarSessions } from './TaskBar.tsx'

/** The official workspace-browser slot container (rendered with data-slot). */
const WORKSPACES_SELECTOR = '[data-slot="sidebar.workspaces"]'

/** Selector for the single deduplicated stylesheet in document.head. */
const STYLE_SELECTOR = 'style[data-dsh-taskbar-style]'

let styleMounts = 0

function installStyle(): () => void {
  styleMounts += 1
  let styleEl = document.head.querySelector<HTMLStyleElement>(STYLE_SELECTOR)
  if (styleEl === null) {
    styleEl = document.createElement('style')
    styleEl.setAttribute('data-dsh-taskbar-style', '')
    styleEl.textContent = TASKBAR_CSS
    document.head.appendChild(styleEl)
  } else {
    styleEl.textContent = TASKBAR_CSS
  }
  let released = false
  return () => {
    if (released) return
    released = true
    styleMounts = Math.max(0, styleMounts - 1)
    if (styleMounts === 0) {
      document.head.querySelector<HTMLStyleElement>(STYLE_SELECTOR)?.remove()
    }
  }
}

/** Lightweight React error boundary so render failures degrade gracefully. */
export class TaskBarErrorBoundary extends Component<{ children: ReactNode }, { hasError: boolean }> {
  override state = { hasError: false }

  static getDerivedStateFromError(): { hasError: boolean } {
    return { hasError: true }
  }

  override componentDidCatch(): void {
    // Degrade the task bar silently without impacting the DSH shell.
  }

  override render(): ReactNode {
    return this.state.hasError ? null : this.props.children
  }
}

/**
 * Mount the task bar above the workspace browser.
 * @param sessions - the sessions face for the bar.
 * @param openMenu - optional right-click hook for rows; absent keeps the browser menu.
 * @returns a disposer unmounting the tree, removing the anchor, and cleaning up styles/observers.
 */
export function mountTaskBar(sessions: TaskBarSessions, openMenu?: OpenRowMenu): () => void {
  let root: Root | undefined
  let anchor: HTMLDivElement | undefined
  let disposed = false
  let bodyObserver: MutationObserver | undefined
  let parentObserver: MutationObserver | undefined
  const releaseStyle = installStyle()

  const disconnectBody = (): void => {
    bodyObserver?.disconnect()
    bodyObserver = undefined
  }

  const unmountCurrent = (): void => {
    parentObserver?.disconnect()
    parentObserver = undefined
    root?.unmount()
    root = undefined
    anchor?.remove()
    anchor = undefined
  }

  const watchBody = (): void => {
    if (disposed || bodyObserver !== undefined) return
    bodyObserver = new MutationObserver(tryAttach)
    bodyObserver.observe(document.body, { childList: true, subtree: true })
  }

  const tryAttach = (): void => {
    if (disposed) return
    if (anchor !== undefined && anchor.isConnected) return
    if (anchor !== undefined) unmountCurrent()
    const slot = document.querySelector<HTMLElement>(WORKSPACES_SELECTOR)
    if (slot === null || slot.parentElement === null) {
      watchBody()
      return
    }
    disconnectBody()
    const parent = slot.parentElement
    anchor = document.createElement('div')
    anchor.setAttribute('data-dsh-taskbar-anchor', '')
    parent.insertBefore(anchor, slot)
    root = createRoot(anchor)
    root.render(
      <TaskBarErrorBoundary>
        <TaskBar sessions={sessions} host={anchor} openMenu={openMenu} />
      </TaskBarErrorBoundary>,
    )
    // Watch only the slot's direct parent (non-subtree) to re-attach if the slot remounts.
    parentObserver = new MutationObserver(() => {
      if (disposed) return
      if (anchor === undefined || !anchor.isConnected) {
        unmountCurrent()
        tryAttach()
      }
    })
    parentObserver.observe(parent, { childList: true })
  }

  tryAttach()

  return () => {
    disposed = true
    disconnectBody()
    unmountCurrent()
    releaseStyle()
  }
}
