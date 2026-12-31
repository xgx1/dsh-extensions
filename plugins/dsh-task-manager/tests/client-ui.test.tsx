import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  AcceptanceWorkbenchView,
  CLIENT_CSS,
  CreateTaskModal,
  MarkdownView,
  SidebarBar,
  SidebarGroup,
  StatusBadge,
  TaskAttachmentPicker,
  TaskAttachments,
  TaskPanel,
  apply,
  inject,
  installStyles,
  mountSidebarBar,
  resetClientModuleState,
} from '../src/client/index.tsx'
import { ProjectGraphView } from '../src/client/ProjectGraphView.tsx'
import {
  DICTS,
  MAX_TASK_ATTACHMENTS,
  SIDEBAR_CHANNEL,
  SIDEBAR_DONE_PATH,
  STATUSES,
  countActiveAlerts,
  publishTasks,
  resetSharedTaskTitles,
  type Alert,
  type ClientContext,
  type ContextInfo,
  type SessionListState,
  type SessionStatus,
  type SessionStatusSnapshot,
  type SessionSummary,
  type SidebarSessions,
  type StateSnapshot,
  type TaskAttachment,
  type TaskRecord,
} from '../src/client/model.ts'

// --- Lightweight DOM stub for React 18 createRoot + MutationObserver + ResizeObserver ---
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
  disabled = false
  checked = false
  private _value = ''
  private _text = ''
  private listeners = new Map<string, Set<(e: unknown) => void>>()

  constructor(nodeType: number, nodeName: string, doc: StubDocument, text = '') {
    this.nodeType = nodeType
    this.nodeName = nodeName
    this.tagName = nodeName
    this.ownerDocument = doc
    this._text = text
  }
  get parentElement(): StubNode | null { return this.parentNode && this.parentNode.nodeType === 1 ? this.parentNode : null }
  get firstChild(): StubNode | null { return this.childNodes[0] ?? null }
  get lastChild(): StubNode | null { return this.childNodes[this.childNodes.length - 1] ?? null }
  get nextSibling(): StubNode | null {
    if (!this.parentNode) return null
    const i = this.parentNode.childNodes.indexOf(this)
    return i >= 0 ? (this.parentNode.childNodes[i + 1] ?? null) : null
  }
  get previousSibling(): StubNode | null {
    if (!this.parentNode) return null
    const i = this.parentNode.childNodes.indexOf(this)
    return i > 0 ? (this.parentNode.childNodes[i - 1] ?? null) : null
  }
  get children(): StubNode[] { return this.childNodes.filter((n) => n.nodeType === 1) }
  get isConnected(): boolean {
    let cur: StubNode | null = this
    while (cur) { if (cur === this.ownerDocument) return true; cur = cur.parentNode }
    return false
  }
  get nodeValue(): string { return this._text }
  set nodeValue(v: string) { this._text = String(v ?? '') }
  get textContent(): string {
    return this.nodeType === 3 || this.nodeType === 8 ? this._text : this.childNodes.map((c) => c.textContent).join('')
  }
  set textContent(v: string) {
    for (const c of this.childNodes) c.parentNode = null
    this.childNodes = []
    const s = String(v ?? '')
    if (s !== '') this.appendChild(new StubNode(3, '#text', this.ownerDocument, s))
  }
  get value(): string { return this._value }
  set value(v: string) { this._value = String(v ?? ''); this.attrs.set('value', this._value) }
  get defaultValue(): string { return this._value }
  set defaultValue(v: string) { this.value = v }
  get defaultChecked(): boolean { return this.checked }
  set defaultChecked(v: boolean) { this.checked = Boolean(v) }
  get id(): string { return this.attrs.get('id') ?? '' }
  set id(v: string) { this.setAttribute('id', v) }
  get className(): string { return this.attrs.get('class') ?? '' }
  set className(v: string) { this.setAttribute('class', v) }
  get title(): string { return this.attrs.get('title') ?? '' }
  set title(v: string) { this.setAttribute('title', v) }
  get type(): string { return this.attrs.get('type') ?? '' }
  set type(v: string) { this.setAttribute('type', v) }
  get name(): string { return this.attrs.get('name') ?? '' }
  set name(v: string) { this.setAttribute('name', v) }
  get htmlFor(): string { return this.attrs.get('for') ?? '' }
  set htmlFor(v: string) { this.setAttribute('for', v) }
  get options(): StubNode[] { return this.querySelectorAll('option') }
  appendChild<T extends StubNode>(child: T): T {
    if (child.parentNode) child.parentNode.removeChild(child)
    child.parentNode = this; this.childNodes.push(child); return child
  }
  insertBefore<T extends StubNode>(child: T, ref: StubNode | null): T {
    if (!ref) return this.appendChild(child)
    if (child.parentNode) child.parentNode.removeChild(child)
    const i = this.childNodes.indexOf(ref); child.parentNode = this
    if (i === -1) this.childNodes.push(child); else this.childNodes.splice(i, 0, child)
    return child
  }
  removeChild<T extends StubNode>(child: T): T {
    const i = this.childNodes.indexOf(child)
    if (i !== -1) this.childNodes.splice(i, 1)
    child.parentNode = null; return child
  }
  remove(): void { this.parentNode?.removeChild(this) }
  setAttribute(k: string, v: string): void {
    const s = String(v); this.attrs.set(k, s)
    if (k === 'value') this._value = s
    if (k === 'disabled') this.disabled = true
    if (k === 'checked') this.checked = true
  }
  setAttributeNS(_ns: string | null, k: string, v: string): void { this.setAttribute(k, v) }
  getAttribute(k: string): string | null { return this.attrs.has(k) ? (this.attrs.get(k) ?? '') : null }
  removeAttribute(k: string): void {
    this.attrs.delete(k)
    if (k === 'disabled') this.disabled = false
    if (k === 'checked') this.checked = false
  }
  hasAttribute(k: string): boolean { return this.attrs.has(k) }
  focus(): void { this.ownerDocument.activeElement = this }
  blur(): void { if (this.ownerDocument.activeElement === this) this.ownerDocument.activeElement = null }
  addEventListener(type: string, cb: (e: unknown) => void): void {
    const set = this.listeners.get(type) ?? new Set(); set.add(cb); this.listeners.set(type, set)
  }
  removeEventListener(type: string, cb: (e: unknown) => void): void { this.listeners.get(type)?.delete(cb) }
  dispatchEvent(raw: Record<string, unknown> & { type: string }): boolean {
    let stopped = false; let prevented = false
    const ev: Record<string, unknown> & { type: string; bubbles: boolean; currentTarget: StubNode } = {
      bubbles: true, cancelable: true, ...raw, target: raw.target ?? this, currentTarget: this,
      get defaultPrevented() { return prevented },
      preventDefault() { prevented = true },
      stopPropagation() { stopped = true },
      stopImmediatePropagation() { stopped = true },
    }
    let cur: StubNode | null = this
    while (cur && !stopped) {
      ev.currentTarget = cur
      for (const cb of [...(cur.listeners.get(ev.type) ?? [])]) { cb(ev); if (stopped) break }
      if (!ev.bubbles) break
      cur = cur.parentNode
    }
    return !prevented
  }
  matches(selector: string): boolean {
    if (this.nodeType !== 1) return false
    return selector.split(',').some((part) => this.matchesSingle(part.trim()))
  }
  private matchesSingle(sel: string): boolean {
    const parts = sel.match(/(?:\[[^\]]*\]|[^\s])+/g) ?? []
    if (parts.length > 1) {
      if (!this.matchesSimple(parts[parts.length - 1]!)) return false
      let anc = this.parentElement
      for (let idx = parts.length - 2; idx >= 0; idx -= 1) {
        while (anc && !anc.matchesSimple(parts[idx]!)) anc = anc.parentElement
        if (!anc) return false
        anc = anc.parentElement
      }
      return true
    }
    return this.matchesSimple(parts[0] ?? '')
  }
  private matchesSimple(sel: string): boolean {
    const withoutAttrs = sel.replace(/\[[^\]]*\]/g, '')
    const tag = /^([a-zA-Z0-9-]+)/.exec(withoutAttrs)
    if (tag && this.tagName.toLowerCase() !== tag[1]!.toLowerCase()) return false
    const cls = /\.([a-zA-Z0-9_-]+)/g
    let cm: RegExpExecArray | null
    const classes = (this.attrs.get('class') ?? '').split(/\s+/).filter(Boolean)
    while ((cm = cls.exec(withoutAttrs)) !== null) { if (!classes.includes(cm[1]!)) return false }
    const attrRe = /\[([a-zA-Z0-9-]+)(?:="([^"]*)")?\]/g
    let m: RegExpExecArray | null
    while ((m = attrRe.exec(sel)) !== null) {
      if (!this.attrs.has(m[1]!)) return false
      if (m[2] !== undefined && this.attrs.get(m[1]!) !== m[2]) return false
    }
    return true
  }
  closest(selector: string): StubNode | null {
    let cur: StubNode | null = this
    while (cur && cur.nodeType === 1) { if (cur.matches(selector)) return cur; cur = cur.parentElement }
    return null
  }
  querySelector(selector: string): StubNode | null { return this.querySelectorAll(selector)[0] ?? null }
  querySelectorAll(selector: string): StubNode[] {
    const found: StubNode[] = []
    const walk = (n: StubNode): void => {
      for (const c of n.childNodes) { if (c.nodeType === 1) { if (c.matches(selector)) found.push(c); walk(c) } }
    }
    walk(this); return found
  }
}

class StubDocument extends StubNode {
  documentElement: StubNode; head: StubNode; body: StubNode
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
  createElementNS(ns: string, tag: string): StubNode { const el = new StubNode(1, tag.toUpperCase(), this); el.namespaceURI = ns; return el }
  createTextNode(text: string): StubNode { return new StubNode(3, '#text', this, text) }
  createComment(text: string): StubNode { return new StubNode(8, '#comment', this, text) }
}

function reactProps(node: StubNode): Record<string, unknown> {
  const rec = node as unknown as Record<string, unknown>
  const key = Object.keys(rec).find((k) => k.startsWith('__reactProps$'))
  return key ? (rec[key] as Record<string, unknown>) : {}
}
async function clickNode(node: StubNode): Promise<void> {
  await act(async () => {
    const fn = reactProps(node).onClick
    if (typeof fn === 'function') (fn as (e: unknown) => void)({ preventDefault() {}, stopPropagation() {}, target: node, currentTarget: node })
    else node.dispatchEvent({ type: 'click' })
  })
}
async function changeNode(node: StubNode, value: string | boolean): Promise<void> {
  await act(async () => {
    if (typeof value === 'boolean') node.checked = value
    else node.value = value
    const fn = reactProps(node).onChange
    if (typeof fn === 'function') (fn as (e: unknown) => void)({ target: node, currentTarget: node })
  })
}
async function submitForm(form: StubNode): Promise<void> {
  await act(async () => {
    const fn = reactProps(form).onSubmit
    if (typeof fn === 'function') (fn as (e: unknown) => void)({ preventDefault() {}, stopPropagation() {}, target: form, currentTarget: form })
  })
}

interface RecordedMO { callback: () => void; target: unknown; options?: MutationObserverInit; disconnected: boolean }
interface RecordedRO { callback: () => void; targets: Set<unknown>; disconnected: boolean }

function installDomEnv() {
  const g = globalThis as Record<string, unknown>
  const keys = ['window', 'document', 'MutationObserver', 'ResizeObserver', 'fetch', 'BroadcastChannel', 'IS_REACT_ACT_ENVIRONMENT', 'Node', 'Element', 'HTMLElement', 'SVGElement', 'HTMLIFrameElement', 'ShadowRoot']
  const saved: Record<string, unknown> = {}
  for (const k of keys) saved[k] = g[k]
  const doc = new StubDocument()
  const mos: RecordedMO[] = []; const ros: RecordedRO[] = []
  const bcMessages: Array<{ channel: string; data: unknown }> = []
  class MockMO {
    rec: RecordedMO
    constructor(cb: () => void) { this.rec = { callback: cb, target: undefined, disconnected: false }; mos.push(this.rec) }
    observe(t: unknown, o?: MutationObserverInit) { this.rec.target = t; this.rec.options = o; this.rec.disconnected = false }
    disconnect() { this.rec.disconnected = true }
    takeRecords() { return [] }
  }
  class MockRO {
    rec: RecordedRO
    constructor(cb: () => void) { this.rec = { callback: cb, targets: new Set(), disconnected: false }; ros.push(this.rec) }
    observe(t: unknown) { this.rec.targets.add(t) }
    unobserve(t: unknown) { this.rec.targets.delete(t) }
    disconnect() { this.rec.disconnected = true; this.rec.targets.clear() }
  }
  class MockBC {
    name: string; onmessage: ((e: { data: unknown }) => void) | null = null
    constructor(name: string) { this.name = name }
    postMessage(data: unknown) { bcMessages.push({ channel: this.name, data }) }
    close() {}
  }
  doc.defaultView = globalThis
  g.window = globalThis; g.document = doc
  g.Node = StubNode; g.Element = StubNode; g.HTMLElement = StubNode; g.SVGElement = StubNode
  g.HTMLIFrameElement = class {}; g.ShadowRoot = class {}
  g.MutationObserver = MockMO; g.ResizeObserver = MockRO; g.BroadcastChannel = MockBC
  g.IS_REACT_ACT_ENVIRONMENT = true
  return {
    doc, mos, ros, bcMessages,
    restore() { for (const k of keys) { if (saved[k] === undefined) delete g[k]; else g[k] = saved[k] } },
  }
}

function makeTask(overrides: Partial<TaskRecord> = {}): TaskRecord {
  return {
    id: 'task-1', title: 'Redesign UI', content: 'Build clean master-detail workbench',
    status: 'queued', project: '/home/sx/projects/MyAI', directory: '/home/sx/projects/MyAI',
    runMode: 'cwd', needsReview: false, acknowledged: false, autoRetries: 0,
    questions: [], createdAt: 1_700_000_000_000, updatedAt: 1_700_000_050_000,
    ...overrides,
  }
}
function makeSummary(id: string, overrides: Partial<SessionSummary> = {}): SessionSummary {
  return { id, displayTitle: id, running: false, updatedAt: 10, retainedBy: {}, ...overrides }
}
function makeList(rows: SessionSummary[], phase = 'ready'): SessionListState {
  return { ids: rows.map((r) => r.id), byId: Object.fromEntries(rows.map((r) => [r.id, r])), phase }
}
function makeStatus(entries: Record<string, Partial<SessionStatus>>): SessionStatusSnapshot {
  const map = new Map<string, SessionStatus>()
  for (const [id, f] of Object.entries(entries)) {
    map.set(id, { running: undefined, pendingInteraction: undefined, completionUnread: false, completionFailed: false, ...f })
  }
  return map
}
function createSource<T>(initial: T) {
  let val = initial; const cbs = new Set<() => void>()
  return {
    getSnapshot: () => val,
    subscribe: (cb: () => void) => { cbs.add(cb); return () => { cbs.delete(cb) } },
    set(next: T) { val = next; for (const cb of cbs) cb() },
  }
}
function jsonResp(body: unknown, status = 200) {
  return { ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(body), json: async () => body }
}

const cleanups: Array<() => void> = []
afterEach(() => {
  vi.useRealTimers()
  while (cleanups.length > 0) cleanups.pop()!()
  resetClientModuleState()
  resetSharedTaskTitles()
})

// Host dark-theme tokens mirrored from deepseek-harness/packages/client/ui-theme/src/styles/design-platform.css
// (body[data-ds-dark-theme]); only the tokens resolved by task-manager button styles are listed.
const HOST_DARK_THEME_TOKENS: Record<string, string> = {
  '--dsw-static-neutral-bluish-00': 'rgb(255, 255, 255)',
  '--dsw-static-neutral-bluish-50': 'rgb(249, 250, 251)',
  '--dsw-static-neutral-bluish-100': 'rgb(235, 238, 242)',
  '--dsw-static-neutral-bluish-200': 'rgb(225, 229, 238)',
  '--dsw-static-neutral-bluish-300': 'rgb(207, 211, 214)',
  '--dsw-static-neutral-bluish-400': 'rgb(173, 178, 184)',
  '--dsw-static-neutral-bluish-800': 'rgb(53, 54, 56)',
  '--dsw-static-neutral-bluish-1000': 'rgb(15, 17, 21)',
  '--dsw-static-deepseek-400': 'rgb(122, 170, 255)',
  '--dsw-static-deepseek-450': 'rgb(86, 134, 254)',
  '--dsw-alias-brand-primary': 'var(--dsw-static-neutral-bluish-50)',
  '--dsw-alias-brand-primary-invert': 'var(--dsw-static-neutral-bluish-50)',
  '--dsw-alias-brand-text': 'var(--dsw-static-neutral-bluish-50)',
  '--dsw-alias-brand-primary-new-colorprimary-new-color': 'var(--dsw-static-deepseek-450)',
  '--dsw-alias-label-on-color': 'var(--dsw-static-neutral-bluish-00)',
  '--dsw-alias-label-primary': 'var(--dsw-static-neutral-bluish-50)',
  '--dsw-alias-label-primary-foreground': 'var(--dsw-static-neutral-bluish-1000)',
  '--dsw-alias-label-primary-inverted': 'var(--dsw-static-neutral-bluish-800)',
  '--dsw-alias-label-primary-bluish': 'var(--dsw-static-neutral-bluish-50)',
  '--dsw-alias-label-primary-dimmed': 'var(--dsw-static-neutral-bluish-100)',
  '--dsw-alias-label-secondary': 'var(--dsw-static-neutral-bluish-300)',
  '--dsw-alias-button-primary-fill': 'var(--dsw-alias-brand-primary)',
  '--dsw-alias-button-primary-hover': 'var(--dsw-static-neutral-bluish-100)',
  '--dsw-alias-button-contrast-fill': 'var(--dsw-static-neutral-bluish-50)',
}

function cssRuleBody(css: string, selector: string): string {
  const start = css.indexOf(selector)
  if (start < 0) throw new Error(`missing CSS rule: ${selector}`)
  const open = css.indexOf('{', start + selector.length)
  const close = css.indexOf('}', open)
  if (open < 0 || close < 0) throw new Error(`unterminated CSS rule: ${selector}`)
  return css.slice(open + 1, close)
}

function parseCssDeclarations(body: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const part of body.split(';')) {
    const colon = part.indexOf(':')
    if (colon < 0) continue
    out[part.slice(0, colon).trim()] = part.slice(colon + 1).trim()
  }
  return out
}

function resolveCssValue(raw: string, vars: Record<string, string>): string {
  let value = raw.trim().replace(/\s*!important\s*$/i, '')
  for (let depth = 0; depth < 20; depth += 1) {
    const m = /^var\(\s*(--[A-Za-z0-9_-]+)\s*(?:,(.*))?\)$/.exec(value)
    if (!m) break
    const next = vars[m[1]!] ?? m[2]?.trim()
    if (!next) throw new Error(`unresolved CSS variable ${m[1]} in ${raw}`)
    value = next
  }
  if (/^var\(/.test(value)) throw new Error(`unresolved nested CSS value ${value} in ${raw}`)
  return value
}

function parseCssRgb(value: string): [number, number, number] {
  const rgb = /^rgba?\(\s*([0-9.]+)(?:\s*,\s*|\s+)([0-9.]+)(?:\s*,\s*|\s+)([0-9.]+)(?:\s*[,/]\s*[0-9.]+%?)?\s*\)$/i.exec(value)
  if (rgb) return [Number(rgb[1]), Number(rgb[2]), Number(rgb[3])]
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(value)
  if (hex) {
    const h = hex[1]!.length === 3 ? hex[1]!.split('').map((c) => c + c).join('') : hex[1]!
    return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)]
  }
  if (/^white$/i.test(value)) return [255, 255, 255]
  if (/^black$/i.test(value)) return [0, 0, 0]
  throw new Error(`unsupported CSS color: ${value}`)
}

function wcagContrastRatio(a: [number, number, number], b: [number, number, number]): number {
  const luminance = ([r, g, bl]: [number, number, number]): number => {
    const lin = (channel: number): number => {
      const s = channel / 255
      return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
    }
    return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(bl)
  }
  const la = luminance(a)
  const lb = luminance(b)
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05)
}

