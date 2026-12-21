import { test } from 'node:test'
import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { readFileSync } from 'node:fs'

let loaded
globalThis.window = { __ModuleLoader__: { load(entry) { loaded = entry } } }
await import('../lib/client.js')
const clientExports = loaded.factory(() => { throw new Error('unexpected require') })

function makeObservable(initial) {
  let value = initial
  const listeners = new Set()
  return {
    getSnapshot: () => value,
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    set(next) {
      value = next
      for (const listener of [...listeners]) listener()
    },
    listenerCount: () => listeners.size,
  }
}

function makeCtx(current) {
  const disposers = []
  const ctx = {
    uiSession: { adapter: { current } },
    effect(fn) {
      const dispose = fn()
      if (typeof dispose === 'function') disposers.push(dispose)
      return () => { dispose?.() }
    },
  }
  return {
    ctx,
    dispose() { for (const dispose of disposers.splice(0)) dispose() },
  }
}

function stubFetch(handler) {
  const calls = []
  const original = globalThis.fetch
  globalThis.fetch = (url, init) => {
    const call = { url, init, body: init?.body === undefined ? undefined : JSON.parse(init.body) }
    calls.push(call)
    return handler === undefined ? Promise.resolve({ ok: true, status: 200 }) : handler(call, calls.length)
  }
  return { calls, restore() { globalThis.fetch = original } }
}

function reported(sessionId) {
  return { sessionId, title: null, focused: false }
}

async function waitFor(check, timeoutMs = 1000) {
  const start = Date.now()
  while (!check()) {
    if (Date.now() - start > timeoutMs) throw new Error('condition not met before timeout')
    await delay(5)
  }
}

test('module metadata', () => {
  assert.equal(loaded.id, 'dsh-voice-target')
  assert.equal(typeof loaded.factory, 'function')
  assert.deepEqual(clientExports.inject, ['uiSession'])
  assert.equal(typeof clientExports.apply, 'function')
})

test('client source has no import/export and registers through the module loader', () => {
  const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  assert.ok(source.includes("id: 'dsh-voice-target'"))
  assert.ok(!/^\s*(import|export)\s/m.test(source))
})

test('reports initial session, session switches, and absence', async () => {
  const current = makeObservable({ key: 'session-a' })
  const { ctx, dispose } = makeCtx(current)
  const fetchStub = stubFetch()
  try {
    clientExports.apply(ctx)
    await waitFor(() => fetchStub.calls.length >= 1)
    const first = fetchStub.calls[0]
    assert.equal(first.url, '/plugins/dsh-voice-target/target')
    assert.equal(first.init.method, 'POST')
    assert.equal(first.init.headers['content-type'], 'application/json')
    assert.equal(first.init.credentials, 'same-origin')
    assert.deepEqual(first.body, reported('session-a'))

    const before = fetchStub.calls.length
    current.set({ key: 'session-b' })
    await waitFor(() => fetchStub.calls.length > before)
    assert.deepEqual(fetchStub.calls.at(-1).body, reported('session-b'))

    const beforeAbsent = fetchStub.calls.length
    current.set({ key: undefined })
    await waitFor(() => fetchStub.calls.length > beforeAbsent)
    assert.deepEqual(fetchStub.calls.at(-1).body, reported(null))
  } finally {
    dispose()
    fetchStub.restore()
  }
})

test('sends heartbeats and stops after dispose', async () => {
  const current = makeObservable({ key: 'session-a' })
  const { ctx, dispose } = makeCtx(current)
  const fetchStub = stubFetch()
  try {
    clientExports.apply(ctx, { intervalMs: 20 })
    await waitFor(() => fetchStub.calls.length >= 3)
    dispose()
    await delay(10)
    const settled = fetchStub.calls.length
    await delay(80)
    assert.equal(fetchStub.calls.length, settled)
    assert.equal(current.listenerCount(), 0)
  } finally {
    dispose()
    fetchStub.restore()
  }
})

test('retries a failed report', async () => {
  const current = makeObservable({ key: 'session-a' })
  const { ctx, dispose } = makeCtx(current)
  const fetchStub = stubFetch((_call, index) => {
    if (index === 1) return Promise.reject(new Error('host restarting'))
    if (index === 2) return Promise.resolve({ ok: false, status: 503 })
    return Promise.resolve({ ok: true, status: 200 })
  })
  try {
    clientExports.apply(ctx, { intervalMs: 10000, retryIntervalMs: 15 })
    await waitFor(() => fetchStub.calls.length >= 3)
    const last = fetchStub.calls.at(-1)
    assert.equal(last.url, '/plugins/dsh-voice-target/target')
    assert.deepEqual(last.body, reported('session-a'))
  } finally {
    dispose()
    fetchStub.restore()
  }
})

