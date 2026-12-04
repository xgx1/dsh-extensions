/**
 * Hardened stdio NDJSON client for the `dsh-llm-retry-schedule-core` Rust sidecar.
 *
 * All schedule validation, canonical policy-key generation, tiered delay/jitter
 * math, and per-session/per-provider retry state live in the Rust core (`rust/`).
 * This module owns only process lifecycle, framing, timeouts, and JS-to-JSON
 * boundary marshaling.
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { LlmFailure, ResolvedRetryPolicy } from '@deepseek-ai/dsh-llm'
import type { LlmRetryEventData, LlmRetryStartedEventData, RetryId } from '@deepseek-ai/dsh-llm-retry'

/** One tier in the ascending delay table. */
export interface ScheduleTier {
  /** 1-based retry number from which this delay applies. */
  readonly fromRetry: number
  /** Wait in milliseconds before sending the retry. */
  readonly delayMs: number
}

/** Plugin configuration; every field has a default, so an empty `config:` row is valid. */
export interface RetryScheduleConfig {
  /** Eligible retries per request step before this plugin delegates down the chain. Default 1000. */
  readonly maxRetries?: number
  /** Ascending delay table; defaults to 5s (1-4), 10s (5-19), 60s (20+). */
  readonly schedule?: readonly ScheduleTier[]
  /** Failure codes this plugin owns. Omitted: provider policy's codes, else built-in defaults. */
  readonly retryableCodes?: readonly string[]
  /** Symmetric random multiplier range around one; 0 keeps every scheduled wait exact. Default 0. */
  readonly jitterRatio?: number
}

/** Validated, immutable retry policy returned by the Rust core. */
export interface ResolvedRetrySchedule {
  readonly maxRetries: number
  readonly tiers: readonly ScheduleTier[]
  readonly retryableCodes?: readonly string[]
  readonly jitterRatio: number
  readonly policyKey: string
  readonly maxScheduledDelayMs: number
}

/** Built-in default values owned by the Rust core. */
export interface RetryScheduleDefaults {
  readonly maxRetries: number
  readonly schedule: readonly ScheduleTier[]
  readonly retryableCodes: readonly string[]
  readonly jitterRatio: number
  readonly maxTimerDelayMs: number
}

/** Request payload for `RetryCoreClient.decideRetry`. */
export interface DecideRetryRequest {
  readonly sessionId: string
  readonly provider: string
  readonly turn: number
  readonly step: number
  readonly failure: LlmFailure
  readonly retryPolicy?: ResolvedRetryPolicy | undefined
  readonly randomUnit?: number | null
}

/** Decision returned by the Rust core for one failed model request. */
export type RetryDecision =
  | {
    readonly action: 'give_up'
    readonly reason: 'non_retryable' | 'budget_exhausted'
    readonly maxRetries: number
    readonly code: string
  }
  | {
    readonly action: 'retry'
    readonly delayMs: number
    readonly retry: number
    readonly maxRetries: number
    readonly retryId: RetryId
    readonly policyKey: string
    readonly retryEventData: Extract<LlmRetryEventData, { mode: 'normal' }>
    readonly retryStartedEventData: LlmRetryStartedEventData
  }

/** Optional timeouts for the sidecar client. */
export interface RetryCoreClientOptions {
  /** Per-request reply deadline in milliseconds (default: 5000). */
  readonly requestTimeoutMs?: number
  /** Grace period before SIGTERM/SIGKILL during close (default: 2000). */
  readonly stopTimeoutMs?: number
}

type WireReply = ({ ok: true } & Record<string, unknown>) | { ok: false; error: string }

interface Waiter {
  resolve(line: string): void
  reject(error: Error): void
}

const DEFAULT_REQUEST_TIMEOUT_MS = 5000
const DEFAULT_STOP_TIMEOUT_MS = 2000
const SIGKILL_GRACE_MS = 500
const MAX_STDERR_TAIL = 2048

// Wall-clock IPC deadlines must not fire when tests fast-forward retry delays with fake timers.
const realSetTimeout = globalThis.setTimeout
const realClearTimeout = globalThis.clearTimeout

