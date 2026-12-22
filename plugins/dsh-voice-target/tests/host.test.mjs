import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import http from 'node:http'
import {
  apply,
  isLoopbackAddress,
  TARGET_PATH,
  SEND_PATH,
  MAX_TEXT_CHARS,
  MAX_REQUEST_ID_CHARS,
  MAX_SESSION_ID_CHARS,
  MAX_TITLE_CHARS,
} from '../lib/index.js'

const HOST = '127.0.0.1:10001'

function makeController(respond) {
  const calls = []
  return {
    calls,
    prompt(request, signal) {
      calls.push({ request, signal })
      return respond === undefined ? Promise.resolve({ accepted: true }) : respond(request, signal)
    },
  }
}

function makeCtx({ controller, withController = true } = {}) {
  const routes = new Map()
  const disposers = []
  const ctx = {
    logger: { warn() {}, error() {} },
    get(name) {
      if (name === 'webServer') {
        return {
          register(route) {
            routes.set(route.path, route)
            return () => { routes.delete(route.path) }
          },
        }
      }
      if (name === 'sessionController') return withController ? controller : undefined
      return undefined
    },
    effect(fn) {
      const dispose = fn()
      if (typeof dispose === 'function') disposers.push(dispose)
      return () => { dispose?.() }
    },
  }
  apply(ctx)
  return {
    routes,
    dispose() { for (const dispose of disposers.splice(0)) dispose() },
  }
}

function invoke(route, { method = 'GET', headers = {}, body, remoteAddress = '127.0.0.1' } = {}) {
  const chunks = body === undefined ? [] : [Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))]
  const req = Readable.from(chunks)
  req.method = method
  req.headers = { host: HOST, ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers }
  req.socket = { remoteAddress }
  let status
  let text = ''
  const outHeaders = {}
  const res = {
    headersSent: false,
    writableEnded: false,
    setHeader(name, value) { outHeaders[name.toLowerCase()] = value },
    writeHead(code, headers = {}) {
      status = code
      for (const [name, value] of Object.entries(headers)) outHeaders[name.toLowerCase()] = value
      this.headersSent = true
    },
    end(chunk) {
      if (chunk !== undefined) text += String(chunk)
      this.writableEnded = true
    },
  }
  return Promise.resolve(route.handler(req, res)).then(() => ({
    status,
    headers: outHeaders,
    text,
    json: text.length === 0 ? undefined : JSON.parse(text),
  }))
}

async function reportTarget(routes, sessionId, options = {}) {
  const body = options.body === undefined ? { sessionId } : options.body
  return invoke(routes.get(TARGET_PATH), { method: 'POST', body, ...options })
}

test('loopback address classification', () => {
  for (const address of ['127.0.0.1', '127.255.0.9', '::1', '::ffff:127.0.0.1']) {
    assert.equal(isLoopbackAddress(address), true, address)
  }
  for (const address of ['192.168.1.6', '10.0.0.1', '::', '::ffff:192.168.1.6', '127.0.0.256', '', undefined, null]) {
    assert.equal(isLoopbackAddress(address), false, String(address))
  }
})

test('registers exactly two exact anonymous routes', () => {
  const { routes, dispose } = makeCtx()
  assert.deepEqual([...routes.keys()].sort(), [TARGET_PATH, SEND_PATH].sort())
  for (const route of routes.values()) {
    assert.equal(route.kind, 'exact')
    assert.equal(route.auth, 'anonymous')
    assert.equal(typeof route.handler, 'function')
  }
  assert.equal(TARGET_PATH, '/plugins/dsh-voice-target/target')
  assert.equal(SEND_PATH, '/plugins/dsh-voice-target/send')
  dispose()
  assert.equal(routes.size, 0)
})

test('GET target returns null, POST target reports and clears it', async () => {
  const { routes, dispose } = makeCtx()
  const empty = await invoke(routes.get(TARGET_PATH))
  assert.equal(empty.status, 200)
  assert.deepEqual(empty.json, { ok: true, target: null })

  const reported = await reportTarget(routes, undefined, {
    body: { sessionId: 'session-main', title: 'Session Main — DeepSeek Harness', focused: true },
  })
  assert.equal(reported.status, 200)
  assert.equal(reported.json.ok, true)
  assert.equal(reported.json.target.sessionId, 'session-main')
  assert.equal(reported.json.target.title, 'Session Main — DeepSeek Harness')
  assert.equal(reported.json.target.focused, true)
  assert.equal(typeof reported.json.target.updatedAt, 'number')
  assert.equal(reported.headers['cache-control'], 'no-store')

  const read = await invoke(routes.get(TARGET_PATH))
  assert.deepEqual(read.json.target, reported.json.target)

  const cleared = await reportTarget(routes, null)
  assert.deepEqual(cleared.json, { ok: true, target: null })
  const readAgain = await invoke(routes.get(TARGET_PATH))
  assert.deepEqual(readAgain.json.target, null)

  const defaults = await reportTarget(routes, 'session-defaults')
  assert.deepEqual(defaults.json.target, {
    sessionId: 'session-defaults',
    title: null,
    focused: false,
    updatedAt: defaults.json.target.updatedAt,
  })
  dispose()
})

