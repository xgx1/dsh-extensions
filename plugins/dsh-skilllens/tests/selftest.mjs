// dsh-skilllens 自检：注册形状、CLI --help、错误路径/参数校验、export 适配器、超时/取消、
// 配置校验。不联网、不调 LLM。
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
const PLUGIN_DIR = path.resolve(HERE, '..')
const REPO = path.resolve(PLUGIN_DIR, '..', '..', '..', 'repos', 'skill-evolution', 'SkillLens')
const DEFAULT_PYTHON = path.join(os.homedir(), '.dsh', 'venvs', 'skilllens', 'bin', 'python')

function makeCtx() {
  const registered = new Map()
  const state = { cwd: process.cwd() }
  const ctx = {
    logger: { warn: message => { throw new Error(`unexpected warning: ${message}`) } },
    tools: { register: definition => { registered.set(definition.name, definition) } },
    workingDirectory: { ensure: async () => state.cwd },
    inject: () => {},
  }
  return { ctx, registered, state }
}

const toolNamesOf = registered => [...registered.keys()].sort()
const caller = registered => (name, args, signal = new AbortController().signal) =>
  registered.get(name).execute(args, { agent: {}, signal })

// 1. 注册两个工具，输出 schema 是对象根
const { ctx, registered, state } = makeCtx()
await apply(ctx, {})
assert.deepEqual(toolNamesOf(registered), ['skilllens_export', 'skilllens_extract'])
for (const definition of registered.values()) {
  assert.equal(definition.output.schema.type, 'object')
  assert.equal(typeof definition.output.render, 'function')
  assert.equal(definition.parameters.type, 'object')
  assert.equal(definition.parameters.additionalProperties, false)
}
const call = caller(registered)

// 2. 真实 CLI --help（确认包装的入口与子命令/参数名来自仓库）
assert.ok(existsSync(DEFAULT_PYTHON), `缺少 venv python：${DEFAULT_PYTHON}`)
const helpEnv = { ...process.env, PYTHONPATH: REPO }
const topHelp = spawnSync(DEFAULT_PYTHON, ['-m', 'skilllens', '--help'], { env: helpEnv, encoding: 'utf8' })
assert.equal(topHelp.status, 0, topHelp.stderr)
assert.match(topHelp.stdout, /extract/)
assert.match(topHelp.stdout, /convert/)
assert.match(topHelp.stdout, /infer/)
const extractHelp = spawnSync(DEFAULT_PYTHON, ['-m', 'skilllens', 'extract', '--help'], { env: helpEnv, encoding: 'utf8' })
assert.equal(extractHelp.status, 0, extractHelp.stderr)
assert.match(extractHelp.stdout, /--max-trajectories/)
assert.match(extractHelp.stdout, /--set KEY=VALUE/)
const exportHelp = spawnSync(DEFAULT_PYTHON, [path.join(PLUGIN_DIR, 'scripts', 'export_skills.py'), '--help'], { encoding: 'utf8' })
assert.equal(exportHelp.status, 0, exportHelp.stderr)
assert.match(exportHelp.stdout, /--skill-set/)
assert.match(exportHelp.stdout, /--out-dir/)

// 3. extract 错路径：不联网、不调 LLM，CLI 在构建 config 后立即报输入不存在
const missing = await call('skilllens_extract', { input: '/nonexistent-skilllens-selftest-input.json' })
assert.equal(missing.ok, false)
assert.equal(missing.exitCode, 1)
assert.match(missing.stderr, /Input path does not exist/)
assert.equal(missing.runDir, null)
assert.equal(missing.skillSetPath, null)
assert.equal(missing.skills, null)
assert.equal(missing.parseError, null)

