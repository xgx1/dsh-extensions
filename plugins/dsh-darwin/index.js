/**
 * dsh-darwin — 把 darwin-skill（达尔文.skill 3.0）的三个确定性子命令
 * （check / pair / tally）包成 DSH host 工具：darwin_check、darwin_pair、darwin_tally。
 *
 * 子进程直接跑 `python3 <script> <子命令> ...`，不经过 shell；相对路径以会话工作目录为基准，
 * 超时与输出上限来自插件配置（可被单次调用的 timeoutMs 覆盖）。随包带一份 darwin-skill 技能
 * （skills/darwin-skill/，来源与同步方式见 README），并在 skills 服务在场时注册成 bundled provider，
 * 不需要改 ~/.dsh/skills。
 * @module dsh-darwin
 */
import { spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const name = 'dsh-darwin'
export const inject = ['tools', 'workingDirectory']

const HERE = path.dirname(fileURLToPath(import.meta.url))
const BUNDLED_SKILL_DIR = path.join(HERE, 'skills', 'darwin-skill')
const BUNDLED_SCRIPT = path.join(BUNDLED_SKILL_DIR, 'scripts', 'darwin.py')
const SKILL_PROVIDER = 'dsh-darwin'
const SKILL_RANK = 600

const CONFIG_DEFAULTS = {
  python: 'python3',
  script: BUNDLED_SCRIPT,
  timeoutMs: 120_000,
  maxTimeoutMs: 600_000,
  maxOutputBytes: 262_144,
  registerSkill: true,
}

/** 合并并校验插件配置；非法字段直接抛错，避免带着坏配置静默跑。 */
function resolveConfig(raw) {
  const config = { ...CONFIG_DEFAULTS }
  if (raw === undefined || raw === null) return config
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new Error('dsh-darwin: config 必须是对象')
  if (raw.python !== undefined) {
    if (typeof raw.python !== 'string' || raw.python.trim() === '') throw new Error('dsh-darwin: config.python 必须是非空字符串')
    config.python = raw.python
  }
  if (raw.script !== undefined) {
    if (typeof raw.script !== 'string' || raw.script.trim() === '') throw new Error('dsh-darwin: config.script 必须是非空字符串')
    config.script = expandHome(raw.script)
  }
  for (const key of ['timeoutMs', 'maxTimeoutMs', 'maxOutputBytes']) {
    if (raw[key] === undefined) continue
    if (typeof raw[key] !== 'number' || !Number.isFinite(raw[key]) || raw[key] <= 0) {
      throw new Error(`dsh-darwin: config.${key} 必须是正数`)
    }
    config[key] = Math.floor(raw[key])
  }
  if (config.maxTimeoutMs < config.timeoutMs) {
    throw new Error('dsh-darwin: config.maxTimeoutMs 不能小于 config.timeoutMs')
  }
  if (raw.registerSkill !== undefined) {
    if (typeof raw.registerSkill !== 'boolean') throw new Error('dsh-darwin: config.registerSkill 必须是布尔值')
    config.registerSkill = raw.registerSkill
  }
  return config
}

function expandHome(value) {
  if (value === '~') return homedir()
  if (value.startsWith('~/') || value.startsWith('~\\')) return path.join(homedir(), value.slice(2))
  return value
}

/** 合并 stdout/stderr，超过上限时保留头尾、标出总字节数。 */
function clipOutput(text, maxBytes) {
  const bytes = Buffer.byteLength(text, 'utf8')
  if (bytes <= maxBytes) return { text, truncated: false }
  const buffer = Buffer.from(text, 'utf8')
  const half = Math.floor(maxBytes / 2)
  const head = buffer.subarray(0, half).toString('utf8')
  const tail = buffer.subarray(buffer.length - half).toString('utf8')
  return {
    text: `${head}\n…[输出共 ${bytes} 字节，超过 ${maxBytes} 字节上限，中间已截断]…\n${tail}`,
    truncated: true,
  }
}

/**
 * 起一个 python 子进程并等它退出；超时或 exec.signal 取消时 SIGKILL。
 * 取消抛名字为 AbortError 的 Error，让宿主按取消记账；其余结果（含启动失败）都落到返回值里。
 */
function runProcess(argv, options) {
  return new Promise((resolve, reject) => {
    let child
    try {
      child = spawn(options.python, [options.script, ...argv], {
        cwd: options.cwd,
        env: { ...process.env, PYTHONIOENCODING: 'utf-8' },
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    } catch (error) {
      resolve({ exitCode: null, stdout: '', stderr: `无法启动 ${options.python}：${error.message}`, timedOut: false })
      return
    }
    let stdout = ''
    let stderr = ''
    let timedOut = false
    let aborted = false
    let settled = false
    const kill = () => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    }
    const timer = setTimeout(() => { timedOut = true; kill() }, options.timeoutMs)
    const onAbort = () => { aborted = true; kill() }
    const settle = value => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      options.signal?.removeEventListener('abort', onAbort)
      if (aborted) {
        const error = new Error('darwin 调用已取消')
        error.name = 'AbortError'
        reject(error)
        return
      }
      resolve(value)
    }
    if (options.signal?.aborted) onAbort()
    else options.signal?.addEventListener('abort', onAbort, { once: true })
    child.stdout.on('data', chunk => { stdout += chunk.toString('utf8') })
    child.stderr.on('data', chunk => { stderr += chunk.toString('utf8') })
    child.on('error', error => settle({
      exitCode: null,
      stdout,
      stderr: `${stderr}${stderr === '' ? '' : '\n'}无法启动 ${options.python}：${error.message}`,
      timedOut,
    }))
    child.on('close', code => settle({ exitCode: code, stdout, stderr, timedOut }))
  })
}

/** 从 collect 值拼出模型/程序两用的统一结果对象。 */
function finish(command, run, timeoutMs, maxOutputBytes, extras) {
  const out = clipOutput(run.stdout, maxOutputBytes)
  const err = clipOutput(run.stderr, maxOutputBytes)
  const ok = run.exitCode === 0 && !run.timedOut
  const parts = []
  if (run.timedOut) parts.push(`[${command} 超时：超过 ${timeoutMs}ms，已终止子进程]`)
  else if (run.exitCode !== 0) parts.push(`[${command} 失败：退出码 ${run.exitCode ?? 'null'}]`)
  if (out.text.trim() !== '') parts.push(out.text.trimEnd())
  if (err.text.trim() !== '') parts.push(`[stderr]\n${err.text.trimEnd()}`)
  if (parts.length === 0) parts.push(`[${command}] 已执行，退出码 0（无输出）`)
  return {
    command,
    ok,
    exitCode: run.exitCode,
    timedOut: run.timedOut,
    stdout: out.text,
    stderr: err.text,
    truncated: out.truncated || err.truncated,
    text: parts.join('\n'),
    ...extras,
  }
}

const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value)

