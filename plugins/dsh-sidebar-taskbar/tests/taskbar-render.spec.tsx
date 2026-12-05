import { afterEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import type { SessionListState, SessionSummary } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionStatus, SessionStatusSnapshot } from '@deepseek-ai/dsh-client-ui-session-status/client'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { createSaveQueue, type DoneState } from '../src/client/dismissals.ts'
import { mountTaskBar, TaskBarErrorBoundary } from '../src/client/mount.tsx'
import { Group, TASKBAR_CSS, TaskBar, type TaskBarSessions, type TaskGroupKind } from '../src/client/TaskBar.tsx'
import type { TaskRow } from '../src/client/tasks.ts'

const sid = (value: string): SessionId => value as SessionId

function renderGroup(
  rows: TaskRow[],
  options: {
    kind?: TaskGroupKind
    label?: string
    collapsed?: boolean
    dismiss?: boolean
    clear?: boolean
  } = {},
): string {
  const kind = options.kind ?? 'running'
  const label = options.label ?? (kind === 'done' ? '运行结束' : kind === 'waiting' ? '等待回复' : '运行中')
  return renderToStaticMarkup(
    <Group
      kind={kind}
      label={label}
      rows={rows}
      collapsed={options.collapsed}
      onJump={() => {}}
      {...(options.dismiss ? { onDismiss: () => {} } : {})}
      {...(options.clear ? { onClear: () => {} } : {})}
    />,
  )
}

function makeSummary(id: string, overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id: sid(id),
    displayTitle: id,
    running: false,
    blank: false,
    updatedAt: 1,
    retainedBy: {},
    ...overrides,
  }
}

function makeList(rows: SessionSummary[]): SessionListState {
  return {
    ids: rows.map(r => r.id),
    byId: Object.fromEntries(rows.map(r => [r.id, r])),
    phase: 'ready',
    projectionsBySession: {},
  }
}

function makeStatus(entries: Record<string, Partial<SessionStatus>>): SessionStatusSnapshot {
  const map = new Map<SessionId, SessionStatus>()
  for (const [id, facts] of Object.entries(entries)) {
    map.set(sid(id), {
      running: undefined,
      pendingInteraction: undefined,
      completionUnread: false,
      completionFailed: false,
      ...facts,
    })
  }
  return map
}

function createStoreSource<T>(initial: T) {
  let value = initial
  const listeners = new Set<() => void>()
  return {
    getSnapshot: () => value,
    subscribe: (cb: () => void) => {
      listeners.add(cb)
      return () => { listeners.delete(cb) }
    },
    set(next: T) {
      value = next
      for (const cb of listeners) cb()
    },
  }
}

// --- Lightweight DOM stub supporting React 18 createRoot, MutationObserver & ResizeObserver ---
class StubNode {
  nodeType: number
  nodeName: string
  tagName: string
  namespaceURI = 'http://www.w3.org/1999/xhtml'
  ownerDocument: StubDocument
  parentNode: StubNode | null = null
  childNodes: StubNode[] = []
  attrs = new Map<string, string>()
  style: Record<string, string> = {}
  clientWidth = 260
  private listeners = new Map<string, Set<(event: unknown) => void>>()
  private _text = ''

  constructor(nodeType: number, nodeName: string, doc: StubDocument, text = '') {
    this.nodeType = nodeType
    this.nodeName = nodeName
    this.tagName = nodeName
    this.ownerDocument = doc
    this._text = text
  }