test('target POST validates the body', async () => {
  const { routes, dispose } = makeCtx()
  const route = routes.get(TARGET_PATH)
  const cases = [
    [{ body: 'not-json' }, 400, 'bad-request'],
    [{ body: [] }, 400, 'bad-request'],
    [{ body: '{}' }, 400, 'bad-request'],
    [{ body: { sessionId: 12 } }, 400, 'bad-request'],
    [{ body: { sessionId: '' } }, 400, 'bad-request'],
    [{ body: { sessionId: 'a\nb' } }, 400, 'bad-request'],
    [{ body: { sessionId: 'x'.repeat(MAX_SESSION_ID_CHARS + 1) } }, 400, 'bad-request'],
    [{ body: { sessionId: 'session-a', title: 42 } }, 400, 'bad-request'],
    [{ body: { sessionId: 'session-a', title: 'x'.repeat(MAX_TITLE_CHARS + 1) } }, 400, 'bad-request'],
    [{ body: { sessionId: 'session-a', focused: 'yes' } }, 400, 'bad-request'],
    [{ body: { sessionId: 'session-a' }, headers: { 'content-type': 'text/plain' } }, 415, 'unsupported-media-type'],
    [{ body: { sessionId: 'session-a', pad: 'x'.repeat(70 * 1024) } }, 413, 'payload-too-large'],
  ]
  for (const [options, status, code] of cases) {
    const reply = await invoke(route, { method: 'POST', ...options })
    assert.equal(reply.status, status, JSON.stringify(options))
    assert.equal(reply.json.ok, false)
    assert.equal(reply.json.error.code, code)
  }
  const noType = await invoke(route, { method: 'POST', body: '{}', headers: { 'content-type': 'text/plain' } })
  assert.equal(noType.status, 415)
  dispose()
})

test('rejects non-loopback, forwarded, and cross-origin requests', async () => {
  const { routes, dispose } = makeCtx()
  const target = routes.get(TARGET_PATH)
  const send = routes.get(SEND_PATH)

  const remote = await invoke(target, { remoteAddress: '192.168.1.20' })
  assert.equal(remote.status, 403)
  assert.equal(remote.json.error.code, 'forbidden')
  const remoteSend = await invoke(send, { method: 'POST', remoteAddress: '10.1.2.3', body: { requestId: 'r', text: 'hi' } })
  assert.equal(remoteSend.status, 403)

  const forwarded = await invoke(target, { headers: { 'x-forwarded-for': '127.0.0.1' } })
  assert.equal(forwarded.status, 403)
  const forwardedHost = await invoke(target, { headers: { 'x-forwarded-host': HOST } })
  assert.equal(forwardedHost.status, 403)
  const realIp = await invoke(target, { headers: { 'x-real-ip': '127.0.0.1' } })
  assert.equal(realIp.status, 403)
  const origin = await invoke(target, { headers: { origin: 'http://evil.example' } })
  assert.equal(origin.status, 403)
  const wrongPort = await invoke(target, { headers: { origin: 'http://127.0.0.1:9999' } })
  assert.equal(wrongPort.status, 403)
  const crossSite = await invoke(target, { headers: { 'sec-fetch-site': 'cross-site' } })
  assert.equal(crossSite.status, 403)

  const same = await invoke(target, { headers: { origin: 'http://' + HOST, 'sec-fetch-site': 'same-origin' } })
  assert.equal(same.status, 200)
  const loopbackV6 = await invoke(target, { remoteAddress: '::1' })
  assert.equal(loopbackV6.status, 200)
  dispose()
})

