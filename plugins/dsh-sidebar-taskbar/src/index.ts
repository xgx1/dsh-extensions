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
const MAX_BODY_BYTES = 512 * 1024

interface WebServer {
  register(route: {
    kind: 'exact'
    path: string
    handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>
  }): () => void
}

type HomePath = (...segments: string[]) => string

export interface TaskbarHostConfig {
  readonly core?: string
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
  const store = new DoneStore(home('taskbar.db'), config?.core)
  ctx.effect(() => () => store.close(), 'dsh-sidebar-taskbar: close the done store')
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
