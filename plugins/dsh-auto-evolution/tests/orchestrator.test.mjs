// 端到端离线测试：本地假 LLM 服务 + 临时 HOME + 夹具记忆/绘图，验证归档、10 并发、技能与提案、日报。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import { spawnSync, spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { collectObservatory } from '../lib/observatory.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const cli = path.join(here, '..', 'orchestrator', 'cli.mjs')

function localDateStr(d) { const p = (n) => String(n).padStart(2, '0'); return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) }

// 异步子进程：不能 spawnSync（会阻塞本进程里的假 LLM 服务事件循环）。
function runCli(args, env, timeout = 90000) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cli, ...args], { env })
    let stdout = '', stderr = ''
    child.stdout.on('data', (d) => { stdout += d })
    child.stderr.on('data', (d) => { stderr += d })
    const timer = setTimeout(() => { try { child.kill('SIGKILL') } catch {} ; reject(new Error('cli timeout: ' + stdout.slice(-500))) }, timeout)
    child.on('close', (code) => { clearTimeout(timer); resolve({ status: code, stdout, stderr }) })
    child.on('error', (e) => { clearTimeout(timer); reject(e) })
  })
}

function startFakeLlm() {
  const counters = { memory: { calls: 0, inFlight: 0, maxInFlight: 0 }, drawing: { calls: 0, inFlight: 0, maxInFlight: 0 } }
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', (c) => { body += c })
    req.on('end', () => {
      let payload
      try { payload = JSON.parse(body) } catch { res.writeHead(400); res.end('bad json'); return }
      const msgs = payload.messages || []
      const sys = String(msgs[0]?.content || '')
      const user = String(msgs[1]?.content || '')
      let content
      let kind = null
      if (sys.includes('记忆线')) {
        kind = 'memory'
        const m = /记忆文件: (.*)/.exec(user)
        const rel = m ? m[1].trim() : ''
        const isEvent = rel.includes('/events/')
        const isPeer = rel.startsWith('peer/')
        const base = path.basename(rel, '.md')
        const body = '## 适用场景\n' + rel + ' 中沉淀的规则。\n\n## 步骤\n1. 按规则执行并核对。\n\n## 检查清单\n- 已核对来源 ' + base
        content = JSON.stringify(isEvent
          ? { memory_type: 'event', is_skill_material: false, reason: '事件流水', scope: 'none', project: null, skill: null }
          : { memory_type: 'rule', is_skill_material: true, reason: '可复用规则', scope: isPeer ? 'project' : 'generic', project: isPeer ? 'ps-tool' : null, skill: { name: isPeer ? 'auto-peer-rule' : 'auto-' + base, description: '自动生成的技能 ' + base, body } })
      } else if (sys.includes('绘图线')) {
        kind = 'drawing'
        const m = /分析视角 #([a-z-]+)/.exec(user)
        const aspect = m ? m[1] : 'unknown'
        content = JSON.stringify({
          summary: '视角 ' + aspect + ' 总结',
          observations: ['观察 ' + aspect],
          skill_candidates: ['skills', 'prompt'].includes(aspect) ? [{ name: 'draw-' + aspect, description: '绘图线技能 ' + aspect, scope: 'generic', project: null, body: '## 适用场景\n绘图 ' + aspect + ' 视角沉淀。\n\n## 步骤\n1. 按 ' + aspect + ' 步骤执行。\n\n## 检查清单\n- 核对 ' + aspect }] : [],
          toolchain_ideas: aspect === 'pstool' ? [{ name: 'ps2-review', summary: '批量复盘工具提案', proposal_markdown: '## 提案\n在 pstool 增加 asset review 子命令（Rust），读取 images.json 输出复盘表。' }] : [],
          dsh_bugs: aspect === 'dsh-bugs' ? [{ title: '绘图工具报错无上下文', symptom: '失败时只有 exit code', evidence: '绘图线观察', suggested_fix: '在 pstool 输出结构化错误并写日志' }] : [],
          other_issues: aspect === 'quality' ? ['缺少统一质量评分标准'] : [],
        })
      } else { content = '{}' }
      const c = counters[kind] || counters.memory
      if (kind) { c.calls += 1; c.inFlight += 1; c.maxInFlight = Math.max(c.maxInFlight, c.inFlight) }
      setTimeout(() => {
        if (kind) c.inFlight -= 1
        const out = JSON.stringify({ id: 'fake', object: 'chat.completion', model: 'fake', choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }], usage: { prompt_tokens: 100, completion_tokens: 50 } })
        res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(out)
      }, 300)
    })
  })
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port, counters })))
}