test('method guards return 405 with Allow', async () => {
  const { routes, dispose } = makeCtx()
  const put = await invoke(routes.get(TARGET_PATH), { method: 'PUT' })
  assert.equal(put.status, 405)
  assert.equal(put.headers.allow, 'GET, POST')
  assert.equal(put.json.error.code, 'method-not-allowed')
  const getSend = await invoke(routes.get(SEND_PATH))
  assert.equal(getSend.status, 405)
  assert.equal(getSend.headers.allow, 'POST')
  dispose()
})

test('send requires a target unless sessionId is given, and forwards mode=queue prompt', async () => {
  const controller = makeController()
  const { routes, dispose } = makeCtx({ controller })
  const send = routes.get(SEND_PATH)

  const noTarget = await invoke(send, { method: 'POST', body: { requestId: 'r-1', text: 'hi' } })
  assert.equal(noTarget.status, 409)
  assert.equal(noTarget.json.error.code, 'no-target')

  await reportTarget(routes, 'session-main')
  const reply = await invoke(send, {
    method: 'POST',
    body: { requestId: 'req-1', text: '你好，语音输入' },
  })
  assert.equal(reply.status, 200)
  assert.deepEqual(reply.json, { ok: true, accepted: true, sessionId: 'session-main', requestId: 'req-1' })
  assert.equal(controller.calls.length, 1)
  assert.deepEqual(controller.calls[0].request, {
    requestId: 'req-1',
    sessionId: 'session-main',
    mode: 'queue',
    content: [{ type: 'text', text: '你好，语音输入' }],
  })
  assert.ok(controller.calls[0].signal instanceof AbortSignal)
  assert.equal(controller.calls[0].signal.aborted, false)
  dispose()
})

test('explicit sessionId wins after the reported target changed or disappeared', async () => {
  const controller = makeController()
  const { routes, dispose } = makeCtx({ controller })
  await reportTarget(routes, 'session-main')
  const send = routes.get(SEND_PATH)
  const switched = await invoke(send, { method: 'POST', body: { requestId: 'req-1', text: 'hi', sessionId: 'session-other' } })
  assert.equal(switched.status, 200)
  assert.equal(switched.json.sessionId, 'session-other')
  assert.equal(controller.calls.length, 1)
  assert.equal(controller.calls[0].request.sessionId, 'session-other')

  await reportTarget(routes, null)
  const afterClear = await invoke(send, { method: 'POST', body: { requestId: 'req-1', text: 'hi', sessionId: 'session-main' } })
  assert.equal(afterClear.status, 200)
  assert.equal(afterClear.json.sessionId, 'session-main')
  assert.equal(controller.calls.length, 2)
  dispose()
})

test('send validates request fields', async () => {
  const controller = makeController()
  const { routes, dispose } = makeCtx({ controller })
  await reportTarget(routes, 'session-main')
  const send = routes.get(SEND_PATH)
  const cases = [
    { text: 'hi' },
    { requestId: '', text: 'hi' },
    { requestId: 'x'.repeat(MAX_REQUEST_ID_CHARS + 1), text: 'hi' },
    { requestId: 'a\nb', text: 'hi' },
    { requestId: 'r' },
    { requestId: 'r', text: 42 },
    { requestId: 'r', text: '   ' },
    { requestId: 'r', text: 'x'.repeat(MAX_TEXT_CHARS + 1) },
    { requestId: 'r', text: 'hi', sessionId: 7 },
    { requestId: 'r', text: 'hi', sessionId: '' },
  ]
  for (const body of cases) {
    const reply = await invoke(send, { method: 'POST', body })
    assert.equal(reply.status, 400, JSON.stringify(body))
    assert.equal(reply.json.error.code, 'bad-request')
  }
  assert.equal(controller.calls.length, 0)
  dispose()
})

test('same requestId calls DSH prompt again so DSH owns durable dedup', async () => {
  const controller = makeController()
  const { routes, dispose } = makeCtx({ controller })
  await reportTarget(routes, 'session-main')
  const send = routes.get(SEND_PATH)
  const body = { requestId: 'req-dup', text: 'hi' }
  const first = await invoke(send, { method: 'POST', body })
  const second = await invoke(send, { method: 'POST', body })
  assert.equal(first.status, 200)
  assert.equal(second.status, 200)
  assert.equal(controller.calls.length, 2)
  assert.equal(controller.calls[1].request.requestId, 'req-dup')
  dispose()
})

