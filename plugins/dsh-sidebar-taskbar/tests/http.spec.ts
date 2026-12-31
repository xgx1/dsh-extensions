import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { existsSync } from 'node:fs'
import { createServer, request as httpRequest, type IncomingHttpHeaders, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as hostPlugin from '../src/index.ts'
import { DONE_PATH } from '../src/index.ts'

const CORE = fileURLToPath(new URL('../rust/target/release/dsh-sidebar-taskbar-core', import.meta.url))
const hasCore = existsSync(CORE)

type RouteHandler = (req: IncomingMessage, res: ServerResponse) => void | Promise<void>

interface SimpleResponse {
  status: number
  headers: IncomingHttpHeaders
  text: string
  json: <T = unknown>() => T
}

// Use node:http directly so OS ephemeral ports never hit undici's WHATWG bad-port list (e.g. 5060/6000/10080).
function send(url: string, init: { method?: string; headers?: Record<string, string>; body?: string } = {}): Promise<SimpleResponse> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(url, { method: init.method ?? 'GET', headers: init.headers }, (incoming) => {
      const chunks: Buffer[] = []
      incoming.on('data', (c: Buffer) => chunks.push(c))
      incoming.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        resolve({ status: incoming.statusCode ?? 0, headers: incoming.headers, text, json: <T>() => JSON.parse(text) as T })
      })
    })
    req.on('error', reject)
    if (init.body !== undefined) req.write(init.body)
    req.end()
  })
}

interface Harness {
  baseUrl: string
  ctx: Context
  dispose: () => Promise<void>
  hasRoute: () => boolean
  errors: string[]
  warnings: string[]
}

const cleanups: Array<() => Promise<void>> = []

async function startHarness(options: { core?: string; provideHome?: boolean } = {}): Promise<Harness> {
  const dir = await mkdtemp(join(tmpdir(), 'taskbar-http-'))
  const routes = new Map<string, RouteHandler>()
  const errors: string[] = []
  const warnings: string[] = []

  const server: Server = createServer((req, res) => {
    const p = (req.url ?? '').split('?', 1)[0] ?? ''
    const handler = routes.get(p)
    if (handler === undefined) {
      res.writeHead(404)
      res.end()
      return
    }
    void Promise.resolve(handler(req, res))
  })

  await new Promise<void>(resolve => { server.listen(0, '127.0.0.1', resolve) })
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('expected TCP port')
  const baseUrl = `http://127.0.0.1:${address.port}`

  const ctx = new Context()
  vi.spyOn(ctx.logger, 'error').mockImplementation((...args: unknown[]) => {
    errors.push(args.map(String).join(' '))
  })
  vi.spyOn(ctx.logger, 'warn').mockImplementation((...args: unknown[]) => {
    warnings.push(args.map(String).join(' '))
  })

  ctx.provide('webServer', {
    register(route: { kind: 'exact'; path: string; handler: RouteHandler }) {
      routes.set(route.path, route.handler)
      return () => { routes.delete(route.path) }
    },
  })
  if (options.provideHome !== false) {
    ctx.provide('dshHomePath', (...segments: string[]) => join(dir, ...segments))
  }

  const fork = ctx.plugin(hostPlugin, options.core !== undefined ? { core: options.core } : {})
  await fork

  let cleaned = false
  const dispose = async (): Promise<void> => {
    if (cleaned) return
    cleaned = true
    await fork.dispose()
    await ctx.fiber.dispose()
    await new Promise<void>(resolve => { server.close(() => { resolve() }) })
    await rm(dir, { recursive: true, force: true })
  }
  cleanups.push(dispose)

  return {
    baseUrl,
    ctx,
    dispose,
    hasRoute: () => routes.has(DONE_PATH),
    errors,
    warnings,
  }
}

afterEach(async () => {
  await Promise.all(cleanups.splice(0).map(fn => fn()))
})

