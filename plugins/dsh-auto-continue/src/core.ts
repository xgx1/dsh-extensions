/**
 * Hardened stdio NDJSON client for `dsh-auto-continue-core`.
 *
 * All configuration validation and per-session continuation state live in the
 * Rust binary under `rust/`; this module owns only process lifecycle, framing,
 * timeouts, and automatic configuration replay across crash respawns.
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

/** Validated configuration returned by the Rust core. */
export interface ResolvedAutoContinueConfig {
  readonly enabled: boolean
  readonly maxContinues: number
  readonly prompt: string
}

/** Decision emitted by the Rust continuation state machine. */
export type CoreAction =
  | { readonly action: 'none'; readonly reason?: string }
  | { readonly action: 'defer'; readonly count: number }
  | { readonly action: 'followup'; readonly prompt: string; readonly count?: number }

/** Optional timeout tuning for {@link AutoContinueCoreClient}. */
export interface CoreClientOptions {
  /** Maximum time to wait for a single RPC reply before killing the child. */
  readonly requestTimeoutMs?: number
  /** Maximum time to wait for graceful `close` before escalating to SIGTERM/SIGKILL. */
  readonly stopTimeoutMs?: number
}

/** Parameters for {@link AutoContinueCoreClient.onTurnEnd}. */
export interface TurnEndInput {
  readonly sessionId: string
  readonly origin?: string
  readonly reasonKind: string
  readonly agentStatus?: 'idle' | 'running'
}

type Reply =
  | {
      readonly ok: true
      readonly config?: ResolvedAutoContinueConfig
      readonly action?: 'none' | 'defer' | 'followup'
      readonly reason?: string
      readonly prompt?: string
      readonly count?: number
    }
  | { readonly ok: false; readonly error: string }

interface Waiter {
  resolve: (line: string) => void
  reject: (error: Error) => void
}

const DEFAULT_REQUEST_TIMEOUT_MS = 5_000
const DEFAULT_STOP_TIMEOUT_MS = 1_500
const SIGKILL_GRACE_MS = 500
const MAX_STDERR_TAIL = 2048

/** Resolve the Rust sidecar binary path, honoring win32 `.exe` and `CARGO_TARGET_DIR`. */
export function resolveDefaultCore(): string {
  const binName = process.platform === 'win32'
    ? 'dsh-auto-continue-core.exe'
    : 'dsh-auto-continue-core'
  const local = fileURLToPath(new URL(`../rust/target/release/${binName}`, import.meta.url))
  const cargoTargetDir = process.env['CARGO_TARGET_DIR']?.trim()
  if (cargoTargetDir !== undefined && cargoTargetDir !== '') {
    const fromEnv = join(cargoTargetDir, 'release', binName)
    if (existsSync(fromEnv) || !existsSync(local)) return fromEnv
  }
  return local
}

/**
 * Preserve JS non-plain-object / non-JSON values as `null` across JSON encoding
 * so Rust remains the single authoritative validator for every input shape.
 */
function encodeConfigForWire(raw: unknown): unknown {
  if (raw === undefined) return {}
  if (typeof raw === 'function' || typeof raw === 'symbol' || typeof raw === 'bigint') return null
  if (typeof raw === 'object' && raw !== null && !Array.isArray(raw)) {
    const proto: unknown = Object.getPrototypeOf(raw)
    if (proto !== Object.prototype && proto !== null) return null
  }
  return raw
}

function formatCoreError(error: string): Error {
  return new Error(error.startsWith('auto-continue:') ? error : `auto-continue: ${error}`)
}

function parseActionReply(reply: Reply): CoreAction {
  if (!reply.ok) throw formatCoreError(reply.error)
  if (reply.action === 'none') {
    return reply.reason === undefined
      ? { action: 'none' }
      : { action: 'none', reason: reply.reason }
  }
  if (reply.action === 'defer' && typeof reply.count === 'number') {
    return { action: 'defer', count: reply.count }
  }
  if (reply.action === 'followup' && typeof reply.prompt === 'string') {
    return reply.count === undefined
      ? { action: 'followup', prompt: reply.prompt }
      : { action: 'followup', prompt: reply.prompt, count: reply.count }
  }
  throw new Error('auto-continue: malformed action reply from sidecar')
}

/**
 * Hardened FIFO stdio NDJSON client for `dsh-auto-continue-core`.
 *
 * Requests are answered strictly in order; any unsolicited output, bad JSON,
 * timeout, or crash kills and detaches the child so subsequent requests respawn
 * a clean sidecar and automatically replay the last validated configuration.
 */
export class AutoContinueCoreClient {
  private child: ChildProcessWithoutNullStreams | undefined
  private configuredChild: ChildProcessWithoutNullStreams | undefined
  private hasConfigured = false
  private configuredWire: unknown = {}
  private readonly pending: Waiter[] = []
  private closing: Promise<void> | undefined
  private readonly core: string
  private readonly requestTimeoutMs: number
  private readonly stopTimeoutMs: number

  constructor(
    core: string = resolveDefaultCore(),
    options: CoreClientOptions = {},
  ) {
    this.core = core
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS
    this.stopTimeoutMs = options.stopTimeoutMs ?? DEFAULT_STOP_TIMEOUT_MS
  }

  /** Validate and install plugin configuration in the Rust core. */
  async configure(config?: unknown): Promise<ResolvedAutoContinueConfig> {
    const wire = encodeConfigForWire(config)
    const { child, reply } = await this.requestWithChild({ cmd: 'configure', config: wire }, true)
    if (!reply.ok) throw formatCoreError(reply.error)
    if (reply.config === undefined) {
      throw new Error('auto-continue: malformed configure reply from sidecar')
    }
    this.hasConfigured = true
    this.configuredWire = wire
    if (this.child === child) this.configuredChild = child
    return Object.freeze({ ...reply.config })
  }

