/**
 * dsh-task-manager — thin host bundle entry (v0.8.0).
 *
 * Zero business logic in TypeScript: leases the Rust core, publishes
 * `taskManager`, forwards HTTP routes (512 KiB limit, sanitized errors),
 * drives the 60s POST /reconcile timer, and wires DSH interrupted-session
 * resume hooks (`session/event` + `appReady` serial cold-resume sweep).
 */
import { randomUUID } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { setTimeout as sleep } from 'node:timers/promises'
import type { Context } from '@deepseek-ai/cordis'
import { CoreError, leaseCore, type CoreCaller } from './core.ts'
import {
  ATTACHMENT_READ_PATH,
  ATTACHMENT_UPLOAD_PATH,
  createAttachmentReadHandler,
  createAttachmentUploadHandler,
} from './attachments.ts'
import { createHostBridge, hostServicesFromContext } from './host-bridge.ts'
import { createTaskManagerProxy, TASK_MANAGER_SERVICE } from './service.ts'

export const name = 'dsh-task-manager'

/** Plugin configuration. */
export interface Config {
  stateDir?: string
  resumeEnabled?: boolean
  resumeDelayMs?: number
  resumePrompt?: string
}

/** Maximum HTTP request body size buffered before forwarding `bodyTooLarge: true` (512 KiB). */
export const MAX_BODY_BYTES = 512 * 1024

/** Reconcile watchdog cadence (60s). */
export const RECONCILE_INTERVAL_MS = 60_000

/** Default serial spacing between resumed interrupted sessions (ms). */
export const DEFAULT_RESUME_DELAY_MS = 2_000

/** Default model-visible follow-up delivered when resuming an interrupted session. */
export const DEFAULT_RESUME_PROMPT = 'The Harness stopped while this turn was running and the process has restarted. The interrupted turn is closed; a tool call whose result was never recorded is reported as unknown. Continue the work from where it stopped. Re-check the external state of anything that may have been half-done instead of repeating a finished step.'

interface HttpReply {
  status: number
  headers?: Array<[string, string]> | Record<string, string>
  contentType?: string
  body: string
}

interface AppReadySlice {
  onReady(listener: () => void): () => void
}

interface LoaderSlice {
  await(): Promise<unknown>
}

interface PersistenceSlice {
  list(): Promise<readonly { readonly header: ResumeHeader }[]>
}

interface ResumeHeader {
  readonly id: string
  readonly origin?: string
  readonly parentSession?: string
}

interface ResumeTarget {
  followup(message: unknown): void
  readonly status?: string
}

interface SessionControllerSlice {
  resolveAgent(sessionId: string): Promise<{ agent?: ResumeTarget; error?: unknown }>
}

interface SubagentsSlice {
  prompt(
    request: {
      requestId: string
      childSessionId: string
      delivery: 'queue'
      content: Array<{ type: 'text'; text: string }>
    },
    signal: AbortSignal,
  ): Promise<unknown>
}

interface WorkspaceSlice {
  readonly archivedSessionIds?: readonly string[]
}

interface GoalsSlice {
  get(agent: ResumeTarget): { readonly phase?: string } | undefined
}

interface AgentsSlice {
  get?(sessionId: string): { readonly status?: string } | undefined
  list?(): Iterable<{ readonly id: string; readonly status?: string }>
}

interface SessionEventPayload {
  readonly type: string
  readonly data?: {
    readonly reason?: unknown
    readonly message?: { readonly content?: unknown }
  }
}

const MAX_CAPTURED_REPLY_CHARS = 12_000
const MAX_TRACKED_REPLY_SESSIONS = 256

/** Extract visible text blocks from a DSH `assistant/message` content array (skipping reasoning/tool blocks). */
function extractAssistantReplyText(content: unknown): string | undefined {
  if (typeof content === 'string') {
    const trimmed = content.trim()
    return trimmed ? trimmed.slice(0, MAX_CAPTURED_REPLY_CHARS) : undefined
  }
  if (!Array.isArray(content)) return undefined
  const parts: string[] = []
  for (const block of content) {
    if (typeof block === 'object' && block !== null && (block as { type?: unknown }).type === 'text') {
      const text = (block as { text?: unknown }).text
      if (typeof text === 'string' && text.trim() !== '') parts.push(text.trim())
    }
  }
  const joined = parts.join('\n\n').trim()
  return joined ? joined.slice(0, MAX_CAPTURED_REPLY_CHARS) : undefined
}

