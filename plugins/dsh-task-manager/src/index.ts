/**
 * dsh-task-manager — host bundle entry.
 *
 * The plugin's whole brain lives in the Rust core (`rust/`, one stdio child
 * process). This file is the DSH boundary only:
 *
 * - starts the core and wires its 14 host callbacks to cordis services
 * - publishes the `taskManager` service (kept for GUI/tool compatibility)
 * - registers all 18 `/plugins/dsh-task-manager/*` routes, each of which is one
 *   `http.handle` round trip (the core owns status codes, bodies and headers)
 * - drives the 3-minute reconcile sweep (a POST: GET must never write)
 *
 * ADR-0004: this entry registers NO tools and provides NO tool definitions;
 * the preset row `dsh-task-manager/tools` owns that surface.
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'
import { leaseCore, type CoreClient } from './core.ts'
import { createHostBridge, type HostServices } from './host-bridge.ts'
import { createTaskManagerProxy } from './service.ts'
import { TASK_MANAGER_SERVICE, type TaskManagerService } from './service.ts'

export const name = 'dsh-task-manager'

/** Plugin config: where the core keeps `task-manager.db` (default `$DSH_HOME/task-manager`). */
export interface Config {
  stateDir?: string;
}

interface IncomingResponse {
  status: number;
  contentType: string;
  body: string;
  headers: Array<[string, string]>;
}

/** Mirrors the Rust router's `MAX_BODY_BYTES` (1 MB) so oversized requests stop in Node. */
const MAX_BODY_BYTES = 1_000_000;

class BodyTooLargeError extends Error {
  constructor() {
    super('request body is too large');
  }
}

/** Read the request body as text, failing fast once `MAX_BODY_BYTES` is exceeded. */
async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    total += buf.byteLength;
    if (total > MAX_BODY_BYTES) throw new BodyTooLargeError();
    chunks.push(buf);
  }
  return Buffer.concat(chunks, total).toString('utf8');
}

/** Register one forwarder: TS collects the request bytes, the core answers them. */
function forwarder(core: CoreClient) {
  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const url = new URL(req.url ?? '/', 'http://dsh.invalid');
    let body = '';
    try {
      body = await readBody(req);
    } catch (error) {
      if (error instanceof BodyTooLargeError) {
        res.writeHead(413, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
        res.end(JSON.stringify({ error: 'request body is too large', code: 'PAYLOAD_TOO_LARGE' }));
        return;
      }
      res.writeHead(400, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(JSON.stringify({ error: 'failed to read request body', code: 'INVALID_INPUT' }));
      return;
    }
    const accept = typeof req.headers['accept'] === 'string' ? req.headers['accept'] : undefined;
    try {
      const answer = await core.call<IncomingResponse>('http.handle', {
        method: req.method ?? 'GET',
        path: url.pathname,
        query: url.search.startsWith('?') ? url.search.slice(1) : url.search,
        ...(accept === undefined ? {} : { accept }),
        body,
      });
      const headers: Record<string, string> = {
        'content-type': answer.contentType,
        'cache-control': 'no-store',
      };
      for (const [key, value] of answer.headers) headers[key] = value;
      res.writeHead(answer.status, headers);
      res.end(answer.body);
    } catch (error) {
      const shaped = error as { code?: unknown; message?: unknown; status?: unknown };
      const status = typeof shaped.status === 'number' ? shaped.status : 500;
      const code = typeof shaped.code === 'string' ? shaped.code : 'INTERNAL';
      const message = error instanceof Error ? error.message : String(error);
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(JSON.stringify({ error: message, code }));
    }
  };
}

/** Reconcile sweep cadence: every 3 minutes, the historical interval. */
const RECONCILE_INTERVAL_MS = 180_000;

export async function apply(ctx: Context, config?: Config): Promise<void> {
  // Lease the process-wide core: every preset row tools entry joins this child.
  const lease = leaseCore({ stateDir: config?.stateDir });
  const core = lease.client;
  const services: HostServices = {
    agents: () => ctx.get('agents') as never,
    sessions: () => ctx.get('sessions') as never,
    sessionQuery: () => ctx.get('sessionQuery') as never,
    sessionController: () => ctx.get('sessionController') as never,
    subagents: () => ctx.get('subagents') as never,
    workspaces: () => (ctx.get('workspaceRegistry') ?? ctx.get('workspace')) as never,
    storageDomain: () => ctx.get('storageDomain') as never,
  };
  lease.hostRequest(createHostBridge(services), 'host');

  // The service is a pure forwarder: the GUI keeps one stable `taskManager` face.
  ctx.provide(TASK_MANAGER_SERVICE, createTaskManagerProxy(core));
  ctx.effect(() => () => {
    lease.release();
  }, 'task-manager: core lease');

  // The core advertises its own routes, so TS registration cannot drift from Rust.
  let routes: string[] = [];
  try {
    routes = await core.call<string[]>('http.routes', {});
  } catch {
    routes = [];
  }

  let registered = false;
  const registerRoutes = (): void => {
    if (registered) return;
    const webServer = (ctx.get('webServer') ?? ctx.get('httpServer')) as
      | { register(route: { kind: 'exact'; path: string; handler: (req: IncomingMessage, res: ServerResponse) => Promise<void> }): () => void }
      | undefined;
    if (webServer === undefined) return;
    registered = true;
    const handle = forwarder(core);
    for (const path of routes) {
      ctx.effect(() => webServer.register({ kind: 'exact', path, handler: handle }), `task-manager: ${path}`);
    }
  };
  registerRoutes();
  ctx.inject(['webServer'], registerRoutes);

  // Reconcile sweep (ADR-0014): POST, because a GET must never mutate cards.
  const reconcilePath = routes.find((path) => path.endsWith('/reconcile'));
  if (reconcilePath !== undefined) {
    ctx.effect(() => {
      const timer = setInterval(() => {
        void core
          .call('http.handle', { method: 'POST', path: reconcilePath, query: '', body: '' })
          .catch(() => undefined);
      }, RECONCILE_INTERVAL_MS);
      timer.unref?.();
      return () => clearInterval(timer);
    }, 'task-manager: reconcile timer');
  }
}
