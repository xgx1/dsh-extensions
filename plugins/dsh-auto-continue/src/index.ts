/**
 * `dsh-auto-continue` — host-side auto-continuation when a root session's turn
 * hits the output-token ceiling (`turn/end` with `reason.kind === 'max-tokens'`).
 *
 * @module dsh-auto-continue
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'

export const name = 'auto-continue'
export const inject = ['agents', 'sessions'] as const

export const DEFAULT_MAX_CONTINUES = 5
export const MAX_CONTINUES_CAP = 50
export const DEFAULT_PROMPT = 'Continue'

export interface Config {
  /** Enable automatic continuation on max-tokens turns. Default `true`. */
  readonly enabled?: boolean
  /** Maximum consecutive max-tokens continuations per session (0..50). Default `5`. */
  readonly maxContinues?: number
  /** Non-empty user prompt sent as follow-up. Default `'Continue'`. */
  readonly prompt?: string
}

export interface ResolvedAutoContinueConfig {
  readonly enabled: boolean
  readonly maxContinues: number
  readonly prompt: string
}

const CONFIG_KEYS: ReadonlySet<string> = new Set(['enabled', 'maxContinues', 'prompt'])

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

/**
 * Validate and default the plugin configuration.
 * @param config - the profile row's config; `undefined` selects defaults.
 * @returns an immutable resolved configuration.
 * @throws when the configuration is non-object, has unknown keys, or has invalid field values.
 */
export function resolveConfig(config: Config | undefined = {}): ResolvedAutoContinueConfig {
  if (!isPlainObject(config)) {
    throw new Error('auto-continue: config must be a plain object')
  }
  for (const key of Object.keys(config)) {
    if (!CONFIG_KEYS.has(key)) throw new Error(`auto-continue: unknown config key "${key}"`)
  }

  const enabled = config.enabled ?? true
  if (typeof enabled !== 'boolean') {
    throw new Error('auto-continue: enabled must be a boolean')
  }

  const maxContinues = config.maxContinues ?? DEFAULT_MAX_CONTINUES
  if (typeof maxContinues !== 'number' || !Number.isSafeInteger(maxContinues) || maxContinues < 0 || maxContinues > MAX_CONTINUES_CAP) {
    throw new Error(`auto-continue: maxContinues must be an integer between 0 and ${MAX_CONTINUES_CAP}`)
  }

  const prompt = config.prompt ?? DEFAULT_PROMPT
  if (typeof prompt !== 'string' || prompt.trim().length === 0) {
    throw new Error('auto-continue: prompt must be a non-empty string')
  }

  return Object.freeze({ enabled, maxContinues, prompt })
}

/**
 * Install the host-side `max-tokens` continuation listener.
 * @param ctx - plugin context owning the session listeners and counter state.
 * @param config - deployment configuration.
 */
export function apply(ctx: Context, config: Config = {}): void {
  const resolved = resolveConfig(config)
  const counts = new Map<string, number>()
  // Session.append forbids reentrant appends during session/event publication;
  // when the agent is still in its running phase at turn/end, defer delivery to
  // the immediately following agent/status -> 'idle' transition.
  const pending = new Set<SessionId>()

  function deliver(agent: Agent, sessionId: SessionId): void {
    const count = counts.get(sessionId) ?? 0
    if (count >= resolved.maxContinues) {
      ctx.logger.warn(
        `auto-continue: session "${sessionId}" reached maxContinues (${resolved.maxContinues}); stopping`,
      )
      return
    }
    counts.set(sessionId, count + 1)
    try {
      agent.followup(createUserMessage({
        content: [{ type: 'text', text: resolved.prompt }],
        source: { kind: 'user' },
      }))
    } catch (error: unknown) {
      if (count === 0) counts.delete(sessionId)
      else counts.set(sessionId, count)
      ctx.logger.warn(
        `auto-continue: failed to enqueue follow-up for "${sessionId}": ${error instanceof Error ? error.message : String(error)}`,
      )
    }
  }

  ctx.effect(() => {
    if (!resolved.enabled) return () => { counts.clear(); pending.clear() }

    const disposeEvents = ctx.on('session/event', (session, event) => {
      if (session.header.origin !== undefined) return
      if (event.type === 'turn/start') {
        pending.delete(session.id)
        return
      }
      if (event.type !== 'turn/end') return
      if (event.data.reason.kind !== 'max-tokens') {
        counts.delete(session.id)
        pending.delete(session.id)
        return
      }
      const count = counts.get(session.id) ?? 0
      if (count >= resolved.maxContinues) {
        ctx.logger.warn(
          `auto-continue: session "${session.id}" reached maxContinues (${resolved.maxContinues}); stopping`,
        )
        return
      }
      const agent = ctx.agents.get(session.id)
      if (agent === undefined) return
      if (agent.status === 'running') {
        pending.add(session.id)
        return
      }
      deliver(agent, session.id)
    })

    const disposeStatus = ctx.on('agent/status', ({ agent, status }) => {
      if (status !== 'idle' || !pending.delete(agent.id)) return
      deliver(agent, agent.id)
    })

    const disposeDisposed = ctx.on('session/disposed', (session) => {
      counts.delete(session.id)
      pending.delete(session.id)
    })

    return () => {
      disposeEvents()
      disposeStatus()
      disposeDisposed()
      counts.clear()
      pending.clear()
    }
  }, 'auto-continue: max-tokens listener')
}
