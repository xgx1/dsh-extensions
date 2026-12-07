/**
 * dsh-task-manager — stdio NDJSON RPC client and process-wide core lease.
 *
 * Speaks bidirectional newline-delimited JSON to one `dsh-task-manager-core` child:
 *   ts -> rust   {"type":"req","id":N,"method":...,"params":{...}}
 *   rust -> ts   {"type":"res","id":N,"result":...} | {...,"error":{code,message,status}}
 *   rust -> ts   {"type":"host_req","id":N,"method":...,"params":{...}}
 *   ts -> rust   {"type":"host_res","id":N,"result":...} | error
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { existsSync, statSync } from 'node:fs'
import { delimiter, dirname, join } from 'node:path'
import { createInterface, type Interface } from 'node:readline'
import { fileURLToPath } from 'node:url'

/** One inbound DSH callback the core is waiting on (already decoded). */
export type HostRequestHandler = (method: string, params: unknown) => Promise<unknown>

/** Failure raised by the core: carries the error code and HTTP status. */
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

/** One request/response round trip to the core. */
export interface CoreCaller {
  call<T>(method: string, params: Record<string, unknown>, timeoutMs?: number): Promise<T>
}

/** Fast local RPC timeout (ping, routes, specs, resume helpers). */
export const FAST_CALL_TIMEOUT_MS = 5_000
/** Long RPC timeout for calls that may invoke DSH host callbacks or git worktrees. */
export const LONG_CALL_TIMEOUT_MS = 120_000

const DEFAULT_STOP_TIMEOUT_MS = 2_000
const SIGKILL_GRACE_MS = 500

/** Choose default timeout by RPC class: 120s for http.handle/tool.call, 5s otherwise. */
export function defaultTimeoutFor(method: string): number {
  return method === 'http.handle' || method === 'tool.call' ? LONG_CALL_TIMEOUT_MS : FAST_CALL_TIMEOUT_MS
}

function packageRoot(): string {
  return dirname(dirname(fileURLToPath(import.meta.url)))
}

function isRegularFile(path: string): boolean {
  try {
    return existsSync(path) && statSync(path).isFile()
  } catch {
    return false
  }
}

/**
 * Locate the core binary: `DSH_TASK_MANAGER_CORE_BIN` wins, then
 * `CARGO_TARGET_DIR/{release,debug}`, then local `rust/target/{release,debug}`, then `PATH`.
 */
export function resolveCoreBin(env: NodeJS.ProcessEnv = process.env, root: string = packageRoot()): string | undefined {
  const explicit = (env['DSH_TASK_MANAGER_CORE_BIN'] ?? '').trim()
  if (explicit !== '') return explicit
  const binName = process.platform === 'win32' ? 'dsh-task-manager-core.exe' : 'dsh-task-manager-core'
  const cargoTargetDir = (env['CARGO_TARGET_DIR'] ?? '').trim()
  if (cargoTargetDir !== '') {
    for (const profile of ['release', 'debug']) {
      const candidate = join(cargoTargetDir, profile, binName)
      if (isRegularFile(candidate)) return candidate
    }
  }
  for (const profile of ['release', 'debug']) {
    const candidate = join(root, 'rust', 'target', profile, binName)
    if (isRegularFile(candidate)) return candidate
  }
  for (const dir of (env['PATH'] ?? '').split(delimiter)) {
    const trimmed = dir.trim()
    if (trimmed === '') continue
    const candidate = join(trimmed, binName)
    if (isRegularFile(candidate)) return candidate
  }
  return undefined
}

interface Pending {
  resolve(value: unknown): void
  reject(error: Error): void
  timer: NodeJS.Timeout
}

export interface CoreClientOptions {
  bin?: string
  stateDir?: string
  stopTimeoutMs?: number
}

/**
 * Multiplexed stdio NDJSON client with automatic restart on crash, single stdin
 * error listener per child, and EOF -> SIGTERM -> SIGKILL graceful teardown.
 */
export class CoreClient implements CoreCaller {
  private readonly bin: string | undefined
  private readonly stateDir: string | undefined
  private readonly stopTimeoutMs: number
  private child: ChildProcessWithoutNullStreams | undefined
  private lines: Interface | undefined
  private hostHandler: HostRequestHandler | undefined
  private nextId = 1
  private readonly pending = new Map<number, Pending>()
  private dead: Error | undefined
  private disposed = false
  private disposing: Promise<void> | undefined

  constructor(options: CoreClientOptions = {}) {
    if (options.bin === undefined) {
      this.bin = resolveCoreBin()
    } else {
      const trimmed = options.bin.trim()
      this.bin = trimmed === '' ? undefined : trimmed
    }
    this.stateDir = options.stateDir
    this.stopTimeoutMs = options.stopTimeoutMs ?? DEFAULT_STOP_TIMEOUT_MS
  }

  /** Register (or clear) the DSH callback surface. */
  onHostRequest(handler: HostRequestHandler | undefined): void {
    this.hostHandler = handler
  }

  /** Whether a live child is currently serving. */
  get alive(): boolean {
    return this.child !== undefined && this.dead === undefined && !this.disposed
  }

