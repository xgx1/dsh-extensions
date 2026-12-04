import { afterAll, afterEach, describe, expect, it } from 'vitest'
import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { existsSync } from 'node:fs'
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DoneStore } from '../src/store.ts'

const CORE = fileURLToPath(new URL('../rust/target/release/dsh-sidebar-taskbar-core', import.meta.url))

const dirs: string[] = []
const stores: DoneStore[] = []
const core = existsSync(CORE)

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'taskbar-'))
  dirs.push(dir)
  return dir
}

async function openStore(): Promise<{ path: string; store: DoneStore }> {
  const dir = await makeTempDir()
  const path = join(dir, 'taskbar.db')
  const store = new DoneStore(path, CORE)
  stores.push(store)
  return { path, store }
}

async function makeFakeSidecar(scriptBody: string): Promise<{ dbPath: string; binPath: string }> {
  const dir = await makeTempDir()
  const binPath = join(dir, 'fake-core.mjs')
  await writeFile(binPath, `#!/usr/bin/env node\n${scriptBody}\n`, 'utf8')
  await chmod(binPath, 0o755)
  return { dbPath: join(dir, 'taskbar.db'), binPath }
}

function inspectChild(store: DoneStore): ChildProcessWithoutNullStreams | undefined {
  return (store as unknown as { child?: ChildProcessWithoutNullStreams }).child
}

