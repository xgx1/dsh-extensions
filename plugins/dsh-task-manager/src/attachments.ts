/**
 * dsh-task-manager — streaming attachment routes on the DSH web server.
 *
 * Two exact routes bypass the Rust JSON forwarder (512 KiB / string-only) so
 * large videos can stream in and play back with HTTP Range:
 *   POST /plugins/dsh-task-manager/attachments/upload?name=<encoded>&kind=image|file
 *   GET|HEAD /plugins/dsh-task-manager/attachment?taskId=<taskId>&id=<attachmentId>
 *
 * Bytes live in the DSH content-addressed attachment store (`ctx.attachments`);
 * task records only keep durable refs. Images use `saveImages` (50 MiB raster
 * policy + normalization); videos and other files use `saveFileStream` verbatim
 * with no size limit and no in-memory buffering.
 */
import { createReadStream, promises as fsPromises } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Readable } from 'node:stream'
import type { CoreCaller } from './core.ts'

export const ATTACHMENT_UPLOAD_PATH = '/plugins/dsh-task-manager/attachments/upload'
export const ATTACHMENT_READ_PATH = '/plugins/dsh-task-manager/attachment'

/** Fallback matching DSH attachment-local `DEFAULT_MAX_IMAGE_BYTES`. */
export const DEFAULT_IMAGE_MAX_BYTES = 50 * 1024 * 1024
/** Fallback matching DSH attachment-local `DEFAULT_MAX_MESSAGE_IMAGE_BYTES`. */
export const DEFAULT_MESSAGE_IMAGE_MAX_BYTES = 200 * 1024 * 1024
export const IMAGE_MEDIA_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'] as const

const MIME_BY_EXTENSION: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.mp4': 'video/mp4',
  '.m4v': 'video/x-m4v',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.mkv': 'video/x-matroska',
  '.avi': 'video/x-msvideo',
  '.ogv': 'video/ogg',
  '.mpeg': 'video/mpeg',
  '.mpg': 'video/mpeg',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.m4a': 'audio/mp4',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain; charset=utf-8',
  '.json': 'application/json',
  '.zip': 'application/zip',
}

const ATTACHMENT_ERROR_CODES = new Set([
  'TOO_MANY_IMAGES',
  'IMAGES_TOO_LARGE',
  'UNSUPPORTED_IMAGE_TYPE',
  'INVALID_IMAGE_BASE64',
  'INVALID_IMAGE',
  'IMAGE_TYPE_MISMATCH',
  'IMAGE_TOO_LARGE',
  'IMAGE_TOO_MANY_PIXELS',
  'IMAGE_DIMENSION_TOO_LARGE',
  'INVALID_FILE_BASE64',
  'INVALID_ATTACHMENT_REF',
  'ATTACHMENT_CORRUPT',
  'ATTACHMENT_WRITE_FAILED',
  'ATTACHMENT_NOT_FOUND',
  'ATTACHMENT_READ_FAILED',
  'ATTACHMENT_PROJECTION_UNSUPPORTED',
  'IMAGE_REQUEST_TOO_LARGE',
  'ATTACHMENT_FILES_UNSUPPORTED',
])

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

export interface ImageAttachmentLimitsLike {
  readonly maxImageBytes?: number
  readonly maxMessageImageBytes?: number
  readonly mediaTypes?: readonly string[]
}

export interface ImageAttachmentRefLike {
  readonly attachmentId: string
  readonly mediaType: string
  readonly bytes: number
  readonly width: number
  readonly height: number
  readonly name?: string
}

export interface FileAttachmentRefLike {
  readonly attachmentId: string
  readonly name: string
  readonly bytes: number
}

export type TaskAttachmentLike =
  | { readonly kind: 'image'; readonly attachment: ImageAttachmentRefLike; readonly addedAt?: number }
  | { readonly kind: 'file'; readonly attachment: FileAttachmentRefLike; readonly addedAt?: number }

