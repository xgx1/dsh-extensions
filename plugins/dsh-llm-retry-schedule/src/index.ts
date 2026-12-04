/**
 * `dsh-llm-retry-schedule` — thin DSH Cordis host boundary fronting the
 * `dsh-llm-retry-schedule-core` Rust sidecar.
 *
 * The Rust core owns 100% of schedule validation, canonical policy-key
 * computation, tiered delay/jitter math, Retry-After capping, effective
 * retryable-code resolution, and per-session/per-provider retry state.
 * This module owns only Cordis plugin wiring: `agent/request-error` waterfall
 * registration (`prepend: true`), downstream `next()` delegation, cancellable
 * waits, durable `llm/retry` / `llm/retry-started` session appends, and
 * lifecycle/session-reset cleanup inside one `ctx.effect`.
 *
 * @module dsh-llm-retry-schedule
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent, RequestErrorAction } from '@deepseek-ai/dsh-agent'
import type { LlmFailure, ResolvedRetryPolicy } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-llm-retry/types'
import type {} from '@deepseek-ai/dsh-session'
import {
  RetryCoreClient,
  resolveDefaultCore,
  type ResolvedRetrySchedule,
  type RetryCoreClientOptions,
  type RetryDecision,
  type RetryScheduleConfig,
  type RetryScheduleDefaults,
  type ScheduleTier,
} from './core.ts'

export { RetryCoreClient, resolveDefaultCore }
export type {
  ResolvedRetrySchedule,
  RetryCoreClientOptions,
  RetryDecision,
  RetryScheduleConfig,
  RetryScheduleDefaults,
  ScheduleTier,
}

export const name = 'llm-retry-schedule'

/** Failure events come from agents and series reset events come from sessions. */
export const inject = ['agents', 'sessions'] as const

/** Plugin configuration; see {@link RetryScheduleConfig}. */
export type Config = RetryScheduleConfig

/** Non-serializable hooks used to make timing deterministic in tests. */
export interface RetryInternals {
  /** Random sample in the inclusive zero-to-one range used for jitter. */
  random?: () => number
  /** Cancellable wait; resolves `false` when the signal aborted first. */
  sleep?: (delayMs: number, signal: AbortSignal) => Promise<boolean>
  /** Optional path to the Rust core binary (defaults to package release binary). */
  core?: string
  /** Optional sidecar client timeout overrides. */
  coreOptions?: RetryCoreClientOptions
}

/** The `agent/request-error` payload this plugin reads. */
interface RequestErrorPayload {
  agent: Agent
  turn: number
  step: number
  provider: string
  failure: LlmFailure
  retryPolicy: ResolvedRetryPolicy | undefined
  signal: AbortSignal
}

/** Events whose arrival closes the retry series of the step they belong to. */
const SERIES_END_EVENTS: ReadonlySet<string> = new Set(['step/start', 'step/end', 'turn/end'])

/**
 * Cancellable sleep that resolves `true` when `delayMs` elapses and `false`
 * when `signal` aborts before completion.
 */
export function cancellableDelay(delayMs: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false)
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve(true)
    }, delayMs)
    function onAbort(): void {
      clearTimeout(timer)
      resolve(false)
    }
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

type DownstreamOutcome =
  | { readonly type: 'decision'; readonly decision: RequestErrorAction }
  | { readonly type: 'error'; readonly error: unknown }

async function settleDownstream(next: () => Promise<RequestErrorAction>): Promise<DownstreamOutcome> {
  try {
    return { type: 'decision', decision: await next() }
  } catch (error: unknown) {
    return { type: 'error', error }
  }
}

/**
 * Install the tiered retry budget backed by the Rust core.
 * @param ctx - plugin context that owns the listeners, active waits, and Rust sidecar.
 * @param config - row configuration; every field has a default, so `{}` is valid.
 * @param internals - deterministic timing hooks and optional core binary overrides for tests.
 * @throws when the Rust core rejects an invalid configuration at load time.
 */
