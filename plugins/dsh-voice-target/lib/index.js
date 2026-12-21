/**
 * dsh-voice-target host half.
 *
 * Two loopback-only JSON routes serve the local pstool voice overlay:
 *
 *   GET  /plugins/dsh-voice-target/target  read the currently reported DSH session
 *   POST /plugins/dsh-voice-target/target  browser half reports the active session (or null)
 *   POST /plugins/dsh-voice-target/send    queue one user prompt into that session
 *
 * The routes use anonymous authentication because pstool is a local process
 * without a browser session; each handler admits direct loopback peers only,
 * rejects forwarded / cross-origin requests, and validates every field.
 * Prompts are admitted through SessionController.prompt with mode "queue",
 * so retries carrying the same requestId are deduplicated by DSH itself.
 */

export const name = 'dsh-voice-target'
export const inject = ['webServer']

export const TARGET_PATH = '/plugins/dsh-voice-target/target'
export const SEND_PATH = '/plugins/dsh-voice-target/send'
export const MAX_TEXT_CHARS = 32000
export const MAX_REQUEST_ID_CHARS = 200
export const MAX_SESSION_ID_CHARS = 200
export const MAX_TITLE_CHARS = 1000
const MAX_BODY_BYTES = 64 * 1024
const PROMPT_TIMEOUT_MS = 30_000
const MAX_COALESCED = 64

function headerValue(raw) {
  return Array.isArray(raw) ? raw[0] : raw
}

/** True only for addresses that identify this host (IPv4 loopback, ::1, IPv4-mapped loopback). */
export function isLoopbackAddress(address) {
  if (typeof address !== 'string') return false
  if (address === '::1') return true
  const v4 = address.startsWith('::ffff:') ? address.slice(7) : address
  const match = /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(v4)
  if (match === null) return false
  return match.slice(1).every(part => Number(part) <= 255)
}

/** A browser Origin, when present, must name the exact Host authority. */
function sameOrigin(req) {
  const raw = req.headers.origin
  if (raw === undefined) return true
  let parsed
  try {
    parsed = new URL(String(headerValue(raw)))
  } catch {
    return false
  }
  const host = headerValue(req.headers.host)
  if (typeof host !== 'string' || host.length === 0) return false
  return parsed.host.toLowerCase() === host.toLowerCase()
}

function hasForwardingHeaders(headers) {
  return headers['x-forwarded-for'] !== undefined
    || headers['x-forwarded-host'] !== undefined
    || headers['x-forwarded-proto'] !== undefined
    || headers['forwarded'] !== undefined
    || headers['x-real-ip'] !== undefined
}

/** @returns a rejection reason, or null when the request may proceed. */
function admit(req) {
  if (!isLoopbackAddress(req.socket?.remoteAddress)) return 'remote address is not loopback'
  if (hasForwardingHeaders(req.headers)) return 'forwarded requests are not accepted'
  if (!sameOrigin(req)) return 'Origin does not match Host'
  const site = headerValue(req.headers['sec-fetch-site'])
  if (typeof site === 'string' && site.toLowerCase() === 'cross-site') return 'cross-site browser request'
  return null
}

function hasControlChars(value) {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i)
    if (code < 0x20 || code === 0x7f) return true
  }
  return false
}

function validIdent(value, max) {
  return typeof value === 'string' && value.length > 0 && value.length <= max && !hasControlChars(value)
}

async function readBody(req) {
  const chunks = []
  let size = 0
  let tooLarge = false
  for await (const chunk of req) {
    if (tooLarge) continue
    const part = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk
    size += part.length
    if (size > MAX_BODY_BYTES) {
      tooLarge = true
      chunks.length = 0
      continue
    }
    chunks.push(part)
  }
  return { tooLarge, text: tooLarge ? '' : Buffer.concat(chunks).toString('utf8') }
}

/** @returns {{ value: Record<string, unknown> } | { error: { status: number, code: string, message: string } }} */
async function parseJsonObject(req) {
  const contentType = headerValue(req.headers['content-type'])
  if (typeof contentType !== 'string' || !/^application\/json\s*(?:;|$)/i.test(contentType.trim())) {
    return { error: { status: 415, code: 'unsupported-media-type', message: 'Content-Type must be application/json' } }
  }
  const { tooLarge, text } = await readBody(req)
  if (tooLarge) {
    return { error: { status: 413, code: 'payload-too-large', message: `request body exceeds ${MAX_BODY_BYTES} bytes` } }
  }
  let value
  try {
    value = JSON.parse(text)
  } catch {
    return { error: { status: 400, code: 'bad-request', message: 'request body is not valid JSON' } }
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return { error: { status: 400, code: 'bad-request', message: 'request body must be a JSON object' } }
  }
  return { value }
}

