/**
 * Host-side store client for the sidebar task bar: one `taskbar.db` under the
 * Harness home, one row per session the bar still owes a look at. The Rust
 * sidecar (`rust/`) owns the database and HTTP routing/validation; this module
 * only speaks its line-delimited JSON protocol over stdio. Classification and
 * dismissal rules stay in the client, so the host owns durability alone —
 * which browser-local storage cannot give across browsers and host restarts.
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

/** The persisted finished-group state: the two sets the client folds. */
export interface DoneState {
  /** Sessions still listed in the finished group until closed. */
  readonly shown: readonly string[]
  /** Sessions whose current completion the bar already announced. */
  readonly unread: readonly string[]
}

/** One HTTP request forwarded to the Rust sidecar for routing and validation. */
export interface HttpRequest {
  readonly method: string
  readonly contentType?: string
  readonly body: string
  readonly bodyTooLarge: boolean
}

/** One HTTP response returned by the Rust sidecar to write verbatim. */
export interface HttpResponse {
  readonly status: number
  readonly headers: ReadonlyArray<readonly [string, string]>
  readonly body: string
}

/** Optional timeouts for the sidecar client. */
export interface DoneStoreOptions {
  /** Per-request reply deadline in milliseconds (default: 5000). */
  readonly requestTimeoutMs?: number
  /** Grace period before SIGTERM/SIGKILL during close (default: 2000). */
  readonly stopTimeoutMs?: number
}

/** One sidecar reply; `ok` decides which of the two bodies applies. */
type Reply =
  | {
    ok: true
    shown?: string[]
    unread?: string[]
    status?: number
    headers?: Array<[string, string]>
    body?: string
  }
  | { ok: false; error: string }

/** One request waiting for its reply line. */
interface Waiter {
  resolve(line: string): void
  reject(error: Error): void
}

const DEFAULT_REQUEST_TIMEOUT_MS = 5000
const DEFAULT_STOP_TIMEOUT_MS = 2000
const SIGKILL_GRACE_MS = 500
const MAX_STDERR_TAIL = 2048

/** Resolve the sidecar binary path, honoring win32 `.exe` and `CARGO_TARGET_DIR`. */
export function resolveDefaultCore(): string {
  const binName = process.platform === 'win32'
    ? 'dsh-sidebar-taskbar-core.exe'
    : 'dsh-sidebar-taskbar-core'
  const local = fileURLToPath(new URL(`../rust/target/release/${binName}`, import.meta.url))
  const cargoTargetDir = process.env['CARGO_TARGET_DIR']?.trim()
  if (cargoTargetDir !== undefined && cargoTargetDir !== '') {
    const fromEnv = join(cargoTargetDir, 'release', binName)
    if (existsSync(fromEnv) || !existsSync(local)) return fromEnv
  }
  return local
}

/** Whether one reply body reports success. */
function failed(reply: Reply): string | undefined {
  return reply.ok ? undefined : reply.error
}

/**
 * The Rust sidecar's stdio client. Requests are answered strictly in order,
 * so one FIFO queue of waiters pairs each reply with its request. Any
 * unsolicited output, timeout, or crash kills/detaches the child and fails
 * in-flight requests; the next request respawns a clean sidecar.
 */
export class DoneStore {
  private child: ChildProcessWithoutNullStreams | undefined
  /** Requests waiting for a reply, oldest first. */
  private readonly pending: Waiter[] = []
  private closing: Promise<void> | undefined
  private readonly core: string
  private readonly requestTimeoutMs: number
  private readonly stopTimeoutMs: number

  /**
   * @param path - the database file the sidecar keeps the finished group in.
   * @param core - the sidecar binary; defaults to the built one in this package.
   * @param options - optional request/stop timeout overrides.
   */
  constructor(
    private readonly path: string,
    core: string = resolveDefaultCore(),
    options: DoneStoreOptions = {},
  ) {
    this.core = core
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS
    this.stopTimeoutMs = options.stopTimeoutMs ?? DEFAULT_STOP_TIMEOUT_MS
  }

  /** Read every stored session. */
  async read(): Promise<DoneState> {
    const reply = await this.request({ cmd: 'read' })
    const error = failed(reply)
    if (error !== undefined) throw new Error('taskbar: read failed: ' + error)
    if (!reply.ok) throw new Error('taskbar: read failed')
    return { shown: reply.shown ?? [], unread: reply.unread ?? [] }
  }

  /** Replace the stored sets with this state in one transaction. */
  async write(state: DoneState): Promise<void> {
    const reply = await this.request({ cmd: 'write', shown: state.shown, unread: state.unread })
    const error = failed(reply)
    if (error !== undefined) throw new Error('taskbar: write failed: ' + error)
  }

  /** Route and validate one host HTTP request inside the Rust sidecar. */
  async handleHttp(req: HttpRequest): Promise<HttpResponse> {
    const reply = await this.request({
      cmd: 'http',
      method: req.method,
      contentType: req.contentType,
      body: req.body,
      bodyTooLarge: req.bodyTooLarge,
    })
    const error = failed(reply)
    if (error !== undefined) throw new Error('taskbar: http failed: ' + error)
    if (!reply.ok || typeof reply.status !== 'number' || !Array.isArray(reply.headers) || typeof reply.body !== 'string') {
      throw new Error('taskbar: invalid http reply from sidecar')
    }
    return { status: reply.status, headers: reply.headers, body: reply.body }
  }

