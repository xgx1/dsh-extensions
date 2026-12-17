/**
 * Unit tests for the streaming attachment routes (upload + Range read).
 */
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer, request as httpRequest } from 'node:http'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { Readable, Writable } from 'node:stream'
import { afterAll, describe, expect, it } from 'vitest'
import {
  ATTACHMENT_READ_PATH,
  ATTACHMENT_UPLOAD_PATH,
  DEFAULT_IMAGE_MAX_BYTES,
  createAttachmentReadHandler,
  createAttachmentUploadHandler,
  mimeTypeForFilename,
  parseRangeHeader,
  sanitizeAttachmentName,
  type AttachmentsServiceLike,
  type FileAttachmentRefLike,
  type ImageAttachmentRefLike,
  type TaskAttachmentLike,
} from '../src/attachments.ts'
import type { CoreCaller } from '../src/core.ts'

const scratchDirs: string[] = []

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join('/tmp', prefix))
  scratchDirs.push(dir)
  return dir
}

afterAll(async () => {
  for (const dir of scratchDirs) await rm(dir, { recursive: true, force: true })
})

class FakeResponse extends Writable {
  statusCode = 0
  headers: Record<string, string> = {}
  headersSent = false
  chunks: Buffer[] = []
  override _write(chunk: unknown, _enc: BufferEncoding, cb: (error?: Error | null) => void): void {
    this.chunks.push(Buffer.from(chunk as Uint8Array))
    cb()
  }
  writeHead(status: number, headers?: Record<string, string | number | string[]>): this {
    this.statusCode = status
    this.headersSent = true
    this.headers = {}
    if (headers !== undefined) {
      for (const [key, value] of Object.entries(headers)) {
        this.headers[key.toLowerCase()] = Array.isArray(value) ? value.join(', ') : String(value)
      }
    }
    return this
  }
  override end(...args: unknown[]): this {
    const maybeCb = args[args.length - 1]
    const cb = typeof maybeCb === 'function' ? (maybeCb as () => void) : undefined
    const chunk = args[0]
    if (typeof chunk === 'string') this.chunks.push(Buffer.from(chunk))
    else if (chunk instanceof Uint8Array) this.chunks.push(Buffer.from(chunk))
    return super.end(cb)
  }
  get body(): Buffer {
    return Buffer.concat(this.chunks)
  }
  get text(): string {
    return this.body.toString('utf8')
  }
  get json(): Record<string, unknown> {
    return JSON.parse(this.text) as Record<string, unknown>
  }
}

type LooseHandler = (req: IncomingMessage, res: FakeResponse) => Promise<void>

function uploadHandler(ctx: { get(key: string): unknown }, onError?: (detail: string) => void): LooseHandler {
  return createAttachmentUploadHandler(ctx, onError) as unknown as LooseHandler
}

function readHandler(ctx: { get(key: string): unknown }, core: CoreCaller, onError?: (detail: string) => void): LooseHandler {
  return createAttachmentReadHandler(ctx, core, onError) as unknown as LooseHandler
}

function makeRequest(options: {
  method?: string
  url?: string
  headers?: Record<string, string>
  chunks?: Buffer[]
}): IncomingMessage {
  const stream = Readable.from(options.chunks ?? []) as unknown as IncomingMessage
  Object.assign(stream, {
    method: options.method ?? 'GET',
    url: options.url ?? '/',
    headers: options.headers ?? {},
  })
  return stream
}

function uploadUrl(kind: string, name: string): string {
  return `${ATTACHMENT_UPLOAD_PATH}?name=${encodeURIComponent(name)}&kind=${kind}`
}

function readUrl(taskId: string, id: string): string {
  return `${ATTACHMENT_READ_PATH}?taskId=${encodeURIComponent(taskId)}&id=${encodeURIComponent(id)}`
}

async function waitUntil(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for condition')
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

interface HttpReply {
  status: number
  headers: Record<string, string | string[] | undefined>
  body: Buffer
}

function sendHttp(
  url: string,
  options: { method?: string; headers?: Record<string, string>; body?: Buffer } = {},
): Promise<HttpReply> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(url, { method: options.method ?? 'GET', headers: options.headers ?? {} }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (chunk: Buffer) => chunks.push(chunk))
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }))
      res.on('error', reject)
    })
    req.on('error', reject)
    if (options.body !== undefined) req.write(options.body)
    req.end()
  })
}

interface Recorder {
  imageInputs: Array<{ data: Uint8Array; mediaType: string; name?: string }>
  fileInputs: Array<{ name?: string; chunks: Buffer[]; aborted: boolean }>
  hostPaths: Map<string, string>
}