  /** Notify Rust that a turn started, preempting any deferred continuation. */
  async onTurnStart(sessionId: string): Promise<CoreAction> {
    const reply = await this.request({ cmd: 'on_turn_start', sessionId })
    return parseActionReply(reply)
  }

  /** Notify Rust of a `turn/end` event and receive the continuation decision. */
  async onTurnEnd(input: TurnEndInput): Promise<CoreAction> {
    const body: Record<string, unknown> = {
      cmd: 'on_turn_end',
      sessionId: input.sessionId,
      reasonKind: input.reasonKind,
    }
    if (input.origin !== undefined) body['origin'] = input.origin
    if (input.agentStatus !== undefined) body['agentStatus'] = input.agentStatus
    const reply = await this.request(body)
    return parseActionReply(reply)
  }

  /** Notify Rust of an `agent/status` transition. */
  async onAgentStatus(sessionId: string, status: 'idle' | 'running'): Promise<CoreAction> {
    const reply = await this.request({ cmd: 'on_agent_status', sessionId, status })
    return parseActionReply(reply)
  }

  /** Roll back one continuation unit after host `agent.followup` failed or aborted. */
  async onFollowupFailed(sessionId: string): Promise<void> {
    const reply = await this.request({ cmd: 'on_followup_failed', sessionId })
    if (!reply.ok) throw formatCoreError(reply.error)
  }

  /** Notify Rust that a session was disposed so its state can be dropped. */
  async onSessionDisposed(sessionId: string): Promise<void> {
    const reply = await this.request({ cmd: 'on_session_disposed', sessionId })
    if (!reply.ok) throw formatCoreError(reply.error)
  }

  /** Clear all per-session counters and pending continuations while keeping config. */
  async reset(): Promise<void> {
    const reply = await this.request({ cmd: 'reset' })
    if (!reply.ok) throw formatCoreError(reply.error)
  }

  /** Stop the sidecar. Idempotent; prevents any subsequent respawn. */
  async close(): Promise<void> {
    this.closing ??= this.stop()
    await this.closing
  }

  private async request(body: Record<string, unknown>): Promise<Reply> {
    const { reply } = await this.requestWithChild(body, false)
    return reply
  }

  private async requestWithChild(
    body: Record<string, unknown>,
    isConfigure: boolean,
  ): Promise<{ child: ChildProcessWithoutNullStreams; reply: Reply }> {
    if (this.closing !== undefined) {
      throw new Error('auto-continue: core client is closed')
    }
    const child = this.ensureChild()
    if (!isConfigure && this.hasConfigured && this.configuredChild !== child) {
      // Replay last validated config FIFO before any post-respawn command.
      this.configuredChild = child
      void this.exchange(child, JSON.stringify({ cmd: 'configure', config: this.configuredWire }))
        .then((raw) => {
          const parsed = JSON.parse(raw) as Reply
          if (!parsed.ok) {
            this.failChild(child, formatCoreError(parsed.error), true)
          }
        })
        .catch((error: unknown) => {
          const err = error instanceof Error ? error : new Error(String(error))
          this.failChild(child, err, true)
        })
      if (this.child !== child) {
        throw new Error('auto-continue: sidecar failed during config replay')
      }
    }
    const line = await this.exchange(child, JSON.stringify(body))
    try {
      return { child, reply: JSON.parse(line) as Reply }
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error)
      const failure = new Error('auto-continue: invalid sidecar JSON: ' + msg)
      this.failChild(child, failure, true)
      throw failure
    }
  }

  private exchange(child: ChildProcessWithoutNullStreams, line: string): Promise<string> {
    return new Promise<string>((resolve, reject) => {
      let settled = false
      const timer = setTimeout(() => {
        if (settled) return
        const timeoutError = new Error(
          `auto-continue: sidecar request timed out after ${this.requestTimeoutMs}ms`,
        )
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
        const writeErr = new Error('auto-continue: sidecar stdin write failed: ' + msg)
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
      this.configuredChild = undefined
      for (const waiter of this.pending.splice(0)) waiter.reject(reason)
    }
    if (kill && child.exitCode === null && child.signalCode === null) {
      try { child.kill('SIGKILL') } catch {}
    }
  }

  private ensureChild(): ChildProcessWithoutNullStreams {
    if (this.closing !== undefined) {
      throw new Error('auto-continue: core client is closed')
    }
    if (this.child !== undefined) return this.child
    const child = spawn(this.core, [], { stdio: ['pipe', 'pipe', 'pipe'] })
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
      for (const rawLine of lines) {
        const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
        if (line === '') continue
        const waiter = this.pending.shift()
        if (waiter === undefined) {
          // Unsolicited stdout line breaks request/reply framing: kill & restart on next request.
          this.failChild(child, formatReason('auto-continue: unsolicited sidecar output'), true)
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
      this.failChild(child, formatReason('auto-continue: sidecar stdin error: ' + error.message), true)
    })

    child.once('exit', (code: number | null, signal: NodeJS.Signals | null) => {
      if (this.child !== child) return
      const reason = spawnError
        ?? formatReason(`auto-continue: sidecar exited (code=${String(code)}, signal=${String(signal)})`)
      this.failChild(child, reason, false)
    })

    child.once('error', (error: Error) => {
      if (this.child !== child) return
      spawnError = new Error('auto-continue: cannot start ' + this.core + ': ' + error.message)
      this.failChild(child, spawnError, false)
    })

    return child
  }

  private async stop(): Promise<void> {
    const child = this.child
    this.child = undefined
    this.configuredChild = undefined
    const closeErr = new Error('auto-continue: core client is closed')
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
