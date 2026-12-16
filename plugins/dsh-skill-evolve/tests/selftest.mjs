// dsh-skill-evolve 自检：注册形状、参数校验、真实 CLI --help/--dry-run（不联网）、
// stub 子进程覆盖 run（永不 --apply）/候选与 diff/metrics/预算耗尽/样本不足/超时/取消、status 两种模式与配置校验。
// 运行：node tests/selftest.mjs
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { apply } from '../index.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.resolve(HERE, '..', '..', '..', 'skills', 'hermes-skill-evolution')
const VENV_PYTHON = path.join(os.homedir(), '.dsh', 'venvs', 'hermes-evolve', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python')
const BOOTSTRAP = 'import sys; sys.path.insert(0, sys.argv.pop(1)); from evolution.skills.evolve_skill import main; main(prog_name="evolve")'

function makeCtx() {
  const registered = new Map()
  const state = { cwd: process.cwd() }
  const ctx = {
    logger: { warn: message => { throw new Error(`unexpected warning: ${message}`) } },
    tools: { register: definition => { registered.set(definition.name, definition) } },
    workingDirectory: { ensure: async () => state.cwd },
  }
  return { ctx, registered, state }
}

const main = makeCtx()
await apply(main.ctx, {})
const call = async (registered, name, args, signal = new AbortController().signal) =>
  registered.get(name).execute(args, { agent: {}, signal })

// 1. 三个工具都注册了
assert.deepEqual([...main.registered.keys()].sort(), ['skill_evolve_dry_run', 'skill_evolve_run', 'skill_evolve_status'])
for (const definition of main.registered.values()) {
  assert.equal(definition.output.schema.type, 'object')
  assert.equal(typeof definition.output.render, 'function')
  assert.equal(definition.parameters.type, 'object')
}

// 2. 参数校验（在起子进程之前抛中文错误）
await assert.rejects(() => call(main.registered, 'skill_evolve_dry_run', {}), /参数 skill 必须是非空字符串/)
await assert.rejects(() => call(main.registered, 'skill_evolve_run', { skill: 'x', evalModel: 'openai/a' }), /参数 optimizerModel 必须是非空字符串/)
await assert.rejects(() => call(main.registered, 'skill_evolve_run', { skill: 'x', optimizerModel: 'openai/b' }), /参数 evalModel 必须是非空字符串/)
await assert.rejects(() => call(main.registered, 'skill_evolve_run', { skill: 'x', evalModel: 'openai/a', optimizerModel: 'openai/b', apply: true }), /永不传 --apply/)
await assert.rejects(() => call(main.registered, 'skill_evolve_run', { skill: 'x', evalModel: 'openai/a', optimizerModel: 'openai/b', apply: false }), /永不传 --apply/)
await assert.rejects(() => call(main.registered, 'skill_evolve_run', { skill: 'x', evalModel: 'openai/a', optimizerModel: 'openai/b', evalSource: 'golden' }), /需要 datasetPath/)
await assert.rejects(() => call(main.registered, 'skill_evolve_run', { skill: 'x', evalModel: 'openai/a', optimizerModel: 'openai/b', metric: 'exact', evalSource: 'synthetic' }), /metric=exact 只能配 evalSource=golden/)
await assert.rejects(() => call(main.registered, 'skill_evolve_dry_run', { skill: 'x', evalSource: 'bogus' }), /evalSource 必须是/)
await assert.rejects(() => call(main.registered, 'skill_evolve_dry_run', { skill: 'x', timeoutMs: 0 }), /timeoutMs 必须是正整数/)
await assert.rejects(() => call(main.registered, 'skill_evolve_dry_run', { skill: 'x', lmRetries: 9 }), /lmRetries 必须在 0\.\.8 之间/)
await assert.rejects(() => call(main.registered, 'skill_evolve_status', { limit: 0 }), /limit 必须在 1\.\.100 之间/)
await assert.rejects(() => call(main.registered, 'skill_evolve_status', { runDir: '' }), /runDir 必须是非空字符串/)

// 3. 真实上游 CLI（不联网）：--help 与 --dry-run（依赖 ~/.dsh/venvs/hermes-evolve；缺失则跳过）
let realCliChecked = false
if (existsSync(VENV_PYTHON) && existsSync(path.join(REPO, 'evolution', 'skills', 'evolve_skill.py'))) {
  const help = spawnSync(VENV_PYTHON, ['-I', '-c', BOOTSTRAP, REPO, '--help'], { encoding: 'utf8' })
  assert.equal(help.status, 0, help.stderr)
  assert.match(help.stdout, /--skill TEXT/)
  assert.match(help.stdout, /--dry-run/)
  assert.match(help.stdout, /--apply/)
  const fixture = path.join(REPO, 'examples', 'hermes-agent-fixture', 'skills', 'testing', 'demo-skill')
  const dry = await call(main.registered, 'skill_evolve_dry_run', { skill: fixture, timeoutMs: 120000 })
  assert.equal(dry.ok, true, dry.text)
  assert.equal(dry.exitCode, 0)
  assert.equal(dry.status, 'dry_run')
  assert.equal(dry.loadedSkillPath, path.join(fixture, 'SKILL.md'))
  assert.match(dry.stdout, /DRY RUN/)
  assert.match(dry.text, /DRY RUN — local setup validated/)
  assert.equal(dry.timedOut, false)
  const missing = await call(main.registered, 'skill_evolve_dry_run', { skill: '/nonexistent-dsh-skill-evolve-selftest', timeoutMs: 120000 })
  assert.equal(missing.ok, false)
  assert.equal(missing.exitCode, 1)
  assert.equal(missing.status, null)
  assert.match(missing.text, /not found/)
  realCliChecked = true
} else {
  console.log(`跳过真实 CLI 检查：缺少 ${VENV_PYTHON} 或 ${REPO}`)
}

// 4. stub 子进程：离线覆盖 run/status/超时/取消（不联网，不依赖 venv）
const work = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-skill-evolve-selftest-'))
try {
  const fakeRepo = path.join(work, 'fake-repo')
  await fs.mkdir(path.join(fakeRepo, 'evolution', 'skills'), { recursive: true })
  await fs.writeFile(path.join(fakeRepo, 'evolution', 'skills', 'evolve_skill.py'), '# stub\n')
  const stubPath = path.join(work, 'stub-python.cjs')
  const stub = [
    '#!/usr/bin/env node',
    "const fs = require('node:fs')",
    "const path = require('node:path')",
    'const args = process.argv.slice(6)',
    'const flag = name => { const i = args.indexOf(name); return i === -1 ? undefined : args[i + 1] }',
    "const skill = flag('--skill')",
    "const outputDir = flag('--output-dir')",
    "if (skill === 'slow-skill') { setTimeout(() => {}, 5000); }",
    "else if (skill === 'tiny-skill') { console.log('need >=2 train and >=1 holdout examples'); process.exit(4) }",
    'else {',
    "  fs.mkdirSync(outputDir, { recursive: true })",
    "  fs.writeFileSync(path.join(outputDir, 'last-argv.json'), JSON.stringify(args))",
    "  const slug = skill === 'budget-skill' ? 'budget-skill' : 'demo-skill'",
    "  const runDir = path.join(outputDir, slug, '20260101_000000_000001')",
    '  fs.mkdirSync(runDir, { recursive: true })',
    "  fs.writeFileSync(path.join(runDir, 'baseline_skill.md'), 'BASELINE\\n')",
    "  if (skill === 'budget-skill') {",
    "    fs.writeFileSync(path.join(runDir, 'evolved_skill.md'), 'BASELINE\\n')",
    "    fs.writeFileSync(path.join(runDir, 'evolved_candidate.md'), 'CANDIDATE\\n')",
    "    fs.writeFileSync(path.join(runDir, 'metrics.json'), JSON.stringify({ status: 'budget_exhausted', skill_name: skill, baseline_score: null, evolved_score: null, improvement: null, p_value: null }))",
    "    console.log('  Output saved to ' + runDir + '/')",
    '    process.exit(5)',
    '  }',
    "  fs.writeFileSync(path.join(runDir, 'evolved_skill.md'), 'EVOLVED\\n')",
    "  fs.writeFileSync(path.join(runDir, 'skill.diff'), '--- baseline\\n+++ evolved\\n+EVOLVED\\n')",
    "  fs.writeFileSync(path.join(runDir, 'metrics.json'), JSON.stringify({ status: 'improved', skill_name: skill, baseline_score: 0.5, evolved_score: 0.8, improvement: 0.3, p_value: 0.01, constraints: [{ name: 'size_limit', passed: true, message: 'Size OK' }] }))",
    "  console.log('  Output saved to ' + runDir + '/')",
    '  process.exit(0)',
    '}',
    '',
  ].join('\n')
  await fs.writeFile(stubPath, stub)
  await fs.chmod(stubPath, 0o755)
  const outDir = path.join(work, 'out')
  const stubCtx = makeCtx()
  await apply(stubCtx.ctx, { python: stubPath, repo: fakeRepo, outputDir: outDir, apiBase: 'http://127.0.0.1:10003/v1' })
  const sc = stubCtx.registered

  // 4a. run：参数透传、永不 --apply、解析 runDir/candidate/diff/metrics
  const run = await call(sc, 'skill_evolve_run', {
    skill: 'demo-skill', evalSource: 'golden', datasetPath: 'ds', evalModel: 'openai/a', optimizerModel: 'openai/b',
    judgeModel: 'openai/j', iterations: 3, metric: 'judge', maxLmCalls: 5, maxWallSeconds: 10,
    requestTimeout: 60, lmRetries: 1, noLessonProbes: true, outputDir: outDir,
  })
  assert.equal(run.ok, true, run.text)
  assert.equal(run.exitCode, 0)
  assert.equal(run.status, 'improved')
  const runDir = path.join(outDir, 'demo-skill', '20260101_000000_000001')
  assert.equal(run.runDir, runDir)
  assert.equal(run.candidatePath, path.join(runDir, 'evolved_skill.md'))
  assert.equal(run.candidate, 'EVOLVED\n')
  assert.match(run.diff, /\+EVOLVED/)
  assert.equal(run.metrics.improvement, 0.3)
  assert.equal(run.baselinePath, path.join(runDir, 'baseline_skill.md'))
  assert.match(run.text, /status=improved/)
  assert.match(run.text, /--- candidate/)
  assert.match(run.text, /--- skill\.diff ---/)
  const argv = JSON.parse(await fs.readFile(path.join(outDir, 'last-argv.json'), 'utf8'))
  assert.ok(!argv.includes('--apply'), 'must never pass --apply')
  assert.ok(!argv.includes('--dry-run'))
  const expectFlag = (flag, value) => {
    const index = argv.indexOf(flag)
    assert.notEqual(index, -1, `missing ${flag}`)
    assert.equal(argv[index + 1], value, `${flag} value`)
  }
  expectFlag('--skill', 'demo-skill')
  expectFlag('--eval-source', 'golden')
  expectFlag('--dataset-path', 'ds')
  expectFlag('--eval-model', 'openai/a')
  expectFlag('--optimizer-model', 'openai/b')
  expectFlag('--judge-model', 'openai/j')
  expectFlag('--iterations', '3')
  expectFlag('--metric', 'judge')
  expectFlag('--max-lm-calls', '5')
  expectFlag('--max-wall-seconds', '10')
  expectFlag('--request-timeout', '60')
  expectFlag('--lm-retries', '1')
  expectFlag('--output-dir', outDir)
  expectFlag('--api-base', 'http://127.0.0.1:10003/v1')
  assert.ok(argv.includes('--no-lesson-probes'))

  // 4b. 预算耗尽：候选优先取 evolved_candidate.md（evolved_skill.md 是 baseline 副本）
  const budget = await call(sc, 'skill_evolve_run', { skill: 'budget-skill', evalSource: 'golden', datasetPath: 'ds', evalModel: 'openai/a', optimizerModel: 'openai/b' })
  assert.equal(budget.ok, false)
  assert.equal(budget.exitCode, 5)
  assert.equal(budget.status, 'budget_exhausted')
  assert.equal(budget.candidatePath, path.join(outDir, 'budget-skill', '20260101_000000_000001', 'evolved_candidate.md'))
  assert.equal(budget.candidate, 'CANDIDATE\n')
  assert.equal(budget.diff, null)

  // 4c. 样本不足：退出码 4，无 runDir
  const tiny = await call(sc, 'skill_evolve_run', { skill: 'tiny-skill', evalSource: 'golden', datasetPath: 'ds', evalModel: 'openai/a', optimizerModel: 'openai/b' })
  assert.equal(tiny.ok, false)
  assert.equal(tiny.exitCode, 4)
  assert.equal(tiny.status, 'too_few_examples')
  assert.equal(tiny.runDir, null)
  assert.match(tiny.stdout, /need >=2 train/)

  // 4d. 超时：per-call timeoutMs 生效并杀子进程
  const slow = await call(sc, 'skill_evolve_run', { skill: 'slow-skill', evalSource: 'golden', datasetPath: 'ds', evalModel: 'openai/a', optimizerModel: 'openai/b', timeoutMs: 100 })
  assert.equal(slow.ok, false)
  assert.equal(slow.timedOut, true)
  assert.equal(slow.status, 'timeout')
  assert.match(slow.text, /超时/)

  // 4e. exec.signal 取消 → AbortError
  const controller = new AbortController()
  const pending = call(sc, 'skill_evolve_run', { skill: 'slow-skill', evalSource: 'golden', datasetPath: 'ds', evalModel: 'openai/a', optimizerModel: 'openai/b' }, controller.signal)
  controller.abort()
  await assert.rejects(() => pending, error => error.name === 'AbortError')

  // 4f. status：run 模式读 metrics/diff，缺目录可读报错
  const st = await call(sc, 'skill_evolve_status', { runDir })
  assert.equal(st.ok, true)
  assert.equal(st.mode, 'run')
  assert.equal(st.status, 'improved')
  assert.equal(st.metrics.improvement, 0.3)
  assert.ok(st.files.includes('metrics.json'))
  assert.ok(st.files.includes('skill.diff'))
  assert.ok(st.files.includes('evolved_skill.md'))
  assert.match(st.diff, /\+EVOLVED/)
  assert.match(st.text, /constraint size_limit: passed=true/)
  const missingDir = await call(sc, 'skill_evolve_status', { runDir: path.join(work, 'nope') })
  assert.equal(missingDir.ok, false)
  assert.match(missingDir.text, /目录不存在/)

  // 4g. status：runs 模式扫描 + skill 过滤 + environment
  const listed = await call(sc, 'skill_evolve_status', { outputDir: outDir, skill: 'demo-skill', limit: 5 })
  assert.equal(listed.ok, true)
  assert.equal(listed.mode, 'runs')
  assert.equal(listed.runs.length, 1)
  assert.equal(listed.runs[0].runDir, runDir)
  assert.equal(listed.runs[0].status, 'improved')
  assert.equal(listed.runs[0].improvement, 0.3)
  assert.equal(listed.runs[0].hasDiff, true)
  assert.equal(listed.runs[0].hasCandidate, true)
  assert.equal(listed.environment.pythonExists, true)
  assert.equal(listed.environment.repoExists, true)
  const allRuns = await call(sc, 'skill_evolve_status', { outputDir: outDir })
  assert.equal(allRuns.runs.length, 2)
  const envStatus = await call(sc, 'skill_evolve_status', {})
  assert.equal(envStatus.ok, true)
  assert.equal(envStatus.mode, 'runs')
  assert.equal(envStatus.environment.outputDir, outDir)

  // 4h. 仓库缺失：不起 python 就给可读错误
  const noRepo = makeCtx()
  await apply(noRepo.ctx, { repo: path.join(work, 'no-such-repo'), python: VENV_PYTHON })
  const brokenRepo = await call(noRepo.registered, 'skill_evolve_dry_run', { skill: 'x' })
  assert.equal(brokenRepo.ok, false)
  assert.equal(brokenRepo.exitCode, null)
  assert.match(brokenRepo.text, /找不到上游仓库/)

  // 4i. python 不存在：返回 exitCode null + 可读 stderr
  const noPy = makeCtx()
  await apply(noPy.ctx, { repo: fakeRepo, python: path.join(work, 'no-such-python') })
  const brokenPy = await call(noPy.registered, 'skill_evolve_dry_run', { skill: 'x' })
  assert.equal(brokenPy.ok, false)
  assert.equal(brokenPy.exitCode, null)
  assert.match(brokenPy.text, /无法启动/)
} finally {
  await fs.rm(work, { recursive: true, force: true })
}

// 5. 配置校验：非法值在装载期就抛
const brokenCtx = makeCtx()
await assert.rejects(() => apply(brokenCtx.ctx, { timeoutMs: -1 }), /timeoutMs 必须是正数/)
await assert.rejects(() => apply(brokenCtx.ctx, { timeoutMs: 2000, maxTimeoutMs: 1000 }), /maxTimeoutMs 不能小于/)
await assert.rejects(() => apply(brokenCtx.ctx, { python: '' }), /config\.python 必须是非空字符串/)
await assert.rejects(() => apply(brokenCtx.ctx, { apiBase: 123 }), /config\.apiBase 必须是字符串/)

console.log(`dsh-skill-evolve selftest 通过：三个工具 + 参数校验 + 真实 CLI dry-run(${realCliChecked ? '已跑' : '已跳过'}) + stub run/status/超时/取消/配置校验`)
