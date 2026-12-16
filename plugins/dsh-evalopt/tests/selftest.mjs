// dsh-evalopt 自检：工具注册、schema 形状、脚本 --help、evalopt_score 离线假端点端到端、
// evalopt_trim 成功路径、各工具错路径、超时/取消/参数校验/配置校验。全程不联网。
// 运行：node tests/selftest.mjs
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import fs from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { apply } from '../index.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PLUGIN = path.resolve(HERE, '..')
const REPO = path.resolve(PLUGIN, '../../../repos/skill-evolution/EvalOpt')
const VENV_PYTHON = path.join(os.homedir(), '.dsh', 'venvs', 'evalopt', 'bin', 'python')
const PYTHON = existsSync(VENV_PYTHON) ? VENV_PYTHON : 'python3'

const work = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-evalopt-selftest-'))
let server = null
try {
  const write = async (relative, content) => {
    const target = path.join(work, relative)
    await fs.mkdir(path.dirname(target), { recursive: true })
    await fs.writeFile(target, content)
  }

  // 0. 最小纯文本 seed spec（不需要图片）；不使用 g_ 前缀 group（那是 trim 认定的演化新增组）
  const seedSpec = {
    name: 'selftest_seed',
    sheet: {
      purpose: 'selftest task sheet',
      fields: { category: { definition: 'kind of request', values: ['summary', 'answer'] } },
    },
    groups: [{
      name: 'base',
      fields: {
        completeness: { definition: '0 incomplete .. 2 complete', values: ['0', '1', '2'], ordered: true, direction: 'up' },
        clarity: { definition: 'clarity level', values: ['low', 'high'], ordered: false },
      },
    }],
    program: {
      rules: [
        { field: 'completeness', utilities: { '0': -1.0, '1': 0.0, '2': 1.0 }, when: null },
        { field: 'clarity', utilities: { low: -0.5, high: 0.5 }, when: null },
      ],
    },
  }
  await write('seed.json', JSON.stringify(seedSpec, null, 1))

  // 1. 本地假 OpenAI 兼容端点：按请求里的 strict JSON schema 返回合法 JSON
  let requests = 0
  let lastHeaders = null
  let lastBody = null
  server = http.createServer((req, res) => {
    let raw = ''
    req.on('data', chunk => { raw += chunk })
    req.on('end', () => {
      requests += 1
      lastHeaders = req.headers
      try {
        const body = JSON.parse(raw)
        lastBody = body
        const schema = body.response_format && body.response_format.json_schema
          ? body.response_format.json_schema.schema : {}
        const props = schema.properties || {}
        const userText = JSON.stringify((body.messages && body.messages[1] && body.messages[1].content) || '')
        const out = {}
        for (const [key, def] of Object.entries(props)) {
          if (def.type === 'array') out[key] = []
          else if (Array.isArray(def.enum)) {
            if (key === 'completeness') out[key] = userText.includes('SELFTEST_WEAK') ? '1' : '2'
            else if (key === 'clarity') out[key] = 'high'
            else out[key] = def.enum[0]
          } else out[key] = ''
        }
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(out) } }] }))
      } catch (error) {
        res.writeHead(500, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: String(error) }))
      }
    })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  process.env.EVALOPT_BASE_URL = 'http://127.0.0.1:' + port + '/v1'
  process.env.EVALOPT_API_KEY = 'selftest-key'
  process.env.EVALOPT_MODEL = 'selftest-model'

  // 2. 装载插件：注册 7 个工具，输出 schema 都是对象根 + render
  const registered = new Map()
  let workCwd = work
  const ctx = {
    logger: { warn: message => { throw new Error('unexpected warning: ' + message) } },
    tools: { register: definition => { registered.set(definition.name, definition) } },
    workingDirectory: { ensure: async () => workCwd },
  }
  await apply(ctx, {})
  assert.deepEqual([...registered.keys()].sort(), [
    'evalopt_evaluate',
    'evalopt_evolve',
    'evalopt_mine_ingest',
    'evalopt_mine_select',
    'evalopt_refine',
    'evalopt_score',
    'evalopt_trim',
  ])
  for (const definition of registered.values()) {
    assert.equal(definition.output.schema.type, 'object')
    assert.equal(typeof definition.output.render, 'function')
    assert.equal(definition.parameters.type, 'object')
  }

  const tool = name => registered.get(name)
  const call = async (name, args, signal = new AbortController().signal) => tool(name).execute(args, { agent: {}, signal })

  // 3. 脚本 --help 离线可运行（同时验证 venv 依赖 requests/numpy/pillow 与 CLI 参数兼容）
  assert.ok(existsSync(path.join(REPO, 'evalopt', 'evaluator.py')), 'EvalOpt repo missing: ' + REPO)
  const helpChecks = [
    [path.join(PLUGIN, 'scripts', 'score.py'), '--repo'],
    [path.join(REPO, 'scripts', 'evolve.py'), '--discover'],
    [path.join(REPO, 'scripts', 'evaluate.py'), '--evaluator'],
    [path.join(REPO, 'scripts', 'mine.py'), 'ingest'],
    [path.join(REPO, 'scripts', 'refine.py'), '--inputs'],
    [path.join(REPO, 'scripts', 'trim.py'), '--evaluator'],
  ]
  for (const [script, needle] of helpChecks) {
    const help = spawnSync(PYTHON, [script, '--help'], { encoding: 'utf8', timeout: 60_000, env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' } })
    assert.equal(help.status, 0, script + ' --help failed: ' + help.stderr)
    assert.ok((help.stdout + help.stderr).includes(needle), script + ' --help missing ' + needle)
  }

  // 4. evalopt_score：假端点端到端（sheet + observe 两次调用、分数、critique、缓存）
  const scored = await call('evalopt_score', {
    spec: 'seed.json',
    task: 'Write a short summary',
    candidate: { content: 'A complete answer.' },
    cacheDir: 'cache',
  })
  assert.equal(scored.ok, true, scored.text)
  assert.equal(scored.exitCode, 0)
  assert.equal(scored.spec, path.join(work, 'seed.json'))
  assert.equal(scored.score, 1.5)
  assert.deepEqual(scored.sheet, { category: 'summary' })
  assert.deepEqual(scored.observations, { completeness: '2', clarity: 'high' })
  assert.deepEqual(scored.critique, [])
  assert.match(scored.critiqueText, /No weakness found/)
  assert.match(scored.report, /completeness/)
  assert.equal(requests, 2)
  assert.equal(lastHeaders.authorization, 'Bearer selftest-key')
  assert.equal(lastBody.model, 'selftest-model')
  assert.equal(JSON.stringify(lastBody.response_format.json_schema.strict), 'true')
  assert.equal(tool('evalopt_score').output.render({}, scored)[0].type, 'text')

  const cached = await call('evalopt_score', {
    spec: 'seed.json',
    task: 'Write a short summary',
    candidate: { content: 'A complete answer.' },
    cacheDir: 'cache',
  })
  assert.equal(cached.ok, true, cached.text)
  assert.equal(cached.score, 1.5)
  assert.equal(requests, 2, 'identical second call should hit the cache')

  const weak = await call('evalopt_score', {
    spec: 'seed.json',
    task: 'Write a short summary',
    candidate: { content: 'SELFTEST_WEAK draft' },
    cacheDir: 'cache',
  })
  assert.equal(weak.ok, true, weak.text)
  assert.equal(weak.score, 0.5)
  assert.equal(weak.critique.length, 1)
  assert.equal(weak.critique[0].field, 'completeness')
  assert.equal(weak.critique[0].observed, '1')
  assert.equal(weak.critique[0].best, '2')
  assert.equal(weak.critique[0].cost, 1)
  assert.match(weak.critiqueText, /this output: 1; best: 2/)
  assert.equal(requests, 3, 'only the new observation should call the model')

  // 5. evalopt_trim 成功路径（纯本地，不调用模型；相对路径按会话工作目录解析）
  const trimmed = await call('evalopt_trim', { evaluator: 'seed.json', out: 'trimmed.json' })
  assert.equal(trimmed.ok, true, trimmed.text)
  assert.equal(trimmed.evaluator, path.join(work, 'seed.json'))
  assert.equal(trimmed.out, path.join(work, 'trimmed.json'))
  assert.match(trimmed.stdout, /groups/)
  const trimmedSpec = JSON.parse(await fs.readFile(trimmed.out, 'utf8'))
  assert.equal(trimmedSpec.name, 'selftest_seed')
  assert.equal(trimmedSpec.groups.length, 1)

  // 6. 错路径：每个工具都应该返回 ok:false + 可读退出码/stderr，而不是静默成功
  const badScore = await call('evalopt_score', { spec: 'no-such-seed.json', task: 't', candidate: { content: 'x' } })
  assert.equal(badScore.ok, false)
  assert.equal(badScore.exitCode, 2)
  assert.equal(badScore.score, null)
  assert.match(badScore.stderr, /spec 文件不存在/)

  const badEvolve = await call('evalopt_evolve', { seed: 'seed.json', pairs: 'no-such-pairs.jsonl', out: 'run1' })
  assert.equal(badEvolve.ok, false)
  assert.equal(badEvolve.timedOut, false)
  assert.equal(badEvolve.finalExists, false)
  assert.equal(badEvolve.finalPath, path.join(work, 'run1', 'final.json'))
  assert.ok(badEvolve.stderr.length > 0)

  const badEvaluate = await call('evalopt_evaluate', { evaluators: ['seed.json'], pairs: 'no-such-pairs.jsonl', cache: 'eval-cache' })
  assert.equal(badEvaluate.ok, false)
  assert.equal(badEvaluate.evaluators[0], path.join(work, 'seed.json'))

  const badSelect = await call('evalopt_mine_select', { config: 'no-such-config.json', out: 'mine' })
  assert.equal(badSelect.ok, false)
  assert.equal(badSelect.questionsPath, path.join(work, 'mine', 'annotation', 'questions.jsonl'))

  const badIngest = await call('evalopt_mine_ingest', { out: 'no-such-mine', answers: 'no-such-answers.jsonl' })
  assert.equal(badIngest.ok, false)
  assert.equal(badIngest.pairsPath, path.join(work, 'no-such-mine', 'pairs.jsonl'))

  const badRefine = await call('evalopt_refine', { inputs: 'no-such-inputs.jsonl', out: 'revised.jsonl', cache: 'refine-cache' })
  assert.equal(badRefine.ok, false)
  assert.equal(badRefine.out, path.join(work, 'revised.jsonl'))

  const badTrim = await call('evalopt_trim', { evaluator: 'no-such-evaluator.json', out: 'trimmed2.json' })
  assert.equal(badTrim.ok, false)
  assert.match(badTrim.text, /失败：退出码/)

  // 7. 超时：per-call timeoutMs 覆盖，1ms 必杀 python 子进程
  const timedOut = await call('evalopt_trim', { evaluator: 'seed.json', out: 'timeout.json', timeoutMs: 1 })
  assert.equal(timedOut.ok, false)
  assert.equal(timedOut.timedOut, true)
  assert.match(timedOut.text, /超时/)

  // 8. 参数校验：错误信息可读
  await assert.rejects(() => call('evalopt_score', { task: 't', candidate: { content: 'x' } }), /参数 spec 必须是非空字符串/)
  await assert.rejects(() => call('evalopt_score', { spec: 'seed.json', task: 't', candidate: 'x' }), /candidate 必须是对象/)
  await assert.rejects(() => call('evalopt_score', { spec: 'seed.json', task: 't', candidate: {} }), /candidate 至少要给/)
  await assert.rejects(() => call('evalopt_score', { spec: 'seed.json', task: 't', candidate: { content: 'x' }, top: 0 }), /top 必须是正整数/)
  await assert.rejects(() => call('evalopt_evaluate', { evaluators: [], pairs: 'p', cache: 'c' }), /evaluators 必须是非空字符串数组/)
  await assert.rejects(() => call('evalopt_evolve', { seed: 's', pairs: 'p', out: 'o', fit: 0 }), /fit 必须是正整数/)
  await assert.rejects(() => call('evalopt_refine', { inputs: 'i', out: 'o', cache: 'c', sameLength: 'yes' }), /sameLength 必须是布尔值/)
  await assert.rejects(() => call('evalopt_trim', { evaluator: 'e', out: 'o', timeoutMs: 0 }), /timeoutMs 必须是正整数/)

  // 9. exec.signal 取消 → AbortError
  const controller = new AbortController()
  const pending = call('evalopt_trim', { evaluator: 'seed.json', out: 'abort.json' }, controller.signal)
  controller.abort()
  await assert.rejects(() => pending, error => error.name === 'AbortError')

  // 10. 配置校验：非法字段在装载期就抛
  const brokenCtx = { ...ctx, tools: { register: () => {} } }
  await assert.rejects(() => apply(brokenCtx, { timeoutMs: -1 }), /timeoutMs 必须是正数/)
  await assert.rejects(() => apply(brokenCtx, { timeoutMs: 2000, maxTimeoutMs: 1000 }), /maxTimeoutMs 不能小于/)
  await assert.rejects(() => apply(brokenCtx, { python: '' }), /python 必须是非空字符串/)
  await assert.rejects(() => apply(brokenCtx, { baseUrl: 42 }), /baseUrl 必须是非空字符串/)
  await assert.rejects(() => apply(brokenCtx, { maxConcurrency: 0 }), /maxConcurrency 必须是正整数/)
} finally {
  if (server !== null) await new Promise(resolve => server.close(resolve))
  await fs.rm(work, { recursive: true, force: true })
}

console.log('dsh-evalopt selftest 通过：7 个工具 + 假端点 score + trim + 错路径/超时/取消/参数校验')