  /** Stop the sidecar. Idempotent; prevents any subsequent respawn. */
  async close(): Promise<void> {
    this.closing ??= this.stop()
    await this.closing
  }

  private async request(body: Record<string, unknown>): Promise<Reply> {
    if (this.closing !== undefined) {
      throw new Error('taskbar: store is closed')
    }
    const child = this.ensureChild()
    const line = await this.exchange(child, JSON.stringify(body))
    try {
      return JSON.parse(line) as Reply
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error)
      const failure = new Error('taskbar: invalid sidecar JSON: ' + msg)
      this.failChild(child, failure, true)
      throw failure
    }
  }

  private exchange(child: ChildProcessWithoutNullStreams, line: string): Promise<string> {
    return new Promise<string>((resolve, reject) => {
      let settled = false
      const timer = setTimeout(() => {
        if (settled) return
        const timeoutError = new Error(`taskbar: sidecar request timed out after ${this.requestTimeoutMs}ms`)
        this.removeWaiter(waiter)
        waiter.reject(timeoutError)
        // Kill the wedged child so a late reply cannot desync future requests.
        this.failChild(child, timeoutError, true)
      }, this.requestTimeoutMs)

      const waiter: Waiter = {
        resolve: (replyLine: string) => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          resolve(replyLine)
        },
        reject: (error: Error) => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          reject(error)
        },
      }

      this.pending.push(waiter)
      try {
        child.stdin.write(line + '\n')
      } catch (error: unknown) {
        const msg = error instanceof Error ? error.message : String(error)
        this.removeWaiter(waiter)
        const writeErr = new Error('taskbar: sidecar stdin write failed: ' + msg)
        waiter.reject(writeErr)
        this.failChild(child, writeErr, true)
      }
    })
  }

  private removeWaiter(waiter: Waiter): void {
    const idx = this.pending.indexOf(waiter)
    if (idx !== -1) this.pending.splice(idx, 1)
  }

  private failChild(child: ChildProcessWithoutNullStreams, reason: Error, kill: boolean): void {
    if (this.child === child) {
      this.child = undefined
      for (const waiter of this.pending.splice(0)) waiter.reject(reason)
    }
    if (kill && child.exitCode === null && child.signalCode === null) {
      try { child.kill('SIGKILL') } catch {}
    }
  }

  private ensureChild(): ChildProcessWithoutNullStreams {
    if (this.closing !== undefined) {
      throw new Error('taskbar: store is closed')
    }
    if (this.child !== undefined) return this.child
    const child = spawn(this.core, [this.path], { stdio: ['pipe', 'pipe', 'pipe'] })
    this.child = child
    let buffered = ''
    let stderrTail = ''
    let spawnError: Error | undefined

    const formatReason = (base: string): Error => {
      const detail = stderrTail.trim()
      return new Error(detail === '' ? base : `${base}: ${detail}`)
    }

    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      if (this.child !== child) return
      buffered += chunk
      const lines = buffered.split('\n')
      buffered = lines.pop() ?? ''
      for (const line of lines) {
        if (line === '') continue
        const waiter = this.pending.shift()
        if (waiter === undefined) {
          // Unsolicited stdout line breaks request/reply framing: kill & restart on next request.
          this.failChild(child, formatReason('taskbar: unsolicited sidecar output'), true)
          return
        }
        waiter.resolve(line)
      }
    })

    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk: string) => {
      if (this.child !== child) return
      stderrTail = (stderrTail + chunk).slice(-MAX_STDERR_TAIL)
    })

    // Single error handler per child prevents listener accumulation across requests.
    child.stdin.once('error', (error: Error) => {
      // When spawn failed (pid === undefined), let child's 'error' report ENOENT.
      if (this.child !== child || child.pid === undefined) return
      this.failChild(child, formatReason('taskbar: sidecar stdin error: ' + error.message), true)
    })

    child.once('exit', (code: number | null, signal: NodeJS.Signals | null) => {
      if (this.child !== child) return
      const reason = spawnError
        ?? formatReason(`taskbar: sidecar exited (code=${String(code)}, signal=${String(signal)})`)
      this.failChild(child, reason, false)
    })

    child.once('error', (error: Error) => {
      if (this.child !== child) return
      spawnError = new Error('taskbar: cannot start ' + this.core + ': ' + error.message)
      this.failChild(child, spawnError, false)
    })

    return child
  }

  private async stop(): Promise<void> {
    const child = this.child
    this.child = undefined
    const closeErr = new Error('taskbar: store is closed')
    for (const waiter of this.pending.splice(0)) waiter.reject(closeErr)
    if (child === undefined) return
    if (child.exitCode !== null || child.signalCode !== null) return

    await new Promise<void>((resolve) => {
      let settled = false
      let killTimer: ReturnType<typeof setTimeout> | undefined
      let finalTimer: ReturnType<typeof setTimeout> | undefined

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
      }, this.stopTimeoutMs)

      if (child.exitCode !== null || child.signalCode !== null) {
        finish()
        return
      }

      if (child.pid !== undefined) {
        try {
          if (!child.stdin.destroyed && child.stdin.writable) {
            child.stdin.end('{"cmd":"close"}\n')
          }
        } catch {
          // Ignore EPIPE / destroyed stream during shutdown.
        }
      }
    })
  }
}