function makeAttachments(overrides: Partial<AttachmentsServiceLike> = {}): { service: AttachmentsServiceLike; recorder: Recorder } {
  const recorder: Recorder = { imageInputs: [], fileInputs: [], hostPaths: new Map() }
  const imageRef = (name?: string): ImageAttachmentRefLike => ({
    attachmentId: `sha256:${'a'.repeat(64)}`,
    mediaType: 'image/png',
    bytes: 4,
    width: 2,
    height: 2,
    ...(name !== undefined ? { name } : {}),
  })
  const defaultService: AttachmentsServiceLike = {
    imageLimits: { maxImageBytes: 50 * 1024 * 1024, maxMessageImageBytes: 200 * 1024 * 1024, mediaTypes: ['image/png', 'image/jpeg', 'image/webp', 'image/gif'] },
    async saveImages(inputs) {
      recorder.imageInputs.push(...inputs.map((item) => ({ ...item })))
      return inputs.map((item) => imageRef(item.name))
    },
    async readImage(ref) {
      return { ref, data: new Uint8Array([1, 2, 3, 4]) }
    },
    async saveFileStream(input) {
      const record = { name: input.name, chunks: [] as Buffer[], aborted: false }
      recorder.fileInputs.push(record)
      for await (const chunk of input.data) {
        if (input.signal?.aborted === true) { record.aborted = true; throw new Error('aborted') }
        record.chunks.push(Buffer.from(chunk))
      }
      const bytes = record.chunks.reduce((sum, c) => sum + c.byteLength, 0)
      const ref: FileAttachmentRefLike = {
        attachmentId: `sha256:${'b'.repeat(64)}`,
        name: input.name ?? 'file',
        bytes,
      }
      return ref
    },
    fileHostPath(ref) {
      return recorder.hostPaths.get(ref.attachmentId)
    },
  }
  return { service: { ...defaultService, ...overrides }, recorder }
}

function makeCtx(service: AttachmentsServiceLike | undefined): { get(key: string): unknown } {
  return {
    get(key: string) {
      return key === 'attachments' ? service : undefined
    },
  }
}