export interface AttachmentsServiceLike {
  readonly imageLimits?: ImageAttachmentLimitsLike
  isAttachmentError?(error: unknown): error is { code: string; message?: string }
  saveImages(inputs: readonly { data: Uint8Array; mediaType: string; name?: string }[]): Promise<readonly ImageAttachmentRefLike[]>
  readImage(ref: ImageAttachmentRefLike, signal?: AbortSignal): Promise<{ ref: ImageAttachmentRefLike; data: Uint8Array }>
  saveFileStream(input: { data: AsyncIterable<Uint8Array>; signal?: AbortSignal; name?: string }): Promise<FileAttachmentRefLike>
  fileHostPath(ref: FileAttachmentRefLike): string | undefined
}

export interface AttachmentHandlerContext {
  get(key: string): unknown
}

type Logger = (detail: string) => void

function resolveAttachments(ctx: AttachmentHandlerContext): AttachmentsServiceLike | undefined {
  const raw = ctx.get('attachments') as Partial<AttachmentsServiceLike> | undefined
  if (raw === undefined || raw === null) return undefined
  if (typeof raw.saveImages !== 'function' || typeof raw.readImage !== 'function') return undefined
  if (typeof raw.saveFileStream !== 'function' || typeof raw.fileHostPath !== 'function') return undefined
  return raw as AttachmentsServiceLike
}

function writeJson(
  res: ServerResponse,
  status: number,
  payload: Record<string, unknown>,
  options: { head?: boolean; headers?: Record<string, string> } = {},
): void {
  if (res.headersSent || res.writableEnded) return
  const headers: Record<string, string> = {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    ...options.headers,
  }
  res.writeHead(status, headers)
  if (options.head === true) res.end()
  else {
    const body = typeof payload['error'] === 'string' && payload['message'] === undefined
      ? { ...payload, message: payload['error'] }
      : payload
    res.end(JSON.stringify(body))
  }
}

function headerValue(req: IncomingMessage, name: string): string | undefined {
  const raw = req.headers[name.toLowerCase()]
  if (Array.isArray(raw)) return raw[0]
  return typeof raw === 'string' ? raw : undefined
}

function normalizeMediaType(raw: string | undefined): string {
  if (raw === undefined) return ''
  return (raw.split(';')[0] ?? '').trim().toLowerCase()
}

/** Reduce a browser-supplied display name to a safe leaf name (mirrors attachment-local's policy). */
export function sanitizeAttachmentName(raw: string): string {
  const leaf = raw.slice(Math.max(raw.lastIndexOf('/'), raw.lastIndexOf('\\')) + 1)
  let clean = leaf
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/[<>:"|?*]/g, '_')
    .trim()
    .replace(/[. ]+$/u, '')
  if (clean === '') clean = 'file'
  let out = ''
  let bytes = 0
  for (const ch of clean) {
    const size = Buffer.byteLength(ch, 'utf8')
    if (bytes + size > 255) break
    out += ch
    bytes += size
  }
  out = out.replace(/[. ]+$/u, '')
  return out === '' || out === '.' || out === '..' ? 'file' : out
}

function isAttachmentFailure(attachments: AttachmentsServiceLike, error: unknown): error is { code: string; message?: string } {
  if (attachments.isAttachmentError?.(error) === true) return true
  const code = (error as { code?: unknown } | null)?.code
  return typeof code === 'string' && ATTACHMENT_ERROR_CODES.has(code)
}

function attachmentErrorResponse(attachments: AttachmentsServiceLike, error: unknown): { status: number; payload: Record<string, unknown> } {
  if (isAttachmentFailure(attachments, error)) {
    const code = error.code
    const message = typeof error.message === 'string' && error.message !== '' ? error.message : code
    const status = code === 'IMAGE_TOO_LARGE' || code === 'IMAGES_TOO_LARGE' || code === 'TOO_MANY_IMAGES'
      ? 413
      : code === 'UNSUPPORTED_IMAGE_TYPE' || code === 'UNSUPPORTED_MEDIA_TYPE'
        ? 415
        : code === 'ATTACHMENT_NOT_FOUND'
          ? 404
          : 400
    return { status, payload: { error: message, code } }
  }
  const message = error instanceof Error ? error.message : String(error)
  return { status: 500, payload: { error: 'internal attachment error', code: 'INTERNAL', detail: message } }
}

type BoundedRead = { ok: true; data: Buffer } | { ok: false; reason: 'too-large' | 'aborted' }

function readBoundedBody(req: IncomingMessage, maxBytes: number): Promise<BoundedRead> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = []
    let total = 0
    let settled = false
    const cleanup = (): void => {
      req.off('data', onData)
      req.off('end', onEnd)
      req.off('error', onError)
      req.off('aborted', onAbort)
    }
    const finish = (value: BoundedRead): void => {
      if (settled) return
      settled = true
      cleanup()
      resolve(value)
    }
    const onData = (chunk: Buffer | string): void => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      total += buf.byteLength
      if (total > maxBytes) {
        req.off('data', onData)
        req.resume()
        finish({ ok: false, reason: 'too-large' })
        return
      }
      chunks.push(buf)
    }
    const onEnd = (): void => finish({ ok: true, data: Buffer.concat(chunks, total) })
    const onError = (): void => finish({ ok: false, reason: 'aborted' })
    const onAbort = (): void => finish({ ok: false, reason: 'aborted' })
    req.on('data', onData)
    req.once('end', onEnd)
    req.once('error', onError)
    req.once('aborted', onAbort)
  })
}

