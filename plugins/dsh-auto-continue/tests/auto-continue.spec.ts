import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import LlmRuntime, { createUserMessage, LlmAdapter } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, StreamChunk, UserMessage } from '@deepseek-ai/dsh-llm'
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import * as NativeToolRegistry from '@deepseek-ai/dsh-tool-registry-native'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import {
  apply,
  DEFAULT_MAX_CONTINUES,
  DEFAULT_PROMPT,
  inject,
  MAX_CONTINUES_CAP,
  name,
  resolveConfig,
  type Config,
} from '../src/index.ts'

interface FakeAgent {
  readonly id?: string
  status?: 'idle' | 'running'
  readonly followup: ReturnType<typeof vi.fn<(msg: UserMessage) => void>>
}

function makeHarness(config?: Config) {
  const listeners = new Map<string, Set<(...args: any[]) => void>>()
  const disposers: Array<() => void> = []
  const agents = new Map<string, FakeAgent>()
  const warn = vi.fn()

  const ctx = {
    logger: { info: vi.fn(), warn },
    agents: {
      get: (id: string) => agents.get(id),
    },
    on: (eventName: string, listener: (...args: any[]) => void) => {
      let set = listeners.get(eventName)
      if (set === undefined) {
        set = new Set()
        listeners.set(eventName, set)
      }
      set.add(listener)
      return () => {
        set?.delete(listener)
      }
    },
    effect: (callback: () => (() => void) | void) => {
      const dispose = callback()
      if (typeof dispose === 'function') disposers.push(dispose)
      return () => dispose?.()
    },
  }

  apply(ctx as never, config)

  return {
    warn,
    listeners,
    addAgent(id: string, status: 'idle' | 'running' = 'idle'): FakeAgent {
      const agent: FakeAgent = { id, status, followup: vi.fn() }
      agents.set(id, agent)
      return agent
    },
    emitAgentStatus(agent: FakeAgent, status: 'idle' | 'running') {
      agent.status = status
      for (const fn of [...(listeners.get('agent/status') ?? [])]) fn({ agent, status })
    },
    removeAgent(id: string): void {
      agents.delete(id)
    },
    emitSessionEvent(session: { id: string; header: { origin?: 'subagent' | 'side' } }, event: Record<string, unknown>) {
      for (const fn of [...(listeners.get('session/event') ?? [])]) fn(session, event)
    },
    emitSessionDisposed(session: { id: string; header: { origin?: 'subagent' | 'side' } }) {
      for (const fn of [...(listeners.get('session/disposed') ?? [])]) fn(session)
    },
    dispose() {
      for (const fn of disposers.splice(0)) fn()
    },
  }
}

describe('resolveConfig', () => {
  it('applies defaults for undefined or empty object', () => {
    expect(resolveConfig(undefined)).toEqual({
      enabled: true,
      maxContinues: DEFAULT_MAX_CONTINUES,
      prompt: DEFAULT_PROMPT,
    })
    expect(resolveConfig({})).toEqual({
      enabled: true,
      maxContinues: 5,
      prompt: 'Continue',
    })
    expect(resolveConfig({ enabled: false, maxContinues: 0, prompt: 'Keep going' })).toEqual({
      enabled: false,
      maxContinues: 0,
      prompt: 'Keep going',
    })
    expect(resolveConfig({ maxContinues: MAX_CONTINUES_CAP }).maxContinues).toBe(50)
  })

  it.each([
    ['null config', null],
    ['string config', 'bad'],
    ['array config', []],
    ['Date config', new Date()],
    ['unknown key', { unknownKey: true }],
    ['non-boolean enabled', { enabled: 'false' }],
    ['negative maxContinues', { maxContinues: -1 }],
    ['fractional maxContinues', { maxContinues: 2.5 }],
    ['maxContinues above cap', { maxContinues: MAX_CONTINUES_CAP + 1 }],
    ['non-number maxContinues', { maxContinues: '5' }],
    ['empty prompt', { prompt: '' }],
    ['whitespace prompt', { prompt: '   ' }],
    ['non-string prompt', { prompt: 123 }],
  ])('rejects %s', (_label, invalid) => {
    expect(() => resolveConfig(invalid as never)).toThrow()
  })
})