  get parentElement(): StubNode | null {
    return this.parentNode !== null && this.parentNode.nodeType === 1 ? this.parentNode : null
  }
  get firstChild(): StubNode | null { return this.childNodes[0] ?? null }
  get lastChild(): StubNode | null { return this.childNodes[this.childNodes.length - 1] ?? null }
  get nextSibling(): StubNode | null {
    if (this.parentNode === null) return null
    const i = this.parentNode.childNodes.indexOf(this)
    return i >= 0 ? (this.parentNode.childNodes[i + 1] ?? null) : null
  }
  get previousSibling(): StubNode | null {
    if (this.parentNode === null) return null
    const i = this.parentNode.childNodes.indexOf(this)
    return i > 0 ? (this.parentNode.childNodes[i - 1] ?? null) : null
  }
  get children(): StubNode[] { return this.childNodes.filter(n => n.nodeType === 1) }
  get isConnected(): boolean {
    let cur: StubNode | null = this
    while (cur !== null) {
      if (cur === this.ownerDocument) return true
      cur = cur.parentNode
    }
    return false
  }
  get nodeValue(): string { return this._text }
  set nodeValue(val: string) { this._text = String(val ?? '') }
  get textContent(): string {
    if (this.nodeType === 3 || this.nodeType === 8) return this._text
    return this.childNodes.map(c => c.textContent).join('')
  }
  set textContent(val: string) {
    for (const c of this.childNodes) c.parentNode = null
    this.childNodes = []
    const s = String(val ?? '')
    if (s !== '') this.appendChild(new StubNode(3, '#text', this.ownerDocument, s))
  }
  get id(): string { return this.attrs.get('id') ?? '' }
  set id(v: string) { this.setAttribute('id', v) }
  get className(): string { return this.attrs.get('class') ?? '' }
  set className(v: string) { this.setAttribute('class', v) }
  get title(): string { return this.attrs.get('title') ?? '' }
  set title(v: string) { this.setAttribute('title', v) }
  get type(): string { return this.attrs.get('type') ?? '' }
  set type(v: string) { this.setAttribute('type', v) }

  appendChild<T extends StubNode>(child: T): T {
    if (child.parentNode !== null) child.parentNode.removeChild(child)
    child.parentNode = this
    this.childNodes.push(child)
    return child
  }
  insertBefore<T extends StubNode>(child: T, ref: StubNode | null): T {
    if (ref === null) return this.appendChild(child)
    if (child.parentNode !== null) child.parentNode.removeChild(child)
    const idx = this.childNodes.indexOf(ref)
    child.parentNode = this
    if (idx === -1) this.childNodes.push(child)
    else this.childNodes.splice(idx, 0, child)
    return child
  }
  removeChild<T extends StubNode>(child: T): T {
    const idx = this.childNodes.indexOf(child)
    if (idx !== -1) this.childNodes.splice(idx, 1)
    child.parentNode = null
    return child
  }
  remove(): void { this.parentNode?.removeChild(this) }
  setAttribute(name: string, value: string): void { this.attrs.set(name, String(value)) }
  setAttributeNS(_ns: string | null, name: string, value: string): void { this.attrs.set(name, String(value)) }
  getAttribute(name: string): string | null { return this.attrs.has(name) ? (this.attrs.get(name) ?? '') : null }
  removeAttribute(name: string): void { this.attrs.delete(name) }
  hasAttribute(name: string): boolean { return this.attrs.has(name) }
  focus(): void { this.ownerDocument.activeElement = this }
  addEventListener(type: string, cb: (event: unknown) => void): void {
    const set = this.listeners.get(type) ?? new Set()
    set.add(cb)
    this.listeners.set(type, set)
  }
  removeEventListener(type: string, cb: (event: unknown) => void): void {
    this.listeners.get(type)?.delete(cb)
  }
  dispatchEvent(event: { type: string }): boolean {
    for (const cb of [...(this.listeners.get(event.type) ?? [])]) cb(event)
    return true
  }
  matches(selector: string): boolean {
    if (this.nodeType !== 1) return false
    return selector.split(',').some(part => this.matchesSingle(part.trim()))
  }
  private matchesSingle(sel: string): boolean {
    const tagMatch = /^([a-zA-Z0-9-]+)/.exec(sel)
    if (tagMatch !== null && this.tagName.toLowerCase() !== tagMatch[1]!.toLowerCase()) return false
    const attrRe = /\[([a-zA-Z0-9-]+)(?:="([^"]*)")?\]/g
    let m: RegExpExecArray | null
    while ((m = attrRe.exec(sel)) !== null) {
      const attrName = m[1]!
      const expected = m[2]
      if (!this.attrs.has(attrName)) return false
      if (expected !== undefined && this.attrs.get(attrName) !== expected) return false
    }
    return true
  }
  closest(selector: string): StubNode | null {
    let cur: StubNode | null = this
    while (cur !== null && cur.nodeType === 1) {
      if (cur.matches(selector)) return cur
      cur = cur.parentElement
    }
    return null
  }
  querySelector(selector: string): StubNode | null {
    return this.querySelectorAll(selector)[0] ?? null
  }
  querySelectorAll(selector: string): StubNode[] {
    const found: StubNode[] = []
    const walk = (node: StubNode): void => {
      for (const child of node.childNodes) {
        if (child.nodeType === 1) {
          if (child.matches(selector)) found.push(child)
          walk(child)
        }
      }
    }
    walk(this)
    return found
  }
}

