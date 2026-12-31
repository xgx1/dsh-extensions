import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  ResumeCoreClient,
  apply,
  inject,
  name,
  resolveConfig,
  resolveDefaultCore,
  resumeOne,
  scheduleSweep,
  sweep,
  type Config,
  type PersistenceSnapshot,
  type ResumeTarget,
  type SessionControllerSlice,
} from '../src/index.ts'

const DEFAULT_PROMPT = 'Continue interrupted work.'
const dirs: string[] = []
const clients: ResumeCoreClient[] = []

afterEach(async () => {
  await Promise.all(clients.splice(0).map(client => client.close().catch(() => {})))
  await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'resume-sessions-'))
  dirs.push(dir)
  return dir
}

async function openCore(): Promise<{ core: ResumeCoreClient; dbPath: string }> {
  const dir = await makeTempDir()
  const dbPath = join(dir, 'resume-sessions.db')
  const core = new ResumeCoreClient(dbPath, resolveDefaultCore())
  clients.push(core)
  return { core, dbPath }
}

function inspectChild(client: ResumeCoreClient): ChildProcessWithoutNullStreams | undefined {
  return (client as unknown as { child?: ChildProcessWithoutNullStreams }).child
}

async function makeFakeSidecar(scriptBody: string): Promise<{ dbPath: string; binPath: string }> {
  const dir = await makeTempDir()
  const binPath = join(dir, 'fake-core.mjs')
  await writeFile(binPath, `#!/usr/bin/env node\n${scriptBody}\n`, 'utf8')
  await chmod(binPath, 0o755)
  return { dbPath: join(dir, 'resume-sessions.db'), binPath }
}

interface FakeCtxOptions {
  services?: Record<string, unknown>
}

function makeFakeCtx(options: FakeCtxOptions = {}) {
  const services = new Map<string, unknown>(Object.entries(options.services ?? {}))
  const listeners = new Map<string, Set<(...args: any[]) => void>>()
  const disposers: Array<() => unknown> = []
  const info = vi.fn()
  const warn = vi.fn()
  const eventLog: string[] = []

  const ctx = {
    logger: { info, warn },
    get: (key: string) => services.get(key),
    on: (eventName: string, listener: (...args: any[]) => void) => {
      let set = listeners.get(eventName)
      if (set === undefined) {
        set = new Set()
        listeners.set(eventName, set)
      }
      set.add(listener)
      return () => {
        eventLog.push(`dispose:${eventName}`)
        set?.delete(listener)
      }
    },
    effect: (callback: () => (() => unknown) | void) => {
      const dispose = callback()
      if (typeof dispose === 'function') disposers.push(dispose)
      return () => dispose?.()
    },
  }

  return {
    ctx,
    services,
    listeners,
    info,
    warn,
    eventLog,
    emitSessionEvent(session: { id: string; header: { origin?: string } }, event: Record<string, unknown>) {
      for (const fn of [...(listeners.get('session/event') ?? [])]) fn(session, event)
    },
    async dispose() {
      for (const fn of disposers.splice(0)) await fn()
    },
  }
}