function sendJson(res, status, payload, headers) {
  if (res.headersSent || res.writableEnded) return
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers })
  res.end(JSON.stringify(payload))
}

function sendError(res, status, code, message, options) {
  const error = { code, message }
  if (options?.extra !== undefined) Object.assign(error, options.extra)
  sendJson(res, status, { ok: false, error }, options?.headers)
}

function mapPromptError(error) {
  const code = error !== null && typeof error === 'object' && typeof error.code === 'string' ? error.code : undefined
  const message = error instanceof Error ? error.message : String(error)
  if (code !== undefined) {
    if (code === 'session/not-found' || code === 'subagent/not-found') return { ok: false, status: 404, code: 'session-not-found', message, extra: { upstreamCode: code } }
    if (code === 'session/agent-busy') return { ok: false, status: 409, code: 'session-busy', message, extra: { upstreamCode: code } }
    if (code === 'session/writer-held') return { ok: false, status: 409, code: 'session-writer-held', message, extra: { upstreamCode: code } }
    if (code === 'session/model-unavailable') return { ok: false, status: 409, code: 'model-unavailable', message, extra: { upstreamCode: code } }
    if (code === 'session/migration-required') return { ok: false, status: 409, code: 'migration-required', message, extra: { upstreamCode: code } }
    if (code === 'gateway/bad-request' || code === 'session/attachment-invalid') {
      const mapped = code === 'gateway/bad-request' ? 'bad-request' : 'attachment-invalid'
      return { ok: false, status: 400, code: mapped, message, extra: { upstreamCode: code } }
    }
  }
  if (error !== null && typeof error === 'object' && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
    return { ok: false, status: 504, code: 'prompt-timeout', message: `prompt was not accepted within ${PROMPT_TIMEOUT_MS} ms` }
  }
  return { ok: false, status: 502, code: 'prompt-failed', message, ...(code === undefined ? {} : { extra: { upstreamCode: code } }) }
}

async function dispatchPrompt(controller, sessionId, requestId, text) {
  try {
    await controller.prompt(
      { requestId, sessionId, mode: 'queue', content: [{ type: 'text', text }] },
      AbortSignal.timeout(PROMPT_TIMEOUT_MS),
    )
    return { ok: true }
  } catch (error) {
    return mapPromptError(error)
  }
}

