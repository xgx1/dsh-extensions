import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { createJobActivitySource, parseBusy } from '../src/client/jobActivity.ts'

const sid = (value: string): SessionId => value as SessionId

function reply(payload: unknown, ok = true): Response {
  return {
    ok,
    json: () => Promise.resolve(payload),
  } as unknown as Response
}

afterEach(() => {
  vi.useRealTimers()
})

describe('parseBusy', () => {
  it('accepts a sessions array and rejects malformed payloads', () => {
    expect([...(parseBusy({ sessions: ['a', 'b'] }) ?? [])]).toEqual([sid('a'), sid('b')])
    expect(parseBusy({ sessions: [1] })).toBeUndefined()
    expect(parseBusy({})).toBeUndefined()
    expect(parseBusy(null)).toBeUndefined()
  })
})

describe('createJobActivitySource', () => {
  it('notifies subscribers when the busy set changes and keeps the old set on errors', async () => {
    vi.useFakeTimers()
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(reply({ sessions: ['s1'] }))
      .mockResolvedValueOnce(reply({ sessions: ['s1', 's2'] }))
      .mockRejectedValueOnce(new Error('offline'))
    const source = createJobActivitySource(1000, fetchMock as unknown as typeof fetch)
    const listener = vi.fn()
    const off = source.subscribe(listener)
    await vi.advanceTimersByTimeAsync(0)
    expect(source.getSnapshot().has(sid('s1'))).toBe(true)
    expect(listener).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1000)
    expect(source.getSnapshot().has(sid('s2'))).toBe(true)
    expect(listener).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(1000)
    expect(source.getSnapshot().has(sid('s2'))).toBe(true)
    expect(listener).toHaveBeenCalledTimes(2)
    off()
  })

  it('polls only while subscribed', async () => {
    vi.useFakeTimers()
    const fetchMock = vi.fn().mockResolvedValue(reply({ sessions: [] }))
    const source = createJobActivitySource(1000, fetchMock as unknown as typeof fetch)
    const off = source.subscribe(() => {})
    await vi.advanceTimersByTimeAsync(0)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1000)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    off()
    await vi.advanceTimersByTimeAsync(5000)
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })
})