function requireString(args, key) {
  const value = args?.[key]
  if (typeof value !== 'string' || value.trim() === '') throw new Error(`参数 ${key} 必须是非空字符串`)
  return value
}

function optionalString(args, key) {
  const value = args?.[key]
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string' || value.trim() === '') throw new Error(`参数 ${key} 必须是非空字符串（或省略）`)
  return value
}

function optionalBoolean(args, key) {
  const value = args?.[key]
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'boolean') throw new Error(`参数 ${key} 必须是布尔值`)
  return value
}

function optionalInteger(args, key, check, describe) {
  const value = args?.[key]
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'number' || !Number.isInteger(value)) throw new Error(`参数 ${key} 必须是整数`)
  if (check && !check(value)) throw new Error(`参数 ${key} ${describe}`)
  return value
}

function resolveTimeout(args, config) {
  const requested = optionalInteger(args, 'timeoutMs', value => value > 0, '必须是正整数（毫秒）')
  if (requested === undefined) return Math.min(config.timeoutMs, config.maxTimeoutMs)
  return Math.min(requested, config.maxTimeoutMs)
}

async function sessionCwd(ctx, exec) {
  try {
    const cwd = await ctx.workingDirectory.ensure(exec.agent, exec.signal)
    if (typeof cwd === 'string' && cwd !== '') return cwd
  } catch (error) {
    if (error?.name === 'AbortError') throw error
    // 拿不到会话工作目录就退回进程 cwd：相对路径仍按调用方进程解释，不静默换绝对路径。
  }
  return process.cwd()
}