afterEach(async () => {
  await Promise.all(stores.splice(0).map(store => store.close()))
  await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

afterAll(() => { if (!core) throw new Error('build the sidecar first: cargo build --release in rust/') })

const sets = (state: { shown: readonly string[]; unread: readonly string[] }): unknown => ({
  shown: [...state.shown].sort(),
  unread: [...state.unread].sort(),
})

describe.skipIf(!core)('DoneStore', () => {
  it('starts empty and round-trips both sets', async () => {
    const { store } = await openStore()
    expect(sets(await store.read())).toEqual({ shown: [], unread: [] })
    await store.write({ shown: ['a', 'b'], unread: ['a'] })
    expect(sets(await store.read())).toEqual({ shown: ['a', 'b'], unread: ['a'] })
  })

  it('replaces the stored sets on every write', async () => {
    const { store } = await openStore()
    await store.write({ shown: ['a', 'b'], unread: ['a', 'b'] })
    await store.write({ shown: ['b'], unread: ['a', 'b'] })
    expect(sets(await store.read())).toEqual({ shown: ['b'], unread: ['a', 'b'] })
  })

  it('reads back across a reopen, as after a host restart', async () => {
    const { path, store } = await openStore()
    await store.write({ shown: ['a'], unread: [] })
    await store.close()
    const reopened = new DoneStore(path, CORE)
    stores.push(reopened)
    expect(sets(await reopened.read())).toEqual({ shown: ['a'], unread: [] })
  })

  it('keeps concurrent writes whole', async () => {
    const { store } = await openStore()
    await Promise.all([
      store.write({ shown: ['a'], unread: [] }),
      store.write({ shown: ['b'], unread: ['b'] }),
    ])
    expect(sets(await store.read())).toEqual({ shown: ['b'], unread: ['b'] })
  })

  it('does not accumulate stdin error listeners across 30 requests', async () => {
    const { store } = await openStore()
    for (let i = 0; i < 30; i += 1) {
      await store.write({ shown: [`s-${i}`], unread: [`s-${i}`] })
      const got = await store.read()
      expect(got.shown).toEqual([`s-${i}`])
    }
    const child = inspectChild(store)
    expect(child).toBeDefined()
    expect(child!.stdin.listenerCount('error')).toBeLessThanOrEqual(2)
  })

  it('respawns cleanly after sidecar crash with zero reply desync', async () => {
    const { store } = await openStore()
    await store.write({ shown: ['first'], unread: ['first'] })
    const firstChild = inspectChild(store)
    expect(firstChild).toBeDefined()
    const exited = new Promise<void>(resolve => { firstChild!.once('exit', () => { resolve() }) })
    firstChild!.kill('SIGKILL')
    await exited

    // Next request respawns a fresh sidecar and reads persisted data cleanly.
    expect(sets(await store.read())).toEqual({ shown: ['first'], unread: ['first'] })
    await store.write({ shown: ['second'], unread: [] })
    expect(sets(await store.read())).toEqual({ shown: ['second'], unread: [] })
    const secondChild = inspectChild(store)
    expect(secondChild?.pid).not.toBe(firstChild?.pid)
  })

  it('close() is idempotent and rejects post-close requests without respawning', async () => {
    const { store } = await openStore()
    await store.write({ shown: ['a'], unread: [] })
    await Promise.all([store.close(), store.close()])
    await store.close()
    await expect(store.read()).rejects.toThrow(/closed/)
    await expect(store.write({ shown: ['b'], unread: [] })).rejects.toThrow(/closed/)
    expect(inspectChild(store)).toBeUndefined()
  })
})

describe('DoneStore fault handling', () => {
  it('reports missing binary and close() never hangs on ENOENT', async () => {
    const dir = await makeTempDir()
    const broken = new DoneStore(join(dir, 'taskbar.db'), '/nonexistent/dsh-sidebar-taskbar-core')
    stores.push(broken)
    await expect(broken.read()).rejects.toThrow(/cannot start|sidecar exited/)
    await broken.close()

    // Also verify immediate close() before ENOENT settles resolves promptly.
    const immediate = new DoneStore(join(dir, 'taskbar2.db'), '/nonexistent/dsh-sidebar-taskbar-core')
    stores.push(immediate)
    const pending = immediate.read().catch(() => {})
    await immediate.close()
    await pending
  })

  it('times out hung sidecar requests and kills the wedged child', async () => {
    const { dbPath, binPath } = await makeFakeSidecar('process.stdin.resume()')
    const store = new DoneStore(dbPath, binPath, { requestTimeoutMs: 120, stopTimeoutMs: 120 })
    stores.push(store)
    await expect(store.read()).rejects.toThrow(/timed out/)
    expect(inspectChild(store)).toBeUndefined()
  })

  it('kills and detaches a sidecar emitting unsolicited stdout lines instead of desyncing', async () => {
    const { dbPath, binPath } = await makeFakeSidecar([
      "import { createInterface } from 'node:readline'",
      'const rl = createInterface({ input: process.stdin })',
      'rl.on("line", () => {',
      '  process.stdout.write(JSON.stringify({ ok: true, shown: ["real"], unread: [] }) + "\\n")',
      '  // Unsolicited extra line with no pending waiter.',
      '  process.stdout.write(JSON.stringify({ ok: true, shown: ["poison"], unread: [] }) + "\\n")',
      '})',
    ].join('\n'))
    const store = new DoneStore(dbPath, binPath, { requestTimeoutMs: 500, stopTimeoutMs: 200 })
    stores.push(store)
    const first = await store.read()
    expect(first.shown).toEqual(['real'])
    // Wait a tick for the unsolicited line to detach/kill the bad child.
    await new Promise(resolve => setTimeout(resolve, 40))
    expect(inspectChild(store)).toBeUndefined()
    // Next request spawns fresh child and receives 'real', never buffered 'poison'.
    const second = await store.read()
    expect(second.shown).toEqual(['real'])
  })

  it('escalates to SIGTERM/SIGKILL when a hung sidecar ignores close()', async () => {
    const { dbPath, binPath } = await makeFakeSidecar([
      'process.on("SIGTERM", () => {})',
      'process.stdin.resume()',
      'setInterval(() => {}, 1000)',
    ].join('\n'))
    const store = new DoneStore(dbPath, binPath, { requestTimeoutMs: 2000, stopTimeoutMs: 100 })
    stores.push(store)
    const readPromise = store.read().catch(() => {})
    const started = Date.now()
    await store.close()
    await readPromise
    expect(Date.now() - started).toBeLessThan(1500)
  })
})