describe('Dracula semantic CSS & responsive layout invariants', () => {
  it('contains ZERO hardcoded hex/rgb colors and enforces collapse + @container responsive rules', () => {
    expect(CLIENT_CSS).not.toMatch(/#[0-9a-fA-F]{3,8}\b/)
    expect(CLIENT_CSS).not.toMatch(/\brgba?\s*\(/i)
    expect(CLIENT_CSS).toContain('--dsw-alias-bg-base')
    expect(CLIENT_CSS).toContain('--dsw-alias-label-primary')
    expect(CLIENT_CSS).toContain('--dsw-alias-state-warn')
    expect(CLIENT_CSS).toContain('--dsw-alias-state-error-primary')
    expect(CLIENT_CSS).toContain('--dsw-alias-state-success-primary')
    expect(CLIENT_CSS).toContain('[data-sidebar-collapsed="true"] [data-dsh-taskbar-anchor]')
    expect(CLIENT_CSS).toContain('container-type:inline-size')
    expect(CLIENT_CSS).toContain('@container (max-width: 720px)')
    expect(CLIENT_CSS).toContain(':focus-visible')
    expect(CLIENT_CSS).toContain('prefers-reduced-motion: reduce')
    expect(CLIENT_CSS).toContain('tabular-nums')
    expect(CLIENT_CSS).not.toMatch(/border-left\s*:/i)
    expect(CLIENT_CSS).not.toMatch(/backdrop-filter\s*:/i)
    expect(CLIENT_CSS).not.toMatch(/word-break\s*:\s*break-all/i)
    expect(CLIENT_CSS).not.toContain('max-height:180px')
    expect(CLIENT_CSS).toContain('.dsh-taskm-acceptance-report')
    expect(CLIENT_CSS).toContain('.dsh-taskm-table')
    expect(CLIENT_CSS).toContain('--tm-fs:20px')
    expect(CLIENT_CSS).toContain('.dsh-taskm-root[data-reader-font="24"]{--tm-fs:24px;}')
    expect(CLIENT_CSS).toContain('.dsh-taskm-root[data-reader-font="28"]{--tm-fs:28px;}')
    expect(CLIENT_CSS).not.toContain('data-reader-font="14"')
    expect(CLIENT_CSS).toContain('.dsh-taskm-field .dsh-taskm-input,.dsh-taskm-field .dsh-taskm-select{width:100%;min-height:calc(var(--tm-fs,20px) * 2.2);height:auto;flex:none;}')
    expect(CLIENT_CSS.indexOf('.dsh-taskm-dialog-foot-split')).toBeGreaterThan(CLIENT_CSS.indexOf('.dsh-taskm-dialog-foot{'))
  })

  it('keeps the auto-pause resume button text readable against its background in dark theme', async () => {
    const env = installDomEnv(); cleanups.push(env.restore)
    const tasks = [makeTask({ id: 't-auto', title: '验收冒烟-自动暂停（项目管理器）', status: 'paused', pauseSource: 'manager', pauseReason: '盘点成果已交付两轮，停止重复重试', updatedAt: 400 })]
    ;(globalThis as Record<string, unknown>).fetch = vi.fn(async (input: unknown) => {
      const url = String(input)
      if (url.endsWith('/state')) return jsonResp({ tasks, projects: [], console: { projects: {} }, graphs: [] })
      if (url.endsWith('/context')) return jsonResp({ defaultDirectory: '/p/demo', workspaces: [] })
      return jsonResp({}, 404)
    })
    const container = env.doc.createElement('div')
    env.doc.body.appendChild(container)
    const root = createRoot(container as unknown as HTMLElement)
    cleanups.push(() => { act(() => { root.unmount() }) })
    await act(async () => { root.render(<TaskPanel localeId="zh" onOpenSession={() => {}} />) })
    await act(async () => { await new Promise((r) => setTimeout(r, 15)) })
    await clickNode(container.querySelector('[data-view-auto-paused="true"]')!)

    const resumeButton = container.querySelector('button[data-action="resume"]')
    expect(resumeButton).not.toBeNull()
    expect(resumeButton?.textContent?.trim()).toBe('恢复')
    expect(resumeButton?.getAttribute('class')).toContain('dsh-taskm-btn-primary')

    const css = CLIENT_CSS
    const rootVars = {
      ...HOST_DARK_THEME_TOKENS,
      ...parseCssDeclarations(cssRuleBody(css, '.dsh-taskm-root,.dsh-taskm-scrim')),
    }
    const primary = parseCssDeclarations(cssRuleBody(css, '.dsh-taskm-btn-primary'))
    const hover = parseCssDeclarations(cssRuleBody(css, '.dsh-taskm-btn-primary:hover:not(:disabled)'))
    const states = [
      { name: '默认', bgRaw: primary.background, fgRaw: primary.color },
      { name: 'hover', bgRaw: hover.background, fgRaw: hover.color ?? primary.color },
    ]
    for (const state of states) {
      expect(state.bgRaw, `${state.name} 背景声明缺失`).toBeTruthy()
      expect(state.fgRaw, `${state.name} 前景声明缺失`).toBeTruthy()
      const bgCss = resolveCssValue(state.bgRaw!, rootVars)
      const fgCss = resolveCssValue(state.fgRaw!, rootVars)
      const ratio = wcagContrastRatio(parseCssRgb(bgCss), parseCssRgb(fgCss))
      expect(
        ratio,
        `深色主题下自动暂停「恢复」按钮（${state.name}）文字不可读：文字 ${fgCss} 对比背景 ${bgCss}，WCAG 对比度 ${ratio.toFixed(2)}:1（要求 >= 4.5:1）`,
      ).toBeGreaterThanOrEqual(4.5)
    }
  })

  it('deduplicates <style data-dsh-taskm-style> via ref-counting', () => {
    const env = installDomEnv(); cleanups.push(env.restore)
    const r1 = installStyles(); const r2 = installStyles()
    expect(env.doc.head.querySelectorAll('style[data-dsh-taskm-style]')).toHaveLength(1)
    r1()
    expect(env.doc.head.querySelectorAll('style[data-dsh-taskm-style]')).toHaveLength(1)
    r2()
    expect(env.doc.head.querySelectorAll('style[data-dsh-taskm-style]')).toHaveLength(0)
  })
})

describe('SidebarBar & mountSidebarBar', () => {
  it('renders 3 groups in priority order waiting -> running -> done with linked task title & crisp SVGs', () => {
    const html = renderToStaticMarkup(
      <div>
        <SidebarGroup kind="waiting" label="等待回复" rows={[{ id: 'w1', title: 'Session W', taskTitle: 'Fix Auth' }]} onJump={() => {}} />
        <SidebarGroup kind="running" label="运行中" rows={[{ id: 'r1', title: 'Session R', active: true }]} onJump={() => {}} />
        <SidebarGroup kind="done" label="运行结束" rows={[{ id: 'd1', title: 'Session D' }, { id: 'd2', title: 'Session E', failed: true }]} onJump={() => {}} onDismiss={() => {}} onClear={() => {}} />
      </div>,
    )
    expect(html.indexOf('data-taskbar-group="waiting"')).toBeLessThan(html.indexOf('data-taskbar-group="running"'))
    expect(html.indexOf('data-taskbar-group="running"')).toBeLessThan(html.indexOf('data-taskbar-group="done"'))
    expect(html).toContain('data-taskbar-task-title="Fix Auth"')
    expect(html).toContain('data-taskbar-active="true"')
    expect(html).toContain('data-taskbar-failed="true"')
    expect(html).toContain('data-taskbar-close=""')
    expect(html).toContain('data-taskbar-clear=""')
    expect(html).toContain('<svg ')
    expect(html).not.toMatch(/[🟢🔴🟡✕✖]/u)
  })

  it('mounts above sidebar.workspaces, opens session, dismisses with PUT+BroadcastChannel, and hides on collapse', async () => {
    const env = installDomEnv(); cleanups.push(env.restore)
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === SIDEBAR_DONE_PATH && (!init || !init.method || init.method === 'GET')) {
        return jsonResp({ shown: ['s-done'], unread: ['s-done'] })
      }
      if (url === SIDEBAR_DONE_PATH && init?.method === 'PUT') return jsonResp({ ok: true })
      return jsonResp({ tasks: [], projects: [], console: { projects: {} } })
    })
    ;(globalThis as Record<string, unknown>).fetch = fetchMock

    publishTasks([makeTask({ id: 't-link', title: 'Linked Card', execSessionId: 's-wait' })])
    const opened: string[] = []
    const listSrc = createSource(makeList([
      makeSummary('s-wait', { displayTitle: 'Chat Wait', updatedAt: 10 }),
      makeSummary('s-run', { displayTitle: 'Chat Run', running: true, updatedAt: 20 }),
      makeSummary('s-done', { displayTitle: 'Chat Done', updatedAt: 30 }),
    ]))
    const statusSrc = createSource(makeStatus({
      's-wait': { pendingInteraction: { id: 'p1' } },
      's-run': { running: true },
    }))
    const sessions: SidebarSessions = { list: listSrc, status: statusSrc, open: (id) => opened.push(id) }

    const sidebar = env.doc.createElement('div')
    const slot = env.doc.createElement('div')
    slot.setAttribute('data-slot', 'sidebar.workspaces')
    sidebar.appendChild(slot)
    env.doc.body.appendChild(sidebar)

    let dispose!: () => void
    await act(async () => { dispose = mountSidebarBar(sessions) })
    cleanups.push(() => { act(() => { dispose() }) })

    const anchor = sidebar.querySelector('[data-dsh-taskbar-anchor]')
    expect(anchor).not.toBeNull()
    expect(anchor!.nextSibling).toBe(slot)
    expect(anchor!.querySelector('[data-taskbar-task-title="Linked Card"]')).not.toBeNull()

    // Click waiting row -> opens session
    const waitBtn = anchor!.querySelector('button[data-taskbar-row][data-session-id="s-wait"]')!
    await clickNode(waitBtn)
    expect(opened).toEqual(['s-wait'])

    // Dismiss done row -> PUT to /plugins/dsh-task-manager/sidebar-done + BroadcastChannel post
    const closeBtn = anchor!.querySelector('button[data-taskbar-close][data-session-id="s-done"]')!
    await clickNode(closeBtn)
    await act(async () => { await new Promise((r) => setTimeout(r, 10)) })
    const putCalls = fetchMock.mock.calls.filter((c) => c[0] === SIDEBAR_DONE_PATH && (c[1] as RequestInit | undefined)?.method === 'PUT')
    expect(putCalls.length).toBeGreaterThanOrEqual(1)
    expect(env.bcMessages.some((m) => m.channel === SIDEBAR_CHANNEL)).toBe(true)

    // Collapse sidebar -> SidebarBar returns null
    sidebar.setAttribute('data-sidebar-collapsed', 'true')
    await act(async () => {
      for (const ro of env.ros) ro.callback()
    })
    expect(anchor!.querySelector('[data-dsh-taskbar]')).toBeNull()
  })

  it('disconnects body observer once slot appears, re-attaches on remount, preserves offline no-wipe, and restores focus on dismiss', async () => {
    const env = installDomEnv(); cleanups.push(env.restore)
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => ({ ok: false, status: 503, text: async () => '', json: async () => ({}) }))
    ;(globalThis as Record<string, unknown>).fetch = fetchMock

    const listSrc = createSource(makeList([
      makeSummary('r1', { displayTitle: 'One', running: true, updatedAt: 10 }),
      makeSummary('r2', { displayTitle: 'Two', running: true, updatedAt: 20 }),
    ]))
    const statusSrc = createSource(makeStatus({ r1: { running: true }, r2: { running: true } }))
    const sessions: SidebarSessions = { list: listSrc, status: statusSrc, open: () => {} }

    let dispose!: () => void
    await act(async () => { dispose = mountSidebarBar(sessions) })
    cleanups.push(() => { act(() => { dispose() }) })

    // Slot absent -> body observer active with subtree: true
    expect(env.mos).toHaveLength(1)
    expect(env.mos[0]!.target).toBe(env.doc.body)
    expect(env.mos[0]!.options).toEqual({ childList: true, subtree: true })
    expect(env.mos[0]!.disconnected).toBe(false)

    // Slot appears -> body observer disconnects, non-subtree parent observer attaches
    const sidebar = env.doc.createElement('div')
    const slot = env.doc.createElement('div')
    slot.setAttribute('data-slot', 'sidebar.workspaces')
    sidebar.appendChild(slot); env.doc.body.appendChild(sidebar)
    await act(async () => { env.mos[0]!.callback() })
    expect(env.mos[0]!.disconnected).toBe(true)
    expect(env.mos[1]!.target).toBe(sidebar)
    expect(env.mos[1]!.options).toEqual({ childList: true })

    // Offline GET failure -> transitions to offline and NEVER fires a wiping PUT
    await act(async () => { await new Promise((r) => setTimeout(r, 10)) })
    await act(async () => {
      listSrc.set(makeList([makeSummary('r1', { displayTitle: 'One', updatedAt: 30 }), makeSummary('r2', { displayTitle: 'Two', updatedAt: 40 })]))
      statusSrc.set(makeStatus({}))
      await new Promise((r) => setTimeout(r, 10))
    })
    const puts = fetchMock.mock.calls.filter((c) => (c[1] as RequestInit | undefined)?.method === 'PUT')
    expect(puts).toHaveLength(0)

    // Dismiss first done row -> focus moves to remaining row r1
    const anchor = sidebar.querySelector('[data-dsh-taskbar-anchor]')!
    const closeR2 = anchor.querySelector('button[data-taskbar-close][data-session-id="r2"]')!
    expect(closeR2).not.toBeNull()
    await clickNode(closeR2)
    expect(env.doc.activeElement?.getAttribute('data-session-id')).toBe('r1')

    // Detach anchor -> parent observer re-attaches new anchor cleanly
    anchor.remove()
    await act(async () => { env.mos[1]!.callback() })
    expect(sidebar.querySelector('[data-dsh-taskbar-anchor]')).not.toBeNull()
    expect(sidebar.querySelector('[data-dsh-taskbar-anchor]')).not.toBe(anchor)
  })
})

