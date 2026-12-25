import { afterEach, describe, expect, it, vi } from 'vitest'
import type { RetryScheduleConfig } from '../src/core.ts'
import { apply, cancellableDelay, inject, name } from '../src/index.ts'

interface Appended {
  type: string
  data: Record<string, unknown>
}

interface FakeSession {
  id: string
  append: (type: string, data: Record<string, unknown>) => void
  appended: Appended[]
}

interface HarnessOptions {
  config?: RetryScheduleConfig
  /** Overrides the injected wait; default records the delay and resolves `true`. */
  sleep?: (delayMs: number, signal: AbortSignal) => Promise<boolean>
}

const cleanup: Array<() => Promise<void>> = []

afterEach(async () => {
  for (const dispose of cleanup.splice(0)) await dispose()
})

function makeSession(id: string): FakeSession {
  const appended: Appended[] = []
  return {
    id,
    appended,
    append: (type: string, data: Record<string, unknown>) => {
      appended.push({ type, data })
    },
  }
}

async function makeHarness(options: HarnessOptions = {}) {
  const listeners = new Map<string, (...args: any[]) => unknown>()
  const listenerOptions = new Map<string, unknown>()
  const disposers: Array<() => unknown> = []
  const waits: number[] = []
  const warn = vi.fn()
  const session = makeSession('session-1')
  const sleep = options.sleep ?? (async (delayMs: number) => {
    waits.push(delayMs)
    return true
  })
  const ctx = {
    logger: { info: vi.fn(), warn },
    on: (eventName: string, listener: (...args: any[]) => unknown, opts?: unknown) => {
      listeners.set(eventName, listener)
      listenerOptions.set(eventName, opts)
      return () => {
        if (listeners.get(eventName) === listener) listeners.delete(eventName)
      }
    },
    effect: (callback: () => (() => unknown) | void) => {
      const disposer = callback()
      if (typeof disposer === 'function') disposers.push(disposer)
      return () => disposer?.()
    },
  }
  await apply(ctx as never, (options.config ?? {}) as never, { sleep, random: () => 0.5 } as never)

  const requestFinish = listeners.get('agent/request-finish')!
  const sessionEvent = listeners.get('session/event')!
  const sessionDisposed = listeners.get('session/disposed')!
  const next = vi.fn(async () => undefined as never)

  const dispose = async () => {
    for (const fn of disposers.splice(0)) await fn()
  }
  cleanup.push(dispose)

  return {
    session,
    appended: session.appended,
    waits,
    warn,
    next,
    sleep,
    listeners,
    listenerOptions,
    retry: (overrides: Record<string, unknown> = {}) => {
      const {
        provider = 'test-provider',
        failure = { message: 'boom', code: 'SERVER' },
        reason,
        config,
        ...rest
      } = overrides
      return requestFinish({
        agent: { session },
        turn: 1,
        step: 1,
        config: { provider, model: 'test-model', ...config as Record<string, unknown> },
        reason: reason ?? { kind: 'error', failure },
        retryPolicy: {
          mode: 'normal',
          maxRetries: 5,
          retryableCodes: ['EMPTY_RESPONSE', 'INVALID_TOOL_ARGUMENTS', 'RATE_LIMIT', 'SERVER', 'TIMEOUT', 'TRANSPORT', 'QUOTA'],
          initialDelayMs: 500,
          maxDelayMs: 10_000,
          jitterRatio: 0.1,
        },
        signal: new AbortController().signal,
        ...rest,
      }, next)
    },
    sessionEvent: (event: Record<string, unknown>, target: FakeSession = session) => sessionEvent(target, event),
    sessionDisposed: (target: FakeSession = session) => sessionDisposed(target),
    dispose,
  }
}