// 4. extract 全量参数拼出的 --set / --max-trajectories 都被 argparse 接受（错误仍是输入不存在而非 usage）
const withOptions = await call('skilllens_extract', {
  input: '/nonexistent-skilllens-selftest-input.json',
  outputDir: 'out',
  model: 'demo-model',
  baseUrl: 'http://127.0.0.1:9/v1',
  apiStyle: 'chat',
  method: 'parallel',
  maxSkills: 2,
  maxTrajectories: 1,
})
assert.equal(withOptions.ok, false)
assert.equal(withOptions.exitCode, 1, withOptions.text)
assert.match(withOptions.stderr, /Input path does not exist/)
assert.doesNotMatch(withOptions.stderr, /usage: skilllens/)

// 5. 参数校验（可读中文错误）
await assert.rejects(() => call('skilllens_extract', {}), /参数 input 必须是非空字符串/)
await assert.rejects(() => call('skilllens_extract', { input: 'x', apiStyle: 'bogus' }), /apiStyle 必须是 chat 或 responses/)
await assert.rejects(() => call('skilllens_extract', { input: 'x', method: 'bogus' }), /method 必须是 parallel 或 sequential/)
await assert.rejects(() => call('skilllens_extract', { input: 'x', maxSkills: 0 }), /maxSkills 必须是正整数/)
await assert.rejects(() => call('skilllens_extract', { input: 'x', maxTrajectories: -1 }), /maxTrajectories 必须是非负整数/)
await assert.rejects(() => call('skilllens_extract', { input: 'x', timeoutMs: 0 }), /timeoutMs 必须是正整数/)
await assert.rejects(() => call('skilllens_export', {}), /参数 skillSet 必须是非空字符串/)
await assert.rejects(() => call('skilllens_export', { skillSet: 'x', timeoutMs: 0 }), /timeoutMs 必须是正整数/)