test('keeps one report in flight and follows up with the latest session', async () => {
  const current = makeObservable({ key: 'session-a' })
  const { ctx, dispose } = makeCtx(current)
  let release
  const gate = new Promise(resolve => { release = resolve })
  const fetchStub = stubFetch(() => gate.then(() => ({ ok: true, status: 200 })))
  try {
    clientExports.apply(ctx, { intervalMs: 10000 })
    await waitFor(() => fetchStub.calls.length >= 1)
    current.set({ key: 'session-b' })
    current.set({ key: 'session-c' })
    await delay(10)
    assert.equal(fetchStub.calls.length, 1)
    release()
    await waitFor(() => fetchStub.calls.length >= 2)
    assert.deepEqual(fetchStub.calls.map(call => call.body), [
      reported('session-a'),
      reported('session-c'),
    ])
  } finally {
    release()
    dispose()
    fetchStub.restore()
  }
})

test('reports again when the tab becomes visible', async () => {
  const current = makeObservable({ key: 'session-a' })
  const { ctx, dispose } = makeCtx(current)
  const fetchStub = stubFetch()
  const listeners = new Map()
  const previousDocument = globalThis.document
  globalThis.document = {
    visibilityState: 'visible',
    addEventListener(type, listener) { listeners.set(type, listener) },
    removeEventListener(type, listener) { if (listeners.get(type) === listener) listeners.delete(type) },
  }
  try {
    clientExports.apply(ctx, { intervalMs: 10000 })
    await waitFor(() => fetchStub.calls.length >= 1)
    await delay(10)
    const before = fetchStub.calls.length
    assert.equal(typeof listeners.get('visibilitychange'), 'function')
    listeners.get('visibilitychange')()
    await waitFor(() => fetchStub.calls.length > before)
    dispose()
    assert.equal(listeners.has('visibilitychange'), false)
  } finally {
    dispose()
    if (previousDocument === undefined) delete globalThis.document
    else globalThis.document = previousDocument
    fetchStub.restore()
  }
})

test('ignores apply without a usable uiSession adapter', () => {
  assert.doesNotThrow(() => clientExports.apply({ effect() { throw new Error('must not run') } }))
  assert.doesNotThrow(() => clientExports.apply({ uiSession: {}, effect() { throw new Error('must not run') } }))
})

test('reports document title and focus changes', async () => {
  const current = makeObservable({ key: 'session-a' })
  const { ctx, dispose } = makeCtx(current)
  let focused = true
  const docListeners = new Map()
  const winListeners = new Map()
  const previousDocument = globalThis.document
  const previousWindow = globalThis.window
  globalThis.document = {
    title: 'Session A — DeepSeek Harness',
    visibilityState: 'visible',
    hasFocus: () => focused,
    addEventListener(type, listener) { docListeners.set(type, listener) },
    removeEventListener(type, listener) { if (docListeners.get(type) === listener) docListeners.delete(type) },
  }
  globalThis.window = {
    addEventListener(type, listener) { winListeners.set(type, listener) },
    removeEventListener(type, listener) { if (winListeners.get(type) === listener) winListeners.delete(type) },
  }
  const fetchStub = stubFetch()
  try {
    clientExports.apply(ctx, { intervalMs: 10000, watchIntervalMs: 15 })
    await waitFor(() => fetchStub.calls.length >= 1)
    assert.deepEqual(fetchStub.calls.at(-1).body, {
      sessionId: 'session-a',
      title: 'Session A — DeepSeek Harness',
      focused: true,
    })

    let before = fetchStub.calls.length
    globalThis.document.title = 'Session A renamed — DeepSeek Harness'
    await waitFor(() => fetchStub.calls.length > before)
    assert.equal(fetchStub.calls.at(-1).body.title, 'Session A renamed — DeepSeek Harness')

    before = fetchStub.calls.length
    focused = false
    assert.equal(typeof winListeners.get('blur'), 'function')
    winListeners.get('blur')()
    await waitFor(() => fetchStub.calls.length > before)
    assert.equal(fetchStub.calls.at(-1).body.focused, false)

    before = fetchStub.calls.length
    focused = true
    assert.equal(typeof winListeners.get('focus'), 'function')
    winListeners.get('focus')()
    await waitFor(() => fetchStub.calls.length > before)
    assert.equal(fetchStub.calls.at(-1).body.focused, true)

    dispose()
    assert.equal(winListeners.size, 0)
    assert.equal(docListeners.size, 0)
  } finally {
    dispose()
    if (previousDocument === undefined) delete globalThis.document
    else globalThis.document = previousDocument
    if (previousWindow === undefined) delete globalThis.window
    else globalThis.window = previousWindow
    fetchStub.restore()
  }
})