  /** Start (or respawn) the child; throws if disposed or binary is missing. */
  start(): void {
    if (this.disposed) throw new CoreError('CORE_DISPOSED', 'the task-manager core has been disposed', 500)
    if (this.child !== undefined && this.dead === undefined) return
    if (this.bin === undefined) {
      throw new CoreError(
        'CORE_MISSING',
        'the dsh-task-manager Rust core is not built: run `cargo build --release --manifest-path rust/Cargo.toml` or set DSH_TASK_MANAGER_CORE_BIN',
        500,
      )
    }
    this.dead = undefined
    this.lines?.close()
    this.lines = undefined
    const env: NodeJS.ProcessEnv = { ...process.env }
    if (this.stateDir !== undefined) env['DSH_TASK_MANAGER_STATE_DIR'] = this.stateDir
    const child = spawn(this.bin, [], { stdio: ['pipe', 'pipe', 'pipe'], env })
    this.child = child

    child.once('error', (error) => {
      this.fail(child, new CoreError('CORE_SPAWN_FAILED', `task-manager core failed to start: ${String(error)}`, 500), false)
    })
    child.once('exit', (code, signal) => {
      this.fail(child, new CoreError('CORE_EXITED', `task-manager core exited (code ${String(code)}, signal ${String(signal)})`, 500), false)
    })
    // Single stdin error listener per child prevents listener accumulation across requests.
    child.stdin.once('error', (error) => {
      this.fail(child, new CoreError('CORE_STDIN_ERROR', `task-manager core stdin error: ${String(error)}`, 500), true)
    })
    child.stderr.on('data', (chunk: Buffer | string) => {
      const text = String(chunk).trimEnd()
      if (text !== '') process.stderr.write(`[task-manager-core] ${text}\n`)
    })

    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })
    this.lines = lines
    lines.on('line', (line) => {
      if (this.child !== child) return
      this.onLine(line)
    })
    lines.on('close', () => {
      this.fail(child, new CoreError('CORE_EOF', 'task-manager core closed its stdout', 500), false)
    })
  }

  /** Round-trip one request; `params` must be lossless JSON. */
  async call<T = unknown>(method: string, params: unknown, timeoutMs = defaultTimeoutFor(method)): Promise<T> {
    this.start()
    const child = this.child
    if (child === undefined || this.dead !== undefined) {
      throw this.dead ?? new CoreError('CORE_UNAVAILABLE', 'task-manager core is unavailable', 500)
    }
    const id = this.nextId++
    const line = `${JSON.stringify({ type: 'req', id, method, params: params ?? {} })}\n`
    const promise = new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new CoreError('CORE_TIMEOUT', `task-manager core did not answer ${method} within ${timeoutMs} ms`, 504))
      }, timeoutMs)
      timer.unref?.()
      this.pending.set(id, { resolve: resolve as (value: unknown) => void, reject, timer })
    })
    try {
      child.stdin.write(line)
    } catch (error) {
      const err = new CoreError('CORE_STDIN_ERROR', `task-manager core stdin write failed: ${String(error)}`, 500)
      this.fail(child, err, true)
    }
    return await promise
  }

  /** Close the child cleanly: stdin EOF -> SIGTERM -> SIGKILL. Idempotent; blocks respawn. */
  async dispose(): Promise<void> {
    this.disposing ??= this.shutdown()
    await this.disposing
  }

  private async shutdown(): Promise<void> {
    this.disposed = true
    const child = this.child
    this.child = undefined
    this.lines?.close()
    this.lines = undefined
    this.rejectPending(new CoreError('CORE_DISPOSED', 'the task-manager core was disposed', 500))
    if (child === undefined) return
    if (child.exitCode !== null || child.signalCode !== null) {
      child.stdin.destroy()
      return
    }
    await new Promise<void>((resolve) => {
      let settled = false
      let killTimer: NodeJS.Timeout | undefined
      let finalTimer: NodeJS.Timeout | undefined

      const finish = (): void => {
        if (settled) return
        settled = true
        clearTimeout(termTimer)
        if (killTimer !== undefined) clearTimeout(killTimer)
        if (finalTimer !== undefined) clearTimeout(finalTimer)
        child.off('exit', finish)
        child.off('error', finish)
        resolve()
      }

      child.once('exit', finish)
      child.once('error', finish)

      const termTimer = setTimeout(() => {
        try { child.kill('SIGTERM') } catch {}
        killTimer = setTimeout(() => {
          try { child.kill('SIGKILL') } catch {}
          finalTimer = setTimeout(finish, 200)
          finalTimer.unref?.()
        }, Math.min(SIGKILL_GRACE_MS, Math.max(50, this.stopTimeoutMs)))
        killTimer.unref?.()
      }, this.stopTimeoutMs)
      termTimer.unref?.()

      if (child.exitCode !== null || child.signalCode !== null) {
        finish()
        return
      }
      try {
        if (!child.stdin.destroyed && child.stdin.writable) {
          child.stdin.end()
        } else {
          try { child.kill('SIGTERM') } catch {}
        }
      } catch {
        try { child.kill('SIGTERM') } catch {}
      }
    })
  }

  private rejectPending(error: Error): void {
    if (this.dead === undefined) this.dead = error
    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timer)
      pending.reject(error)
      this.pending.delete(id)
    }
  }

  private fail(child: ChildProcessWithoutNullStreams, error: Error, kill: boolean): void {
    if (this.child !== child) return
    this.child = undefined
    this.lines?.close()
    this.lines = undefined
    this.rejectPending(error)
    if (kill && child.exitCode === null && child.signalCode === null) {
      try { child.kill('SIGKILL') } catch {}
    }
  }

  private onLine(line: string): void {
    const text = line.trim()
    if (text === '') return
    let frame: {
      type?: string
      id?: number
      result?: unknown
      error?: { code?: string; message?: string; status?: number }
      method?: string
      params?: unknown
    }
    try {
      frame = JSON.parse(text) as typeof frame
    } catch {
      process.stderr.write(`[task-manager-core] ignoring malformed line: ${text.slice(0, 200)}\n`)
      return
    }
    if (frame.type === 'res' && typeof frame.id === 'number') {
      const pending = this.pending.get(frame.id)
      if (pending === undefined) return
      this.pending.delete(frame.id)
      clearTimeout(pending.timer)
      if (frame.error !== undefined) {
        pending.reject(
          new CoreError(frame.error.code ?? 'CORE_ERROR', frame.error.message ?? 'task-manager core call failed', frame.error.status ?? 500),
        )
      } else {
        pending.resolve(frame.result)
      }
      return
    }
    if (frame.type === 'host_req' && typeof frame.id === 'number') {
      void this.answerHost(frame.id, frame.method ?? '', frame.params)
    }
  }

  private async answerHost(id: number, method: string, params: unknown): Promise<void> {
    const child = this.child
    if (child === undefined) return
    let reply: Record<string, unknown>
    const handler = this.hostHandler
    if (handler === undefined) {
      reply = { type: 'host_res', id, error: { code: 'DELIVERY_UNAVAILABLE', message: 'no DSH host bridge is wired into this core client' } }
    } else {
      try {
        reply = { type: 'host_res', id, result: await handler(method, params) }
      } catch (error) {
        const shaped = error as { code?: unknown; message?: unknown }
        reply = {
          type: 'host_res',
          id,
          error: {
            code: typeof shaped.code === 'string' ? shaped.code : 'DELIVERY_UNAVAILABLE',
            message: error instanceof Error ? error.message : String(error),
          },
        }
      }
    }
    if (this.child !== child || child.stdin.destroyed || !child.stdin.writable) return
    try {
      child.stdin.write(`${JSON.stringify(reply)}\n`)
    } catch {
      // Child exited mid-reply; exit/error handlers already cleaned up.
    }
  }
}