async function handleImageUpload(
  req: IncomingMessage,
  res: ServerResponse,
  attachments: AttachmentsServiceLike,
  name: string,
  logError: Logger,
): Promise<void> {
  const limits = attachments.imageLimits ?? {}
  const declaredTypes = limits.mediaTypes !== undefined && limits.mediaTypes.length > 0
    ? limits.mediaTypes
    : IMAGE_MEDIA_TYPES
  const mediaType = normalizeMediaType(headerValue(req, 'content-type'))
  if (mediaType === '' || !declaredTypes.includes(mediaType)) {
    writeJson(res, 415, {
      error: `unsupported image content-type ${mediaType || '(missing)'}; expected one of ${declaredTypes.join(', ')}`,
      code: 'UNSUPPORTED_IMAGE_TYPE',
    })
    return
  }
  const maxImageBytes = typeof limits.maxImageBytes === 'number' && limits.maxImageBytes > 0
    ? limits.maxImageBytes
    : DEFAULT_IMAGE_MAX_BYTES
  const maxMessageBytes = typeof limits.maxMessageImageBytes === 'number' && limits.maxMessageImageBytes > 0
    ? limits.maxMessageImageBytes
    : DEFAULT_MESSAGE_IMAGE_MAX_BYTES
  const maxBytes = Math.min(maxImageBytes, maxMessageBytes)
  const body = await readBoundedBody(req, maxBytes)
  if (!body.ok) {
    if (body.reason === 'too-large') {
      writeJson(res, 413, {
        error: `image exceeds the ${maxBytes} byte limit`,
        code: 'IMAGE_TOO_LARGE',
      })
    } else if (!res.headersSent && !res.writableEnded) {
      writeJson(res, 400, { error: 'upload aborted before completion', code: 'INVALID_INPUT' })
    }
    return
  }
  try {
    const refs = await attachments.saveImages([{ data: body.data, mediaType, name }])
    const ref = refs[0]
    if (ref === undefined) {
      writeJson(res, 500, { error: 'attachment store returned no image reference', code: 'INTERNAL' })
      return
    }
    writeJson(res, 200, { kind: 'image', attachment: ref })
  } catch (error) {
    const mapped = attachmentErrorResponse(attachments, error)
    if (mapped.status >= 500) logError(`dsh-task-manager: image upload failed: ${error instanceof Error ? error.message : String(error)}`)
    writeJson(res, mapped.status, mapped.payload)
  }
}

