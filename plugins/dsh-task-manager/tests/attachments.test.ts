/**
 * Unit tests for the streaming attachment routes (upload + Range read).
 */
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import type { IncomingMessage } from 'node:http'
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