describe('cancellableDelay', () => {
  it('resolves false immediately when signal is already aborted', async () => {
    const controller = new AbortController()
    controller.abort()
    await expect(cancellableDelay(5_000, controller.signal)).resolves.toBe(false)
  })

  it('resolves true once delayMs elapses and false if aborted mid-wait', async () => {
    vi.useFakeTimers()
    try {
      const okController = new AbortController()
      const okPromise = cancellableDelay(250, okController.signal)
      await vi.advanceTimersByTimeAsync(250)
      await expect(okPromise).resolves.toBe(true)

      const abortController = new AbortController()
      const abortedPromise = cancellableDelay(5_000, abortController.signal)
      await vi.advanceTimersByTimeAsync(100)
      abortController.abort()
      await expect(abortedPromise).resolves.toBe(false)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('llm-retry-schedule plugin (real Rust core)', () => {
  it('identifies itself, injects agents and sessions, and prepends on the recovery waterfall', async () => {
    const h = await makeHarness()
    expect(name).toBe('llm-retry-schedule')
    expect(inject).toEqual(['agents', 'sessions'])
    expect(h.listenerOptions.get('agent/request-finish')).toEqual({ prepend: true })
  })

  it('delegates a normal finish without consulting the retry core', async () => {
    const h = await makeHarness()
    await expect(h.retry({ reason: { kind: 'stop' } })).resolves.toBeUndefined()
    expect(h.next).toHaveBeenCalledTimes(1)
    expect(h.appended).toHaveLength(0)
    expect(h.waits).toHaveLength(0)
  })

  it('rejects invalid config at apply time without registering listeners', async () => {
    const on = vi.fn()
    const effect = vi.fn()
    const ctx = { logger: { info: vi.fn(), warn: vi.fn() }, on, effect }
    await expect(apply(ctx as never, { maxRetries: -1 } as never)).rejects.toThrow(/maxRetries/)
    expect(on).not.toHaveBeenCalled()
    expect(effect).not.toHaveBeenCalled()
  })

  it('schedules the first retry with the default 5s wait and durable records', async () => {
    const h = await makeHarness()
    await expect(h.retry()).resolves.toEqual({ kind: 'retry' })

    expect(h.waits).toEqual([5_000])
    expect(h.next).not.toHaveBeenCalled()
    const [scheduled, started] = h.appended
    expect(scheduled?.type).toBe('llm/retry')
    expect(scheduled?.data).toMatchObject({
      turn: 1,
      step: 1,
      provider: 'test-provider',
      mode: 'normal',
      retry: 1,
      maxRetries: 1000,
      delayMs: 5_000,
      failure: { code: 'SERVER' },
    })
    expect(scheduled?.data.policyKey).toBe('[1000,[[1,5000],[5,10000],[20,60000]],null,0]')
    expect(started?.type).toBe('llm/retry-started')
    expect(started?.data).toEqual({ retryId: scheduled?.data.retryId, turn: 1, step: 1, retry: 1 })
  })

  it('retries INVALID_TOOL_ARGUMENTS by default when provider policy is omitted', async () => {
    const h = await makeHarness()
    await expect(h.retry({
      retryPolicy: undefined,
      failure: { message: 'bad json args', code: 'INVALID_TOOL_ARGUMENTS' },
    })).resolves.toEqual({ kind: 'retry' })
    expect(h.next).not.toHaveBeenCalled()
  })

  it('steps 5s → 10s → 60s across a long retry series in one step', async () => {
    const h = await makeHarness()
    for (let attempt = 0; attempt < 21; attempt++) await h.retry()

    expect(h.waits.slice(0, 4)).toEqual([5_000, 5_000, 5_000, 5_000])
    expect(h.waits.slice(4, 19)).toEqual(new Array(15).fill(10_000))
    expect(h.waits.slice(19)).toEqual([60_000, 60_000])

    const scheduled = h.appended.filter(entry => entry.type === 'llm/retry')
    expect(scheduled.map(entry => entry.data.retry)).toEqual(
      Array.from({ length: 21 }, (_, index) => index + 1),
    )
    expect(new Set(scheduled.map(entry => entry.data.retryId)).size).toBe(1)
  })

  it('isolates counters across distinct sessions and distinct providers (including prototype keys)', async () => {
    const h = await makeHarness()
    const sessionB = makeSession('session-2')

    await h.retry({ provider: 'provider-a' })
    await h.retry({ provider: 'provider-a' })
    await h.retry({ provider: '__proto__' })

    await h.retry({ agent: { session: sessionB }, provider: 'provider-a' })
    await h.retry({ agent: { session: sessionB }, provider: 'provider-b' })

    const s1Scheduled = h.session.appended.filter(e => e.type === 'llm/retry')
    const s2Scheduled = sessionB.appended.filter(e => e.type === 'llm/retry')
    expect(s1Scheduled.map(e => [e.data.provider, e.data.retry])).toEqual([
      ['provider-a', 1],
      ['provider-a', 2],
      ['__proto__', 1],
    ])
    expect(s2Scheduled.map(e => [e.data.provider, e.data.retry])).toEqual([
      ['provider-a', 1],
      ['provider-b', 1],
    ])

    // Resetting session-1 on step/start does not reset session-2.
    h.sessionEvent({ type: 'step/start' }, h.session)
    await h.retry({ provider: 'provider-a' })
    await h.retry({ agent: { session: sessionB }, provider: 'provider-a' })
    expect(h.session.appended.filter(e => e.type === 'llm/retry').at(-1)?.data.retry).toBe(1)
    expect(sessionB.appended.filter(e => e.type === 'llm/retry').at(-1)?.data.retry).toBe(2)
  })

  it('restarts the series on step/end, turn/end, and session/disposed', async () => {
    const h = await makeHarness()
    await h.retry()
    h.sessionEvent({ type: 'step/end' })
    await h.retry()
    h.sessionEvent({ type: 'turn/end' })
    await h.retry()
    h.sessionDisposed()
    await h.retry()

    const scheduled = h.appended.filter(entry => entry.type === 'llm/retry')
    expect(scheduled.map(entry => entry.data.retry)).toEqual([1, 1, 1, 1])
    expect(new Set(scheduled.map(entry => entry.data.retryId)).size).toBe(4)
  })

  it('delegates immediately when maxRetries is 0', async () => {
    const h = await makeHarness({ config: { maxRetries: 0 } })
    await expect(h.retry()).resolves.toBeUndefined()
    expect(h.next).toHaveBeenCalledTimes(1)
    expect(h.appended).toHaveLength(0)
    expect(h.warn).toHaveBeenCalledTimes(1)
  })

  it('delegates once the configured budget is spent', async () => {
    const h = await makeHarness({ config: { maxRetries: 2 } })
    await h.retry()
    await h.retry()
    await expect(h.retry()).resolves.toBeUndefined()

    expect(h.next).toHaveBeenCalledTimes(1)
    expect(h.appended.filter(entry => entry.type === 'llm/retry')).toHaveLength(2)
    expect(h.warn).toHaveBeenCalledTimes(1)
  })

  it('delegates a failure code outside the provider policy', async () => {
    const h = await makeHarness()
    await expect(h.retry({ failure: { message: 'bad key', code: 'AUTH' } })).resolves.toBeUndefined()

    expect(h.next).toHaveBeenCalledTimes(1)
    expect(h.appended).toHaveLength(0)
    expect(h.waits).toHaveLength(0)
  })

  it('lets an explicit code list in the row override the provider policy', async () => {
    const h = await makeHarness({ config: { retryableCodes: ['AUTH'] } })
    await expect(h.retry({ failure: { message: 'bad key', code: 'AUTH' } })).resolves.toEqual({ kind: 'retry' })
    expect(h.next).not.toHaveBeenCalled()

    const h2 = await makeHarness({ config: { retryableCodes: ['AUTH'] } })
    await expect(h2.retry()).resolves.toBeUndefined()
    expect(h2.next).toHaveBeenCalledTimes(1)
  })

  it('accepts a provider Retry-After inside the schedule, ignores one above it', async () => {
    const short = await makeHarness()
    await short.retry({ failure: { message: 'slow down', code: 'RATE_LIMIT', providerRetryAfterMs: 12_000 } })
    expect(short.waits).toEqual([12_000])

    const long = await makeHarness()
    await long.retry({ failure: { message: 'slow down', code: 'RATE_LIMIT', providerRetryAfterMs: 90_000 } })
    expect(long.waits).toEqual([5_000])
  })

  it('abandons the retry when the turn aborts during the wait', async () => {
    let onEntered!: () => void
    const entered = new Promise<void>((resolve) => { onEntered = resolve })
    const h = await makeHarness({
      sleep: (_delayMs, signal) => {
        onEntered()
        return signal.aborted
          ? Promise.resolve(false)
          : new Promise<boolean>((resolve) => {
            signal.addEventListener('abort', () => resolve(false), { once: true })
          })
      },
    })
    const controller = new AbortController()
    const pending = h.retry({ signal: controller.signal })
    await entered
    controller.abort()

    await expect(pending).resolves.toBeUndefined()
    expect(h.appended.map(entry => entry.type)).toEqual(['llm/retry'])
  })

  it('re-checks fusedSignal.aborted after sleep resolves before appending llm/retry-started', async () => {
    const controller = new AbortController()
    const h = await makeHarness({
      sleep: async () => {
        controller.abort()
        return true
      },
    })
    await expect(h.retry({ signal: controller.signal })).resolves.toBeUndefined()
    expect(h.appended.map(entry => entry.type)).toEqual(['llm/retry'])
  })

  it('aborts in-flight waits, detaches listeners, and rejects late calls on disposal (HMR safety)', async () => {
    let capturedSignal: AbortSignal | undefined
    let onEntered!: () => void
    const entered = new Promise<void>((resolve) => { onEntered = resolve })
    const h = await makeHarness({
      sleep: (_delayMs, signal) => {
        capturedSignal = signal
        onEntered()
        return signal.aborted
          ? Promise.resolve(false)
          : new Promise<boolean>((resolve) => {
            signal.addEventListener('abort', () => resolve(false), { once: true })
          })
      },
    })

    const inflight = h.retry()
    await entered
    expect(capturedSignal?.aborted).toBe(false)

    await h.dispose()
    expect(capturedSignal?.aborted).toBe(true)
    await expect(inflight).resolves.toBeUndefined()
    expect(h.appended.map(e => e.type)).toEqual(['llm/retry'])
    expect(h.listeners.size).toBe(0)

    // A stale reference held by a waterfall after disposal returns undefined without acting.
    await expect(h.retry()).resolves.toBeUndefined()
    expect(h.appended).toHaveLength(1)
  })

  it('offers an always-mode route to the chain first', async () => {
    const h = await makeHarness()
    h.next.mockResolvedValueOnce({ kind: 'retry' } as never)
    await expect(h.retry({
      retryPolicy: { mode: 'always', initialDelayMs: 500, maxDelayMs: 10_000, jitterRatio: 0.1 },
    })).resolves.toEqual({ kind: 'retry' })

    expect(h.next).toHaveBeenCalledTimes(1)
    expect(h.appended).toHaveLength(0)
  })

  it('always-mode fallback enforces effectiveCodes and maxRetries without emitting invalid records', async () => {
    const alwaysPolicy = { mode: 'always', initialDelayMs: 500, maxDelayMs: 10_000, jitterRatio: 0.1 }
    const h = await makeHarness({ config: { maxRetries: 2 } })

    await expect(h.retry({
      retryPolicy: alwaysPolicy,
      failure: { message: 'unauthorized', code: 'AUTH' },
    })).resolves.toBeUndefined()
    expect(h.next).toHaveBeenCalledTimes(1)
    expect(h.appended).toHaveLength(0)

    await expect(h.retry({ retryPolicy: alwaysPolicy })).resolves.toEqual({ kind: 'retry' })
    await expect(h.retry({ retryPolicy: alwaysPolicy })).resolves.toEqual({ kind: 'retry' })
    await expect(h.retry({ retryPolicy: alwaysPolicy })).resolves.toBeUndefined()

    const records = h.appended.filter(e => e.type === 'llm/retry')
    expect(records).toHaveLength(2)
    expect(records.every(r => r.data.mode === 'normal' && (r.data.retry as number) <= (r.data.maxRetries as number))).toBe(true)
    expect(h.next).toHaveBeenCalledTimes(4)
  })

  it('always-mode fallback respects maxRetries: 0 and downstream errors', async () => {
    const alwaysPolicy = { mode: 'always', initialDelayMs: 500, maxDelayMs: 10_000, jitterRatio: 0.1 }
    const h = await makeHarness({ config: { maxRetries: 0 } })
    h.next.mockRejectedValueOnce(new Error('downstream boom'))

    await expect(h.retry({ retryPolicy: alwaysPolicy })).resolves.toBeUndefined()
    expect(h.warn).toHaveBeenCalledTimes(2)
    expect(h.appended).toHaveLength(0)
  })

  it('returns without acting when the turn is already aborted', async () => {
    const h = await makeHarness()
    const controller = new AbortController()
    controller.abort()
    await expect(h.retry({ signal: controller.signal })).resolves.toBeUndefined()
    expect(h.appended).toHaveLength(0)
    expect(h.next).not.toHaveBeenCalled()
  })
})