const OUT_INT_OR_NULL = { oneOf: [{ type: 'integer' }, { type: 'null' }] }
const OUT_STR_OR_NULL = { oneOf: [{ type: 'string' }, { type: 'null' }] }

const COMMON_OUTPUT_PROPERTIES = {
  command: { type: 'string' },
  ok: { type: 'boolean', description: '退出码为 0 且未超时。' },
  exitCode: OUT_INT_OR_NULL,
  timedOut: { type: 'boolean' },
  stdout: { type: 'string' },
  stderr: { type: 'string' },
  truncated: { type: 'boolean', description: 'stdout 或 stderr 超过插件配置 maxOutputBytes，已保留头尾。' },
  text: { type: 'string', description: '给模型看的可读文本：状态行 + stdout + stderr。' },
}

function objectSchema(properties, required) {
  return { type: 'object', additionalProperties: false, properties, required: required ?? Object.keys(properties) }
}

const CHECK_OUTPUT_SCHEMA = objectSchema({
  ...COMMON_OUTPUT_PROPERTIES,
  skills: {
    oneOf: [
      {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: true,
          properties: {
            skill: { type: 'string' },
            path: { type: 'string' },
            errors: { type: 'array', items: { type: 'string' } },
            warnings: { type: 'array', items: { type: 'string' } },
            info: { type: 'array', items: { type: 'string' } },
            lines: { type: 'integer' },
            bytes: { type: 'integer' },
            desc_chars: { type: 'integer' },
            tests: { type: 'integer' },
          },
        },
      },
      { type: 'null' },
    ],
  },
  parseError: OUT_STR_OR_NULL,
},
Object.keys(COMMON_OUTPUT_PROPERTIES).concat(['skills', 'parseError']))

const PAIR_OUTPUT_SCHEMA = objectSchema({
  ...COMMON_OUTPUT_PROPERTIES,
  out: { type: 'string', description: '传给 --out 的目录（已按会话工作目录解析为绝对路径）。' },
  key: { type: 'string', description: '传给 --key 的密钥文件（已按会话工作目录解析为绝对路径）。' },
  judges: { type: 'integer' },
  blindDirs: { type: 'array', items: { type: 'string' }, description: '给每位评委的盲评目录 out/j1..out/jN。' },
})

const TALLY_OUTPUT_SCHEMA = objectSchema({
  ...COMMON_OUTPUT_PROPERTIES,
  verdict: { oneOf: [{ type: 'string', enum: ['keep', 'revert'] }, { type: 'null' }], description: '从脚本输出「裁决：keep/revert（…）」解析；没给 --old-skill/--new-skill 或脚本出错时为 null。' },
  verdictReason: OUT_STR_OR_NULL,
})

const TIMEOUT_PARAM = { type: 'integer', description: '本次调用超时（毫秒），省略用插件配置 timeoutMs，上限为插件配置 maxTimeoutMs。' }

const CHECK_PARAMETERS = {
  type: 'object',
  additionalProperties: false,
  required: ['paths'],
  properties: {
    paths: {
      type: 'array',
      items: { type: 'string' },
      description: '一个或多个 skill 目录，或装着多个 skill 的上级目录（对应 darwin.py check 的位置参数，逐个传）。相对路径以会话工作目录为基准，~ 由脚本展开。',
    },
    json: { type: 'boolean', description: '对应 --json：stdout 为 JSON，结果另把解析后的数组放进 skills。默认 false，返回脚本原样的表格。' },
    verbose: { type: 'boolean', description: '对应 -v：展开所有 skill 的明细（只影响非 JSON 的表格输出）。' },
    top: { type: 'integer', description: '对应 --top：表格里最多展开多少个有错误/警告的 skill，默认 10（只影响非 JSON 的表格输出）。' },
    timeoutMs: TIMEOUT_PARAM,
  },
}