interface SessionLike {
  readonly id: string
  readonly header?: { readonly origin?: string }
}

interface ResumeSelection {
  readonly resume: string[]
  readonly drop: string[]
  readonly live: string[]
}

const UNAVAILABLE_CORE_CODES = new Set([
  'CORE_MISSING',
  'CORE_DISPOSED',
  'CORE_SPAWN_FAILED',
  'CORE_EXITED',
  'CORE_EOF',
  'CORE_UNAVAILABLE',
  'CORE_STDIN_ERROR',
  'CORE_TIMEOUT',
])

function renderThrown(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function logInfo(ctx: Context, msg: string): void {
  ;(ctx as { logger?: { info?(m: string): void } }).logger?.info?.(msg)
}

function logWarn(ctx: Context, msg: string): void {
  ;(ctx as { logger?: { warn?(m: string): void } }).logger?.warn?.(msg)
}

function logError(ctx: Context, msg: string): void {
  const logger = (ctx as { logger?: { error?(m: string): void } }).logger
  if (typeof logger?.error === 'function') logger.error(msg)
  else process.stderr.write(`${msg}\n`)
}

function writeJson(res: ServerResponse, status: number, payload: Record<string, unknown>): void {
  if (res.headersSent || res.writableEnded) return
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(JSON.stringify(payload))
}

async function readRawBody(req: IncomingMessage): Promise<{ body: string; bodyTooLarge: boolean }> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8')
    total += buf.byteLength
    if (total > MAX_BODY_BYTES) return { body: '', bodyTooLarge: true }
    chunks.push(buf)
  }
  return { body: Buffer.concat(chunks, total).toString('utf8'), bodyTooLarge: false }
}

function isUnavailableCoreError(error: unknown): boolean {
  if (error instanceof CoreError && UNAVAILABLE_CORE_CODES.has(error.code)) return true
  const code = (error as { code?: unknown } | null)?.code
  if (typeof code === 'string' && UNAVAILABLE_CORE_CODES.has(code)) return true
  const msg = renderThrown(error).toLowerCase()
  return msg.includes('disposed') || msg.includes('unavailable') || msg.includes('closed')
}

/** Build the HTTP route forwarder: enforces 512 KiB limit and sanitizes core failures. */
export function forwarder(core: CoreCaller, onError?: (detail: string) => void) {
  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const url = new URL(req.url ?? '/', 'http://dsh.invalid')
    let body = ''
    let bodyTooLarge = false
    try {
      const raw = await readRawBody(req)
      body = raw.body
      bodyTooLarge = raw.bodyTooLarge
    } catch {
      writeJson(res, 400, { error: 'failed to read request body', code: 'INVALID_INPUT' })
      return
    }
    const rawCt = req.headers['content-type']
    const contentType = Array.isArray(rawCt) ? rawCt[0] : rawCt
    try {
      const answer = await core.call<HttpReply>('http.handle', {
        method: req.method ?? 'GET',
        path: url.pathname,
        query: url.search.startsWith('?') ? url.search.slice(1) : url.search,
        body,
        ...(contentType === undefined ? {} : { contentType }),
        bodyTooLarge,
      })
      if (res.headersSent || res.writableEnded) return
      const headers: Record<string, string> = { 'cache-control': 'no-store' }
      if (typeof answer.contentType === 'string' && answer.contentType !== '') {
        headers['content-type'] = answer.contentType
      }
      if (Array.isArray(answer.headers)) {
        for (const [k, v] of answer.headers) headers[k.toLowerCase()] = v
      } else if (answer.headers !== undefined && typeof answer.headers === 'object') {
        for (const [k, v] of Object.entries(answer.headers)) headers[k.toLowerCase()] = v
      }
      if (!('content-type' in headers)) {
        headers['content-type'] = 'application/json; charset=utf-8'
      }
      res.writeHead(answer.status, headers)
      res.end(answer.body)
    } catch (error) {
      const detail = `dsh-task-manager: http.handle failed: ${renderThrown(error)}`
      if (onError !== undefined) onError(detail)
      else process.stderr.write(`${detail}\n`)
      if (isUnavailableCoreError(error)) {
        writeJson(res, 503, { error: 'task manager core unavailable', code: 'CORE_UNAVAILABLE' })
      } else {
        writeJson(res, 500, { error: 'task manager core failed', code: 'INTERNAL' })
      }
    }
  }
}

