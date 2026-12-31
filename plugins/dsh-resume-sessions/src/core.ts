/**
 * Hardened stdio NDJSON client for the `dsh-resume-sessions-core` Rust binary.
 *
 * All non-DSH business logic (config validation, turn-event policy, sweep
 * selection, goal/writer-held classification, and SQLite persistence in
 * `resume-sessions.db`) lives in `rust/`. This module only manages the subprocess
 * lifecycle and line-delimited JSON framing.
 */
import { execFileSync, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

/** Plugin configuration accepted by `apply(ctx, config)`. */
export interface Config {
  /** Resume interrupted conversations after boot. `false` keeps tracking and resumes nothing. */
  readonly enabled?: boolean
  /** Spacing between two resumed conversations, in milliseconds (0..60000); the sweep is serial. */
  readonly delayMs?: number
  /** Optional model-visible follow-up text delivered when resuming an interrupted conversation. */
  readonly prompt?: string
  /** Optional override path for `resume-sessions.db` (defaults to `<DSH_HOME>/resume-sessions.db`). */
  readonly dbPath?: string
}

/** Validated deployment configuration returned by the Rust core. */
export interface ResolvedConfig {
  readonly enabled: boolean
  readonly delayMs: number
  readonly prompt: string
  readonly dbPath?: string
}

/** Stored session header fields sent to Rust for sweep selection. */
export interface StoredHeader {
  readonly id: string
  readonly origin?: string
}

/** Live agent entry observed in the host's Agents registry. */
export interface LiveAgent {
  readonly id: string
  readonly status?: string
}

/** Partitioned sweep candidates returned by Rust `select_resumes`. */
export interface ResumeSelection {
  readonly resume: string[]
  readonly drop: string[]
  readonly live: string[]
}

/** Disposition returned by Rust `record_session_event`. */
export type EventAction = 'kept' | 'dropped' | 'ignored'

/** Optional timeouts for the sidecar client. */
export interface ResumeCoreOptions {
  /** Per-request reply deadline in milliseconds (default: 5000). */
  readonly requestTimeoutMs?: number
  /** Grace period before SIGTERM/SIGKILL during close (default: 2000). */
  readonly stopTimeoutMs?: number
}

type OkReply = {
  ok: true
  config?: ResolvedConfig
  interrupted?: boolean
  blocks?: boolean
  needsResume?: boolean
  writerHeld?: boolean
  resume?: string[]
  drop?: string[]
  live?: string[]
  action?: EventAction
  sessions?: string[]
}

type Reply = OkReply | { ok: false; error: string }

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
    ? 'dsh-resume-sessions-core.exe'
    : 'dsh-resume-sessions-core'
  const local = fileURLToPath(new URL(`../rust/target/release/${binName}`, import.meta.url))
  const cargoTargetDir = process.env['CARGO_TARGET_DIR']?.trim()
  if (cargoTargetDir !== undefined && cargoTargetDir !== '') {
    const fromEnv = join(cargoTargetDir, 'release', binName)
    if (existsSync(fromEnv) || !existsSync(local)) return fromEnv
  }
  return local
}

/**
 * Convert a JS config argument into a JSON-safe payload for Rust without
 * hiding non-plain prototypes or unknown keys whose value is `undefined`.
 */
function serializeConfigInput(raw: unknown): { config: unknown; undefinedKeys: string[] } {
  if (raw === undefined) return { config: {}, undefinedKeys: [] }
  if (typeof raw !== 'object' || raw === null) {
    const safe = typeof raw === 'function' || typeof raw === 'symbol' || typeof raw === 'bigint' ? null : raw
    return { config: safe, undefinedKeys: [] }
  }
  const proto = Object.getPrototypeOf(raw)
  if (proto !== Object.prototype && proto !== null) {
    return { config: null, undefinedKeys: [] }
  }
  const sanitized: Record<string, unknown> = {}
  const undefinedKeys: string[] = []
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (value === undefined) {
      undefinedKeys.push(key)
    } else if (typeof value === 'function' || typeof value === 'symbol' || typeof value === 'bigint') {
      sanitized[key] = null
    } else {
      sanitized[key] = value
    }
  }
  return { config: sanitized, undefinedKeys }
}

function assertOk(reply: Reply, op: string): OkReply {
  if (!reply.ok) throw new Error(reply.error || `resume-sessions: ${op} failed`)
  return reply
}

/**
 * Synchronously validate and default deployment configuration via the Rust core
 * (`--resolve-config`), so Cordis `apply(ctx, config)` fails fast without
 * duplicating validation logic in TypeScript.
 */