describe('MarkdownView XSS safety & TaskPanel interactive workflows', () => {
  it('renders Markdown safely as React elements with zero XSS or dangerouslySetInnerHTML', () => {
    const html = renderToStaticMarkup(
      <MarkdownView text={'## Report\n- Safe [link](https://example.com) and [xss](javascript:alert(1))\n<script>alert(9)</script>\n```sh\necho 1\n```'} />,
    )
    expect(html).toContain('<h2')
    expect(html).toContain('href="https://example.com/"')
    expect(html).toContain('rel="noopener noreferrer"')
    expect(html).not.toContain('javascript:')
    expect(html).not.toContain('<script>')
    expect(html).toContain('&lt;script&gt;alert(9)&lt;/script&gt;')
    expect(html).toContain('<pre') 
    expect(html).toContain('<code')
  })

  it('renders 5-state StatusBadge with pulse dot only on running', () => {
    for (const st of STATUSES) {
      const html = renderToStaticMarkup(<StatusBadge status={st} localeId="zh" />)
      expect(html).toContain(`data-status="${st}"`) 
      if (st === 'running') expect(html).toContain('dsh-taskm-pulse')
      else expect(html).not.toContain('dsh-taskm-pulse')
    }
  })

  it('handles dispatch, create+ESC focus restore, start, accept recommendation, acknowledge, and 409 TASK_RUNNING delete guard', async () => {
    const env = installDomEnv(); cleanups.push(env.restore)
    const initialTasks: TaskRecord[] = [
      makeTask({
        id: 't-run', title: 'Running Job', status: 'running', execSessionId: 'sess-exec-1',
        projectSessionId: 'sess-proj-1', globalSessionId: 'sess-glob-1', source: 'webhook',
        questions: [{ id: 'q1', text: '**Use strict mode?**\n\n- single quotes\n- no semicolons', recommendation: '**Yes**, enable strict', at: 100 }],
      }),
      makeTask({
        id: 't-done', title: 'Finished Job', status: 'done', acknowledged: false, needsReview: true,
        report: { text: '## Done\nAll tests passed.', at: 200, evidence: ['tests/a.test.ts'] },
      }),
    ]
    let currentTasks = [...initialTasks]
    const contextInfo: ContextInfo = {
      defaultDirectory: '/home/sx/projects/MyAI',
      workspaces: [{ title: 'MyAI', path: '/home/sx/projects/MyAI' }],
    }
    const opened: string[] = []
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {}
      if (url.endsWith('/state')) {
        const snap: StateSnapshot = { tasks: currentTasks, projects: [], console: { global: { sessionId: 'sess-glob-1', cwd: '/home/sx/projects/MyAI', preset: 'task-console-global', createdAt: 1, updatedAt: 1 }, projects: {} } }
        return jsonResp(snap)
      }
      if (url.endsWith('/context')) return jsonResp(contextInfo)
      if (url.endsWith('/dispatch')) return jsonResp({ managerSessionId: 'sess-glob-1', delivered: true })
      if (url.endsWith('/tasks')) {
        const created = makeTask({ id: 't-new', title: String(body.title || 'New'), content: String(body.content), project: String(body.project), directory: String(body.project), runMode: (body.runMode as 'cwd' | 'worktree') ?? 'cwd', needsReview: Boolean(body.needsReview), updatedAt: 9_999_999_999_999 })
        currentTasks = [created, ...currentTasks]
        return jsonResp(created, 201)
      }
      if (url.endsWith('/start')) {
        const t = currentTasks.find((x) => x.id === body.taskId)!
        const updated: TaskRecord = { ...t, status: 'running', execSessionId: 'sess-exec-new' }
        currentTasks = currentTasks.map((x) => (x.id === updated.id ? updated : x))
        return jsonResp({ task: updated, sessionId: 'sess-exec-new', delivered: true, reused: false })
      }
      if (url.endsWith('/answer')) {
        const t = currentTasks.find((x) => x.id === body.taskId)!
        const updated: TaskRecord = {
          ...t, questions: t.questions.map((q) => (q.id === body.questionId ? { ...q, answer: { text: String(body.text), at: 300 } } : q)),
        }
        currentTasks = currentTasks.map((x) => (x.id === updated.id ? updated : x))
        return jsonResp({ task: updated, delivered: 'live' })
      }
      if (url.endsWith('/status')) {
        const t = currentTasks.find((x) => x.id === body.taskId)!
        if (body.action === 'delete' && t.status === 'running') {
          return jsonResp({ code: 'TASK_RUNNING', error: 'running task cannot be deleted' }, 409)
        }
        if (body.action === 'acknowledge') {
          const updated: TaskRecord = { ...t, acknowledged: true }
          currentTasks = currentTasks.map((x) => (x.id === updated.id ? updated : x))
          return jsonResp({ ok: true, task: updated })
        }
        return jsonResp({ ok: true, task: t })
      }
      return jsonResp({}, 404)
    })
    ;(globalThis as Record<string, unknown>).fetch = fetchMock

    const container = env.doc.createElement('div')
    env.doc.body.appendChild(container)
    const root = createRoot(container as unknown as HTMLElement)
    cleanups.push(() => { act(() => { root.unmount() }) })

    await act(async () => {
      root.render(<TaskPanel localeId="zh" onOpenSession={(id) => opened.push(id)} />)
    })
    await act(async () => { await new Promise((r) => setTimeout(r, 15)) })

    // Master-detail shell renders task list cards and unread green dot without sub-steps UI
    expect(container.querySelector('[data-task-id="t-run"]')).not.toBeNull()
    expect(container.querySelector('[data-task-id="t-done"] [data-unread-dot="true"]')).not.toBeNull()
    expect(container.textContent).not.toContain('子步骤')
    expect(container.querySelector('[data-task-source="webhook"]')).not.toBeNull()
    const qCard = container.querySelector('[data-question-id="q1"]')!
    expect(qCard.querySelector('.dsh-taskm-q-text .dsh-taskm-md strong')?.textContent).toBe('Use strict mode?')
    expect(qCard.querySelectorAll('.dsh-taskm-q-text .dsh-taskm-md li').map((el) => el.textContent)).toEqual(['single quotes', 'no semicolons'])
    expect(qCard.querySelector('.dsh-taskm-q-rec .dsh-taskm-md strong')?.textContent).toBe('Yes')
    expect(qCard.textContent).not.toContain('**Use strict mode?**')

    // Clicking single-line dispatch input opens full multi-line DispatchModal, preserves draft on ESC, and dispatches with workspace
    const dispatchInput = container.querySelector('input[data-dispatch-input]')!
    await clickNode(dispatchInput)
    const dispatchDialog = container.querySelector('[data-dispatch-dialog]')!
    expect(dispatchDialog).not.toBeNull()
    const modalTextarea = container.querySelector('textarea[data-dispatch-modal-textarea]')!
    expect(modalTextarea.getAttribute('rows')).toBe('12')
    expect(env.doc.activeElement).toBe(modalTextarea)
    await changeNode(modalTextarea, '第一行需求\n第二行细节\n第三行验收')
    await changeNode(container.querySelector('select[data-dispatch-modal-project]')!, '/proj/alpha')
    // ESC closes modal while preserving draft & restoring focus to trigger input
    await act(async () => { env.doc.dispatchEvent({ type: 'keydown', key: 'Escape' }) })
    expect(container.querySelector('[data-dispatch-dialog]')).toBeNull()
    expect(env.doc.activeElement).toBe(dispatchInput)
    // Re-open keeps multi-line draft & workspace selection, then submit dispatches
    await clickNode(dispatchInput)
    expect((container.querySelector('textarea[data-dispatch-modal-textarea]') as unknown as { value: string }).value).toContain('第二行细节')
    await submitForm(container.querySelector('form[data-dispatch-modal-form]')!)
    expect(container.querySelector('[data-dispatch-dialog]')).toBeNull()
    const dispatchCall = fetchMock.mock.calls.find((c) => c[0] === '/plugins/dsh-task-manager/dispatch')
    expect(JSON.parse(String((dispatchCall![1] as RequestInit).body))).toEqual({
      text: '第一行需求\n第二行细节\n第三行验收',
      project: '/proj/alpha',
    })
    const openMgrBtn = container.querySelector('button[data-open-manager]')!
    expect(openMgrBtn).not.toBeNull()
    await clickNode(openMgrBtn)
    expect(opened).toContain('sess-glob-1')

    // Accept recommendation button on t-run sends POST /answer with recommendation text
    const acceptBtn = container.querySelector('button[data-accept-recommendation="q1"]')!
    expect(acceptBtn).not.toBeNull()
    await clickNode(acceptBtn)
    const answerCall = fetchMock.mock.calls.find((c) => c[0] === '/plugins/dsh-task-manager/answer')
    expect(answerCall).toBeDefined()
    expect(JSON.parse(String((answerCall![1] as RequestInit).body))).toEqual({ taskId: 't-run', questionId: 'q1', text: '**Yes**, enable strict' })

    // Delete on running task -> 409 TASK_RUNNING localized hint
    const deleteBtn = container.querySelector('button[data-action="delete"]')!
    await clickNode(deleteBtn)
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('正在执行中的任务不允许直接删除')

    // Select t-done -> acknowledge clears unread dot
    await clickNode(container.querySelector('button[data-task-id="t-done"]')!)
    expect(container.textContent).toContain('tests/a.test.ts')
    await clickNode(container.querySelector('button[data-action="acknowledge"]')!)
    expect(container.querySelector('[data-task-id="t-done"] [data-unread-dot="true"]')).toBeNull()

    // Open CreateTaskModal -> ESC closes modal & restores focus to trigger button
    const newTaskBtn = container.querySelector('button[data-new-task-trigger]')!
    await clickNode(newTaskBtn)
    expect(container.querySelector('[role="dialog"]')).not.toBeNull()
    await act(async () => {
      env.doc.dispatchEvent({ type: 'keydown', key: 'Escape' })
    })
    expect(container.querySelector('[role="dialog"]')).toBeNull()
    expect(env.doc.activeElement).toBe(newTaskBtn)

    // Re-open CreateTaskModal, create task -> then start execution
    await clickNode(newTaskBtn)
    await changeNode(container.querySelector('textarea[data-create-content]')!, 'Implement cache')
    await submitForm(container.querySelector('form[data-create-form]')!)
    expect(container.querySelector('[data-task-id="t-new"]')).not.toBeNull()
    await clickNode(container.querySelector('button[data-action="start"]')!)
    expect(fetchMock.mock.calls.some((c) => c[0] === '/plugins/dsh-task-manager/start')).toBe(true)
  })

  it('supports inline question reply, status/project filters, retry/fail actions, and CreateTaskModal validation', async () => {
    const env = installDomEnv(); cleanups.push(env.restore)
    let currentTasks: TaskRecord[] = [
      makeTask({
        id: 'tw', title: 'Wait Task', status: 'waiting', project: '/p/alpha', directory: '/p/alpha',
        questions: [{ id: 'q-inline', text: 'Which branch?', options: [{ label: 'dev', isDefault: true }, { label: 'main' }], at: 10 }],
      }),
      makeTask({ id: 'tf', title: 'Fail Task', status: 'failed', project: '/p/beta', directory: '/p/beta' }),
    ]
    const actions: string[] = []
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {}
      if (url.endsWith('/state')) return jsonResp({ tasks: currentTasks, projects: [], console: { projects: {} } })
      if (url.endsWith('/context')) return jsonResp({ defaultDirectory: '/p/alpha', workspaces: [] })
      if (url.endsWith('/answer')) {
        const t = currentTasks.find((x) => x.id === body.taskId)!
        const updated: TaskRecord = { ...t, status: 'running', questions: t.questions.map((q) => ({ ...q, answer: { text: String(body.text), at: 20 } })) }
        currentTasks = currentTasks.map((x) => (x.id === updated.id ? updated : x))
        return jsonResp({ task: updated, delivered: 'live' })
      }
      if (url.endsWith('/status')) {
        actions.push(String(body.action))
        const t = currentTasks.find((x) => x.id === body.taskId)!
        const updated: TaskRecord = { ...t, status: body.action === 'fail' ? 'failed' : 'running' }
        currentTasks = currentTasks.map((x) => (x.id === updated.id ? updated : x))
        return jsonResp({ ok: true, task: updated })
      }
      return jsonResp({}, 404)
    })
    ;(globalThis as Record<string, unknown>).fetch = fetchMock

    const container = env.doc.createElement('div')
    env.doc.body.appendChild(container)
    const root = createRoot(container as unknown as HTMLElement)
    cleanups.push(() => { act(() => { root.unmount() }) })
    await act(async () => { root.render(<TaskPanel localeId="en" onOpenSession={() => {}} />) })
    await act(async () => { await new Promise((r) => setTimeout(r, 15)) })

    // Inline reply on q-inline
    expect(container.querySelector('button[data-reply-submit="q-inline"]')!.disabled).toBe(true)
    await clickNode(container.querySelector('button[data-reply-option="main"]')!)
    expect(fetchMock.mock.calls.some(([url]) => url.endsWith('/answer'))).toBe(false)
    await clickNode(container.querySelector('button[data-reply-submit="q-inline"]')!)
    expect(container.textContent).toContain('Answered: main')

    // Mark failed -> calls POST /status fail
    await clickNode(container.querySelector('button[data-action="fail"]')!)
    expect(actions).toContain('fail')

    // Filter to failed tab -> both tasks match, click Retry -> calls POST /status retry
    const tabs = container.querySelectorAll('button[role="tab"]')
    const failedTab = tabs.find((el) => el.textContent.includes('Failed'))!
    await clickNode(failedTab)
    await clickNode(container.querySelector('button[data-action="retry"]')!)
    expect(actions).toContain('retry')

    // CreateTaskModal empty content validation prevents POST /tasks
    await clickNode(container.querySelector('button[data-new-task-trigger]')!)
    await submitForm(container.querySelector('form[data-create-form]')!)
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('Task content is required')
  })

  it('renders Project Graph circles, Goal & Acceptance modals, official Timeline progress chart, and Model Routing modal', async () => {
    const env = installDomEnv(); cleanups.push(env.restore)
    const graphActions: Array<Record<string, unknown>> = []
    let savedRouting: unknown = null
    const graphSnap: StateSnapshot = {
      tasks: [
        makeTask({
          id: 't-done', title: '模板固化任务', status: 'done', goalId: 'g-tpl', batch: '第1批',
          project: '/p/game', directory: '/p/game', execSessionId: 'exec-tpl', model: 'sensenova/deepseek-flash',
          report: { text: '### 模板已就绪', at: 10 },
        }),
        makeTask({
          id: 't-run', title: '首屏渲染任务', status: 'running', goalId: 'g-ui', batch: '第1批',
          project: '/p/game', directory: '/p/game', execSessionId: 'exec-ui', model: 'nvidia-nim/moonshotai/kimi-k3.1-pro',
          questions: [{ id: 'gq1', text: '**Choose** branch?\n\n- `main`\n- `dev`', recommendation: 'Use **dev**', at: 20 }],
        }),
      ],
      projects: [],
      console: { projects: {} },
      graphs: [{
        project: '/p/game', updatedAt: 100,
        goals: [
          { id: 'g-tpl', title: '模板固化', batch: '第1批', dependsOn: [], finalized: true, paused: false, order: 1, createdAt: 1, updatedAt: 1 },
          { id: 'g-ui', title: '首屏渲染', batch: '第1批', dependsOn: ['g-tpl'], finalized: true, paused: false, order: 2, createdAt: 1, updatedAt: 1 },
        ],
        gates: [
          { id: 'gate-1', title: '第1批验收圈', goalIds: ['g-tpl', 'g-ui'], blocking: true, acceptanceState: 'ready-for-human' as const, decisions: {}, order: 1, createdAt: 1, updatedAt: 1 },
        ],
      }],
      timeline: {
        'exec-ui': { treeTitle: '首屏渲染', done: 2, total: 4, currentStep: '接入相机', currentStatus: 'active' },
      },
      routing: {
        managerModel: 'sensenova/deepseek-flash',
        aiAutoSelect: true,
        escalationLadder: ['sensenova/deepseek-flash', 'nvidia-nim/moonshotai/kimi-k3.1-pro', 'agy-acp/gemini-3-pro'],
        autonomy: { level: 'l2' },
      },
      availableModels: [
        { route: 'sensenova/deepseek-flash', provider: 'sensenova', model: 'deepseek-flash', name: 'DeepSeek Flash', providerName: 'SenseNova' },
        { route: 'nvidia-nim/moonshotai/kimi-k3.1-pro', provider: 'nvidia-nim', model: 'moonshotai/kimi-k3.1-pro', name: 'Kimi K3.1 Pro', providerName: 'NVIDIA' },
        { route: 'agy-acp/gemini-3-pro', provider: 'agy-acp', model: 'gemini-3-pro', name: 'Gemini 3 Pro', providerName: 'Antigravity' },
      ],
      routingWarnings: ['未注册提供方：ghost-provider'],
    }
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {}
      if (url.endsWith('/state')) return jsonResp(graphSnap)
      if (url.endsWith('/context')) return jsonResp({ defaultDirectory: '/p/game', workspaces: [{ title: 'game', path: '/p/game' }] })
      if (url.endsWith('/graph/action')) { graphActions.push(body); return jsonResp({ ok: true }) }
      if (url.endsWith('/routing')) { savedRouting = body; return jsonResp({ ok: true, routing: body }) }
      return jsonResp({}, 404)
    })
    ;(globalThis as Record<string, unknown>).fetch = fetchMock

    const container = env.doc.createElement('div')
    env.doc.body.appendChild(container)
    const root = createRoot(container as unknown as HTMLElement)
    cleanups.push(() => { act(() => { root.unmount() }) })
    await act(async () => { root.render(<TaskPanel localeId="zh" onOpenSession={() => {}} />) })
    await act(async () => { await new Promise((r) => setTimeout(r, 15)) })

    // Switch to Project Graph view
    await clickNode(container.querySelector('button[data-view-switch="graph"]')!)
    expect(container.querySelector('[data-goal-circle="g-tpl"]')).not.toBeNull()
    expect(container.querySelector('[data-gate-circle="gate-1"]')?.getAttribute('data-gate-ready')).toBe('1')
    // Lower progress chart displays official Timeline step progress
    expect(container.querySelector('[data-progress-chart]')?.textContent).toContain('2/4 · 接入相机')

    // Click Goal circle -> opens Goal Tasks modal showing executing task
    await clickNode(container.querySelector('[data-goal-circle="g-ui"]')!)
    expect(container.querySelector('[data-goal-dialog="g-ui"]')?.textContent).toContain('首屏渲染任务')
    const goalQuestion = container.querySelector('[data-goal-question="gq1"]')!
    expect(goalQuestion.querySelector('.dsh-taskm-q-text .dsh-taskm-md strong')?.textContent).toBe('Choose')
    expect(goalQuestion.querySelector('.dsh-taskm-q-text .dsh-taskm-md code')?.textContent).toBe('main')
    expect(goalQuestion.querySelector('.dsh-taskm-q-rec .dsh-taskm-md strong')?.textContent).toBe('dev')
    expect(goalQuestion.textContent).not.toContain('**Choose**')
    await act(async () => { env.doc.dispatchEvent({ type: 'keydown', key: 'Escape' }) })
    expect(container.querySelector('[data-goal-dialog="g-ui"]')).toBeNull()

    // Click Acceptance circle -> opens Acceptance Gate modal, shows next escalated model on reject, and submits accept
    await clickNode(container.querySelector('[data-gate-circle="gate-1"]')!)
    expect(container.querySelector('[data-gate-dialog="gate-1"]')?.textContent).toContain('模板已就绪')
    await clickNode(container.querySelector('button[data-gate-reject-toggle="g-tpl"]')!)
    expect(container.querySelector('[data-gate-dialog="gate-1"]')?.textContent).toContain('nvidia-nim/moonshotai/kimi-k3.1-pro')
    await clickNode(container.querySelector('button[data-gate-accept="g-tpl"]')!)
    expect(graphActions).toContainEqual({ project: '/p/game', action: 'accept', gateId: 'gate-1', goalId: 'g-tpl' })
    await act(async () => { env.doc.dispatchEvent({ type: 'keydown', key: 'Escape' }) })

    // Open Model Routing modal -> save routing via PUT /routing
    expect(container.querySelector('[data-routing-warnings="banner"]')?.textContent).toContain('未注册提供方')
    expect(container.querySelector('[data-autonomy-badge]')?.textContent).toContain('自治 L2')
    await clickNode(container.querySelector('button[data-routing-trigger]')!)
    expect(container.querySelector('[data-routing-dialog]')).not.toBeNull()
    expect(container.querySelector('[data-routing-dialog] [data-routing-warnings]')?.textContent).toContain('未注册提供方')
    const autonomySelect = container.querySelector('select[data-routing-autonomy]')
    expect(autonomySelect).not.toBeNull()
    expect(autonomySelect!.options.map((o) => o.value)).toEqual(['l0', 'l1', 'l2', 'l3'])
    await changeNode(autonomySelect!, 'l3')
    await clickNode(container.querySelector('button[data-routing-recommend]')!)
    await submitForm(container.querySelector('[data-routing-dialog] form')!)
    expect(savedRouting).toMatchObject({
      managerModel: 'sensenova/deepseek-flash',
      aiAutoSelect: true,
      escalationLadder: ['sensenova/deepseek-flash', 'nvidia-nim/moonshotai/kimi-k3.1-pro', 'agy-acp/gemini-3-pro'],
      autonomy: { level: 'l3' },
    })
  })

  it('prevents stale in-flight polls from clobbering newer mutations', async () => {
    const env = installDomEnv(); cleanups.push(env.restore)
    const unack = makeTask({ id: 't-race', title: 'Race Card', status: 'done', acknowledged: false })
    let pollCount = 0
    let resolveSlowPoll!: (v: ReturnType<typeof jsonResp>) => void
    const fetchMock = vi.fn(async (url: string) => {
      if (url.endsWith('/state')) {
        pollCount += 1
        if (pollCount === 1) return jsonResp({ tasks: [unack], projects: [], console: { projects: {} } })
        return await new Promise((resolve) => { resolveSlowPoll = resolve })
      }
      if (url.endsWith('/context')) return jsonResp({ defaultDirectory: '/p', workspaces: [] })
      if (url.endsWith('/status')) return jsonResp({ ok: true, task: { ...unack, acknowledged: true } })
      return jsonResp({}, 404)
    })
    ;(globalThis as Record<string, unknown>).fetch = fetchMock

    const container = env.doc.createElement('div')
    env.doc.body.appendChild(container)
    const root = createRoot(container as unknown as HTMLElement)
    cleanups.push(() => { act(() => { root.unmount() }) })
    await act(async () => { root.render(<TaskPanel localeId="en" onOpenSession={() => {}} />) })
    await act(async () => { await new Promise((r) => setTimeout(r, 15)) })
    expect(container.querySelector('[data-unread-dot="true"]')).not.toBeNull()

    // Kick off a slow refresh poll, then mutate (acknowledge) while poll is in flight
    await clickNode(container.querySelector('button[data-refresh-btn]')!)
    await clickNode(container.querySelector('button[data-action="acknowledge"]')!)
    expect(container.querySelector('[data-unread-dot="true"]')).toBeNull()

    // Resolve the stale poll with unacknowledged data -> must NOT clobber acknowledged state
    await act(async () => {
      resolveSlowPoll(jsonResp({ tasks: [unack], projects: [], console: { projects: {} } }))
      await new Promise((r) => setTimeout(r, 10))
    })
    expect(container.querySelector('[data-unread-dot="true"]')).toBeNull()
  })

  it('renders latest multi-round report prominently with collapsible previous reports', async () => {
    const env = installDomEnv(); cleanups.push(env.restore)
    const multi = makeTask({
      id: 't-multi', status: 'done',
      report: { text: 'Latest URL reply: https://console.volcengine.com', at: 1_700_000_090_000, status: 'reply' },
      reports: [
        { text: 'Initial inventory completed', at: 1_700_000_060_000, status: 'done' },
        { text: 'Latest URL reply: https://console.volcengine.com', at: 1_700_000_090_000, status: 'reply' },
      ],
    })
    ;(globalThis as Record<string, unknown>).fetch = vi.fn(async (url: string) => url.endsWith('/context') ? jsonResp({ defaultDirectory: '/home/sx/projects/MyAI', workspaces: [] }) : jsonResp({ tasks: [multi], projects: [], console: { projects: {} } }))
    const container = env.doc.createElement('div')
    env.doc.body.appendChild(container)
    const root = createRoot(container as unknown as HTMLElement)
    cleanups.push(() => { act(() => { root.unmount() }) })
    await act(async () => { root.render(<TaskPanel localeId="en" onOpenSession={() => {}} />) })
    await act(async () => { await new Promise((r) => setTimeout(r, 15)) })
    expect(container.querySelector('[data-report-tag]')?.textContent).toBe('Latest reply')
    expect(container.querySelector('[data-report-section]')?.textContent).toContain('console.volcengine.com')
    const history = container.querySelector('[data-report-history]')
    expect(history).not.toBeNull()
    expect(history?.textContent).toContain('Initial inventory completed')
  })

  it('counts and filters open-question done tasks under waiting tab and filters unacknowledged done tasks under awaitingAcceptance tab', async () => {
    const env = installDomEnv(); cleanups.push(env.restore)
    let currentTasks: TaskRecord[] = [
      makeTask({
        id: 't-tts', title: '火山 TTS 实跑', status: 'done', acknowledged: false,
        project: '/p/ss', directory: '/p/ss', updatedAt: 300,
        questions: [
          { id: 'q1', text: '选哪个渠道？', at: 1, answer: { text: '告诉我网站', at: 2 } },
          { id: 'q2', text: '3.0 开通后贴 Key', blocking: false, at: 3 },
        ],
      }),
      makeTask({
        id: 't-war', title: '战争素材搜集', status: 'done', acknowledged: false,
        project: '/p/ss', directory: '/p/ss', updatedAt: 200,
      }),
      makeTask({
        id: 't-acked', title: '已验收基座任务', status: 'done', acknowledged: true,
        project: '/p/ss', directory: '/p/ss', updatedAt: 100,
      }),
    ]
    ;(globalThis as Record<string, unknown>).fetch = vi.fn(async (url: string, init?: RequestInit) => {
      const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {}
      if (url.endsWith('/state')) return jsonResp({ tasks: currentTasks, projects: [], console: { projects: {} } })
      if (url.endsWith('/context')) return jsonResp({ defaultDirectory: '/p/ss', workspaces: [] })
      if (url.endsWith('/status') && body.action === 'acknowledge') {
        currentTasks = currentTasks.map((t) => (t.id === body.taskId ? { ...t, acknowledged: true } : t))
        return jsonResp({ ok: true, task: currentTasks.find((t) => t.id === body.taskId) })
      }
      return jsonResp({}, 404)
    })

    const container = env.doc.createElement('div')
    env.doc.body.appendChild(container)
    const root = createRoot(container as unknown as HTMLElement)
    cleanups.push(() => { act(() => { root.unmount() }) })
    await act(async () => { root.render(<TaskPanel localeId="zh" onOpenSession={() => {}} />) })
    await act(async () => { await new Promise((r) => setTimeout(r, 15)) })

    const waitingTab = container.querySelector('button[data-filter-tab="waiting"]')!
    const acceptTab = container.querySelector('button[data-filter-tab="awaitingAcceptance"]')!
    const doneTab = container.querySelector('button[data-filter-tab="done"]')!
    expect(waitingTab.textContent).toContain('待人工确认')
    expect(waitingTab.textContent).toContain('1')
    expect(acceptTab.textContent).toContain('等待验收')
    expect(acceptTab.textContent).toContain('2')
    expect(doneTab.textContent).toContain('已完成')
    expect(doneTab.textContent).toContain('3')

    // Click 等待回复 -> only t-tts (done with 1 open question) matches
    await clickNode(waitingTab)
    expect(container.querySelectorAll('button[data-task-id]').map((el) => el.getAttribute('data-task-id'))).toEqual(['t-tts'])

    // Click 等待验收 -> t-tts and t-war match; t-acked excluded
    await clickNode(acceptTab)
    expect(container.querySelectorAll('button[data-task-id]').map((el) => el.getAttribute('data-task-id'))).toEqual(['t-tts', 't-war'])
    expect(container.querySelector('[data-task-id="t-war"] [data-awaiting-acceptance="true"]')?.textContent).toBe('等待验收')

    // Acknowledge t-war -> 等待验收 drops to 1 and t-war leaves the awaitingAcceptance list
    await clickNode(container.querySelector('button[data-task-id="t-war"]')!)
    await clickNode(container.querySelector('button[data-action="acknowledge"]')!)
    expect(acceptTab.textContent).toContain('1')
    expect(doneTab.textContent).toContain('3')
    expect(container.querySelectorAll('button[data-task-id]').map((el) => el.getAttribute('data-task-id'))).toEqual(['t-tts'])
  })

  it('opens dedicated Acceptance Panel inside 任务清单 for graph-ready gates, accepts/advances gates, and embeds gate actions in task detail', async () => {
    const env = installDomEnv(); cleanups.push(env.restore)
    const graphActions: Array<Record<string, unknown>> = []
    const tasks: TaskRecord[] = [
      makeTask({
        id: 't-flow-1', title: '工程基座', status: 'done', acknowledged: true, goalId: 'g-flow',
        project: '/p/ss', directory: '/p/ss', execSessionId: 'exec-flow-1', model: 'sensenova/deepseek-flash', updatedAt: 200,
        report: { text: '### 工程基座已就绪', evidence: ['git push local OK'], at: 150 },
      }),
      makeTask({
        id: 't-flow-2', title: '仓库收尾', status: 'done', acknowledged: true, goalId: 'g-flow',
        project: '/p/ss', directory: '/p/ss', execSessionId: 'exec-flow-2', model: 'sensenova/deepseek-flash', updatedAt: 190,
        report: { text: '### LFS 清单已补齐', at: 140 },
      }),
      makeTask({
        id: 't-slice', title: '素材手接入', status: 'running', acknowledged: false, goalId: 'g-slice',
        project: '/p/ss', directory: '/p/ss', updatedAt: 180,
      }),
    ]
    let currentGraphs = [{
      project: '/p/ss', updatedAt: 300,
      goals: [
        { id: 'g-flow', title: '流程与工程基座', batch: '第1批', dependsOn: [], finalized: true, paused: false, order: 1, createdAt: 1, updatedAt: 1 },
        { id: 'g-slice', title: '首个可玩切片', batch: '第2批', dependsOn: ['g-flow'], finalized: true, paused: false, order: 2, createdAt: 1, updatedAt: 1 },
      ],
      gates: [
        { id: 'gate-base', title: '中途软验收：工程可在 UE6 打开', goalIds: ['g-flow'], blocking: false, acceptanceState: 'ready-for-human' as const, decisions: {} as Record<string, { verdict: 'accepted' | 'rejected'; note?: string; at: number }>, order: 1, createdAt: 1, updatedAt: 1 },
        { id: 'gate-final', title: '最终硬门控：双端跑通', goalIds: ['g-flow', 'g-slice'], blocking: true, acceptanceState: 'ready-for-human' as const, decisions: {} as Record<string, { verdict: 'accepted' | 'rejected'; note?: string; at: number }>, order: 2, createdAt: 1, updatedAt: 1 },
      ],
    }]
    ;(globalThis as Record<string, unknown>).fetch = vi.fn(async (url: string, init?: RequestInit) => {
      const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {}
      if (url.endsWith('/state')) {
        return jsonResp({
          tasks, projects: [], console: { projects: {} }, graphs: currentGraphs,
          routing: { aiAutoSelect: true, escalationLadder: ['sensenova/deepseek-flash', 'nvidia-nim/moonshotai/kimi-k3.1-pro'] },
        })
      }
      if (url.endsWith('/context')) return jsonResp({ defaultDirectory: '/p/ss', workspaces: [] })
      if (url.endsWith('/graph/action')) {
        graphActions.push(body)
        const gateId = String(body.gateId)
        const goalId = body.goalId ? String(body.goalId) : 'g-flow'
        currentGraphs = currentGraphs.map((gr) => ({
          ...gr,
          gates: gr.gates.map((gt) => gt.id === gateId ? {
            ...gt,
            decisions: {
              ...gt.decisions,
              [goalId]: { verdict: body.action === 'accept' ? 'accepted' as const : 'rejected' as const, ...(body.note ? { note: String(body.note) } : {}), at: 400 },
            },
          } : gt),
        }))
        return jsonResp({ ok: true, graph: currentGraphs[0] })
      }
      return jsonResp({}, 404)
    })

    const container = env.doc.createElement('div')
    env.doc.body.appendChild(container)
    const root = createRoot(container as unknown as HTMLElement)
    cleanups.push(() => { act(() => { root.unmount() }) })
    await act(async () => { root.render(<TaskPanel localeId="zh" onOpenSession={() => {}} />) })
    await act(async () => { await new Promise((r) => setTimeout(r, 15)) })

    // 等待验收 tab reflects the 2 done tasks of g-flow even though acknowledged===true
    const acceptTab = container.querySelector('button[data-filter-tab="awaitingAcceptance"]')!
    expect(acceptTab.textContent).toContain('等待验收')
    expect(acceptTab.textContent).toContain('2')
    expect(container.querySelector('[data-task-id="t-flow-1"] [data-awaiting-acceptance="true"]')?.textContent).toBe('待验收门控 2')

    // Click 等待验收 -> left pane shows 可验收门控 (2) + 待验收任务 (2), right pane auto-opens 验收面板 for gate-base
    await clickNode(acceptTab)
    expect(container.querySelector('[data-acceptance-gates-group]')?.textContent).toContain('可验收门控')
    expect(container.querySelectorAll('button[data-acceptance-gate]').map((el) => el.getAttribute('data-acceptance-gate'))).toEqual(['gate-base', 'gate-final'])
    expect(container.querySelector('[data-acceptance-panel="gate-base"]')).not.toBeNull()
    expect(container.textContent).toContain('工程基座已就绪')
    expect(container.textContent).toContain('git push local OK')
    expect(container.textContent).toContain('LFS 清单已补齐')

    // Click 验收通过 on g-flow inside gate-base -> POST /graph/action accept, advances panel to gate-final
    await clickNode(container.querySelector('button[data-acceptance-accept-goal="g-flow"]')!)
    expect(graphActions[0]).toEqual({ project: '/p/ss', action: 'accept', gateId: 'gate-base', goalId: 'g-flow' })
    expect(container.querySelectorAll('button[data-acceptance-gate]').map((el) => el.getAttribute('data-acceptance-gate'))).toEqual(['gate-final'])
    expect(container.querySelector('[data-acceptance-panel="gate-final"]')).not.toBeNull()

    // Click task t-flow-1 -> Task Detail includes inline 门控验收 panel; reject gate-final with reason
    await clickNode(container.querySelector('button[data-task-id="t-flow-1"]')!)
    expect(container.querySelector('[data-task-acceptance-panel="true"]')).not.toBeNull()
    expect(container.querySelector('[data-task-gate-row="gate-final"]')?.getAttribute('data-task-gate-state')).toBe('ready')
    expect(container.querySelector('[data-task-gate-row="gate-base"]')?.getAttribute('data-task-gate-state')).toBe('accepted')
    await clickNode(container.querySelector('button[data-task-gate-reject-toggle="gate-final"]')!)
    await changeNode(container.querySelector('textarea[data-task-gate-reject-input="gate-final"]')!, '补齐 VR 双端录屏证据')
    await clickNode(container.querySelector('button[data-task-gate-reject-submit="gate-final"]')!)
    expect(graphActions[1]).toEqual({ project: '/p/ss', action: 'reject', gateId: 'gate-final', goalId: 'g-flow', note: '补齐 VR 双端录屏证据' })
  })

  it('renders launch-button Manual Acceptance Guide (launch + device notes + feature checklist), acceptance escape hatches, and testing-phase controls', async () => {
    const env = installDomEnv(); cleanups.push(env.restore)
    const statusActions: Array<Record<string, unknown>> = []
    const graphActions: Array<Record<string, unknown>> = []
    const launchCalls: Array<Record<string, unknown>> = []
    const openedSessions: string[] = []
    const tasks: TaskRecord[] = [
      makeTask({
        id: 't-ready', title: '设置面板', status: 'done', phase: 'done', acknowledged: false, goalId: 'g-set',
        project: '/p/demo', directory: '/p/demo', execSessionId: 'dev-1', testSessionId: 'test-1',
        model: 'sensenova/deepseek-flash', testModel: 'nvidia-nim/moonshotai/kimi-k3.1-pro', updatedAt: 300,
        report: { text: '单测 12/12 全绿', at: 280 },
      }),
      makeTask({
        id: 't-testing', title: '支付接口', status: 'paused', phase: 'testing', acknowledged: false,
        project: '/p/demo', directory: '/p/demo', execSessionId: 'dev-2', testSessionId: 'test-2',
        model: 'sensenova/deepseek-flash', testModel: 'nvidia-nim/moonshotai/kimi-k3.1-pro', testRound: 3,
        pauseReason: '开发↔测试往返达到熔断上限（3 轮）', updatedAt: 250,
      }),
    ]
    const graphs = [{
      project: '/p/demo', updatedAt: 320,
      goals: [{ id: 'g-set', title: '设置页闭环', dependsOn: [], finalized: true, paused: false, order: 1, createdAt: 1, updatedAt: 1 }],
      gates: [{
        id: 'gate-1', title: '阶段验收', goalIds: ['g-set'], blocking: true, decisions: {}, order: 1,
        acceptanceSessionId: 'acc-1', acceptanceModel: 'nvidia-nim/moonshotai/kimi-k3.1-pro',
        acceptanceState: 'ready-for-human' as const, acceptanceRound: 1,
        manualGuide: {
          launch: ['systemctl --user start demo.service', 'xdg-open http://127.0.0.1:3081'],
          deviceNotes: '无需连接任何设备',
          features: [
            { name: '设置页保存', howToTest: '1. 点开设置页 2. 修改并保存', expected: '右上角提示保存成功' },
            { name: '支付接口', howToTest: '点击「立即支付」', expected: '跳转到收银台' },
          ],
          readingList: [
            { title: '设置页改动说明', location: 'src/settings.tsx:10-40', focus: '确认保存按钮已绑定事件' },
          ],
          passCriteria: ['修改任意设置项后点击保存，右上角提示保存成功', '刷新页面后设置值仍然保留'],
          changedFiles: 'src/settings.tsx',
          notDone: '无',
          updatedAt: 310,
        },
        createdAt: 1, updatedAt: 310,
      }],
    }]
    ;(globalThis as Record<string, unknown>).fetch = vi.fn(async (input: unknown, init?: RequestInit) => {
      const url = String(input)
      const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {}
      if (url.endsWith('/state')) {
        return jsonResp({
          tasks, projects: [], console: { projects: {} }, graphs,
          routing: { aiAutoSelect: true, escalationLadder: ['sensenova/deepseek-flash', 'nvidia-nim/moonshotai/kimi-k3.1-pro'] },
        })
      }
      if (url.endsWith('/context')) return jsonResp({ defaultDirectory: '/p/demo', workspaces: [] })
      if (url.endsWith('/status')) { statusActions.push(body); return jsonResp({ ok: true, task: tasks[1] }) }
      if (url.endsWith('/graph/action')) { graphActions.push(body); return jsonResp({ ok: true, graph: graphs[0] }) }
      if (url.endsWith('/guide/launch')) { launchCalls.push(body); return jsonResp({ targetId: 'gate-1', ok: true, output: '$ systemctl --user start demo.service\nstarted' }) }
      return jsonResp({}, 404)
    })

    const container = env.doc.createElement('div')
    env.doc.body.appendChild(container)
    const root = createRoot(container as unknown as HTMLElement)
    cleanups.push(() => { act(() => { root.unmount() }) })
    await act(async () => { root.render(<TaskPanel localeId="zh" onOpenSession={(sid) => openedSessions.push(sid)} />) })
    await act(async () => { await new Promise((r) => setTimeout(r, 15)) })

    // 1. Open 等待验收 -> Manual Acceptance Guide shows launch button + device notes + feature checklist; launch runs POST /guide/launch.
    await clickNode(container.querySelector('button[data-filter-tab="awaitingAcceptance"]')!)
    const guide = container.querySelector('[data-manual-guide="true"]')
    expect(guide).not.toBeNull()
    expect(guide?.querySelector('[data-guide-field="launch"]')?.textContent).toContain('systemctl --user start demo.service')
    expect(guide?.querySelector('[data-guide-field="deviceNotes"]')?.textContent).toContain('无需连接任何设备')
    const features = guide?.querySelectorAll('[data-guide-feature]') ?? []
    expect(features.length).toBe(2)
    expect(features[0]?.textContent).toContain('设置页保存')
    expect(features[0]?.querySelector('[data-guide-field="howToTest"]')?.textContent).toContain('点开设置页')
    expect(features[0]?.querySelector('[data-guide-field="expected"]')?.textContent).toContain('提示保存成功')
    expect(guide?.querySelector('[data-guide-field="notDone"]')?.textContent).toContain('无')
    const reading = guide?.querySelector('[data-guide-reading-item]')
    expect(reading?.textContent).toContain('设置页改动说明')
    expect(reading?.querySelector('[data-guide-reading-location]')?.textContent).toContain('src/settings.tsx:10-40')
    expect(reading?.querySelector('[data-guide-reading-focus]')?.textContent).toContain('保存按钮已绑定')
    const criteria = guide?.querySelectorAll('[data-guide-pass-criterion]') ?? []
    expect(criteria.length).toBe(2)
    expect(criteria[0]?.textContent).toContain('提示保存成功')
    await clickNode(container.querySelector('button[data-guide-launch]')!)
    expect(launchCalls[0]).toEqual({ project: '/p/demo', gateId: 'gate-1' })
    expect(container.querySelector('[data-guide-launch-output]')?.textContent).toContain('started')
    expect(container.querySelector('details[data-acceptance-dev-reports]')).not.toBeNull()
    await clickNode(container.querySelector('button[data-acceptance-open-session="acc-1"]')!)
    expect(openedSessions).toContain('acc-1')
    await clickNode(container.querySelector('button[data-acceptance-rerun]')!)
    expect(graphActions[0]).toEqual({ project: '/p/demo', action: 'rerun_acceptance', gateId: 'gate-1' })

    // 2. Switch to All -> select paused testing task -> test session button + continue_test & skip_test escape hatches work.
    await clickNode(container.querySelector('button[data-filter-tab="all"]')!)
    await clickNode(container.querySelector('button[data-task-id="t-testing"]')!)
    await clickNode(container.querySelector('button[data-session-id="test-2"]')!)
    expect(openedSessions).toContain('test-2')
    await clickNode(container.querySelector('button[data-action="continue_test"]')!)
    expect(statusActions[0]).toEqual({ taskId: 't-testing', action: 'continue_test' })
    await clickNode(container.querySelector('button[data-action="skip_test"]')!)
    expect(statusActions[1]).toEqual({ taskId: 't-testing', action: 'skip_test' })
  })

  it('renders a one-click resume-all control for paused tasks and posts it with the current project filter', async () => {
    const env = installDomEnv(); cleanups.push(env.restore)
    const resumeCalls: Array<Record<string, unknown>> = []
    const pausedTask = makeTask({
      id: 't-a', title: '暂停任务', status: 'paused', phase: 'dev', pauseReason: '模型配额用尽',
      project: '/p/demo', directory: '/p/demo', updatedAt: 20,
    })
    const runningTask = makeTask({ id: 't-r', title: '运行任务', status: 'running', phase: 'dev', project: '/p/demo', directory: '/p/demo', updatedAt: 10 })
    let tasks: TaskRecord[] = [pausedTask, runningTask]
    ;(globalThis as Record<string, unknown>).fetch = vi.fn(async (input: unknown, init?: RequestInit) => {
      const url = String(input)
      const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {}
      if (url.endsWith('/state')) {
        return jsonResp({ tasks, projects: [{ project: '/p/demo', count: 2 }], console: { projects: {} }, graphs: [] })
      }
      if (url.endsWith('/context')) return jsonResp({ defaultDirectory: '/p/demo', workspaces: [] })
      if (url.endsWith('/resume-paused')) {
        resumeCalls.push(body)
        tasks = [{ ...tasks[0]!, status: 'running', pauseReason: undefined }, tasks[1]!]
        return jsonResp({ ok: true, resumed: ['t-a'], failed: [] })
      }
      return jsonResp({}, 404)
    })

    const container = env.doc.createElement('div')
    env.doc.body.appendChild(container)
    const root = createRoot(container as unknown as HTMLElement)
    cleanups.push(() => { act(() => { root.unmount() }) })
    await act(async () => { root.render(<TaskPanel localeId="zh" onOpenSession={() => {}} />) })
    await act(async () => { await new Promise((r) => setTimeout(r, 15)) })
    await changeNode(container.querySelector('select[data-project-filter]')!, '/p/demo')
    const button = container.querySelector('button[data-action="resume-all-paused"]')
    expect(button?.textContent).toContain('一键恢复全部暂停 (1)')
    await clickNode(button!)
    await act(async () => { await new Promise((r) => setTimeout(r, 20)) })
    expect(resumeCalls[0]).toEqual({ project: '/p/demo' })
    expect(container.querySelector('[data-bulk-notice]')?.textContent).toContain('已恢复 1 条暂停任务')
    expect(container.querySelector('button[data-action="resume-all-paused"]')).toBeNull()
  })

  it('surfaces auto-paused tasks via banner, card subtitle and detail section, and jumps to the paused filter', async () => {
    const env = installDomEnv(); cleanups.push(env.restore)
    const tasks: TaskRecord[] = [
      makeTask({ id: 't-engine', title: '引擎自动暂停', status: 'paused', pauseSource: 'engine', pauseReason: '测试会话未提交裁决', updatedAt: 400 }),
      makeTask({ id: 't-manager', title: '管理自动暂停', status: 'paused', pauseSource: 'manager', pauseReason: '盘点成果已交付两轮', updatedAt: 390 }),
      makeTask({ id: 't-legacy', title: '旧记录暂停', status: 'paused', pauseReason: '验收外环打回达到上限', updatedAt: 380 }),
      makeTask({ id: 't-manual', title: '手动暂停任务', status: 'paused', pauseSource: 'user', pauseReason: '用户手动暂停', updatedAt: 370 }),
      makeTask({ id: 't-bare', title: '旧版无因暂停', status: 'paused', updatedAt: 360 }),
    ]
    ;(globalThis as Record<string, unknown>).fetch = vi.fn(async (input: unknown) => {
      const url = String(input)
      if (url.endsWith('/state')) return jsonResp({ tasks, projects: [], console: { projects: {} }, graphs: [] })
      if (url.endsWith('/context')) return jsonResp({ defaultDirectory: '/p/demo', workspaces: [] })
      return jsonResp({}, 404)
    })
    const container = env.doc.createElement('div')
    env.doc.body.appendChild(container)
    const root = createRoot(container as unknown as HTMLElement)
    cleanups.push(() => { act(() => { root.unmount() }) })
    await act(async () => { root.render(<TaskPanel localeId="zh" onOpenSession={() => {}} />) })
    await act(async () => { await new Promise((r) => setTimeout(r, 15)) })

    const banner = container.querySelector('[data-auto-paused-banner="true"]')
    expect(banner).not.toBeNull()
    expect(banner?.textContent).toContain('有 3 个任务被自动暂停，等待你确认是否恢复')
    expect(banner?.textContent).toContain('引擎自动暂停、管理自动暂停…')

    expect(container.querySelector('[data-task-id="t-engine"] [data-pause-reason]')?.textContent).toBe('安全门/引擎暂停：测试会话未提交裁决')
    expect(container.querySelector('[data-task-id="t-manager"] [data-pause-reason]')?.textContent).toBe('主控暂缓：盘点成果已交付两轮')
    expect(container.querySelector('[data-task-id="t-legacy"] [data-pause-reason]')?.textContent).toBe('自动暂停（旧记录）：验收外环打回达到上限')
    expect(container.querySelector('[data-task-id="t-manual"] [data-pause-reason]')?.textContent).toBe('人工暂停：用户手动暂停')
    expect(container.querySelector('[data-task-id="t-bare"] [data-pause-reason]')?.textContent).toBe('人工暂停')

    await clickNode(container.querySelector('[data-view-auto-paused="true"]')!)
    expect(container.querySelector('button[data-filter-tab="paused"]')?.getAttribute('aria-selected')).toBe('true')
    const detail = container.querySelector('[data-pause-reason-section="true"]')
    expect(detail).not.toBeNull()
    expect(detail?.textContent).toContain('测试会话未提交裁决')
    expect(detail?.textContent).toContain('暂停来源: 安全门/引擎暂停')
  })

  it('keeps manual pauses quiet in the auto-pause banner', async () => {
    const env = installDomEnv(); cleanups.push(env.restore)
    const tasks: TaskRecord[] = [
      makeTask({ id: 't-manual', title: '手动暂停任务', status: 'paused', pauseSource: 'user', pauseReason: '临时停一下', updatedAt: 400 }),
    ]
    ;(globalThis as Record<string, unknown>).fetch = vi.fn(async (input: unknown) => {
      const url = String(input)
      if (url.endsWith('/state')) return jsonResp({ tasks, projects: [], console: { projects: {} }, graphs: [] })
      if (url.endsWith('/context')) return jsonResp({ defaultDirectory: '/p/demo', workspaces: [] })
      return jsonResp({}, 404)
    })
    const container = env.doc.createElement('div')
    env.doc.body.appendChild(container)
    const root = createRoot(container as unknown as HTMLElement)
    cleanups.push(() => { act(() => { root.unmount() }) })
    await act(async () => { root.render(<TaskPanel localeId="zh" onOpenSession={() => {}} />) })
    await act(async () => { await new Promise((r) => setTimeout(r, 15)) })
    expect(container.querySelector('[data-auto-paused-banner="true"]')).toBeNull()
    expect(container.querySelector('[data-task-id="t-manual"] [data-pause-reason]')?.textContent).toBe('人工暂停：临时停一下')
  })

  it('renders a one-click retry-all control for failed tasks and posts it with the current project filter', async () => {
    const env = installDomEnv(); cleanups.push(env.restore)
    const retryCalls: Array<Record<string, unknown>> = []
    const failedTask = makeTask({
      id: 't-f', title: '失败任务', status: 'failed', phase: 'dev',
      project: '/p/demo', directory: '/p/demo', updatedAt: 20,
    })
    const runningTask = makeTask({ id: 't-r', title: '运行任务', status: 'running', phase: 'dev', project: '/p/demo', directory: '/p/demo', updatedAt: 10 })
    let tasks: TaskRecord[] = [failedTask, runningTask]
    ;(globalThis as Record<string, unknown>).fetch = vi.fn(async (input: unknown, init?: RequestInit) => {
      const url = String(input)
      const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {}
      if (url.endsWith('/state')) {
        return jsonResp({ tasks, projects: [{ project: '/p/demo', count: 2 }], console: { projects: {} }, graphs: [] })
      }
      if (url.endsWith('/context')) return jsonResp({ defaultDirectory: '/p/demo', workspaces: [] })
      if (url.endsWith('/retry-failed')) {
        retryCalls.push(body)
        tasks = [{ ...tasks[0]!, status: 'running' }, tasks[1]!]
        return jsonResp({ ok: true, retried: ['t-f'], failed: [] })
      }
      return jsonResp({}, 404)
    })

    const container = env.doc.createElement('div')
    env.doc.body.appendChild(container)
    const root = createRoot(container as unknown as HTMLElement)
    cleanups.push(() => { act(() => { root.unmount() }) })
    await act(async () => { root.render(<TaskPanel localeId="zh" onOpenSession={() => {}} />) })
    await act(async () => { await new Promise((r) => setTimeout(r, 15)) })
    await changeNode(container.querySelector('select[data-project-filter]')!, '/p/demo')
    const button = container.querySelector('button[data-action="retry-all-failed"]')
    expect(button?.textContent).toContain('一键重试全部失败 (1)')
    await clickNode(button!)
    await act(async () => { await new Promise((r) => setTimeout(r, 20)) })
    expect(retryCalls[0]).toEqual({ project: '/p/demo' })
    expect(container.querySelector('[data-bulk-notice]')?.textContent).toContain('已重试 1 条失败任务')
    expect(container.querySelector('button[data-action="retry-all-failed"]')).toBeNull()
  })

  it('renders live 3-session pipeline state (testing goal, running acceptance gate, rework arc, ready-for-human guide) directly on Project Graph', async () => {
    const env = installDomEnv(); cleanups.push(env.restore)
    const openedSessions: string[] = []
    const snap = {
      tasks: [
        makeTask({
          id: 't-done', goalId: 'g-done', title: '基础功能完成', status: 'done', phase: 'done',
          project: '/p/live', directory: '/p/live', execSessionId: 'dev-1', testSessionId: 'test-1',
          model: 'sensenova/deepseek-flash', testModel: 'nvidia-nim/moonshotai/kimi-k3.1-pro',
        }),
        makeTask({
          id: 't-test', goalId: 'g-test', title: '独立测试中任务', status: 'running', phase: 'testing', testRound: 1,
          project: '/p/live', directory: '/p/live', execSessionId: 'dev-2', testSessionId: 'test-2',
          model: 'sensenova/deepseek-flash', testModel: 'nvidia-nim/moonshotai/kimi-k3.1-pro',
        }),
        makeTask({
          id: 't-guide', goalId: 'g-guide', title: '文档就绪目标', status: 'done', phase: 'done',
          project: '/p/live', directory: '/p/live', execSessionId: 'dev-3',
        }),
      ],
      projects: [{ project: '/p/live', count: 3 }],
      graphs: [{
        project: '/p/live', updatedAt: 100,
        goals: [
          { id: 'g-done', title: '基础引擎', batch: '第1批', dependsOn: [], finalized: true, paused: false, order: 1, createdAt: 1, updatedAt: 1 },
          { id: 'g-test', title: '物理碰撞', batch: '第2批', dependsOn: ['g-done'], finalized: true, paused: false, order: 2, createdAt: 1, updatedAt: 1 },
          { id: 'g-guide', title: '音频回放', batch: '第1批', dependsOn: [], finalized: true, paused: false, order: 3, createdAt: 1, updatedAt: 1 },
        ],
        gates: [
          {
            id: 'gate-live', title: '引擎自动验收', goalIds: ['g-done'], blocking: true, order: 1, createdAt: 1, updatedAt: 1,
            decisions: {}, acceptanceState: 'running', acceptanceSessionId: 'acc-1', acceptanceModel: 'agy-acp/gemini-3-pro', acceptanceRound: 0,
          },
          {
            id: 'gate-guide', title: '音频人工验收', goalIds: ['g-guide'], blocking: false, order: 2, createdAt: 1, updatedAt: 1,
            decisions: { 'g-test': { verdict: 'rejected', note: '碰撞穿透', decidedAt: 2 } },
            acceptanceState: 'ready-for-human', acceptanceSessionId: 'acc-2', acceptanceModel: 'agy-acp/gemini-3-pro',
            manualGuide: {
              launch: [], deviceNotes: '', features: [], updatedAt: 5,
              startup: 'open app', runningServices: 'svc ok', restartGuide: 'restart',
              userSteps: 'play audio', changedFiles: 'audio.ts', notDone: 'none',
            },
          },
        ],
      }],
      timeline: {
        'test-2': { treeTitle: '物理测试计划', done: 2, total: 3, currentStep: '补写穿透回归用例', currentStatus: 'active' },
        'acc-1': { treeTitle: '引擎冒烟验收', done: 1, total: 2, currentStep: '浏览器检查渲染帧率', currentStatus: 'active' },
      },
      console: { projects: {} },
    }
    ;(globalThis as Record<string, unknown>).fetch = vi.fn(async (url: string) => {
      if (url.endsWith('/state')) return jsonResp(snap)
      if (url.endsWith('/context')) return jsonResp({ defaultDirectory: '/p/live', workspaces: [{ title: 'live', path: '/p/live' }] })
      return jsonResp({}, 404)
    })

    const container = env.doc.createElement('div')
    env.doc.body.appendChild(container)
    const root = createRoot(container as unknown as HTMLElement)
    cleanups.push(() => { act(() => { root.unmount() }) })
    await act(async () => { root.render(<TaskPanel localeId="zh" onOpenSession={(sid) => openedSessions.push(sid)} />) })
    await act(async () => { await new Promise((r) => setTimeout(r, 15)) })
    await clickNode(container.querySelector('button[data-view-switch="graph"]')!)

    // Testing Goal displays testing phase, pulse ring, top pill, and live Test Timeline step
    const testGoal = container.querySelector('[data-goal-circle="g-test"]')!
    expect(testGoal.getAttribute('data-goal-phase')).toBe('testing')
    expect(testGoal.querySelector('.dsh-taskm-node-pulse[data-pulse-kind="testing"]')).not.toBeNull()
    expect(testGoal.querySelector('[data-goal-pill="testing"]')?.textContent).toContain('测试 #1')
    expect(container.querySelector('[data-chart-goal="g-test"]')?.textContent).toContain('2/3 · 补写穿透回归用例')
    await clickNode(container.querySelector('button[data-open-test-session="g-test"]')!)
    expect(openedSessions).toContain('test-2')

    // Running Acceptance Gate displays accepting pulse ring, top pill, accepting edge, and live Gate progress row
    const liveGate = container.querySelector('[data-gate-circle="gate-live"]')!
    expect(liveGate.getAttribute('data-gate-state')).toBe('accepting')
    expect(liveGate.querySelector('.dsh-taskm-node-pulse[data-pulse-kind="accepting"]')).not.toBeNull()
    expect(liveGate.querySelector('[data-gate-pill="accepting"]')?.textContent).toContain('验收中')
    expect(container.querySelector('[data-edge-kind="accepting"]')).not.toBeNull()
    const gateRow = container.querySelector('[data-chart-gates] [data-chart-gate="gate-live"]')!
    expect(gateRow.textContent).toContain('1/2 · 浏览器检查渲染帧率')
    await clickNode(container.querySelector('button[data-open-acceptance-session="gate-live"]')!)
    expect(openedSessions).toContain('acc-1')

    // Running Acceptance Gate must NOT expose human ready count or accept buttons yet
    expect(liveGate.getAttribute('data-gate-ready')).toBe('0')
    await clickNode(liveGate)
    expect(container.querySelector('[data-gate-dialog="gate-live"] [data-gate-accept-all]')).toBeNull()
    expect(container.querySelector('[data-gate-dialog="gate-live"] [data-gate-accept="g-done"]')).toBeNull()
    await act(async () => { env.doc.dispatchEvent({ type: 'keydown', key: 'Escape' }) })

    // Ready-for-human Gate displays guide-ready badge & ready count = 1
    const guideGate = container.querySelector('[data-gate-circle="gate-guide"]')!
    expect(guideGate.getAttribute('data-gate-state')).toBe('ready-human')
    expect(guideGate.getAttribute('data-gate-ready')).toBe('1')
    expect(guideGate.querySelector('[data-gate-pill="ready-human"]')?.textContent).toContain('文档就绪')

    // Switch between Metro (#3) and Dependency Pipeline Gantt (#4), verify expand/collapse and modal opening
    await clickNode(container.querySelector('button[data-graph-mode-btn="gantt"]')!)
    expect(container.querySelector('[data-gantt-view]')).not.toBeNull()
    expect(container.querySelector('[data-progress-chart]')).toBeNull()
    expect(container.querySelector('[data-gantt-task="t-test"]')).not.toBeNull()
    await clickNode(container.querySelector('button[data-gantt-collapse-all]')!)
    expect(container.querySelector('[data-gantt-task="t-test"]')).toBeNull()
    await clickNode(container.querySelector('button[data-gantt-toggle="g-test"]')!)
    expect(container.querySelector('[data-gantt-task="t-test"]')).not.toBeNull()
    await clickNode(container.querySelector('[data-gantt-goal="g-test"]')!)
    expect(container.querySelector('[data-goal-dialog="g-test"]')).not.toBeNull()
    await act(async () => { env.doc.dispatchEvent({ type: 'keydown', key: 'Escape' }) })
    await clickNode(container.querySelector('[data-gantt-gate="gate-guide"]')!)
    expect(container.querySelector('[data-gate-dialog="gate-guide"]')).not.toBeNull()
    const legacyGuide = container.querySelector('[data-gate-dialog="gate-guide"] [data-gate-manual-guide="true"]')
    expect(legacyGuide?.querySelector('[data-guide-legacy]')).not.toBeNull()
    expect(legacyGuide?.querySelector('[data-guide-field="startup"]')?.textContent).toContain('open app')
    await act(async () => { env.doc.dispatchEvent({ type: 'keydown', key: 'Escape' }) })
    await clickNode(container.querySelector('button[data-graph-mode-btn="metro"]')!)
    expect(container.querySelector('[data-progress-chart]')).not.toBeNull()

    // Switch back to list view: awaitingAcceptance must include ONLY gate-guide/g-guide (NOT gate-live/g-done!)
    await clickNode(container.querySelector('button[data-view-switch="list"]')!)
    await clickNode(container.querySelector('button[data-filter-tab="awaitingAcceptance"]')!)
    expect(container.querySelectorAll('button[data-acceptance-gate]').map((el) => el.getAttribute('data-acceptance-gate'))).toEqual(['gate-guide'])
    expect(container.querySelectorAll('button[data-task-id]').map((el) => el.getAttribute('data-task-id'))).toEqual(['t-guide'])
  })

  it('surfaces 401 unauthorized cleanly without crashing', async () => {
    const env = installDomEnv(); cleanups.push(env.restore)
    ;(globalThis as Record<string, unknown>).fetch = vi.fn(async () => jsonResp({ error: 'unauthorized' }, 401))
    const container = env.doc.createElement('div')
    env.doc.body.appendChild(container)
    const root = createRoot(container as unknown as HTMLElement)
    cleanups.push(() => { act(() => { root.unmount() }) })
    await act(async () => { root.render(<TaskPanel localeId="en" onOpenSession={() => {}} />) })
    await act(async () => { await new Promise((r) => setTimeout(r, 15)) })
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('401')
  })
})