function resumeMessage(prompt: string): unknown {
  return Object.freeze({
    id: randomUUID(),
    role: 'user' as const,
    content: [{ type: 'text' as const, text: prompt }],
    source: { kind: 'task-manager' },
  })
}

function extractErrorFields(error: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  if (typeof error === 'object' && error !== null) {
    const rec = error as { code?: unknown; name?: unknown; message?: unknown }
    if (typeof rec.code === 'string') out['code'] = rec.code
    if (typeof rec.name === 'string') out['name'] = rec.name
    if (typeof rec.message === 'string') out['message'] = rec.message
  } else if (error !== undefined) {
    out['message'] = String(error)
  }
  return out
}

async function dropRow(ctx: Context, core: CoreCaller, sessionId: string): Promise<void> {
  try {
    await core.call('resume.drop', { sessionId })
  } catch (error) {
    logWarn(ctx, `dsh-task-manager: could not retire session "${sessionId}": ${renderThrown(error)}`)
  }
}

async function classifyResolveError(ctx: Context, core: CoreCaller, id: string, error: unknown, signal: AbortSignal): Promise<'held' | 'other' | 'abort'> {
  if (signal.aborted) return 'abort'
  try {
    const res = await core.call<{ writerHeld?: boolean }>('resume.classify_error', extractErrorFields(error))
    if (signal.aborted) return 'abort'
    return res.writerHeld === true ? 'held' : 'other'
  } catch (checkError) {
    if (!signal.aborted) {
      logWarn(ctx, `dsh-task-manager: could not classify error for "${id}"; keeping row: ${renderThrown(checkError)}`)
    }
    return 'abort'
  }
}

async function checkLiveNeedsResume(ctx: Context, core: CoreCaller, id: string, status: string | undefined, signal: AbortSignal): Promise<'resume' | 'running' | 'abort'> {
  if (signal.aborted) return 'abort'
  try {
    const res = await core.call<{ needsResume?: boolean }>('resume.check_live', status !== undefined ? { status } : {})
    if (signal.aborted) return 'abort'
    return res.needsResume === true ? 'resume' : 'running'
  } catch (error) {
    if (!signal.aborted) {
      logWarn(ctx, `dsh-task-manager: could not check agent status for "${id}"; keeping row: ${renderThrown(error)}`)
    }
    return 'abort'
  }
}

