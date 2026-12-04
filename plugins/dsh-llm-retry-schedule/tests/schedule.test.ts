import { afterAll, describe, expect, it } from 'vitest'
import { RetryCoreClient, resolveDefaultCore } from '../src/core.ts'

const core = new RetryCoreClient(resolveDefaultCore())

afterAll(async () => {
  await core.close()
})

describe('Rust core schedule resolution & defaults', () => {
  it('defaults to 1000 retries on a 5s / 10s / 60s step table including INVALID_TOOL_ARGUMENTS', async () => {
    const defaults = await core.defaults()
    const resolved = await core.configure(undefined)
    expect(resolved.maxRetries).toBe(defaults.maxRetries)
    expect(resolved.maxRetries).toBe(1000)
    expect(resolved.tiers).toEqual([
      { fromRetry: 1, delayMs: 5_000 },
      { fromRetry: 5, delayMs: 10_000 },
      { fromRetry: 20, delayMs: 60_000 },
    ])
    expect(resolved.jitterRatio).toBe(0)
    expect(resolved.retryableCodes).toBeUndefined()
    expect(resolved.policyKey).toBe('[1000,[[1,5000],[5,10000],[20,60000]],null,0]')
    expect(defaults.retryableCodes).toEqual([
      'EMPTY_RESPONSE',
      'INVALID_TOOL_ARGUMENTS',
      'RATE_LIMIT',
      'SERVER',
      'TIMEOUT',
      'TRANSPORT',
      'QUOTA',
    ])
  })

  it('accepts an explicit schedule, null-prototype objects, and keeps tiers detached', async () => {
    const tiers = [{ fromRetry: 1, delayMs: 1_000 }, { fromRetry: 3, delayMs: 2_000 }]
    const nullProto = Object.assign(Object.create(null), { maxRetries: 7, schedule: tiers })
    const resolved = await core.configure(nullProto)
    tiers[1]!.delayMs = 9_999
    expect(resolved.maxRetries).toBe(7)
    expect(resolved.tiers[1]?.delayMs).toBe(2_000)
    expect(Object.isFrozen(resolved)).toBe(true)
    expect(Object.isFrozen(resolved.tiers[1])).toBe(true)
  })

  it.each([
    ['null config', null],
    ['array config', []],
    ['Date config', new Date()],
    ['Map config', new Map()],
    ['class instance config', new (class Foo {})()],
    ['unknown key', { nope: 1 }],
    ['negative maxRetries', { maxRetries: -1 }],
    ['fractional maxRetries', { maxRetries: 1.5 }],
    ['empty schedule', { schedule: [] }],
    ['non-plain tier object', { schedule: [new Date()] }],
    ['tier not starting at 1', { schedule: [{ fromRetry: 2, delayMs: 100 }] }],
    ['descending tiers', { schedule: [{ fromRetry: 1, delayMs: 100 }, { fromRetry: 1, delayMs: 200 }] }],
    ['zero delay', { schedule: [{ fromRetry: 1, delayMs: 0 }] }],
    ['non-finite delay', { schedule: [{ fromRetry: 1, delayMs: Number.POSITIVE_INFINITY }] }],
    ['too large delay', { schedule: [{ fromRetry: 1, delayMs: 2 ** 31 }] }],
    ['unknown tier key', { schedule: [{ fromRetry: 1, delayMs: 100, extra: true }] }],
    ['empty code list', { retryableCodes: [] }],
    ['duplicate codes', { retryableCodes: ['SERVER', 'SERVER'] }],
    ['jitter above one', { jitterRatio: 1.5 }],
  ])('rejects %s', async (_label, config) => {
    await expect(core.configure(config)).rejects.toThrow()
  })

  it('keys different policies apart including sorted retryableCodes', async () => {
    const def = await core.configure(undefined)
    const fewer = await core.configure({ maxRetries: 5 })
    const customA = await core.configure({ retryableCodes: ['SERVER', 'TIMEOUT'] })
    const customASwapped = await core.configure({ retryableCodes: ['TIMEOUT', 'SERVER'] })
    const customB = await core.configure({ retryableCodes: ['AUTH'] })

    expect(def.policyKey).not.toBe(fewer.policyKey)
    expect(def.policyKey).not.toBe(customA.policyKey)
    expect(customA.policyKey).not.toBe(customB.policyKey)
    expect(customA.policyKey).toBe(customASwapped.policyKey)
  })
})