async function handleFileUpload(
  req: IncomingMessage,
  res: ServerResponse,
  attachments: AttachmentsServiceLike,
  name: string,
  logError: Logger,
): Promise<void> {
  const controller = new AbortController()
  const abort = (reason: string): void => {
    if (!controller.signal.aborted) controller.abort(new Error(reason))
  }
  const onAborted = (): void => abort('upload aborted by client')
  const onReqError = (error: unknown): void => abort(`upload stream error: ${error instanceof Error ? error.message : String(error)}`)
  const onReqClose = (): void => { if (req.complete === false) abort('upload request closed before completion') }
  const onResClose = (): void => {
    if (!res.writableEnded) abort('response closed before upload completed')
  }
  req.once('aborted', onAborted)
  req.once('error', onReqError)
  req.once('close', onReqClose)
  res.once('close', onResClose)
  const data = (async function* (): AsyncGenerator<Uint8Array> {
    for await (const chunk of req) {
      if (controller.signal.aborted) controller.signal.throwIfAborted()
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array)
      if (buf.byteLength > 0) yield buf
    }
  })()
  try {
    const ref = await attachments.saveFileStream({ data, name, signal: controller.signal })
    writeJson(res, 200, { kind: 'file', attachment: ref })
  } catch (error) {
    if (res.headersSent || res.writableEnded) return
    if (controller.signal.aborted) {
      writeJson(res, 400, { error: 'upload aborted before completion', code: 'INVALID_INPUT' })
      return
    }
    const mapped = attachmentErrorResponse(attachments, error)
    if (mapped.status >= 500) logError(`dsh-task-manager: file upload failed: ${error instanceof Error ? error.message : String(error)}`)
    writeJson(res, mapped.status, mapped.payload)
  } finally {
    req.off('aborted', onAborted)
    req.off('error', onReqError)
    req.off('close', onReqClose)
    res.off('close', onResClose)
  }
}

/** Build the streaming upload handler for POST /plugins/dsh-task-manager/attachments/upload. */
export function createAttachmentUploadHandler(ctx: AttachmentHandlerContext, onError?: Logger) {
  const logError: Logger = onError ?? ((detail) => process.stderr.write(`${detail}\n`))
  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const method = (req.method ?? 'GET').toUpperCase()
    if (method !== 'POST') {
      writeJson(res, 405, { error: 'method not allowed; allowed: POST', code: 'METHOD_NOT_ALLOWED' }, { headers: { allow: 'POST' } })
      return
    }
    try {
      const url = new URL(req.url ?? '/', 'http://dsh.invalid')
      const kind = (url.searchParams.get('kind') ?? '').trim().toLowerCase()
      if (kind !== 'image' && kind !== 'file') {
        writeJson(res, 400, { error: 'kind query parameter must be image or file', code: 'INVALID_INPUT' })
        return
      }
      const rawName = url.searchParams.get('name')
      if (typeof rawName !== 'string' || rawName.trim() === '') {
        writeJson(res, 400, { error: 'name query parameter is required', code: 'INVALID_INPUT' })
        return
      }
      const name = sanitizeAttachmentName(rawName)
      const attachments = resolveAttachments(ctx)
      if (attachments === undefined) {
        writeJson(res, 503, { error: 'attachment service unavailable', code: 'ATTACHMENTS_UNAVAILABLE' })
        return
      }
      if (kind === 'image') await handleImageUpload(req, res, attachments, name, logError)
      else await handleFileUpload(req, res, attachments, name, logError)
    } catch (error) {
      const detail = `dsh-task-manager: attachment upload failed: ${error instanceof Error ? error.message : String(error)}`
      logError(detail)
      writeJson(res, 500, { error: 'attachment upload failed', code: 'INTERNAL' })
    }
  }
}

interface ByteRange {
  start: number
  end: number
}