/** Cold-resume one interrupted session; preserves row on running agent, abort, or writer-held lock. */
export async function resumeOne(
  ctx: Context,
  core: CoreCaller,
  controller: SessionControllerSlice,
  id: string,
  prompt: string,
  signal: AbortSignal,
): Promise<void> {
  const preLive = (ctx.get('agents') as AgentsSlice | undefined)?.get?.(id)
  if (preLive !== undefined) {
    const preDecision = await checkLiveNeedsResume(ctx, core, id, preLive.status, signal)
    if (preDecision === 'abort') return
    if (preDecision === 'running') {
      logInfo(ctx, `dsh-task-manager: session "${id}" already has a running agent; leaving it alone`)
      return
    }
  }
  if (signal.aborted) return

  let resolved: { agent?: ResumeTarget; error?: unknown }
  try {
    resolved = await controller.resolveAgent(id)
  } catch (error) {
    const kind = await classifyResolveError(ctx, core, id, error, signal)
    if (kind === 'abort') return
    if (kind === 'held') {
      logWarn(ctx, `dsh-task-manager: session "${id}" is held by another writer; keeping row`)
      return
    }
    logWarn(ctx, `dsh-task-manager: session "${id}" failed to resume: ${renderThrown(error)}`)
    await dropRow(ctx, core, id)
    return
  }
  if (signal.aborted) return

  if (resolved.error !== undefined || resolved.agent === undefined) {
    const kind = await classifyResolveError(ctx, core, id, resolved.error, signal)
    if (kind === 'abort') return
    if (kind === 'held') {
      logWarn(ctx, `dsh-task-manager: session "${id}" is held by another writer; keeping row`)
      return
    }
    logWarn(ctx, `dsh-task-manager: could not resume session "${id}": ${renderThrown(resolved.error ?? 'no agent')}`)
    await dropRow(ctx, core, id)
    return
  }

  const agent = resolved.agent
  const liveDecision = await checkLiveNeedsResume(ctx, core, id, agent.status, signal)
  if (liveDecision === 'abort') return
  if (liveDecision === 'running') {
    logInfo(ctx, `dsh-task-manager: session "${id}" already has a running agent; leaving it alone`)
    return
  }

  const goals = ctx.get('goals') as GoalsSlice | undefined
  let phase: string | undefined
  try {
    phase = goals?.get(agent)?.phase
  } catch (error) {
    // Unreadable goal is not permission to spend another model turn.
    logWarn(ctx, `dsh-task-manager: could not read goal for "${id}": ${renderThrown(error)}`)
    await dropRow(ctx, core, id)
    return
  }

  let blocks: boolean
  try {
    const res = await core.call<{ blocks?: boolean }>('resume.check_goal', phase !== undefined ? { phase } : {})
    blocks = res.blocks === true
  } catch (error) {
    if (!signal.aborted) {
      logWarn(ctx, `dsh-task-manager: could not check goal phase for "${id}"; keeping row: ${renderThrown(error)}`)
    }
    return
  }
  if (signal.aborted) return
  if (blocks) {
    logInfo(ctx, `dsh-task-manager: session "${id}" has a ${phase ?? "blocking"} goal; leaving it stopped`)
    await dropRow(ctx, core, id)
    return
  }

  // Drop before followup() so the new turn/start event re-records cleanly.
  await dropRow(ctx, core, id)
  if (signal.aborted) {
    // Teardown aborted between drop and delivery: restore the tracked row.
    await core.call('resume.event', { sessionId: id, eventType: 'turn/start' }).catch(() => undefined)
    return
  }
  try {
    agent.followup(resumeMessage(prompt))
    logInfo(ctx, `dsh-task-manager: resumed interrupted session "${id}"`)
  } catch (error) {
    logWarn(ctx, `dsh-task-manager: session "${id}" failed to deliver follow-up: ${renderThrown(error)}`)
  }
}

/** Topmost stored ancestor of `id` through `parentSession` edges (cycle-guarded). */
function rootSessionId(id: string, byId: Map<string, ResumeHeader>): string {
  let current = id
  for (let step = 0; step < 64; step += 1) {
    const parent = byId.get(current)?.parentSession
    if (parent === undefined || !byId.has(parent)) break
    current = parent
  }
  return current
}