describe('metadata and Rust policy RPC', () => {
  it('exposes expected plugin metadata', () => {
    expect(name).toBe('resume-sessions')
    expect(inject).toEqual(['sessions'])
  })

  it('keeps only the host stop in interruptedByShutdown', async () => {
    const { core } = await openCore()
    expect(await core.interruptedByShutdown({ kind: 'aborted', reason: { kind: 'disposed' } })).toBe(true)
    expect(await core.interruptedByShutdown({ kind: 'aborted', reason: { kind: 'user' } })).toBe(false)
    expect(await core.interruptedByShutdown({ kind: 'completed' })).toBe(false)
    expect(await core.interruptedByShutdown({ kind: 'interrupted' })).toBe(false)
    expect(await core.interruptedByShutdown(undefined)).toBe(false)
  })

  it('blocks only a goal that holds the work, not one that finished', async () => {
    const { core } = await openCore()
    expect(await core.goalBlocksResume(undefined)).toBe(false)
    expect(await core.goalBlocksResume('active')).toBe(false)
    expect(await core.goalBlocksResume('complete')).toBe(false)
    expect(await core.goalBlocksResume('paused')).toBe(true)
    expect(await core.goalBlocksResume('blocked')).toBe(true)
  })

  it('leaves only a live agent whose turn is already running', async () => {
    const { core } = await openCore()
    expect(await core.liveAgentNeedsResume('idle')).toBe(true)
    expect(await core.liveAgentNeedsResume('running')).toBe(false)
    // An unreadable status resumes rather than risks parking the work forever.
    expect(await core.liveAgentNeedsResume(undefined)).toBe(true)
  })

  it('detects session/writer-held and SessionAlreadyOwnedError', async () => {
    const { core } = await openCore()
    expect(await core.isWriterHeldError({ code: 'session/writer-held' })).toBe(true)
    const owned = new Error('locked')
    owned.name = 'SessionAlreadyOwnedError'
    expect(await core.isWriterHeldError(owned)).toBe(true)
    expect(await core.isWriterHeldError(new Error('session/writer-held: busy'))).toBe(true)
    expect(await core.isWriterHeldError({ code: 'session/not-found' })).toBe(false)
    expect(await core.isWriterHeldError(null)).toBe(false)
    expect(await core.isWriterHeldError('session/writer-held')).toBe(false)
  })

  it('partitions tracked rows into resume, drop, and live in selectResumes', async () => {
    const { core } = await openCore()
    for (const id of ['root', 'live', 'sub', 'side', 'other-origin', 'archived', 'gone']) {
      await core.keep(id)
    }
    const selected = await core.selectResumes({
      headers: [
        { id: 'root' },
        { id: 'live' },
        { id: 'sub', origin: 'subagent' },
        { id: 'side', origin: 'side' },
        { id: 'other-origin', origin: 'custom' },
        { id: 'archived' },
      ],
      archivedIds: ['archived'],
      liveIds: ['live'],
    })
    expect(selected.resume).toEqual(['root', 'sub', 'side'])
    expect(selected.live).toEqual(['live'])
    expect(selected.drop).toEqual(['other-origin', 'archived', 'gone'])
  })
})

describe('resolveConfig (real Rust binary)', () => {
  it('defaults on and accepts valid config including prompt and dbPath', () => {
    const def = resolveConfig()
    expect(def.enabled).toBe(true)
    expect(def.delayMs).toBe(2000)
    expect(def.prompt).toContain('The Harness stopped while this turn was running')
    expect(def.dbPath).toBeUndefined()

    expect(resolveConfig({})).toEqual(def)
    expect(resolveConfig({ enabled: undefined, delayMs: undefined })).toEqual(def)
    expect(resolveConfig({ enabled: false, delayMs: 0, prompt: 'Resume now.', dbPath: '/tmp/r.db' })).toEqual({
      enabled: false,
      delayMs: 0,
      prompt: 'Resume now.',
      dbPath: '/tmp/r.db',
    })
    expect(resolveConfig({ enabled: true, delayMs: 60_000 }).delayMs).toBe(60_000)
  })

  it.each([
    ['null config', null],
    ['array config', []],
    ['Date config', new Date()],
    ['Map config', new Map()],
    ['string config', 'enabled'],
    ['unknown key', { extra: 1 }],
    ['unknown undefined key', { extra: undefined }],
    ['string enabled', { enabled: 'false' }],
    ['numeric enabled', { enabled: 0 }],
    ['null enabled', { enabled: null }],
    ['negative delayMs', { delayMs: -1 }],
    ['delayMs above max', { delayMs: 60_001 }],
    ['fractional delayMs', { delayMs: 1.5 }],
    ['NaN delayMs', { delayMs: Number.NaN }],
    ['string delayMs', { delayMs: '2000' }],
    ['empty prompt', { prompt: '' }],
    ['whitespace prompt', { prompt: '   ' }],
    ['empty dbPath', { dbPath: '' }],
    ['control-char dbPath', { dbPath: '/tmp/bad\n.db' }],
  ])('rejects %s', (_label, invalid) => {
    expect(() => resolveConfig(invalid as Config)).toThrow()
  })
})