describe.skipIf(!hasCore)('host HTTP persistence route', () => {
  it('round-trips GET/PUT and trims + deduplicates IDs', async () => {
    const h = await startHarness({ core: CORE })
    const initial = await send(h.baseUrl + DONE_PATH)
    expect(initial.status).toBe(200)
    expect(initial.headers['cache-control']).toBe('no-store')
    expect(initial.json()).toEqual({ shown: [], unread: [] })

    const put = await send(h.baseUrl + DONE_PATH, {
      method: 'PUT',
      headers: { 'content-type': 'application/json; charset=utf-8' },
      body: JSON.stringify({ shown: ['  s1  ', 's1', 's2'], unread: ['s2', ' s2 '] }),
    })
    expect(put.status).toBe(200)
    expect(put.json()).toEqual({ ok: true })

    const after = await send(h.baseUrl + DONE_PATH)
    expect(after.status).toBe(200)
    const body = after.json<{ shown: string[]; unread: string[] }>()
    expect(body.shown.sort()).toEqual(['s1', 's2'])
    expect(body.unread.sort()).toEqual(['s2'])
  })

  it('returns 405 with Allow: GET, PUT on unsupported methods', async () => {
    const h = await startHarness({ core: CORE })
    for (const method of ['POST', 'DELETE', 'PATCH']) {
      const res = await send(h.baseUrl + DONE_PATH, { method })
      expect(res.status).toBe(405)
      expect(res.headers.allow).toBe('GET, PUT')
    }
  })

  it('returns 415 on PUT with non-JSON content-type, and allows omitted content-type', async () => {
    const h = await startHarness({ core: CORE })
    const bad = await send(h.baseUrl + DONE_PATH, {
      method: 'PUT',
      headers: { 'content-type': 'text/plain' },
      body: JSON.stringify({ shown: ['a'], unread: [] }),
    })
    expect(bad.status).toBe(415)

    const res = await send(h.baseUrl + DONE_PATH, {
      method: 'PUT',
      body: JSON.stringify({ shown: ['a'], unread: [] }),
    })
    expect(res.status).toBe(200)
  })

  it('returns 400 on malformed JSON, bad schema, empty/whitespace/control/oversize IDs', async () => {
    const h = await startHarness({ core: CORE })
    const badBodies = [
      '',
      '{not json',
      '[]',
      JSON.stringify({ shown: 'not-array', unread: [] }),
      JSON.stringify({ shown: [''], unread: [] }),
      JSON.stringify({ shown: ['   '], unread: [] }),
      JSON.stringify({ shown: ['bad\nid'], unread: [] }),
      JSON.stringify({ shown: ['bad\0id'], unread: [] }),
      JSON.stringify({ shown: ['x'.repeat(257)], unread: [] }),
      JSON.stringify({ shown: Array.from({ length: 501 }, (_, i) => `id-${i}`), unread: [] }),
    ]
    for (const body of badBodies) {
      const res = await send(h.baseUrl + DONE_PATH, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body,
      })
      expect(res.status, `expected 400 for ${body.slice(0, 40)}`).toBe(400)
    }
  })

  it('returns 413 when PUT body exceeds 512 KiB', async () => {
    const h = await startHarness({ core: CORE })
    const hugeBody = JSON.stringify({ shown: ['a'.repeat(520 * 1024)], unread: [] })
    const res = await send(h.baseUrl + DONE_PATH, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: hugeBody,
    })
    expect(res.status).toBe(413)
  })

  it('sanitizes 500 on sidecar failure without leaking host binary path and logs host-side', async () => {
    const secretBin = '/secret-host-path/missing-dsh-sidebar-taskbar-core'
    const h = await startHarness({ core: secretBin })
    const res = await send(h.baseUrl + DONE_PATH)
    expect(res.status).toBe(500)
    expect(res.text).not.toContain(secretBin)
    expect(res.json()).toEqual({ error: 'taskbar store failed' })
    expect(h.errors.some(msg => msg.includes(secretBin))).toBe(true)
  })

  it('unregisters the route and closes the sidecar on Cordis dispose', async () => {
    const h = await startHarness({ core: CORE })
    expect(h.hasRoute()).toBe(true)
    const put = await send(h.baseUrl + DONE_PATH, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ shown: ['persisted'], unread: ['persisted'] }),
    })
    expect(put.status).toBe(200)
    await h.dispose()
    expect(h.hasRoute()).toBe(false)
  })

  it('warns and skips registration when dshHomePath is unavailable', async () => {
    const h = await startHarness({ provideHome: false })
    expect(h.hasRoute()).toBe(false)
    expect(h.warnings.length).toBeGreaterThan(0)
  })
})