function setupFixture() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-auto-evo-test-'))
  const home = path.join(tmp, 'home'); const stateDir = path.join(tmp, 'state'); const drawDir = path.join(tmp, 'drawings')
  const memBase = path.join(home, '.openviking', 'data', 'viking', 'default', 'user', 'default')
  fs.mkdirSync(path.join(memBase, 'memories', 'preferences'), { recursive: true })
  fs.mkdirSync(path.join(memBase, 'memories', 'events', '2026', '12', '16'), { recursive: true })
  for (let i = 1; i <= 12; i++) {
    const n = String(i).padStart(2, '0')
    fs.writeFileSync(path.join(memBase, 'memories', 'preferences', 'rule-' + n + '.md'), '# 规则 ' + n + '\n- 必须按步骤执行并核对。\n')
  }
  fs.writeFileSync(path.join(memBase, 'memories', 'events', '2026', '12', '16', 'chat.md'), '# Summary\n今天聊了天气和晚饭安排。\n')
  const peerDir = path.join(memBase, 'peers', '-home-sx-projects-ps-tool', 'memories', 'preferences')
  fs.mkdirSync(peerDir, { recursive: true })
  fs.writeFileSync(path.join(peerDir, 'ps-rule.md'), '# ps-tool 规则\n- 必须保留清单文件。\n')
  fs.mkdirSync(path.join(home, 'projects', 'ps-tool'), { recursive: true })
  fs.mkdirSync(path.join(drawDir, 'out'), { recursive: true })
  const today = localDateStr(new Date())
  fs.writeFileSync(path.join(drawDir, 'out', 'a.png'), Buffer.from([137, 80, 78, 71, 1, 2, 3, 4]))
  fs.writeFileSync(path.join(drawDir, 'out', 'images.json'), JSON.stringify([{ id: 'img-0001', prompt: 'a gray sci-fi crate, front view', model: 'Qwen/Qwen-Image-2.1', size: '1024x1024', seed: 42, steps: 40, file: 'a.png', createdAt: today + ' 10:00:00', status: 'ok' }]))
  fs.mkdirSync(stateDir, { recursive: true })
  fs.writeFileSync(path.join(stateDir, 'config.json'), JSON.stringify({ drawingDirs: [drawDir], memoryMaxItems: 50, drawingMaxItems: 10 }))
  return { tmp, home, stateDir, drawDir, today }
}

test('outside window without --force skips cleanly', () => {
  const { tmp, home, stateDir } = setupFixture()
  const env = { ...process.env, HOME: home, DSH_AUTO_EVOLUTION_DIR: stateDir }
  const r = spawnSync(process.execPath, [cli, 'run', '--now=2026-12-16T15:00:00'], { env, encoding: 'utf8', timeout: 20000 })
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stdout, /outside nightly window/)
  assert.equal(fs.existsSync(path.join(stateDir, 'state.json')), false)
  fs.rmSync(tmp, { recursive: true, force: true })
})