describe('scheduleSweep', () => {
  it('uses appReady.onReady when present and propagates cancel', () => {
    const cancelReady = vi.fn()
    let cb: (() => void) | undefined
    const f = makeFakeCtx({
      services: {
        appReady: {
          onReady: (listener: () => void) => {
            cb = listener
            return cancelReady
          },
        },
      },
    })
    const start = vi.fn()
    const cancel = scheduleSweep(f.ctx as never, start)
    expect(start).not.toHaveBeenCalled()
    cb?.()
    expect(start).toHaveBeenCalledTimes(1)
    cancel()
    expect(cancelReady).toHaveBeenCalledTimes(1)
  })

  it('falls back to loader.await and honors cancel before settlement', async () => {
    let resolveLoader!: () => void
    const f = makeFakeCtx({
      services: {
        loader: { await: () => new Promise<void>(r => { resolveLoader = r }) },
      },
    })
    const start = vi.fn()
    const cancel = scheduleSweep(f.ctx as never, start)
    cancel()
    resolveLoader()
    await Promise.resolve()
    expect(start).not.toHaveBeenCalled()

    let resolveLoader2!: () => void
    const f2 = makeFakeCtx({
      services: {
        loader: { await: () => new Promise<void>(r => { resolveLoader2 = r }) },
      },
    })
    const start2 = vi.fn()
    scheduleSweep(f2.ctx as never, start2)
    resolveLoader2()
    await Promise.resolve()
    expect(start2).toHaveBeenCalledTimes(1)
  })

  it('starts immediately when neither appReady nor loader is present', () => {
    const f = makeFakeCtx()
    const start = vi.fn()
    scheduleSweep(f.ctx as never, start)
    expect(start).toHaveBeenCalledTimes(1)
  })
})

