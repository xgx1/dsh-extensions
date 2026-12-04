/**
 * Host half of the sidebar task bar: keeps the finished group's
 * acknowledgement state in a SQLite database via the Rust sidecar (see
 * `store.ts`) and serves it to the browser half over same-origin HTTP. Only
 * durability lives here; grouping, announcement, and manual-close rules stay
 * in the client.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { DoneStore, type DoneState } from './store.ts'

/** Hold this plugin until the web server exists: the routes only exist there. */
export const inject = ['webServer']

/** Same-origin path both halves meet on. */
export const DONE_PATH = '/plugins/dsh-sidebar-taskbar/done'

/** Most sessions one finished group can hold; a larger body is not one the bar sent. */
const MAX_IDS = 500

/** Longest accepted session id in Unicode scalar values. */
const MAX_ID_LENGTH = 256

/** Largest accepted request body (512 KiB). */
const MAX_BODY = 512 * 1024

/** Matches any ASCII or Unicode control character (category Cc). */
const CONTROL_CHAR_RE = /[\p{Cc}]/u

/** Structural slice of the host web server this plugin registers on. */
interface WebServer {
  register(route: {
    kind: 'exact'
    path: string
    handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>
  }): () => void
}

/** The Harness-home path resolver `app-boot` provides. */
type HomePath = (...segments: string[]) => string

/** Optional plugin config (used by tests to inject a custom sidecar path). */
export interface TaskbarHostConfig {
  readonly core?: string
}

/** Typed client-facing HTTP error with explicit status and optional headers. */
export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly headers?: Readonly<Record<string, string>>,
  ) {
    super(message)
    this.name = 'HttpError'
  }
}

/** Send one JSON response, never cached; no-op if headers were already sent. */
function json(
  res: ServerResponse,
  status: number,
  body: unknown,
  extraHeaders?: Readonly<Record<string, string>>,
): void {
  if (res.headersSent || res.writableEnded) return
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    ...extraHeaders,
  })
  res.end(JSON.stringify(body))
}

/** Reject a present non-JSON content-type header on PUT with 415. */
function assertJsonContentType(req: IncomingMessage): void {
  const raw = req.headers['content-type']
  const header = Array.isArray(raw) ? raw[0] : raw
  if (header === undefined || header.trim() === '') return
  const mediaType = header.split(';', 1)[0]?.trim().toLowerCase() ?? ''
  if (mediaType !== 'application/json' && !mediaType.endsWith('+json')) {
    throw new HttpError(415, 'content-type must be application/json')
  }
}

/** Read a request body as JSON, returning 413 on oversize or 400 on invalid JSON. */
async function readBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    const part = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : (chunk as Buffer)
    size += part.length
    if (size > MAX_BODY) throw new HttpError(413, 'request body is too large')
    chunks.push(part)
  }
  const text = Buffer.concat(chunks).toString('utf8')
  if (text.trim() === '') throw new HttpError(400, 'request body must be valid JSON')
  try {
    return JSON.parse(text) as unknown
  } catch {
    throw new HttpError(400, 'invalid JSON body')
  }
}

/** Trim, deduplicate, and validate one list of session IDs. */
function normalizeIdList(value: unknown): string[] | undefined {
  if (!Array.isArray(value) || value.length > MAX_IDS) return undefined
  const seen = new Set<string>()
  const normalized: string[] = []
  for (const item of value) {
    if (typeof item !== 'string') return undefined
    if (CONTROL_CHAR_RE.test(item)) return undefined
    const trimmed = item.trim()
    if (trimmed.length === 0 || Array.from(trimmed).length > MAX_ID_LENGTH) return undefined
    if (!seen.has(trimmed)) {
      seen.add(trimmed)
      normalized.push(trimmed)
    }
  }
  return normalized
}

/** Validate and normalize one decoded JSON body as finished-group state. */
function parseDone(value: unknown): DoneState {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new HttpError(400, 'body must be { shown: string[], unread: string[] }')
  }
  const record = value as Record<string, unknown>
  const shown = normalizeIdList(record['shown'])
  const unread = normalizeIdList(record['unread'])
  if (shown === undefined || unread === undefined) {
    throw new HttpError(400, 'body must be { shown: string[], unread: string[] } with valid session IDs')
  }
  return { shown, unread }
}

/** Mount the SQLite sidecar store and its GET/PUT persistence route. */
export function apply(ctx: Context, config?: TaskbarHostConfig): void {
  const home = ctx.get('dshHomePath') as HomePath | undefined
  const webServer = ctx.get('webServer') as WebServer | undefined
  if (typeof home !== 'function' || webServer === undefined) {
    ctx.logger.warn('dsh-sidebar-taskbar: dshHomePath or webServer unavailable; persistence route skipped')
    return
  }
  const store = new DoneStore(home('taskbar.db'), config?.core)
  ctx.effect(() => () => store.close(), 'dsh-sidebar-taskbar: close the done store')
  ctx.effect(() => webServer.register({
    kind: 'exact',
    path: DONE_PATH,
    handler: async (req, res) => {
      try {
        if (req.method === 'GET') {
          json(res, 200, await store.read())
          return
        }
        if (req.method !== 'PUT') {
          json(res, 405, { error: 'method not allowed' }, { allow: 'GET, PUT' })
          return
        }
        assertJsonContentType(req)
        const state = parseDone(await readBody(req))
        await store.write(state)
        json(res, 200, { ok: true })
      } catch (error: unknown) {
        if (error instanceof HttpError) {
          json(res, error.status, { error: error.message }, error.headers)
          return
        }
        const detail = error instanceof Error ? error.message : String(error)
        ctx.logger.error(`dsh-sidebar-taskbar: persistence failed: ${detail}`)
        const unavailable = detail.includes('store is closed')
        json(res, unavailable ? 503 : 500, {
          error: unavailable ? 'taskbar store unavailable' : 'taskbar store failed',
        })
      }
    },
  }), 'dsh-sidebar-taskbar: done route')
}
