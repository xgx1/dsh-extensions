#!/usr/bin/env node
// dsh-skillevaluator 自测：不起真实 skillevaluator 二进制，用夹具伪 CLI 验证
// 参数拼装、结果封装、超时/取消/截断/启动失败、配置与参数校验。
//
// 运行：node test/selftest.mjs（POSIX 全量；Windows 上跳过依赖可执行伪 CLI 的用例）
import { mkdtempSync, writeFileSync, chmodSync, readFileSync, existsSync, rmSync } from 'node:fs'
import { tmpdir, homedir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PLUGIN = path.dirname(HERE)
const { apply } = await import(path.join(PLUGIN, 'index.js'))

let failures = 0
let passed = 0
function check(name, cond, detail = '') {
  if (cond) { passed++; console.log(`  ok   ${name}`) }
  else { failures++; console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ''}`) }
}
async function expectReject(promise, pattern, name) {
  try {
    await promise
    check(name, false, '应当 reject 却 resolve 了')
  } catch (error) {
    check(name, pattern.test(String(error?.message ?? error)), `got: ${error?.message}`)
  }
}

const POSIX = process.platform !== 'win32'
const tmp = mkdtempSync(path.join(tmpdir(), 'skilleval-test-'))
process.on('exit', () => { try { rmSync(tmp, { recursive: true, force: true }) } catch {} })

// 伪 skillevaluator：记录 argv/cwd/NO_COLOR，按 FAKE_MODE 决定行为。
const fakeBin = path.join(tmp, 'fake-skillevaluator')
if (POSIX) {
  writeFileSync(fakeBin, [
    '#!/usr/bin/env node',
    'import { appendFileSync } from "node:fs"',
    'const mode = process.env.FAKE_MODE || "ok"',
    'const NL = String.fromCharCode(10)',
    'appendFileSync(process.env.FAKE_LOG, JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd(), noColor: process.env.NO_COLOR }) + NL)',
    'if (mode === "sleep") { setTimeout(() => {}, 10000) }',
    'else if (mode === "fail") { process.stderr.write("boom from fake" + NL); process.exit(3) }',
    'else if (mode === "huge") { process.stdout.write("x".repeat(5000) + NL); process.exit(0) }',
    'else { process.stdout.write("fake ok " + process.argv.slice(2).join("|") + NL); process.exit(0) }',
  ].join('\n'))
  chmodSync(fakeBin, 0o755)
}
const logPath = path.join(tmp, 'calls.log')

function readCalls() {
  if (!existsSync(logPath)) return []
  return readFileSync(logPath, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
}
function lastCall() { const c = readCalls(); return c[c.length - 1] }

async function setup(rawConfig) {
  const registered = []
  const ctx = {
    tools: { register(tool) { registered.push(tool) } },
    workingDirectory: { async ensure() { return tmp } },
  }
  await apply(ctx, rawConfig)
  const byName = Object.fromEntries(registered.map(t => [t.name, t]))
  return { registered, byName }
}
const exec = { agent: {}, signal: undefined }

function setFakeEnv(mode) {
  process.env.FAKE_LOG = logPath
  process.env.FAKE_MODE = mode
}

console.log('1. 注册四个工具，schema 完整')
{
  const { registered, byName } = await setup({ binary: fakeBin, profilesDir: '/fake/profiles', timeoutMs: 2000, maxTimeoutMs: 5000, maxOutputBytes: 1024 })
  check('注册 4 个工具', registered.length === 4, registered.map(t => t.name).join(','))
  for (const name of ['skill_harness_check', 'skill_quality_check', 'skill_tier1', 'skill_tier2']) {
    const tool = byName[name]
    check(`${name} 已注册且有 execute`, Boolean(tool?.execute), '')
    const required = tool?.output?.schema?.required ?? []
    check(`${name} 输出 schema 必备字段齐全`, ['command', 'ok', 'exitCode', 'timedOut', 'stdout', 'stderr', 'truncated', 'text'].every(k => required.includes(k)), required.join(','))
    check(`${name} render 只输出 text 块`, JSON.stringify(tool.output.render({}, { text: 'hello' })) === JSON.stringify([{ type: 'text', text: 'hello' }]), '')
  }
}

console.log('2. 配置与参数校验')
{
  const ctx = { tools: { register() {} }, workingDirectory: { async ensure() { return tmp } } }
  await expectReject(apply(ctx, { binary: '' }), /config\.binary/, '空 binary 被拒绝')
  await expectReject(apply(ctx, { binary: 'x', timeoutMs: 0 }), /config\.timeoutMs/, 'timeoutMs=0 被拒绝')
  await expectReject(apply(ctx, { binary: 'x', timeoutMs: 100, maxTimeoutMs: 50 }), /maxTimeoutMs/, 'maxTimeoutMs < timeoutMs 被拒绝')
  await expectReject(apply(ctx, { binary: 'x', maxOutputBytes: -1 }), /maxOutputBytes/, '负 maxOutputBytes 被拒绝')
  const { byName } = await setup({ binary: fakeBin, profilesDir: '/fake/profiles', timeoutMs: 2000, maxTimeoutMs: 5000, maxOutputBytes: 1024 })
  await expectReject(byName.skill_harness_check.execute({}, exec), /path/, '缺 path 被拒绝')
  await expectReject(byName.skill_tier1.execute({ path: '   ' }, exec), /path/, '空白 path 被拒绝')
  await expectReject(byName.skill_tier1.execute({ path: '/p', timeoutMs: 0 }, exec), /timeoutMs/, 'timeoutMs=0 被拒绝')
  await expectReject(byName.skill_tier1.execute({ path: '/p', timeoutMs: 1.5 }, exec), /timeoutMs/, '非整数 timeoutMs 被拒绝')
  await expectReject(byName.skill_quality_check.execute({ path: '/p', minScore: 101 }, exec), /minScore/, 'minScore>100 被拒绝')
  await expectReject(byName.skill_tier2.execute({ path: '/p', catalog: '   ' }, exec), /catalog/, '空白 catalog 被拒绝')
}

if (!POSIX) {
  console.log('非 POSIX 平台：跳过依赖可执行伪 CLI 的用例')
  console.log(`\nSELFTEST: ${passed} passed, ${failures} failed`)
  process.exit(failures === 0 ? 0 : 1)
}

const cfg = { binary: fakeBin, profilesDir: '/fake/profiles', timeoutMs: 800, maxTimeoutMs: 2000, maxOutputBytes: 1024 }
{ // 父进程 env 影响 runProcess 传递的 env
  setFakeEnv('ok')
}

console.log('3. 成功调用与 argv 拼装')
{
  const { byName } = await setup(cfg)
  const r1 = await byName.skill_harness_check.execute({ path: '/skills/foo' }, exec)
  check('harness_check ok', r1.ok === true && r1.exitCode === 0 && r1.timedOut === false, JSON.stringify(r1))
  let call = lastCall()
  check('harness_check argv（默认不带 -v）', JSON.stringify(call.argv) === JSON.stringify(['harness-check', '/skills/foo', '--harness', 'dsh', '--harness-profiles', '/fake/profiles']), JSON.stringify(call.argv))
  check('cwd 来自 workingDirectory.ensure', call.cwd === tmp, call.cwd)
  check('NO_COLOR=1 传给子进程', call.noColor === '1', String(call.noColor))
  await byName.skill_harness_check.execute({ path: '/skills/foo', verbose: true }, exec)
  check('harness_check verbose 追加 -v', lastCall().argv.includes('-v'), JSON.stringify(lastCall().argv))

  const r2 = await byName.skill_quality_check.execute({ path: '/skills/foo', minScore: 60 }, exec)
  check('quality_check ok', r2.ok === true, JSON.stringify(r2))
  check('quality_check argv', JSON.stringify(lastCall().argv) === JSON.stringify(['quality-check', '/skills/foo', '-r', 'cli', '--min-score', '60']), JSON.stringify(lastCall().argv))
  await byName.skill_quality_check.execute({ path: '/skills/foo' }, exec)
  check('quality_check 无 minScore 时不传 --min-score', !lastCall().argv.includes('--min-score'), JSON.stringify(lastCall().argv))

  const r3 = await byName.skill_tier1.execute({ path: '/skills/foo' }, exec)
  check('tier1 ok', r3.ok === true, JSON.stringify(r3))
  check('tier1 argv', JSON.stringify(lastCall().argv) === JSON.stringify(['tier1', '/skills/foo', '--no-llm', '-r', 'cli']), JSON.stringify(lastCall().argv))

  const r4 = await byName.skill_tier2.execute({ path: '/skills/foo', catalog: '/cat.json' }, exec)
  check('tier2 ok', r4.ok === true, JSON.stringify(r4))
  check('tier2 argv 带 catalog', JSON.stringify(lastCall().argv) === JSON.stringify(['tier2', '/skills/foo', '-r', 'cli', '--catalog', '/cat.json']), JSON.stringify(lastCall().argv))
  await byName.skill_tier2.execute({ path: '/skills/foo' }, exec)
  check('tier2 无 catalog 时不传', JSON.stringify(lastCall().argv) === JSON.stringify(['tier2', '/skills/foo', '-r', 'cli']), JSON.stringify(lastCall().argv))
}

console.log('4. profilesDir 默认值与 ~ 展开')
{
  const { byName } = await setup({ binary: fakeBin, timeoutMs: 2000, maxTimeoutMs: 5000 })
  await byName.skill_harness_check.execute({ path: '/s' }, exec)
  const argv = lastCall().argv
  check('默认 profilesDir 指向插件自带 profiles', argv[argv.indexOf('--harness-profiles') + 1] === path.join(PLUGIN, 'profiles'), argv.join(' '))
  const { byName: b2 } = await setup({ binary: fakeBin, profilesDir: '~/my-profiles', timeoutMs: 2000, maxTimeoutMs: 5000 })
  await b2.skill_harness_check.execute({ path: '/s' }, exec)
  const argv2 = lastCall().argv
  check('profilesDir 的 ~ 展开为 homedir', argv2[argv2.indexOf('--harness-profiles') + 1] === path.join(homedir(), 'my-profiles'), argv2.join(' '))
}

console.log('5. 非零退出、超时、截断、启动失败')
{
  const { byName } = await setup(cfg)
  setFakeEnv('fail')
  const rf = await byName.skill_tier1.execute({ path: '/s' }, exec)
  check('非零退出 ok=false', rf.ok === false && rf.exitCode === 3, JSON.stringify(rf))
  check('失败文本含退出码与 stderr', rf.text.includes('失败：退出码 3') && rf.stderr.includes('boom from fake'), rf.text)

  setFakeEnv('sleep')
  const t0 = Date.now()
  const rt = await byName.skill_tier1.execute({ path: '/s', timeoutMs: 999999 }, exec)
  const elapsed = Date.now() - t0
  check('超时 ok=false 且 timedOut=true', rt.ok === false && rt.timedOut === true, JSON.stringify(rt))
  check('超时消息含上限值', rt.text.includes('超时') && rt.text.includes('2000ms'), rt.text)
  check('timeoutMs 被钳到 maxTimeoutMs（未等 999999ms）', elapsed < 4000, `${elapsed}ms`)

  setFakeEnv('huge')
  const rh = await byName.skill_tier1.execute({ path: '/s' }, exec)
  check('超大输出被截断标记', rh.truncated === true && rh.ok === true, JSON.stringify(rh))
  check('截断文本含说明与上限', rh.stdout.includes('超过 1024 上限') && rh.text.includes('截断'), rh.stdout.slice(0, 200))
  setFakeEnv('ok')
}
{
  const { byName } = await setup({ binary: path.join(tmp, 'no-such-binary'), profilesDir: '/p', timeoutMs: 2000, maxTimeoutMs: 5000 })
  const rm = await byName.skill_tier1.execute({ path: '/s' }, exec)
  check('二进制不存在：ok=false，exitCode=null', rm.ok === false && rm.exitCode === null, JSON.stringify(rm))
  check('二进制不存在：说明「无法启动」', rm.stderr.includes('无法启动'), rm.stderr)
}

console.log('6. AbortSignal 取消')
{
  setFakeEnv('sleep')
  const { byName } = await setup({ ...cfg, timeoutMs: 5000, maxTimeoutMs: 8000 })
  const controller = new AbortController()
  const t0 = Date.now()
  const pending = byName.skill_tier1.execute({ path: '/s' }, { agent: {}, signal: controller.signal })
  setTimeout(() => controller.abort(), 100)
  let caught = null
  try { await pending } catch (error) { caught = error }
  check('取消时 reject AbortError', caught?.name === 'AbortError', String(caught))
  check('取消立即生效（未等超时）', Date.now() - t0 < 3000, `${Date.now() - t0}ms`)
  setFakeEnv('ok')
}

console.log(`\nSELFTEST: ${passed} passed, ${failures} failed`)
process.exit(failures === 0 ? 0 : 1)