/** Resume one interrupted subagent child through its live tree root. */
export async function resumeSubagent(
  ctx: Context,
  core: CoreCaller,
  controller: SessionControllerSlice,
  id: string,
  rootId: string,
  prompt: string,
  signal: AbortSignal,
): Promise<void> {
  const preLive = (ctx.get('agents') as AgentsSlice | undefined)?.get?.(id)
  if (preLive !== undefined) {
    const preDecision = await checkLiveNeedsResume(ctx, core, id, preLive.status, signal)
    if (preDecision === 'abort') return
    if (preDecision === 'running') {
      logInfo(ctx, `dsh-task-manager: subagent "${id}" already has a running agent; leaving it alone`)
      return
    }
  }
  if (signal.aborted) return

  let root = (ctx.get('agents') as AgentsSlice | undefined)?.get?.(rootId) as ResumeTarget | undefined
  if (root === undefined) {
    let resolved: { agent?: ResumeTarget; error?: unknown }
    try {
      resolved = await controller.resolveAgent(rootId)
    } catch (error) {
      const kind = await classifyResolveError(ctx, core, rootId, error, signal)
      if (kind === 'abort') return
      if (kind === 'held') {
        logWarn(ctx, `dsh-task-manager: root session "${rootId}" is held by another writer; keeping row`)
        return
      }
      logWarn(ctx, `dsh-task-manager: root session "${rootId}" failed to resume: ${renderThrown(error)}`)
      await dropRow(ctx, core, id)
      return
    }
    if (signal.aborted) return
    if (resolved.error !== undefined || resolved.agent === undefined) {
      const kind = await classifyResolveError(ctx, core, rootId, resolved.error, signal)
      if (kind === 'abort') return
      if (kind === 'held') {
        logWarn(ctx, `dsh-task-manager: root session "${rootId}" is held by another writer; keeping row`)
        return
      }
      logWarn(ctx, `dsh-task-manager: root session "${rootId}" could not be resumed: ${renderThrown(resolved.error ?? 'no agent')}`)
      await dropRow(ctx, core, id)
      return
    }
    root = resolved.agent
  }
  if (signal.aborted) return

  const goals = ctx.get('goals') as GoalsSlice | undefined
  let phase: string | undefined
  try {
    phase = goals?.get(root)?.phase
  } catch (error) {
    logWarn(ctx, `dsh-task-manager: could not read goal for "${rootId}": ${renderThrown(error)}`)
    await dropRow(ctx, core, id)
    return
  }
  let blocks: boolean
  try {
    const res = await core.call<{ blocks?: boolean }>('resume.check_goal', phase !== undefined ? { phase } : {})
    blocks = res.blocks === true
  } catch (error) {
    if (!signal.aborted) {
      logWarn(ctx, `dsh-task-manager: could not check goal phase for "${rootId}"; keeping row: ${renderThrown(error)}`)
    }
    return
  }
  if (signal.aborted) return
  if (blocks) {
    logInfo(ctx, `dsh-task-manager: root session "${rootId}" has a ${phase ?? "blocking"} goal; leaving subagent "${id}" stopped`)
    await dropRow(ctx, core, id)
    return
  }

  const subagents = ctx.get('subagents') as SubagentsSlice | undefined
  if (typeof subagents?.prompt !== 'function') {
    logWarn(ctx, `dsh-task-manager: this host cannot resume subagent "${id}"; dropping row`)
    await dropRow(ctx, core, id)
    return
  }

  // Drop before prompt() so the new turn/start event re-records cleanly.
  await dropRow(ctx, core, id)
  if (signal.aborted) {
    await core.call('resume.event', { sessionId: id, eventType: 'turn/start' }).catch(() => undefined)
    return
  }
  try {
    await subagents.prompt({
      requestId: randomUUID(),
      childSessionId: id,
      delivery: 'queue',
      content: [{ type: 'text', text: prompt }],
    }, signal)
    logInfo(ctx, `dsh-task-manager: resumed interrupted subagent "${id}"`)
  } catch (error) {
    if (signal.aborted) {
      await core.call('resume.event', { sessionId: id, eventType: 'turn/start' }).catch(() => undefined)
      return
    }
    logWarn(ctx, `dsh-task-manager: subagent "${id}" failed to resume: ${renderThrown(error)}`)
  }
}

