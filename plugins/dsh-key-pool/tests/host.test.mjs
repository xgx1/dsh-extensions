// Host-bridge tests: CoreSupervisor spawns/supervises the Rust core child process.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { CoreSupervisor, resolveConfigPaths, resolveCorePath } from '../lib/index.js'

const here = dirname(fileURLToPath(import.meta.url))
const fakeCorePath = join(here, 'fixtures', 'fake-core.mjs')
try { chmodSync(fakeCorePath, 0o755) } catch { /* ignore */ }

function makeExecutableWrapper(dir) {
  const wrapper = join(dir, 'fake-core')
  writeFileSync(wrapper, '#!/bin/sh\nexec ' + JSON.stringify(process.execPath) + ' ' + JSON.stringify(fakeCorePath) + ' "$@"\n')
  chmodSync(wrapper, 0o755)
  return wrapper
}

function waitFor(cond, timeoutMs = 4000) {
  const start = Date.now()
  return new Promise((resolve, reject) => {
    const tick = () => {
      if (cond()) return resolve()
      if (Date.now() - start > timeoutMs) return reject(new Error('waitFor timeout'))
      setTimeout(tick, 20)
    }
    tick()
  })
}

test('resolveConfigPaths prefers explicit config and env', () => {
  const a = resolveConfigPaths({ configPath: '/tmp/a.json' }, {})
  assert.equal(a.configPath, '/tmp/a.json')
  const b = resolveConfigPaths({}, { AUTO_ROUTER_CONFIG: '/tmp/b.json', AUTO_ROUTER_EXTRA: '/tmp/e.json' })
  assert.equal(b.configPath, '/tmp/b.json')
  assert.equal(b.extraConfigPath, '/tmp/e.json')
  const c = resolveConfigPaths({}, {})
  assert.ok(c.configPath.endsWith('/.dsh/bin/auto-router.json'))
  const d = resolveConfigPaths({}, { DSH_HOME: '/tmp/lizi-home' })
  assert.equal(d.configPath, '/tmp/lizi-home/bin/auto-router.json')
})

test('resolveCorePath honors CARGO_TARGET_DIR when binary exists there', () => {
  const dir = mkdtempSync(join(tmpdir(), 'kp-core-'))
  try {
    const target = join(dir, 'release')
    mkdirSync(target, { recursive: true })
    const binName = process.platform === 'win32' ? 'dsh-key-pool-core.exe' : 'dsh-key-pool-core'
    writeFileSync(join(target, binName), 'x')
    assert.equal(resolveCorePath({ CARGO_TARGET_DIR: dir }), join(target, binName))
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('supervisor spawns core with --config/--extra, forwards logs, and stops cleanly', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'kp-sup-'))
  const wrapper = makeExecutableWrapper(dir)
  const logs = []
  const warns = []
  try {
    const sup = new CoreSupervisor({
      core: wrapper, configPath: '/tmp/cfg.json', extraConfigPath: '/tmp/extra.json',
      env: { FAKE_CORE_TEST: '1' },
      log: (l) => logs.push(l), warn: (l) => warns.push(l), restartDelayMs: 100,
    })
    sup.start()
    await waitFor(() => logs.some((l) => l.includes('fake-core ready')))
    assert.equal(sup.running, true)
    const ready = logs.find((l) => l.includes('fake-core ready')) ?? ''
    assert.ok(ready.includes('--config') && ready.includes('/tmp/cfg.json'))
    assert.ok(ready.includes('--extra') && ready.includes('/tmp/extra.json'))
    assert.ok(ready.includes('node=set'))
    await waitFor(() => warns.some((l) => l.includes('fake-core stderr line')))
    await sup.stop()
    assert.equal(sup.running, false)
    await waitFor(() => logs.some((l) => l.includes('got SIGTERM')))
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('supervisor restarts after crash and does not throw on missing binary', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'kp-sup2-'))
  const wrapper = makeExecutableWrapper(dir)
  const logs = []
  const warns = []
  let spawns = 0
  try {
    const sup = new CoreSupervisor({
      core: '/definitely/missing/core-binary',
      configPath: '/tmp/cfg.json',
      restartDelayMs: 50, maxRestartDelayMs: 50, stopTimeoutMs: 200,
      log: (l) => logs.push(l), warn: (l) => warns.push(l),
    })
    sup.start()
    await waitFor(() => warns.some((l) => l.includes('exited') || l.includes('error') || l.includes('restarting')))
    await sup.stop()
    assert.equal(sup.running, false)

    logs.length = 0; warns.length = 0
    const sup2 = new CoreSupervisor({
      core: wrapper, configPath: '/tmp/cfg.json', env: { FAKE_CORE_EXIT_IMMEDIATELY: '1' },
      restartDelayMs: 80, maxRestartDelayMs: 80, stopTimeoutMs: 200,
      log: (l) => logs.push(l), warn: (l) => warns.push(l),
      spawnFn: (...args) => { spawns++; return spawn(...args) },
    })
    sup2.start()
    await waitFor(() => spawns >= 2)
    await sup2.stop()
    assert.ok(spawns >= 2, 'restarted after immediate exit')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('apply never throws when core binary is missing and cleans up on dispose', async () => {
  const logs = []
  const warns = []
  let dispose
  const ctx = {
    logger: { info: (l) => logs.push(l), warn: (l) => warns.push(l) },
    effect: (fn) => { dispose = fn() },
  }
  const { apply } = await import('../lib/index.js')
  assert.doesNotThrow(() => apply(ctx, { core: '/definitely/missing/core-binary', configPath: '/tmp/cfg.json', restartDelayMs: 50 }))
  assert.equal(typeof dispose, 'function')
  await dispose?.()
  assert.ok(warns.length >= 1)
})