describe('Client plugin entry (src/client/index.tsx)', () => {
  it('declares uiSession.sessionStatus in inject and mounts slots + gracefully skips sidebar when session services absent', () => {
    expect(inject).toEqual(['slots', 'locale', 'sessions', 'uiSession', 'uiSession.sessionStatus', 'uiWorkspace'])
    const env = installDomEnv(); cleanups.push(env.restore)
    const registered: Array<{ name: string; id?: string; key?: string; order?: number }> = []
    const disposers: Array<() => void> = []
    const minimalCtx: ClientContext = {
      effect(fn) { const d = fn(); if (typeof d === 'function') disposers.push(d) },
      locale: { register: () => () => {}, getLocale: () => ({ active: 'zh' }), subscribe: () => () => {} },
      slots: {
        inject(_name, reg) { const d = reg(); if (typeof d === 'function') disposers.push(d) },
        register(opts) { registered.push(opts); return () => {} },
      },
    }
    expect(() => apply(minimalCtx)).not.toThrow()
    expect(registered).toContainEqual(expect.objectContaining({ name: 'sidebar.panellist', id: 'task-manager', order: 12 }))
    expect(registered).toContainEqual(expect.objectContaining({ name: 'main', key: 'task-manager' }))
    for (const d of disposers) d()
  })

  it('mounts SidebarBar and delegates clicks to uiWorkspace.openSession when full services are provided', async () => {
    const env = installDomEnv(); cleanups.push(env.restore)
    ;(globalThis as Record<string, unknown>).fetch = vi.fn(async () => jsonResp({ shown: [], unread: [] }))
    const sidebar = env.doc.createElement('div')
    const slot = env.doc.createElement('div')
    slot.setAttribute('data-slot', 'sidebar.workspaces')
    sidebar.appendChild(slot); env.doc.body.appendChild(sidebar)

    const opened: string[] = []
    const disposers: Array<() => void> = []
    const fullCtx: ClientContext = {
      effect(fn) { const d = fn(); if (typeof d === 'function') disposers.push(d) },
      locale: { register: () => () => {}, getLocale: () => ({ active: 'zh' }), subscribe: () => () => {} },
      slots: { inject(_n, reg) { const d = reg(); if (typeof d === 'function') disposers.push(d) }, register: () => () => {} },
      sessions: { list: createSource(makeList([makeSummary('s-full', { displayTitle: 'Active', running: true })])) },
      uiSession: { sessionStatus: createSource(makeStatus({ 's-full': { running: true } })) },
      uiWorkspace: { openSession: (id) => opened.push(id) },
    }
    await act(async () => { apply(fullCtx) })
    cleanups.push(() => { act(() => { for (const d of disposers) d() }) })
    const btn = sidebar.querySelector('button[data-taskbar-row][data-session-id="s-full"]')!
    expect(btn).not.toBeNull()
    await clickNode(btn)
    expect(opened).toEqual(['s-full'])
  })
})