/** Run one serial boot sweep over interrupted sessions, spaced by `delayMs`. */
export async function runResumeSweep(
  ctx: Context,
  core: CoreCaller,
  delayMs: number,
  prompt: string,
  signal: AbortSignal,
): Promise<void> {
  if (signal.aborted) return
  const persistence = ctx.get('sessionPersistence') as PersistenceSlice | undefined
  const controller = ctx.get('sessionController') as SessionControllerSlice | undefined
  if (persistence === undefined || controller === undefined) {
    logWarn(ctx, 'dsh-task-manager: cannot resolve stored sessions for boot sweep; keeping tracked rows')
    return
  }
  const snapshots = await persistence.list()
  if (signal.aborted) return
  const headersById = new Map<string, ResumeHeader>()
  for (const snapshot of snapshots) headersById.set(snapshot.header.id, snapshot.header)
  const headers = snapshots.map((snapshot) => ({
    id: snapshot.header.id,
    ...(snapshot.header.origin !== undefined ? { origin: snapshot.header.origin } : {}),
    ...(snapshot.header.parentSession !== undefined ? { parentSession: snapshot.header.parentSession } : {}),
  }))

  let archivedIds: string[] = []
  try {
    const ws = (ctx.get('workspaceRegistry') ?? ctx.get('workspace')) as WorkspaceSlice | undefined
    if (ws !== undefined && Array.isArray(ws.archivedSessionIds)) {
      archivedIds = [...ws.archivedSessionIds]
    }
  } catch (error) {
    logWarn(ctx, `dsh-task-manager: could not read archived sessions; continuing without archive filter: ${renderThrown(error)}`)
  }

  const liveMap = new Map<string, { id: string; status?: string }>()
  const agents = ctx.get('agents') as AgentsSlice | undefined
  if (agents !== undefined) {
    if (typeof agents.list === 'function') {
      for (const live of agents.list()) {
        liveMap.set(live.id, {
          id: live.id,
          ...(live.status !== undefined ? { status: live.status } : {}),
        })
      }
    }
    if (typeof agents.get === 'function') {
      for (const header of headers) {
        if (liveMap.has(header.id)) continue
        const live = agents.get(header.id)
        if (live !== undefined) {
          liveMap.set(header.id, {
            id: header.id,
            ...(live.status !== undefined ? { status: live.status } : {}),
          })
        }
      }
    }
  }

  const selected = await core.call<ResumeSelection>('resume.sweep_select', {
    headers,
    archivedIds,
    liveAgents: [...liveMap.values()],
  })
  if (signal.aborted) return

  for (const id of selected.drop ?? []) {
    if (signal.aborted) return
    await dropRow(ctx, core, id)
  }

  for (const [index, id] of (selected.resume ?? []).entries()) {
    if (signal.aborted) return
    if (index > 0 && delayMs > 0) {
      const completed = await sleep(delayMs, undefined, { signal }).then(() => true, () => false)
      if (!completed) return
    }
    if (signal.aborted) return
    if (headersById.get(id)?.origin === 'subagent') {
      await resumeSubagent(ctx, core, controller, id, rootSessionId(id, headersById), prompt, signal)
    } else {
      await resumeOne(ctx, core, controller, id, prompt, signal)
    }
  }
}

/** Schedule the boot sweep on `appReady` when present, otherwise after `loader.await()`. */
export function scheduleSweep(ctx: Context, start: () => void): () => void {
  const ready = ctx.get('appReady') as AppReadySlice | undefined
  if (ready !== undefined) return ready.onReady(start)
  const loader = ctx.get('loader') as LoaderSlice | undefined
  if (loader === undefined) {
    start()
    return () => {}
  }
  let cancelled = false
  void loader.await().then(() => {
    if (!cancelled) start()
  }, () => {})
  return () => {
    cancelled = true
  }
}