/** Process-wide refcounted core lease shared across host bundle and tool scopes. */
export interface CoreLease {
  client: CoreClient
  hostRequest(handler: HostRequestHandler, owner?: 'host' | 'tools'): boolean
  release(): Promise<void>
}

interface LeaseRecord {
  handler: HostRequestHandler | undefined
  owner: 'host' | 'tools' | undefined
}

interface SharedCore {
  client: CoreClient
  leases: Set<LeaseRecord>
  active: LeaseRecord | undefined
}

const SHARED_CORES = new Map<string, SharedCore>()

function pickLiveHandler(leases: Set<LeaseRecord>): LeaseRecord | undefined {
  let fallback: LeaseRecord | undefined
  for (const candidate of leases) {
    if (candidate.handler === undefined) continue
    if (candidate.owner === 'host') return candidate
    if (fallback === undefined) fallback = candidate
  }
  return fallback
}

/** Lease the process-wide core for this binary + state dir (starting it lazily). */
export function leaseCore(options: CoreClientOptions = {}): CoreLease {
  const bin = options.bin ?? resolveCoreBin() ?? ''
  const key = `${bin}|${options.stateDir ?? ''}`
  let entry = SHARED_CORES.get(key)
  if (entry === undefined) {
    entry = {
      client: new CoreClient(options),
      leases: new Set(),
      active: undefined,
    }
    SHARED_CORES.set(key, entry)
  }
  const shared = entry
  const record: LeaseRecord = { handler: undefined, owner: undefined }
  shared.leases.add(record)
  let released = false
  return {
    client: shared.client,
    hostRequest(handler, owner = 'tools') {
      if (released) return false
      record.handler = handler
      record.owner = owner
      if (shared.active !== undefined && shared.active !== record && owner !== 'host') return false
      shared.active = record
      shared.client.onHostRequest(handler)
      return true
    },
    release() {
      if (released) return Promise.resolve()
      released = true
      shared.leases.delete(record)
      if (shared.leases.size === 0) {
        SHARED_CORES.delete(key)
        shared.active = undefined
        shared.client.onHostRequest(undefined)
        return shared.client.dispose()
      }
      if (shared.active === record) {
        const promoted = pickLiveHandler(shared.leases)
        shared.active = promoted
        shared.client.onHostRequest(promoted?.handler)
      }
      return Promise.resolve()
    },
  }
}