class StubDocument extends StubNode {
  documentElement: StubNode
  head: StubNode
  body: StubNode
  activeElement: StubNode | null = null
  visibilityState: 'visible' | 'hidden' = 'visible'
  defaultView: unknown

  constructor() {
    super(9, '#document', null as unknown as StubDocument)
    this.ownerDocument = this
    this.documentElement = new StubNode(1, 'HTML', this)
    this.head = new StubNode(1, 'HEAD', this)
    this.body = new StubNode(1, 'BODY', this)
    this.appendChild(this.documentElement)
    this.documentElement.appendChild(this.head)
    this.documentElement.appendChild(this.body)
  }

  createElement(tag: string): StubNode { return new StubNode(1, tag.toUpperCase(), this) }
  createElementNS(ns: string, tag: string): StubNode {
    const el = new StubNode(1, tag.toUpperCase(), this)
    el.namespaceURI = ns
    return el
  }
  createTextNode(text: string): StubNode { return new StubNode(3, '#text', this, text) }
  createComment(text: string): StubNode { return new StubNode(8, '#comment', this, text) }
}

interface RecordedMutationObserver {
  callback: () => void
  target: unknown
  options: MutationObserverInit | undefined
  disconnected: boolean
}

interface RecordedResizeObserver {
  callback: () => void
  targets: Set<unknown>
  disconnected: boolean
}

function installDomEnv() {
  const g = globalThis as Record<string, unknown>
  const saved: Record<string, unknown> = {}
  const keys = [
    'window', 'document', 'MutationObserver', 'ResizeObserver',
    'fetch', 'BroadcastChannel', 'IS_REACT_ACT_ENVIRONMENT',
    'Node', 'Element', 'HTMLElement', 'SVGElement', 'HTMLIFrameElement', 'ShadowRoot',
  ]
  for (const k of keys) saved[k] = g[k]

  const doc = new StubDocument()
  const mutationObservers: RecordedMutationObserver[] = []
  const resizeObservers: RecordedResizeObserver[] = []

  class MockMutationObserver {
    record: RecordedMutationObserver
    constructor(cb: () => void) {
      this.record = { callback: cb, target: undefined, options: undefined, disconnected: false }
      mutationObservers.push(this.record)
    }
    observe(target: unknown, options?: MutationObserverInit) {
      this.record.target = target
      this.record.options = options
      this.record.disconnected = false
    }
    disconnect() { this.record.disconnected = true }
    takeRecords() { return [] }
  }

  class MockResizeObserver {
    record: RecordedResizeObserver
    constructor(cb: () => void) {
      this.record = { callback: cb, targets: new Set(), disconnected: false }
      resizeObservers.push(this.record)
    }
    observe(target: unknown) { this.record.targets.add(target) }
    unobserve(target: unknown) { this.record.targets.delete(target) }
    disconnect() { this.record.disconnected = true; this.record.targets.clear() }
  }

  doc.defaultView = globalThis
  g['window'] = globalThis
  g['document'] = doc
  g['Node'] = StubNode
  g['Element'] = StubNode
  g['HTMLElement'] = StubNode
  g['SVGElement'] = StubNode
  g['HTMLIFrameElement'] = class HTMLIFrameElement {}
  g['ShadowRoot'] = class ShadowRoot {}
  g['MutationObserver'] = MockMutationObserver
  g['ResizeObserver'] = MockResizeObserver
  g['BroadcastChannel'] = undefined
  g['IS_REACT_ACT_ENVIRONMENT'] = true

  return {
    doc,
    mutationObservers,
    resizeObservers,
    restore() {
      for (const k of keys) {
        if (saved[k] === undefined) delete g[k]
        else g[k] = saved[k]
      }
    },
  }
}

const restores: Array<() => void> = []
afterEach(() => {
  vi.useRealTimers()
  while (restores.length > 0) restores.pop()!()
})

