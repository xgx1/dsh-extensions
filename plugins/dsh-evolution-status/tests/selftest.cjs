/* dsh-evolution-status 自检：collector 真实环境只读 smoke + 缺 home 容错 + 单卡片异常隔离 + HTTP + client bundle 契约。 */
const assert = require('node:assert')
const fs = require('node:fs')
const http = require('node:http')
const os = require('node:os')
const path = require('node:path')
const { pathToFileURL } = require('node:url')

const PLUGIN_DIR = path.resolve(__dirname, '..')

function httpRequest(urlStr, method = 'GET') {
  return new Promise((resolve, reject) => {
    const req = http.request(urlStr, { method }, (res) => {
      const chunks = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }))
    })
    req.on('error', reject)
    req.end()
  })
}

function waitListening(server, timeoutMs = 2000) {
  return new Promise((resolve, reject) => {
    const start = Date.now()
    const tick = () => {
      if (server.listening) return resolve()
      if (Date.now() - start > timeoutMs) return reject(new Error('server 未进入 listening'))
      setTimeout(tick, 10)
    }
    tick()
  })
}

async function testCollector() {
  const { collectStatus, parseCordisPatch, DEFAULT_PORT, TOOL_DEFS } = await import(pathToFileURL(path.join(PLUGIN_DIR, 'lib', 'collector.js')).href)
  assert.equal(DEFAULT_PORT, 10012)
  assert.equal(TOOL_DEFS.length, 8)

  // 1) 真实环境只读 smoke
  const live = collectStatus()
  assert.equal(live.ok, true)
  assert.equal(live.name, 'dsh-evolution-status')
  assert.ok(typeof live.at === 'number' && !Number.isNaN(Date.parse(live.generatedAt)))
  assert.equal(live.tools.length, 8)
  const expectedIds = ['skillopt', 'skilllens', 'evalopt', 'hermes-evolve', 'skillevaluator', 'skill-search', 'skills-vote', 'freehand']
  assert.deepEqual(live.tools.map((t) => t.id), expectedIds)
  const counts = { ok: 0, warn: 0, off: 0, error: 0 }
  for (const tool of live.tools) {
    assert.ok(['ok', 'warn', 'off', 'error'].includes(tool.status), tool.id + ' status: ' + tool.status)
    assert.ok(typeof tool.title === 'string' && tool.title.length > 0, tool.id + ' title')
    assert.ok(typeof tool.kind === 'string' && tool.kind.length > 0, tool.id + ' kind')
    assert.ok(Array.isArray(tool.facts), tool.id + ' facts array')
    assert.ok(tool.facts.length >= 3 && tool.facts.length <= 5, tool.id + ' facts 3-5, got ' + tool.facts.length)
    for (const f of tool.facts) {
      assert.ok(typeof f.label === 'string' && f.label.length > 0, tool.id + ' fact.label')
      assert.ok(typeof f.value === 'string' && f.value.length > 0, tool.id + ' fact.value')
    }
    assert.ok(Array.isArray(tool.sources), tool.id + ' sources array')
    counts[tool.status] += 1
  }
  assert.deepEqual(live.summary, { total: 8, ...counts })
  assert.equal(counts.ok + counts.warn + counts.off + counts.error, 8)
  assert.ok(counts.ok >= 6, '真实环境至少 6 张卡片 ok，实际 ' + JSON.stringify(counts))
  const roundtrip = JSON.parse(JSON.stringify(live))
  assert.equal(roundtrip.tools.length, 8)
  console.log('[collector live] ' + live.tools.map((t) => t.id + '=' + t.status).join(', '))
  for (const t of live.tools) console.log('  - ' + t.title + ' [' + t.status + '] ' + t.facts.map((f) => f.label + ': ' + f.value).join(' | '))

  // 2) 缺 home / 缺 profile 的容错：8 张卡片仍齐全且 JSON 可序列化
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-evolution-status-test-'))
  try {
    const empty = collectStatus({
      home: tmp,
      workspaceRoot: tmp,
      profilePatchPath: path.join(tmp, '.dsh', 'profiles', 'web', 'cordis.patch.toml'),
      env: { PATH: '' },
    })
    assert.equal(empty.tools.length, 8)
    assert.deepEqual(empty.tools.map((t) => t.status), Array(8).fill('off'))
    for (const t of empty.tools) assert.ok(t.facts.length >= 3 && t.facts.length <= 5, t.id + ' facts in empty env')
    assert.equal(JSON.parse(JSON.stringify(empty)).tools.length, 8)

    // 3) 单卡片异常隔离
    const isolated = collectStatus({
      home: tmp,
      workspaceRoot: tmp,
      profilePatchPath: path.join(tmp, '.dsh', 'profiles', 'web', 'cordis.patch.toml'),
      env: { PATH: '' },
      overrides: { skillopt: () => { throw new Error('boom-card') } },
    })
    const bad = isolated.tools.find((t) => t.id === 'skillopt')
    assert.equal(bad.status, 'error')
    assert.ok(bad.facts.some((f) => f.value.includes('boom-card')), 'error fact mentions thrown message')
    assert.equal(isolated.summary.error, 1)
    assert.equal(isolated.summary.off, 7)
    assert.equal(isolated.tools.filter((t) => t.status === 'off').length, 7)
    assert.equal(JSON.parse(JSON.stringify(isolated)).tools.length, 8)

    // 4) TOML 子集解析 + 敏感字段不泄露
    const sampleToml = [
      '[[entry]]',
      'id = "skillopt"',
      '[entry.config]',
      'pythonCmd = "/tmp/py"',
      'source = "dsh"',
      'timeoutMs = 1234',
      'enabled = true',
      'skillsDirs = ["~/.dsh/skills", "~/extra"]',
      '',
      '[[entry]]',
      '[[entry.insert]]',
      'id = "dsh-evalopt"',
      '[entry.insert.config]',
      'baseUrl = "http://127.0.0.1:10003/v1"',
      'apiKey = "SECRET-VALUE-TEST"',
      'maxConcurrency = 8',
      '',
      '[[entry]]',
      'id = "skill-search"',
      '[entry.config]',
      'mode = "auto"',
      'skillsDirs = ["~/.dsh/skills"]',
      ''
    ].join('\n')
    const parsed = parseCordisPatch(sampleToml)
    assert.equal(parsed.get('skillopt').config.pythonCmd, '/tmp/py')
    assert.equal(parsed.get('skillopt').config.timeoutMs, 1234)
    assert.equal(parsed.get('skillopt').config.enabled, true)
    assert.deepEqual(parsed.get('skillopt').config.skillsDirs, ['~/.dsh/skills', '~/extra'])
    assert.equal(parsed.get('dsh-evalopt').config.baseUrl, 'http://127.0.0.1:10003/v1')
    assert.equal(parsed.get('dsh-evalopt').config.maxConcurrency, 8)
    assert.equal(parsed.get('skill-search').config.mode, 'auto')
    const patchPath = path.join(tmp, 'cordis.patch.toml')
    fs.writeFileSync(patchPath, sampleToml)
    const withPatch = collectStatus({ home: tmp, workspaceRoot: tmp, profilePatchPath: patchPath, env: { PATH: '' } })
    const serialized = JSON.stringify(withPatch)
    assert.ok(!serialized.includes('SECRET-VALUE-TEST'), 'apiKey 明文不得出现在状态输出')
    assert.ok(serialized.includes('profile 已配置'), 'apiKey 仅显示已配置')
    assert.equal(withPatch.tools.find((t) => t.id === 'skillopt').facts.find((f) => f.label === '配置摘要').value.includes('source=dsh'), true)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
}

async function testHttp() {
  const { createStatusServer, startStatusServer, resolveConfig, DEFAULT_PORT } = await import(pathToFileURL(path.join(PLUGIN_DIR, 'lib', 'index.js')).href)
  const silent = { log() {}, error() {} }
  const fakePayload = { ok: true, name: 'dsh-evolution-status', at: 123, generatedAt: new Date(123).toISOString(), summary: { total: 0, ok: 0, warn: 0, off: 0, error: 0 }, tools: [] }

  // createStatusServer with stub collector
  const server = createStatusServer({ collect: () => fakePayload, logger: silent })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const base = 'http://127.0.0.1:' + server.address().port
  try {
    const r = await httpRequest(base + '/status')
    assert.equal(r.status, 200)
    assert.ok(String(r.headers['content-type']).includes('application/json'))
    assert.equal(r.headers['access-control-allow-origin'], '*')
    assert.equal(r.headers['cache-control'], 'no-store')
    assert.deepEqual(JSON.parse(r.body), fakePayload)
    const opt = await httpRequest(base + '/status', 'OPTIONS')
    assert.equal(opt.status, 204)
    assert.equal(opt.headers['access-control-allow-origin'], '*')
    const health = await httpRequest(base + '/health')
    assert.equal(health.status, 200)
    assert.equal(JSON.parse(health.body).ok, true)
    const nf = await httpRequest(base + '/nope')
    assert.equal(nf.status, 404)
    assert.equal(JSON.parse(nf.body).ok, false)
    const wrongMethod = await httpRequest(base + '/status', 'POST')
    assert.equal(wrongMethod.status, 405)
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }

  // collector 抛错时 /status 返回 500 JSON
  const errServer = createStatusServer({ collect: () => { throw new Error('collector boom') }, logger: silent })
  await new Promise((resolve) => errServer.listen(0, '127.0.0.1', resolve))
  try {
    const r = await httpRequest('http://127.0.0.1:' + errServer.address().port + '/status')
    assert.equal(r.status, 500)
    assert.equal(JSON.parse(r.body).ok, false)
    assert.ok(JSON.parse(r.body).error.includes('collector boom'))
  } finally {
    await new Promise((resolve) => errServer.close(resolve))
  }

  // resolveConfig：默认端口、显式端口、非法回退
  assert.equal(resolveConfig({}).port, DEFAULT_PORT)
  assert.equal(resolveConfig({ port: 10020 }).port, 10020)
  assert.equal(resolveConfig({ port: '10021' }).host, '127.0.0.1')
  assert.equal(resolveConfig({ port: 99999 }).port, DEFAULT_PORT)
  assert.equal(resolveConfig({ port: 'abc' }).port, DEFAULT_PORT)

  // 真实 startStatusServer：启动 → GET /status 200 JSON → 关闭
  const handle = startStatusServer({ port: 0, host: '127.0.0.1' }, { logger: silent })
  await waitListening(handle.server)
  const livePort = handle.server.address().port
  assert.ok(livePort > 0)
  try {
    const r = await httpRequest('http://127.0.0.1:' + livePort + '/status')
    assert.equal(r.status, 200)
    assert.equal(r.headers['access-control-allow-origin'], '*')
    const data = JSON.parse(r.body)
    assert.equal(data.ok, true)
    assert.equal(data.tools.length, 8)
    assert.ok(data.summary.total === 8)
  } finally {
    await handle.close()
    await waitListeningClosed(handle.server)
  }
  assert.equal(handle.server.listening, false)
}

function waitListeningClosed(server, timeoutMs = 2000) {
  return new Promise((resolve, reject) => {
    const start = Date.now()
    const tick = () => {
      if (!server.listening) return resolve()
      if (Date.now() - start > timeoutMs) return reject(new Error('server 未关闭'))
      setTimeout(tick, 10)
    }
    tick()
  })
}

function testClientBundle() {
  const fakeReact = {
    createElement: (type, props, ...kids) => ({ type, props, kids }),
    useState: (v) => [v, () => {}],
    useEffect: () => {},
    useCallback: (f) => f,
  }
  const appended = []
  const styleEl = { textContent: '', attrs: {}, setAttribute(k, v) { this.attrs[k] = v } }
  let removed = false
  global.document = {
    head: {
      querySelector: () => removed ? null : (appended[0] ? styleEl : null),
      appendChild: (el) => { appended.push(el) },
    },
    createElement: () => styleEl,
  }
  let loaded = null
  global.window = {
    __ModuleLoader__: { load: ({ id, factory }) => { loaded = { id, exports: factory((n) => (n === 'react' ? fakeReact : {})) } } },
  }
  delete require.cache[require.resolve('../lib/client.js')]
  require('../lib/client.js')
  assert.equal(loaded.id, 'dsh-evolution-status')
  assert.ok(Array.isArray(loaded.exports.inject) && loaded.exports.inject.includes('slots'))
  assert.equal(typeof loaded.exports.apply, 'function')
  const seen = []
  const ctx = {
    slots: {
      entries: () => [],
      inject: (_slot, fn) => fn(),
      register: (opts, render) => { seen.push({ opts, render }); return opts },
    },
  }
  loaded.exports.apply(ctx)
  assert.equal(seen.length, 2, 'registers two slots')
  assert.equal(seen[0].opts.name, 'main')
  assert.equal(seen[0].opts.key, 'evolution-status')
  assert.equal(seen[1].opts.name, 'sidebar.panellist')
  assert.equal(seen[1].opts.id, 'evolution-status')
  assert.equal(seen[1].opts.order, 16)
  assert.equal(seen[1].opts.label(), '自进化')
  assert.equal(appended.length, 1, 'injects one style tag')
  const css = appended[0].textContent
  assert.ok(css.includes('.es-root'))
  assert.ok(css.includes('container-type:inline-size'))
  assert.ok(css.includes('@container (max-width:760px)'))
  const withoutFallbacks = css.replace(/light-dark\(#[0-9a-f]{6},#[0-9a-f]{6}\)/gi, '')
  assert.ok(!/#[0-9a-f]{6}/i.test(withoutFallbacks), 'no raw hex colors outside token fallbacks')
  const tokenRefs = (css.match(/var\(--md-sys-color-[a-z-]+[,)]/g) || []).length
  assert.ok(tokenRefs >= 10, 'uses theme color roles, got ' + tokenRefs)
  assert.ok(!/transition|animation|backdrop-filter/.test(css), 'no motion or backdrop effects')

  const iconEl = seen[1].render({ size: 20 })
  assert.equal(typeof iconEl.type, 'function')
  const svg = iconEl.type(iconEl.props)
  assert.equal(svg.type, 'svg')
  assert.equal(svg.props.width, 20)

  const panelEl = seen[0].render()
  assert.equal(typeof panelEl.type, 'function')
  const tree = panelEl.type()
  assert.equal(tree.type, 'div')
  assert.equal(tree.props.className, 'es-root')
  const text = []
  const walk = (node) => {
    if (node == null) return
    if (typeof node === 'string' || typeof node === 'number') { text.push(String(node)); return }
    if (Array.isArray(node)) { node.forEach(walk); return }
    if (typeof node === 'object') {
      if (node.kids) walk(node.kids)
      else if (node.props && node.props.children) walk(node.props.children)
    }
  }
  walk(tree)
  assert.ok(text.join(' ').includes('自进化状态'), 'panel renders title')

  const src = fs.readFileSync(path.join(PLUGIN_DIR, 'lib', 'client.js'), 'utf8')
  assert.ok(src.includes('const POLL_MS = 10000'), 'poll interval 10s')
  assert.ok(src.includes('__DSH_EVOLUTION_STATUS_PORT__'), 'port override hook')
  assert.ok(src.includes("label: () => '自进化'"), 'sidebar label')
}

function testPackageContract() {
  const pkg = JSON.parse(fs.readFileSync(path.join(PLUGIN_DIR, 'package.json'), 'utf8'))
  assert.equal(pkg.name, 'dsh-evolution-status')
  assert.equal(pkg.type, 'module')
  assert.equal(pkg.main, './lib/index.js')
  assert.equal(pkg.exports['.'].default, './lib/index.js')
  assert.equal(pkg.exports['./client'].default, './lib/client.js')
  assert.equal(pkg.exports['./package.json'], './package.json')
  assert.equal(pkg.dsh.bundle.patch, './cordis.patch.yml')
  assert.equal(pkg.dsh.client.platform, 'web')
  assert.ok(pkg.dsh.client.inject.includes('@deepseek-ai/dsh-client-ui-sidebar'))
  assert.ok(pkg.peerDependencies && pkg.peerDependencies.react)
  const patch = fs.readFileSync(path.join(PLUGIN_DIR, 'cordis.patch.yml'), 'utf8')
  assert.ok(patch.includes('id: dsh-evolution-status'))
  assert.ok(patch.includes("name: 'dsh-evolution-status'"))
}

(async () => {
  await testCollector()
  await testHttp()
  testClientBundle()
  testPackageContract()
  console.log('SELFTEST OK: collector(8 cards) + missing-home + error-isolation + HTTP /status + client bundle + package contract')
})().catch((e) => {
  console.error('SELFTEST FAILED:', e && e.stack ? e.stack : e)
  process.exitCode = 1
})