test('forced run: archive, 10-way memory pool, exactly 10 drawing calls, skills + proposals + report', async () => {
  const fx = setupFixture()
  const fake = await startFakeLlm()
  try {
    const env = { ...process.env, HOME: fx.home, DSH_AUTO_EVOLUTION_DIR: fx.stateDir, DSH_AUTO_EVOLUTION_ENDPOINT: 'http://127.0.0.1:' + fake.port + '/v1', DSH_AUTO_EVOLUTION_MODEL: 'fake', DSH_AUTO_EVOLUTION_LLM_TIMEOUT_MS: '20000' }
    const r = await runCli(['run', '--force', '--run-id=test-run-1', '--date=2026-12-16'], env)
    assert.equal(r.status, 0, 'stdout:\n' + r.stdout + '\nstderr:\n' + r.stderr)
    assert.equal(fake.counters.drawing.calls, 10, '绘图线必须恰好 10 次调用')
    assert.equal(fake.counters.drawing.maxInFlight, 10, '绘图线 10 路全部并行')
    assert.equal(fake.counters.memory.maxInFlight, 10, '记忆线固定 10 并发')
    assert.equal(fake.counters.memory.calls, 13, '13 个候选（12 偏好 + 1 peer 规则，事件被预筛掉）')
    const state = JSON.parse(fs.readFileSync(path.join(fx.stateDir, 'state.json'), 'utf8'))
    assert.equal(state.run.status, 'completed')
    assert.equal(state.lines.memory.status, 'done')
    assert.equal(state.lines.drawing.status, 'done')
    assert.equal(state.lines.memory.totals.totalFiles, 14)
    assert.equal(state.lines.memory.totals.changedFiles, 14)
    assert.equal(state.lines.memory.totals.processed, 13)
    assert.equal(state.lines.memory.totals.skillsCreated, 13)
    assert.equal(state.lines.memory.poolSize, 10)
    assert.equal(state.lines.drawing.totals.discovered, 1)
    assert.equal(state.lines.drawing.totals.callsDone, 10)
    assert.equal(state.lines.drawing.totals.skillsCreated, 2)
    assert.equal(state.lines.drawing.totals.toolchainIdeas, 1)
    assert.equal(state.lines.drawing.totals.dshBugs, 1)
    assert.equal(state.lines.drawing.totals.otherIssues, 1)
    // 技能落点：通用 → my-skills/_auto；项目 → ps-tool/.dsh/skills；并建立运行时软链
    const general = path.join(fx.home, 'projects', 'my-skills', '_auto', 'auto-rule-01', 'SKILL.md')
    assert.ok(fs.existsSync(general), 'generic skill written')
    assert.match(fs.readFileSync(general, 'utf8'), /^---\nname: auto-rule-01\ndescription: /)
    assert.ok(fs.lstatSync(path.join(fx.home, '.dsh', 'skills', 'auto-rule-01')).isSymbolicLink())
    const project = path.join(fx.home, 'projects', 'ps-tool', '.dsh', 'skills', 'auto-peer-rule', 'SKILL.md')
    assert.ok(fs.existsSync(project), 'project skill written')
    assert.ok(fs.existsSync(path.join(fx.stateDir, 'runs', 'test-run-1', 'skills', 'auto-peer-rule', 'SKILL.md')))
    assert.ok(fs.existsSync(path.join(fx.stateDir, 'runs', 'test-run-1', 'memory-archive', 'index.json')))
    assert.ok(fs.existsSync(path.join(fx.stateDir, 'runs', 'test-run-1', 'memory-archive', 'files', 'user', 'memories', 'preferences', 'rule-01.md')))
    const proposals = fs.readdirSync(path.join(fx.stateDir, 'runs', 'test-run-1', 'proposals'))
    assert.ok(proposals.some((f) => f.startsWith('toolchain-pstool-')))
    assert.ok(proposals.some((f) => f.startsWith('dsh-bug-dsh-bugs-')))
    const report = fs.readFileSync(path.join(fx.stateDir, 'reports', '2026-12-16.md'), 'utf8')
    assert.match(report, /# 自进化日报 · 2026-12-16/)
    assert.match(report, /## 昨天晚上完成的优化/)
    assert.match(report, /## 现在正在进行的优化/)
    assert.match(report, /auto-peer-rule/)
    assert.match(report, /ps2-review/)
    assert.equal(state.report.latest.date, '2026-12-16')
    // 观察台实时读取
    const snap = collectObservatory({ stateDir: fx.stateDir })
    assert.equal(snap.run.id, 'test-run-1')
    assert.equal(snap.report.latestDate, '2026-12-16')
    assert.ok(snap.outputs.some((o) => o.kind === 'skill' && o.title === 'auto-rule-01'))
    assert.equal(snap.tasks.active.length, 0)
    assert.ok(snap.ps2.names.length >= 10)
    // 第二次运行：已完成判定缓存生效，候选只剩历史规则（去重后不重复创建技能）
    const r2 = await runCli(['run', '--force', '--run-id=test-run-2', '--date=2026-12-17'], env)
    assert.equal(r2.status, 0, r2.stderr)
    const state2 = JSON.parse(fs.readFileSync(path.join(fx.stateDir, 'state.json'), 'utf8'))
    assert.equal(state2.run.id, 'test-run-2')
    assert.equal(state2.lines.memory.totals.processed, 0, '已判定记忆不重复调用')
    assert.equal(state2.lines.memory.totals.skillsCreated, 0)
    assert.ok(state2.outputs.some((o) => o.kind === 'archive'))
  } finally {
    await new Promise((resolve) => fake.server.close(resolve))
    fs.rmSync(fx.tmp, { recursive: true, force: true })
  }
})