export function resolveConfig(
  config: Config = {},
  core: string = resolveDefaultCore(),
): ResolvedConfig {
  const payload = JSON.stringify(serializeConfigInput(config)) + '\n'
  let stdout: string
  try {
    stdout = execFileSync(core, ['--resolve-config'], {
      input: payload,
      encoding: 'utf8',
      timeout: DEFAULT_REQUEST_TIMEOUT_MS,
      maxBuffer: 1024 * 1024,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
  } catch (error: unknown) {
    const detail = error instanceof Error ? error.message : String(error)
    throw new Error(`resume-sessions: cannot validate config with ${core}: ${detail}`)
  }
  const line = stdout.split('\n').find(part => part.length > 0)
  if (line === undefined) {
    throw new Error('resume-sessions: empty response from config validator')
  }
  let reply: Reply
  try {
    reply = JSON.parse(line) as Reply
  } catch (error: unknown) {
    const detail = error instanceof Error ? error.message : String(error)
    throw new Error(`resume-sessions: invalid sidecar JSON: ${detail}`)
  }
  const ok = assertOk(reply, 'resolve_config')
  if (ok.config === undefined) {
    throw new Error('resume-sessions: resolve_config returned no config')
  }
  return ok.config
}

/**
 * Persistent stdio NDJSON client for `dsh-resume-sessions-core`.
 * Requests execute strictly in submission order; `close()` drains in-flight
 * writes before terminating, rejects new submissions immediately, and escalates
 * `SIGTERM` -> `SIGKILL` if the child fails to exit within `stopTimeoutMs`.
 */
export class ResumeCoreClient {
  private child: ChildProcessWithoutNullStreams | undefined
  private readonly pending: Waiter[] = []
  private closing: Promise<void> | undefined
  private readonly core: string
  private readonly requestTimeoutMs: number
  private readonly stopTimeoutMs: number

  constructor(
    private readonly path: string,
    core: string = resolveDefaultCore(),
    options: ResumeCoreOptions = {},
  ) {
    this.core = core
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS
    this.stopTimeoutMs = options.stopTimeoutMs ?? DEFAULT_STOP_TIMEOUT_MS
  }

  async resolveConfig(raw: unknown = {}): Promise<ResolvedConfig> {
    const { config, undefinedKeys } = serializeConfigInput(raw)
    const reply = assertOk(
      await this.request({ cmd: 'resolve_config', config, undefinedKeys }),
      'resolve_config',
    )
    if (reply.config === undefined) {
      throw new Error('resume-sessions: resolve_config returned no config')
    }
    return reply.config
  }

  async interruptedByShutdown(reason: unknown): Promise<boolean> {
    const reply = assertOk(
      await this.request({ cmd: 'interrupted_by_shutdown', reason: reason ?? null }),
      'interrupted_by_shutdown',
    )
    return Boolean(reply.interrupted)
  }

  async goalBlocksResume(phase: string | undefined): Promise<boolean> {
    const reply = assertOk(
      await this.request({ cmd: 'goal_blocks_resume', ...(phase !== undefined ? { phase } : {}) }),
      'goal_blocks_resume',
    )
    return Boolean(reply.blocks)
  }

  async liveAgentNeedsResume(status: string | undefined): Promise<boolean> {
    const reply = assertOk(
      await this.request({ cmd: 'live_agent_needs_resume', ...(status !== undefined ? { status } : {}) }),
      'live_agent_needs_resume',
    )
    return Boolean(reply.needsResume)
  }

  async isWriterHeldError(error: unknown): Promise<boolean> {
    const body: Record<string, unknown> = { cmd: 'is_writer_held_error' }
    if (typeof error === 'object' && error !== null) {
      const rec = error as { code?: unknown; name?: unknown; message?: unknown }
      if (typeof rec.code === 'string') body.code = rec.code
      if (typeof rec.name === 'string') body.name = rec.name
      if (typeof rec.message === 'string') body.message = rec.message
    }
    const reply = assertOk(await this.request(body), 'is_writer_held_error')
    return Boolean(reply.writerHeld)
  }

  async selectResumes(input: {
    readonly headers?: readonly StoredHeader[]
    readonly archivedIds: readonly string[]
    readonly liveIds?: readonly string[]
    readonly liveAgents?: readonly LiveAgent[]
  }): Promise<ResumeSelection> {
    const reply = assertOk(
      await this.request({
        cmd: 'select_resumes',
        ...(input.headers !== undefined ? { headers: input.headers } : {}),
        archivedIds: input.archivedIds,
        ...(input.liveIds !== undefined ? { liveIds: input.liveIds } : {}),
        ...(input.liveAgents !== undefined ? { liveAgents: input.liveAgents } : {}),
      }),
      'select_resumes',
    )
    return {
      resume: reply.resume ?? [],
      drop: reply.drop ?? [],
      live: reply.live ?? [],
    }
  }

  async recordSessionEvent(input: {
    readonly sessionId: string
    readonly origin?: string
    readonly eventType: string
    readonly reason?: unknown
    readonly nowMs?: number
  }): Promise<EventAction> {
    const reply = assertOk(
      await this.request({
        cmd: 'record_session_event',
        sessionId: input.sessionId,
        ...(input.origin !== undefined ? { origin: input.origin } : {}),
        eventType: input.eventType,
        ...(input.reason !== undefined ? { reason: input.reason } : {}),
        ...(input.nowMs !== undefined ? { nowMs: input.nowMs } : {}),
      }),
      'record_session_event',
    )
    return reply.action ?? 'ignored'
  }

  async keep(sessionId: string): Promise<void> {
    assertOk(await this.request({ cmd: 'keep', sessionId }), 'keep')
  }

  async drop(sessionId: string): Promise<void> {
    assertOk(await this.request({ cmd: 'drop', sessionId }), 'drop')
  }

  async dropAll(sessionIds?: readonly string[]): Promise<void> {
    if (this.closing !== undefined) {
      throw new Error('resume-sessions: core is closed')
    }
    if (sessionIds !== undefined && sessionIds.length === 0) return
    assertOk(
      await this.request({
        cmd: 'drop_all',
        ...(sessionIds !== undefined ? { sessionIds } : {}),
      }),
      'drop_all',
    )
  }

  async list(): Promise<string[]> {
    const reply = assertOk(await this.request({ cmd: 'list' }), 'list')
    return reply.sessions ?? []
  }

  /** Drain in-flight work and stop the sidecar. Idempotent; blocks respawn. */
  async close(): Promise<void> {
    this.closing ??= this.stop()
    await this.closing
  }

  private async request(body: Record<string, unknown>): Promise<Reply> {
    if (this.closing !== undefined) {
      throw new Error('resume-sessions: core is closed')
    }
    const child = this.ensureChild()
    const line = await this.exchange(child, JSON.stringify(body))
    try {
      return JSON.parse(line) as Reply
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error)
      const failure = new Error('resume-sessions: invalid sidecar JSON: ' + msg)
      this.failChild(child, failure, true)
      throw failure
    }
  }

  private exchange(child: ChildProcessWithoutNullStreams, line: string): Promise<string> {
    return new Promise<string>((resolve, reject) => {
      let settled = false
      const timer = setTimeout(() => {
        if (settled) return
        const timeoutError = new Error(`resume-sessions: sidecar request timed out after ${this.requestTimeoutMs}ms`)
        this.removeWaiter(waiter)
        waiter.reject(timeoutError)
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
        const writeErr = new Error('resume-sessions: sidecar stdin write failed: ' + msg)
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
      throw new Error('resume-sessions: core is closed')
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
          this.failChild(child, formatReason('resume-sessions: unsolicited sidecar output'), true)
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
      if (this.child !== child || child.pid === undefined) return
      this.failChild(child, formatReason('resume-sessions: sidecar stdin error: ' + error.message), true)
    })

    child.once('exit', (code: number | null, signal: NodeJS.Signals | null) => {
      if (this.child !== child) return
      const reason = spawnError
        ?? formatReason(`resume-sessions: sidecar exited (code=${String(code)}, signal=${String(signal)})`)
      this.failChild(child, reason, false)
    })

    child.once('error', (error: Error) => {
      if (this.child !== child) return
      spawnError = new Error('resume-sessions: cannot start ' + this.core + ': ' + error.message)
      this.failChild(child, spawnError, false)
    })

    return child
  }

  private async stop(): Promise<void> {
    const child = this.child
    if (child === undefined) return

    const rejectRemaining = (): void => {
      if (this.child === child) {
        this.child = undefined
        const closeErr = new Error('resume-sessions: core is closed')
        for (const waiter of this.pending.splice(0)) waiter.reject(closeErr)
      }
    }

    if (child.exitCode !== null || child.signalCode !== null) {
      rejectRemaining()
      return
    }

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
        rejectRemaining()
        resolve()
      }

      child.once('exit', finish)
      child.once('error', finish)

      const termTimer = setTimeout(() => {
        rejectRemaining()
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
            // Drain already-queued requests first, then pair the `close` reply line.
            this.pending.push({ resolve: () => {}, reject: () => {} })
            child.stdin.end('{"cmd":"close"}\n')
          } else {
            rejectRemaining()
            try { child.kill('SIGTERM') } catch {}
          }
        } catch {
          rejectRemaining()
        }
      }
    })
  }
}
