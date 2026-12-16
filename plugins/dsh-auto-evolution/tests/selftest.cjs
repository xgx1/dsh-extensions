#!/usr/bin/env node
// 离线自检：包契约、cordis patch、观察台采集/HTTP、PS2 提示词渲染、client bundle 契约。
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { pathToFileURL } = require('node:url')
const root = path.resolve(__dirname, '..')
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))

async function main() {
  assert.equal(pkg.name, 'dsh-auto-evolution')
  assert.equal(pkg.type, 'module')
  assert.equal(pkg.exports['.'].default, './lib/index.js')
  assert.equal(pkg.exports['./client'].default, './lib/client.js')
  assert.equal(pkg.dsh.bundle.patch, './cordis.patch.yml')
  assert.deepEqual(pkg.dsh.client.inject, ['@deepseek-ai/dsh-client-ui-sidebar'])
  const patch = fs.readFileSync(path.join(root, 'cordis.patch.yml'), 'utf8')
  assert.match(patch, /id:\s*dsh-auto-evolution/)
  assert.match(patch, /name:\s*'dsh-auto-evolution'/)

  // 语法与导出
  const obs = await import(pathToFileURL(path.join(root, 'lib', 'observatory.js')).href)
  assert.equal(typeof obs.collectObservatory, 'function')
  assert.equal(typeof obs.createObservatoryServer, 'function')
  assert.equal(typeof obs.DEFAULT_PORT, 'number')
  assert.ok(obs.FEATURES.memory.length >= 5 && obs.FEATURES.drawing.length >= 4)
  const host = await import(pathToFileURL(path.join(root, 'lib', 'index.js')).href)
  assert.equal(host.name, 'dsh-auto-evolution')
  assert.deepEqual(host.inject, ['systemPrompt'])

  // 空状态容错
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-auto-evolution-selftest-'))
  const empty = obs.collectObservatory({ stateDir: tmp })
  assert.equal(empty.ok, true)
  assert.ok(empty.window && ['22:00', '05:00'].includes(empty.window.start))
  assert.equal(empty.window.aiParallel, 10)
  assert.equal(empty.window.drawingParallel, 10)
  assert.equal(empty.tasks.total, 0)
  assert.ok(empty.features.memory.length > 0)

  // 写入样例状态与日报后采集
  fs.mkdirSync(path.join(tmp, 'reports'), { recursive: true })
  fs.writeFileSync(path.join(tmp, 'reports', '2026-12-16.md'), '# 自进化日报 · 2026-12-16\n\n- demo')
  fs.writeFileSync(path.join(tmp, 'state.json'), JSON.stringify({
    version: 1, updatedAt: new Date().toISOString(),
    window: { start: '22:00', end: '05:00', active: true, phase: 'running' },
    run: { id: 'demo-run', date: '2026-12-16', status: 'running', trigger: 'timer', startedAt: new Date().toISOString() },
    lines: { memory: { status: 'running', poolSize: 10, totals: { processed: 3 }, message: '判定中' }, drawing: { status: 'done', poolSize: 10, totals: { discovered: 2, callsDone: 10 }, message: '10 路完成' } },
    tasks: [{ id: 'mem-001', line: 'memory', status: 'running', title: '记忆判定：rule.md', startedAt: new Date().toISOString() }, { id: 'draw-01', line: 'drawing', status: 'done', title: '绘图分析' }],
    outputs: [{ kind: 'skill', line: 'memory', title: 'demo-skill', detail: '个人技能', at: new Date().toISOString() }, { kind: 'toolchain', line: 'drawing', title: 'pstool demo', detail: '提案' }],
    stats: { llmCalls: 13, llmOk: 13, llmFailed: 0, maxInFlight: 20 },
    report: { latest: { date: '2026-12-16', path: path.join(tmp, 'reports', '2026-12-16.md'), generatedAt: new Date().toISOString() } },
  }))
  const snap = obs.collectObservatory({ stateDir: tmp })
  assert.equal(snap.run.id, 'demo-run')
  assert.equal(snap.tasks.active.length, 1)
  assert.equal(snap.tasks.counts.running, 1)
  assert.equal(snap.outputs.length, 2)
  assert.match(snap.report.markdown, /自进化日报/)
  assert.ok(snap.report.reports.some((r) => r.date === '2026-12-16'))
  assert.ok(snap.ps2.names.includes('asset'))

  // HTTP 服务
  const srv = obs.createObservatoryServer({ stateDir: tmp })
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve))
  const port = srv.address().port
  const r1 = await fetch('http://127.0.0.1:' + port + '/observatory')
  assert.equal(r1.status, 200)
  const j1 = await r1.json()
  assert.equal(j1.run.id, 'demo-run')
  const r2 = await fetch('http://127.0.0.1:' + port + '/health')
  assert.equal((await r2.json()).ok, true)
  const r3 = await fetch('http://127.0.0.1:' + port + '/report?date=2026-12-16')
  assert.match(await r3.text(), /demo/)
  const r4 = await fetch('http://127.0.0.1:' + port + '/report?date=../../etc/passwd')
  assert.equal(r4.status, 200)
  assert.equal(await r4.text(), '(暂无日报)')
  const r5 = await fetch('http://127.0.0.1:' + port + '/nope')
  assert.equal(r5.status, 404)
  await new Promise((resolve) => srv.close(resolve))

  // PS2 目录与提示词渲染
  const ps2 = await import(pathToFileURL(path.join(root, 'orchestrator', 'lib', 'ps2.mjs')).href)
  const parsed = ps2.parsePstoolHelp('  watermark  给视频叠加水印\n  compress   无损压缩\n  help       Print help\n')
  assert.equal(parsed.get('watermark'), '给视频叠加水印')
  assert.equal(parsed.has('help'), false)
  const prompt = ps2.renderPs2Prompt({ generatedAt: '2026-12-16T00:00:00Z', tools: [{ name: 'asset', summary: 'AI 资产工作流' }] })
  assert.match(prompt, /PS2（pstool）工具清单/)
  assert.match(prompt, /pstool asset/)
  assert.match(prompt, /优先使用 PS2 工具/)
  const cat = ps2.buildPs2Catalog({ write: false })
  assert.ok(cat.tools.length >= 10)
  assert.ok(cat.tools.some((t) => t.name === 'asset'))

  // client bundle 契约
  const client = fs.readFileSync(path.join(root, 'lib', 'client.js'), 'utf8')
  assert.match(client, /__ModuleLoader__\.load\(\{ id: 'dsh-auto-evolution'/)
  assert.match(client, /sidebar\.panellist/)
  assert.match(client, /'自动化观察台'/)
  assert.match(client, /name: 'main', key: PANEL_ID/)
  assert.match(client, /module\.exports = \{ inject: \['slots'\], apply \}/)
  // 用最小 vm 校验收敛（括号/引号平衡）
  new Function(client.replace('window.__ModuleLoader__.load', 'void ((x) => x)'))

  fs.rmSync(tmp, { recursive: true, force: true })
  console.log('dsh-auto-evolution selftest: PASS')
}
main().catch((e) => { console.error(e); process.exit(1) })
