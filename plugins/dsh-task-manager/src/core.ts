/**
 * dsh-task-manager — the stdio RPC client that fronts the Rust core.
 *
 * The whole task-manager brain lives in one long-lived child process
 * (`dsh-task-manager-core`), spoken to over newline-delimited JSON in BOTH
 * directions:
 *
 *   ts -> rust   {"type":"req","id":N,"method":...,"params":{...}}
 *   rust -> ts   {"type":"res","id":N,"result":...} | {...,"error":{code,message,status}}
 *   rust -> ts   {"type":"host_req","id":N,"method":...,"params":{...}}   (DSH callbacks)
 *   ts -> rust   {"type":"host_res","id":N,"result":...} | error
 *
 * The child owns the SQLite store; it checkpoints the WAL on a clean EOF, so
 * closing stdin on dispose is the durable shutdown path.
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { existsSync } from 'node:fs'
import { createInterface, type Interface } from 'node:readline'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

/** One inbound DSH callback the core is waiting on (already decoded). */
export type HostRequestHandler = (method: string, params: unknown) => Promise<unknown>

/** Failure raised by the core: carries the orchestrator error code and HTTP status. */
export class CoreError extends Error {
  readonly code: string
  readonly status: number
  constructor(code: string, message: string, status: number) {
    super(message)
    this.name = 'CoreError'
    this.code = code
    this.status = status
  }
}

/**
 * The one method both a private client and the host's `taskManager` service
 * expose: a single request/response round trip to the core.
 */
export interface CoreCaller {
  call<T>(method: string, params: Record<string, unknown>, timeoutMs?: number): Promise<T>;
}

/** Package root (this file sits in src/ at build time and lib/ after bundling). */
function packageRoot(): string {
  return dirname(dirname(fileURLToPath(import.meta.url)))
}

/**
 * Locate the core binary: `DSH_TASK_MANAGER_CORE_BIN` wins, then the two cargo
 * profiles, then PATH.
 */
export function resolveCoreBin(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const explicit = (env['DSH_TASK_MANAGER_CORE_BIN'] ?? '').trim()
  if (explicit !== '') return explicit
  const root = packageRoot()
  for (const profile of ['release', 'debug']) {
    const candidate = join(root, 'rust', 'target', profile, 'dsh-task-manager-core')
    if (existsSync(candidate)) return candidate
  }
  return undefined
}

interface Pending {
  resolve(value: unknown): void
  reject(error: Error): void
  timer: NodeJS.Timeout
}

const DEFAULT_CALL_TIMEOUT_MS = 180_000

/**
 * One request/response session with the Rust core, hosting its DSH callbacks.
 * A crashed or exited child fails every pending call and every later one until
 * `dispose()`; the owner decides whether that is fatal for its own surface.
 */
export class CoreClient {
  private readonly bin: string | undefined
  private readonly stateDir: string | undefined
  private child: ChildProcessWithoutNullStreams | undefined
  private lines: Interface | undefined
  private hostHandler: HostRequestHandler | undefined
  private nextId = 1
  private readonly pending = new Map<number, Pending>()
  private dead: Error | undefined
  private disposed = false

  constructor(options: { bin?: string; stateDir?: string } = {}) {
    this.bin = options.bin ?? resolveCoreBin()
    this.stateDir = options.stateDir
  }

  /** Register (or clear) the DSH callback surface. */
  onHostRequest(handler: HostRequestHandler | undefined): void {
    this.hostHandler = handler
  }

  /** Whether a live child is currently serving. */
  get alive(): boolean {
    return this.child !== undefined && this.dead === undefined && !this.disposed;
  }