export async function apply(
  ctx: Context,
  config: Config = {},
  internals: RetryInternals = {},
): Promise<void> {
  const core = new RetryCoreClient(internals.core, internals.coreOptions)
  let schedule: ResolvedRetrySchedule
  try {
    schedule = await core.configure(config)
  } catch (error: unknown) {
    await core.close()
    throw error
  }
  if (ctx.fiber?.uid === null) {
    await core.close()
    return
  }

  ctx.logger.info(
    `llm-retry-schedule: active — maxRetries=${schedule.maxRetries}, `
    + `waits=${schedule.tiers.map(tier => `retry>=${tier.fromRetry}:${tier.delayMs}ms`).join(' ')}, `
    + `jitter=${schedule.jitterRatio}`,
  )

  const random = internals.random ?? Math.random
  const sleep = internals.sleep ?? cancellableDelay
  const lifetime = new AbortController()
  const active = new Set<Promise<RequestErrorAction>>()

  function track(operation: Promise<RequestErrorAction>): Promise<RequestErrorAction> {
    const tracked = operation.finally(() => active.delete(tracked))
    active.add(tracked)
    return tracked
  }

  async function recover(
    { agent, turn, step, provider, failure, retryPolicy, signal }: RequestErrorPayload,
    next: () => Promise<RequestErrorAction>,
  ): Promise<RequestErrorAction> {
    const fusedSignal = AbortSignal.any([signal, lifetime.signal])
    if (fusedSignal.aborted) return

    const isAlways = retryPolicy?.mode === 'always'
    if (isAlways) {
      const downstream = await settleDownstream(next)
      if (fusedSignal.aborted) return
      if (downstream.type === 'error') {
        ctx.logger.warn(
          `llm-retry-schedule: provider "${provider}" downstream recovery failed: ${String(downstream.error)}`,
        )
      }
      if (downstream.type === 'decision' && downstream.decision?.kind === 'retry') {
        return downstream.decision
      }
    }

    const rawRandom = random()
    let decision: RetryDecision
    try {
      decision = await core.decideRetry({
        sessionId: agent.session.id,
        provider,
        turn,
        step,
        failure,
        retryPolicy,
        randomUnit: Number.isFinite(rawRandom) ? rawRandom : null,
      })
    } catch (error: unknown) {
      if (fusedSignal.aborted) return
      ctx.logger.warn(
        `llm-retry-schedule: core decision failed for provider "${provider}": ${String(error)}`,
      )
      return isAlways ? undefined : next()
    }
    if (fusedSignal.aborted) return

    if (decision.action === 'give_up') {
      if (decision.reason === 'budget_exhausted') {
        const suffix = isAlways ? '' : '; delegating to the next recovery owner'
        ctx.logger.warn(
          `llm-retry-schedule: provider "${provider}" used all ${decision.maxRetries} `
          + `scheduled retries on ${decision.code}${suffix}`,
        )
      }
      return isAlways ? undefined : next()
    }

    agent.session.append('llm/retry', decision.retryEventData)
    if (!await sleep(decision.delayMs, fusedSignal) || fusedSignal.aborted) return
    agent.session.append('llm/retry-started', decision.retryStartedEventData)
    return { kind: 'retry' }
  }

  ctx.effect(() => {
    const disposeListener = ctx.on('agent/request-error', (
      payload: RequestErrorPayload,
      next: () => Promise<RequestErrorAction>,
    ) => {
      if (lifetime.signal.aborted) return Promise.resolve<RequestErrorAction>(undefined)
      return track(recover(payload, next))
    }, { prepend: true })

    const disposeSessionEvents = ctx.on('session/event', (session, event) => {
      if (SERIES_END_EVENTS.has(event.type) && !lifetime.signal.aborted) {
        void core.clearSession(session.id).catch(() => undefined)
      }
    })

    const disposeSessionDisposed = ctx.on('session/disposed', (session) => {
      if (!lifetime.signal.aborted) {
        void core.clearSession(session.id).catch(() => undefined)
      }
    })

    return async () => {
      disposeSessionDisposed()
      disposeSessionEvents()
      disposeListener()
      lifetime.abort(new Error('llm-retry-schedule plugin disposed'))
      await Promise.allSettled([...active])
      await core.close()
    }
  }, 'llm-retry-schedule: abort, drain active waits, and close core')
}