describe('Rust core delay math', () => {
  it('holds 5s through retry 4, 10s from retry 5, 60s from retry 20', async () => {
    const schedule = await core.configure(undefined)
    expect(schedule.maxScheduledDelayMs).toBe(60_000)
    expect(await core.computeDelay(1, 0.5)).toBe(5_000)
    expect(await core.computeDelay(4, 0.5)).toBe(5_000)
    expect(await core.computeDelay(5, 0.5)).toBe(10_000)
    expect(await core.computeDelay(19, 0.5)).toBe(10_000)
    expect(await core.computeDelay(20, 0.5)).toBe(60_000)
    expect(await core.computeDelay(1000, 0.5)).toBe(60_000)
  })

  it('applies jitter symmetrically and clamps out-of-range or non-finite random values', async () => {
    await core.configure({ jitterRatio: 0.5 })
    expect(await core.computeDelay(1, 0)).toBe(2_500)
    expect(await core.computeDelay(1, 1)).toBe(7_500)
    expect(await core.computeDelay(1, -10)).toBe(2_500)
    expect(await core.computeDelay(1, 10)).toBe(7_500)
    expect(await core.computeDelay(1, Number.NaN)).toBe(5_000)
    expect(await core.computeDelay(1, Number.POSITIVE_INFINITY)).toBe(5_000)

    await core.configure({ jitterRatio: 1 })
    expect(await core.computeDelay(1, -1)).toBe(0)
  })
})

describe('RetryCoreClient hardening', () => {
  it('fails cleanly when the sidecar binary does not exist', async () => {
    const missing = new RetryCoreClient('/nonexistent/dsh-llm-retry-schedule-core')
    try {
      await expect(missing.configure({})).rejects.toThrow(/cannot start/i)
    } finally {
      await missing.close()
    }
  })

  it('times out wedged sidecars and rejects after idempotent close', async () => {
    const hanging = new RetryCoreClient('/usr/bin/tail', { requestTimeoutMs: 120, stopTimeoutMs: 120 })
    try {
      await expect(hanging.defaults()).rejects.toThrow(/timed out/i)
    } finally {
      await hanging.close()
      await hanging.close()
    }
    await expect(hanging.defaults()).rejects.toThrow(/closed/i)
  })

  it('replays configured schedule after a sidecar respawn', async () => {
    const client = new RetryCoreClient(resolveDefaultCore())
    try {
      await client.configure({ maxRetries: 1, schedule: [{ fromRetry: 1, delayMs: 1_234 }] })
      // Kill the internal child process to simulate an unexpected crash.
      const internal = client as unknown as { child?: { kill: (sig: string) => void } }
      internal.child?.kill('SIGKILL')
      await new Promise(resolve => setTimeout(resolve, 40))
      // Next request respawns the sidecar and replays the configured schedule.
      expect(await client.computeDelay(1, 0.5)).toBe(1_234)
      const d1 = await client.decideRetry({
        sessionId: 's1',
        provider: 'p1',
        turn: 1,
        step: 1,
        failure: { message: 'boom', code: 'SERVER' },
        randomUnit: 0.5,
      })
      expect(d1.action).toBe('retry')
      if (d1.action === 'retry') expect(d1.delayMs).toBe(1_234)
      const d2 = await client.decideRetry({
        sessionId: 's1',
        provider: 'p1',
        turn: 1,
        step: 1,
        failure: { message: 'boom', code: 'SERVER' },
        randomUnit: 0.5,
      })
      expect(d2.action).toBe('give_up')
    } finally {
      await client.close()
    }
  })

  it('resolves CARGO_TARGET_DIR when the target binary exists there', () => {
    const prev = process.env['CARGO_TARGET_DIR']
    try {
      const local = resolveDefaultCore()
      process.env['CARGO_TARGET_DIR'] = local.replace(/[/\\]release[/\\][^/\\]+$/, '')
      expect(resolveDefaultCore()).toBe(local)
    } finally {
      if (prev === undefined) delete process.env['CARGO_TARGET_DIR']
      else process.env['CARGO_TARGET_DIR'] = prev
    }
  })
})
