/**
 * dsh-skillevaluator — wrap the NVIDIA SkillEvaluator CLI as DSH host tools:
 * skill_harness_check / skill_quality_check / skill_tier1 / skill_tier2.
 * Subprocess only (no shell); a bundled DSH harness profile (profiles/dsh.yaml) is passed
 * to harness-check via --harness-profiles.
 * @module dsh-skillevaluator
 */
import { spawn } from 'node:child_process'
import { homedir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const name = 'dsh-skillevaluator'
export const inject = ['tools', 'workingDirectory']

const HERE = path.dirname(fileURLToPath(import.meta.url))
const DEFAULT_PROFILES = path.join(HERE, 'profiles')
const DEFAULTS = { binary: 'skillevaluator', profilesDir: DEFAULT_PROFILES, timeoutMs: 300_000, maxTimeoutMs: 600_000, maxOutputBytes: 262_144 }

function expandHome(value) {
  if (value === '~') return homedir()
  if (value.startsWith('~/') || value.startsWith('~\\')) return path.join(homedir(), value.slice(2))
  return value
}

function resolveConfig(raw) {
  const config = { ...DEFAULTS }
  if (raw === undefined || raw === null) return config
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new Error('dsh-skillevaluator: config 必须是对象')
  for (const key of ['binary', 'profilesDir']) {
    if (raw[key] === undefined) continue
    if (typeof raw[key] !== 'string' || raw[key].trim() === '') throw new Error(`dsh-skillevaluator: config.${key} 必须是非空字符串`)
    config[key] = key === 'profilesDir' ? expandHome(raw[key]) : raw[key]
  }
  for (const key of ['timeoutMs', 'maxTimeoutMs', 'maxOutputBytes']) {
    if (raw[key] === undefined) continue
    if (typeof raw[key] !== 'number' || !Number.isFinite(raw[key]) || raw[key] <= 0) throw new Error(`dsh-skillevaluator: config.${key} 必须是正数`)
    config[key] = Math.floor(raw[key])
  }
  if (config.maxTimeoutMs < config.timeoutMs) throw new Error('dsh-skillevaluator: config.maxTimeoutMs 不能小于 config.timeoutMs')
  return config
}

const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value)

function clipOutput(text, maxBytes) {
  const bytes = Buffer.byteLength(text, 'utf8')
  if (bytes <= maxBytes) return { text, truncated: false }
  const buffer = Buffer.from(text, 'utf8')
  const half = Math.floor(maxBytes / 2)
  return { text: buffer.subarray(0, half).toString('utf8') + `\n…[输出共 ${bytes} 字节，超过 ${maxBytes} 上限，中间已截断]…\n` + buffer.subarray(buffer.length - half).toString('utf8'), truncated: true }
}