/** Parse one single-range `bytes=a-b` header; returns null (ignore) or 'invalid' (416). */
export function parseRangeHeader(raw: string | undefined, size: number): ByteRange | null | 'invalid' {
  if (raw === undefined) return null
  const value = raw.trim()
  if (value === '') return null
  const lower = value.toLowerCase()
  if (!lower.startsWith('bytes=')) return null
  const spec = value.slice('bytes='.length).trim()
  if (spec === '' || spec.includes(',')) return null
  const match = /^(\d*)-(\d*)$/.exec(spec)
  if (match === null) return 'invalid'
  const startRaw = match[1] ?? ''
  const endRaw = match[2] ?? ''
  if (startRaw === '' && endRaw === '') return 'invalid'
  if (size <= 0) return 'invalid'
  if (startRaw === '') {
    const suffix = Number.parseInt(endRaw, 10)
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return 'invalid'
    const start = Math.max(0, size - suffix)
    return { start, end: size - 1 }
  }
  const start = Number.parseInt(startRaw, 10)
  if (!Number.isSafeInteger(start) || start < 0 || start >= size) return 'invalid'
  let end = size - 1
  if (endRaw !== '') {
    const parsedEnd = Number.parseInt(endRaw, 10)
    if (!Number.isSafeInteger(parsedEnd) || parsedEnd < start) return 'invalid'
    end = Math.min(parsedEnd, size - 1)
  }
  return { start, end }
}

export function mimeTypeForFilename(name: string): string {
  const trimmed = name.trim().toLowerCase()
  const dot = trimmed.lastIndexOf('.')
  if (dot < 0) return 'application/octet-stream'
  return MIME_BY_EXTENSION[trimmed.slice(dot)] ?? 'application/octet-stream'
}

async function pipeReadable(stream: Readable, res: ServerResponse): Promise<void> {
  await new Promise<void>((resolve) => {
    let settled = false
    const cleanup = (): void => {
      stream.off('error', onError)
      res.off('error', onError)
      res.off('finish', done)
      res.off('close', done)
    }
    const done = (): void => {
      if (settled) return
      settled = true
      cleanup()
      resolve()
    }
    const onError = (): void => {
      if (!settled) {
        settled = true
        cleanup()
        if (!res.destroyed) {
          try { res.destroy() } catch {}
        }
        resolve()
      }
    }
    stream.once('error', onError)
    res.once('error', onError)
    res.once('finish', done)
    res.once('close', done)
    stream.pipe(res)
  })
}