describe('Group & TaskBar static markup + Dracula design tokens', () => {
  it('carries session id on rows so same-titled sessions stay distinguishable', () => {
    const markup = renderGroup([
      { id: sid('session-a'), title: '同名标题' },
      { id: sid('session-b'), title: '同名标题' },
    ])
    expect(markup).toContain('data-taskbar-row=""')
    expect(markup).toContain('data-session-id="session-a"')
    expect(markup).toContain('data-session-id="session-b"')
    expect(markup.match(/data-session-id=/g)).toHaveLength(2)
  })

  it('renders failed-done badge with alert-circle icon and failure ARIA label', () => {
    const markup = renderGroup(
      [{ id: sid('err-1'), title: '构建失败任务', failed: true }],
      { kind: 'done', dismiss: true },
    )
    expect(markup).toContain('data-taskbar-failed="true"')
    expect(markup).toContain('data-status="failed"')
    expect(markup).toContain('aria-label="构建失败任务，运行失败"')
    expect(markup).toContain('aria-label="关闭：构建失败任务"')
  })

  it('marks active current session with aria-current="page" and data-taskbar-active', () => {
    const markup = renderGroup(
      [{ id: sid('active-1'), title: '当前对话', active: true }],
      { kind: 'running' },
    )
    expect(markup).toContain('aria-current="page"')
    expect(markup).toContain('data-taskbar-active="true"')
  })

  it('renders collapsible group header with tabular count pill and hides list when collapsed', () => {
    const rows = [
      { id: sid('a'), title: '一' },
      { id: sid('b'), title: '二' },
    ]
    const expanded = renderGroup(rows, { kind: 'done', collapsed: false, dismiss: true, clear: true })
    expect(expanded).toContain('aria-expanded="true"')
    expect(expanded).toContain('data-taskbar-count="done">2</span>')
    expect(expanded).toContain('data-taskbar-clear=""')
    expect(expanded).toContain('<ul ')

    const collapsed = renderGroup(rows, { kind: 'done', collapsed: true, dismiss: true, clear: true })
    expect(collapsed).toContain('aria-expanded="false"')
    expect(collapsed).not.toContain('<ul ')

    // Single done row does not show batch clear button.
    const single = renderGroup([rows[0]!], { kind: 'done', dismiss: true, clear: true })
    expect(single).not.toContain('data-taskbar-clear')
  })

  it('uses crisp inline SVGs, semantic landmarks, zero emojis, zero hardcoded hex colors, and no one-sided left bar', () => {
    const doneHtml = renderGroup(
      [{ id: sid('d1'), title: '完成' }, { id: sid('d2'), title: '报错', failed: true }],
      { kind: 'done', dismiss: true, clear: true },
    )
    const runningHtml = renderGroup([{ id: sid('r1'), title: '跑着' }], { kind: 'running' })
    const waitingHtml = renderGroup([{ id: sid('w1'), title: '等回复' }], { kind: 'waiting' })
    const combined = doneHtml + runningHtml + waitingHtml

    // All icons are SVG with aria-hidden="true".
    expect(combined).toContain('<svg ')
    expect(combined).toContain('aria-hidden="true"')
    expect(combined).not.toMatch(/[🟢🔴🟡✕✖]/u)
    expect(combined).not.toContain('<style')

    // Zero hardcoded hex or rgb() colors anywhere in markup or head stylesheet.
    expect(combined).not.toMatch(/#[0-9a-fA-F]{3,8}\b/)
    expect(TASKBAR_CSS).not.toMatch(/#[0-9a-fA-F]{3,8}\b/)
    expect(TASKBAR_CSS).not.toMatch(/rgba?\(/i)
    // Craft-floor ban: never use a one-sided left border on a rounded box.
    expect(TASKBAR_CSS).not.toMatch(/border-left|border-inline-start/i)
    expect(TASKBAR_CSS).toContain('prefers-reduced-motion')
    expect(TASKBAR_CSS).toContain('tabular-nums')
    expect(TASKBAR_CSS).toContain('--dsw-alias-brand-primary')
    // Pure CSS collapse rule hides taskbar immediately when sidebar collapses, even in throttled tabs.
    expect(TASKBAR_CSS).toContain('[data-sidebar-collapsed="true"] [data-dsh-taskbar-anchor]')
    // Taskbar expands naturally without a max-height scroll cap clipping running rows.
    expect(TASKBAR_CSS).not.toContain('max-height:')
    expect(TASKBAR_CSS).not.toContain('overflow-y:auto')
  })

  it('renders semantic <nav> landmark and <section>/<ul>/<li> structure for full TaskBar', () => {
    const sessions: TaskBarSessions = {
      list: createStoreSource(makeList([
        makeSummary('s1', { displayTitle: '主任务', retainedBy: { mainView: 1 } }),
      ])),
      status: createStoreSource(makeStatus({ s1: { running: true } })),
      open: () => {},
    }
    const html = renderToStaticMarkup(<TaskBar sessions={sessions} />)
    expect(html).toContain('<nav data-dsh-taskbar="" aria-label="会话任务栏">')
    expect(html).toContain('<section ')
    expect(html).toContain('<ul ')
    expect(html).toContain('<li ')
    expect(html).not.toContain('<style')
  })

  it('renders nothing for an empty group', () => {
    expect(renderGroup([])).toBe('')
  })
})

describe('createSaveQueue serialized PUT regression', () => {
  it('serializes writes and coalesces intermediate states so older PUTs never overwrite newer ones', async () => {
    let inFlight = 0
    let maxConcurrent = 0
    const started: DoneState[] = []
    const resolvers: Array<() => void> = []

    const queue = createSaveQueue(async (state) => {
      inFlight += 1
      maxConcurrent = Math.max(maxConcurrent, inFlight)
      started.push(state)
      await new Promise<void>(resolve => { resolvers.push(resolve) })
      inFlight -= 1
    })

    const s1: DoneState = { shown: [sid('a')], unread: [sid('a')] }
    const s2: DoneState = { shown: [sid('a'), sid('b')], unread: [sid('a'), sid('b')] }
    const s3: DoneState = { shown: [sid('b')], unread: [sid('a'), sid('b')] }

    const saved: DoneState[] = []
    queue.enqueue(s1, s => saved.push(s))
    queue.enqueue(s2, s => saved.push(s))
    queue.enqueue(s3, s => saved.push(s))

    expect(started).toEqual([s1])
    expect(maxConcurrent).toBe(1)

    resolvers.shift()!()
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(started).toEqual([s1, s3])
    expect(maxConcurrent).toBe(1)

    resolvers.shift()!()
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(saved).toEqual([s1, s3])
    queue.cancel()
  })
})

describe('DOM-stub mount, ResizeObserver, hydration, and offline no-wipe regressions', () => {
  it('mountTaskBar disconnects body observer once slot mounts, dedupes head style, and cleans up on dispose', async () => {
    const env = installDomEnv()
    restores.push(env.restore)
    const g = globalThis as Record<string, unknown>
    g['fetch'] = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ shown: [], unread: [] }),
    })

    const sessions: TaskBarSessions = {
      list: createStoreSource(makeList([])),
      status: createStoreSource(makeStatus({})),
      open: () => {},
    }

    let dispose!: () => void
    await act(async () => {
      dispose = mountTaskBar(sessions)
    })

    // Style injected once in head; body observer active because slot is missing.
    expect(env.doc.head.querySelectorAll('style[data-dsh-taskbar-style]')).toHaveLength(1)
    expect(env.mutationObservers).toHaveLength(1)
    expect(env.mutationObservers[0]!.target).toBe(env.doc.body)
    expect(env.mutationObservers[0]!.options).toEqual({ childList: true, subtree: true })
    expect(env.mutationObservers[0]!.disconnected).toBe(false)

    // Insert sidebar + slot, trigger body observer.
    const sidebar = env.doc.createElement('div')
    const slot = env.doc.createElement('div')
    slot.setAttribute('data-slot', 'sidebar.workspaces')
    sidebar.appendChild(slot)
    env.doc.body.appendChild(sidebar)

    await act(async () => {
      env.mutationObservers[0]!.callback()
    })

    // Body observer disconnected immediately; parent observer watches only sidebar without subtree.
    expect(env.mutationObservers[0]!.disconnected).toBe(true)
    expect(env.mutationObservers).toHaveLength(2)
    expect(env.mutationObservers[1]!.target).toBe(sidebar)
    expect(env.mutationObservers[1]!.options).toEqual({ childList: true })
    expect(sidebar.querySelector('[data-dsh-taskbar-anchor]')).not.toBeNull()

    // Detach anchor to simulate sidebar remount -> parentObserver re-attaches cleanly.
    const firstAnchor = sidebar.querySelector('[data-dsh-taskbar-anchor]')!
    firstAnchor.remove()
    await act(async () => {
      env.mutationObservers[1]!.callback()
    })
    const secondAnchor = sidebar.querySelector('[data-dsh-taskbar-anchor]')
    expect(secondAnchor).not.toBeNull()
    expect(secondAnchor).not.toBe(firstAnchor)
    expect(env.mutationObservers[1]!.disconnected).toBe(true)
    expect(env.mutationObservers[2]!.disconnected).toBe(false)

    // Dispose cleans up anchor, observers, and head style.
    await act(async () => { dispose() })
    expect(env.mutationObservers[2]!.disconnected).toBe(true)
    expect(sidebar.querySelector('[data-dsh-taskbar-anchor]')).toBeNull()
    expect(env.doc.head.querySelectorAll('style[data-dsh-taskbar-style]')).toHaveLength(0)
  })

  it('observes host unconditionally even when initially empty (total === 0) and hides on collapse', async () => {
    const env = installDomEnv()
    restores.push(env.restore)
    const g = globalThis as Record<string, unknown>
    g['fetch'] = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ shown: [], unread: [] }),
    })

    const listSrc = createStoreSource(makeList([]))
    const statusSrc = createStoreSource(makeStatus({}))
    const sessions: TaskBarSessions = { list: listSrc, status: statusSrc, open: () => {} }

    const frame = env.doc.createElement('div')
    const host = env.doc.createElement('div')
    host.clientWidth = 260
    frame.appendChild(host)
    env.doc.body.appendChild(frame)

    const root = createRoot(host as unknown as HTMLElement)
    restores.push(() => { act(() => { root.unmount() }) })

    await act(async () => {
      root.render(<TaskBar sessions={sessions} host={host as unknown as HTMLElement} />)
    })

    // Even with total === 0 (returning null), ResizeObserver is attached to host.
    expect(host.querySelector('[data-dsh-taskbar]')).toBeNull()
    expect(env.resizeObservers).toHaveLength(1)
    expect(env.resizeObservers[0]!.targets.has(host)).toBe(true)

    // Task appears -> rendered.
    await act(async () => {
      listSrc.set(makeList([makeSummary('run-1', { displayTitle: '运行任务' })]))
      statusSrc.set(makeStatus({ 'run-1': { running: true } }))
    })
    expect(host.querySelector('[data-dsh-taskbar]')).not.toBeNull()

    // Collapse sidebar width below 100px -> hides.
    await act(async () => {
      host.clientWidth = 48
      env.resizeObservers[0]!.callback()
    })
    expect(host.querySelector('[data-dsh-taskbar]')).toBeNull()

    // Expand width again, but set data-sidebar-collapsed="true" on ancestor -> stays hidden.
    await act(async () => {
      host.clientWidth = 260
      frame.setAttribute('data-sidebar-collapsed', 'true')
      env.resizeObservers[0]!.callback()
    })
    expect(host.querySelector('[data-dsh-taskbar]')).toBeNull()

    // Remove collapsed attribute -> visible again.
    await act(async () => {
      frame.removeAttribute('data-sidebar-collapsed')
      env.resizeObservers[0]!.callback()
    })
    expect(host.querySelector('[data-dsh-taskbar]')).not.toBeNull()
  })

  it('does not wipe SQLite with PUT on GET failure, retries with backoff, and avoids redundant initial PUT', async () => {
    vi.useFakeTimers()
    const env = installDomEnv()
    restores.push(env.restore)

    let getCalls = 0
    const putBodies: unknown[] = []
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.method === 'PUT') {
        putBodies.push(JSON.parse(String(init.body)))
        return { ok: true, status: 200, json: async () => ({ ok: true }) }
      }
      getCalls += 1
      if (getCalls === 1) {
        return { ok: false, status: 503, json: async () => ({ error: 'offline' }) }
      }
      return { ok: true, status: 200, json: async () => ({ shown: ['persisted'], unread: ['persisted'] }) }
    })
    ;(globalThis as Record<string, unknown>)['fetch'] = fetchMock

    const listSrc = createStoreSource(makeList([
      makeSummary('persisted', { displayTitle: '历史完成' }),
      makeSummary('local', { displayTitle: '离线会话' }),
    ]))
    const statusSrc = createStoreSource(makeStatus({
      local: { running: true },
    }))
    const sessions: TaskBarSessions = { list: listSrc, status: statusSrc, open: () => {} }

    const host = env.doc.createElement('div')
    env.doc.body.appendChild(host)
    const root = createRoot(host as unknown as HTMLElement)
    restores.push(() => { act(() => { root.unmount() }) })

    await act(async () => {
      root.render(<TaskBar sessions={sessions} host={host as unknown as HTMLElement} />)
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(getCalls).toBe(1)
    // While offline, zero PUTs even if another session changes.
    expect(putBodies).toHaveLength(0)

    // Advance timer for bounded backoff retry GET (2000ms).
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2100)
    })
    expect(getCalls).toBe(2)
    // Hydrated persisted row without firing any redundant PUT!
    expect(putBodies).toHaveLength(0)
    expect(host.querySelector('[data-session-id="persisted"]')).not.toBeNull()

    // Now local finishes: seenRunning captured it earlier, so ONE PUT persists both rows.
    await act(async () => {
      statusSrc.set(makeStatus({ local: { running: false } }))
      await Promise.resolve()
    })
    expect(putBodies).toHaveLength(1)
    expect(putBodies[0]).toEqual({
      shown: ['persisted', 'local'],
      unread: ['persisted', 'local'],
    })
  })

  it('syncs multi-tab BroadcastChannel updates without echoing a PUT and captures seenRunning while GET is in flight', async () => {
    const env = installDomEnv()
    restores.push(env.restore)
    const g = globalThis as Record<string, unknown>

    const channels: Array<{ onmessage: ((ev: { data: unknown }) => void) | null; posted: unknown[]; closed: boolean }> = []
    class MockBroadcastChannel {
      onmessage: ((ev: { data: unknown }) => void) | null = null
      posted: unknown[] = []
      closed = false
      constructor(_name: string) { channels.push(this) }
      postMessage(msg: unknown) { this.posted.push(msg) }
      close() { this.closed = true }
    }
    g['BroadcastChannel'] = MockBroadcastChannel

    let resolveGet!: (val: unknown) => void
    const putBodies: unknown[] = []
    g['fetch'] = vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.method === 'PUT') {
        putBodies.push(JSON.parse(String(init.body)))
        return { ok: true, status: 200, json: async () => ({ ok: true }) }
      }
      return await new Promise(resolve => { resolveGet = resolve })
    })

    const listSrc = createStoreSource(makeList([
      makeSummary('in-flight-run', { displayTitle: '加载中运行的会话' }),
      makeSummary('other-tab', { displayTitle: '另一标签完成的会话' }),
    ]))
    // Already running while initial GET is still in flight!
    const statusSrc = createStoreSource(makeStatus({ 'in-flight-run': { running: true } }))
    const sessions: TaskBarSessions = { list: listSrc, status: statusSrc, open: () => {} }

    const host = env.doc.createElement('div')
    env.doc.body.appendChild(host)
    const root = createRoot(host as unknown as HTMLElement)
    restores.push(() => { act(() => { root.unmount() }) })

    await act(async () => {
      root.render(<TaskBar sessions={sessions} host={host as unknown as HTMLElement} />)
    })
    expect(putBodies).toHaveLength(0)

    // Finishes BEFORE GET resolves!
    await act(async () => {
      statusSrc.set(makeStatus({ 'in-flight-run': { running: false } }))
    })
    // Still loading: no PUT yet.
    expect(putBodies).toHaveLength(0)

    // Now initial GET resolves empty -> immediate fold announces in-flight-run and persists ONCE.
    await act(async () => {
      resolveGet({ ok: true, status: 200, json: async () => ({ shown: [], unread: [] }) })
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(putBodies).toEqual([{ shown: ['in-flight-run'], unread: ['in-flight-run'] }])
    expect(channels).toHaveLength(1)
    expect(channels[0]!.posted).toHaveLength(1)

    // Another tab broadcasts a newer state -> UI adopts it WITHOUT echoing a PUT back.
    await act(async () => {
      channels[0]!.onmessage?.({
        data: {
          type: 'done-updated',
          state: { shown: ['other-tab'], unread: ['in-flight-run', 'other-tab'] },
        },
      })
    })
    expect(host.querySelector('[data-session-id="other-tab"]')).not.toBeNull()
    expect(putBodies).toHaveLength(1)
  })

  it('TaskBarErrorBoundary degrades render errors gracefully to empty output', async () => {
    const env = installDomEnv()
    restores.push(env.restore)
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    restores.push(() => errSpy.mockRestore())

    function Boom(): never { throw new Error('simulated render crash') }
    const host = env.doc.createElement('div')
    env.doc.body.appendChild(host)
    const root = createRoot(host as unknown as HTMLElement)
    restores.push(() => { act(() => { root.unmount() }) })

    await act(async () => {
      root.render(<TaskBarErrorBoundary><Boom /></TaskBarErrorBoundary>)
    })
    expect(host.childNodes).toHaveLength(0)
  })
})