const PAIR_PARAMETERS = {
  type: 'object',
  additionalProperties: false,
  required: ['a', 'b', 'out', 'key'],
  properties: {
    a: { type: 'string', description: '对应 --a：旧版或裸跑的产出目录（下面每条测试一个子目录）。' },
    b: { type: 'string', description: '对应 --b：新版或带 skill 的产出目录。' },
    out: { type: 'string', description: '对应 --out：盲评材料输出目录（给评委看）。' },
    key: { type: 'string', description: '对应 --key：密钥文件路径，不能在 --out 里面。' },
    judges: { type: 'integer', description: '对应 --judges：评委人数，默认 3。' },
    tests: { type: 'string', description: '对应 --tests：只取这些测试 id，逗号分隔。' },
    redact: { type: 'array', items: { type: 'string' }, description: '对应 --redact（可重复）：额外要从产出里抹掉的路径，如 skill 快照目录。' },
    seed: { type: 'integer', description: '对应 --seed：随机种子，固定后 A/B 分配可复现。' },
    timeoutMs: TIMEOUT_PARAM,
  },
}

const TALLY_PARAMETERS = {
  type: 'object',
  additionalProperties: false,
  required: ['key', 'votes'],
  properties: {
    key: { type: 'string', description: '对应 --key：pair 产出的密钥文件。' },
    votes: { type: 'string', description: '对应 --votes：投票目录，内含 j1.json、j2.json……' },
    oldSkill: { type: 'string', description: '对应 --old-skill：旧版 SKILL.md 路径（与 newSkill 同时给才做棘轮裁决）。' },
    newSkill: { type: 'string', description: '对应 --new-skill：新版 SKILL.md 路径。' },
    timeoutMs: TIMEOUT_PARAM,
  },
}

const renderText = (_args, value) => [{ type: 'text', text: value.text }]

/** 解析 SKILL.md 的 YAML frontmatter 里顶层 name/description（折叠/续行按空格并起来）。 */
function parseFrontmatter(raw) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(raw)
  if (!match) return { meta: {}, body: raw }
  const meta = {}
  let key = ''
  for (const line of match[1].split(/\r?\n/)) {
    const pair = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line)
    if (pair) {
      key = pair[1]
      let value = pair[2].trim()
      if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1)
      meta[key] = value
      continue
    }
    if (key && /^\s+\S/.test(line)) meta[key] = meta[key] ? `${meta[key]} ${line.trim()}` : line.trim()
  }
  return { meta, body: raw.slice(match[0].length) }
}

let bundledSkillCache
function readBundledSkill() {
  if (bundledSkillCache !== undefined) return bundledSkillCache
  try {
    const file = path.join(BUNDLED_SKILL_DIR, 'SKILL.md')
    const raw = readFileSync(file, 'utf8')
    const { meta, body } = parseFrontmatter(raw)
    const skillName = String(meta.name ?? '').trim()
    const description = String(meta.description ?? '').trim()
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(skillName) || description === '') {
      bundledSkillCache = null
      return null
    }
    bundledSkillCache = { name: skillName, description, content: body, file }
    return bundledSkillCache
  } catch {
    bundledSkillCache = null
    return null
  }
}

function createBundledSkillProvider() {
  const skill = readBundledSkill()
  if (skill === null) return null
  const resourceBase = { kind: 'directory', path: BUNDLED_SKILL_DIR.split(path.sep).join('/') }
  const summary = {
    name: skill.name,
    description: skill.description,
    invocation: { modelInvocable: true, userInvocable: true },
    source: 'bundled',
    provider: SKILL_PROVIDER,
    resourceBase,
    path: skill.file,
  }
  const candidate = { ...summary, rank: SKILL_RANK, locator: skill.file }
  return {
    name: SKILL_PROVIDER,
    list: async () => [candidate],
    get: async () => ({ ...summary, content: skill.content }),
  }
}