export function apply(ctx) {
  const webServer = ctx.get('webServer')
  if (webServer === undefined || typeof webServer.register !== 'function') {
    ctx.logger?.warn?.('dsh-voice-target: webServer unavailable; routes skipped')
    return
  }
  let target = null
  const inFlight = new Map()

  const targetRoute = {
    kind: 'exact',
    path: TARGET_PATH,
    auth: 'anonymous',
    handler: async (req, res) => {
      try {
        const denial = admit(req)
        if (denial !== null) {
          sendError(res, 403, 'forbidden', denial)
          return
        }
        const method = (req.method ?? '').toUpperCase()
        if (method === 'GET') {
          sendJson(res, 200, { ok: true, target })
          return
        }
        if (method !== 'POST') {
          sendError(res, 405, 'method-not-allowed', 'use GET to read or POST to report the target', { headers: { allow: 'GET, POST' } })
          return
        }
        const parsed = await parseJsonObject(req)
        if (parsed.error !== undefined) {
          sendError(res, parsed.error.status, parsed.error.code, parsed.error.message)
          return
        }
        const body = parsed.value
        if (!Object.prototype.hasOwnProperty.call(body, 'sessionId')) {
          sendError(res, 400, 'bad-request', 'sessionId is required (non-empty string or null)')
          return
        }
        const sessionId = body.sessionId
        const rawTitle = body.title
        const focused = body.focused
        if (rawTitle !== undefined && rawTitle !== null && typeof rawTitle !== 'string') {
          sendError(res, 400, 'bad-request', 'title, when present, must be a string or null')
          return
        }
        if (typeof rawTitle === 'string' && rawTitle.length > MAX_TITLE_CHARS) {
          sendError(res, 400, 'bad-request', `title must be at most ${MAX_TITLE_CHARS} characters`)
          return
        }
        if (focused !== undefined && typeof focused !== 'boolean') {
          sendError(res, 400, 'bad-request', 'focused, when present, must be a boolean')
          return
        }
        if (sessionId === null) {
          target = null
        } else if (validIdent(sessionId, MAX_SESSION_ID_CHARS)) {
          target = {
            sessionId,
            title: typeof rawTitle === 'string' ? rawTitle : null,
            focused: focused === true,
            updatedAt: Date.now(),
          }
        } else {
          sendError(res, 400, 'bad-request', `sessionId must be a non-empty string of at most ${MAX_SESSION_ID_CHARS} characters without control characters, or null`)
          return
        }
        sendJson(res, 200, { ok: true, target })
      } catch (error) {
        ctx.logger?.error?.(`dsh-voice-target: target route failed: ${error instanceof Error ? error.message : String(error)}`)
        sendError(res, 500, 'internal', 'target route failed')
      }
    },
  }

  const sendRoute = {
    kind: 'exact',
    path: SEND_PATH,
    auth: 'anonymous',
    handler: async (req, res) => {
      try {
        const denial = admit(req)
        if (denial !== null) {
          sendError(res, 403, 'forbidden', denial)
          return
        }
        const method = (req.method ?? '').toUpperCase()
        if (method !== 'POST') {
          sendError(res, 405, 'method-not-allowed', 'use POST to send a prompt', { headers: { allow: 'POST' } })
          return
        }
        const parsed = await parseJsonObject(req)
        if (parsed.error !== undefined) {
          sendError(res, parsed.error.status, parsed.error.code, parsed.error.message)
          return
        }
        const body = parsed.value
        const { requestId, text, sessionId } = body
        if (!validIdent(requestId, MAX_REQUEST_ID_CHARS)) {
          sendError(res, 400, 'bad-request', `requestId must be a non-empty string of at most ${MAX_REQUEST_ID_CHARS} characters without control characters`)
          return
        }
        if (typeof text !== 'string' || text.trim().length === 0 || text.length > MAX_TEXT_CHARS) {
          sendError(res, 400, 'bad-request', `text must be a non-whitespace string of at most ${MAX_TEXT_CHARS} characters`)
          return
        }
        if (sessionId !== undefined && !validIdent(sessionId, MAX_SESSION_ID_CHARS)) {
          sendError(res, 400, 'bad-request', `sessionId, when present, must be a non-empty string of at most ${MAX_SESSION_ID_CHARS} characters without control characters`)
          return
        }
        const current = target
        if (current === null) {
          sendError(res, 409, 'no-target', 'no DSH browser tab has reported a current session yet')
          return
        }
        if (sessionId !== undefined && sessionId !== current.sessionId) {
          sendError(res, 409, 'target-changed', 'the reported DSH session changed since the target was read', { extra: { sessionId: current.sessionId } })
          return
        }
        const controller = ctx.get('sessionController')
        if (controller === undefined || typeof controller.prompt !== 'function') {
          sendError(res, 503, 'unavailable', 'sessionController.prompt is unavailable in this composition')
          return
        }
        const key = `${current.sessionId}\u0000${requestId}`
        let task = inFlight.get(key)
        if (task === undefined) {
          task = dispatchPrompt(controller, current.sessionId, requestId, text)
          if (inFlight.size < MAX_COALESCED) {
            inFlight.set(key, task)
            const cleanup = () => { if (inFlight.get(key) === task) inFlight.delete(key) }
            void task.then(cleanup, cleanup)
          }
        }
        const outcome = await task
        if (outcome.ok) {
          sendJson(res, 200, { ok: true, accepted: true, sessionId: current.sessionId, requestId })
        } else {
          sendError(res, outcome.status, outcome.code, outcome.message, outcome.extra === undefined ? undefined : { extra: outcome.extra })
        }
      } catch (error) {
        ctx.logger?.error?.(`dsh-voice-target: send route failed: ${error instanceof Error ? error.message : String(error)}`)
        sendError(res, 500, 'internal', 'send route failed')
      }
    },
  }

  ctx.effect(() => webServer.register(targetRoute), 'dsh-voice-target: target route')
  ctx.effect(() => webServer.register(sendRoute), 'dsh-voice-target: send route')
  ctx.effect(() => () => { inFlight.clear() }, 'dsh-voice-target: clear pending sends')
}