  /** Start the child if it is not running; throws when the binary is missing. */
  start(): void {
    if (this.disposed) throw new CoreError('CORE_DISPOSED', 'the task-manager core has been disposed', 500)
    if (this.child !== undefined && this.dead === undefined) return
    if (this.bin === undefined) {
      throw new CoreError(
        'CORE_MISSING',
        'the dsh-task-manager Rust core is not built: run `cargo build --release` in the plugin rust/ directory or set DSH_TASK_MANAGER_CORE_BIN',
        500,
      )
    }
    this.dead = undefined;
    this.lines?.close();
    this.lines = undefined;
    const env: NodeJS.ProcessEnv = { ...process.env }
    if (this.stateDir !== undefined) env['DSH_TASK_MANAGER_STATE_DIR'] = this.stateDir
    const child = spawn(this.bin, [], { stdio: ['pipe', 'pipe', 'pipe'], env })
    this.child = child;
    child.on('error', (error) => {
      if (this.child !== child) return;
      this.fail(new CoreError('CORE_SPAWN_FAILED', `task-manager core failed to start: ${String(error)}`, 500));
    });
    child.on('exit', (code, signal) => {
      if (this.child !== child) return;
      this.fail(new CoreError('CORE_EXITED', `task-manager core exited (code ${String(code)}, signal ${String(signal)})`, 500));
    });
    child.stdin.on('error', (error) => {
      if (this.child !== child) return;
      this.fail(new CoreError('CORE_STDIN_ERROR', `task-manager core stdin error: ${String(error)}`, 500));
    });
    child.stderr.on('data', (chunk: Buffer | string) => {
      const text = String(chunk).trimEnd()
      if (text !== '') process.stderr.write(`[task-manager-core] ${text}\n`)
    });
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })
    this.lines = lines
    lines.on('line', (line) => {
      if (this.child !== child) return;
      this.onLine(line);
    });
    lines.on('close', () => {
      if (this.child !== child) return;
      this.fail(new CoreError('CORE_EOF', 'task-manager core closed its stdout', 500));
    });
  }

  /** Round-trip one request; `params` must be lossless JSON. */
  async call<T = unknown>(method: string, params: unknown, timeoutMs = DEFAULT_CALL_TIMEOUT_MS): Promise<T> {
    this.start();
    const child = this.child
    if (child === undefined || this.dead !== undefined) throw this.dead ?? new CoreError('CORE_UNAVAILABLE', 'task-manager core is unavailable', 500);
    const id = this.nextId++
    const line = `${JSON.stringify({ type: 'req', id, method, params: params ?? {} })}\n`
    const promise = new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new CoreError('CORE_TIMEOUT', `task-manager core did not answer ${method} within ${timeoutMs} ms`, 504));
      }, timeoutMs)
      timer.unref?.();
      this.pending.set(id, { resolve: resolve as (value: unknown) => void, reject, timer });
    });
    child.stdin.write(line);
    return await promise;
  }

  /** Close the child cleanly (EOF → the core checkpoints the WAL and exits). */
  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    const child = this.child;
    this.child = undefined;
    this.lines?.close();
    this.lines = undefined;
    this.fail(new CoreError('CORE_DISPOSED', 'the task-manager core was disposed', 500));
    if (child === undefined) return;
    // A child that already died (spawn failure, crash) needs no graceful wait.
    if (child.exitCode !== null || child.signalCode !== null) {
      child.stdin.destroy();
      return;
    }
    await new Promise<void>((resolve) => {
      const done = setTimeout(() => {
        child.kill('SIGKILL');
        resolve();
      }, 3_000);
      done.unref?.();
      child.once('exit', () => {
        clearTimeout(done);
        resolve();
      });
      child.once('error', () => {
        clearTimeout(done);
        resolve();
      });
      child.stdin.end();
    });
  }

  private fail(error: Error): void {
    if (this.dead === undefined) this.dead = error;
    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.reject(error);
      this.pending.delete(id);
    }
  }

  private onLine(line: string): void {
    const text = line.trim()
    if (text === '') return;
    let frame: { type?: string; id?: number; result?: unknown; error?: { code?: string; message?: string; status?: number }; method?: string; params?: unknown }
    try {
      frame = JSON.parse(text) as typeof frame
    } catch {
      process.stderr.write(`[task-manager-core] ignoring malformed line: ${text.slice(0, 200)}\n`);
      return;
    }
    if (frame.type === 'res' && typeof frame.id === 'number') {
      const pending = this.pending.get(frame.id);
      if (pending === undefined) return;
      this.pending.delete(frame.id);
      clearTimeout(pending.timer);
      if (frame.error !== undefined) {
        pending.reject(new CoreError(frame.error.code ?? 'CORE_ERROR', frame.error.message ?? 'task-manager core call failed', frame.error.status ?? 500));
      } else {
        pending.resolve(frame.result);
      }
      return;
    }
    if (frame.type === 'host_req' && typeof frame.id === 'number') {
      void this.answerHost(frame.id, frame.method ?? '', frame.params);
    }
  }

  private async answerHost(id: number, method: string, params: unknown): Promise<void> {
    const child = this.child;
    if (child === undefined) return;
    let reply: Record<string, unknown>
    const handler = this.hostHandler;
    if (handler === undefined) {
      reply = { type: 'host_res', id, error: { code: 'DELIVERY_UNAVAILABLE', message: 'no DSH host bridge is wired into this core client' } };
    } else {
      try {
        reply = { type: 'host_res', id, result: await handler(method, params) };
      } catch (error) {
        const shaped = error as { code?: unknown; message?: unknown }
        reply = {
          type: 'host_res',
          id,
          error: {
            code: typeof shaped.code === 'string' ? shaped.code : 'DELIVERY_UNAVAILABLE',
            message: error instanceof Error ? error.message : String(error),
          },
        };
      }
    }
    if (this.child !== child || child.stdin.destroyed || !child.stdin.writable) return;
    child.stdin.write(`${JSON.stringify(reply)}\n`);
  }
}
/**
 * One process-wide core per (binary, state dir).
 *
 * Every cordis scope that wants the core (the host bundle, each preset row's
 * tools entry) used to spawn its OWN child, so a web profile with three
 * task-console presets ran four `dsh-task-manager-core` processes against one
 * database. Leasing shares a single child and refcounts the owners: the child
 * exits only when the last lease is released.
 */