export async function apply(ctx: Context, config?: Config): Promise<void> {
  const lease = leaseCore({ stateDir: config?.stateDir })
  const core = lease.client
  lease.hostRequest(createHostBridge(hostServicesFromContext(ctx as never)), 'host')

  ctx.provide(TASK_MANAGER_SERVICE, createTaskManagerProxy(core))
  // Register core lease first so LIFO effect disposal tears down resume/routes/timers before the child.
  ctx.effect(() => () => lease.release(), 'task-manager: core lease')

  let routes: string[] = []
  let registered = false
  let attachmentRoutesRegistered = false
  const startReconcile = (): void => {
    const reconcilePath = routes.find((path) => path.endsWith('/reconcile'))
    if (reconcilePath === undefined) return
    ctx.effect(() => {
      const timer = setInterval(() => {
        void core
          .call('http.handle', {
            method: 'POST',
            path: reconcilePath,
            query: '',
            body: '{}',
            contentType: 'application/json',
            bodyTooLarge: false,
          })
          .catch(() => undefined)
      }, RECONCILE_INTERVAL_MS)
      timer.unref?.()
      return () => clearInterval(timer)
    }, 'task-manager: reconcile timer')
  }
  type WebServerLike = {
    register(route: { kind: 'exact'; path: string; handler: (req: IncomingMessage, res: ServerResponse) => Promise<void> | void }): () => void
  }
  const resolveWebServer = (): WebServerLike | undefined =>
    (ctx.get('webServer') ?? ctx.get('httpServer')) as WebServerLike | undefined
  const registerAttachmentRoutes = (): void => {
    if (attachmentRoutesRegistered) return
    const webServer = resolveWebServer()
    if (webServer === undefined) return
    attachmentRoutesRegistered = true
    const view = ctx as unknown as { get(key: string): unknown }
    const uploadHandler = createAttachmentUploadHandler(view, (detail) => logWarn(ctx, detail))
    const readHandler = createAttachmentReadHandler(view, core, (detail) => logWarn(ctx, detail))
    ctx.effect(
      () => webServer.register({ kind: 'exact', path: ATTACHMENT_UPLOAD_PATH, handler: uploadHandler }),
      `task-manager: ${ATTACHMENT_UPLOAD_PATH}`,
    )
    ctx.effect(
      () => webServer.register({ kind: 'exact', path: ATTACHMENT_READ_PATH, handler: readHandler }),
      `task-manager: ${ATTACHMENT_READ_PATH}`,
    )
  }
  const registerRoutes = (): void => {
    if (registered || routes.length === 0) {
      registerAttachmentRoutes()
      return
    }
    const webServer = resolveWebServer()
    if (webServer === undefined) return
    registered = true
    const handle = forwarder(core, (detail) => logError(ctx, detail))
    for (const path of routes) {
      ctx.effect(() => webServer.register({ kind: 'exact', path, handler: handle }), `task-manager: ${path}`)
    }
    startReconcile()
    registerAttachmentRoutes()
  }
  ctx.inject(['webServer'], registerRoutes)
  // The core shares one state db with the other instances and can answer http.routes well past the 5s RPC timeout; without a retry the routes never land and the panel 404s.
  const loadRoutes = async (attempt: number): Promise<void> => {
    try {
      const res = await core.call<{ routes?: string[] } | string[]>('http.routes', {})
      routes = Array.isArray(res) ? res : (Array.isArray(res?.routes) ? res.routes : [])
    } catch {
      routes = []
    }
    registerRoutes()
    if (!registered && attempt < 30) setTimeout(() => { void loadRoutes(attempt + 1) }, 1_000)
  }
  void loadRoutes(0)

  // Interrupted-session resume hooks (turn tracking + appReady serial cold-resume sweep).
  ctx.effect(() => {
    const on = (ctx as unknown as { on?(event: string, listener: (session: SessionLike, event: SessionEventPayload) => void): () => void }).on
    const latestReplyBySession = new Map<string, string>()
    const disposeEvents = typeof on === 'function'
      ? on.call(ctx, 'session/event', (session, event) => {
          if (event.type === 'assistant/message') {
            const text = extractAssistantReplyText(event.data?.message?.content)
            if (text !== undefined) {
              if (latestReplyBySession.size >= MAX_TRACKED_REPLY_SESSIONS && !latestReplyBySession.has(session.id)) {
                const oldest = latestReplyBySession.keys().next().value
                if (oldest !== undefined) latestReplyBySession.delete(oldest)
              }
              latestReplyBySession.set(session.id, text)
            }
            return
          }
          if (event.type !== 'turn/start' && event.type !== 'turn/end') return
          let replyText: string | undefined
          if (event.type === 'turn/start') {
            latestReplyBySession.delete(session.id)
          } else {
            replyText = latestReplyBySession.get(session.id)
            latestReplyBySession.delete(session.id)
          }
          const origin = session.header?.origin
          const reason = event.type === 'turn/end' ? event.data?.reason : undefined
          void core
            .call('resume.event', {
              sessionId: session.id,
              ...(origin !== undefined ? { origin } : {}),
              eventType: event.type,
              ...(reason !== undefined ? { reason } : {}),
              ...(replyText !== undefined ? { replyText } : {}),
            })
            .catch((error) => {
              logWarn(ctx, `dsh-task-manager: could not record resume event: ${renderThrown(error)}`)
            })
        })
      : () => {}

    const lifetime = new AbortController()
    let started: Promise<void> | undefined
    let cancel: () => void = () => {}

    if (config?.resumeEnabled !== false) {
      const delayMs = config?.resumeDelayMs ?? DEFAULT_RESUME_DELAY_MS
      const prompt = config?.resumePrompt ?? DEFAULT_RESUME_PROMPT
      const start = (): void => {
        if (lifetime.signal.aborted) return
        started = runResumeSweep(ctx, core, delayMs, prompt, lifetime.signal).catch((error) => {
          logWarn(ctx, `dsh-task-manager: boot resume sweep failed: ${renderThrown(error)}`)
        })
      }
      cancel = scheduleSweep(ctx, start)
    }

    return async () => {
      cancel()
      lifetime.abort()
      await started
      disposeEvents()
    }
  }, 'task-manager: resume hooks')
}