describe('attachment upload route', () => {
  it('streams a file upload verbatim past the 512KiB JSON limit and returns a file ref', async () => {
    const { service, recorder } = makeAttachments()
    const handler = uploadHandler(makeCtx(service))
    const payload = Buffer.alloc(600 * 1024, 7)
    const req = makeRequest({
      method: 'POST',
      url: uploadUrl('file', 'C:\\Users\\me\\clip 01.mp4'),
      headers: { 'content-type': 'video/mp4' },
      chunks: [payload.subarray(0, 400 * 1024), payload.subarray(400 * 1024)],
    })
    const res = new FakeResponse()
    await handler(req, res)
    expect(res.statusCode).toBe(200)
    expect(res.headers['cache-control']).toBe('no-store')
    const body = res.json as { kind: string; attachment: FileAttachmentRefLike }
    expect(body.kind).toBe('file')
    expect(body.attachment.attachmentId).toBe(`sha256:${'b'.repeat(64)}`)
    expect(body.attachment.bytes).toBe(600 * 1024)
    expect(recorder.fileInputs).toHaveLength(1)
    expect(recorder.fileInputs[0]?.name).toBe('clip 01.mp4')
    expect(recorder.fileInputs[0]?.chunks.reduce((sum, c) => sum + c.byteLength, 0)).toBe(600 * 1024)
  })

  it('uploads an image via saveImages with media type and body bytes', async () => {
    const { service, recorder } = makeAttachments()
    const handler = uploadHandler(makeCtx(service))
    const req = makeRequest({
      method: 'POST',
      url: uploadUrl('image', 'shot.png'),
      headers: { 'content-type': 'image/png; charset=binary' },
      chunks: [Buffer.from([137, 80, 78, 71])],
    })
    const res = new FakeResponse()
    await handler(req, res)
    expect(res.statusCode).toBe(200)
    const body = res.json as { kind: string; attachment: ImageAttachmentRefLike }
    expect(body.kind).toBe('image')
    expect(body.attachment.mediaType).toBe('image/png')
    expect(recorder.imageInputs).toHaveLength(1)
    expect(recorder.imageInputs[0]?.mediaType).toBe('image/png')
    expect(recorder.imageInputs[0]?.name).toBe('shot.png')
    expect(Buffer.from(recorder.imageInputs[0]!.data).toString('hex')).toBe('89504e47')
  })

  it('enforces the configured image byte limit with 413 and maps attachment errors', async () => {
    const { service, recorder } = makeAttachments({ imageLimits: { maxImageBytes: 8, mediaTypes: ['image/png'] } })
    const handler = uploadHandler(makeCtx(service))
    const tooBig = makeRequest({
      method: 'POST',
      url: uploadUrl('image', 'big.png'),
      headers: { 'content-type': 'image/png' },
      chunks: [Buffer.alloc(32, 1)],
    })
    const resTooBig = new FakeResponse()
    await handler(tooBig, resTooBig)
    expect(resTooBig.statusCode).toBe(413)
    expect(resTooBig.json['code']).toBe('IMAGE_TOO_LARGE')
    expect(recorder.imageInputs).toHaveLength(0)

    const unsupported = makeRequest({
      method: 'POST',
      url: uploadUrl('image', 'vec.svg'),
      headers: { 'content-type': 'image/svg+xml' },
      chunks: [Buffer.from('<svg/>')],
    })
    const resUnsupported = new FakeResponse()
    await handler(unsupported, resUnsupported)
    expect(resUnsupported.statusCode).toBe(415)
    expect(resUnsupported.json['code']).toBe('UNSUPPORTED_IMAGE_TYPE')

    const failing = uploadHandler(makeCtx(makeAttachments({
      async saveImages() { throw Object.assign(new Error('too big after decode'), { code: 'IMAGE_TOO_LARGE' }) },
    }).service))
    const resMapped = new FakeResponse()
    await failing(makeRequest({
      method: 'POST',
      url: uploadUrl('image', 'x.png'),
      headers: { 'content-type': 'image/png' },
      chunks: [Buffer.from([1, 2, 3])],
    }), resMapped)
    expect(resMapped.statusCode).toBe(413)
    expect(resMapped.json['code']).toBe('IMAGE_TOO_LARGE')
  })

  it('validates method, kind, name, and attachment-service availability', async () => {
    const { service } = makeAttachments()
    const handler = uploadHandler(makeCtx(service))
    const wrongMethod = new FakeResponse()
    await handler(makeRequest({ method: 'GET', url: uploadUrl('file', 'a.bin') }), wrongMethod)
    expect(wrongMethod.statusCode).toBe(405)
    expect(wrongMethod.headers['allow']).toBe('POST')

    const badKind = new FakeResponse()
    await handler(makeRequest({ method: 'POST', url: `${ATTACHMENT_UPLOAD_PATH}?name=a&kind=video` }), badKind)
    expect(badKind.statusCode).toBe(400)
    expect(badKind.json['code']).toBe('INVALID_INPUT')

    const noName = new FakeResponse()
    await handler(makeRequest({ method: 'POST', url: `${ATTACHMENT_UPLOAD_PATH}?kind=file` }), noName)
    expect(noName.statusCode).toBe(400)

    const unavailable = uploadHandler(makeCtx(undefined))
    const resUnavailable = new FakeResponse()
    await unavailable(makeRequest({ method: 'POST', url: uploadUrl('file', 'a.bin'), chunks: [Buffer.from('x')] }), resUnavailable)
    expect(resUnavailable.statusCode).toBe(503)
    expect(resUnavailable.json['code']).toBe('ATTACHMENTS_UNAVAILABLE')
  })

  it('maps unknown service failures to 500 and logs details', async () => {
    const logs: string[] = []
    const handler = uploadHandler(
      makeCtx(makeAttachments({ async saveFileStream() { throw new Error('disk exploded') } }).service),
      (detail) => logs.push(detail),
    )
    const res = new FakeResponse()
    await handler(makeRequest({ method: 'POST', url: uploadUrl('file', 'a.bin'), chunks: [Buffer.from('x')] }), res)
    expect(res.statusCode).toBe(500)
    expect(res.json['code']).toBe('INTERNAL')
    expect(logs.some((line) => line.includes('disk exploded'))).toBe(true)
  })

  it('caps images at min(maxImageBytes, maxMessageImageBytes), rejects missing content-type, and requires the full service surface', async () => {
    const { service, recorder } = makeAttachments({
      imageLimits: { maxImageBytes: 1024, maxMessageImageBytes: 8, mediaTypes: ['image/png'] },
    })
    const handler = uploadHandler(makeCtx(service))
    const tooBig = new FakeResponse()
    await handler(makeRequest({
      method: 'POST',
      url: uploadUrl('image', 'a.png'),
      headers: { 'content-type': 'image/png' },
      chunks: [Buffer.alloc(16, 1)],
    }), tooBig)
    expect(tooBig.statusCode).toBe(413)
    expect(tooBig.json['code']).toBe('IMAGE_TOO_LARGE')
    expect(recorder.imageInputs).toHaveLength(0)

    const missingType = new FakeResponse()
    await handler(makeRequest({
      method: 'POST',
      url: uploadUrl('image', 'a.png'),
      headers: {},
      chunks: [Buffer.from([1, 2, 3])],
    }), missingType)
    expect(missingType.statusCode).toBe(415)
    expect(missingType.json['code']).toBe('UNSUPPORTED_IMAGE_TYPE')

    const partial = uploadHandler({
      get(key: string) {
        return key === 'attachments' ? { imageLimits: {}, saveImages: async () => [] } : undefined
      },
    })
    const partialRes = new FakeResponse()
    await partial(makeRequest({ method: 'POST', url: uploadUrl('file', 'a.bin'), chunks: [Buffer.from('x')] }), partialRes)
    expect(partialRes.statusCode).toBe(503)
    expect(partialRes.json['code']).toBe('ATTACHMENTS_UNAVAILABLE')
  })
})