/** Build the GET|HEAD attachment reader with ownership check, image bytes and Range streaming. */
export function createAttachmentReadHandler(ctx: AttachmentHandlerContext, core: CoreCaller, onError?: Logger) {
  const logError: Logger = onError ?? ((detail) => process.stderr.write(`${detail}\n`))
  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const method = (req.method ?? 'GET').toUpperCase()
    const head = method === 'HEAD'
    if (method !== 'GET' && !head) {
      writeJson(res, 405, { error: 'method not allowed; allowed: GET, HEAD', code: 'METHOD_NOT_ALLOWED' }, { headers: { allow: 'GET, HEAD' } })
      return
    }
    const url = new URL(req.url ?? '/', 'http://dsh.invalid')
    const taskId = (url.searchParams.get('taskId') ?? '').trim()
    const attachmentId = (url.searchParams.get('id') ?? '').trim()
    if (taskId === '' || attachmentId === '') {
      writeJson(res, 400, { error: 'taskId and id query parameters are required', code: 'INVALID_INPUT' }, { head })
      return
    }
    let attachment: TaskAttachmentLike | null = null
    try {
      const result = await core.call<{ attachment?: TaskAttachmentLike | null }>('task.attachment_ref', {
        taskId,
        attachmentId,
      })
      attachment = result?.attachment ?? null
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code
      const detail = `dsh-task-manager: task.attachment_ref failed: ${error instanceof Error ? error.message : String(error)}`
      logError(detail)
      if (typeof code === 'string' && UNAVAILABLE_CORE_CODES.has(code)) {
        writeJson(res, 503, { error: 'task manager core unavailable', code: 'CORE_UNAVAILABLE' }, { head })
      } else if (code === 'INVALID_INPUT') {
        writeJson(res, 400, { error: 'invalid attachment lookup parameters', code: 'INVALID_INPUT' }, { head })
      } else {
        writeJson(res, 500, { error: 'attachment lookup failed', code: 'INTERNAL' }, { head })
      }
      return
    }
    if (attachment === null) {
      writeJson(res, 404, { error: 'attachment not found on task', code: 'NOT_FOUND' }, { head })
      return
    }
    const attachments = resolveAttachments(ctx)
    if (attachments === undefined) {
      writeJson(res, 503, { error: 'attachment service unavailable', code: 'ATTACHMENTS_UNAVAILABLE' }, { head })
      return
    }
    if (attachment.kind === 'image') {
      let stored: { ref: ImageAttachmentRefLike; data: Uint8Array }
      try {
        stored = await attachments.readImage(attachment.attachment)
      } catch (error) {
        const mapped = attachmentErrorResponse(attachments, error)
        if (mapped.status >= 500) logError(`dsh-task-manager: readImage failed: ${error instanceof Error ? error.message : String(error)}`)
        writeJson(res, mapped.status, mapped.payload, { head })
        return
      }
      const bytes = stored.data
      const headers: Record<string, string> = {
        'content-type': stored.ref?.mediaType ?? attachment.attachment.mediaType,
        'content-length': String(bytes.byteLength),
        'cache-control': 'private, max-age=31536000, immutable',
        'x-content-type-options': 'nosniff',
        'content-security-policy': "sandbox; default-src 'none'",
      }
      res.writeHead(200, headers)
      if (head) res.end()
      else res.end(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength))
      return
    }
    if (attachment.kind === 'file') {
      const ref = attachment.attachment
      const hostPath = attachments.fileHostPath(ref)
      if (hostPath === undefined || hostPath === '') {
        writeJson(res, 404, { error: 'attachment bytes unavailable on this backend', code: 'NOT_FOUND' }, { head })
        return
      }
      let info: Awaited<ReturnType<typeof fsPromises.stat>>
      try {
        info = await fsPromises.stat(hostPath)
      } catch {
        writeJson(res, 404, { error: 'attachment bytes not found', code: 'NOT_FOUND' }, { head })
        return
      }
      if (!info.isFile()) {
        writeJson(res, 404, { error: 'attachment bytes not found', code: 'NOT_FOUND' }, { head })
        return
      }
      const size = info.size
      if (size !== ref.bytes) {
        logError(`dsh-task-manager: stored attachment size mismatch for ${ref.attachmentId}: expected ${ref.bytes}, got ${size}`)
        writeJson(res, 500, { error: 'stored attachment size mismatch', code: 'ATTACHMENT_INTEGRITY' }, { head })
        return
      }
      const contentType = mimeTypeForFilename(ref.name)
      const rangeHeader = headerValue(req, 'range')
      const parsedRange = parseRangeHeader(rangeHeader, size)
      if (parsedRange === 'invalid') {
        writeJson(res, 416, { error: 'requested range not satisfiable', code: 'RANGE_NOT_SATISFIABLE' }, {
          head,
          headers: { 'content-range': `bytes */${size}`, 'accept-ranges': 'bytes' },
        })
        return
      }
      const baseHeaders: Record<string, string> = {
        'content-type': contentType,
        'accept-ranges': 'bytes',
        'cache-control': 'private, max-age=31536000, immutable',
        'x-content-type-options': 'nosniff',
        'content-security-policy': "sandbox; default-src 'none'",
      }
      if (parsedRange === null) {
        const headers = { ...baseHeaders, 'content-length': String(size) }
        res.writeHead(200, headers)
        if (head) { res.end(); return }
        const stream = createReadStream(hostPath)
        await pipeReadable(stream, res)
        return
      }
      const length = parsedRange.end - parsedRange.start + 1
      const headers = {
        ...baseHeaders,
        'content-range': `bytes ${parsedRange.start}-${parsedRange.end}/${size}`,
        'content-length': String(length),
      }
      res.writeHead(206, headers)
      if (head) { res.end(); return }
      const stream = createReadStream(hostPath, { start: parsedRange.start, end: parsedRange.end })
      await pipeReadable(stream, res)
      return
    }
    writeJson(res, 400, { error: 'unsupported attachment kind', code: 'INVALID_INPUT' }, { head })
  }
}