export interface CoreLease {
  /** The shared client (one round trip per call). */
  client: CoreClient;
  /**
   * Attach the DSH callback surface. A `tools` owner never displaces the host
   * bundle's handler; a `host` owner always takes it (it outlives session scopes).
   */
  hostRequest(handler: HostRequestHandler, owner?: 'host' | 'tools'): boolean;
  /** Drop this owner's reference; the last release shuts the child down. */
  release(): void;
}

interface LeaseRecord {
  handler: HostRequestHandler | undefined;
  owner: 'host' | 'tools' | undefined;
}

interface SharedCore {
  client: CoreClient;
  leases: Set<LeaseRecord>;
  active: LeaseRecord | undefined;
}

const SHARED_CORES = new Map<string, SharedCore>();

/** Pick the highest-priority remaining live lease with a callback handler (`host` > `tools`). */
function pickLiveHandler(leases: Set<LeaseRecord>): LeaseRecord | undefined {
  let fallback: LeaseRecord | undefined;
  for (const candidate of leases) {
    if (candidate.handler === undefined) continue;
    if (candidate.owner === 'host') return candidate;
    if (fallback === undefined) fallback = candidate;
  }
  return fallback;
}

/** Lease the process-wide core for this binary + state dir (starting it lazily). */
export function leaseCore(options: { bin?: string; stateDir?: string } = {}): CoreLease {
  const bin = options.bin ?? resolveCoreBin() ?? '';
  const key = `${bin}|${options.stateDir ?? ''}`;
  let entry = SHARED_CORES.get(key);
  if (entry === undefined) {
    entry = {
      client: new CoreClient({ bin: options.bin, stateDir: options.stateDir }),
      leases: new Set(),
      active: undefined,
    };
    SHARED_CORES.set(key, entry);
  }
  const shared = entry;
  const record: LeaseRecord = { handler: undefined, owner: undefined };
  shared.leases.add(record);
  let released = false;
  return {
    client: shared.client,
    hostRequest(handler, owner = 'tools') {
      if (released) return false;
      record.handler = handler;
      record.owner = owner;
      // First tools row wins (its bridge sees that session's services); the host
      // bundle may always take over, since it outlives every session scope.
      if (shared.active !== undefined && shared.active !== record && owner !== 'host') return false;
      shared.active = record;
      shared.client.onHostRequest(handler);
      return true;
    },
    release() {
      if (released) return;
      released = true;
      shared.leases.delete(record);
      if (shared.leases.size === 0) {
        SHARED_CORES.delete(key);
        shared.active = undefined;
        shared.client.onHostRequest(undefined);
        void shared.client.dispose();
        return;
      }
      if (shared.active === record) {
        const promoted = pickLiveHandler(shared.leases);
        shared.active = promoted;
        shared.client.onHostRequest(promoted?.handler);
      }
    },
  };
}