describe('resumeOne', () => {
  it('preserves row and skips resolveAgent when session already has a running live agent (HMR safety)', async () => {
    const { core } = await openCore()
    await core.keep('s-live')
    const resolveAgent = vi.fn()
    const f = makeFakeCtx({
      services: { agents: { get: (id: string) => (id === 's-live' ? { status: 'running' } : undefined) } },
    })

    await resumeOne(f.ctx as never, core, { resolveAgent }, 's-live', DEFAULT_PROMPT, new AbortController().signal)

    expect(resolveAgent).not.toHaveBeenCalled()
    expect(await core.list()).toEqual(['s-live'])
  })

  it('delivers to an idle or unreadable-status live agent (e.g. startup seed) while leaving a running resolved agent alone', async () => {
    const { core } = await openCore()
    await core.keep('s-seeded-idle')
    await core.keep('s-unknown-status')
    await core.keep('s-running-resolved')
    const delivered: string[] = []
    const statuses = new Map<string, string | undefined>([
      ['s-seeded-idle', 'idle'],
      ['s-unknown-status', undefined],
      ['s-running-resolved', 'running'],
    ])
    const f = makeFakeCtx({
      services: {
        agents: { get: (id: string) => (id === 's-seeded-idle' ? { status: 'idle' } : undefined) },
      },
    })
    const controller: SessionControllerSlice = {
      resolveAgent: async (id) => ({
        agent: {
          status: statuses.get(id),
          followup: () => { delivered.push(id) },
        },
      }),
    }

    await resumeOne(f.ctx as never, core, controller, 's-seeded-idle', DEFAULT_PROMPT, new AbortController().signal)
    await resumeOne(f.ctx as never, core, controller, 's-unknown-status', DEFAULT_PROMPT, new AbortController().signal)
    await resumeOne(f.ctx as never, core, controller, 's-running-resolved', DEFAULT_PROMPT, new AbortController().signal)

    expect(delivered).toEqual(['s-seeded-idle', 's-unknown-status'])
    // Running agent preserves its row; idle & unknown-status agents were resumed and retired.
    expect(await core.list()).toEqual(['s-running-resolved'])
  })

  it('preserves row on session/writer-held return or throw and SessionAlreadyOwnedError', async () => {
    const { core } = await openCore()
    await core.keep('s-held-ret')
    await core.keep('s-held-throw')
    await core.keep('s-owned-throw')
    const f = makeFakeCtx()

    const controller: SessionControllerSlice = {
      resolveAgent: async (id) => {
        if (id === 's-held-ret') return { error: { code: 'session/writer-held', message: 'held' } }
        if (id === 's-owned-throw') {
          const err = new Error('locked')
          err.name = 'SessionAlreadyOwnedError'
          throw err
        }
        throw Object.assign(new Error('held'), { code: 'session/writer-held' })
      },
    }

    await resumeOne(f.ctx as never, core, controller, 's-held-ret', DEFAULT_PROMPT, new AbortController().signal)
    await resumeOne(f.ctx as never, core, controller, 's-held-throw', DEFAULT_PROMPT, new AbortController().signal)
    await resumeOne(f.ctx as never, core, controller, 's-owned-throw', DEFAULT_PROMPT, new AbortController().signal)

    expect((await core.list()).sort()).toEqual(['s-held-ret', 's-held-throw', 's-owned-throw'])
    expect(f.warn).toHaveBeenCalledTimes(3)
  })

  it('retires row on permanent resolveAgent failure or non-writer-held throw', async () => {
    const { core } = await openCore()
    await core.keep('s-missing')
    await core.keep('s-boom')
    const f = makeFakeCtx()

    const controller: SessionControllerSlice = {
      resolveAgent: async (id) => {
        if (id === 's-missing') return { error: { code: 'session/not-found', message: 'gone' } }
        throw new Error('corrupt log')
      },
    }

    await resumeOne(f.ctx as never, core, controller, 's-missing', DEFAULT_PROMPT, new AbortController().signal)
    await resumeOne(f.ctx as never, core, controller, 's-boom', DEFAULT_PROMPT, new AbortController().signal)

    expect(await core.list()).toEqual([])
    expect(f.warn).toHaveBeenCalledTimes(2)
  })

  it('respects goals.get phases: resumes active/complete/undefined, blocks paused/blocked/throw', async () => {
    const phases: Array<{ id: string; phase: string | undefined | 'THROW'; shouldFollowup: boolean }> = [
      { id: 'g-none', phase: undefined, shouldFollowup: true },
      { id: 'g-active', phase: 'active', shouldFollowup: true },
      { id: 'g-complete', phase: 'complete', shouldFollowup: true },
      { id: 'g-paused', phase: 'paused', shouldFollowup: false },
      { id: 'g-blocked', phase: 'blocked', shouldFollowup: false },
      { id: 'g-throw', phase: 'THROW', shouldFollowup: false },
    ]

    const { core } = await openCore()
    const agents = new Map<string, { followup: ReturnType<typeof vi.fn<(message: unknown) => void>>; phase: string | undefined | 'THROW' }>()
    for (const item of phases) {
      await core.keep(item.id)
      agents.set(item.id, { followup: vi.fn(), phase: item.phase })
    }

    const f = makeFakeCtx({
      services: {
        goals: {
          get: (agent: ResumeTarget) => {
            const entry = [...agents.values()].find(a => a === agent)!
            if (entry.phase === 'THROW') throw new Error('goal read failed')
            return entry.phase === undefined ? undefined : { phase: entry.phase }
          },
        },
      },
    })
    const controller: SessionControllerSlice = {
      resolveAgent: async (id) => ({ agent: agents.get(id)! }),
    }

    for (const item of phases) {
      await resumeOne(f.ctx as never, core, controller, item.id, DEFAULT_PROMPT, new AbortController().signal)
      expect(agents.get(item.id)!.followup).toHaveBeenCalledTimes(item.shouldFollowup ? 1 : 0)
    }
    const delivered = agents.get('g-active')!.followup.mock.calls[0]![0] as { content: Array<{ text: string }> }
    expect(delivered.content[0]!.text).toBe(DEFAULT_PROMPT)
    expect(await core.list()).toEqual([])
  })

  it('preserves row and skips followup if aborted while resolveAgent is in flight', async () => {
    const { core } = await openCore()
    await core.keep('s-abort')
    const f = makeFakeCtx()
    const ac = new AbortController()
    const followup = vi.fn()

    const controller: SessionControllerSlice = {
      resolveAgent: async () => {
        ac.abort()
        return { agent: { followup } }
      },
    }

    await resumeOne(f.ctx as never, core, controller, 's-abort', DEFAULT_PROMPT, ac.signal)
    expect(followup).not.toHaveBeenCalled()
    expect(await core.list()).toEqual(['s-abort'])
  })

  it('restores row if aborted between retire and followup delivery', async () => {
    const { core } = await openCore()
    await core.keep('s-race')
    const f = makeFakeCtx()
    const ac = new AbortController()
    const followup = vi.fn()
    const origDrop = core.drop.bind(core)
    vi.spyOn(core, 'drop').mockImplementation(async (id: string) => {
      await origDrop(id)
      ac.abort()
    })

    const controller: SessionControllerSlice = {
      resolveAgent: async () => ({ agent: { followup } }),
    }

    await resumeOne(f.ctx as never, core, controller, 's-race', DEFAULT_PROMPT, ac.signal)
    expect(followup).not.toHaveBeenCalled()
    expect(await core.list()).toEqual(['s-race'])
  })
})

