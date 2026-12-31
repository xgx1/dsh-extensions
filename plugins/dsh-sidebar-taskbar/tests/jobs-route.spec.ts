import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { IncomingMessage, ServerResponse } from 'node:http'
import * as hostPlugin from '../src/index.ts'
import { JOBS_PATH } from '../src/index.ts'

type RouteHandler = (req: IncomingMessage, res: ServerResponse) => void | Promise<void>
type Listener = (event: unknown) => void

interface Reply {
  status: number
  body: string
  headers: Record<string, unknown>
}

function fakeResponse(): { res: ServerResponse; reply: () => Reply } {
  let status = 0
  let body = ''
  let sent = false
  const headers: Record<string, unknown> = {}
  const res = {
    headersSent: false,
    writableEnded: false,
    writeHead(code: number, hdrs?: Record<string, unknown>) {
      status = code
      for (const [name, value] of Object.entries(hdrs ?? {})) headers[name.toLowerCase()] = value
      return res
    },
    setHeader(name: string, value: unknown) { headers[name.toLowerCase()] = value },
    end(text?: string) {
      body = text ?? ''
      sent = true
      res.writableEnded = true
    },
  }
  return { res: res as unknown as ServerResponse, reply: () => ({ status, body, headers }) }
}

interface Harness {
  get: (method?: string) => Promise<Reply>
  emit: (job: unknown) => void
  filter: () => unknown
  dispose: () => Promise<void>
}

const cleanups: Array<() => Promise<void>> = []

async function start(jobsPresent = true): Promise<Harness> {
  const dir = await mkdtemp(join(tmpdir(), 'taskbar-jobs-'))
  const routes = new Map<string, RouteHandler>()
  const listeners = new Set<Listener>()
  let filter: unknown
  const ctx = new Context()
  ctx.provide('webServer', {
    register(route: { kind: 'exact'; path: string; handler: RouteHandler }) {
      routes.set(route.path, route.handler)
      return () => { routes.delete(route.path) }
    },
  })
  ctx.provide('dshHomePath', (...segments: string[]) => join(dir, ...segments))
  if (jobsPresent) {
    ctx.provide('jobs', {
      events: {
        subscribe(asked: unknown, listener: Listener) {
          filter = asked
          listeners.add(listener)
          return () => { listeners.delete(listener) }
        },
      },
    })
  }
  const fork = ctx.plugin(hostPlugin, {})
  await fork

  let disposed = false
  const dispose = async (): Promise<void> => {
    if (disposed) return
    disposed = true
    await fork.dispose()
    await ctx.fiber.dispose()
    await rm(dir, { recursive: true, force: true })
  }
  cleanups.push(dispose)
  return {
    async get(method = 'GET') {
      const handler = routes.get(JOBS_PATH)
      if (handler === undefined) throw new Error('jobs route missing')
      const { res, reply } = fakeResponse()
      await handler({ method } as IncomingMessage, res)
      return reply()
    },
    emit(job) {
      for (const listener of [...listeners]) listener({ type: 'registered', job })
    },
    filter: () => filter,
    dispose,
  }
}

afterEach(async () => {
  await Promise.all(cleanups.splice(0).map(fn => fn()))
})

describe('host jobs activity route', () => {
  it('lists session ids with running or stopping jobs, ignoring unowned and settled jobs', async () => {
    const h = await start()
    expect(h.filter()).toEqual({ owners: 'all' })
    expect(JSON.parse((await h.get()).body)).toEqual({ sessions: [] })

    h.emit({ id: 'j1', owner: 's1', status: 'running' })
    h.emit({ id: 'j2', owner: 's1', status: 'stopping' })
    h.emit({ id: 'j3', owner: 's2', status: 'running' })
    h.emit({ id: 'j4', status: 'running' })
    expect(new Set(JSON.parse((await h.get()).body).sessions)).toEqual(new Set(['s1', 's2']))

    h.emit({ id: 'j1', owner: 's1', status: 'completed' })
    expect(new Set(JSON.parse((await h.get()).body).sessions)).toEqual(new Set(['s1', 's2']))
    h.emit({ id: 'j2', owner: 's1', status: 'failed' })
    h.emit({ id: 'j3', owner: 's2', status: 'killed' })
    expect(JSON.parse((await h.get()).body)).toEqual({ sessions: [] })
  })

  it('answers 405 for non-GET requests', async () => {
    const h = await start()
    const reply = await h.get('POST')
    expect(reply.status).toBe(405)
    expect(reply.headers.allow).toBe('GET')
  })

  it('still serves an empty list without the jobs service', async () => {
    const h = await start(false)
    const reply = await h.get()
    expect(reply.status).toBe(200)
    expect(JSON.parse(reply.body)).toEqual({ sessions: [] })
  })
})
