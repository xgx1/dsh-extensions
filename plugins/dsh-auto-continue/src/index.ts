/**
 * `dsh-auto-continue` — thin DSH Cordis host boundary for automatic
 * continuation when a root session's turn hits the output-token ceiling
 * (`turn/end` with `reason.kind === 'max-tokens'`).
 *
 * All configuration validation and per-session continuation state live in the
 * Rust core binary (`rust/`); this module only binds Cordis events and invokes
 * `agent.followup` when Rust returns `action: 'followup'`.
 *
 * @module dsh-auto-continue
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'
import {
  AutoContinueCoreClient,
  resolveDefaultCore,
  type CoreAction,
  type CoreClientOptions,
  type ResolvedAutoContinueConfig,
  type TurnEndInput,
} from './core.ts'

export {
  AutoContinueCoreClient,
  resolveDefaultCore,
  type CoreAction,
  type CoreClientOptions,
  type ResolvedAutoContinueConfig,
  type TurnEndInput,
}

export const name = 'auto-continue'
export const inject = ['agents', 'sessions'] as const

export interface Config {
  /** Enable automatic continuation on max-tokens turns. Default `true`. */
  readonly enabled?: boolean
  /** Maximum consecutive max-tokens continuations per session (0..50). Default `5`. */
  readonly maxContinues?: number
  /** Non-empty user prompt sent as follow-up. Default `'Continue'`. */
  readonly prompt?: string
}

/**
 * Install the host-side `max-tokens` continuation listener backed by the Rust core.
 * @param ctx - plugin context owning the session/agent listeners and core lifecycle.
 * @param config - deployment configuration validated by the Rust core.
 */
export async function apply(ctx: Context, config?: Config): Promise<void> {
  const core = new AutoContinueCoreClient()
  let resolved: ResolvedAutoContinueConfig
  try {
    resolved = await core.configure(config)
  } catch (error: unknown) {
    await core.close()
    throw error
  }

  if (!resolved.enabled) {
    await core.close()
    return
  }

  let disposed = false
  // Transport-level tracking only: tells `agent/status -> idle` whether an
  // async `onTurnEnd` RPC is still in-flight or returned `defer`, so the idle
  // transition holds `agent.runMaintenance` across the short stdio round-trip
  // and `agent.whenIdle()` follows any triggered continuation turn seamlessly.
  const inFlightTurnEnds = new Map<SessionId, number>()
  const deferredSessions = new Set<SessionId>()

  const isClosedError = (error: unknown): boolean =>
    disposed && error instanceof Error && error.message.includes('core client is closed')

  const logCoreError = (stage: string, sessionId: SessionId, error: unknown): void => {
    if (isClosedError(error)) return
    ctx.logger.warn(
      `auto-continue: core error on ${stage} for "${sessionId}": ${error instanceof Error ? error.message : String(error)}`,
    )
  }

  async function deliverFollowup(
    sessionId: SessionId,
    prompt: string,
    signal?: AbortSignal,
  ): Promise<void> {
    if (disposed || signal?.aborted === true) {
      if (!disposed) {
        await core.onFollowupFailed(sessionId).catch(() => undefined)
      }
      return
    }
    const agent = ctx.agents.get(sessionId)
    if (agent === undefined) {
      await core.onFollowupFailed(sessionId).catch(() => undefined)
      return
    }
    try {
      agent.followup(createUserMessage({
        content: [{ type: 'text', text: prompt }],
        source: { kind: 'user' },
      }))
    } catch (error: unknown) {
      ctx.logger.warn(
        `auto-continue: failed to enqueue follow-up for "${sessionId}": ${error instanceof Error ? error.message : String(error)}`,
      )
      if (!disposed) {
        await core.onFollowupFailed(sessionId).catch(() => undefined)
      }
    }
  }

  async function handleTurnEnd(
    sessionId: SessionId,
    origin: string | undefined,
    reasonKind: string,
    agentStatus: 'idle' | 'running' | undefined,
  ): Promise<void> {
    inFlightTurnEnds.set(sessionId, (inFlightTurnEnds.get(sessionId) ?? 0) + 1)
    try {
      const action = await core.onTurnEnd({ sessionId, origin, reasonKind, agentStatus })
      if (disposed) return
      if (action.action === 'defer') {
        deferredSessions.add(sessionId)
        return
      }
      deferredSessions.delete(sessionId)
      if (action.action === 'followup') {
        await deliverFollowup(sessionId, action.prompt)
        return
      }
      if (action.reason === 'max-continues') {
        ctx.logger.warn(
          `auto-continue: session "${sessionId}" reached maxContinues (${resolved.maxContinues}); stopping`,
        )
      }
    } catch (error: unknown) {
      logCoreError('turn/end', sessionId, error)
    } finally {
      const remaining = (inFlightTurnEnds.get(sessionId) ?? 1) - 1
      if (remaining <= 0) inFlightTurnEnds.delete(sessionId)
      else inFlightTurnEnds.set(sessionId, remaining)
    }
  }

  async function handleAgentStatus(
    sessionId: SessionId,
    status: 'idle' | 'running',
    signal?: AbortSignal,
  ): Promise<void> {
    try {
      const action = await core.onAgentStatus(sessionId, status)
      if (disposed) return
      if (status === 'idle') deferredSessions.delete(sessionId)
      if (action.action === 'followup') {
        await deliverFollowup(sessionId, action.prompt, signal)
      }
    } catch (error: unknown) {
      logCoreError('agent/status', sessionId, error)
    }
  }

  try {
    ctx.effect(() => {
      const disposeEvents = ctx.on('session/event', (session, event) => {
        if (event.type === 'turn/start') {
          deferredSessions.delete(session.id)
          return core.onTurnStart(session.id).then(
            () => { deferredSessions.delete(session.id) },
            (error: unknown) => { logCoreError('turn/start', session.id, error) },
          )
        }
        if (event.type !== 'turn/end') return
        const agent = ctx.agents.get(session.id)
        return handleTurnEnd(
          session.id,
          session.header.origin,
          event.data.reason.kind,
          agent?.status,
        )
      })

      const disposeStatus = ctx.on('agent/status', ({ agent, status }) => {
        const needsBridge = status === 'idle'
          && ((inFlightTurnEnds.get(agent.id) ?? 0) > 0 || deferredSessions.delete(agent.id))
        if (needsBridge && typeof (agent as Partial<Agent>).runMaintenance === 'function') {
          try {
            return agent.runMaintenance(async (signal) => {
              await handleAgentStatus(agent.id, status, signal)
            }).catch(() => undefined)
          } catch {
            // Another maintenance task already owns the idle phase; fall back to direct async delivery.
          }
        }
        return handleAgentStatus(agent.id, status)
      })

      const disposeDisposed = ctx.on('session/disposed', (session) => {
        inFlightTurnEnds.delete(session.id)
        deferredSessions.delete(session.id)
        return core.onSessionDisposed(session.id).catch((error: unknown) => {
          logCoreError('session/disposed', session.id, error)
        })
      })

      return () => {
        disposed = true
        disposeEvents()
        disposeStatus()
        disposeDisposed()
        inFlightTurnEnds.clear()
        deferredSessions.clear()
        return core.close()
      }
    }, 'auto-continue: max-tokens listener')
  } catch (error: unknown) {
    await core.close()
    throw error
  }
}