describe('sweep', () => {
  it('routes nested children through the root and skips archived, orphaned and paused trees', async () => {
    const { core } = await openCore()
    const headers = [
      { id: 'root' }, { id: 'paused' }, { id: 'archived' },
      { id: 'mid', origin: 'subagent', parentSession: 'root' },
    ]
    for (const parentSession of ['mid', 'paused', 'archived', 'missing']) {
      const id = `child-${parentSession}`
      headers.push({ id, origin: 'subagent', parentSession })
      await core.keep(id)
    }
    const prompt = vi.fn()
    const followup = vi.fn()
    const resolveAgent = vi.fn(async (id: string) => ({ agent: { id, followup, status: 'running' } }))
    const f = makeFakeCtx({ services: {
      sessionPersistence: { list: async () => headers.map(header => ({ header })) },
      sessionController: { resolveAgent },
      subagents: { prompt },
      goals: { get: ({ id }: { id: string }) => id === 'paused' ? { phase: 'paused' } : undefined },
      workspaceRegistry: { archivedSessionIds: ['archived'] },
    } })
    const signal = new AbortController().signal
    await sweep(f.ctx as never, core, 0, DEFAULT_PROMPT, signal)
    expect(resolveAgent.mock.calls).toEqual([['root'], ['paused']])
    expect(followup).not.toHaveBeenCalled()
    expect(prompt).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ childSessionId: 'child-mid', delivery: 'queue' }), signal)
    expect(await core.list()).toEqual([])
  })

  it('proceeds when workspaceRegistry.archivedSessionIds throws, resumes idle seeded agents, and preserves running rows opened during delayMs', async () => {
    const { core } = await openCore()
    await core.keep('s1')
    await core.keep('s-seeded-idle')
    await core.keep('s2')
    await core.keep('s-side')
    await core.keep('s-pre-live')

    const liveAgents = new Map<string, { status?: string }>([
      ['s-pre-live', { status: 'running' }],
      ['s-seeded-idle', { status: 'idle' }],
    ])
    const resumed: string[] = []
    const snapshots: PersistenceSnapshot[] = [
      { header: { id: 's1' } },
      { header: { id: 's-seeded-idle' } },
      { header: { id: 's2' } },
      { header: { id: 's-side', origin: 'side' } },
      { header: { id: 's-pre-live' } },
    ]
    const f = makeFakeCtx({
      services: {
        sessionPersistence: { list: async () => snapshots },
        sessionController: {
          resolveAgent: async (id: string) => ({
            agent: {
              status: liveAgents.get(id)?.status,
              followup: () => {
                resumed.push(id)
                // Simulate user starting a turn in s2 during the delay between s1 and s2.
                liveAgents.set('s2', { status: 'running' })
              },
            },
          }),
        },
        agents: { get: (id: string) => liveAgents.get(id) },
        workspaceRegistry: {
          get archivedSessionIds() {
            throw new Error('registry not initialized')
          },
        },
      },
    })

    await sweep(f.ctx as never, core, 10, DEFAULT_PROMPT, new AbortController().signal)

    expect(resumed).toEqual(['s1', 's-seeded-idle', 's-side'])
    expect(f.warn).toHaveBeenCalledTimes(1)
    // s1 and s-seeded-idle were retired; running s-pre-live and s2 stay preserved.
    expect((await core.list()).sort()).toEqual(['s-pre-live', 's2'])
  })

  it('keeps tracked rows untouched when sessionPersistence or sessionController is absent', async () => {
    const { core } = await openCore()
    await core.keep('s1')
    const f = makeFakeCtx()

    await sweep(f.ctx as never, core, 0, DEFAULT_PROMPT, new AbortController().signal)
    expect(f.warn).toHaveBeenCalledTimes(1)
    expect(await core.list()).toEqual(['s1'])
  })
})