// --- Task attachment picker & detail preview tests ---
interface FakeXhrRequest {
  method: string
  url: string
  headers: Record<string, string>
  body: unknown
  status: number
  responseText: string
  aborted: boolean
  upload: { onprogress: ((e: { loaded: number; total: number }) => void) | null }
  onload: (() => void) | null
  onerror: (() => void) | null
  onabort: (() => void) | null
}
function installXhrMock() {
  const g = globalThis as Record<string, unknown>
  const saved = g.XMLHttpRequest
  const requests: FakeXhrRequest[] = []
  class FakeXhr implements FakeXhrRequest {
    method = ''
    url = ''
    headers: Record<string, string> = {}
    body: unknown = null
    status = 0
    responseText = ''
    aborted = false
    upload = { onprogress: null as ((e: { loaded: number; total: number }) => void) | null }
    onload: (() => void) | null = null
    onerror: (() => void) | null = null
    onabort: (() => void) | null = null
    open(method: string, url: string): void { this.method = method; this.url = url }
    setRequestHeader(name: string, value: string): void { this.headers[name.toLowerCase()] = value }
    send(body: unknown): void { this.body = body; requests.push(this) }
    abort(): void { this.aborted = true; this.onabort?.() }
  }
  g.XMLHttpRequest = FakeXhr
  return {
    requests,
    restore() { if (saved === undefined) delete g.XMLHttpRequest; else g.XMLHttpRequest = saved },
  }
}
async function respondXhr(xhr: FakeXhrRequest, status: number, payload?: unknown): Promise<void> {
  xhr.status = status
  xhr.responseText = payload === undefined ? '' : JSON.stringify(payload)
  await act(async () => { xhr.onload?.() })
}
async function pickFiles(input: StubNode, files: Array<{ name: string; size: number; type?: string }>): Promise<void> {
  await act(async () => {
    const fn = reactProps(input).onChange
    if (typeof fn !== 'function') throw new Error('file input has no onChange')
    ;(fn as (e: unknown) => void)({ target: { files, value: '' } })
  })
}
function installPreviewUrlStub() {
  const g = globalThis as Record<string, unknown>
  const saved = g.URL
  let seq = 0
  const revoked: string[] = []
  class StubURL {
    static createObjectURL(): string { seq += 1; return `blob:preview-${seq}` }
    static revokeObjectURL(url: string): void { revoked.push(url) }
  }
  g.URL = StubURL
  return { revoked, restore() { if (saved === undefined) delete g.URL; else g.URL = saved } }
}
function attrOf(node: StubNode, name: string): string {
  const direct = node.getAttribute(name)
  if (direct !== null) return direct
  const value = (node as unknown as Record<string, unknown>)[name]
  return value === undefined || value === null ? '' : String(value)
}
function findSubmitButton(root: StubNode): StubNode {
  const found = root.querySelectorAll('button').find((b) => reactProps(b).type === 'submit')
  if (found === undefined) throw new Error('submit button not found')
  return found
}

const imageRef: TaskAttachment = {
  kind: 'image',
  attachment: { attachmentId: 'sha256:' + 'a'.repeat(64), mediaType: 'image/png', bytes: 12345, width: 640, height: 480, name: 'shot 01.png' },
}
const videoRef: TaskAttachment = {
  kind: 'file',
  attachment: { attachmentId: 'sha256:' + 'b'.repeat(64), name: 'clip.mp4', bytes: 60 * 1024 * 1024 },
}
const noteRef: TaskAttachment = {
  kind: 'file',
  attachment: { attachmentId: 'sha256:' + 'c'.repeat(64), name: 'notes.txt', bytes: 512 },
}

