import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'
import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { existsSync } from 'node:fs'
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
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
  AutoContinueCoreClient,
  inject,
  name,
  resolveDefaultCore,
  type Config,
} from '../src/index.ts'

const CORE = resolveDefaultCore()
const hasCore = existsSync(CORE)

const tempDirs: string[] = []
const openClients: AutoContinueCoreClient[] = []
const openHarnesses: Array<{ dispose: () => Promise<void> }> = []

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'auto-continue-'))
  tempDirs.push(dir)
  return dir
}

async function makeFakeSidecar(scriptBody: string): Promise<string> {
  const dir = await makeTempDir()
  const binPath = join(dir, 'fake-core.mjs')
  await writeFile(binPath, `#!/usr/bin/env node\n${scriptBody}\n`, 'utf8')
  await chmod(binPath, 0o755)
  return binPath
}

function inspectChild(client: AutoContinueCoreClient): ChildProcessWithoutNullStreams | undefined {
  return (client as unknown as { child?: ChildProcessWithoutNullStreams }).child
}

afterEach(async () => {
  await Promise.all(openHarnesses.splice(0).map(h => h.dispose()))
  await Promise.all(openClients.splice(0).map(c => c.close()))
  await Promise.all(tempDirs.splice(0).map(d => rm(d, { recursive: true, force: true })))
})

afterAll(() => {
  if (!hasCore) {
    throw new Error(`build the Rust sidecar first: cargo build --release --manifest-path rust/Cargo.toml (expected ${CORE})`)
  }
})

interface FakeAgent {
  readonly id: string
  status: 'idle' | 'running'
  readonly followup: ReturnType<typeof vi.fn<(msg: UserMessage) => void>>
}