describe('attachment read route', () => {
  const imageRef: ImageAttachmentRefLike = {
    attachmentId: `sha256:${'a'.repeat(64)}`,
    mediaType: 'image/png',
    bytes: 4,
    width: 2,
    height: 2,
    name: 'shot.png',
  }

  function coreReturning(attachment: TaskAttachmentLike | null): CoreCaller {
    return {
      async call<T>(method: string, params: Record<string, unknown>): Promise<T> {
        expect(method).toBe('task.attachment_ref')
        expect(params['taskId']).toBe('task-1')
        return { attachment } as unknown as T
      },
    }
  }

  it('serves an image with content headers and supports HEAD without a body', async () => {
    const { service } = makeAttachments()
    const handler = readHandler(makeCtx(service), coreReturning({ kind: 'image', attachment: imageRef }))
    const res = new FakeResponse()
    await handler(makeRequest({ method: 'GET', url: readUrl('task-1', imageRef.attachmentId) }), res)
    expect(res.statusCode).toBe(200)
    expect(res.headers['content-type']).toBe('image/png')
    expect(res.headers['content-length']).toBe('4')
    expect(res.headers['x-content-type-options']).toBe('nosniff')
    expect(res.headers['cache-control']).toContain('immutable')
    expect([...res.body]).toEqual([1, 2, 3, 4])

    const headRes = new FakeResponse()
    await handler(makeRequest({ method: 'HEAD', url: readUrl('task-1', imageRef.attachmentId) }), headRes)
    expect(headRes.statusCode).toBe(200)
    expect(headRes.headers['content-length']).toBe('4')
    expect(headRes.body.byteLength).toBe(0)
  })

  it('streams a file with full, open-ended, suffix, and HEAD Range responses', async () => {
    const dir = await makeTempDir('tm-attach-read-')
    const filePath = join(dir, 'clip.mp4')
    const bytes = Buffer.from(Array.from({ length: 100 }, (_, i) => i))
    await writeFile(filePath, bytes)
    const ref: FileAttachmentRefLike = { attachmentId: `sha256:${'c'.repeat(64)}`, name: 'clip.mp4', bytes: bytes.byteLength }
    const { service, recorder } = makeAttachments()
    recorder.hostPaths.set(ref.attachmentId, filePath)
    const handler = readHandler(makeCtx(service), coreReturning({ kind: 'file', attachment: ref }))

    const full = new FakeResponse()
    await handler(makeRequest({ method: 'GET', url: readUrl('task-1', ref.attachmentId) }), full)
    expect(full.statusCode).toBe(200)
    expect(full.headers['content-type']).toBe('video/mp4')
    expect(full.headers['accept-ranges']).toBe('bytes')
    expect(full.headers['content-length']).toBe('100')
    expect(full.body.equals(bytes)).toBe(true)

    const ranged = new FakeResponse()
    await handler(makeRequest({ method: 'GET', url: readUrl('task-1', ref.attachmentId), headers: { range: 'bytes=10-19' } }), ranged)
    expect(ranged.statusCode).toBe(206)
    expect(ranged.headers['content-range']).toBe('bytes 10-19/100')
    expect(ranged.headers['content-length']).toBe('10')
    expect(ranged.body.equals(bytes.subarray(10, 20))).toBe(true)

    const openEnded = new FakeResponse()
    await handler(makeRequest({ method: 'GET', url: readUrl('task-1', ref.attachmentId), headers: { range: 'bytes=90-' } }), openEnded)
    expect(openEnded.statusCode).toBe(206)
    expect(openEnded.headers['content-range']).toBe('bytes 90-99/100')
    expect(openEnded.body.equals(bytes.subarray(90))).toBe(true)

    const suffix = new FakeResponse()
    await handler(makeRequest({ method: 'GET', url: readUrl('task-1', ref.attachmentId), headers: { range: 'bytes=-5' } }), suffix)
    expect(suffix.statusCode).toBe(206)
    expect(suffix.headers['content-range']).toBe('bytes 95-99/100')
    expect(suffix.body.equals(bytes.subarray(95))).toBe(true)

    const headRanged = new FakeResponse()
    await handler(makeRequest({ method: 'HEAD', url: readUrl('task-1', ref.attachmentId), headers: { range: 'bytes=0-0' } }), headRanged)
    expect(headRanged.statusCode).toBe(206)
    expect(headRanged.headers['content-range']).toBe('bytes 0-0/100')
    expect(headRanged.headers['content-length']).toBe('1')
    expect(headRanged.body.byteLength).toBe(0)

    const multiRange = new FakeResponse()
    await handler(makeRequest({ method: 'GET', url: readUrl('task-1', ref.attachmentId), headers: { range: 'bytes=0-1,4-5' } }), multiRange)
    expect(multiRange.statusCode).toBe(200)
    expect(multiRange.body.equals(bytes)).toBe(true)

    const unsatisfiable = new FakeResponse()
    await handler(makeRequest({ method: 'GET', url: readUrl('task-1', ref.attachmentId), headers: { range: 'bytes=200-' } }), unsatisfiable)
    expect(unsatisfiable.statusCode).toBe(416)
    expect(unsatisfiable.headers['content-range']).toBe('bytes */100')
    expect(unsatisfiable.json['code']).toBe('RANGE_NOT_SATISFIABLE')
  })

  it('rejects non-owned, missing, malformed, and unavailable attachment reads', async () => {
    const { service, recorder } = makeAttachments()
    const handler = readHandler(makeCtx(service), coreReturning(null))
    const notFound = new FakeResponse()
    await handler(makeRequest({ method: 'GET', url: readUrl('task-1', imageRef.attachmentId) }), notFound)
    expect(notFound.statusCode).toBe(404)

    const headNotFound = new FakeResponse()
    await handler(makeRequest({ method: 'HEAD', url: readUrl('task-1', imageRef.attachmentId) }), headNotFound)
    expect(headNotFound.statusCode).toBe(404)
    expect(headNotFound.body.byteLength).toBe(0)

    const missingParams = new FakeResponse()
    await handler(makeRequest({ method: 'GET', url: ATTACHMENT_READ_PATH }), missingParams)
    expect(missingParams.statusCode).toBe(400)
    expect(missingParams.json['code']).toBe('INVALID_INPUT')

    const wrongMethod = new FakeResponse()
    await handler(makeRequest({ method: 'POST', url: readUrl('task-1', imageRef.attachmentId) }), wrongMethod)
    expect(wrongMethod.statusCode).toBe(405)
    expect(wrongMethod.headers['allow']).toBe('GET, HEAD')

    const timeoutCore: CoreCaller = {
      async call() { throw Object.assign(new Error('timed out'), { code: 'CORE_TIMEOUT' }) },
    }
    const offline = readHandler(makeCtx(service), timeoutCore)
    const unavailable = new FakeResponse()
    await offline(makeRequest({ method: 'GET', url: readUrl('task-1', imageRef.attachmentId) }), unavailable)
    expect(unavailable.statusCode).toBe(503)
    expect(unavailable.json['code']).toBe('CORE_UNAVAILABLE')

    const noService = readHandler(makeCtx(undefined), coreReturning({ kind: 'image', attachment: imageRef }))
    const resNoService = new FakeResponse()
    await noService(makeRequest({ method: 'GET', url: readUrl('task-1', imageRef.attachmentId) }), resNoService)
    expect(resNoService.statusCode).toBe(503)
    expect(resNoService.json['code']).toBe('ATTACHMENTS_UNAVAILABLE')

    const fileRef: FileAttachmentRefLike = { attachmentId: `sha256:${'d'.repeat(64)}`, name: 'gone.mp4', bytes: 10 }
    const noHostPath = readHandler(makeCtx(service), coreReturning({ kind: 'file', attachment: fileRef }))
    const resNoPath = new FakeResponse()
    await noHostPath(makeRequest({ method: 'GET', url: readUrl('task-1', fileRef.attachmentId) }), resNoPath)
    expect(resNoPath.statusCode).toBe(404)

    const dir = await makeTempDir('tm-attach-mismatch-')
    const badPath = join(dir, 'clip.mp4')
    await writeFile(badPath, Buffer.alloc(4, 1))
    recorder.hostPaths.set(fileRef.attachmentId, badPath)
    const mismatch = new FakeResponse()
    await noHostPath(makeRequest({ method: 'GET', url: readUrl('task-1', fileRef.attachmentId) }), mismatch)
    expect(mismatch.statusCode).toBe(500)
    expect(mismatch.json['code']).toBe('ATTACHMENT_INTEGRITY')
  })

  it('maps readImage failures through attachment error codes', async () => {
    const { service } = makeAttachments({
      async readImage() { throw Object.assign(new Error('missing'), { code: 'ATTACHMENT_NOT_FOUND' }) },
    })
    const handler = readHandler(makeCtx(service), coreReturning({ kind: 'image', attachment: imageRef }))
    const res = new FakeResponse()
    await handler(makeRequest({ method: 'GET', url: readUrl('task-1', imageRef.attachmentId) }), res)
    expect(res.statusCode).toBe(404)
    expect(res.json['code']).toBe('ATTACHMENT_NOT_FOUND')
  })

  it('forwards both lookup parameters to the ownership RPC and rejects unknown kinds', async () => {
    let seen: Record<string, unknown> | undefined
    const core: CoreCaller = {
      async call<T>(method: string, params: Record<string, unknown>): Promise<T> {
        expect(method).toBe('task.attachment_ref')
        seen = params
        return { attachment: null } as unknown as T
      },
    }
    const { service } = makeAttachments()
    const handler = readHandler(makeCtx(service), core)
    const id = `sha256:${'e'.repeat(64)}`
    const res = new FakeResponse()
    await handler(makeRequest({ method: 'GET', url: readUrl('task-9', id) }), res)
    expect(res.statusCode).toBe(404)
    expect(seen).toEqual({ taskId: 'task-9', attachmentId: id })

    const unknownCore: CoreCaller = {
      async call<T>(): Promise<T> {
        return { attachment: { kind: 'video', attachment: imageRef } } as unknown as T
      },
    }
    const odd = readHandler(makeCtx(service), unknownCore)
    const oddRes = new FakeResponse()
    await odd(makeRequest({ method: 'GET', url: readUrl('task-1', imageRef.attachmentId) }), oddRes)
    expect(oddRes.statusCode).toBe(400)
    expect(oddRes.json['code']).toBe('INVALID_INPUT')
  })

  it('answers full-file HEAD, malformed Range 416, missing stored bytes 404, and non-video MIME over Range requests', async () => {
    const dir = await makeTempDir('tm-attach-edge-')
    const filePath = join(dir, 'notes.bin')
    const bytes = Buffer.from('0123456789')
    await writeFile(filePath, bytes)
    const ref: FileAttachmentRefLike = { attachmentId: `sha256:${'f'.repeat(64)}`, name: 'notes.bin', bytes: 10 }
    const { service, recorder } = makeAttachments()
    recorder.hostPaths.set(ref.attachmentId, filePath)
    const handler = readHandler(makeCtx(service), coreReturning({ kind: 'file', attachment: ref }))

    const head = new FakeResponse()
    await handler(makeRequest({ method: 'HEAD', url: readUrl('task-1', ref.attachmentId) }), head)
    expect(head.statusCode).toBe(200)
    expect(head.headers['content-length']).toBe('10')
    expect(head.headers['content-type']).toBe('application/octet-stream')
    expect(head.body.byteLength).toBe(0)

    const badRange = new FakeResponse()
    await handler(makeRequest({
      method: 'GET',
      url: readUrl('task-1', ref.attachmentId),
      headers: { range: 'bytes=abc' },
    }), badRange)
    expect(badRange.statusCode).toBe(416)
    expect(badRange.headers['content-range']).toBe('bytes */10')
    expect(badRange.json['code']).toBe('RANGE_NOT_SATISFIABLE')

    const mkvRef: FileAttachmentRefLike = { attachmentId: `sha256:${'1'.repeat(64)}`, name: 'Clip.MKV', bytes: 10 }
    recorder.hostPaths.set(mkvRef.attachmentId, filePath)
    const mkvHandler = readHandler(makeCtx(service), coreReturning({ kind: 'file', attachment: mkvRef }))
    const mkvRes = new FakeResponse()
    await mkvHandler(makeRequest({ method: 'GET', url: readUrl('task-1', mkvRef.attachmentId) }), mkvRes)
    expect(mkvRes.statusCode).toBe(200)
    expect(mkvRes.headers['content-type']).toBe('video/x-matroska')

    const goneRef: FileAttachmentRefLike = { attachmentId: `sha256:${'2'.repeat(64)}`, name: 'gone.mp4', bytes: 10 }
    recorder.hostPaths.set(goneRef.attachmentId, join(dir, 'missing.mp4'))
    const goneHandler = readHandler(makeCtx(service), coreReturning({ kind: 'file', attachment: goneRef }))
    const goneRes = new FakeResponse()
    await goneHandler(makeRequest({ method: 'GET', url: readUrl('task-1', goneRef.attachmentId) }), goneRes)
    expect(goneRes.statusCode).toBe(404)
  })
})

