import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { TaskBarPrefetcher, type RetainedSessionRef } from '../src/client/prefetch.ts'
import { DoneStore } from '../src/store.ts'
import * as hostPlugin from '../src/index.ts'

const sid = (value: string): SessionId => value as SessionId
const CORE = fileURLToPath(new URL('../rust/target/release/dsh-sidebar-taskbar-core', import.meta.url))
const hasCore = existsSync(CORE)

describe('TaskBarPrefetcher', () => {
  it('waits until ready, caps concurrency and max items, releases removed items and on dispose', async () => {
    const resolvers = new Map<SessionId, () => void>()
    const released: SessionId[] = []
    const retained: SessionId[] = []
    let active = 0
    let peak = 0

    const retain = (id: SessionId): RetainedSessionRef => {
      retained.push(id)
      active++
      peak = Math.max(peak, active)
      const ready = new Promise<void>((resolve) => {
        resolvers.set(id, () => {
          active--
          resolve()
        })
      })
      return { ready, release: () => { released.push(id) } }
    }

    const prefetcher = new TaskBarPrefetcher(retain, { max: 3, concurrency: 2, staggerMs: 0 })
    prefetcher.sync([sid('a'), sid('b'), sid('c'), sid('d')], false)
    expect(retained).toEqual([])

    prefetcher.sync([sid('a'), sid('b'), sid('c'), sid('d')], true)
    expect(retained).toEqual([sid('a'), sid('b')])
    expect(peak).toBe(2)

    resolvers.get(sid('a'))!()
    await vi.waitFor(() => { expect(retained).toEqual([sid('a'), sid('b'), sid('c')]) })
    resolvers.get(sid('b'))!()
    resolvers.get(sid('c'))!()
    await Promise.resolve()
    // Max cap=3 excludes 'd'.
    expect(retained).toEqual([sid('a'), sid('b'), sid('c')])
    expect(peak).toBe(2)

    // Dismiss 'b': releases immediately.
    prefetcher.sync([sid('a'), sid('c')], true)
    expect(released).toEqual([sid('b')])

    // Unmount releases remaining refs.
    prefetcher.dispose()
    expect(released).toEqual([sid('b'), sid('a'), sid('c')])
  })
})

describe.skipIf(!hasCore)('host startup warmup', () => {
  const dirs: string[] = []
  afterEach(async () => {
    for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true })
  })

  it('warms persisted shown sessions via sessionController.warmSessionTail with bounded concurrency', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'taskbar-warm-'))
    dirs.push(dir)
    const seed = new DoneStore(join(dir, 'taskbar.db'), CORE)
    await seed.write({ shown: ['s1', 's2', 's3'], unread: [] })
    await seed.close()

    const warmed: string[] = []
    let active = 0
    let peak = 0
    const ctx = new Context()
    ctx.provide('dshHomePath' as never, ((...seg: string[]) => join(dir, ...seg)) as never)
    ctx.provide('webServer' as never, { register: () => () => {} } as never)
    ctx.provide('sessionController' as never, {
      warmSessionTail: vi.fn(async (id: string) => {
        active++
        peak = Math.max(peak, active)
        await new Promise(resolve => setTimeout(resolve, 15))
        active--
        warmed.push(id)
        return true
      }),
    } as never)

    ctx.plugin(hostPlugin, { core: CORE, warmupDelayMs: 10 })
    try {
      await vi.waitFor(() => { expect(warmed).toHaveLength(3) }, { timeout: 3000 })
      expect(new Set(warmed)).toEqual(new Set(['s1', 's2', 's3']))
      expect(peak).toBeLessThanOrEqual(2)
    } finally {
      await ctx.fiber.dispose()
    }
  })
})