describe('auto-continue plugin', () => {
  it('exposes expected plugin metadata', () => {
    expect(name).toBe('auto-continue')
    expect(inject).toEqual(['agents', 'sessions'])
  })

  it('auto-continues a root session when turn/end has reason max-tokens', () => {
    const h = makeHarness({ prompt: 'Please continue.' })
    const agent = h.addAgent('s1')
    const session = { id: 's1', header: {} }

    h.emitSessionEvent(session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'max-tokens' } } })

    expect(agent.followup).toHaveBeenCalledTimes(1)
    const msg = agent.followup.mock.calls[0]![0]
    expect(msg.role).toBe('user')
    expect(msg.content).toEqual([{ type: 'text', text: 'Please continue.' }])
    expect(msg.source).toEqual({ kind: 'user' })
    expect(typeof msg.id).toBe('string')
    expect(Object.isFrozen(msg)).toBe(true)
  })

  it('enforces maxContinues consecutive cap and warns when exhausted', () => {
    const h = makeHarness({ maxContinues: 2 })
    const agent = h.addAgent('s1')
    const session = { id: 's1', header: {} }

    for (let i = 1; i <= 4; i++) {
      h.emitSessionEvent(session, { type: 'turn/end', data: { turn: i, reason: { kind: 'max-tokens' } } })
    }

    expect(agent.followup).toHaveBeenCalledTimes(2)
    expect(h.warn).toHaveBeenCalledTimes(2)
  })

  it('honors maxContinues: 0 by never continuing', () => {
    const h = makeHarness({ maxContinues: 0 })
    const agent = h.addAgent('s1')

    h.emitSessionEvent({ id: 's1', header: {} }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'max-tokens' } } })
    expect(agent.followup).not.toHaveBeenCalled()
  })

  it('resets consecutive counter on any non-max-tokens turn/end', () => {
    const h = makeHarness({ maxContinues: 1 })
    const agent = h.addAgent('s1')
    const session = { id: 's1', header: {} }

    h.emitSessionEvent(session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'max-tokens' } } })
    h.emitSessionEvent(session, { type: 'turn/end', data: { turn: 2, reason: { kind: 'max-tokens' } } })
    expect(agent.followup).toHaveBeenCalledTimes(1)

    h.emitSessionEvent(session, { type: 'turn/end', data: { turn: 3, reason: { kind: 'completed' } } })
    h.emitSessionEvent(session, { type: 'turn/end', data: { turn: 4, reason: { kind: 'max-tokens' } } })
    expect(agent.followup).toHaveBeenCalledTimes(2)
  })

  it('ignores non-turn/end events and non-max-tokens turn endings', () => {
    const h = makeHarness()
    const agent = h.addAgent('s1')
    const session = { id: 's1', header: {} }

    h.emitSessionEvent(session, { type: 'turn/start', data: { turn: 1 } })
    h.emitSessionEvent(session, { type: 'step/end', data: { turn: 1, step: 1 } })
    h.emitSessionEvent(session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
    h.emitSessionEvent(session, { type: 'turn/end', data: { turn: 2, reason: { kind: 'aborted', reason: { kind: 'user' } } } })
    h.emitSessionEvent(session, { type: 'turn/end', data: { turn: 3, reason: { kind: 'error', error: { message: 'x', code: 'SERVER' } } } })
    expect(agent.followup).not.toHaveBeenCalled()
  })

  it('skips subagent and side sessions', () => {
    const h = makeHarness()
    const sub = h.addAgent('sub-1')
    const side = h.addAgent('side-1')

    h.emitSessionEvent({ id: 'sub-1', header: { origin: 'subagent' } }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'max-tokens' } } })
    h.emitSessionEvent({ id: 'side-1', header: { origin: 'side' } }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'max-tokens' } } })

    expect(sub.followup).not.toHaveBeenCalled()
    expect(side.followup).not.toHaveBeenCalled()
  })

  it('does nothing when enabled is false', () => {
    const h = makeHarness({ enabled: false })
    const agent = h.addAgent('s1')

    expect(h.listeners.get('session/event')?.size ?? 0).toBe(0)
    h.emitSessionEvent({ id: 's1', header: {} }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'max-tokens' } } })
    expect(agent.followup).not.toHaveBeenCalled()
  })

  it('safely ignores missing agents without consuming budget', () => {
    const h = makeHarness({ maxContinues: 1 })
    const session = { id: 's1', header: {} }

    h.emitSessionEvent(session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'max-tokens' } } })
    const agent = h.addAgent('s1')
    h.emitSessionEvent(session, { type: 'turn/end', data: { turn: 2, reason: { kind: 'max-tokens' } } })
    expect(agent.followup).toHaveBeenCalledTimes(1)
  })

  it('tracks counters per session and clears on session/disposed', () => {
    const h = makeHarness({ maxContinues: 1 })
    const a1 = h.addAgent('s1')
    const a2 = h.addAgent('s2')

    h.emitSessionEvent({ id: 's1', header: {} }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'max-tokens' } } })
    h.emitSessionEvent({ id: 's2', header: {} }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'max-tokens' } } })
    expect(a1.followup).toHaveBeenCalledTimes(1)
    expect(a2.followup).toHaveBeenCalledTimes(1)

    // Disposing s1 clears its counter while leaving s2 capped.
    h.emitSessionDisposed({ id: 's1', header: {} })
    h.emitSessionEvent({ id: 's1', header: {} }, { type: 'turn/end', data: { turn: 2, reason: { kind: 'max-tokens' } } })
    h.emitSessionEvent({ id: 's2', header: {} }, { type: 'turn/end', data: { turn: 2, reason: { kind: 'max-tokens' } } })
    expect(a1.followup).toHaveBeenCalledTimes(2)
    expect(a2.followup).toHaveBeenCalledTimes(1)
  })

  it('rolls back counter and warns if agent.followup throws', () => {
    const h = makeHarness({ maxContinues: 1 })
    const agent = h.addAgent('s1')
    agent.followup.mockImplementationOnce(() => { throw new Error('inbox full') })

    h.emitSessionEvent({ id: 's1', header: {} }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'max-tokens' } } })
    expect(h.warn).toHaveBeenCalledTimes(1)

    h.emitSessionEvent({ id: 's1', header: {} }, { type: 'turn/end', data: { turn: 2, reason: { kind: 'max-tokens' } } })
    expect(agent.followup).toHaveBeenCalledTimes(2)
  })

  it('detaches listeners and clears state on ctx.effect disposal', () => {
    const h = makeHarness({ maxContinues: 5 })
    const agent = h.addAgent('s1')

    h.emitSessionEvent({ id: 's1', header: {} }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'max-tokens' } } })
    expect(agent.followup).toHaveBeenCalledTimes(1)

    h.dispose()
    expect(h.listeners.get('session/event')?.size ?? 0).toBe(0)
    expect(h.listeners.get('agent/status')?.size ?? 0).toBe(0)
    expect(h.listeners.get('session/disposed')?.size ?? 0).toBe(0)

    h.emitSessionEvent({ id: 's1', header: {} }, { type: 'turn/end', data: { turn: 2, reason: { kind: 'max-tokens' } } })
    expect(agent.followup).toHaveBeenCalledTimes(1)
  })

  it('defers followup to agent/status idle while running and cancels if turn/start preempts', () => {
    const h = makeHarness({ maxContinues: 3 })
    const a1 = h.addAgent('s1', 'running')
    const a2 = h.addAgent('s2', 'running')

    h.emitSessionEvent({ id: 's1', header: {} }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'max-tokens' } } })
    expect(a1.followup).not.toHaveBeenCalled()
    h.emitAgentStatus(a1, 'idle')
    expect(a1.followup).toHaveBeenCalledTimes(1)

    // If user already queued work and turn/start begins immediately, skip redundant auto-continue.
    h.emitSessionEvent({ id: 's2', header: {} }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'max-tokens' } } })
    h.emitSessionEvent({ id: 's2', header: {} }, { type: 'turn/start', data: { turn: 2 } })
    h.emitAgentStatus(a2, 'idle')
    expect(a2.followup).not.toHaveBeenCalled()
  })
})

