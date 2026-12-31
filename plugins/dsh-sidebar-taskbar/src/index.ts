/**
 * Thin DSH host boundary for the sidebar task bar: wires the Cordis webServer
 * route and lifecycle, forwarding raw HTTP requests to the Rust sidecar
 * (`store.ts` / `rust/`) which owns routing, validation, and SQLite storage.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { DoneStore } from './store.ts'

export const inject = ['webServer']
export const DONE_PATH = '/plugins/dsh-sidebar-taskbar/done'
export const JOBS_PATH = '/plugins/dsh-sidebar-taskbar/jobs'
const MAX_BODY_BYTES = 512 * 1024
const WARMUP_DELAY_MS = 1500
const WARMUP_CONCURRENCY = 2
const WARMUP_MAX_SESSIONS = 25

interface WarmSessionController {
  warmSessionTail?(sessionId: string, signal?: AbortSignal): Promise<boolean>
}

interface WebServer {
  register(route: {
    kind: 'exact'
    path: string
    handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>
  }): () => void
}

interface JobEventLike {
  readonly type: string
  readonly job?: { readonly id: string; readonly owner?: string; readonly status: string }
}

/** Structural face of the Host job registry this route reads. */
interface JobsHost {
  readonly events: {
    subscribe(filter: { owners: 'all' }, listener: (event: JobEventLike) => void): () => void
  }
}

type HomePath = (...segments: string[]) => string

export interface TaskbarHostConfig {
  readonly core?: string
  readonly warmupDelayMs?: number
}

async function readRawBody(req: IncomingMessage): Promise<{ body: string; bodyTooLarge: boolean }> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    const part = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : (chunk as Buffer)
    size += part.length
    if (size > MAX_BODY_BYTES) return { body: '', bodyTooLarge: true }
    chunks.push(part)
  }
  return { body: Buffer.concat(chunks).toString('utf8'), bodyTooLarge: false }
}

export function apply(ctx: Context, config?: TaskbarHostConfig): void {
  const home = ctx.get('dshHomePath') as HomePath | undefined
  const webServer = ctx.get('webServer') as WebServer | undefined
  if (typeof home !== 'function' || webServer === undefined) {
    ctx.logger.warn('dsh-sidebar-taskbar: dshHomePath or webServer unavailable; persistence route skipped')
    return
  }
  // Session ids that own at least one running/stopping background job.
  const busyOwners = new Map<string, Set<string>>()
  ctx.inject(['jobs'], (jobsCtx) => {
    const jobs = jobsCtx.get('jobs') as JobsHost | undefined
    if (jobs === undefined) return
    jobsCtx.effect(() => jobs.events.subscribe({ owners: 'all' }, (event) => {
      const job = event.job
      if (job === undefined || job.owner === undefined) return
      const live = job.status === 'running' || job.status === 'stopping'
      const owned = busyOwners.get(job.owner)
      if (live) {
        if (owned === undefined) busyOwners.set(job.owner, new Set([job.id]))
        else owned.add(job.id)
      } else if (owned !== undefined) {
        owned.delete(job.id)
        if (owned.size === 0) busyOwners.delete(job.owner)
      }
    }), 'dsh-sidebar-taskbar: track busy jobs')
  })
  ctx.effect(() => webServer.register({
    kind: 'exact',
    path: JOBS_PATH,
    handler: (req, res) => {
      if ((req.method ?? '') !== 'GET') {
        res.writeHead(405, {
          allow: 'GET',
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store',
        })
        res.end(JSON.stringify({ error: 'method not allowed' }))
        return
      }
      res.writeHead(200, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
      })
      res.end(JSON.stringify({ sessions: [...busyOwners.keys()] }))
    },
  }), 'dsh-sidebar-taskbar: jobs route')
  const store = new DoneStore(home('taskbar.db'), config?.core)
  ctx.effect(() => () => store.close(), 'dsh-sidebar-taskbar: close the done store')
  ctx.inject(['sessionController'], (warmCtx) => {
    const controller = warmCtx.get('sessionController') as WarmSessionController | undefined
    if (typeof controller?.warmSessionTail !== 'function') return
    const abort = new AbortController()
    const timer = setTimeout(() => {
      void (async () => {
        try {
          const state = await store.read()
          if (abort.signal.aborted) return
          const ids = state.shown.slice(0, WARMUP_MAX_SESSIONS)
          if (ids.length === 0) return
          let cursor = 0
          let warmed = 0
          const worker = async (): Promise<void> => {
            while (!abort.signal.aborted && cursor < ids.length) {
              const id = ids[cursor++]!
              try {
                if (await controller.warmSessionTail!(id, abort.signal)) warmed++
              } catch {
                // Best-effort startup warmup: ignore missing/corrupt sessions.
              }
            }
          }
          await Promise.all(Array.from({ length: Math.min(WARMUP_CONCURRENCY, ids.length) }, worker))
          if (!abort.signal.aborted && warmed > 0) {
            ctx.logger.info(`dsh-sidebar-taskbar: warmed ${String(warmed)}/${String(ids.length)} taskbar sessions`)
          }
        } catch {
          // Best-effort startup warmup; route handler remains authoritative.
        }
      })()
    }, config?.warmupDelayMs ?? WARMUP_DELAY_MS)
    timer.unref?.()
    warmCtx.effect(() => () => {
      clearTimeout(timer)
      abort.abort()
    }, 'dsh-sidebar-taskbar: cancel startup warmup')
  })
  ctx.effect(() => webServer.register({
    kind: 'exact',
    path: DONE_PATH,
    handler: async (req, res) => {
      try {
        const rawCt = req.headers['content-type']
        const contentType = Array.isArray(rawCt) ? rawCt[0] : rawCt
        const { body, bodyTooLarge } = await readRawBody(req)
        const reply = await store.handleHttp({
          method: req.method ?? '',
          contentType,
          body,
          bodyTooLarge,
        })
        if (res.headersSent || res.writableEnded) return
        for (const [name, value] of reply.headers) res.setHeader(name, value)
        res.writeHead(reply.status)
        res.end(reply.body)
      } catch (error: unknown) {
        const detail = error instanceof Error ? error.message : String(error)
        ctx.logger.error(`dsh-sidebar-taskbar: persistence failed: ${detail}`)
        if (res.headersSent || res.writableEnded) return
        const unavailable = detail.includes('store is closed')
        res.writeHead(unavailable ? 503 : 500, {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store',
        })
        res.end(JSON.stringify({
          error: unavailable ? 'taskbar store unavailable' : 'taskbar store failed',
        }))
      }
    },
  }), 'dsh-sidebar-taskbar: done route')
}