test('concurrent duplicate requestId coalesces into one prompt', async () => {
  let release
  const gate = new Promise(resolve => { release = resolve })
  const controller = makeController(() => gate.then(() => ({ accepted: true })))
  const { routes, dispose } = makeCtx({ controller })
  await reportTarget(routes, 'session-main')
  const send = routes.get(SEND_PATH)
  const body = { requestId: 'req-coalesce', text: 'hi' }
  const first = invoke(send, { method: 'POST', body })
  const second = invoke(send, { method: 'POST', body })
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(controller.calls.length, 1)
  release()
  const [a, b] = await Promise.all([first, second])
  assert.equal(a.status, 200)
  assert.equal(b.status, 200)
  assert.equal(controller.calls.length, 1)
  dispose()
})

test('maps SessionController prompt failures onto HTTP statuses', async () => {
  const cases = [
    [Object.assign(new Error('missing'), { code: 'session/not-found' }), 404, 'session-not-found'],
    [Object.assign(new Error('subagent missing'), { code: 'subagent/not-found' }), 404, 'session-not-found'],
    [Object.assign(new Error('busy'), { code: 'session/agent-busy' }), 409, 'session-busy'],
    [Object.assign(new Error('writer held'), { code: 'session/writer-held' }), 409, 'session-writer-held'],
    [Object.assign(new Error('no model'), { code: 'session/model-unavailable' }), 409, 'model-unavailable'],
    [Object.assign(new Error('migrate'), { code: 'session/migration-required' }), 409, 'migration-required'],
    [Object.assign(new Error('bad'), { code: 'gateway/bad-request' }), 400, 'bad-request'],
    [Object.assign(new Error('bad attachment'), { code: 'session/attachment-invalid' }), 400, 'attachment-invalid'],
    [Object.assign(new Error('slow'), { name: 'TimeoutError' }), 504, 'prompt-timeout'],
    [new Error('boom'), 502, 'prompt-failed'],
  ]
  for (const [error, status, code] of cases) {
    const controller = makeController(() => Promise.reject(error))
    const { routes, dispose } = makeCtx({ controller })
    await reportTarget(routes, 'session-main')
    const reply = await invoke(routes.get(SEND_PATH), { method: 'POST', body: { requestId: 'req-err', text: 'hi' } })
    assert.equal(reply.status, status, code)
    assert.equal(reply.json.ok, false)
    assert.equal(reply.json.error.code, code)
    if (error.code !== undefined) assert.equal(reply.json.error.upstreamCode, error.code)
    dispose()
  }
})

test('returns 503 when sessionController is unavailable', async () => {
  const { routes, dispose } = makeCtx({ withController: false })
  await reportTarget(routes, 'session-main')
  const reply = await invoke(routes.get(SEND_PATH), { method: 'POST', body: { requestId: 'r', text: 'hi' } })
  assert.equal(reply.status, 503)
  assert.equal(reply.json.error.code, 'unavailable')
  dispose()
})

test('apply is a no-op without webServer', () => {
  apply({ logger: { warn() {} }, get() { return undefined }, effect() { throw new Error('effect must not run') } })
})

test('serves raw HTTP requests through a real http.Server', async () => {
  const controller = makeController()
  const { routes, dispose } = makeCtx({ controller })
  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url, 'http://127.0.0.1').pathname
    const route = routes.get(pathname)
    if (route === undefined) {
      res.writeHead(404)
      res.end()
      return
    }
    void route.handler(req, res)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  const base = `http://127.0.0.1:${port}`
  try {
    const empty = await fetch(`${base}${TARGET_PATH}`)
    assert.equal(empty.status, 200)
    assert.deepEqual(await empty.json(), { ok: true, target: null })

    const report = await fetch(`${base}${TARGET_PATH}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: 'session-real' }),
    })
    assert.equal(report.status, 200)
    assert.equal((await report.json()).target.sessionId, 'session-real')

    const sendRes = await fetch(`${base}${SEND_PATH}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: base },
      body: JSON.stringify({ requestId: 'req-real', text: '真实 HTTP' }),
    })
    assert.equal(sendRes.status, 200)
    assert.deepEqual(await sendRes.json(), { ok: true, accepted: true, sessionId: 'session-real', requestId: 'req-real' })
    assert.equal(controller.calls.length, 1)
    assert.deepEqual(controller.calls[0].request.content, [{ type: 'text', text: '真实 HTTP' }])

    const cross = await fetch(`${base}${TARGET_PATH}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'http://evil.example' },
      body: JSON.stringify({ sessionId: 'x' }),
    })
    assert.equal(cross.status, 403)

    const badCt = await fetch(`${base}${SEND_PATH}`, {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: 'hi',
    })
    assert.equal(badCt.status, 415)
  } finally {
    await new Promise(resolve => server.close(resolve))
    dispose()
  }
})