class ScriptedAdapter extends LlmAdapter {
  readonly requests: GenerateOptions[] = []
  constructor(private readonly responses: StreamChunk[][]) {
    super()
  }
  async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(options)
    const chunks = this.responses.shift()
    if (chunks === undefined) throw new Error('script exhausted')
    yield* chunks
  }
}

function makeResponse(text: string, finishKind: 'stop' | 'max-tokens'): StreamChunk[] {
  return [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text },
    { type: 'block-end', index: 0, block: { type: 'text', text } },
    { type: 'finish', reason: { kind: finishKind } },
  ]
}

describe('auto-continue integration with real AgentLoop', () => {
  let ctx: Context | undefined

  afterEach(async () => {
    await ctx?.fiber.dispose()
    ctx = undefined
  })

  it('automatically drives follow-up turns across max-tokens until stop', async () => {
    ctx = new Context()
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(SessionStore)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(NativeToolRegistry)
    await ctx.plugin(AgentRegistry)
    await ctx.plugin(Object.assign((inner: Context) => {
      apply(inner, { maxContinues: 3, prompt: 'Continue writing' })
    }, { inject }))
    await ctx.plugin(AgentLoop, { agents: [] })

    const adapter = new ScriptedAdapter([
      makeResponse('part 1 ', 'max-tokens'),
      makeResponse('part 2 ', 'max-tokens'),
      makeResponse('part 3 done', 'stop'),
    ])
    ctx.llm.registerAdapter(['mock'], adapter)

    const agent = await ctx.agentLoop.create(SessionId('ac-int-1'), { provider: 'mock', model: 'mock' })
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'write a story' }], source: { kind: 'user' } }))
    await agent.whenIdle()

    expect(adapter.requests).toHaveLength(3)
    const turnEnds = agent.session.snapshotEvents().filter(e => e.type === 'turn/end')
    expect(turnEnds.map(e => e.data.reason.kind)).toEqual(['max-tokens', 'max-tokens', 'completed'])
  })

  it('stops at maxContinues cap under repeated max-tokens in real AgentLoop', async () => {
    ctx = new Context()
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(SessionStore)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(NativeToolRegistry)
    await ctx.plugin(AgentRegistry)
    await ctx.plugin(Object.assign((inner: Context) => {
      apply(inner, { maxContinues: 2 })
    }, { inject }))
    await ctx.plugin(AgentLoop, { agents: [] })

    const adapter = new ScriptedAdapter([
      makeResponse('p1', 'max-tokens'),
      makeResponse('p2', 'max-tokens'),
      makeResponse('p3', 'max-tokens'),
      makeResponse('p4', 'stop'),
    ])
    ctx.llm.registerAdapter(['mock'], adapter)

    const agent = await ctx.agentLoop.create(SessionId('ac-int-cap'), { provider: 'mock', model: 'mock' })
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } }))
    await agent.whenIdle()

    expect(adapter.requests).toHaveLength(3)
    const turnEnds = agent.session.snapshotEvents().filter(e => e.type === 'turn/end')
    expect(turnEnds.map(e => e.data.reason.kind)).toEqual(['max-tokens', 'max-tokens', 'max-tokens'])
  })
})
