/**
 * dsh-skill-evolve — 把 hermes-agent-self-evolution 的 SKILL.md 自进化 CLI
 * 包成 DSH host 工具：skill_evolve_dry_run / skill_evolve_run / skill_evolve_status。
 *
 * 子进程用 `python -I -c <bootstrap> <repo> ...` 跑上游 evolution.skills.evolve_skill，
 * 不经过 shell；本插件**永不传 --apply**，候选只写到 output_dir 供人工审阅。
 * @module dsh-skill-evolve
 */
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { readdir, readFile, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const name = 'dsh-skill-evolve'
export const inject = ['tools', 'workingDirectory']

const HERE = path.dirname(fileURLToPath(import.meta.url))
const DEFAULT_REPO = path.resolve(HERE, '..', '..', 'skills', 'hermes-skill-evolution')
const BOOTSTRAP = 'import sys; sys.path.insert(0, sys.argv.pop(1)); from evolution.skills.evolve_skill import main; main(prog_name="evolve")'
const DEFAULT_PYTHON = process.platform === 'win32'
  ? '~/.dsh/venvs/hermes-evolve/Scripts/python.exe'
  : '~/.dsh/venvs/hermes-evolve/bin/python'

const CONFIG_DEFAULTS = {
  python: DEFAULT_PYTHON,
  repo: DEFAULT_REPO,
  apiBase: 'http://127.0.0.1:10003/v1',
  apiKeyEnv: undefined,
  reflectionApiBase: undefined,
  reflectionApiKeyEnv: undefined,
  allowRemoteEndpoint: false,
  outputDir: '~/.dsh/tmp/hermes-evolve-output',
  timeoutMs: 600_000,
  maxTimeoutMs: 3_600_000,
  maxOutputBytes: 262_144,
}

function expandHome(value) {
  if (value === '~') return homedir()
  if (value.startsWith('~/') || value.startsWith('~\\')) return path.join(homedir(), value.slice(2))
  return value
}

function requireConfigString(raw, key) {
  const value = raw[key]
  if (typeof value !== 'string' || value.trim() === '') throw new Error(`dsh-skill-evolve: config.${key} 必须是非空字符串`)
  return value
}

/** 合并并校验插件配置；非法字段直接抛错，避免带着坏配置静默跑。 */
function resolveConfig(raw) {
  const config = { ...CONFIG_DEFAULTS }
  if (raw !== undefined && raw !== null) {
    if (typeof raw !== 'object' || Array.isArray(raw)) throw new Error('dsh-skill-evolve: config 必须是对象')
    for (const key of ['python', 'repo', 'outputDir']) {
      if (raw[key] === undefined) continue
      config[key] = expandHome(requireConfigString(raw, key))
      if (key !== 'python' && !path.isAbsolute(config[key])) config[key] = path.resolve(HERE, config[key])
    }
    if (raw.apiBase !== undefined) {
      if (typeof raw.apiBase !== 'string') throw new Error('dsh-skill-evolve: config.apiBase 必须是字符串（可为空串表示不传 --api-base）')
      config.apiBase = raw.apiBase.trim()
    }
    for (const key of ['apiKeyEnv', 'reflectionApiBase', 'reflectionApiKeyEnv']) {
      if (raw[key] === undefined) continue
      config[key] = requireConfigString(raw, key)
    }
    if (raw.allowRemoteEndpoint !== undefined) {
      if (typeof raw.allowRemoteEndpoint !== 'boolean') throw new Error('dsh-skill-evolve: config.allowRemoteEndpoint 必须是布尔值')
      config.allowRemoteEndpoint = raw.allowRemoteEndpoint
    }
    for (const key of ['timeoutMs', 'maxTimeoutMs', 'maxOutputBytes']) {
      if (raw[key] === undefined) continue
      if (typeof raw[key] !== 'number' || !Number.isFinite(raw[key]) || raw[key] <= 0) {
        throw new Error(`dsh-skill-evolve: config.${key} 必须是正数`)
      }
      config[key] = Math.floor(raw[key])
    }
  }
  config.python = expandHome(config.python)
  config.repo = expandHome(config.repo)
  config.outputDir = expandHome(config.outputDir)
  if (!path.isAbsolute(config.repo)) config.repo = path.resolve(HERE, config.repo)
  if (!path.isAbsolute(config.outputDir)) config.outputDir = path.resolve(process.cwd(), config.outputDir)
  if (config.maxTimeoutMs < config.timeoutMs) {
    throw new Error('dsh-skill-evolve: config.maxTimeoutMs 不能小于 config.timeoutMs')
  }
  return config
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

function stripAnsi(text) {
  return text.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '')
}

/**
 * 起一个 python 子进程并等它退出；超时或 exec.signal 取消时 SIGKILL。
 * 取消抛名字为 AbortError 的 Error，让宿主按取消记账；其余结果（含启动失败）都落到返回值里。
 */
function runEvolveCli(options) {
  return new Promise((resolve, reject) => {
    const entry = path.join(options.repo, 'evolution', 'skills', 'evolve_skill.py')
    if (!existsSync(entry)) {
      resolve({
        exitCode: null,
        stdout: '',
        stderr: `dsh-skill-evolve: 找不到上游仓库 ${options.repo}（缺少 evolution/skills/evolve_skill.py）；请初始化 skills/hermes-skill-evolution 子模块或配置 config.repo`,
        timedOut: false,
      })
      return
    }
    let child
    try {
      child = spawn(options.python, ['-I', '-c', BOOTSTRAP, options.repo, ...options.cliArgs], {
        cwd: options.cwd,
        env: { ...process.env, PYTHONIOENCODING: 'utf-8', COLUMNS: '4096' },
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
        const error = new Error('skill_evolve 调用已取消')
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

function optionalNumber(args, key, check, describe) {
  const value = args?.[key]
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error(`参数 ${key} 必须是有限数字`)
  if (check && !check(value)) throw new Error(`参数 ${key} ${describe}`)
  return value
}

function optionalEnum(args, key, allowed) {
  const value = args?.[key]
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string' || !allowed.includes(value)) {
    throw new Error(`参数 ${key} 必须是 ${allowed.join(' / ')} 之一`)
  }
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
  }
  return process.cwd()
}

function appendOpt(argv, flag, value) {
  if (value !== undefined) argv.push(flag, String(value))
}

function exitStatus(code) {
  if (code === 0) return 'improved'
  if (code === 1) return 'error'
  if (code === 3) return 'no_improvement'
  if (code === 4) return 'too_few_examples'
  if (code === 5) return 'budget_exhausted'
  return null
}

/** 按上游 CLI 的 --help 构造 argv；永不包含 --apply。 */
function buildCliArgs(args, config, cwd, { dryRun }) {
  if (Object.hasOwn(args, 'apply')) {
    throw new Error('dsh-skill-evolve 永不传 --apply：候选只写到 output_dir，人工审阅 diff 后再合入')
  }
  const skill = requireString(args, 'skill')
  const evalSource = optionalEnum(args, 'evalSource', ['synthetic', 'golden', 'sessiondb'])
  const datasetPath = optionalString(args, 'datasetPath')
  const optimizer = optionalEnum(args, 'optimizer', ['gepa', 'mipro'])
  const metric = optionalEnum(args, 'metric', ['judge', 'heuristic', 'exact'])
  const evalModel = optionalString(args, 'evalModel')
  const optimizerModel = optionalString(args, 'optimizerModel')
  const judgeModel = optionalString(args, 'judgeModel')
  const hermesRepo = optionalString(args, 'hermesRepo')
  const requestTimeout = optionalNumber(args, 'requestTimeout', v => v > 0, '必须为正数（秒）')
  const lmRetries = optionalInteger(args, 'lmRetries', v => v >= 0 && v <= 8, '必须在 0..8 之间')
  const maxLmCalls = optionalInteger(args, 'maxLmCalls', v => v > 0, '必须是正整数')
  const maxWallSeconds = optionalNumber(args, 'maxWallSeconds', v => v > 0, '必须为正数（秒）')
  const iterations = optionalInteger(args, 'iterations', v => v > 0, '必须是正整数')
  const runTests = optionalBoolean(args, 'runTests')
  const allowSessionData = optionalBoolean(args, 'allowSessionData')
  const scoreSavedTask = optionalBoolean(args, 'scoreSavedTask')
  const claudeProjects = optionalBoolean(args, 'claudeProjects')
  const noLessonProbes = optionalBoolean(args, 'noLessonProbes')
  const allowRemoteEndpoint = args.allowRemoteEndpoint === undefined
    ? config.allowRemoteEndpoint
    : optionalBoolean(args, 'allowRemoteEndpoint')
  const apiBase = args.apiBase === undefined
    ? config.apiBase
    : (typeof args.apiBase === 'string' ? args.apiBase.trim() : (() => { throw new Error('参数 apiBase 必须是字符串（可为空串）') })())
  const apiKeyEnv = args.apiKeyEnv === undefined ? config.apiKeyEnv : optionalString(args, 'apiKeyEnv')
  const reflectionApiBase = args.reflectionApiBase === undefined ? config.reflectionApiBase : optionalString(args, 'reflectionApiBase')
  const reflectionApiKeyEnv = args.reflectionApiKeyEnv === undefined ? config.reflectionApiKeyEnv : optionalString(args, 'reflectionApiKeyEnv')
  const outputDirArg = dryRun ? undefined : optionalString(args, 'outputDir')

  if (!dryRun) {
    if (evalModel === undefined) throw new Error('参数 evalModel 必须是非空字符串（live run 需要 --eval-model）')
    if (optimizerModel === undefined) throw new Error('参数 optimizerModel 必须是非空字符串（live run 需要 --optimizer-model）')
  }
  if (!dryRun && evalSource === 'golden' && datasetPath === undefined) {
    throw new Error('evalSource=golden 需要 datasetPath（golden 数据目录或 .jsonl）')
  }
  if (!dryRun && metric === 'exact' && evalSource !== 'golden') {
    throw new Error('metric=exact 只能配 evalSource=golden')
  }

  const argv = []
  if (dryRun) argv.push('--dry-run')
  argv.push('--skill', skill)
  appendOpt(argv, '--eval-source', evalSource)
  appendOpt(argv, '--dataset-path', datasetPath)
  appendOpt(argv, '--optimizer', optimizer)
  appendOpt(argv, '--metric', metric)
  appendOpt(argv, '--eval-model', evalModel)
  appendOpt(argv, '--optimizer-model', optimizerModel)
  appendOpt(argv, '--judge-model', judgeModel)
  if (apiBase !== '') argv.push('--api-base', apiBase)
  appendOpt(argv, '--api-key-env', apiKeyEnv)
  appendOpt(argv, '--reflection-api-base', reflectionApiBase)
  appendOpt(argv, '--reflection-api-key-env', reflectionApiKeyEnv)
  if (allowRemoteEndpoint) argv.push('--allow-remote-endpoint')
  appendOpt(argv, '--request-timeout', requestTimeout)
  appendOpt(argv, '--lm-retries', lmRetries)
  appendOpt(argv, '--max-lm-calls', maxLmCalls)
  appendOpt(argv, '--max-wall-seconds', maxWallSeconds)
  appendOpt(argv, '--iterations', iterations)
  appendOpt(argv, '--hermes-repo', hermesRepo)
  if (runTests) argv.push('--run-tests')
  if (allowSessionData) argv.push('--allow-session-data')
  if (scoreSavedTask) argv.push('--score-saved-task')
  if (claudeProjects) argv.push('--claude-projects')
  if (noLessonProbes) argv.push('--no-lesson-probes')
  let outputDir = null
  if (!dryRun) {
    outputDir = outputDirArg === undefined ? config.outputDir : path.resolve(cwd, expandHome(outputDirArg))
    argv.push('--output-dir', outputDir)
  }
  return { argv, outputDir }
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
    ...extras,
    text: parts.join('\n'),
  }
}

function summarizeMetrics(metrics) {
  if (!isRecord(metrics)) return '(无 metrics)'
  const keys = ['status', 'fitness', 'baseline_score', 'evolved_score', 'improvement', 'p_value', 'constraints_passed', 'baseline_size', 'evolved_size', 'elapsed_seconds']
  const shown = keys.filter(key => metrics[key] !== undefined).map(key => `${key}=${metrics[key] === null ? 'null' : JSON.stringify(metrics[key])}`)
  return shown.length > 0 ? shown.join(' ') : '(metrics 无关键字段)'
}

function describeEnvironment(config) {
  const pythonLooksPath = config.python.includes('/') || config.python.includes('\\') || path.isAbsolute(config.python)
  return {
    python: config.python,
    pythonExists: pythonLooksPath ? existsSync(config.python) : null,
    repo: config.repo,
    repoExists: existsSync(path.join(config.repo, 'evolution', 'skills', 'evolve_skill.py')),
    outputDir: config.outputDir,
    outputDirExists: existsSync(config.outputDir),
  }
}

const OUT_INT_OR_NULL = { oneOf: [{ type: 'integer' }, { type: 'null' }] }
const OUT_NUM_OR_NULL = { oneOf: [{ type: 'number' }, { type: 'null' }] }
const OUT_STR_OR_NULL = { oneOf: [{ type: 'string' }, { type: 'null' }] }
const OUT_BOOL_OR_NULL = { oneOf: [{ type: 'boolean' }, { type: 'null' }] }
const OUT_OBJ_OR_NULL = { oneOf: [{ type: 'object', additionalProperties: true }, { type: 'null' }] }

const COMMON_OUTPUT_PROPERTIES = {
  command: { type: 'string' },
  ok: { type: 'boolean', description: '退出码为 0 且未超时。注意退出码 3/4/5 是正常业务结果（无可部署提升/样本不足/预算耗尽），产物仍可能已保存。' },
  exitCode: OUT_INT_OR_NULL,
  timedOut: { type: 'boolean' },
  stdout: { type: 'string' },
  stderr: { type: 'string' },
  truncated: { type: 'boolean', description: 'stdout/stderr（run 还含 candidate/diff）超过 maxOutputBytes，已保留头尾。' },
  text: { type: 'string', description: '给模型看的可读文本：状态行 + 输出 + candidate/diff。' },
}

function objectSchema(properties, required) {
  return { type: 'object', additionalProperties: false, properties, required: required ?? Object.keys(properties) }
}

const DRY_RUN_OUTPUT_SCHEMA = objectSchema({
  ...COMMON_OUTPUT_PROPERTIES,
  status: OUT_STR_OR_NULL,
  loadedSkillPath: OUT_STR_OR_NULL,
})

const RUN_OUTPUT_SCHEMA = objectSchema({
  ...COMMON_OUTPUT_PROPERTIES,
  runDir: OUT_STR_OR_NULL,
  status: OUT_STR_OR_NULL,
  candidatePath: OUT_STR_OR_NULL,
  candidate: OUT_STR_OR_NULL,
  candidateTruncated: { type: 'boolean' },
  baselinePath: OUT_STR_OR_NULL,
  diffPath: OUT_STR_OR_NULL,
  diff: OUT_STR_OR_NULL,
  diffTruncated: { type: 'boolean' },
  metricsPath: OUT_STR_OR_NULL,
  metrics: OUT_OBJ_OR_NULL,
})

const RUN_SUMMARY_SCHEMA = {
  type: 'object',
  additionalProperties: true,
  properties: {
    runDir: { type: 'string' },
    skill: { type: 'string' },
    timestamp: { type: 'string' },
    status: OUT_STR_OR_NULL,
    baselineScore: OUT_NUM_OR_NULL,
    evolvedScore: OUT_NUM_OR_NULL,
    improvement: OUT_NUM_OR_NULL,
    pValue: OUT_NUM_OR_NULL,
    hasDiff: { type: 'boolean' },
    hasCandidate: { type: 'boolean' },
    modifiedAt: { type: 'string' },
  },
}

const ENV_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    python: { type: 'string' },
    pythonExists: OUT_BOOL_OR_NULL,
    repo: { type: 'string' },
    repoExists: { type: 'boolean' },
    outputDir: { type: 'string' },
    outputDirExists: { type: 'boolean' },
  },
}

const STATUS_OUTPUT_SCHEMA = objectSchema({
  command: { type: 'string' },
  ok: { type: 'boolean' },
  mode: { type: 'string', enum: ['run', 'runs'] },
  runDir: OUT_STR_OR_NULL,
  status: OUT_STR_OR_NULL,
  metrics: OUT_OBJ_OR_NULL,
  files: { type: 'array', items: { type: 'string' } },
  candidatePath: OUT_STR_OR_NULL,
  diff: OUT_STR_OR_NULL,
  diffTruncated: { type: 'boolean' },
  runs: { type: 'array', items: RUN_SUMMARY_SCHEMA },
  environment: ENV_SCHEMA,
  text: { type: 'string' },
})

const TIMEOUT_PARAM = { type: 'integer', description: '本次调用超时（毫秒），省略用插件配置 timeoutMs，上限为插件配置 maxTimeoutMs。' }
const EVAL_SOURCE_PARAM = { type: 'string', enum: ['synthetic', 'golden', 'sessiondb'], description: '对应 --eval-source（CLI 默认 synthetic；用现成 golden 集时传 golden 并提供 datasetPath）。' }
const OPTIMIZER_PARAM = { type: 'string', enum: ['gepa', 'mipro'], description: '对应 --optimizer，默认 gepa。' }
const METRIC_PARAM = { type: 'string', enum: ['judge', 'heuristic', 'exact'], description: '对应 --metric，默认 judge；exact 只能配 golden（exact:/json: 标签），heuristic 不能提升部署且显著也记 proxy_gain。' }

const DRY_RUN_PARAMETERS = {
  type: 'object',
  additionalProperties: false,
  required: ['skill'],
  properties: {
    skill: { type: 'string', description: '技能名（搜索 <hermes-agent>/skills、optional-skills、$HERMES_HOME/skills）或 SKILL.md / 技能目录路径。' },
    evalSource: EVAL_SOURCE_PARAM,
    datasetPath: { type: 'string', description: '对应 --dataset-path。dry-run 不加载数据集，仅按上游 CLI 透传。' },
    optimizer: OPTIMIZER_PARAM,
    metric: METRIC_PARAM,
    evalModel: { type: 'string', description: '对应 --eval-model（dry-run 可省）。' },
    optimizerModel: { type: 'string', description: '对应 --optimizer-model（dry-run 可省）。' },
    judgeModel: { type: 'string', description: '对应 --judge-model。' },
    apiBase: { type: 'string', description: '对应 --api-base；省略用插件配置 apiBase（默认本机 auto-router http://127.0.0.1:10003/v1），传空串表示不传。' },
    apiKeyEnv: { type: 'string', description: '对应 --api-key-env：环境变量名（不是 key）。' },
    reflectionApiBase: { type: 'string', description: '对应 --reflection-api-base。' },
    reflectionApiKeyEnv: { type: 'string', description: '对应 --reflection-api-key-env。' },
    allowRemoteEndpoint: { type: 'boolean', description: '对应 --allow-remote-endpoint（公网端点必须 https）。' },
    requestTimeout: { type: 'number', description: '对应 --request-timeout（秒，默认 120，上限 1800）。' },
    lmRetries: { type: 'integer', description: '对应 --lm-retries（默认 2，0..8）。' },
    iterations: { type: 'integer', description: '对应 --iterations（默认 10）。' },
    hermesRepo: { type: 'string', description: '对应 --hermes-repo（hermes-agent 仓库路径；按路径或名字查技能时才可能需要）。' },
    allowSessionData: { type: 'boolean', description: '对应 --allow-session-data。' },
    noLessonProbes: { type: 'boolean', description: '对应 --no-lesson-probes。' },
    timeoutMs: TIMEOUT_PARAM,
  },
}

const RUN_PARAMETERS = {
  type: 'object',
  additionalProperties: false,
  required: ['skill', 'evalModel', 'optimizerModel'],
  properties: {
    skill: { type: 'string', description: '技能名或 SKILL.md / 技能目录路径。' },
    evalSource: EVAL_SOURCE_PARAM,
    datasetPath: { type: 'string', description: '对应 --dataset-path；golden 时必填（目录含 train/val/holdout.jsonl 或单个 .jsonl）。' },
    iterations: { type: 'integer', description: '对应 --iterations（默认 10，正整数）。' },
    optimizer: OPTIMIZER_PARAM,
    metric: METRIC_PARAM,
    evalModel: { type: 'string', description: '对应 --eval-model：跑技能/评委/生数据集的模型（需 provider 前缀，如 openai/<模型>）。' },
    optimizerModel: { type: 'string', description: '对应 --optimizer-model：GEPA reflection / MIPROv2 提案模型。' },
    judgeModel: { type: 'string', description: '对应 --judge-model（默认用 evalModel）。' },
    apiBase: { type: 'string', description: '对应 --api-base；省略用插件配置 apiBase（默认本机 auto-router http://127.0.0.1:10003/v1），传空串表示不传。' },
    apiKeyEnv: { type: 'string', description: '对应 --api-key-env：环境变量名（不是 key）。' },
    reflectionApiBase: { type: 'string', description: '对应 --reflection-api-base。' },
    reflectionApiKeyEnv: { type: 'string', description: '对应 --reflection-api-key-env。' },
    allowRemoteEndpoint: { type: 'boolean', description: '对应 --allow-remote-endpoint（公网端点必须 https）。' },
    requestTimeout: { type: 'number', description: '对应 --request-timeout（秒，默认 120，上限 1800）。' },
    lmRetries: { type: 'integer', description: '对应 --lm-retries（默认 2，0..8）。' },
    maxLmCalls: { type: 'integer', description: '对应 --max-lm-calls：跨所有角色累计 LM 调用上限（护栏）。' },
    maxWallSeconds: { type: 'number', description: '对应 --max-wall-seconds：墙钟上限（秒，护栏）。' },
    hermesRepo: { type: 'string', description: '对应 --hermes-repo（hermes-agent 仓库路径）。' },
    outputDir: { type: 'string', description: '对应 --output-dir；省略用插件配置 outputDir（默认 ~/.dsh/tmp/hermes-evolve-output）。候选与 diff 写在这里。' },
    runTests: { type: 'boolean', description: '对应 --run-tests（对 DSH 技能通常不适用；默认 false）。' },
    allowSessionData: { type: 'boolean', description: '对应 --allow-session-data（evalSource=sessiondb 时需要）。' },
    scoreSavedTask: { type: 'boolean', description: '对应 --score-saved-task（需 sessiondb + allowSessionData）。' },
    claudeProjects: { type: 'boolean', description: '对应 --claude-projects（需 sessiondb + allowSessionData）。' },
    noLessonProbes: { type: 'boolean', description: '对应 --no-lesson-probes。' },
    timeoutMs: TIMEOUT_PARAM,
  },
}

const STATUS_PARAMETERS = {
  type: 'object',
  additionalProperties: false,
  properties: {
    runDir: { type: 'string', description: '读一次具体运行的目录（含 metrics.json / skill.diff / evolved_skill.md）。给 runDir 时只查该目录。' },
    outputDir: { type: 'string', description: '列运行批次时扫描的 output 目录（省略用插件配置 outputDir）。' },
    skill: { type: 'string', description: '列批次时只找这个技能（匹配 output 下的技能 slug 或 metrics.json 的 skill_name）。' },
    limit: { type: 'integer', description: '列批次最多返回多少条（1..100，默认 10）。' },
  },
}

const renderText = (_args, value) => [{ type: 'text', text: value.text }]

export async function apply(ctx, rawConfig) {
  const config = resolveConfig(rawConfig)

  const dryRunTool = {
    name: 'skill_evolve_dry_run',
    description: 'hermes-agent-self-evolution 的 SKILL.md 自进化前置校验（包装上游 `python -m evolution.skills.evolve_skill --dry-run`）：本地校验技能能否加载、基线 frontmatter/约束、端点参数与模型名，不调模型、不联网、不写产物。ok=true 且 stdout 含 DRY RUN 即前置通过。live 进化用 skill_evolve_run。',
    parameters: DRY_RUN_PARAMETERS,
    output: { schema: DRY_RUN_OUTPUT_SCHEMA, render: renderText },
    async execute(args, exec) {
      if (!isRecord(args)) throw new Error('skill_evolve_dry_run 需要一个对象参数')
      const cwd = await sessionCwd(ctx, exec)
      const { argv } = buildCliArgs(args, config, cwd, { dryRun: true })
      const timeoutMs = resolveTimeout(args, config)
      const run = await runEvolveCli({ python: config.python, repo: config.repo, cliArgs: argv, cwd, timeoutMs, signal: exec?.signal })
      const extras = { status: null, loadedSkillPath: null }
      if (run.exitCode === 0 && !run.timedOut) {
        const clean = stripAnsi(run.stdout)
        if (/DRY RUN\b/.test(clean)) extras.status = 'dry_run'
        const loaded = /^\s*Loaded:\s*(.+?)\s*$/m.exec(clean)
        if (loaded) extras.loadedSkillPath = loaded[1]
      } else if (run.timedOut) {
        extras.status = 'timeout'
      }
      return finish('skill_evolve_dry_run', run, timeoutMs, config.maxOutputBytes, extras)
    },
  }

  const runTool = {
    name: 'skill_evolve_run',
    description: '跑 hermes-agent-self-evolution 的 SKILL.md 进化（包装上游 `python -m evolution.skills.evolve_skill`，**永不传 --apply**）：用 DSPy + GEPA（或 MIPROv2）改写技能正文，LLM 评委打分 + 约束门禁 + holdout 显著性检验。返回 runDir、status、candidate（evolved_skill.md 或预算耗尽时的 evolved_candidate.md）、diff（skill.diff）、metrics（metrics.json）与可读 text；候选只写入 output_dir 供人工审阅。退出码 0=improved、1=错误、3=无可部署提升、4=样本不足、5=LM 预算耗尽（后三种 ok=false 但产物可能已保存）。必须给 evalModel 与 optimizerModel；用 golden 数据集时 evalSource=golden 且给 datasetPath。',
    parameters: RUN_PARAMETERS,
    output: { schema: RUN_OUTPUT_SCHEMA, render: renderText },
    async execute(args, exec) {
      if (!isRecord(args)) throw new Error('skill_evolve_run 需要一个对象参数')
      const cwd = await sessionCwd(ctx, exec)
      const { argv, outputDir } = buildCliArgs(args, config, cwd, { dryRun: false })
      const timeoutMs = resolveTimeout(args, config)
      const run = await runEvolveCli({ python: config.python, repo: config.repo, cliArgs: argv, cwd, timeoutMs, signal: exec?.signal })
      const clean = stripAnsi(run.stdout)
      let runDir = null
      const saved = [...clean.matchAll(/Output saved to\s+(.+?)\s*$/gm)]
      if (saved.length > 0) {
        const raw = saved[saved.length - 1][1].trim().replace(/[\\/]+$/, '')
        if (raw !== '') runDir = path.isAbsolute(raw) ? raw : path.resolve(cwd, raw)
      }
      const extras = {
        runDir,
        status: null,
        candidatePath: null,
        candidate: null,
        candidateTruncated: false,
        baselinePath: null,
        diffPath: null,
        diff: null,
        diffTruncated: false,
        metricsPath: null,
        metrics: null,
      }
      let metricsParseError = null
      if (runDir !== null && existsSync(runDir)) {
        const metricsPath = path.join(runDir, 'metrics.json')
        if (existsSync(metricsPath)) {
          extras.metricsPath = metricsPath
          try {
            const parsed = JSON.parse(await readFile(metricsPath, 'utf8'))
            if (isRecord(parsed)) extras.metrics = parsed
            else metricsParseError = 'metrics.json 不是 JSON 对象'
          } catch (error) {
            metricsParseError = `metrics.json 解析失败：${error?.message ?? error}`
          }
        }
        const baselinePath = path.join(runDir, 'baseline_skill.md')
        if (existsSync(baselinePath)) extras.baselinePath = baselinePath
        const candidateNew = path.join(runDir, 'evolved_candidate.md')
        const candidateFinal = path.join(runDir, 'evolved_skill.md')
        const candidatePath = existsSync(candidateNew) ? candidateNew : (existsSync(candidateFinal) ? candidateFinal : null)
        if (candidatePath !== null) {
          extras.candidatePath = candidatePath
          const clipped = clipOutput(await readFile(candidatePath, 'utf8'), config.maxOutputBytes)
          extras.candidate = clipped.text
          extras.candidateTruncated = clipped.truncated
        }
        const diffPath = path.join(runDir, 'skill.diff')
        if (existsSync(diffPath)) {
          extras.diffPath = diffPath
          const clipped = clipOutput(await readFile(diffPath, 'utf8'), config.maxOutputBytes)
          extras.diff = clipped.text
          extras.diffTruncated = clipped.truncated
        }
      }
      if (isRecord(extras.metrics) && typeof extras.metrics.status === 'string') extras.status = extras.metrics.status
      else if (run.timedOut) extras.status = 'timeout'
      else extras.status = exitStatus(run.exitCode)

      const out = clipOutput(run.stdout, config.maxOutputBytes)
      const err = clipOutput(run.stderr, config.maxOutputBytes)
      const ok = run.exitCode === 0 && !run.timedOut
      const parts = []
      if (run.timedOut) parts.push(`[skill_evolve_run 超时：超过 ${timeoutMs}ms，已终止子进程]`)
      else parts.push(`[skill_evolve_run] exitCode=${run.exitCode ?? 'null'} status=${extras.status ?? 'unknown'}${ok ? '' : '（见下）'}`)
      if (runDir !== null) parts.push(`runDir: ${runDir}`)
      if (extras.metrics !== null) parts.push(`metrics: ${summarizeMetrics(extras.metrics)}`)
      if (metricsParseError !== null) parts.push(`metrics 警告：${metricsParseError}`)
      if (extras.candidate !== null) parts.push(`--- candidate (${extras.candidatePath}) ---\n${extras.candidate.trimEnd()}`)
      else if (runDir !== null) parts.push('（无候选文件：evolved_skill.md / evolved_candidate.md 不存在）')
      if (extras.diff !== null) parts.push(`--- skill.diff ---\n${extras.diff.trimEnd()}`)
      if (out.text.trim() !== '') parts.push(`--- stdout ---\n${out.text.trimEnd()}`)
      if (err.text.trim() !== '') parts.push(`--- stderr ---\n${err.text.trimEnd()}`)
      return {
        command: 'skill_evolve_run',
        ok,
        exitCode: run.exitCode,
        timedOut: run.timedOut,
        stdout: out.text,
        stderr: err.text,
        truncated: out.truncated || err.truncated || extras.candidateTruncated || extras.diffTruncated,
        ...extras,
        text: parts.join('\n'),
      }
    },
  }

  const statusTool = {
    name: 'skill_evolve_status',
    description: '查 hermes-agent-self-evolution 的运行状态与产物（只读，不起子进程）：给 runDir 读该次运行的 metrics.json 摘要 + skill.diff + 产物文件清单；不给 runDir 则扫描 outputDir（默认 ~/.dsh/tmp/hermes-evolve-output）列出最近运行（可按 skill 过滤、limit 限制）；同时返回运行环境（python 是否存在、repo 是否可用、outputDir 是否存在）。',
    parameters: STATUS_PARAMETERS,
    output: { schema: STATUS_OUTPUT_SCHEMA, render: renderText },
    async execute(args, exec) {
      if (!isRecord(args)) throw new Error('skill_evolve_status 需要一个对象参数')
      const cwd = await sessionCwd(ctx, exec)
      const environment = describeEnvironment(config)
      const envLine = `environment: python=${environment.python} (exists=${environment.pythonExists ?? 'unknown'}) repo=${environment.repo} (exists=${environment.repoExists}) outputDir=${environment.outputDir} (exists=${environment.outputDirExists})`
      const runDirArg = optionalString(args, 'runDir')

      if (runDirArg !== undefined) {
        const runDir = path.resolve(cwd, expandHome(runDirArg))
        const exists = existsSync(runDir)
        if (!exists) {
          const text = [`[skill_evolve_status] 目录不存在：${runDir}`, envLine].join('\n')
          return {
            command: 'skill_evolve_status', ok: false, mode: 'run', runDir,
            status: null, metrics: null, files: [], candidatePath: null, diff: null, diffTruncated: false,
            runs: [], environment, text,
          }
        }
        const known = ['baseline_skill.md', 'evolved_skill.md', 'evolved_candidate.md', 'skill.diff', 'metrics.json', 'lesson_probes.json']
        const files = known.filter(file => existsSync(path.join(runDir, file)))
        let metrics = null
        let metricsError = null
        const metricsPath = path.join(runDir, 'metrics.json')
        if (existsSync(metricsPath)) {
          try {
            const parsed = JSON.parse(await readFile(metricsPath, 'utf8'))
            if (isRecord(parsed)) metrics = parsed
            else metricsError = 'metrics.json 不是 JSON 对象'
          } catch (error) {
            metricsError = `metrics.json 解析失败：${error?.message ?? error}`
          }
        }
        const candidateNew = path.join(runDir, 'evolved_candidate.md')
        const candidateFinal = path.join(runDir, 'evolved_skill.md')
        const candidatePath = existsSync(candidateNew) ? candidateNew : (existsSync(candidateFinal) ? candidateFinal : null)
        let diff = null
        let diffTruncated = false
        const diffPath = path.join(runDir, 'skill.diff')
        if (existsSync(diffPath)) {
          const clipped = clipOutput(await readFile(diffPath, 'utf8'), config.maxOutputBytes)
          diff = clipped.text
          diffTruncated = clipped.truncated
        }
        const status = isRecord(metrics) && typeof metrics.status === 'string' ? metrics.status : null
        const parts = [`[skill_evolve_status] runDir: ${runDir}`, `status: ${status ?? 'unknown'}`]
        if (metrics !== null) parts.push(`metrics: ${summarizeMetrics(metrics)}`)
        if (Array.isArray(metrics?.constraints)) {
          for (const c of metrics.constraints) {
            if (isRecord(c)) parts.push(`  constraint ${c.name}: passed=${c.passed} ${c.message ?? ''}`.trimEnd())
          }
        }
        if (metricsError !== null) parts.push(`metrics 警告：${metricsError}`)
        parts.push(`files: ${files.length > 0 ? files.join(', ') : '(无已知产物)'}`)
        if (candidatePath !== null) parts.push(`candidate: ${candidatePath}`)
        if (diff !== null) parts.push(`--- skill.diff ---\n${diff.trimEnd()}`)
        parts.push(envLine)
        return {
          command: 'skill_evolve_status', ok: true, mode: 'run', runDir, status,
          metrics, files, candidatePath, diff, diffTruncated, runs: [], environment,
          text: parts.join('\n'),
        }
      }

      const outputDirArg = optionalString(args, 'outputDir')
      const outputDir = outputDirArg === undefined ? config.outputDir : path.resolve(cwd, expandHome(outputDirArg))
      const skillFilter = optionalString(args, 'skill')
      const limit = optionalInteger(args, 'limit', value => value >= 1 && value <= 100, '必须在 1..100 之间') ?? 10
      const runs = []
      let skillDirs = []
      try {
        skillDirs = (await readdir(outputDir, { withFileTypes: true })).filter(entry => entry.isDirectory()).map(entry => entry.name)
      } catch {
        skillDirs = []
      }
      for (const skillName of skillDirs) {
        const skillDir = path.join(outputDir, skillName)
        let stampDirs = []
        try {
          stampDirs = (await readdir(skillDir, { withFileTypes: true })).filter(entry => entry.isDirectory()).map(entry => entry.name)
        } catch {
          continue
        }
        for (const timestamp of stampDirs) {
          const dir = path.join(skillDir, timestamp)
          let mtimeMs = 0
          try { mtimeMs = (await stat(dir)).mtimeMs } catch { continue }
          let metrics = null
          const metricsPath = path.join(dir, 'metrics.json')
          if (existsSync(metricsPath)) {
            try {
              const parsed = JSON.parse(await readFile(metricsPath, 'utf8'))
              if (isRecord(parsed)) metrics = parsed
            } catch { /* 单个坏 metrics 不影响列表 */ }
          }
          const metricSkill = typeof metrics?.skill_name === 'string' ? metrics.skill_name : skillName
          if (skillFilter !== undefined && skillFilter !== skillName && skillFilter !== metricSkill) continue
          const hasCandidate = existsSync(path.join(dir, 'evolved_skill.md')) || existsSync(path.join(dir, 'evolved_candidate.md'))
          runs.push({
            runDir: dir,
            skill: metricSkill,
            timestamp,
            status: isRecord(metrics) && typeof metrics.status === 'string' ? metrics.status : null,
            baselineScore: typeof metrics?.baseline_score === 'number' ? metrics.baseline_score : null,
            evolvedScore: typeof metrics?.evolved_score === 'number' ? metrics.evolved_score : null,
            improvement: typeof metrics?.improvement === 'number' ? metrics.improvement : null,
            pValue: typeof metrics?.p_value === 'number' ? metrics.p_value : null,
            hasDiff: existsSync(path.join(dir, 'skill.diff')),
            hasCandidate,
            modifiedAt: new Date(mtimeMs).toISOString(),
          })
        }
      }
      runs.sort((a, b) => Date.parse(b.modifiedAt) - Date.parse(a.modifiedAt))
      const limited = runs.slice(0, limit)
      const envWithOutput = { ...environment, outputDir, outputDirExists: existsSync(outputDir) }
      const envText = `environment: python=${envWithOutput.python} (exists=${envWithOutput.pythonExists ?? 'unknown'}) repo=${envWithOutput.repo} (exists=${envWithOutput.repoExists}) outputDir=${envWithOutput.outputDir} (exists=${envWithOutput.outputDirExists})`
      const parts = []
      if (skillDirs.length === 0) parts.push(`[skill_evolve_status] outputDir 不存在或没有批次：${outputDir}`)
      else parts.push(`[skill_evolve_status] outputDir=${outputDir} 共 ${runs.length} 次运行（显示最近 ${limited.length} 条）`)
      for (const item of limited) {
        const score = item.baselineScore !== null || item.evolvedScore !== null
          ? ` baseline=${item.baselineScore ?? 'null'} evolved=${item.evolvedScore ?? 'null'} improvement=${item.improvement ?? 'null'} p=${item.pValue ?? 'null'}`
          : ''
        parts.push(`- ${item.modifiedAt} ${item.runDir} status=${item.status ?? 'unknown'}${score}`)
      }
      parts.push(envText)
      return {
        command: 'skill_evolve_status', ok: true, mode: 'runs', runDir: null, status: null,
        metrics: null, files: [], candidatePath: null, diff: null, diffTruncated: false,
        runs: limited, environment: envWithOutput, text: parts.join('\n'),
      }
    },
  }

  for (const tool of [dryRunTool, runTool, statusTool]) ctx.tools.register(tool)
}
