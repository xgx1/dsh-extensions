// dsh-darwin 自检：注册形状、随包 skill provider、三个子命令（含超时、错误、参数校验）。
// 运行：node tests/selftest.mjs
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { apply } from '../index.js'

const registered = new Map()
let skillProvider = null
let workCwd = process.cwd()
const ctx = {
  logger: { warn: message => { throw new Error(`unexpected warning: ${message}`) } },
  tools: { register: definition => { registered.set(definition.name, definition) } },
  workingDirectory: { ensure: async () => workCwd },
  inject: (_deps, callback) => callback(ctx),
  skills: { registerProvider: create => { skillProvider = create({ signal: new AbortController().signal, invalidate: () => {} }) } },
}

await apply(ctx, {})

// 1. 三个工具与随包 skill provider 都注册了
assert.deepEqual([...registered.keys()].sort(), ['darwin_check', 'darwin_pair', 'darwin_tally'])
assert.ok(skillProvider, 'bundled skill provider registered')
assert.equal(skillProvider.name, 'dsh-darwin')
const candidates = await skillProvider.list({})
assert.equal(candidates.length, 1)
assert.equal(candidates[0].name, 'darwin-skill')
assert.match(candidates[0].description, /达尔文/)
const skill = await skillProvider.get(candidates[0], {})
assert.ok(skill.content.includes('Darwin Skill 3.0'))
assert.ok(existsSync(candidates[0].path))

const tool = name => registered.get(name)
const call = async (name, args, signal = new AbortController().signal) =>
  tool(name).execute(args, { agent: {}, signal })

// 2. 输出里包含可读 text，schema 是对象根
for (const definition of registered.values()) {
  assert.equal(definition.output.schema.type, 'object')
  assert.equal(typeof definition.output.render, 'function')
}

// 3. darwin_check 自测：本机 ~/.dsh/skills/tdd（软链，脚本按 resolve() 读）
const tddPath = path.join(os.homedir(), '.dsh', 'skills', 'tdd')
const tdd = await call('darwin_check', { paths: [tddPath] })
assert.equal(tdd.ok, true, tdd.text)
assert.equal(tdd.exitCode, 0)
assert.match(tdd.text, /体检 1 个 skill/)
assert.match(tdd.text, /\btdd\b/)
assert.equal(tdd.skills, null)

const tddJson = await call('darwin_check', { paths: [tddPath], json: true })
assert.equal(tddJson.ok, true)
assert.equal(tddJson.skills.length, 1)
assert.equal(tddJson.skills[0].skill, 'tdd')
assert.equal(tddJson.skills[0].errors.length, 0)
assert.equal(tddJson.skills[0].warnings.length, 0)
assert.equal(tddJson.skills[0].info.length, 1)
assert.match(tddJson.skills[0].info[0], /test-prompts\.json/)
assert.equal(typeof tddJson.skills[0].lines, 'number')
assert.equal(typeof tddJson.skills[0].desc_chars, 'number')

// 4. 错误可读：不存在的目录 → 退出码 1 + stderr 原文进 text
const missing = await call('darwin_check', { paths: ['/nonexistent-darwin-selftest-dir'] })
assert.equal(missing.ok, false)
assert.equal(missing.exitCode, 1)
assert.match(missing.text, /失败：退出码 1/)
assert.match(missing.stderr, /没找到 SKILL\.md/)

// 5. pair + tally 端到端（临时目录，seed 固定）
const work = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-darwin-selftest-'))
workCwd = work
try {
  const write = async (relative, text) => {
    const target = path.join(work, relative)
    await fs.mkdir(path.dirname(target), { recursive: true })
    await fs.writeFile(target, text)
  }
  await write('a/t1/answer.md', '旧版答案\n')
  await write('a/t1/transcript.md', '执行记录不该出现\n')
  await write('b/t1/answer.md', '新版答案\n')
  await write('old/SKILL.md', 'old skill\n'.repeat(20))
  await write('new/SKILL.md', 'new skill\n'.repeat(10))

  const paired = await call('darwin_pair', { a: 'a', b: 'b', out: 'blind', key: 'keys/lift.json', judges: 1, seed: 1 })
  assert.equal(paired.ok, true, paired.text)
  assert.equal(paired.judges, 1)
  assert.equal(paired.blindDirs.length, 1)
  assert.equal(paired.blindDirs[0], path.join(work, 'blind', 'j1'))
  assert.ok(existsSync(path.join(paired.blindDirs[0], 't1', 'A', 'answer.md')))
  assert.ok(!existsSync(path.join(paired.blindDirs[0], 't1', 'A', 'transcript.md')))
  assert.ok(existsSync(paired.key))
  const key = JSON.parse(await fs.readFile(paired.key, 'utf8'))
  const bLabel = key.j1.t1.A === 'b' ? 'A' : 'B'
  await write('votes/j1.json', JSON.stringify([{ test: 't1', prefer: bLabel, margin: 'clear', A_checks_passed: 1, B_checks_passed: 2, fact_claim: '新版第 2 步引用的 scripts/sync.py 不存在' }]))
  const tallied = await call('darwin_tally', { key: 'keys/lift.json', votes: 'votes', oldSkill: 'old/SKILL.md', newSkill: 'new/SKILL.md' })
  assert.equal(tallied.ok, true, tallied.text)
  assert.equal(tallied.verdict, 'keep')
  assert.equal(tallied.verdictReason, '严格更好')
  assert.match(tallied.text, /裁决：keep（严格更好）/)
  assert.match(tallied.text, /fact|事实性指控/)

  // 6. 投票不足 → 脚本退出 2，verdict 为 null，错误可读
  const badVotes = await call('darwin_tally', { key: paired.key, votes: 'no-such-votes' })
  assert.equal(badVotes.ok, false)
  assert.equal(badVotes.verdict, null)
  assert.match(badVotes.stderr, /投票文件缺失/)

  // 7. 超时可配：per-call timeoutMs 覆盖，触发后 timedOut=true 且进程被杀
  const timedOut = await call('darwin_check', { paths: [tddPath], timeoutMs: 1 })
  assert.equal(timedOut.ok, false)
  assert.equal(timedOut.timedOut, true)
  assert.match(timedOut.text, /超时/)

  // 8. 参数校验：错误信息可读
  await assert.rejects(() => call('darwin_check', { paths: [] }), /paths 必须是非空字符串数组/)
  await assert.rejects(() => call('darwin_pair', { a: 'a' }), /参数 b 必须是非空字符串/)
  await assert.rejects(() => call('darwin_tally', { key: 'k', votes: 'v', timeoutMs: 0 }), /timeoutMs 必须是正整数/)

  // 9. exec.signal 取消 → AbortError
  const controller = new AbortController()
  const controllerSignal = controller.signal
  const pending = call('darwin_check', { paths: [tddPath] }, controllerSignal)
  controller.abort()
  await assert.rejects(() => pending, error => error.name === 'AbortError')
} finally {
  await fs.rm(work, { recursive: true, force: true })
}

// 10. 配置校验：非法 timeoutMs 在装载期就抛
const brokenCtx = { ...ctx, tools: { register: () => {} }, skills: undefined }
await assert.rejects(() => apply(brokenCtx, { timeoutMs: -1 }), /timeoutMs 必须是正数/)
await assert.rejects(() => apply(brokenCtx, { timeoutMs: 2000, maxTimeoutMs: 1000 }), /maxTimeoutMs 不能小于/)

console.log('dsh-darwin selftest 通过：三个工具 + 随包 skill provider + check/pair/tally/超时/取消/参数校验')