describe('Task attachment picker & detail previews', () => {
  it('uploads selected files with kind routing, progress, retry and remove', async () => {
    const env = installDomEnv(); cleanups.push(env.restore)
    const xhr = installXhrMock(); cleanups.push(xhr.restore)
    const urls = installPreviewUrlStub(); cleanups.push(urls.restore)
    const seen: Array<{ attachments: TaskAttachment[]; uploading: boolean }> = []
    const container = env.doc.createElement('div')
    env.doc.body.appendChild(container)
    const root = createRoot(container as unknown as HTMLElement)
    cleanups.push(() => { act(() => { root.unmount() }) })
    await act(async () => { root.render(<TaskAttachmentPicker localeId="zh" onChange={(s: { attachments: TaskAttachment[]; uploading: boolean }) => seen.push(s)} />) })

    const input = container.querySelector('input[data-attachment-input]')!
    expect(reactProps(input).multiple).toBe(true)
    expect(reactProps(input).accept).toBe('image/*,video/*')
    const dropzone = container.querySelector('[data-attachment-dropzone]')!
    let inputClicked = 0
    ;(input as unknown as { click?: () => void }).click = () => { inputClicked += 1 }
    await clickNode(dropzone)
    expect(inputClicked).toBe(1)

    await pickFiles(input, [
      { name: 'shot 01.png', size: 12345, type: 'image/png' },
      { name: 'clip.mp4', size: 60 * 1024 * 1024, type: 'video/mp4' },
    ])
    expect(xhr.requests).toHaveLength(2)
    const imageXhr = xhr.requests[0]!
    const videoXhr = xhr.requests[1]!
    expect(imageXhr.method).toBe('POST')
    expect(imageXhr.url).toBe('/plugins/dsh-task-manager/attachments/upload?name=shot%2001.png&kind=image')
    expect(imageXhr.headers['content-type']).toBe('image/png')
    expect(videoXhr.url).toBe('/plugins/dsh-task-manager/attachments/upload?name=clip.mp4&kind=file')
    expect(videoXhr.headers['content-type']).toBeUndefined()
    expect(videoXhr.body).toEqual({ name: 'clip.mp4', size: 60 * 1024 * 1024, type: 'video/mp4' })

    expect(attrOf(container.querySelector('img.dsh-taskm-attach-upload-thumb')!, 'src')).toBe('blob:preview-1')
    expect(container.querySelector('[data-large-video-hint]')?.textContent).toBe(DICTS.zh['attachLargeVideoHint'])
    expect(container.querySelector('[role="status"]')?.textContent).toBe(DICTS.zh['attachUploadingBlocked'])
    expect(seen[seen.length - 1]).toEqual({ attachments: [], uploading: true })

    await act(async () => { imageXhr.upload.onprogress?.({ loaded: 3, total: 12 }) })
    expect(container.querySelector('[data-attachment-status-text="uploading"]')?.textContent).toContain('25%')
    expect(container.querySelector('[role="progressbar"]')?.getAttribute('aria-valuenow')).toBe('25')

    await respondXhr(imageXhr, 200, { kind: 'image', attachment: imageRef.attachment })
    expect(container.querySelectorAll('[data-attachment-status="done"]')).toHaveLength(1)

    await respondXhr(videoXhr, 500, { error: 'disk full', code: 'INTERNAL' })
    expect(container.querySelector('[data-attachment-error]')?.textContent).toBe('disk full')

    await clickNode(container.querySelector('button[data-attachment-retry]')!)
    expect(xhr.requests).toHaveLength(3)
    const retryXhr = xhr.requests[2]!
    expect(retryXhr.url).toBe(videoXhr.url)
    await respondXhr(retryXhr, 200, { kind: 'file', attachment: videoRef.attachment })
    expect(container.querySelectorAll('[data-attachment-status="done"]')).toHaveLength(2)
    const doneState = seen[seen.length - 1]!
    expect(doneState.uploading).toBe(false)
    expect(doneState.attachments).toEqual([imageRef, videoRef])
    expect(container.querySelector('[role="status"]')).toBeNull()

    await clickNode(container.querySelector('button[data-attachment-remove]')!)
    expect(urls.revoked).toContain('blob:preview-1')
    const afterRemove = seen[seen.length - 1]!
    expect(afterRemove.attachments).toEqual([videoRef])
    expect(container.querySelectorAll('[data-attachment-item]')).toHaveLength(1)
  })

  it('accepts drop and paste, ignores files when disabled, and enforces the attachment limit', async () => {
    const env = installDomEnv(); cleanups.push(env.restore)
    const xhr = installXhrMock(); cleanups.push(xhr.restore)
    const container = env.doc.createElement('div')
    env.doc.body.appendChild(container)
    const root = createRoot(container as unknown as HTMLElement)
    cleanups.push(() => { act(() => { root.unmount() }) })
    await act(async () => { root.render(<TaskAttachmentPicker localeId="en" />) })
    const dropzone = container.querySelector('[data-attachment-dropzone]')!
    const dropFiles = (names: string[]): Promise<void> => act(async () => {
      const fn = reactProps(dropzone).onDrop as (e: unknown) => void
      fn({ preventDefault() {}, dataTransfer: { files: names.map((name) => ({ name, size: 10, type: 'image/png' })) } })
    })
    await dropFiles(['drop-a.png'])
    expect(xhr.requests).toHaveLength(1)
    await respondXhr(xhr.requests[0]!, 200, { kind: 'image', attachment: imageRef.attachment })
    await act(async () => {
      const fn = reactProps(dropzone).onPaste as (e: unknown) => void
      fn({ preventDefault() {}, clipboardData: { files: [{ name: 'paste-b.png', size: 20, type: 'image/png' }] } })
    })
    expect(xhr.requests).toHaveLength(2)
    expect(container.querySelectorAll('[data-attachment-item]')).toHaveLength(2)
    await dropFiles(Array.from({ length: 19 }, (_, i) => `bulk-${i}.png`))
    expect(container.querySelectorAll('[data-attachment-item]')).toHaveLength(MAX_TASK_ATTACHMENTS)
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(DICTS.en['attachLimitReached'])
    expect(xhr.requests).toHaveLength(MAX_TASK_ATTACHMENTS)

    await act(async () => { root.render(<TaskAttachmentPicker localeId="en" disabled />) })
    const input = container.querySelector('input[data-attachment-input]')!
    await pickFiles(input, [{ name: 'ignored.png', size: 1, type: 'image/png' }])
    expect(xhr.requests).toHaveLength(MAX_TASK_ATTACHMENTS)
  })

  it('renders TaskAttachments markup with safe read URLs, inline video, downloads and empty case', () => {
    const task: Pick<TaskRecord, 'id' | 'attachments'> = { id: 't media/1', attachments: [imageRef, videoRef, noteRef] }
    const html = renderToStaticMarkup(<TaskAttachments task={task} localeId="zh" />)
    const imageUrl = '/plugins/dsh-task-manager/attachment?taskId=t%20media%2F1&amp;id=' + encodeURIComponent(imageRef.attachment.attachmentId)
    const videoUrl = '/plugins/dsh-task-manager/attachment?taskId=t%20media%2F1&amp;id=' + encodeURIComponent(videoRef.attachment.attachmentId)
    expect(html).toContain('data-task-attachments="t media/1"')
    expect(html).toContain('loading="lazy"')
    expect(html).toContain('src="' + imageUrl + '"')
    expect(html).toContain('alt="shot 01.png"')
    expect(html).toContain('data-attachment-kind="video"')
    expect(html).toContain('src="' + videoUrl + '"')
    expect(html).toContain('<video')
    expect(html).toContain('preload="metadata"')
    expect(html).toContain('data-large-video-hint')
    expect(html).toContain('data-attachment-kind="file"')
    expect(html).toContain('notes.txt')
    expect(html).toContain('download="clip.mp4"')
    expect(html).toContain('download="notes.txt"')
    expect(html).toContain('>下载</a>')
    expect(renderToStaticMarkup(<TaskAttachments task={{ id: 'empty' }} localeId="zh" />)).toBe('')
  })

  it('wires the picker into dispatch and create modals, blocking submit while uploading and posting refs', async () => {
    const env = installDomEnv(); cleanups.push(env.restore)
    const xhr = installXhrMock(); cleanups.push(xhr.restore)
    let currentTasks: TaskRecord[] = [makeTask({ id: 't-base', title: 'Base', updatedAt: 5 })]
    const contextInfo: ContextInfo = { defaultDirectory: '/home/sx/projects/MyAI', workspaces: [{ title: 'MyAI', path: '/home/sx/projects/MyAI' }] }
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {}
      if (url.endsWith('/state')) {
        const snap: StateSnapshot = { tasks: currentTasks, projects: [], console: { global: { sessionId: 'sess-glob-1', cwd: '/home/sx/projects/MyAI', preset: 'task-console-global', createdAt: 1, updatedAt: 1 }, projects: {} } }
        return jsonResp(snap)
      }
      if (url.endsWith('/context')) return jsonResp(contextInfo)
      if (url.endsWith('/dispatch')) return jsonResp({ managerSessionId: 'sess-glob-1', delivered: true })
      if (url.endsWith('/tasks')) {
        const created = makeTask({
          id: 't-att', title: String(body.title || 'New'), content: String(body.content), project: String(body.project),
          directory: String(body.project), runMode: 'cwd', needsReview: false, updatedAt: 9_999_000_000_000,
          attachments: body.attachments as TaskAttachment[],
        })
        currentTasks = [created, ...currentTasks]
        return jsonResp(created, 201)
      }
      return jsonResp({}, 404)
    })
    const g = globalThis as Record<string, unknown>
    g.fetch = fetchMock
    const container = env.doc.createElement('div')
    env.doc.body.appendChild(container)
    const root = createRoot(container as unknown as HTMLElement)
    cleanups.push(() => { act(() => { root.unmount() }) })
    await act(async () => { root.render(<TaskPanel localeId="zh" />) })
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 15)) })

    await clickNode(container.querySelector('input[data-dispatch-input]')!)
    await changeNode(container.querySelector('textarea[data-dispatch-modal-textarea]')!, '带图派发')
    const dispatchInput = container.querySelector('[data-dispatch-dialog] input[data-attachment-input]')!
    await pickFiles(dispatchInput, [{ name: 'shot 01.png', size: 12345, type: 'image/png' }])
    expect(xhr.requests).toHaveLength(1)
    const dispatchSubmit = container.querySelector('button[data-dispatch-modal-submit]') as unknown as { disabled: boolean }
    expect(dispatchSubmit.disabled).toBe(true)
    await respondXhr(xhr.requests[0]!, 200, { kind: 'image', attachment: imageRef.attachment })
    expect(dispatchSubmit.disabled).toBe(false)
    await submitForm(container.querySelector('form[data-dispatch-modal-form]')!)
    expect(container.querySelector('[data-dispatch-dialog]')).toBeNull()
    const dispatchCall = fetchMock.mock.calls.find((c) => c[0] === '/plugins/dsh-task-manager/dispatch')
    expect(JSON.parse(String((dispatchCall![1] as RequestInit).body))).toEqual({ text: '带图派发', attachments: [imageRef] })

    await clickNode(container.querySelector('button[data-new-task-trigger]')!)
    await changeNode(container.querySelector('textarea[data-create-content]')!, '视频附件任务')
    const createForm = container.querySelector('form[data-create-form]')!
    const createInput = createForm.querySelector('input[data-attachment-input]')!
    await pickFiles(createInput, [{ name: 'clip.mp4', size: 1024, type: 'video/mp4' }])
    expect(xhr.requests).toHaveLength(2)
    expect(xhr.requests[1]!.url).toBe('/plugins/dsh-task-manager/attachments/upload?name=clip.mp4&kind=file')
    const createSubmit = findSubmitButton(createForm) as unknown as { disabled: boolean }
    expect(createSubmit.disabled).toBe(true)
    await respondXhr(xhr.requests[1]!, 200, { kind: 'file', attachment: videoRef.attachment })
    expect(createSubmit.disabled).toBe(false)
    await submitForm(container.querySelector('form[data-create-form]')!)
    const tasksCall = fetchMock.mock.calls.find((c) => c[0] === '/plugins/dsh-task-manager/tasks')
    const tasksBody = JSON.parse(String((tasksCall![1] as RequestInit).body)) as Record<string, unknown>
    expect(tasksBody['content']).toBe('视频附件任务')
    expect(tasksBody['project']).toBe('/home/sx/projects/MyAI')
    expect(tasksBody['attachments']).toEqual([videoRef])
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 15)) })
    expect(container.querySelector('[data-task-attachments="t-att"]')).not.toBeNull()
  })

  it('shows attachments in task detail with image lightbox (Escape closes) plus video/file cards', async () => {
    const env = installDomEnv(); cleanups.push(env.restore)
    const g = globalThis as Record<string, unknown>
    g.fetch = vi.fn(async (url: string) => {
      if (url.endsWith('/state')) {
        const snap: StateSnapshot = {
          tasks: [makeTask({ id: 't-media', title: 'Media Task', attachments: [imageRef, videoRef, noteRef] })],
          projects: [],
          console: { global: { sessionId: 'sess-glob-1', cwd: '/home/sx/projects/MyAI', preset: 'task-console-global', createdAt: 1, updatedAt: 1 }, projects: {} },
        }
        return jsonResp(snap)
      }
      if (url.endsWith('/context')) return jsonResp({ defaultDirectory: '/home/sx/projects/MyAI', workspaces: [{ title: 'MyAI', path: '/home/sx/projects/MyAI' }] })
      return jsonResp({}, 404)
    })
    const container = env.doc.createElement('div')
    env.doc.body.appendChild(container)
    const root = createRoot(container as unknown as HTMLElement)
    cleanups.push(() => { act(() => { root.unmount() }) })
    await act(async () => { root.render(<TaskPanel localeId="zh" />) })
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 15)) })
    expect(container.querySelector('[data-task-attachments-count="3"]')).not.toBeNull()
    const section = container.querySelector('[data-task-attachments="t-media"]')!
    expect(section).not.toBeNull()
    const imageButton = section.querySelector('button[data-attachment-kind="image"]')!
    const imageUrl = '/plugins/dsh-task-manager/attachment?taskId=t-media&id=' + encodeURIComponent(imageRef.attachment.attachmentId)
    expect(attrOf(imageButton.querySelector('img')!, 'src')).toBe(imageUrl)
    await clickNode(imageButton)
    expect(container.querySelector('[data-image-lightbox]')).not.toBeNull()
    await act(async () => { env.doc.dispatchEvent({ type: 'keydown', key: 'Escape' }) })
    expect(container.querySelector('[data-image-lightbox]')).toBeNull()
    const video = section.querySelector('[data-attachment-kind="video"] video')!
    expect(attrOf(video, 'src')).toBe('/plugins/dsh-task-manager/attachment?taskId=t-media&id=' + encodeURIComponent(videoRef.attachment.attachmentId))
    expect(section.querySelectorAll('a[download]')).toHaveLength(2)
    expect(section.querySelector('[data-attachment-kind="file"]')?.textContent).toContain('notes.txt')
  })
})