function warn(ctx, message) {
  try { ctx.logger?.warn?.(message) } catch { /* 日志失败不影响工具面 */ }
}

function registerBundledSkill(ctx) {
  const provider = createBundledSkillProvider()
  if (provider === null) {
    warn(ctx, 'dsh-darwin: 随包 skill 未注册（skills/darwin-skill/SKILL.md 缺失或 frontmatter 不合法，不影响三个工具）')
    return
  }
  const mount = c => {
    try { c.skills?.registerProvider?.(() => provider) } catch (error) { warn(ctx, `dsh-darwin: 随包 skill 注册失败：${error?.message ?? error}（不影响三个工具）`) }
  }
  try {
    if (typeof ctx.inject === 'function') ctx.inject(['skills'], mount)
    else if (ctx.skills) mount(ctx)
  } catch (error) {
    warn(ctx, `dsh-darwin: 随包 skill 挂载失败：${error?.message ?? error}（不影响三个工具）`)
  }
}

export async function apply(ctx, rawConfig) {
  const config = resolveConfig(rawConfig)
  const run = (argv, cwd, timeoutMs, signal) => runProcess(argv, { python: config.python, script: config.script, cwd, timeoutMs, signal })

  const checkTool = {
    name: 'darwin_check',
    description: '达尔文.skill 的 E0 零 token 体检（包装 `darwin.py check`）：只读 skill 的 SKILL.md（及 references/、scripts/ 下 ≤1MB 文本），报告 frontmatter、description 路由线索、正文行数、引用可达、密钥/个人路径/危险命令、软化措辞等问题。paths 可以是单个 skill 目录或装着多个 skill 的上级目录；返回脚本输出与退出码，json:true 时 skills 字段是解析后的数组。',
    parameters: CHECK_PARAMETERS,
    output: { schema: CHECK_OUTPUT_SCHEMA, render: renderText },
    async execute(args, exec) {
      if (!isRecord(args)) throw new Error('darwin_check 需要一个对象参数')
      const paths = args.paths
      if (!Array.isArray(paths) || paths.length === 0) throw new Error('参数 paths 必须是非空字符串数组（至少一个技能目录或上级目录）')
      for (const item of paths) {
        if (typeof item !== 'string' || item.trim() === '') throw new Error('参数 paths 的每一项都必须是非空字符串')
      }
      const json = optionalBoolean(args, 'json') === true
      const verbose = optionalBoolean(args, 'verbose') === true
      const top = optionalInteger(args, 'top', value => value > 0, '必须是正整数')
      const timeoutMs = resolveTimeout(args, config)
      const argv = ['check', ...paths]
      if (json) argv.push('--json')
      if (verbose) argv.push('-v')
      if (top !== undefined) argv.push('--top', String(top))
      const cwd = await sessionCwd(ctx, exec)
      const result = await run(argv, cwd, timeoutMs, exec.signal)
      let skills = null
      let parseError = null
      if (json && result.exitCode === 0 && result.stdout.trim() !== '') {
        try {
          const parsed = JSON.parse(result.stdout)
          if (Array.isArray(parsed)) skills = parsed
          else parseError = 'darwin.py check --json 的 stdout 不是数组'
        } catch (error) {
          parseError = `解析 darwin.py check --json 的输出失败：${error.message}`
        }
      }
      return finish('darwin_check', result, timeoutMs, config.maxOutputBytes, { skills, parseError })
    },
  }

  const pairTool = {
    name: 'darwin_pair',
    description: '达尔文.skill 的盲评配对（包装 `darwin.py pair`）：把两组产出（a=旧版或裸跑，b=新版或带 skill）按测试随机标成 A/B，复制到 out/j1..jN 下每位评委一份、去掉 transcript.md 并抹掉能看出来历的路径，把 A/B 对应关系写进 key 文件（key 不能在 out 里）。返回脚本输出、out/key 的绝对路径与每位评委的盲评目录名单。',
    parameters: PAIR_PARAMETERS,
    output: { schema: PAIR_OUTPUT_SCHEMA, render: renderText },
    async execute(args, exec) {
      if (!isRecord(args)) throw new Error('darwin_pair 需要一个对象参数')
      const a = requireString(args, 'a')
      const b = requireString(args, 'b')
      const out = requireString(args, 'out')
      const key = requireString(args, 'key')
      const judges = optionalInteger(args, 'judges', value => value > 0, '必须是正整数（至少 1 位评委）') ?? 3
      const tests = optionalString(args, 'tests')
      const seed = optionalInteger(args, 'seed')
      let redact = []
      if (args.redact !== undefined && args.redact !== null) {
        if (!Array.isArray(args.redact) || args.redact.some(item => typeof item !== 'string' || item.trim() === '')) {
          throw new Error('参数 redact 必须是字符串数组（每一项非空）')
        }
        redact = args.redact
      }
      const timeoutMs = resolveTimeout(args, config)
      const argv = ['pair', '--a', a, '--b', b, '--out', out, '--key', key, '--judges', String(judges)]
      if (tests !== undefined) argv.push('--tests', tests)
      for (const item of redact) argv.push('--redact', item)
      if (seed !== undefined) argv.push('--seed', String(seed))
      const cwd = await sessionCwd(ctx, exec)
      const result = await run(argv, cwd, timeoutMs, exec.signal)
      const blindDirs = Array.from({ length: judges }, (_item, index) => path.resolve(cwd, expandHome(out), `j${index + 1}`))
      const extras = {
        out: path.resolve(cwd, expandHome(out)),
        key: path.resolve(cwd, expandHome(key)),
        judges,
        blindDirs,
      }
      return finish('darwin_pair', result, timeoutMs, config.maxOutputBytes, extras)
    },
  }

  const tallyTool = {
    name: 'darwin_tally',
    description: '达尔文.skill 的计票与棘轮裁决（包装 `darwin.py tally`）：按 key 把各位评委 votes/jN.json 的 A/B 偏好还原成新旧胜负、汇总检查项通过数中位数，给出 keep/revert；同时给 oldSkill 与 newSkill 才做棘轮体积裁决（平局归短的那版），并列出评委提出的事实性指控与重跑提醒。返回脚本输出与从输出解析出的 verdict/verdictReason。',
    parameters: TALLY_PARAMETERS,
    output: { schema: TALLY_OUTPUT_SCHEMA, render: renderText },
    async execute(args, exec) {
      if (!isRecord(args)) throw new Error('darwin_tally 需要一个对象参数')
      const key = requireString(args, 'key')
      const votes = requireString(args, 'votes')
      const oldSkill = optionalString(args, 'oldSkill')
      const newSkill = optionalString(args, 'newSkill')
      const timeoutMs = resolveTimeout(args, config)
      const argv = ['tally', '--key', key, '--votes', votes]
      if (oldSkill !== undefined) argv.push('--old-skill', oldSkill)
      if (newSkill !== undefined) argv.push('--new-skill', newSkill)
      const cwd = await sessionCwd(ctx, exec)
      const result = await run(argv, cwd, timeoutMs, exec.signal)
      let verdict = null
      let verdictReason = null
      if (result.exitCode === 0 && !result.timedOut) {
        const match = /^裁决：(keep|revert)（(.+)）\s*$/m.exec(result.stdout)
        if (match) { verdict = match[1]; verdictReason = match[2].trim() }
      }
      return finish('darwin_tally', result, timeoutMs, config.maxOutputBytes, { verdict, verdictReason })
    },
  }

  for (const tool of [checkTool, pairTool, tallyTool]) ctx.tools.register(tool)
  if (config.registerSkill) registerBundledSkill(ctx)
}