/** Resolve the Rust sidecar binary path, honoring win32 `.exe` and `CARGO_TARGET_DIR`. */
export function resolveDefaultCore(): string {
  const binName = process.platform === 'win32'
    ? 'dsh-llm-retry-schedule-core.exe'
    : 'dsh-llm-retry-schedule-core'
  const local = fileURLToPath(new URL(`../rust/target/release/${binName}`, import.meta.url))
  const cargoTargetDir = process.env['CARGO_TARGET_DIR']?.trim()
  if (cargoTargetDir !== undefined && cargoTargetDir !== '') {
    const fromEnv = join(cargoTargetDir, 'release', binName)
    if (existsSync(fromEnv) || !existsSync(local)) return fromEnv
  }
  return local
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

/**
 * Preserve JS prototype distinctions that plain `JSON.stringify` would erase
 * (for example `new Map()` or class instances turning into `{}`) so the Rust
 * validator receives a non-object token and rejects them authoritatively.
 */
function marshalRawValue(value: unknown, seen = new WeakSet<object>()): unknown {
  if (value === null || typeof value !== 'object') return value
  if (seen.has(value)) return '[Circular]'
  if (Array.isArray(value)) {
    seen.add(value)
    const out = value.map(item => (item === undefined ? null : marshalRawValue(item, seen)))
    seen.delete(value)
    return out
  }
  if (!isPlainObject(value)) {
    return Object.prototype.toString.call(value)
  }
  seen.add(value)
  const out: Record<string, unknown> = {}
  for (const [key, entry] of Object.entries(value)) {
    if (entry !== undefined) out[key] = marshalRawValue(entry, seen)
  }
  seen.delete(value)
  return out
}

function freezeSchedule(raw: ResolvedRetrySchedule): ResolvedRetrySchedule {
  const tiers = Object.freeze(raw.tiers.map(tier => Object.freeze({
    fromRetry: tier.fromRetry,
    delayMs: tier.delayMs,
  })))
  const retryableCodes = raw.retryableCodes === undefined
    ? undefined
    : Object.freeze([...raw.retryableCodes])
  return Object.freeze({
    maxRetries: raw.maxRetries,
    tiers,
    retryableCodes,
    jitterRatio: raw.jitterRatio,
    policyKey: raw.policyKey,
    maxScheduledDelayMs: raw.maxScheduledDelayMs,
  })
}

/**
 * Hardened stdio NDJSON client for `dsh-llm-retry-schedule-core`.
 * Requests are answered strictly in FIFO order. Any unsolicited output,
 * timeout, malformed reply, or crash kills/detaches the child and fails
 * in-flight requests; subsequent requests respawn a clean sidecar and
 * replay the last successfully configured schedule.
 */
export class RetryCoreClient {
  private child: ChildProcessWithoutNullStreams | undefined
  private readonly pending: Waiter[] = []
  private closing: Promise<void> | undefined
  private configuredLine: string | undefined
  private readonly core: string
  private readonly requestTimeoutMs: number
  private readonly stopTimeoutMs: number

  constructor(
    core: string = resolveDefaultCore(),
    options: RetryCoreClientOptions = {},
  ) {
    this.core = core
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS
    this.stopTimeoutMs = options.stopTimeoutMs ?? DEFAULT_STOP_TIMEOUT_MS
  }

  /** Query the built-in schedule defaults from the Rust core. */
  async defaults(): Promise<RetryScheduleDefaults> {
    const reply = await this.request({ cmd: 'defaults' })
    if (!reply.ok) throw new Error('llm-retry-schedule: defaults failed: ' + reply.error)
    return {
      maxRetries: reply['maxRetries'] as number,
      schedule: reply['schedule'] as ScheduleTier[],
      retryableCodes: reply['retryableCodes'] as string[],
      jitterRatio: reply['jitterRatio'] as number,
      maxTimerDelayMs: reply['maxTimerDelayMs'] as number,
    }
  }

  /** Validate and install a schedule configuration in the Rust core. */
  async configure(config?: unknown, path?: string): Promise<ResolvedRetrySchedule> {
    const body: Record<string, unknown> = { cmd: 'configure' }
    if (config !== undefined) body['config'] = marshalRawValue(config)
    if (path !== undefined) body['path'] = path
    const line = JSON.stringify(body)
    const reply = await this.requestLine(line, true)
    if (!reply.ok) throw new Error(reply.error)
    this.configuredLine = line
    return freezeSchedule(reply['schedule'] as ResolvedRetrySchedule)
  }

  /** Compute the wait for a 1-based retry index under the currently configured schedule. */
  async computeDelay(retry: number, randomUnit?: number | null): Promise<number> {
    const body: Record<string, unknown> = { cmd: 'compute_delay', retry }
    if (randomUnit !== undefined) {
      body['randomUnit'] = randomUnit !== null && Number.isFinite(randomUnit) ? randomUnit : null
    }
    const reply = await this.request(body)
    if (!reply.ok) throw new Error('llm-retry-schedule: compute_delay failed: ' + reply.error)
    return reply['delayMs'] as number
  }

  /** Decide whether to retry or give up on one model-request failure. */
  async decideRetry(input: DecideRetryRequest): Promise<RetryDecision> {
    const body: Record<string, unknown> = {
      cmd: 'decide_retry',
      sessionId: input.sessionId,
      provider: input.provider,
      turn: input.turn,
      step: input.step,
      failure: input.failure,
    }
    if (input.retryPolicy !== undefined) {
      body['retryPolicy'] = {
        mode: input.retryPolicy.mode,
        retryableCodes: input.retryPolicy.mode === 'normal' ? input.retryPolicy.retryableCodes : undefined,
      }
    }
    if (input.randomUnit !== undefined) {
      body['randomUnit'] = input.randomUnit !== null && Number.isFinite(input.randomUnit)
        ? input.randomUnit
        : null
    }
    const reply = await this.request(body)
    if (!reply.ok) throw new Error('llm-retry-schedule: decide_retry failed: ' + reply.error)
    if (reply['action'] === 'give_up') {
      return {
        action: 'give_up',
        reason: reply['reason'] as 'non_retryable' | 'budget_exhausted',
        maxRetries: reply['maxRetries'] as number,
        code: reply['code'] as string,
      }
    }
    return {
      action: 'retry',
      delayMs: reply['delayMs'] as number,
      retry: reply['retry'] as number,
      maxRetries: reply['maxRetries'] as number,
      retryId: reply['retryId'] as RetryId,
      policyKey: reply['policyKey'] as string,
      retryEventData: reply['retryEventData'] as Extract<LlmRetryEventData, { mode: 'normal' }>,
      retryStartedEventData: reply['retryStartedEventData'] as LlmRetryStartedEventData,
    }
  }

  /** Clear retry counters for one session. */
  async clearSession(sessionId: string): Promise<void> {
    const reply = await this.request({ cmd: 'clear_session', sessionId })
    if (!reply.ok) throw new Error('llm-retry-schedule: clear_session failed: ' + reply.error)
  }

  /** Clear retry counters for all sessions. */
  async clearAll(): Promise<void> {
    const reply = await this.request({ cmd: 'clear_all' })
    if (!reply.ok) throw new Error('llm-retry-schedule: clear_all failed: ' + reply.error)
  }

  /** Stop the sidecar. Idempotent; prevents any subsequent respawn. */
  async close(): Promise<void> {
    this.closing ??= this.stop()
    await this.closing
  }

  private request(body: Record<string, unknown>): Promise<WireReply> {
    return this.requestLine(JSON.stringify(body), false)
  }

  private async requestLine(line: string, skipAutoConfigure: boolean): Promise<WireReply> {
    if (this.closing !== undefined) {
      throw new Error('llm-retry-schedule: core client is closed')
    }
    const child = this.ensureChild(skipAutoConfigure)
    const replyLine = await this.exchange(child, line)
    try {
      return JSON.parse(replyLine) as WireReply
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error)
      const failure = new Error('llm-retry-schedule: invalid sidecar JSON: ' + msg)
      this.failChild(child, failure, true)
      throw failure
    }
  }

  private exchange(child: ChildProcessWithoutNullStreams, line: string): Promise<string> {
    return new Promise<string>((resolve, reject) => {
      let settled = false
      const timer = realSetTimeout(() => {
        if (settled) return
        const timeoutError = new Error(
          `llm-retry-schedule: sidecar request timed out after ${this.requestTimeoutMs}ms`,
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
          realClearTimeout(timer)
          resolve(replyLine)
        },
        reject: (error: Error) => {
          if (settled) return
          settled = true
          realClearTimeout(timer)
          reject(error)
        },
      }

      this.pending.push(waiter)
      try {
        child.stdin.write(line + '\n')
      } catch (error: unknown) {
        const msg = error instanceof Error ? error.message : String(error)
        this.removeWaiter(waiter)
        const writeErr = new Error('llm-retry-schedule: sidecar stdin write failed: ' + msg)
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

  private ensureChild(skipAutoConfigure: boolean): ChildProcessWithoutNullStreams {
    if (this.closing !== undefined) {
      throw new Error('llm-retry-schedule: core client is closed')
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
      for (const line of lines) {
        if (line === '') continue
        const waiter = this.pending.shift()
        if (waiter === undefined) {
          this.failChild(child, formatReason('llm-retry-schedule: unsolicited sidecar output'), true)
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
      this.failChild(child, formatReason('llm-retry-schedule: sidecar stdin error: ' + error.message), true)
    })

    child.once('exit', (code: number | null, signal: NodeJS.Signals | null) => {
      if (this.child !== child) return
      const reason = spawnError
        ?? formatReason(`llm-retry-schedule: sidecar exited (code=${String(code)}, signal=${String(signal)})`)
      this.failChild(child, reason, false)
    })

    child.once('error', (error: Error) => {
      if (this.child !== child) return
      spawnError = new Error('llm-retry-schedule: cannot start ' + this.core + ': ' + error.message)
      this.failChild(child, spawnError, false)
    })

    // Replay the last validated schedule immediately on respawn before any queued command.
    if (!skipAutoConfigure && this.configuredLine !== undefined) {
      const replayLine = this.configuredLine
      const replayWaiter: Waiter = {
        resolve: (replyLine: string) => {
          try {
            const parsed = JSON.parse(replyLine) as WireReply
            if (!parsed.ok) {
              this.failChild(child, new Error('llm-retry-schedule: replay configure failed: ' + parsed.error), true)
            }
          } catch (error: unknown) {
            const msg = error instanceof Error ? error.message : String(error)
            this.failChild(child, new Error('llm-retry-schedule: invalid replay JSON: ' + msg), true)
          }
        },
        reject: () => undefined,
      }
      this.pending.push(replayWaiter)
      try {
        child.stdin.write(replayLine + '\n')
      } catch (error: unknown) {
        const msg = error instanceof Error ? error.message : String(error)
        this.removeWaiter(replayWaiter)
        this.failChild(child, new Error('llm-retry-schedule: sidecar stdin write failed: ' + msg), true)
      }
    }

    return child
  }

  private async stop(): Promise<void> {
    const child = this.child
    this.child = undefined
    const closeErr = new Error('llm-retry-schedule: core client is closed')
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
        realClearTimeout(termTimer)
        if (killTimer !== undefined) realClearTimeout(killTimer)
        if (finalTimer !== undefined) realClearTimeout(finalTimer)
        child.off('exit', finish)
        child.off('error', finish)
        resolve()
      }

      child.once('exit', finish)
      child.once('error', finish)

      const termTimer = realSetTimeout(() => {
        try { child.kill('SIGTERM') } catch {}
        killTimer = realSetTimeout(() => {
          try { child.kill('SIGKILL') } catch {}
          finalTimer = realSetTimeout(finish, 200)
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