function runProcess(binary, argv, options) {
  return new Promise((resolve, reject) => {
    let child
    try {
      child = spawn(binary, argv, { cwd: options.cwd, env: { ...process.env, NO_COLOR: '1' }, stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (error) {
      resolve({ exitCode: null, stdout: '', stderr: `无法启动 ${binary}：${error.message}`, timedOut: false })
      return
    }
    let stdout = ''
    let stderr = ''
    let timedOut = false
    let aborted = false
    let settled = false
    const kill = () => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL') }
    const timer = setTimeout(() => { timedOut = true; kill() }, options.timeoutMs)
    const onAbort = () => { aborted = true; kill() }
    const settle = value => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      options.signal?.removeEventListener('abort', onAbort)
      if (aborted) {
        const error = new Error('skillevaluator 调用已取消')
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
    child.on('error', error => settle({ exitCode: null, stdout, stderr: stderr + (stderr ? '\n' : '') + `无法启动 ${binary}：${error.message}`, timedOut }))
    child.on('close', code => settle({ exitCode: code, stdout, stderr, timedOut }))
  })
}

function finish(command, run, timeoutMs, maxOutputBytes) {
  const out = clipOutput(run.stdout, maxOutputBytes)
  const err = clipOutput(run.stderr, maxOutputBytes)
  const ok = run.exitCode === 0 && !run.timedOut
  const parts = []
  if (run.timedOut) parts.push(`[${command} 超时：超过 ${timeoutMs}ms，已终止子进程]`)
  else if (run.exitCode !== 0) parts.push(`[${command} 失败：退出码 ${run.exitCode ?? 'null'}]`)
  if (out.text.trim() !== '') parts.push(out.text.trimEnd())
  if (err.text.trim() !== '') parts.push('[stderr]\n' + err.text.trimEnd())
  if (parts.length === 0) parts.push(`[${command}] 已执行，退出码 0（无输出）`)
  return { command, ok, exitCode: run.exitCode, timedOut: run.timedOut, stdout: out.text, stderr: err.text, truncated: out.truncated || err.truncated, text: parts.join('\n') }
}

async function sessionCwd(ctx, exec) {
  try {
    const cwd = await ctx.workingDirectory.ensure(exec.agent, exec.signal)
    if (typeof cwd === 'string' && cwd !== '') return cwd
  } catch (error) {
    if (error?.name === 'AbortError') throw error
  }
  return process.cwd()
}

const COMMON_OUT = {
  command: { type: 'string' }, ok: { type: 'boolean' },
  exitCode: { oneOf: [{ type: 'integer' }, { type: 'null' }] },
  timedOut: { type: 'boolean' }, stdout: { type: 'string' }, stderr: { type: 'string' },
  truncated: { type: 'boolean' }, text: { type: 'string' },
}
const makeOutSchema = () => ({ type: 'object', additionalProperties: false, properties: COMMON_OUT, required: Object.keys(COMMON_OUT) })
const OUT_SCHEMA = makeOutSchema()

function requirePath(args) {
  if (!isRecord(args)) throw new Error('需要一个对象参数 { path }')
  if (typeof args.path !== 'string' || args.path.trim() === '') throw new Error('参数 path 必须是非空字符串（技能目录或 SKILL.md）')
  return args.path
}
function optionalTimeout(args, config) {
  const v = args?.timeoutMs
  if (v === undefined || v === null) return Math.min(config.timeoutMs, config.maxTimeoutMs)
  if (typeof v !== 'number' || !Number.isInteger(v) || v <= 0) throw new Error('参数 timeoutMs 必须是正整数（毫秒）')
  return Math.min(v, config.maxTimeoutMs)
}
const renderText = (_args, value) => [{ type: 'text', text: value.text }]

export async function apply(ctx, rawConfig) {
  const config = resolveConfig(rawConfig)
  const run = async (argv, exec, timeoutMs) => {
    const cwd = await sessionCwd(ctx, exec)
    return runProcess(config.binary, argv, { cwd, timeoutMs, signal: exec.signal })
  }
  const tools = [
    {
      name: 'skill_harness_check',
      description: '用 NVIDIA SkillEvaluator 的 harness-check 检查技能会不会被 DeepSeek Harness (DSH) 装载/降级/丢弃（只读静态，无 LLM）。包装 \`skillevaluator harness-check <path> --harness dsh --harness-profiles <bundled profiles>\`；path 是技能目录。verbose:true 加 -v 看细节。',
      parameters: { type: 'object', additionalProperties: false, properties: { path: { type: 'string', description: '技能目录或 SKILL.md 路径' }, verbose: { type: 'boolean' }, timeoutMs: { type: 'integer' } }, required: ['path'] },
      output: { schema: OUT_SCHEMA, render: renderText },
      async execute(args, exec) {
        const p = requirePath(args)
        const timeoutMs = optionalTimeout(args, config)
        const argv = ['harness-check', p, '--harness', 'dsh', '--harness-profiles', config.profilesDir]
        if (args.verbose === true) argv.push('-v')
        const result = await run(argv, exec, timeoutMs)
        return finish('skill_harness_check', result, timeoutMs, config.maxOutputBytes)
      },
    },
    {
      name: 'skill_quality_check',
      description: 'SkillEvaluator 的 Tier1 质量打分（正确性/可发现性/可靠性/效率，0-100，只用静态规则）。包装 \`skillevaluator quality-check <path> -r cli [--min-score N]\`。',
      parameters: { type: 'object', additionalProperties: false, properties: { path: { type: 'string' }, minScore: { type: 'integer', minimum: 0, maximum: 100 }, timeoutMs: { type: 'integer' } }, required: ['path'] },
      output: { schema: OUT_SCHEMA, render: renderText },
      async execute(args, exec) {
        const p = requirePath(args)
        if (args.minScore !== undefined && (!Number.isInteger(args.minScore) || args.minScore < 0 || args.minScore > 100)) throw new Error('参数 minScore 必须是 0-100 的整数')
        const timeoutMs = optionalTimeout(args, config)
        const argv = ['quality-check', p, '-r', 'cli']
        if (args.minScore !== undefined) argv.push('--min-score', String(args.minScore))
        const result = await run(argv, exec, timeoutMs)
        return finish('skill_quality_check', result, timeoutMs, config.maxOutputBytes)
      },
    },
    {
      name: 'skill_tier1',
      description: 'SkillEvaluator 的 Tier1 静态与安全检查合集（500+ 规则；--no-llm 离线，不需要 API key）。包装 \`skillevaluator tier1 <path> --no-llm -r cli\`。',
      parameters: { type: 'object', additionalProperties: false, properties: { path: { type: 'string' }, timeoutMs: { type: 'integer' } }, required: ['path'] },
      output: { schema: OUT_SCHEMA, render: renderText },
      async execute(args, exec) {
        const p = requirePath(args)
        const timeoutMs = optionalTimeout(args, config)
        const result = await run(['tier1', p, '--no-llm', '-r', 'cli'], exec, timeoutMs)
        return finish('skill_tier1', result, timeoutMs, config.maxOutputBytes)
      },
    },
    {
      name: 'skill_tier2',
      description: 'SkillEvaluator 的 Tier2 去重检查（技能内相似 + 可选 --catalog 跨技能）。包装 \`skillevaluator tier2 <path> -r cli [--catalog FILE]\`。',
      parameters: { type: 'object', additionalProperties: false, properties: { path: { type: 'string' }, catalog: { type: 'string', description: '可选：已有 JSON catalog 路径' }, timeoutMs: { type: 'integer' } }, required: ['path'] },
      output: { schema: OUT_SCHEMA, render: renderText },
      async execute(args, exec) {
        const p = requirePath(args)
        const timeoutMs = optionalTimeout(args, config)
        const argv = ['tier2', p, '-r', 'cli']
        if (typeof args.catalog === 'string' && args.catalog.trim() !== '') argv.push('--catalog', args.catalog)
        else if (args.catalog !== undefined) throw new Error('参数 catalog 必须是非空字符串')
        const result = await run(argv, exec, timeoutMs)
        return finish('skill_tier2', result, timeoutMs, config.maxOutputBytes)
      },
    },
  ]
  for (const tool of tools) ctx.tools.register(tool)
}