describe('Task attachment picker edge cases & detail preview regressions', () => {
  it('maps image/network upload failures to localized retryable errors and handles malformed success payloads', async () => {
    const env = installDomEnv(); cleanups.push(env.restore)
    const xhr = installXhrMock(); cleanups.push(xhr.restore)
    const container = env.doc.createElement('div')
    env.doc.body.appendChild(container)
    const root = createRoot(container as unknown as HTMLElement)
    cleanups.push(() => { act(() => { root.unmount() }) })
    const seen: Array<{ attachments: TaskAttachment[]; uploading: boolean }> = []
    await act(async () => { root.render(<TaskAttachmentPicker localeId="zh" onChange={(s: { attachments: TaskAttachment[]; uploading: boolean }) => seen.push(s)} />) })
    const input = container.querySelector('input[data-attachment-input]')!
    await pickFiles(input, [
      { name: 'big.png', size: 100, type: 'image/png' },
      { name: 'wrong.png', size: 100, type: 'image/png' },
      { name: 'drop.png', size: 100, type: 'image/png' },
    ])
    expect(xhr.requests).toHaveLength(3)
    await respondXhr(xhr.requests[0]!, 413, { error: 'too large', code: 'IMAGE_TOO_LARGE' })
    await respondXhr(xhr.requests[1]!, 415, { error: 'bad type', code: 'UNSUPPORTED_IMAGE_TYPE' })
    await act(async () => { xhr.requests[2]!.onerror?.() })
    const errors = container.querySelectorAll('[data-attachment-error]').map((n) => n.textContent)
    expect(errors).toEqual([
      DICTS.zh['attachImageTooLarge'],
      DICTS.zh['attachUnsupportedImage'],
      DICTS.zh['attachFailed'],
    ])
    expect(container.querySelectorAll('[data-attachment-status="error"]')).toHaveLength(3)
    expect(container.querySelectorAll('button[data-attachment-retry]')).toHaveLength(3)
    expect(seen[seen.length - 1]).toEqual({ attachments: [], uploading: false })

    await clickNode(container.querySelector('button[data-attachment-retry="att-1"]')!)
    expect(xhr.requests).toHaveLength(4)
    await respondXhr(xhr.requests[3]!, 413, { error: 'batch too large', code: 'IMAGES_TOO_LARGE' })
    expect(container.querySelector('[data-attachment-item="att-1"] [data-attachment-error]')?.textContent).toBe(DICTS.zh['attachImageTooLarge'])

    await clickNode(container.querySelector('button[data-attachment-retry="att-2"]')!)
    expect(xhr.requests).toHaveLength(5)
    await respondXhr(xhr.requests[4]!, 200, { kind: 'image' })
    const malformed = container.querySelector('[data-attachment-item="att-2"]')!
    expect(malformed.querySelector('[data-attachment-error]')?.textContent).toBe('invalid upload response')
    expect(container.querySelectorAll('[data-attachment-status="error"]')).toHaveLength(3)
  })

  it('aborts in-flight uploads on remove and unmount while revoking previews and skipping late state updates', async () => {
    const env = installDomEnv(); cleanups.push(env.restore)
    const xhr = installXhrMock(); cleanups.push(xhr.restore)
    const urls = installPreviewUrlStub(); cleanups.push(urls.restore)
    const container = env.doc.createElement('div')
    env.doc.body.appendChild(container)
    const root = createRoot(container as unknown as HTMLElement)
    const seen: Array<{ attachments: TaskAttachment[]; uploading: boolean }> = []
    await act(async () => { root.render(<TaskAttachmentPicker localeId="zh" onChange={(s: { attachments: TaskAttachment[]; uploading: boolean }) => seen.push(s)} />) })
    const input = container.querySelector('input[data-attachment-input]')!
    await pickFiles(input, [
      { name: 'first.png', size: 10, type: 'image/png' },
      { name: 'second.png', size: 20, type: 'image/png' },
    ])
    expect(xhr.requests).toHaveLength(2)
    await clickNode(container.querySelector('[data-attachment-item="att-1"] button[data-attachment-remove]')!)
    expect(xhr.requests[0]!.aborted).toBe(true)
    expect(urls.revoked).toContain('blob:preview-1')
    expect(container.querySelectorAll('[data-attachment-item]')).toHaveLength(1)
    expect(seen[seen.length - 1]).toEqual({ attachments: [], uploading: true })
    await act(async () => { await Promise.resolve() })
    expect(container.querySelectorAll('[data-attachment-item]')).toHaveLength(1)

    await act(async () => { root.unmount() })
    expect(xhr.requests[1]!.aborted).toBe(true)
    expect(urls.revoked).toContain('blob:preview-2')
    const eventCount = seen.length
    await act(async () => { await Promise.resolve() })
    expect(seen.length).toBe(eventCount)
  })

  it('handles dropzone keyboard activation, drag state, and disabled guards', async () => {
    const env = installDomEnv(); cleanups.push(env.restore)
    const xhr = installXhrMock(); cleanups.push(xhr.restore)
    const container = env.doc.createElement('div')
    env.doc.body.appendChild(container)
    const root = createRoot(container as unknown as HTMLElement)
    cleanups.push(() => { act(() => { root.unmount() }) })
    await act(async () => { root.render(<TaskAttachmentPicker localeId="zh" />) })
    const input = container.querySelector('input[data-attachment-input]') as unknown as { click?: () => void }
    let clicks = 0
    input.click = () => { clicks += 1 }
    const dropzone = container.querySelector('[data-attachment-dropzone]')!
    await act(async () => { (reactProps(dropzone).onDragOver as (e: unknown) => void)({ preventDefault() {} }) })
    expect(attrOf(dropzone, 'class')).toContain('is-drag')
    await act(async () => { (reactProps(dropzone).onDragLeave as (e: unknown) => void)({}) })
    expect(attrOf(dropzone, 'class')).not.toContain('is-drag')
    await act(async () => { (reactProps(dropzone).onKeyDown as (e: unknown) => void)({ key: 'Enter', preventDefault() {} }) })
    expect(clicks).toBe(1)
    await act(async () => { (reactProps(dropzone).onKeyDown as (e: unknown) => void)({ key: ' ', preventDefault() {} }) })
    expect(clicks).toBe(2)
    await clickNode(dropzone)
    expect(clicks).toBe(3)

    await act(async () => { root.render(<TaskAttachmentPicker localeId="zh" disabled />) })
    const disabledDropzone = container.querySelector('[data-attachment-dropzone]')!
    const disabledInput = container.querySelector('input[data-attachment-input]') as unknown as { click?: () => void }
    let disabledClicks = 0
    disabledInput.click = () => { disabledClicks += 1 }
    expect(disabledDropzone.getAttribute('aria-disabled')).toBe('true')
    await clickNode(disabledDropzone)
    await act(async () => { (reactProps(disabledDropzone).onKeyDown as (e: unknown) => void)({ key: 'Enter', preventDefault() {} }) })
    expect(disabledClicks).toBe(0)
    await act(async () => {
      (reactProps(disabledDropzone).onDrop as (e: unknown) => void)({
        preventDefault() {},
        dataTransfer: { files: [{ name: 'ignored.png', size: 1, type: 'image/png' }] },
      })
    })
    expect(xhr.requests).toHaveLength(0)
  })

  it('shows the large-video hint only at or above 50 MiB and falls back to attachmentId when image has no name', () => {
    const makeVideo = (bytes: number, name: string): TaskAttachment => ({
      kind: 'file',
      attachment: { attachmentId: 'sha256:' + 'd'.repeat(64), name, bytes },
    })
    const smallHtml = renderToStaticMarkup(<TaskAttachments task={{ id: 't-v', attachments: [makeVideo(50 * 1024 * 1024 - 1, 'small.MP4')] }} localeId="en" />)
    expect(smallHtml).toContain('data-attachment-kind="video"')
    expect(smallHtml).not.toContain('data-large-video-hint')
    expect(smallHtml).toContain(DICTS.en['attachVideoPlaybackHint'])
    const edgeHtml = renderToStaticMarkup(<TaskAttachments task={{ id: 't-v', attachments: [makeVideo(50 * 1024 * 1024, 'exact.mp4')] }} localeId="en" />)
    expect(edgeHtml).toContain('data-large-video-hint')
    expect(edgeHtml).toContain(DICTS.en['attachLargeVideoHint'])
    const unnamed: TaskAttachment = {
      kind: 'image',
      attachment: { attachmentId: 'sha256:' + 'e'.repeat(64), mediaType: 'image/png', bytes: 9, width: 2, height: 2 },
    }
    const imageHtml = renderToStaticMarkup(<TaskAttachments task={{ id: 't-i', attachments: [unnamed] }} localeId="en" />)
    const displayName = 'sha256:' + 'e'.repeat(64)
    expect(imageHtml).toContain('alt="' + displayName + '"')
    expect(imageHtml).toContain('aria-label="View full image: ' + displayName + '"')
    expect(imageHtml).toContain('title="' + displayName + ' · 9 B (9 B)"')
    expect(imageHtml).toContain('data-attachment-kind="image"')
  })

  it('closes the image lightbox via close button and backdrop, ignoring clicks on the image itself', async () => {
    const env = installDomEnv(); cleanups.push(env.restore)
    const container = env.doc.createElement('div')
    env.doc.body.appendChild(container)
    const root = createRoot(container as unknown as HTMLElement)
    cleanups.push(() => { act(() => { root.unmount() }) })
    await act(async () => { root.render(<TaskAttachments task={{ id: 'task-lb', attachments: [imageRef] }} localeId="zh" />) })
    const imageButton = (): StubNode => container.querySelector('button[data-attachment-kind="image"]')!
    await clickNode(imageButton())
    let lightbox = container.querySelector('[data-image-lightbox]')!
    expect(lightbox.getAttribute('role')).toBe('dialog')
    expect(lightbox.getAttribute('aria-modal')).toBe('true')
    expect(lightbox.querySelector('img')!.getAttribute('src'))
      .toBe('/plugins/dsh-task-manager/attachment?taskId=task-lb&id=' + encodeURIComponent(imageRef.attachment.attachmentId))
    const img = lightbox.querySelector('img')!
    await act(async () => { (reactProps(lightbox).onClick as (e: unknown) => void)({ target: img, currentTarget: lightbox }) })
    expect(container.querySelector('[data-image-lightbox]')).not.toBeNull()
    await clickNode(container.querySelector('.dsh-taskm-lightbox-close')!)
    expect(container.querySelector('[data-image-lightbox]')).toBeNull()
    await clickNode(imageButton())
    lightbox = container.querySelector('[data-image-lightbox]')!
    await clickNode(lightbox)
    expect(container.querySelector('[data-image-lightbox]')).toBeNull()
  })

  it('keeps the create-task payload unchanged without attachments and blocks direct submit while a file is uploading', async () => {
    const env = installDomEnv(); cleanups.push(env.restore)
    const xhr = installXhrMock(); cleanups.push(xhr.restore)
    const g = globalThis as Record<string, unknown>
    const fetchMock = vi.fn(async (url: string, _init?: RequestInit) => {
      if (url.endsWith('/tasks')) return jsonResp(makeTask({ id: 't-new', title: 'New', content: 'Hello', project: '/home/sx/projects/MyAI' }), 201)
      return jsonResp({}, 404)
    })
    g.fetch = fetchMock
    const context: ContextInfo = { defaultDirectory: '/home/sx/projects/MyAI', workspaces: [{ title: 'MyAI', path: '/home/sx/projects/MyAI' }] }
    const created: TaskRecord[] = []
    const container = env.doc.createElement('div')
    env.doc.body.appendChild(container)
    const root = createRoot(container as unknown as HTMLElement)
    cleanups.push(() => { act(() => { root.unmount() }) })
    await act(async () => { root.render(<CreateTaskModal localeId="zh" context={context} onClose={() => {}} onCreated={(t) => created.push(t)} />) })
    await changeNode(container.querySelector('textarea[data-create-content]')!, 'Hello')
    const form = container.querySelector('form[data-create-form]')!
    await submitForm(form)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const body = JSON.parse(String((fetchMock.mock.calls[0]![1] as RequestInit).body)) as Record<string, unknown>
    expect(Object.prototype.hasOwnProperty.call(body, 'attachments')).toBe(false)
    expect(body['content']).toBe('Hello')
    expect(body['project']).toBe('/home/sx/projects/MyAI')
    expect(created).toHaveLength(1)

    const input = container.querySelector('input[data-attachment-input]')!
    await pickFiles(input, [{ name: 'slow.png', size: 10, type: 'image/png' }])
    expect((findSubmitButton(form) as unknown as { disabled: boolean }).disabled).toBe(true)
    await submitForm(form)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(DICTS.zh['attachUploadingBlocked'])
    await respondXhr(xhr.requests[0]!, 200, { kind: 'image', attachment: imageRef.attachment })
    expect((findSubmitButton(form) as unknown as { disabled: boolean }).disabled).toBe(false)
  })

  it('closes an open image lightbox when the user switches tasks and never resurrects a stale preview', async () => {
    const env = installDomEnv(); cleanups.push(env.restore)
    const g = globalThis as Record<string, unknown>
    const imageA: TaskAttachment = {
      kind: 'image',
      attachment: { attachmentId: 'sha256:' + '1'.repeat(64), mediaType: 'image/png', bytes: 10, width: 2, height: 2, name: 'a.png' },
    }
    const imageB: TaskAttachment = {
      kind: 'image',
      attachment: { attachmentId: 'sha256:' + '2'.repeat(64), mediaType: 'image/png', bytes: 20, width: 2, height: 2, name: 'b.png' },
    }
    g.fetch = vi.fn(async (url: string) => {
      if (url.endsWith('/state')) {
        const snap: StateSnapshot = {
          tasks: [
            makeTask({ id: 't-a', title: 'Task A', attachments: [imageA], updatedAt: 30 }),
            makeTask({ id: 't-b', title: 'Task B', attachments: [imageB], updatedAt: 20 }),
            makeTask({ id: 't-empty', title: 'Task Empty', updatedAt: 10 }),
          ],
          projects: [],
          console: { global: { sessionId: 'sess-glob-1', cwd: '/home/sx/projects/MyAI', preset: 'task-console-global', createdAt: 1, updatedAt: 1 }, projects: {} },
        }
        return jsonResp(snap)
      }
      if (url.endsWith('/context')) return jsonResp({ defaultDirectory: '/home/sx/projects/MyAI', workspaces: [{ title: 'MyAI', path: '/home/sx/projects/MyAI' }] })
      return jsonResp({}, 404)
    })
    const container = env.doc.createElement('div')
    env.doc.body.appendChild(container)
    const root = createRoot(container as unknown as HTMLElement)
    cleanups.push(() => { act(() => { root.unmount() }) })
    await act(async () => { root.render(<TaskPanel localeId="zh" />) })
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 15)) })
    const lightboxSrc = (): string => container.querySelector('[data-image-lightbox] img')?.getAttribute('src') ?? ''
    await clickNode(container.querySelector('button[data-task-id="t-a"]')!)
    await clickNode(container.querySelector('[data-task-attachments="t-a"] button[data-attachment-kind="image"]')!)
    expect(lightboxSrc()).toContain('taskId=t-a')
    await clickNode(container.querySelector('button[data-task-id="t-b"]')!)
    expect(container.querySelector('[data-task-attachments="t-b"]')).not.toBeNull()
    expect(lightboxSrc()).toBe('')
    await clickNode(container.querySelector('[data-task-attachments="t-b"] button[data-attachment-kind="image"]')!)
    expect(lightboxSrc()).toContain('taskId=t-b')
    await clickNode(container.querySelector('button[data-task-id="t-empty"]')!)
    expect(lightboxSrc()).toBe('')
    await clickNode(container.querySelector('button[data-task-id="t-a"]')!)
    expect(lightboxSrc()).toBe('')
  })
})

describe('Task attachment picker document-level paste', () => {
  it('pastes clipboard images while focus is outside the dropzone and ignores them when disabled', async () => {
    const env = installDomEnv(); cleanups.push(env.restore)
    const xhr = installXhrMock(); cleanups.push(xhr.restore)
    const container = env.doc.createElement('div')
    env.doc.body.appendChild(container)
    const root = createRoot(container as unknown as HTMLElement)
    cleanups.push(() => { act(() => { root.unmount() }) })
    await act(async () => { root.render(<TaskAttachmentPicker localeId="zh" />) })
    const textarea = env.doc.createElement('textarea')
    env.doc.body.appendChild(textarea)
    await act(async () => {
      textarea.dispatchEvent({
        type: 'paste',
        clipboardData: { files: [{ name: 'pasted.png', size: 32, type: 'image/png' }] },
      })
    })
    expect(xhr.requests).toHaveLength(1)
    expect(xhr.requests[0]!.url).toBe('/plugins/dsh-task-manager/attachments/upload?name=pasted.png&kind=image')
    await respondXhr(xhr.requests[0]!, 200, { kind: 'image', attachment: imageRef.attachment })

    await act(async () => { root.render(<TaskAttachmentPicker localeId="zh" disabled />) })
    await act(async () => {
      textarea.dispatchEvent({
        type: 'paste',
        clipboardData: { files: [{ name: 'ignored.png', size: 6, type: 'image/png' }] },
      })
    })
    expect(xhr.requests).toHaveLength(1)
  })
})