// 6. export 端到端（临时目录、相对路径、默认 outDir、覆盖语义）
const work = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-skilllens-selftest-'))
state.cwd = work
const skillSetData = {
  skills: [
    {
      name: 'demo-skill',
      description: '示例技能："带引号"\n与换行',
      body: '# Demo\n\n做一件事。\n',
      references: [{ filename: 'REFERENCE.md', content: 'ref content\n' }],
      scripts: [{ filename: 'run.sh', content: '#!/bin/sh\necho hi\n' }],
    },
    {
      name: 'second-skill',
      description: '第二个技能',
      body: 'Second body',
    },
  ],
}
try {
  const write = async (relative, text) => {
    const target = path.join(work, relative)
    await fs.mkdir(path.dirname(target), { recursive: true })
    await fs.writeFile(target, text)
  }
  await write('skill_set.json', JSON.stringify(skillSetData, null, 2))

  const exported = await call('skilllens_export', { skillSet: 'skill_set.json' })
  assert.equal(exported.ok, true, exported.text)
  assert.equal(exported.outDir, path.join(work, 'skill_set-skills'))
  assert.equal(exported.skillSet, path.join(work, 'skill_set.json'))
  assert.equal(exported.exported.length, 2)
  const [demo, second] = exported.exported
  assert.equal(demo.name, 'demo-skill')
  assert.equal(demo.overwritten, false)
  assert.equal(demo.skillMd, path.join(work, 'skill_set-skills', 'demo-skill', 'SKILL.md'))
  assert.equal(second.name, 'second-skill')
  const md = await fs.readFile(demo.skillMd, 'utf8')
  assert.match(md, /^---\nname: demo-skill\ndescription: "示例技能：\\"带引号\\"\\n与换行"\n---\n\n# Demo/)
  assert.equal(await fs.readFile(path.join(work, 'skill_set-skills', 'demo-skill', 'references', 'REFERENCE.md'), 'utf8'), 'ref content\n')
  assert.equal(await fs.readFile(path.join(work, 'skill_set-skills', 'demo-skill', 'scripts', 'run.sh'), 'utf8'), '#!/bin/sh\necho hi\n')
  assert.ok(!existsSync(path.join(work, 'skill_set-skills', 'second-skill', 'references')))
  assert.match(md, /做一件事/)

  // 再跑一次：已有目录标记 overwritten=true 且仍成功
  const again = await call('skilllens_export', { skillSet: 'skill_set.json' })
  assert.equal(again.ok, true, again.text)
  assert.equal(again.exported[0].overwritten, true)

  // 显式 outDir（相对会话工作目录）
  const custom = await call('skilllens_export', { skillSet: 'skill_set.json', outDir: 'custom-out' })
  assert.equal(custom.ok, true, custom.text)
  assert.equal(custom.outDir, path.join(work, 'custom-out'))
  assert.ok(existsSync(path.join(work, 'custom-out', 'demo-skill', 'SKILL.md')))

  // 不存在的 skill_set：退出码 1，结构字段为 null，错误可读
  const missingSet = await call('skilllens_export', { skillSet: 'no-such-skill-set.json' })
  assert.equal(missingSet.ok, false)
  assert.equal(missingSet.exitCode, 1)
  assert.equal(missingSet.exported, null)
  assert.match(missingSet.stderr, /skill_set 文件不存在/)

  // 非法技能名（路径穿越）被拒绝
  await write('bad-name.json', JSON.stringify({ skills: [{ name: '../escape', description: 'bad', body: 'x' }] }))
  const badName = await call('skilllens_export', { skillSet: 'bad-name.json', outDir: 'bad-out' })
  assert.equal(badName.ok, false)
  assert.equal(badName.exitCode, 1)
  assert.match(badName.stderr, /name 不合法/)
  assert.ok(!existsSync(path.join(work, 'escape')))

  // references 文件名路径穿越被拒绝
  await write('bad-file.json', JSON.stringify({ skills: [{ name: 'bad-file-skill', description: 'd', body: 'x', references: [{ filename: '../../evil.md', content: 'x' }] }] }))
  const badFile = await call('skilllens_export', { skillSet: 'bad-file.json', outDir: 'bad-file-out' })
  assert.equal(badFile.ok, false)
  assert.equal(badFile.exitCode, 1)
  assert.match(badFile.stderr, /filename 不合法/)
  assert.ok(!existsSync(path.join(work, 'evil.md')))

  // 目标技能目录是软链接：拒绝写入，不碰软链目标
  await write('protected/SKILL.md', 'do not touch\n')
  await fs.mkdir(path.join(work, 'linked-out'), { recursive: true })
  await fs.symlink(path.join(work, 'protected'), path.join(work, 'linked-out', 'demo-skill'))
  const viaLink = await call('skilllens_export', { skillSet: 'skill_set.json', outDir: 'linked-out' })
  assert.equal(viaLink.ok, false)
  assert.equal(viaLink.exitCode, 1)
  assert.match(viaLink.stderr, /软链接/)
  assert.equal(await fs.readFile(path.join(work, 'protected', 'SKILL.md'), 'utf8'), 'do not touch\n')

  // 6b. 默认模型/端点走本机 API 池：省略参数用插件默认，显式参数与插件配置可覆盖；假 python 只记录 argv、不联网
  const capture = path.join(work, 'capture-python.sh')
  const argvFile = path.join(work, 'captured-argv.txt')
  const envFile = path.join(work, 'captured-env.txt')
  await fs.writeFile(capture, '#!/bin/sh\n: > "' + argvFile + '"\nfor a in "$@"; do printf \'%s\\n\' "$a" >> "' + argvFile + '"; done\nprintf \'all_proxy=[%s]\\nNO_PROXY=[%s]\\nno_proxy=[%s]\\n\' "$all_proxy" "$NO_PROXY" "$no_proxy" > "' + envFile + '"\nexit 1\n')
  await fs.chmod(capture, 0o755)
  const defaultCtx = makeCtx()
  await apply(defaultCtx.ctx, { python: capture })
  defaultCtx.state.cwd = work
  const defaultCall = caller(defaultCtx.registered)
  const prevAllProxy = process.env.all_proxy
  process.env.all_proxy = 'socks5://selftest.invalid:1080'
  let defaultRun
  try {
    defaultRun = await defaultCall('skilllens_extract', { input: 'missing.json' })
  } finally {
    if (prevAllProxy === undefined) delete process.env.all_proxy
    else process.env.all_proxy = prevAllProxy
  }
  assert.equal(defaultRun.ok, false)
  assert.match(defaultRun.text, /退出码 1/)
  const childEnv = await fs.readFile(envFile, 'utf8')
  assert.match(childEnv, /^all_proxy=\[\]$/m)
  assert.match(childEnv, /^NO_PROXY=\[localhost,127\.0\.0\.1,::1\]$/m)
  const defaultArgv = (await fs.readFile(argvFile, 'utf8')).trim().split('\n')
  assert.ok(defaultArgv.includes('llm.provider=vllm'))
  assert.ok(defaultArgv.includes('llm.api_style=chat'))
  assert.ok(defaultArgv.includes('llm.model=auto'))
  assert.ok(defaultArgv.includes('llm.base_url=http://127.0.0.1:10003/v1'))
  await defaultCall('skilllens_extract', { input: 'missing.json', model: 'auto-bg', baseUrl: 'http://127.0.0.1:9/v1' })
  const overrideArgv = (await fs.readFile(argvFile, 'utf8')).trim().split('\n')
  assert.ok(overrideArgv.includes('llm.model=auto-bg'))
  assert.ok(overrideArgv.includes('llm.base_url=http://127.0.0.1:9/v1'))
  const customCtx = makeCtx()
  await apply(customCtx.ctx, { python: capture, model: 'custom-model', baseUrl: 'http://127.0.0.1:8/v1' })
  customCtx.state.cwd = work
  await caller(customCtx.registered)('skilllens_extract', { input: 'missing.json' })
  const customArgv = (await fs.readFile(argvFile, 'utf8')).trim().split('\n')
  assert.ok(customArgv.includes('llm.model=custom-model'))
  assert.ok(customArgv.includes('llm.base_url=http://127.0.0.1:8/v1'))

  // 7. 超时 / 取消（用假 python 包装脚本，不依赖真实抽取耗时）
  const slow = path.join(work, 'slow-python.sh')
  await fs.writeFile(slow, '#!/bin/sh\nexec sleep 5\n')
  await fs.chmod(slow, 0o755)
  const fake = makeCtx()
  await apply(fake.ctx, { python: slow, timeoutMs: 1000, maxTimeoutMs: 5000 })
  fake.state.cwd = work
  const fakeCall = caller(fake.registered)
  const timedOut = await fakeCall('skilllens_export', { skillSet: 'skill_set.json', timeoutMs: 50 })
  assert.equal(timedOut.ok, false)
  assert.equal(timedOut.timedOut, true)
  assert.match(timedOut.text, /超时/)

  const controller = new AbortController()
  const pending = fakeCall('skilllens_export', { skillSet: 'skill_set.json' }, controller.signal)
  controller.abort()
  await assert.rejects(() => pending, error => error.name === 'AbortError')
} finally {
  await fs.rm(work, { recursive: true, force: true })
}

// 8. 装载期配置校验
const brokenCtx = { ...makeCtx().ctx, tools: { register: () => {} } }
await assert.rejects(() => apply(brokenCtx, { timeoutMs: -1 }), /timeoutMs 必须是正数/)
await assert.rejects(() => apply(brokenCtx, { timeoutMs: 2000, maxTimeoutMs: 1000 }), /maxTimeoutMs 不能小于/)
await assert.rejects(() => apply(brokenCtx, { python: '' }), /config.python 必须是非空字符串/)
await assert.rejects(() => apply(brokenCtx, { repo: '' }), /config.repo 必须是非空字符串/)
await assert.rejects(() => apply(brokenCtx, { model: '' }), /config.model 必须是非空字符串/)
await assert.rejects(() => apply(brokenCtx, { baseUrl: '' }), /config.baseUrl 必须是非空字符串/)

console.log('dsh-skilllens selftest 通过：两个工具 + CLI --help + 错路径/参数校验 + 默认 API 池模型/端点 + export 端到端/防穿越/防软链 + 超时/取消 + 配置校验')