describe('attachment routes over real HTTP', () => {
  function coreFor(attachment: TaskAttachmentLike): CoreCaller {
    return {
      async call<T>(method: string, params: Record<string, unknown>): Promise<T> {
        expect(method).toBe('task.attachment_ref')
        expect(params['taskId']).toBe('task-1')
        return { attachment } as unknown as T
      },
    }
  }

  async function withHttpServer(
    handler: (req: IncomingMessage, res: ServerResponse) => Promise<void>,
    run: (baseUrl: string) => Promise<void>,
  ): Promise<void> {
    const server = createServer((req, res) => {
      void handler(req, res).catch(() => {
        if (!res.headersSent) res.writeHead(500)
        res.end()
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo
    try {
      await run(`http://127.0.0.1:${port}`)
    } finally {
      await new Promise<void>((resolve) => {
        server.close(() => resolve())
        server.closeAllConnections()
      })
    }
  }

  it('streams a 600KiB file upload and serves Range/HEAD reads through ServerResponse', async () => {
    const { service, recorder } = makeAttachments()
    const upload = uploadHandler(makeCtx(service)) as unknown as (req: IncomingMessage, res: ServerResponse) => Promise<void>
    const payload = Buffer.alloc(600 * 1024, 9)
    await withHttpServer(upload, async (baseUrl) => {
      const reply = await sendHttp(`${baseUrl}${uploadUrl('file', 'clip 01.mp4')}`, {
        method: 'POST',
        headers: { 'content-type': 'video/mp4' },
        body: payload,
      })
      expect(reply.status).toBe(200)
      expect(JSON.parse(reply.body.toString('utf8'))).toMatchObject({ kind: 'file', attachment: { bytes: 600 * 1024 } })
      expect(recorder.fileInputs).toHaveLength(1)
      expect(recorder.fileInputs[0]?.chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0)).toBe(600 * 1024)
    })

    const dir = await makeTempDir('tm-attach-http-')
    const bytes = Buffer.from(Array.from({ length: 100 }, (_, i) => i))
    const filePath = join(dir, 'clip.mp4')
    await writeFile(filePath, bytes)
    const ref: FileAttachmentRefLike = { attachmentId: `sha256:${'3'.repeat(64)}`, name: 'clip.mp4', bytes: bytes.byteLength }
    recorder.hostPaths.set(ref.attachmentId, filePath)
    const read = readHandler(makeCtx(service), coreFor({ kind: 'file', attachment: ref })) as unknown as (req: IncomingMessage, res: ServerResponse) => Promise<void>
    await withHttpServer(read, async (baseUrl) => {
      const full = await sendHttp(`${baseUrl}${readUrl('task-1', ref.attachmentId)}`)
      expect(full.status).toBe(200)
      expect(full.headers['content-type']).toBe('video/mp4')
      expect(full.headers['content-length']).toBe('100')
      expect(full.body.equals(bytes)).toBe(true)

      const ranged = await sendHttp(`${baseUrl}${readUrl('task-1', ref.attachmentId)}`, {
        headers: { range: 'bytes=10-19' },
      })
      expect(ranged.status).toBe(206)
      expect(ranged.headers['content-range']).toBe('bytes 10-19/100')
      expect(ranged.body.equals(bytes.subarray(10, 20))).toBe(true)

      const head = await sendHttp(`${baseUrl}${readUrl('task-1', ref.attachmentId)}`, { method: 'HEAD' })
      expect(head.status).toBe(200)
      expect(head.headers['content-length']).toBe('100')
      expect(head.body.byteLength).toBe(0)
    })
  })

  it('aborts saveFileStream when the client drops an in-flight upload and settles the handler', async () => {
    let capturedSignal: AbortSignal | undefined
    const service: AttachmentsServiceLike = {
      imageLimits: {},
      async saveImages() { return [] },
      async readImage(ref) { return { ref, data: new Uint8Array([1]) } },
      saveFileStream(input) {
        capturedSignal = input.signal
        return new Promise<FileAttachmentRefLike>((_resolve, reject) => {
          input.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
          void (async () => {
            try {
              for await (const chunk of input.data) void chunk
              reject(new Error('stream ended without abort'))
            } catch (error) {
              reject(error instanceof Error ? error : new Error(String(error)))
            }
          })()
        })
      },
      fileHostPath() { return undefined },
    }
    const upload = uploadHandler(makeCtx(service)) as unknown as (req: IncomingMessage, res: ServerResponse) => Promise<void>
    let resolveHandler: (() => void) | undefined
    const handlerSettled = new Promise<void>((resolve) => { resolveHandler = resolve })
    const server = createServer((req, res) => {
      void upload(req, res).catch(() => {}).finally(() => resolveHandler?.())
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo
    try {
      const req = httpRequest(`http://127.0.0.1:${port}${uploadUrl('file', 'big.mp4')}`, {
        method: 'POST',
        headers: { 'content-type': 'video/mp4' },
      })
      req.on('error', () => {})
      req.write(Buffer.alloc(64 * 1024, 1))
      await waitUntil(() => capturedSignal !== undefined)
      req.destroy()
      await Promise.race([
        handlerSettled,
        new Promise<never>((_resolve, reject) => setTimeout(() => reject(new Error('handler did not settle after client abort')), 2_000)),
      ])
      expect(capturedSignal?.aborted).toBe(true)
    } finally {
      await new Promise<void>((resolve) => {
        server.close(() => resolve())
        server.closeAllConnections()
      })
    }
  })
})

describe('attachment helpers', () => {
  it('parses single byte ranges and rejects malformed or unsatisfiable specs', () => {
    expect(DEFAULT_IMAGE_MAX_BYTES).toBe(50 * 1024 * 1024)
    expect(parseRangeHeader(undefined, 100)).toBeNull()
    expect(parseRangeHeader('bytes=0-9', 100)).toEqual({ start: 0, end: 9 })
    expect(parseRangeHeader('bytes=10-', 100)).toEqual({ start: 10, end: 99 })
    expect(parseRangeHeader('bytes=-10', 100)).toEqual({ start: 90, end: 99 })
    expect(parseRangeHeader('bytes=-200', 100)).toEqual({ start: 0, end: 99 })
    expect(parseRangeHeader('bytes=99-200', 100)).toEqual({ start: 99, end: 99 })
    expect(parseRangeHeader('bytes=100-', 100)).toBe('invalid')
    expect(parseRangeHeader('bytes=10-5', 100)).toBe('invalid')
    expect(parseRangeHeader('bytes=abc', 100)).toBe('invalid')
    expect(parseRangeHeader('bytes=-0', 100)).toBe('invalid')
    expect(parseRangeHeader('bytes=0-', 0)).toBe('invalid')
    expect(parseRangeHeader('items=0-1', 100)).toBeNull()
    expect(parseRangeHeader('bytes=0-1,5-6', 100)).toBeNull()
  })

  it('maps video and image MIME types from filenames and sanitizes upload names', () => {
    expect(mimeTypeForFilename('clip.MP4')).toBe('video/mp4')
    expect(mimeTypeForFilename('movie.webm')).toBe('video/webm')
    expect(mimeTypeForFilename('take.mov')).toBe('video/quicktime')
    expect(mimeTypeForFilename('shot.png')).toBe('image/png')
    expect(mimeTypeForFilename('archive.unknown')).toBe('application/octet-stream')
    expect(mimeTypeForFilename('noext')).toBe('application/octet-stream')

    expect(sanitizeAttachmentName('C:\\tmp\\a b.mp4')).toBe('a b.mp4')
    expect(sanitizeAttachmentName('/home/x/../../secret.png')).toBe('secret.png')
    expect(sanitizeAttachmentName('bad\u0000name\u001f.mp4')).toBe('badname.mp4')
    expect(sanitizeAttachmentName('  ...  ')).toBe('file')
    const long = sanitizeAttachmentName(`${'x'.repeat(300)}.bin`)
    expect(Buffer.byteLength(long, 'utf8')).toBeLessThanOrEqual(255)
  })
})
