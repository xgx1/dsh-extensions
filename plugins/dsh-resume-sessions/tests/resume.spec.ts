import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ActiveStore } from '../src/store.ts'
import {
  apply,
  goalBlocksResume,
  inject,
  interruptedByShutdown,
  isWriterHeldError,
  name,
  resolveConfig,
  resumeOne,
  scheduleSweep,
  selectResumes,
  sweep,
  type Config,
  type PersistenceSnapshot,
  type ResumeTarget,
  type SessionControllerSlice,
} from '../src/index.ts'

const dirs: string[] = []
const stores: ActiveStore[] = []

afterEach(async () => {
  await Promise.all(stores.splice(0).map(store => store.close().catch(() => {})))
  await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'resume-sessions-'))
  dirs.push(dir)
  return dir
}

async function openStore(): Promise<{ store: ActiveStore; dbPath: string }> {
  const dir = await makeTempDir()
  const dbPath = join(dir, 'resume.db')
  const store = new ActiveStore(dbPath)
  stores.push(store)
  return { store, dbPath }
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

describe('metadata and predicates', () => {
  it('exposes expected plugin metadata', () => {
    expect(name).toBe('resume-sessions')
    expect(inject).toEqual(['sessions'])
  })

  it('keeps only the host stop in interruptedByShutdown', () => {
    expect(interruptedByShutdown({ kind: 'aborted', reason: { kind: 'disposed' } })).toBe(true)
    expect(interruptedByShutdown({ kind: 'aborted', reason: { kind: 'user' } })).toBe(false)
    expect(interruptedByShutdown({ kind: 'completed' })).toBe(false)
    expect(interruptedByShutdown({ kind: 'interrupted' })).toBe(false)
  })

  it('blocks only a goal that holds the work, not one that finished', () => {
    expect(goalBlocksResume(undefined)).toBe(false)
    expect(goalBlocksResume('active')).toBe(false)
    expect(goalBlocksResume('complete')).toBe(false)
    expect(goalBlocksResume('paused')).toBe(true)
    expect(goalBlocksResume('blocked')).toBe(true)
  })

  it('detects session/writer-held and SessionAlreadyOwnedError', () => {
    expect(isWriterHeldError({ code: 'session/writer-held' })).toBe(true)
    const owned = new Error('locked')
    owned.name = 'SessionAlreadyOwnedError'
    expect(isWriterHeldError(owned)).toBe(true)
    expect(isWriterHeldError({ code: 'session/not-found' })).toBe(false)
    expect(isWriterHeldError(null)).toBe(false)
    expect(isWriterHeldError('session/writer-held')).toBe(false)
  })
})

describe('selectResumes', () => {
  it('drops vanished, subagent, side, any non-root origin, and archived sessions', () => {
    const headers = new Map([
      ['root', {}],
      ['sub', { origin: 'subagent' }],
      ['side', { origin: 'side' }],
      ['other-origin', { origin: 'custom' }],
      ['archived', {}],
    ])
    const selected = selectResumes(
      ['root', 'sub', 'side', 'other-origin', 'archived', 'gone'],
      headers,
      new Set(['archived']),
    )
    expect(selected.resume).toEqual(['root'])
    expect(selected.drop).toEqual(['sub', 'side', 'other-origin', 'archived', 'gone'])
  })
})

describe('resolveConfig', () => {
  it('defaults on and accepts valid config', () => {
    expect(resolveConfig()).toEqual({ enabled: true, delayMs: 2000 })
    expect(resolveConfig({})).toEqual({ enabled: true, delayMs: 2000 })
    expect(resolveConfig({ enabled: false, delayMs: 0 })).toEqual({ enabled: false, delayMs: 0 })
    expect(resolveConfig({ enabled: true, delayMs: 60_000 })).toEqual({ enabled: true, delayMs: 60_000 })
  })

  it.each([
    ['null config', null],
    ['array config', []],
    ['Date config', new Date()],
    ['string config', 'enabled'],
    ['unknown key', { extra: 1 }],
    ['string enabled', { enabled: 'false' }],
    ['numeric enabled', { enabled: 0 }],
    ['negative delayMs', { delayMs: -1 }],
    ['delayMs above max', { delayMs: 60_001 }],
    ['fractional delayMs', { delayMs: 1.5 }],
    ['string delayMs', { delayMs: '2000' }],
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
  it('preserves row and skips resolveAgent when session is already live (HMR safety)', async () => {
    const { store } = await openStore()
    await store.keep('s-live')
    const resolveAgent = vi.fn()
    const f = makeFakeCtx({
      services: { agents: { get: (id: string) => (id === 's-live' ? {} : undefined) } },
    })

    await resumeOne(f.ctx as never, store, { resolveAgent }, 's-live', new AbortController().signal)

    expect(resolveAgent).not.toHaveBeenCalled()
    expect(await store.list()).toEqual(['s-live'])
  })

  it('preserves row on session/writer-held return or throw', async () => {
    const { store } = await openStore()
    await store.keep('s-held-ret')
    await store.keep('s-held-throw')
    const f = makeFakeCtx()

    const controller: SessionControllerSlice = {
      resolveAgent: async (id) => {
        if (id === 's-held-ret') return { error: { code: 'session/writer-held', message: 'held' } }
        throw Object.assign(new Error('held'), { code: 'session/writer-held' })
      },
    }

    await resumeOne(f.ctx as never, store, controller, 's-held-ret', new AbortController().signal)
    await resumeOne(f.ctx as never, store, controller, 's-held-throw', new AbortController().signal)

    expect((await store.list()).sort()).toEqual(['s-held-ret', 's-held-throw'])
    expect(f.warn).toHaveBeenCalledTimes(2)
  })

  it('retires row on permanent resolveAgent failure or non-writer-held throw', async () => {
    const { store } = await openStore()
    await store.keep('s-missing')
    await store.keep('s-boom')
    const f = makeFakeCtx()

    const controller: SessionControllerSlice = {
      resolveAgent: async (id) => {
        if (id === 's-missing') return { error: { code: 'session/not-found', message: 'gone' } }
        throw new Error('corrupt log')
      },
    }

    await resumeOne(f.ctx as never, store, controller, 's-missing', new AbortController().signal)
    await resumeOne(f.ctx as never, store, controller, 's-boom', new AbortController().signal)

    expect(await store.list()).toEqual([])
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

    const { store } = await openStore()
    const agents = new Map<string, { followup: ReturnType<typeof vi.fn<(message: unknown) => void>>; phase: string | undefined | 'THROW' }>()
    for (const item of phases) {
      await store.keep(item.id)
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
      await resumeOne(f.ctx as never, store, controller, item.id, new AbortController().signal)
      expect(agents.get(item.id)!.followup).toHaveBeenCalledTimes(item.shouldFollowup ? 1 : 0)
    }
    expect(await store.list()).toEqual([])
  })

  it('preserves row and skips followup if aborted while resolveAgent is in flight', async () => {
    const { store } = await openStore()
    await store.keep('s-abort')
    const f = makeFakeCtx()
    const ac = new AbortController()
    const followup = vi.fn()

    const controller: SessionControllerSlice = {
      resolveAgent: async () => {
        ac.abort()
        return { agent: { followup } }
      },
    }

    await resumeOne(f.ctx as never, store, controller, 's-abort', ac.signal)
    expect(followup).not.toHaveBeenCalled()
    expect(await store.list()).toEqual(['s-abort'])
  })
})

describe('sweep', () => {
  it('proceeds when workspaceRegistry.archivedSessionIds throws, and preserves rows opened during delayMs', async () => {
    const { store } = await openStore()
    await store.keep('s1')
    await store.keep('s2')
    await store.keep('s-side')

    const liveAgents = new Set<string>()
    const resumed: string[] = []
    const snapshots: PersistenceSnapshot[] = [
      { header: { id: 's1' } },
      { header: { id: 's2' } },
      { header: { id: 's-side', origin: 'side' } },
    ]
    const f = makeFakeCtx({
      services: {
        sessionPersistence: { list: async () => snapshots },
        sessionController: {
          resolveAgent: async (id: string) => ({
            agent: {
              followup: () => {
                resumed.push(id)
                // Simulate user opening s2 during the delay between s1 and s2.
                liveAgents.add('s2')
              },
            },
          }),
        },
        agents: { get: (id: string) => (liveAgents.has(id) ? {} : undefined) },
        workspaceRegistry: {
          get archivedSessionIds() {
            throw new Error('registry not initialized')
          },
        },
      },
    })

    await sweep(f.ctx as never, store, 10, new AbortController().signal)

    expect(resumed).toEqual(['s1'])
    expect(f.warn).toHaveBeenCalledTimes(1)
    // s-side was dropped; s1 was retired; s2 became live during delayMs so its row stays preserved!
    expect(await store.list()).toEqual(['s2'])
  })

  it('keeps tracked rows untouched when sessionPersistence or sessionController is absent', async () => {
    const { store } = await openStore()
    await store.keep('s1')
    const f = makeFakeCtx()

    await sweep(f.ctx as never, store, 0, new AbortController().signal)
    expect(f.warn).toHaveBeenCalledTimes(1)
    expect(await store.list()).toEqual(['s1'])
  })
})

describe('apply', () => {
  it('tracks root turns, skips subagent and side turns, and keeps row only on disposed shutdown', async () => {
    const dir = await makeTempDir()
    const f = makeFakeCtx({
      services: { dshHomePath: (...segs: string[]) => join(dir, ...segs) },
    })
    apply(f.ctx as never, { enabled: false })

    f.emitSessionEvent({ id: 'root-done', header: {} }, { type: 'turn/start' })
    f.emitSessionEvent({ id: 'root-done', header: {} }, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
    f.emitSessionEvent({ id: 'root-stop', header: {} }, { type: 'turn/start' })
    f.emitSessionEvent({ id: 'root-stop', header: {} }, { type: 'turn/end', data: { reason: { kind: 'aborted', reason: { kind: 'disposed' } } } })
    f.emitSessionEvent({ id: 'sub-1', header: { origin: 'subagent' } }, { type: 'turn/start' })
    f.emitSessionEvent({ id: 'side-1', header: { origin: 'side' } }, { type: 'turn/start' })

    await f.dispose()
    const verify = new ActiveStore(join(dir, 'resume.db'))
    stores.push(verify)
    expect(await verify.list()).toEqual(['root-stop'])
  })

  it('with enabled: false tracks events without scheduling or running boot sweep', async () => {
    const dir = await makeTempDir()
    const seed = new ActiveStore(join(dir, 'resume.db'))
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
    const verify = new ActiveStore(join(dir, 'resume.db'))
    stores.push(verify)
    expect((await verify.list()).sort()).toEqual(['new-turn', 'pre-existing'])
  })

  it('warns and returns cleanly when dshHomePath is missing', () => {
    const f = makeFakeCtx()
    apply(f.ctx as never, {})
    expect(f.warn).toHaveBeenCalledTimes(1)
    expect(f.listeners.size).toBe(0)
  })

  it('disposes in strict order: cancel -> abort -> await started -> disposeEvents -> close store', async () => {
    const dir = await makeTempDir()
    const seed = new ActiveStore(join(dir, 'resume.db'))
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

    // Begin disposal while resolveAgent is in flight.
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

    // Both rows remain persisted because teardown aborted before delivery.
    const verify = new ActiveStore(join(dir, 'resume.db'))
    stores.push(verify)
    expect((await verify.list()).sort()).toEqual(['s1', 's2'])
  })
})

describe('ActiveStore', () => {
  it('tracks rows individually and survives a reopen, as after a restart', async () => {
    const { store, dbPath } = await openStore()
    expect(await store.list()).toEqual([])
    await store.keep('a')
    await store.keep('a')
    await store.keep('b')
    expect((await store.list()).sort()).toEqual(['a', 'b'])
    await store.drop('a')
    expect(await store.list()).toEqual(['b'])
    await store.dropAll(['b', 'c'])
    expect(await store.list()).toEqual([])
    await store.keep('d')
    await store.close()
    const reopened = new ActiveStore(dbPath)
    stores.push(reopened)
    expect(await reopened.list()).toEqual(['d'])
  })

  it('serializes list() behind queued keep/drop operations', async () => {
    const { store } = await openStore()
    const p1 = store.keep('first')
    const p2 = store.keep('second')
    const p3 = store.drop('first')
    const listed = store.list()
    const [, , , result] = await Promise.all([p1, p2, p3, listed])
    expect(result).toEqual(['second'])
  })

  it('drains writes queued before close() and rejects operations submitted after close()', async () => {
    const { store, dbPath } = await openStore()
    const queuedBeforeClose = store.keep('must-survive')
    const close1 = store.close()
    const close2 = store.close()

    // Operations submitted after close() starts must reject immediately.
    await expect(store.keep('too-late')).rejects.toThrow('closed')
    await expect(store.drop('must-survive')).rejects.toThrow('closed')
    await expect(store.dropAll(['must-survive'])).rejects.toThrow('closed')
    await expect(store.dropAll([])).rejects.toThrow('closed')
    await expect(store.list()).rejects.toThrow('closed')

    await queuedBeforeClose
    await Promise.all([close1, close2])

    const reopened = new ActiveStore(dbPath)
    stores.push(reopened)
    expect(await reopened.list()).toEqual(['must-survive'])
  })
})