describe('Schema v3 unified 3-view UI, mode capsule, pending decisions & acceptance workbench', () => {
  it('renders master bar, cycles 3-state mode capsule, switches scoped reader font, resolves pending decisions, and runs 4-slot acceptance + worktree merge', async () => {
    const calls: Array<{ url: string; method: string; body?: unknown }> = []
    let curMode = {
      mode: 'auto_by_time',
      effectiveMode: 'manual',
      label: '自动时段(人工)',
      workStartHour: 8,
      workEndHour: 20,
      acceptanceSlots: [7, 11, 14, 19],
      autoTsEnabled: false,
      nextScheduleChangeHour: 20,
      nextAcceptanceSlot: 11,
      updatedAt: 100,
      updatedBy: 'system',
    }
    const baseState = {
      schemaVersion: 3,
      systemMode: curMode,
      pendingDecisions: [
        {
          id: 'pd-1',
          project: '/p/demo',
          taskId: 't-1',
          question: '缓存过期用 5 分钟还是 15 分钟？',
          purpose: '平衡接口新鲜度与命中率',
          recommendedDefault: '5 分钟',
          riskLevel: 'low',
          status: 'auto_applied',
          autoApplied: true,
          createdAt: 100,
        },
        { id: 'pd-2', project: '/p/demo', taskId: 't-1', question: '另一个问题？', purpose: '确认', recommendedDefault: 'B', riskLevel: 'low', status: 'pending', autoApplied: false, createdAt: 101 },
      ],
      acceptanceBatches: [],
      ownerSessions: [
        {
          project: '/p/demo',
          sessionId: 'owner-1',
          cwd: '/p/demo',
          rolloverCount: 1,
          contextTokens: 1000,
          inFlightSubagents: 0,
          updatedAt: 100,
        },
      ],
      tasks: [
        {
          id: 't-1',
          displayCode: 'TASK-001',
          requirementId: 'req-001',
          title: '实现三视图任务台',
          content: '详细说明',
          status: 'paused',
          workflowStage: 'paused',
          project: '/p/demo',
          directory: '/p/demo',
          runMode: 'cwd',
          pauseSource: 'engine',
          pauseReason: '需要确认安全门',
          stuckAlert: {
            id: 'stk-1',
            whyStuck: '缺少远端 API 凭据',
            problemPurpose: '拉取生产监控指标',
            decisionOptions: ['等待填入 Token', '降级使用本地模拟数据'],
            recommendedChoice: '等待填入 Token',
            createdAt: 100,
            resolved: false,
          },
          needsReview: false,
          acknowledged: false,
          autoRetries: 0,
          questions: [],
          createdAt: 100,
          updatedAt: 200,
        },
        {
          id: 't-wt',
          displayCode: 'TASK-002',
          requirementId: 'req-001',
          title: '并发隔离分支任务',
          content: 'worktree 开发',
          status: 'done',
          workflowStage: 'verified_unmerged',
          project: '/p/demo',
          directory: '/p/demo',
          runMode: 'worktree',
          worktreeBranch: 'task/demo2',
          verifiedUnmerged: true,
          needsReview: false,
          acknowledged: false,
          autoRetries: 0,
          questions: [],
          createdAt: 100,
          updatedAt: 200,
        },
      ],
      projects: [{ project: '/p/demo', total: 2, running: 0, waiting: 0, unreadDone: 1 }],
      console: { projects: {} },
      graphs: [],
      timeline: {},
      routing: { aiAutoSelect: true, escalationLadder: [] },
      availableModels: [],
      routingWarnings: [],
    }

    const savedFetch = globalThis.fetch
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const method = (init?.method ?? 'GET').toUpperCase()
      const parsedBody = init?.body ? JSON.parse(String(init.body)) : undefined
      calls.push({ url, method, body: parsedBody })
      if (url.endsWith('/state')) {
        return new Response(JSON.stringify({ ...baseState, systemMode: curMode }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (url.endsWith('/context')) {
        return new Response(JSON.stringify({ defaultDirectory: '/p/demo', workspaces: [] }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (url.endsWith('/mode') && method === 'POST') {
        curMode = { ...curMode, mode: 'locked_manual', effectiveMode: 'manual', label: '锁定人工' }
        return new Response(JSON.stringify(curMode), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (url.endsWith('/decisions') && method === 'POST') {
        return new Response(JSON.stringify({ ok: true, resolved: [], wokenProjects: ['/p/demo'] }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (url.endsWith('/worktree/merge-preview')) {
        return new Response(JSON.stringify({
          taskId: 't-wt', project: '/p/demo', branch: 'task/demo2', targetBranch: 'main',
          canMergeCleanly: true, conflicts: [], diffStat: ' 1 file changed, 10 insertions(+)', commits: ['abc feat'],
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (url.endsWith('/worktree/merge')) {
        return new Response(JSON.stringify({
          ok: true, taskId: 't-wt', branch: 'task/demo2', targetBranch: 'main',
          mergeCommit: 'deadbeef', worktreeRemoved: true, branchDeleted: true, message: '已合入并清理',
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (url.endsWith('/acceptance/batch')) {
        return new Response(JSON.stringify({ ok: true, batches: [] }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
    }) as typeof fetch

    const env = installDomEnv()
    cleanups.push(env.restore)
    try {
      const container = env.doc.createElement('div')
      env.doc.body.appendChild(container)
      const root = createRoot(container as unknown as HTMLElement)
      await act(async () => { root.render(<TaskPanel localeId="zh" />) })
      await act(async () => { await new Promise((r) => setTimeout(r, 20)) })

      // 1. Master bar + mode capsule + stuck alert + pause source banner + pending decisions table
      const capsule = container.querySelector('button[data-mode-capsule]')!
      expect(capsule).not.toBeNull()
      expect(container.querySelector('[data-pending-decisions-table]')).not.toBeNull()
      expect(container.querySelector('[data-stuck-alert]')).not.toBeNull()
      expect(container.querySelector('[data-pause-audit-banner]')).not.toBeNull()

      // Cycle mode via capsule click
      await clickNode(capsule)
      expect(calls.some((c) => c.url.endsWith('/mode') && (c.body as { action?: string })?.action === 'cycle')).toBe(true)

      // Whole task manager defaults to 20px; the font switch lives only inside the settings dialog.
      expect(container.querySelector('.dsh-taskm-root')!.getAttribute('data-reader-font')).toBe('20')
      expect(container.querySelector('.dsh-taskm-root [data-reader-font-control]')).toBeNull()
      await clickNode(container.querySelector('button[data-routing-trigger]')!)
      expect(container.querySelector('[data-routing-dialog] [data-reader-font-control]')).not.toBeNull()
      await clickNode(container.querySelector('[data-routing-dialog] button[data-reader-font-size="24"]')!)
      expect(container.querySelector('.dsh-taskm-root')!.getAttribute('data-reader-font')).toBe('24')
      await clickNode(container.querySelector('[data-routing-dialog] button[data-reader-font-size="28"]')!)
      expect(container.querySelector('.dsh-taskm-root')!.getAttribute('data-reader-font')).toBe('28')
      await clickNode(container.querySelector('[data-routing-dialog] button[aria-label]')!)

      // Submit only explicitly filled cards, leaving later questions open.
      expect(container.querySelector('button[data-decisions-confirm-all]')).toBeNull()
      const submit = container.querySelector('button[data-decisions-submit]')!
      expect(submit.disabled).toBe(true)
      await changeNode(container.querySelector('input[data-decision-input="pd-1"]')!, ' 15 分钟 ')
      await changeNode(container.querySelector('input[data-decision-input="pd-2"]')!, '   ')
      await clickNode(submit)
      expect(calls.find((c) => c.url.endsWith('/decisions') && c.method === 'POST')?.body).toEqual({ items: [{ id: 'pd-1', userAnswer: '15 分钟' }] })

      // 2. Switch to 3rd view: Acceptance & Worktree Merge Workbench
      await clickNode(container.querySelector('button[data-view-switch="acceptance"]')!)
      expect(container.querySelector('[data-acceptance-workbench]')).not.toBeNull()
      expect(container.querySelector('[data-worktree-merge-section]')).not.toBeNull()

      // Trigger batch acceptance
      await clickNode(container.querySelector('button[data-trigger-batch-acceptance]')!)
      expect(calls.some((c) => c.url.endsWith('/acceptance/batch'))).toBe(true)

      // Preview worktree merge conflicts & diff
      await clickNode(container.querySelector('button[data-wt-preview="t-wt"]')!)
      expect(container.querySelector('[data-wt-preview-result="t-wt"]')).not.toBeNull()

      // Human one-click merge & cleanup
      await clickNode(container.querySelector('button[data-wt-merge="t-wt"]')!)
      expect(calls.some((c) => c.url.endsWith('/worktree/merge'))).toBe(true)

      await act(async () => { root.unmount() })
    } finally {
      globalThis.fetch = savedFetch
    }
  })
})

describe('Structure review UI (t-ms-impl)', () => {
  const structureGraph = {
    project: '/p', updatedAt: 10,
    goals: [{ id: 'g1', title: '功能', dependsOn: [], finalized: true, paused: false, order: 1, createdAt: 1, updatedAt: 1 }],
    gates: [],
    lastStructureReview: {
      at: 1_700_000_000_000,
      summary: 'C1–C9 审视：拆分为 s1/s2，串行链变短',
      changedTaskIds: ['s1', 's2'],
      clearedReviewCount: 2,
    },
  }

  it('renders structure review button, active pending badge and last review summary', () => {
    const now = Date.now()
    const tasks: TaskRecord[] = [
      makeTask({ id: 'held-1', project: '/p', directory: '/p', structureReview: { pending: true, since: now - 1_000 } }),
      makeTask({ id: 'held-expired', project: '/p', directory: '/p', structureReview: { pending: true, since: now - 500_000 } }),
      makeTask({ id: 'other-proj', project: '/q', directory: '/q', structureReview: { pending: true, since: now - 1_000 } }),
    ]
    const html = renderToStaticMarkup(
      <ProjectGraphView
        project="/p"
        graph={structureGraph}
        tasks={tasks}
        timeline={{}}
        localeId="zh"
        onOpenSession={() => {}}
        onSelectTask={() => {}}
        onRefresh={() => {}}
        renderMarkdown={(t) => t}
      />,
    )
    expect(html).toContain('data-structure-review=""')
    expect(html).toContain('结构审视')
    expect(html).toContain('data-structure-review-pending="1"')
    expect(html).toContain('待审视 1')
    expect(html).toContain('data-structure-review-summary=""')
    expect(html).toContain('最近审视')
    expect(html).toContain('拆分为 s1/s2')
    expect(html).toContain('已放行 2')
  })

  it('sends structure-review graph action from the button and shows the notice', async () => {
    const env = installDomEnv(); cleanups.push(env.restore)
    const calls: Array<{ url: string; body: Record<string, unknown> }> = []
    const savedFetch = globalThis.fetch
    ;(globalThis as Record<string, unknown>).fetch = vi.fn(async (url: string, init?: RequestInit) => {
      const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {}
      calls.push({ url, body })
      if (url.endsWith('/graph/action')) return jsonResp({ ok: true, managerSessionId: 'sess-pm-1' })
      return jsonResp({}, 404)
    })
    try {
      const container = env.doc.createElement('div')
      env.doc.body.appendChild(container)
      const root = createRoot(container as unknown as HTMLElement)
      cleanups.push(() => { act(() => { root.unmount() }) })
      let refreshed = 0
      await act(async () => {
        root.render(
          <ProjectGraphView
            project="/p"
            graph={structureGraph}
            tasks={[]}
            timeline={{}}
            localeId="zh"
            onOpenSession={() => {}}
            onSelectTask={() => {}}
            onRefresh={() => { refreshed += 1 }}
            renderMarkdown={(t) => t}
          />,
        )
      })
      const btn = container.querySelector('[data-structure-review]')
      expect(btn).not.toBeNull()
      await clickNode(btn as StubNode)
      await act(async () => { await new Promise((r) => setTimeout(r, 10)) })
      expect(calls.some((c) => c.url.endsWith('/graph/action') && c.body.action === 'structure-review' && c.body.project === '/p')).toBe(true)
      expect(refreshed).toBeGreaterThan(0)
      expect(container.textContent).toContain('已发送结构审视请求给项目管理器')
    } finally {
      globalThis.fetch = savedFetch
    }
  })

  it('shows pending structure review light badge on held task cards', async () => {
    const env = installDomEnv(); cleanups.push(env.restore)
    const savedFetch = globalThis.fetch
    const heldTask = makeTask({ id: 't-held', title: 'Held Task', status: 'queued', structureReview: { pending: true, since: Date.now() } })
    ;(globalThis as Record<string, unknown>).fetch = vi.fn(async (url: string) => {
      if (url.endsWith('/state')) return jsonResp({ tasks: [heldTask], projects: [], console: { global: undefined, projects: {} } })
      if (url.endsWith('/context')) return jsonResp({ defaultDirectory: '/p', workspaces: [] })
      return jsonResp({}, 404)
    })
    try {
      const container = env.doc.createElement('div')
      env.doc.body.appendChild(container)
      const root = createRoot(container as unknown as HTMLElement)
      cleanups.push(() => { act(() => { root.unmount() }) })
      await act(async () => { root.render(<TaskPanel localeId="zh" onOpenSession={() => {}} />) })
      await act(async () => { await new Promise((r) => setTimeout(r, 20)) })
      expect(container.querySelector('[data-task-id="t-held"] [data-structure-review-pending="true"]')).not.toBeNull()
      expect(container.textContent).toContain('待结构审视')
    } finally {
      globalThis.fetch = savedFetch
    }
  })
})

describe('AlertCenter snooze feedback in TaskPanel', () => {
  it('snooze click immediately shows the snoozed badge, count change and disabled button in the task panel', async () => {
    const env = installDomEnv(); cleanups.push(env.restore)
    const now = Date.now()
    let alerts: Alert[] = [
      { key: 'question:t1:q1', kind: 'waiting_question', severity: 'attention', project: '/p', title: '非阻塞问题', detail: '确认颜色', firstSeenAt: 1, updatedAt: 2, active: true },
      { key: 'failed:t2:9', kind: 'failed', severity: 'urgent', project: '/p', title: '失败任务', detail: '执行失败', firstSeenAt: 1, updatedAt: 2, active: true },
    ]
    const snoozeBodies: Array<Record<string, unknown>> = []
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {}
      if (url.endsWith('/state')) return jsonResp({ tasks: [], projects: [], console: { projects: {} }, alerts, alertCounts: countActiveAlerts(alerts, Date.now()) })
      if (url.endsWith('/context')) return jsonResp({ defaultDirectory: '/p', workspaces: [] })
      if (url.endsWith('/alerts/snooze')) {
        snoozeBodies.push(body)
        const until = now + Number(body.minutes ?? 30) * 60_000
        alerts = alerts.map((a) => a.key === body.key ? { ...a, snoozedUntil: until } : a)
        return jsonResp({ ok: true, snoozed: true })
      }
      return jsonResp({}, 404)
    })
    ;(globalThis as Record<string, unknown>).fetch = fetchMock
    const container = env.doc.createElement('div')
    env.doc.body.appendChild(container)
    const root = createRoot(container as unknown as HTMLElement)
    cleanups.push(() => { act(() => { root.unmount() }) })
    await act(async () => { root.render(<TaskPanel localeId="zh" onOpenSession={() => {}} />) })
    await act(async () => { await new Promise((r) => setTimeout(r, 15)) })
    expect(container.querySelector('[data-alert-summary]')?.textContent).toContain('2 项待处理')
    expect(container.querySelector('[data-alert-key="question:t1:q1"]')?.getAttribute('data-alert-snoozed')).toBeNull()
    await clickNode(container.querySelector('[data-alert-snooze="question:t1:q1"]') as unknown as StubNode)
    await act(async () => { await new Promise((r) => setTimeout(r, 15)) })
    expect(snoozeBodies).toEqual([{ key: 'question:t1:q1', minutes: 30 }])
    const row = container.querySelector('[data-alert-key="question:t1:q1"]')!
    expect(row.getAttribute('data-alert-snoozed')).toBe('1')
    expect(row.textContent).toContain('已稍后，30 分钟后提醒')
    expect(row.querySelector('[data-alert-snooze="question:t1:q1"]')?.textContent).toBe('已推迟提醒')
    expect((row.querySelector('[data-alert-snooze="question:t1:q1"]') as unknown as StubNode).disabled).toBe(true)
    expect(container.querySelector('[data-alert-summary]')?.textContent).toContain('1 项待处理')
    expect(container.querySelector('[data-alert-counts]')?.getAttribute('data-alert-counts')).toBe('1/0/0')
  })
})

describe('Autonomous orchestration UI: auto decisions, needsAttention, override and gate review window', () => {
  it('renders needsAttention state, audit log, auto-answered override and safety-gate questions', async () => {
    const calls: Array<{ url: string; method: string; body?: unknown }> = []
    const autoQ = {
      id: 'q-auto', text: '用哪种缓存策略？', recommendation: '按推荐采用 LRU', at: 100,
      answer: { text: '按推荐采用 LRU', at: 200, source: 'recommendation' },
    }
    const overriddenQ = {
      id: 'q-ov', text: '输出目录？', recommendation: '默认 out', at: 110,
      answer: { text: '人工改的 dist', at: 210, source: 'user', overriddenFrom: 'recommendation' },
    }
    const safetyQ = { id: 'q-safety', text: '可以删掉生产库吗？', blocking: true, safety: 'irreversible', at: 120 }
    const baseTask = {
      id: 't-needs', displayCode: 'TASK-010', title: '自治编排改造', content: '改造任务台',
      status: 'running', project: '/p/demo', directory: '/p/demo', runMode: 'cwd',
      needsReview: false, acknowledged: false, autoRetries: 1,
      needsAttention: true, attentionReason: '重试预算耗尽', assumptions: ['按只读盘点推进'],
      riskNotes: ['未收敛测试意见'], retryBudgetUsed: 3, nextRetryAt: Date.now() + 120_000,
      escalationIndex: 2, modelHistory: [{ model: 'a/one', reason: '首次执行', at: 1 }, { model: 'b/two', reason: '失败升级', at: 2 }],
      questions: [autoQ, overriddenQ, safetyQ],
      createdAt: 100, updatedAt: 300,
    }
    const otherTask = { ...baseTask, id: 't-other', displayCode: 'TASK-011', needsAttention: false, questions: [], updatedAt: 100 }
    const baseState = {
      schemaVersion: 3,
      tasks: [baseTask, otherTask],
      projects: [], console: { projects: {} }, graphs: [], timeline: {},
      decisionsAudit: [
        { id: 'd1', at: 250, project: '/p/demo', taskId: 't-needs', action: 'question-auto-answer', source: 'auto', safetyLevel: 'l0_safe', detail: '自动按推荐答复', actor: 'system' },
      ],
    }
    const savedFetch = globalThis.fetch
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const method = (init?.method ?? 'GET').toUpperCase()
      const parsedBody = init?.body ? JSON.parse(String(init.body)) : undefined
      calls.push({ url, method, body: parsedBody })
      if (url.endsWith('/state')) return new Response(JSON.stringify(baseState), { status: 200, headers: { 'content-type': 'application/json' } })
      if (url.endsWith('/context')) return new Response(JSON.stringify({ defaultDirectory: '/p/demo', workspaces: [] }), { status: 200, headers: { 'content-type': 'application/json' } })
      if (url.endsWith('/answer') && method === 'POST') {
        return new Response(JSON.stringify({ task: { ...baseTask, questions: [{ ...autoQ, answer: { text: '我更正的决定', at: 300, source: 'user', overriddenFrom: 'recommendation' } }] } }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
    }) as typeof fetch
    const env = installDomEnv()
    cleanups.push(env.restore)
    try {
      const container = env.doc.createElement('div')
      env.doc.body.appendChild(container)
      const root = createRoot(container as unknown as HTMLElement)
      await act(async () => { root.render(<TaskPanel localeId="zh" />) })
      await act(async () => { await new Promise((r) => setTimeout(r, 15)) })

      expect(container.querySelector('[data-needs-attention-banner]')?.textContent).toContain('重试预算耗尽')
      expect(container.querySelector('[data-risk-notes]')?.textContent).toContain('未收敛测试意见')
      expect(container.querySelector('[data-assumptions]')?.textContent).toContain('按只读盘点推进')
      expect(container.querySelector('[data-retry-budget="3"]')).not.toBeNull()
      expect(container.querySelector('[data-escalation-index="2"]')).not.toBeNull()
      expect(container.querySelector('[data-next-retry-at]')).not.toBeNull()
      expect(container.querySelector('[data-audit-row="d1"]')?.textContent).toContain('自动按推荐答复')

      expect(container.querySelector('[data-question-id="q-auto"] [data-answer-source-pill="recommendation"]')?.textContent).toContain('自动：按推荐')
      expect(container.querySelector('[data-question-id="q-ov"] [data-overridden-from="recommendation"]')).not.toBeNull()
      expect(container.querySelector('[data-override-toggle="q-ov"]')).toBeNull()
      expect(container.querySelector('[data-question-id="q-safety"] [data-safety-gate="irreversible"]')).not.toBeNull()
      expect(container.querySelector('[data-question-id="q-safety"] [data-awaiting-human="true"]')).not.toBeNull()
      expect(container.querySelector('input[data-reply-input="q-safety"]')).not.toBeNull()

      const attTab = container.querySelector('button[data-filter-tab="needsAttention"]')!
      expect(attTab.textContent).toContain('需关注')
      expect(attTab.textContent).toContain('1')
      await clickNode(attTab)
      expect(container.querySelectorAll('button[data-task-id]').map((el) => el.getAttribute('data-task-id'))).toEqual(['t-needs'])

      await clickNode(container.querySelector('button[data-override-toggle="q-auto"]')!)
      const overrideInput = container.querySelector('input[data-override-input="q-auto"]')
      expect(overrideInput).not.toBeNull()
      await changeNode(overrideInput!, '我更正的决定')
      await clickNode(container.querySelector('button[data-override-submit="q-auto"]')!)
      const answerCall = calls.find((c) => c.url.endsWith('/answer') && c.method === 'POST')
      expect(answerCall?.body).toEqual({ taskId: 't-needs', questionId: 'q-auto', text: '我更正的决定' })

      await act(async () => { root.unmount() })
    } finally {
      globalThis.fetch = savedFetch
    }
  })

  it('shows auto-accepted, safety-sensitive and review-window badges on acceptance gates', async () => {
    const now = Date.now()
    const mkTask = (id: string, goalId: string, acknowledged: boolean, updatedAt: number) => ({
      id, displayCode: id.toUpperCase(), title: id + ' 任务', content: 'x', status: 'done',
      project: '/p/demo', directory: '/p/demo', runMode: 'cwd', goalId,
      needsReview: false, acknowledged, autoRetries: 0, questions: [], createdAt: 1, updatedAt,
    })
    const graph = {
      project: '/p/demo', updatedAt: now,
      goals: [
        { id: 'g1', title: '目标一', dependsOn: [], finalized: true, paused: false, order: 1, createdAt: 1, updatedAt: 1 },
        { id: 'g2', title: '目标二', dependsOn: [], finalized: true, paused: false, order: 2, createdAt: 1, updatedAt: 1 },
      ],
      gates: [
        {
          id: 'gate-auto', title: '自动验收圈', goalIds: ['g1', 'g2'], blocking: true,
          decisions: { g1: { verdict: 'accepted', at: now - 1000, source: 'auto', note: 'AI 验收通过自动接受' } },
          order: 1, acceptanceState: 'ready-for-human', reviewWindowUntil: now + 5 * 60_000,
          safetySensitive: true, autoAccept: true, riskNotes: ['外环熔断风险放行'], createdAt: 1, updatedAt: 1,
        },
      ],
    }
    const baseState = {
      schemaVersion: 3,
      tasks: [mkTask('t1', 'g1', true, 300), mkTask('t2', 'g2', false, 200)],
      projects: [], console: { projects: {} }, graphs: [graph], timeline: {},
    }
    const savedFetch = globalThis.fetch
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.endsWith('/state')) return new Response(JSON.stringify(baseState), { status: 200, headers: { 'content-type': 'application/json' } })
      if (url.endsWith('/context')) return new Response(JSON.stringify({ defaultDirectory: '/p/demo', workspaces: [] }), { status: 200, headers: { 'content-type': 'application/json' } })
      return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
    }) as typeof fetch
    const env = installDomEnv()
    cleanups.push(env.restore)
    try {
      const container = env.doc.createElement('div')
      env.doc.body.appendChild(container)
      const root = createRoot(container as unknown as HTMLElement)
      await act(async () => { root.render(<TaskPanel localeId="zh" />) })
      await act(async () => { await new Promise((r) => setTimeout(r, 15)) })

      expect(container.querySelector('[data-task-gate-auto-accepted="g1"]')).not.toBeNull()
      expect(container.querySelector('[data-task-gate-safety-sensitive="true"]')).not.toBeNull()
      expect(container.querySelector('[data-task-gate-review-window=""]')?.textContent).toContain('复议窗口剩余')
      expect(container.querySelector('[data-task-gate-risk-notes=""]')?.textContent).toContain('外环熔断风险放行')

      await clickNode(container.querySelector('button[data-filter-tab="awaitingAcceptance"]')!)
      expect(container.querySelector('[data-acceptance-panel="gate-auto"]')).not.toBeNull()
      expect(container.querySelector('[data-acceptance-gate="gate-auto"]')).not.toBeNull()
      expect(container.querySelector('[data-gate-auto-accepted="g1"]')).not.toBeNull()
      expect(container.querySelector('[data-gate-safety-sensitive="true"]')).not.toBeNull()
      expect(container.querySelector('[data-gate-review-window=""]')?.textContent).toContain('复议窗口剩余')
      expect(container.querySelector('[data-gate-risk-notes=""]')?.textContent).toContain('外环熔断风险放行')

      await act(async () => { root.unmount() })
    } finally {
      globalThis.fetch = savedFetch
    }
  })

  it('merges core GET /decisions audit entries into the GUI and shows autonomy level badge', async () => {
    const task = {
      id: 't-core', displayCode: 'TASK-CORE', title: '核心审计任务', content: 'x', status: 'done',
      project: '/p/demo', directory: '/p/demo', runMode: 'cwd',
      needsReview: false, acknowledged: true, autoRetries: 0, questions: [], createdAt: 1, updatedAt: 2,
    }
    const baseState = {
      schemaVersion: 3,
      tasks: [task], projects: [], console: { projects: {} }, graphs: [], timeline: {},
      routing: { aiAutoSelect: true, escalationLadder: [], autonomy: { level: 'l1' } },
      decisionsAudit: [],
    }
    const savedFetch = globalThis.fetch
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const method = (init?.method ?? 'GET').toUpperCase()
      if (url.endsWith('/state')) return new Response(JSON.stringify(baseState), { status: 200, headers: { 'content-type': 'application/json' } })
      if (url.endsWith('/context')) return new Response(JSON.stringify({ defaultDirectory: '/p/demo', workspaces: [] }), { status: 200, headers: { 'content-type': 'application/json' } })
      if (url.endsWith('/decisions') && method === 'GET') {
        return new Response(JSON.stringify({
          pendingDecisions: [],
          decisions: [{
            id: 'd-core', at: Date.now(), project: '/p/demo', taskId: 't-core', gateId: 'gate-auto-accept',
            action: 'acceptance-auto-accept', source: 'auto', detail: '核心自动决策审计（GET /decisions）',
          }],
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
    }) as typeof fetch
    const env = installDomEnv()
    cleanups.push(env.restore)
    try {
      const container = env.doc.createElement('div')
      env.doc.body.appendChild(container)
      const root = createRoot(container as unknown as HTMLElement)
      await act(async () => { root.render(<TaskPanel localeId="zh" />) })
      await act(async () => { await new Promise((r) => setTimeout(r, 15)) })

      expect(container.querySelector('[data-autonomy-badge]')?.textContent).toContain('自治 L1')
      expect(container.querySelector('[data-audit-row="d-core"]')?.textContent).toContain('核心自动决策审计（GET /decisions）')

      await act(async () => { root.unmount() })
    } finally {
      globalThis.fetch = savedFetch
    }
  })

  it('renders the batch-accepted task manual guide in the human checklist (launch + how-to-test)', () => {
    const task: TaskRecord = {
      id: 't-guide', displayCode: 'TASK-G', title: '设置页保存', content: 'x', status: 'done', phase: 'done',
      workflowStage: 'waiting_human_acceptance', project: '/p/demo', directory: '/p/demo', runMode: 'cwd',
      needsReview: false, acknowledged: false, autoRetries: 0, questions: [], createdAt: 1, updatedAt: 2,
      manualGuide: {
        launch: ['xdg-open http://127.0.0.1:5199'],
        deviceNotes: '',
        features: [{ name: '设置页保存', howToTest: '点开设置页，改一项后点保存', expected: '右上角提示「保存成功」' }],
        readingList: [{ title: '改动说明', location: 'docs/guide.md', focus: '核对保存按钮绑定' }],
        passCriteria: ['点保存后右上角出现「保存成功」提示'],
        changedFiles: 'src/settings.tsx', notDone: '无', updatedAt: 3,
      },
    }
    const html = renderToStaticMarkup(
      <AcceptanceWorkbenchView
        localeId="zh"
        tasks={[task]}
        batches={[]}
        projectFilter=""
        onRefresh={() => {}}
        onOpenSession={() => {}}
        onSelectTask={() => {}}
        onNotice={() => {}}
      />,
    )
    expect(html).toContain('data-task-manual-guide="t-guide"')
    expect(html).toContain('xdg-open http://127.0.0.1:5199')
    expect(html).toContain('点开设置页，改一项后点保存')
    expect(html).toContain('右上角提示「保存成功」')
  })
})