describe('apply', () => {
  it('rejects invalid config synchronously without registering listeners', () => {
    const f = makeFakeCtx()
    expect(() => apply(f.ctx as never, { bogus: true } as Config)).toThrow(/unknown config key/)
    expect(f.listeners.size).toBe(0)
  })

  it('tracks root, side and interrupted subagent turns separately from legacy state', async () => {
    const dir = await makeTempDir()
    const f = makeFakeCtx({
      services: { dshHomePath: (...segs: string[]) => join(dir, ...segs) },
    })
    const legacy = new ResumeCoreClient(join(dir, 'resume.db'))
    await legacy.keep('legacy')
    await legacy.close()
    apply(f.ctx as never, { enabled: false })

    f.emitSessionEvent({ id: 'root-done', header: {} }, { type: 'turn/start' })
    f.emitSessionEvent({ id: 'root-done', header: {} }, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
    f.emitSessionEvent({ id: 'root-stop', header: {} }, { type: 'turn/start' })
    f.emitSessionEvent({ id: 'root-stop', header: {} }, { type: 'turn/end', data: { reason: { kind: 'aborted', reason: { kind: 'disposed' } } } })
    f.emitSessionEvent({ id: 'sub-1', header: { origin: 'subagent' } }, { type: 'turn/start' })
    f.emitSessionEvent({ id: 'sub-1', header: { origin: 'subagent' } }, { type: 'turn/end', data: { reason: { kind: 'aborted', reason: { kind: 'parent' } } } })
    f.emitSessionEvent({ id: 'side-1', header: { origin: 'side' } }, { type: 'turn/start' })

    await f.dispose()
    const verify = new ResumeCoreClient(join(dir, 'resume-sessions.db'))
    clients.push(verify)
    expect(await verify.list()).toEqual(['root-stop', 'sub-1', 'side-1'])
  })

  it('with enabled: false tracks events without scheduling or running boot sweep', async () => {
    const dir = await makeTempDir()
    const seed = new ResumeCoreClient(join(dir, 'resume-sessions.db'))
    await seed.keep('pre-existing')
    await seed.close()

    const onReady = vi.fn(() => vi.fn())
    const resolveAgent = vi.fn()
    const f = makeFakeCtx({
      services: {
        dshHomePath: (...segs: string[]) => join(dir, ...segs),
        appReady: { onReady },
        sessionPersistence: { list: async () => [{ header: { id: 'pre-existing' } }] },
        sessionController: { resolveAgent },
      },
    })

    apply(f.ctx as never, { enabled: false })
    f.emitSessionEvent({ id: 'new-turn', header: {} }, { type: 'turn/start' })
    await f.dispose()

    expect(onReady).not.toHaveBeenCalled()
    expect(resolveAgent).not.toHaveBeenCalled()
    const verify = new ResumeCoreClient(join(dir, 'resume-sessions.db'))
    clients.push(verify)
    expect((await verify.list()).sort()).toEqual(['new-turn', 'pre-existing'])
  })

  it('honors custom dbPath and prompt even without dshHomePath', async () => {
    const dir = await makeTempDir()
    const customDb = join(dir, 'custom', 'resume.db')
    const seed = new ResumeCoreClient(customDb)
    await seed.keep('custom-s1')
    await seed.close()

    let triggerReady!: () => void
    let delivered!: (msg: unknown) => void
    const done = new Promise<unknown>(r => { delivered = r })
    const f = makeFakeCtx({
      services: {
        appReady: {
          onReady: (cb: () => void) => {
            triggerReady = cb
            return () => {}
          },
        },
        sessionPersistence: { list: async () => [{ header: { id: 'custom-s1' } }] },
        sessionController: {
          resolveAgent: async () => ({ agent: { followup: (msg: unknown) => delivered(msg) } }),
        },
      },
    })

    apply(f.ctx as never, { dbPath: customDb, prompt: 'Custom resume prompt', delayMs: 0 })
    triggerReady()
    const msg = await done as { content: Array<{ text: string }> }
    expect(msg.content[0]!.text).toBe('Custom resume prompt')
    await f.dispose()
  })

  it('warns and returns cleanly when dshHomePath and dbPath are missing', () => {
    const f = makeFakeCtx()
    apply(f.ctx as never, {})
    expect(f.warn).toHaveBeenCalledTimes(1)
    expect(f.listeners.size).toBe(0)
  })

  it('disposes in strict order: cancel -> abort -> await started -> disposeEvents -> close core', async () => {
    const dir = await makeTempDir()
    const seed = new ResumeCoreClient(join(dir, 'resume-sessions.db'))
    await seed.keep('s1')
    await seed.keep('s2')
    await seed.close()

    const steps: string[] = []
    let triggerReady!: () => void
    let releaseResolve!: () => void
    let resolveEntered!: () => void
    const entered = new Promise<void>(r => { resolveEntered = r })
    const followup = vi.fn()

    const f = makeFakeCtx({
      services: {
        dshHomePath: (...segs: string[]) => join(dir, ...segs),
        appReady: {
          onReady: (cb: () => void) => {
            triggerReady = cb
            return () => { steps.push('cancel') }
          },
        },
        sessionPersistence: {
          list: async () => [{ header: { id: 's1' } }, { header: { id: 's2' } }],
        },
        sessionController: {
          resolveAgent: async () => {
            resolveEntered()
            await new Promise<void>(r => { releaseResolve = r })
            steps.push('sweep-unblocked')
            return { agent: { followup } }
          },
        },
      },
    })

    apply(f.ctx as never, { enabled: true, delayMs: 5000 })
    triggerReady()
    await entered

    const disposePromise = f.dispose()
    await Promise.resolve()
    // Events listener must NOT be disposed before sweep finishes.
    expect(steps).toEqual(['cancel'])
    expect(f.eventLog).toEqual([])

    releaseResolve()
    await disposePromise

    expect(steps).toEqual(['cancel', 'sweep-unblocked'])
    expect(f.eventLog).toEqual(['dispose:session/event'])
    expect(followup).not.toHaveBeenCalled()

    const verify = new ResumeCoreClient(join(dir, 'resume-sessions.db'))
    clients.push(verify)
    expect((await verify.list()).sort()).toEqual(['s1', 's2'])
  })
})

describe('ResumeCoreClient persistence and hardening', () => {
  it('tracks rows individually in order and survives close + reopen', async () => {
    const { core, dbPath } = await openCore()
    expect(await core.list()).toEqual([])
    await core.keep('a')
    await core.keep('a')
    await core.keep('b')
    expect(await core.list()).toEqual(['a', 'b'])
    await core.drop('a')
    expect(await core.list()).toEqual(['b'])
    await core.dropAll(['b', 'c'])
    expect(await core.list()).toEqual([])
    await core.keep('d')
    await core.close()
    const reopened = new ResumeCoreClient(dbPath)
    clients.push(reopened)
    expect(await reopened.list()).toEqual(['d'])
  })

  it('serializes list() behind queued keep/drop operations', async () => {
    const { core } = await openCore()
    const p1 = core.keep('first')
    const p2 = core.keep('second')
    const p3 = core.drop('first')
    const listed = core.list()
    const [, , , result] = await Promise.all([p1, p2, p3, listed])
    expect(result).toEqual(['second'])
  })

  it('drains writes queued before close() and rejects operations submitted after close()', async () => {
    const { core, dbPath } = await openCore()
    const queuedBeforeClose = core.keep('must-survive')
    const close1 = core.close()
    const close2 = core.close()

    await expect(core.keep('too-late')).rejects.toThrow('closed')
    await expect(core.drop('must-survive')).rejects.toThrow('closed')
    await expect(core.dropAll(['must-survive'])).rejects.toThrow('closed')
    await expect(core.dropAll([])).rejects.toThrow('closed')
    await expect(core.list()).rejects.toThrow('closed')

    await queuedBeforeClose
    await Promise.all([close1, close2])

    const reopened = new ResumeCoreClient(dbPath)
    clients.push(reopened)
    expect(await reopened.list()).toEqual(['must-survive'])
  })

  it('keeps a single stdin error listener across many requests and respawns after crash', async () => {
    const { core } = await openCore()
    for (let i = 0; i < 20; i += 1) {
      await core.keep(`s-${i}`)
      await core.drop(`s-${i}`)
    }
    const firstChild = inspectChild(core)
    expect(firstChild).toBeDefined()
    expect(firstChild!.stdin.listenerCount('error')).toBeLessThanOrEqual(2)

    await core.keep('survives-crash')
    const exited = new Promise<void>(resolve => { firstChild!.once('exit', () => resolve()) })
    firstChild!.kill('SIGKILL')
    await exited

    expect(await core.list()).toEqual(['survives-crash'])
    expect(inspectChild(core)?.pid).not.toBe(firstChild?.pid)
  })

  it('reports missing binary and immediate close() never hangs on ENOENT', async () => {
    const dir = await makeTempDir()
    const broken = new ResumeCoreClient(join(dir, 'resume-sessions.db'), '/nonexistent/dsh-resume-sessions-core')
    clients.push(broken)
    await expect(broken.list()).rejects.toThrow(/cannot start|sidecar exited/)
    await broken.close()

    const immediate = new ResumeCoreClient(join(dir, 'resume2.db'), '/nonexistent/dsh-resume-sessions-core')
    clients.push(immediate)
    const pending = immediate.list().catch(() => {})
    await immediate.close()
    await pending
  })

  it('times out hung requests, rejects unsolicited stdout, and escalates SIGTERM->SIGKILL on close()', async () => {
    const hung = await makeFakeSidecar('process.stdin.resume()')
    const hungClient = new ResumeCoreClient(hung.dbPath, hung.binPath, { requestTimeoutMs: 120, stopTimeoutMs: 120 })
    clients.push(hungClient)
    await expect(hungClient.list()).rejects.toThrow(/timed out/)
    expect(inspectChild(hungClient)).toBeUndefined()

    const noisy = await makeFakeSidecar([
      "import { createInterface } from 'node:readline'",
      'const rl = createInterface({ input: process.stdin })',
      'rl.on("line", () => {',
      '  process.stdout.write(JSON.stringify({ ok: true, sessions: ["real"] }) + "\\n")',
      '  process.stdout.write(JSON.stringify({ ok: true, sessions: ["poison"] }) + "\\n")',
      '})',
    ].join('\n'))
    const noisyClient = new ResumeCoreClient(noisy.dbPath, noisy.binPath, { requestTimeoutMs: 500, stopTimeoutMs: 200 })
    clients.push(noisyClient)
    expect(await noisyClient.list()).toEqual(['real'])
    await new Promise(resolve => setTimeout(resolve, 40))
    expect(inspectChild(noisyClient)).toBeUndefined()
    expect(await noisyClient.list()).toEqual(['real'])

    const stubborn = await makeFakeSidecar([
      'process.on("SIGTERM", () => {})',
      'process.stdin.resume()',
      'setInterval(() => {}, 1000)',
    ].join('\n'))
    const stubbornClient = new ResumeCoreClient(stubborn.dbPath, stubborn.binPath, { requestTimeoutMs: 2000, stopTimeoutMs: 100 })
    clients.push(stubbornClient)
    const inFlight = stubbornClient.list().catch(() => {})
    const started = Date.now()
    await stubbornClient.close()
    await inFlight
    expect(Date.now() - started).toBeLessThan(1500)
  })
})