async function makeHarness(config?: Config) {
  const listeners = new Map<string, Set<(...args: any[]) => unknown>>()
  const disposers: Array<() => unknown> = []
  const agents = new Map<string, FakeAgent>()
  const warn = vi.fn()

  const ctx = {
    logger: { info: vi.fn(), warn },
    agents: {
      get: (id: string) => agents.get(id),
    },
    on: (eventName: string, listener: (...args: any[]) => unknown) => {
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
    effect: (callback: () => (() => unknown) | void) => {
      const dispose = callback()
      if (typeof dispose === 'function') disposers.push(dispose)
      return () => dispose?.()
    },
  }

  await apply(ctx as never, config)

  const harness = {
    warn,
    listeners,
    addAgent(id: string, status: 'idle' | 'running' = 'idle'): FakeAgent {
      const agent: FakeAgent = { id, status, followup: vi.fn() }
      agents.set(id, agent)
      return agent
    },
    async emitAgentStatus(agent: FakeAgent, status: 'idle' | 'running'): Promise<void> {
      agent.status = status
      const pending: unknown[] = []
      for (const fn of [...(listeners.get('agent/status') ?? [])]) {
        pending.push(fn({ agent, status }))
      }
      await Promise.all(pending)
    },
    removeAgent(id: string): void {
      agents.delete(id)
    },
    async emitSessionEvent(
      session: { id: string; header: { origin?: 'subagent' | 'side' } },
      event: Record<string, unknown>,
    ): Promise<void> {
      const pending: unknown[] = []
      for (const fn of [...(listeners.get('session/event') ?? [])]) {
        pending.push(fn(session, event))
      }
      await Promise.all(pending)
    },
    async emitSessionDisposed(
      session: { id: string; header: { origin?: 'subagent' | 'side' } },
    ): Promise<void> {
      const pending: unknown[] = []
      for (const fn of [...(listeners.get('session/disposed') ?? [])]) {
        pending.push(fn(session))
      }
      await Promise.all(pending)
    },
    async dispose(): Promise<void> {
      await Promise.all(disposers.splice(0).map(fn => fn()))
    },
  }
  openHarnesses.push(harness)
  return harness
}

describe.skipIf(!hasCore)('AutoContinueCoreClient (real Rust binary + hardened stdio)', () => {
  it('validates defaults, overrides, and rejects invalid config shapes in Rust', async () => {
    const client = new AutoContinueCoreClient(CORE)
    openClients.push(client)

    expect(await client.configure(undefined)).toEqual({
      enabled: true,
      maxContinues: 5,
      prompt: 'Continue',
    })
    expect(await client.configure({})).toEqual({
      enabled: true,
      maxContinues: 5,
      prompt: 'Continue',
    })
    expect(await client.configure({ enabled: false, maxContinues: 0, prompt: 'Keep going' })).toEqual({
      enabled: false,
      maxContinues: 0,
      prompt: 'Keep going',
    })
    expect((await client.configure({ maxContinues: 50 })).maxContinues).toBe(50)

    const invalidCases: Array<[string, unknown]> = [
      ['null config', null],
      ['string config', 'bad'],
      ['array config', []],
      ['Date config', new Date()],
      ['Map config', new Map()],
      ['unknown key', { unknownKey: true }],
      ['non-boolean enabled', { enabled: 'false' }],
      ['negative maxContinues', { maxContinues: -1 }],
      ['fractional maxContinues', { maxContinues: 2.5 }],
      ['maxContinues above cap', { maxContinues: 51 }],
      ['non-number maxContinues', { maxContinues: '5' }],
      ['empty prompt', { prompt: '' }],
      ['whitespace prompt', { prompt: '   ' }],
      ['non-string prompt', { prompt: 123 }],
    ]
    for (const [label, bad] of invalidCases) {
      await expect(client.configure(bad), label).rejects.toThrow(/auto-continue:/)
    }
  })

  it('does not accumulate stdin error listeners across 30 requests', async () => {
    const client = new AutoContinueCoreClient(CORE)
    openClients.push(client)
    await client.configure({ maxContinues: 50 })
    for (let i = 0; i < 30; i += 1) {
      const act = await client.onTurnEnd({ sessionId: `s-${i}`, reasonKind: 'max-tokens', agentStatus: 'idle' })
      expect(act).toEqual({ action: 'followup', prompt: 'Continue', count: 1 })
    }
    const child = inspectChild(client)
    expect(child).toBeDefined()
    expect(child!.stdin.listenerCount('error')).toBeLessThanOrEqual(2)
  })

  it('respawns cleanly after sidecar crash and replays configured settings', async () => {
    const client = new AutoContinueCoreClient(CORE)
    openClients.push(client)
    await client.configure({ maxContinues: 2, prompt: 'Resumed prompt' })
    const firstChild = inspectChild(client)!
    firstChild.kill('SIGKILL')
    await new Promise<void>(resolve => firstChild.once('exit', () => resolve()))

    const act = await client.onTurnEnd({ sessionId: 's1', reasonKind: 'max-tokens', agentStatus: 'idle' })
    expect(act).toEqual({ action: 'followup', prompt: 'Resumed prompt', count: 1 })
    expect(inspectChild(client)).not.toBe(firstChild)
  })

  it('times out wedged sidecars and rejects further requests after close', async () => {
    const bin = await makeFakeSidecar('setInterval(() => {}, 10_000)')
    const client = new AutoContinueCoreClient(bin, { requestTimeoutMs: 120, stopTimeoutMs: 120 })
    openClients.push(client)
    await expect(client.configure({})).rejects.toThrow(/timed out/)
    await client.close()
    await client.close()
    await expect(client.reset()).rejects.toThrow(/core client is closed/)
  })

  it('recovers from invalid JSON and escalates SIGTERM->SIGKILL on unresponsive close', async () => {
    const badJsonBin = await makeFakeSidecar(
      "process.stdin.on('data', () => { process.stdout.write('not-json\\n') })",
    )
    const badClient = new AutoContinueCoreClient(badJsonBin, { stopTimeoutMs: 100 })
    openClients.push(badClient)
    await expect(badClient.configure({})).rejects.toThrow(/invalid sidecar JSON/)

    const stubbornBin = await makeFakeSidecar([
      "process.on('SIGTERM', () => {})",
      "let buf = ''",
      "process.stdin.setEncoding('utf8')",
      "process.stdin.on('data', (c) => {",
      "  buf += c",
      "  for (const line of buf.split('\\n')) {",
      "    if (!line) continue",
      "    const req = JSON.parse(line)",
      "    if (req.cmd === 'configure') process.stdout.write(JSON.stringify({ ok: true, config: { enabled: true, maxContinues: 5, prompt: 'Continue' } }) + '\\n')",
      "  }",
      "  buf = ''",
      "})",
      "setInterval(() => {}, 10_000)",
    ].join('\n'))
    const stubbornClient = new AutoContinueCoreClient(stubbornBin, { stopTimeoutMs: 100 })
    openClients.push(stubbornClient)
    await stubbornClient.configure({})
    const child = inspectChild(stubbornClient)!
    await stubbornClient.close()
    expect(child.exitCode !== null || child.signalCode !== null).toBe(true)
  })

  it('reports ENOENT for missing binary, kills on unsolicited stdout, and honors CARGO_TARGET_DIR', async () => {
    const missing = new AutoContinueCoreClient('/nonexistent/dsh-auto-continue-core-missing')
    openClients.push(missing)
    await expect(missing.configure({})).rejects.toThrow(/cannot start/)

    const chattyBin = await makeFakeSidecar([
      "let buf = ''",
      "process.stdin.setEncoding('utf8')",
      "process.stdin.on('data', (c) => {",
      "  buf += c",
      "  if (!buf.includes('\\n')) return",
      "  buf = ''",
      "  process.stdout.write(JSON.stringify({ ok: true, config: { enabled: true, maxContinues: 5, prompt: 'Continue' } }) + '\\n')",
      "  process.stdout.write('unsolicited-extra\\n')",
      "})",
    ].join('\n'))
    const chattyClient = new AutoContinueCoreClient(chattyBin, { stopTimeoutMs: 100 })
    openClients.push(chattyClient)
    await chattyClient.configure({})
    const chattyChild = inspectChild(chattyClient)!
    await new Promise<void>(resolve => {
      if (chattyChild.exitCode !== null || chattyChild.signalCode !== null) resolve()
      else chattyChild.once('exit', () => resolve())
    })
    expect(inspectChild(chattyClient)).toBeUndefined()

    const prev = process.env['CARGO_TARGET_DIR']
    const fakeTarget = await makeTempDir()
    const releaseDir = join(fakeTarget, 'release')
    const fakeBin = join(releaseDir, process.platform === 'win32' ? 'dsh-auto-continue-core.exe' : 'dsh-auto-continue-core')
    await writeFile(join(fakeTarget, 'placeholder'), '', 'utf8')
    const { mkdir } = await import('node:fs/promises')
    await mkdir(releaseDir, { recursive: true })
    await writeFile(fakeBin, '', 'utf8')
    try {
      process.env['CARGO_TARGET_DIR'] = fakeTarget
      expect(resolveDefaultCore()).toBe(fakeBin)
    } finally {
      if (prev === undefined) delete process.env['CARGO_TARGET_DIR']
      else process.env['CARGO_TARGET_DIR'] = prev
    }
  })
})

describe.skipIf(!hasCore)('auto-continue thin TS boundary (real Rust binary)', () => {
  it('exposes expected plugin metadata', () => {
    expect(name).toBe('auto-continue')
    expect(inject).toEqual(['agents', 'sessions'])
  })

  it('rejects invalid config at apply time via Rust', async () => {
    await expect(makeHarness({ unknownKey: true } as never)).rejects.toThrow(/unknown config key/)
    await expect(makeHarness({ maxContinues: 99 })).rejects.toThrow(/maxContinues/)
    await expect(makeHarness({ prompt: '   ' })).rejects.toThrow(/prompt/)
  })

  it('auto-continues a root session when turn/end has reason max-tokens', async () => {
    const h = await makeHarness({ prompt: 'Please continue.' })
    const agent = h.addAgent('s1')
    const session = { id: 's1', header: {} }

    await h.emitSessionEvent(session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'max-tokens' } } })

    expect(agent.followup).toHaveBeenCalledTimes(1)
    const msg = agent.followup.mock.calls[0]![0]
    expect(msg.role).toBe('user')
    expect(msg.content).toEqual([{ type: 'text', text: 'Please continue.' }])
    expect(msg.source).toEqual({ kind: 'user' })
    expect(typeof msg.id).toBe('string')
    expect(Object.isFrozen(msg)).toBe(true)
  })

  it('enforces maxContinues consecutive cap and warns when exhausted', async () => {
    const h = await makeHarness({ maxContinues: 2 })
    const agent = h.addAgent('s1')
    const session = { id: 's1', header: {} }

    for (let i = 1; i <= 4; i++) {
      await h.emitSessionEvent(session, { type: 'turn/end', data: { turn: i, reason: { kind: 'max-tokens' } } })
    }

    expect(agent.followup).toHaveBeenCalledTimes(2)
    expect(h.warn).toHaveBeenCalledTimes(2)
  })

  it('honors maxContinues: 0 by never continuing', async () => {
    const h = await makeHarness({ maxContinues: 0 })
    const agent = h.addAgent('s1')

    await h.emitSessionEvent({ id: 's1', header: {} }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'max-tokens' } } })
    expect(agent.followup).not.toHaveBeenCalled()
  })

  it('resets consecutive counter on any non-max-tokens turn/end', async () => {
    const h = await makeHarness({ maxContinues: 1 })
    const agent = h.addAgent('s1')
    const session = { id: 's1', header: {} }

    await h.emitSessionEvent(session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'max-tokens' } } })
    await h.emitSessionEvent(session, { type: 'turn/end', data: { turn: 2, reason: { kind: 'max-tokens' } } })
    expect(agent.followup).toHaveBeenCalledTimes(1)

    await h.emitSessionEvent(session, { type: 'turn/end', data: { turn: 3, reason: { kind: 'completed' } } })
    await h.emitSessionEvent(session, { type: 'turn/end', data: { turn: 4, reason: { kind: 'max-tokens' } } })
    expect(agent.followup).toHaveBeenCalledTimes(2)
  })

  it('ignores non-turn/end events and non-max-tokens turn endings', async () => {
    const h = await makeHarness()
    const agent = h.addAgent('s1')
    const session = { id: 's1', header: {} }

    await h.emitSessionEvent(session, { type: 'turn/start', data: { turn: 1 } })
    await h.emitSessionEvent(session, { type: 'step/end', data: { turn: 1, step: 1 } })
    await h.emitSessionEvent(session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
    await h.emitSessionEvent(session, { type: 'turn/end', data: { turn: 2, reason: { kind: 'aborted', reason: { kind: 'user' } } } })
    await h.emitSessionEvent(session, { type: 'turn/end', data: { turn: 3, reason: { kind: 'error', error: { message: 'x', code: 'SERVER' } } } })
    expect(agent.followup).not.toHaveBeenCalled()
  })

  it('skips subagent and side sessions', async () => {
    const h = await makeHarness()
    const sub = h.addAgent('sub-1')
    const side = h.addAgent('side-1')

    await h.emitSessionEvent({ id: 'sub-1', header: { origin: 'subagent' } }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'max-tokens' } } })
    await h.emitSessionEvent({ id: 'side-1', header: { origin: 'side' } }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'max-tokens' } } })

    expect(sub.followup).not.toHaveBeenCalled()
    expect(side.followup).not.toHaveBeenCalled()
  })

  it('does nothing when enabled is false', async () => {
    const h = await makeHarness({ enabled: false })
    const agent = h.addAgent('s1')

    expect(h.listeners.get('session/event')?.size ?? 0).toBe(0)
    await h.emitSessionEvent({ id: 's1', header: {} }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'max-tokens' } } })
    expect(agent.followup).not.toHaveBeenCalled()
  })

  it('safely ignores missing agents without consuming budget', async () => {
    const h = await makeHarness({ maxContinues: 1 })
    const session = { id: 's1', header: {} }

    await h.emitSessionEvent(session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'max-tokens' } } })
    const agent = h.addAgent('s1')
    await h.emitSessionEvent(session, { type: 'turn/end', data: { turn: 2, reason: { kind: 'max-tokens' } } })
    expect(agent.followup).toHaveBeenCalledTimes(1)
  })

  it('tracks counters per session and clears on session/disposed', async () => {
    const h = await makeHarness({ maxContinues: 1 })
    const a1 = h.addAgent('s1')
    const a2 = h.addAgent('s2')

    await h.emitSessionEvent({ id: 's1', header: {} }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'max-tokens' } } })
    await h.emitSessionEvent({ id: 's2', header: {} }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'max-tokens' } } })
    expect(a1.followup).toHaveBeenCalledTimes(1)
    expect(a2.followup).toHaveBeenCalledTimes(1)

    await h.emitSessionDisposed({ id: 's1', header: {} })
    await h.emitSessionEvent({ id: 's1', header: {} }, { type: 'turn/end', data: { turn: 2, reason: { kind: 'max-tokens' } } })
    await h.emitSessionEvent({ id: 's2', header: {} }, { type: 'turn/end', data: { turn: 2, reason: { kind: 'max-tokens' } } })
    expect(a1.followup).toHaveBeenCalledTimes(2)
    expect(a2.followup).toHaveBeenCalledTimes(1)
  })

  it('rolls back counter and warns if agent.followup throws', async () => {
    const h = await makeHarness({ maxContinues: 1 })
    const agent = h.addAgent('s1')
    agent.followup.mockImplementationOnce(() => { throw new Error('inbox full') })

    await h.emitSessionEvent({ id: 's1', header: {} }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'max-tokens' } } })
    expect(h.warn).toHaveBeenCalledTimes(1)

    await h.emitSessionEvent({ id: 's1', header: {} }, { type: 'turn/end', data: { turn: 2, reason: { kind: 'max-tokens' } } })
    expect(agent.followup).toHaveBeenCalledTimes(2)
  })

  it('detaches listeners and closes core on ctx.effect disposal', async () => {
    const h = await makeHarness({ maxContinues: 5 })
    const agent = h.addAgent('s1')

    await h.emitSessionEvent({ id: 's1', header: {} }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'max-tokens' } } })
    expect(agent.followup).toHaveBeenCalledTimes(1)

    await h.dispose()
    expect(h.listeners.get('session/event')?.size ?? 0).toBe(0)
    expect(h.listeners.get('agent/status')?.size ?? 0).toBe(0)
    expect(h.listeners.get('session/disposed')?.size ?? 0).toBe(0)

    await h.emitSessionEvent({ id: 's1', header: {} }, { type: 'turn/end', data: { turn: 2, reason: { kind: 'max-tokens' } } })
    expect(agent.followup).toHaveBeenCalledTimes(1)
  })

  it('defers followup to agent/status idle while running and cancels if turn/start preempts', async () => {
    const h = await makeHarness({ maxContinues: 3 })
    const a1 = h.addAgent('s1', 'running')
    const a2 = h.addAgent('s2', 'running')

    await h.emitSessionEvent({ id: 's1', header: {} }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'max-tokens' } } })
    expect(a1.followup).not.toHaveBeenCalled()
    await h.emitAgentStatus(a1, 'idle')
    expect(a1.followup).toHaveBeenCalledTimes(1)

    await h.emitSessionEvent({ id: 's2', header: {} }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'max-tokens' } } })
    await h.emitSessionEvent({ id: 's2', header: {} }, { type: 'turn/start', data: { turn: 2 } })
    await h.emitAgentStatus(a2, 'idle')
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

describe.skipIf(!hasCore)('auto-continue integration with real AgentLoop + real Rust core', () => {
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
    await ctx.plugin({ name, inject, apply }, { maxContinues: 3, prompt: 'Continue writing' })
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
    await ctx.plugin({ name, inject, apply }, { maxContinues: 2 })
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
