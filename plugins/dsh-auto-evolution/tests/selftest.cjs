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
  assert.ok(empty.window && empty.window.start === '21:00' && empty.window.end === '06:45')
  assert.equal(empty.window.aiParallel, 2)
  assert.equal(empty.window.drawingParallel, 2)
  assert.equal(obs.resolveObservatoryConfig({ host: '0.0.0.0' }).host, '127.0.0.1', '强制回环监听')
  assert.ok(empty.engines && Array.isArray(empty.engines.engines) && empty.engines.engines.length === 7, '合并 10012 后应包含 7 大进化引擎')
  assert.ok(empty.catalogOptions && empty.catalogOptions.repos.includes('self-ops') && !empty.catalogOptions.repos.includes('_auto'))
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
    outputs: [
      { kind: 'staged', line: 'memory', title: 'demo-staged', detail: '待审/限额 · 质量 85 ← user/memories/demo.md', path: '/tmp/staging/demo-staged/SKILL.md', source: 'user/memories/demo.md', quality: 85, at: new Date().toISOString() },
      { kind: 'skill', line: 'memory', title: 'demo-skill', detail: '个人技能', at: new Date().toISOString() },
      { kind: 'toolchain', line: 'drawing', title: 'pstool demo', detail: '提案' },
    ],
    stats: { llmCalls: 13, llmOk: 13, llmFailed: 0, maxInFlight: 20 },
    report: { latest: { date: '2026-12-16', path: path.join(tmp, 'reports', '2026-12-16.md'), generatedAt: new Date().toISOString() } },
  }))
  // 候审/已发布技能登记表里的描述与范围应补进产出条目（供观察台显示摘要与徽章）
  fs.writeFileSync(path.join(tmp, 'staged-skills.json'), JSON.stringify({ items: { 'demo-staged': { description: '演示待审草稿描述', scope: 'generic', projectPath: null } } }))
  fs.writeFileSync(path.join(tmp, 'generated-skills.json'), JSON.stringify({ skills: { 'demo-skill': { description: '演示已发布描述', scope: 'project', projectPath: '/proj/demo' } } }))
  const stateBefore = fs.readFileSync(path.join(tmp, 'state.json'), 'utf8')
  const snap = obs.collectObservatory({ stateDir: tmp })
  assert.equal(snap.run.id, 'demo-run')
  assert.equal(snap.tasks.active.length, 1)
  assert.equal(snap.tasks.counts.running, 1)
  assert.equal(snap.outputs.length, 3)
  const stagedOut = snap.outputs.find((o) => o.kind === 'staged')
  assert.equal(stagedOut.description, '演示待审草稿描述')
  assert.equal(stagedOut.scope, 'generic')
  const skillOut = snap.outputs.find((o) => o.kind === 'skill')
  assert.equal(skillOut.description, '演示已发布描述')
  assert.equal(skillOut.scope, 'project')
  assert.equal(skillOut.projectPath, '/proj/demo')
  assert.match(snap.report.markdown, /自进化日报/)
  assert.ok(snap.report.reports.some((r) => r.date === '2026-12-16'))
  assert.ok(snap.ps2.names.includes('asset'))
  assert.equal(fs.readFileSync(path.join(tmp, 'state.json'), 'utf8'), stateBefore, 'collectObservatory 只读，不得改写 state.json')

  // 无登记表/登记表损坏时与原接口兼容；显式字段优先于登记表补全
  const tmpCompat = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-auto-evolution-compat-'))
  fs.writeFileSync(path.join(tmpCompat, 'state.json'), JSON.stringify({
    outputs: [
      { kind: 'staged', title: 'legacy-staged', detail: '待审/限额 · 质量 85 ← src/x.md', quality: 85 },
      { kind: 'skill', title: 'explicit-skill', description: '显式描述', scope: 'project', projectPath: '/explicit', detail: '个人技能 ← src/y.md' },
      { kind: 'archive', title: '归档产物', detail: '/tmp/index.json' },
    ],
  }))
  const snapNoReg = obs.collectObservatory({ stateDir: tmpCompat })
  assert.equal(snapNoReg.outputs.length, 3)
  const legacyStaged = snapNoReg.outputs.find((o) => o.title === 'legacy-staged')
  assert.equal(legacyStaged.description, undefined, '无登记表时不凭空补 description')
  assert.equal(legacyStaged.scope, undefined, '无登记表时不凭空补 scope')
  assert.equal(legacyStaged.source, undefined, '采集层不解析 legacy detail')
  fs.writeFileSync(path.join(tmpCompat, 'staged-skills.json'), '{broken json')
  fs.writeFileSync(path.join(tmpCompat, 'generated-skills.json'), JSON.stringify({ skills: { 'explicit-skill': { description: '登记表描述', scope: 'generic', projectPath: '/registry', quality: 1 } } }))
  const snapBroken = obs.collectObservatory({ stateDir: tmpCompat })
  const explicitSkill = snapBroken.outputs.find((o) => o.title === 'explicit-skill')
  assert.equal(explicitSkill.description, '显式描述', '已有 description 不被登记表覆盖')
  assert.equal(explicitSkill.scope, 'project', '已有 scope 不被登记表覆盖')
  assert.equal(explicitSkill.projectPath, '/explicit', '已有 projectPath 不被登记表覆盖')
  assert.equal(snapBroken.outputs.find((o) => o.title === 'legacy-staged').description, undefined, '登记表损坏时静默回退')
  fs.rmSync(tmpCompat, { recursive: true, force: true })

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
  const rEng = await fetch('http://127.0.0.1:' + port + '/engines')
  assert.equal(rEng.status, 200)
  const jEng = await rEng.json()
  assert.equal(jEng.ok, true)
  assert.equal(jEng.engines.length, 7)
  await new Promise((resolve) => srv.close(resolve))

  // 统一 10030 审批闭环（POST /staging/:name/approve & reject → 落盘权威仓，绝不写 _auto/，同步写 EvalOpt pairs.jsonl）
  const { createSkillWriter } = await import(pathToFileURL(path.join(root, 'orchestrator', 'lib', 'skills.mjs')).href)
  const tmpApp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-auto-evo-approve-'))
  const appHome = path.join(tmpApp, 'home')
  const appState = path.join(tmpApp, 'state')
  const appRepos = path.join(tmpApp, 'repos-skills')
  fs.mkdirSync(appHome, { recursive: true }); fs.mkdirSync(appState, { recursive: true }); fs.mkdirSync(appRepos, { recursive: true })
  fs.writeFileSync(path.join(appState, 'config.json'), JSON.stringify({ skillsReposRoot: appRepos, publishMaxPerNight: 0 }))
  const wApp = createSkillWriter({ stateDir: appState, home: appHome, config: { skillsReposRoot: appRepos } })
  const st1 = wApp.stageSkill({ name: 'av1-video-tuning', description: 'AV1 视频无损转码参数与体积守卫规则', body: '## 适用场景\n需要把原始视频批量压缩为 AV1 无损归档格式时使用。\n\n## 步骤\n1. 先抽取 15 秒片段试压并比对体积与码率。\n\n## 检查清单\n- 确认输出体积不大于原文件并核对完整性。', line: 'memory' })
  assert.equal(st1.status, 'staged')
  assert.equal(st1.targetRepo, 'self-ops')
  assert.equal(st1.targetGroup, 'media')
  const st2 = wApp.stageSkill({ name: 'low-value-noise', description: '重复低价值测试技能候选样例条目', body: '## 适用场景\n用于验证 10030 驳回流程并沉淀 EvalOpt 负样本的占位测试技能。\n\n## 步骤\n1. 在审批台点击驳回按钮。\n\n## 检查清单\n- 确认未落盘任何仓库。', line: 'memory' })
  assert.equal(st2.status, 'staged')
  const srvApp = obs.createObservatoryServer({ stateDir: appState, home: appHome, config: { skillsReposRoot: appRepos } })
  await new Promise((resolve) => srvApp.listen(0, '127.0.0.1', resolve))
  const portApp = srvApp.address().port
  const rStage = await fetch('http://127.0.0.1:' + portApp + '/staging')
  assert.equal((await rStage.json()).count, 2)
  const rRej = await fetch('http://127.0.0.1:' + portApp + '/staging/low-value-noise/reject', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ reason: 'duplicate' }) })
  assert.equal((await rRej.json()).ok, true)
  const rOk = await fetch('http://127.0.0.1:' + portApp + '/staging/av1-video-tuning/approve', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ targetRepo: 'self-ops', targetGroup: 'media' }) })
  const jOk = await rOk.json()
  assert.equal(jOk.ok, true)
  assert.equal(jOk.targetRepo, 'self-ops')
  assert.equal(jOk.targetGroup, 'media')
  assert.ok(jOk.path.startsWith(path.join(appRepos, 'self-ops', 'av1-video-tuning')), '应落盘权威仓 self-ops: ' + jOk.path)
  assert.equal(fs.existsSync(path.join(appHome, 'projects', 'my-skills', '_auto')), false, '严禁再创建 _auto/ 目录')
  assert.ok(fs.lstatSync(path.join(appHome, '.dsh', 'skills', 'av1-video-tuning')).isSymbolicLink(), '应刷新运行时软链')
  assert.ok(fs.existsSync(path.join(appState, 'evalopt', 'pairs.jsonl')), 'approve+reject 后应自动沉淀 EvalOpt 偏好对')
  await new Promise((resolve) => srvApp.close(resolve))
  fs.rmSync(tmpApp, { recursive: true, force: true })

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
  assert.match(client, /module\.exports = \{\s*inject: \['slots'\],\s*apply,/)
  // 用最小 vm 校验收敛（括号/引号平衡）
  new Function(client.replace('window.__ModuleLoader__.load', 'void ((x) => x)'))

  // client bundle 装载：模块契约、slot 注册、样式令牌、聚合与日报解析 helper
  const fakeReact = {
    createElement: (type, props, ...kids) => ({ type, props, kids }),
    useState: (v) => [v, () => {}],
    useEffect: () => {},
    useCallback: (f) => f,
    useRef: (v) => ({ current: v }),
  }
  const appended = []
  const styleEl = { textContent: '', attrs: {}, setAttribute(k, v) { this.attrs[k] = v } }
  global.document = {
    head: { querySelector: () => null, appendChild: (el) => { appended.push(el) } },
    createElement: () => styleEl,
  }
  let loaded = null
  global.window = { __ModuleLoader__: { load: ({ id, factory }) => { loaded = { id, exports: factory((n) => (n === 'react' ? fakeReact : {})) } } } }
  require(path.join(root, 'lib', 'client.js'))
  assert.equal(loaded.id, 'dsh-auto-evolution')
  assert.deepEqual(loaded.exports.inject, ['slots'])
  assert.equal(typeof loaded.exports.apply, 'function')
  assert.equal(typeof loaded.exports.__test.groupOutputs, 'function')
  const seen = []
  const ctx = { slots: { entries: () => [], inject: (_slot, fn) => fn(), register: (opts, render) => { seen.push({ opts, render }); return opts } } }
  loaded.exports.apply(ctx)
  assert.equal(seen.length, 2, 'registers two slots, got ' + seen.length)
  assert.equal(seen[0].opts.name, 'main')
  assert.equal(seen[0].opts.key, 'auto-observatory')
  assert.equal(seen[1].opts.name, 'sidebar.panellist')
  assert.equal(seen[1].opts.order, 17)
  assert.equal(typeof seen[0].render, 'function')
  const panelTree = seen[0].render()
  assert.equal(typeof panelTree.type, 'function')
  assert.equal(appended.length, 1, 'injects one style tag, got ' + appended.length)
  const css = appended[0].textContent
  assert.ok(css.includes('.ao-root'), 'style contains panel root rule')
  assert.ok(css.includes('container-type:inline-size'), 'style uses container queries')
  assert.ok((css.match(/@container/g) || []).length >= 3, 'style has responsive breakpoints')
  assert.ok(css.includes('--md-sys-color-'), 'style uses theme tokens')
  const cssNoFallbacks = css.replace(/light-dark\([^)]*\)/g, '')
  assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(cssNoFallbacks), false, 'no raw hex colors outside light-dark fallback')
  assert.equal(/transition|animation|@keyframes|backdrop-filter/.test(css), false, 'no motion/backdrop effects')

  const t = loaded.exports.__test
  assert.equal(t.fmtDuration('2026-12-16T14:00:00.360Z', '2026-12-16T14:01:27.972Z'), '1 分 28 秒')
  assert.equal(t.buildSkillCommand('publish', 'demo-skill'), '~/.dsh/bin/dsh-auto-evolution.sh skills publish demo-skill')
  assert.equal(t.buildSkillCommand('reject', 'bad name'), "~/.dsh/bin/dsh-auto-evolution.sh skills reject 'bad name'")
  assert.deepEqual(t.splitLegacySkillDetail('待审/限额 · 质量 85 ← user/memories/demo.md'), { scope: null, projectPath: null, source: 'user/memories/demo.md' })
  assert.deepEqual(t.splitLegacySkillDetail('项目技能 · /proj/demo ← peer/demo.md'), { scope: 'project', projectPath: '/proj/demo', source: 'peer/demo.md' })
  assert.deepEqual(t.splitLegacySkillDetail('项目技能'), { scope: 'project', projectPath: null, source: null })
  assert.deepEqual(t.splitLegacySkillDetail('个人技能'), { scope: 'generic', projectPath: null, source: null })
  assert.deepEqual(t.splitLegacySkillDetail('待审/限额 · 质量 85'), { scope: null, projectPath: null, source: null })
  assert.deepEqual(t.splitLegacySkillDetail(''), { scope: null, projectPath: null, source: null })
  assert.equal(t.buildSkillCommand('publish', "a'b c"), "~/.dsh/bin/dsh-auto-evolution.sh skills publish 'a'\\''b c'")

  const grouped = t.groupOutputs([
    { kind: 'archive', title: '记忆归档 3 个文件', detail: '/tmp/index.json' },
    { kind: 'staged', line: 'memory', title: 'b-staged', detail: '待审/限额 · 质量 75 ← src/b.md', source: 'src/b.md', quality: 75, description: '乙描述', scope: 'generic' },
    { kind: 'staged', line: 'memory', title: 'a-staged', detail: '待审/限额 · 质量 95 ← src/a.md', source: 'src/a.md', quality: 95, description: '甲描述', scope: 'project', projectPath: '/proj/x' },
    { kind: 'skill', line: 'memory', title: 'pub-skill', detail: '个人技能 ← src/p.md', quality: 95 },
    { kind: 'issue', line: 'drawing', title: '某问题', detail: '某视角的问题' },
  ])
  assert.equal(grouped.total, 5)
  assert.deepEqual(grouped.groups.map((g) => g.kind), ['staged', 'skill', 'issue', 'archive'])
  const stagedGroup = grouped.groups[0]
  assert.equal(stagedGroup.count, 2)
  assert.deepEqual(stagedGroup.items.map((x) => x.title), ['a-staged', 'b-staged'])
  assert.equal(stagedGroup.quality.label, '95×1 · 75×1')
  assert.equal(stagedGroup.quality.avg, 85)
  assert.equal(stagedGroup.scopes.generic, 1)
  assert.equal(stagedGroup.scopes.project, 1)
  assert.equal(grouped.groups[1].items[0].scope, 'generic')
  assert.equal(grouped.counts.archive, 1)

  // 空输入、未知类型、非法质量、default/archive 归一化与排序
  assert.deepEqual(t.groupOutputs([]), { total: 0, groups: [], counts: {} })
  assert.equal(t.groupOutputs(null).total, 0)
  const normNull = t.normalizeOutput(null, 0)
  assert.equal(normNull.kind, 'other')
  assert.equal(normNull.title, '未命名')
  assert.equal(normNull.key, 'other:未命名:0')
  const normBad = t.normalizeOutput({ kind: 'staged', title: 'x', quality: 'oops', scope: 'personal', detail: '待审/限额 · 质量 85 ← src/x.md' }, 2)
  assert.equal(normBad.quality, null)
  assert.equal(normBad.scope, 'generic')
  assert.equal(normBad.source, 'src/x.md')
  const normArchive = t.normalizeOutput({ kind: 'archive', title: '归档', detail: '/tmp/index.json' }, 3)
  assert.equal(normArchive.path, '/tmp/index.json')
  assert.equal(normArchive.detail, '')
  assert.equal(normArchive.description, '')
  const allKinds = t.groupOutputs([
    { kind: 'archive', title: 'old', detail: '/o', at: '2026-12-15T00:00:00Z' },
    { kind: 'archive', title: 'new', detail: '/n', at: '2026-12-16T00:00:00Z' },
    { kind: 'weird', title: 'w', detail: '未登记类型' },
    { kind: 'dsh-bug', title: 'b', detail: 'bug' },
    { kind: 'toolchain', title: 't', detail: '提案' },
    { kind: 'issue', title: 'i', detail: '其他' },
    { kind: 'skill', title: 's', quality: 80 },
    { kind: 'staged', title: 'p', quality: 'oops' },
  ])
  assert.deepEqual(allKinds.groups.map((g) => g.kind), ['staged', 'skill', 'toolchain', 'dsh-bug', 'issue', 'archive', 'weird'])
  assert.equal(allKinds.groups[0].quality, null, '无合法质量分时 quality 为 null')
  assert.equal(allKinds.groups[6].label, 'weird')
  assert.equal(allKinds.groups[6].tone, 'mute')
  assert.deepEqual(allKinds.groups[5].items.map((x) => x.title), ['new', 'old'])

  const doc = t.parseReport('# 日报 · 2026-12-16\n\n区间：22:00–05:00\n\n## 运行概况\n\n- 状态：completed\n- 耗时 1 分钟\n\n## 昨天晚上完成的优化\n\n' + Array.from({ length: 20 }, (_, i) => '- 条目 ' + i).join('\n') + '\n\n## 需要关注\n\n- 最近错误：无\n')
  assert.equal(doc.title, '日报 · 2026-12-16')
  assert.deepEqual(doc.sections.map((s) => s.title), ['运行概况', '昨天晚上完成的优化', '需要关注'])
  assert.equal(doc.sections[0].blocks[0].items.length, 2)
  assert.equal(t.reportSectionBulletCount(doc.sections[1]), 20)
  assert.equal(t.reportSectionOpen(doc.sections[0]), true)
  assert.equal(t.reportSectionOpen(doc.sections[1]), false, 'large bullet section should default collapsed')
  assert.equal(t.reportSectionOpen(doc.sections[2]), true, 'attention section should stay open')

  // 日报解析边界：CRLF、preamble、星号列表、折叠阈值 12/13、正在进行的小节强制展开、无标题/空节
  const doc2 = t.parseReport('说明行\r\n\r\n* 甲\r\n* 乙\r\n\r\n普通段落\r\n\r\n## 现在正在进行的优化\r\n\r\n' + '- x\n'.repeat(20) + '\r\n## 自定义\r\n\r\n- y\r\n\r\n## 空节\r\n')
  assert.equal(doc2.title, '')
  assert.equal(doc2.preamble.length, 3)
  assert.deepEqual(doc2.preamble[1], { type: 'ul', items: ['甲', '乙'] })
  assert.deepEqual(doc2.sections.map((s) => s.title), ['现在正在进行的优化', '自定义', '空节'])
  assert.equal(t.reportSectionBulletCount(doc2.sections[0]), 20)
  assert.equal(t.reportSectionOpen(doc2.sections[0]), true, '正在进行的优化即使超过 12 条也保持展开')
  assert.equal(t.reportSectionOpen(doc2.sections[1]), true)
  assert.equal(t.reportSectionOpen(doc2.sections[2]), true)
  assert.equal(t.reportSectionBulletCount(null), 0)
  assert.equal(t.reportSectionOpen(null), true)
  const secOf = (n, title) => t.parseReport('## ' + (title || '普通') + '\n\n' + '- 条目\n'.repeat(n)).sections[0]
  assert.equal(t.reportSectionOpen(secOf(12)), true, '12 条仍默认展开')
  assert.equal(t.reportSectionOpen(secOf(13)), false, '13 条起默认折叠')
  assert.equal(t.reportSectionOpen(secOf(20, '需要关注')), true)
  const emptyDoc = t.parseReport('')
  assert.deepEqual(emptyDoc, { title: '', preamble: [], sections: [] })
  assert.equal(t.statusTone('failed'), 'err')
  assert.equal(t.statusTone('running'), 'pri')
  assert.equal(t.statusTone('mystery'), 'warn')
  assert.equal(t.qualityTone(95), 'ok')
  assert.equal(t.qualityTone(75), 'pri')
  assert.equal(t.qualityTone(50), 'warn')
  assert.equal(t.qualityTone(null), 'mute')
  assert.equal(t.fmtDuration(null, null), '—')

  delete global.document
  delete global.window

  fs.rmSync(tmp, { recursive: true, force: true })
  console.log('dsh-auto-evolution selftest: PASS')
}
main().catch((e) => { console.error(e); process.exit(1) })
