/**
 * dsh-evalopt — 把 EvalOpt（微软 AgentOpt 系列：用成对人类偏好演化开放式任务的评测器）
 * 包成 DSH host 工具：evalopt_score（单输出逐点打分，薄包装 Evaluator 类）与
 * evalopt_evolve / evalopt_evaluate / evalopt_mine_select / evalopt_mine_ingest /
 * evalopt_refine / evalopt_trim（子进程直接跑仓库 scripts/*.py）。
 *
 * 子进程不经过 shell；路径参数按会话工作目录解析为绝对路径并展开 ~（EvalOpt 脚本自身不展开 ~）。
 * 模型端点由 EVALOPT_BASE_URL / EVALOPT_API_KEY / EVALOPT_MODEL / EVALOPT_MAX_CONCURRENCY 环境变量
 * （或插件配置 baseUrl/apiKey/model/maxConcurrency）决定，必须支持 strict JSON-schema 输出。
 * @module dsh-evalopt
 */
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const name = 'dsh-evalopt'
export const inject = ['tools', 'workingDirectory']

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SCORE_SCRIPT = path.join(HERE, 'scripts', 'score.py')
const DEFAULT_REPO = path.resolve(HERE, '../../../repos/skill-evolution/EvalOpt')

function defaultPython() {
  const venv = process.platform === 'win32'
    ? path.join(homedir(), '.dsh', 'venvs', 'evalopt', 'Scripts', 'python.exe')
    : path.join(homedir(), '.dsh', 'venvs', 'evalopt', 'bin', 'python')
  return existsSync(venv) ? venv : 'python3'
}

const CONFIG_DEFAULTS = {
  python: defaultPython(),
  repo: DEFAULT_REPO,
  timeoutMs: 300_000,
  maxTimeoutMs: 3_600_000,
  maxOutputBytes: 262_144,
  baseUrl: undefined,
  apiKey: undefined,
  model: undefined,
  maxConcurrency: undefined,
}

function expandHome(value) {
  if (value === '~') return homedir()
  if (value.startsWith('~/') || value.startsWith('~\\')) return path.join(homedir(), value.slice(2))
  return value
}

/** 合并并校验插件配置；非法字段直接抛错，避免带着坏配置静默跑。 */
function resolveConfig(raw) {
  const config = { ...CONFIG_DEFAULTS }
  if (raw === undefined || raw === null) return config
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new Error('dsh-evalopt: config 必须是对象')
  if (raw.python !== undefined) {
    if (typeof raw.python !== 'string' || raw.python.trim() === '') throw new Error('dsh-evalopt: config.python 必须是非空字符串')
    config.python = expandHome(raw.python)
  }
  if (raw.repo !== undefined) {
    if (typeof raw.repo !== 'string' || raw.repo.trim() === '') throw new Error('dsh-evalopt: config.repo 必须是非空字符串')
    config.repo = path.resolve(expandHome(raw.repo))
  }
  for (const key of ['timeoutMs', 'maxTimeoutMs', 'maxOutputBytes']) {
    if (raw[key] === undefined) continue
    if (typeof raw[key] !== 'number' || !Number.isFinite(raw[key]) || raw[key] <= 0) {
      throw new Error('dsh-evalopt: config.' + key + ' 必须是正数')
    }
    config[key] = Math.floor(raw[key])
  }
  if (config.maxTimeoutMs < config.timeoutMs) {
    throw new Error('dsh-evalopt: config.maxTimeoutMs 不能小于 config.timeoutMs')
  }
  for (const key of ['baseUrl', 'apiKey', 'model']) {
    if (raw[key] === undefined) continue
    if (typeof raw[key] !== 'string' || raw[key].trim() === '') throw new Error('dsh-evalopt: config.' + key + ' 必须是非空字符串')
    config[key] = raw[key]
  }
  if (raw.maxConcurrency !== undefined) {
    if (typeof raw.maxConcurrency !== 'number' || !Number.isInteger(raw.maxConcurrency) || raw.maxConcurrency <= 0) {
      throw new Error('dsh-evalopt: config.maxConcurrency 必须是正整数')
    }
    config.maxConcurrency = raw.maxConcurrency
  }
  return config
}

const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value)

/** 合并 stdout/stderr，超过上限时保留头尾、标出总字节数。 */
function clipOutput(text, maxBytes) {
  const bytes = Buffer.byteLength(text, 'utf8')
  if (bytes <= maxBytes) return { text, truncated: false }
  const buffer = Buffer.from(text, 'utf8')
  const half = Math.floor(maxBytes / 2)
  const head = buffer.subarray(0, half).toString('utf8')
  const tail = buffer.subarray(buffer.length - half).toString('utf8')
  return {
    text: head + '\n…[输出共 ' + bytes + ' 字节，超过 ' + maxBytes + ' 字节上限，中间已截断]…\n' + tail,
    truncated: true,
  }
}

/**
 * 起一个子进程并等它退出；超时或 exec.signal 取消时 SIGKILL。
 * 取消抛名字为 AbortError 的 Error，让宿主按取消记账；其余结果（含启动失败）都落到返回值里。
 */
function runProcess(argv, options) {
  return new Promise((resolve, reject) => {
    let child
    try {
      child = spawn(argv[0], argv.slice(1), {
        cwd: options.cwd,
        env: options.env,
        stdio: [options.input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
      })
    } catch (error) {
      resolve({ exitCode: null, stdout: '', stderr: '无法启动 ' + argv[0] + '：' + error.message, timedOut: false })
      return
    }
    if (options.input !== undefined) {
      child.stdin.on('error', () => {})
      child.stdin.end(options.input)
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
        const error = new Error('evalopt 调用已取消')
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
      stderr: stderr + (stderr === '' ? '' : '\n') + '无法启动 ' + argv[0] + '：' + error.message,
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
  if (run.timedOut) parts.push('[' + command + ' 超时：超过 ' + timeoutMs + 'ms，已终止子进程]')
  else if (run.exitCode !== 0) parts.push('[' + command + ' 失败：退出码 ' + (run.exitCode ?? 'null') + ']')
  if (out.text.trim() !== '') parts.push(out.text.trimEnd())
  if (err.text.trim() !== '') parts.push('[stderr]\n' + err.text.trimEnd())
  if (parts.length === 0) parts.push('[' + command + '] 已执行，退出码 0（无输出）')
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

function parseJsonObject(text) {
  try {
    const value = JSON.parse(text)
    return isRecord(value) ? value : null
  } catch {
    return null
  }
}

function requireString(args, key) {
  const value = args?.[key]
  if (typeof value !== 'string' || value.trim() === '') throw new Error('参数 ' + key + ' 必须是非空字符串')
  return value
}

function optionalString(args, key) {
  const value = args?.[key]
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string' || value.trim() === '') throw new Error('参数 ' + key + ' 必须是非空字符串（或省略）')
  return value
}

function optionalBoolean(args, key) {
  const value = args?.[key]
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'boolean') throw new Error('参数 ' + key + ' 必须是布尔值')
  return value
}

function optionalInteger(args, key, check, describe) {
  const value = args?.[key]
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'number' || !Number.isInteger(value)) throw new Error('参数 ' + key + ' 必须是整数')
  if (check && !check(value)) throw new Error('参数 ' + key + ' ' + describe)
  return value
}

function optionalNumber(args, key, check, describe) {
  const value = args?.[key]
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error('参数 ' + key + ' 必须是有限数值')
  if (check && !check(value)) throw new Error('参数 ' + key + ' ' + describe)
  return value
}

function requireStringArray(args, key) {
  const value = args?.[key]
  if (!Array.isArray(value) || value.length === 0) throw new Error('参数 ' + key + ' 必须是非空字符串数组')
  if (value.some(item => typeof item !== 'string' || item.trim() === '')) throw new Error('参数 ' + key + ' 必须是非空字符串数组')
  return value
}

function optionalStringArray(args, key) {
  const value = args?.[key]
  if (value === undefined || value === null) return undefined
  if (!Array.isArray(value)) throw new Error('参数 ' + key + ' 必须是字符串数组')
  if (value.some(item => typeof item !== 'string' || item.trim() === '')) throw new Error('参数 ' + key + ' 必须是非空字符串数组')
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
const OUT_NUM_OR_NULL = { oneOf: [{ type: 'number' }, { type: 'null' }] }
const OUT_OBJ_OR_NULL = { oneOf: [{ type: 'object', additionalProperties: true }, { type: 'null' }] }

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

const CRITIQUE_ITEM_SCHEMA = {
  type: 'object',
  additionalProperties: true,
  properties: {
    field: { type: 'string' },
    observed: { type: 'string' },
    best: { type: 'string' },
    cost: { type: 'number' },
    definition: { type: 'string' },
  },
}

const SCORE_OUTPUT_SCHEMA = objectSchema({
  ...COMMON_OUTPUT_PROPERTIES,
  spec: { type: 'string', description: '传给评分的 evaluator spec 路径（按会话工作目录解析为绝对路径）。' },
  score: OUT_NUM_OR_NULL,
  sheet: OUT_OBJ_OR_NULL,
  observations: OUT_OBJ_OR_NULL,
  critique: { oneOf: [{ type: 'array', items: CRITIQUE_ITEM_SCHEMA }, { type: 'null' }] },
  critiqueText: OUT_STR_OR_NULL,
  report: OUT_STR_OR_NULL,
})

const EVOLVE_OUTPUT_SCHEMA = objectSchema({
  ...COMMON_OUTPUT_PROPERTIES,
  seed: { type: 'string' },
  pairs: { type: 'string' },
  out: { type: 'string' },
  finalPath: { type: 'string', description: '演化产出的最佳评测器 out/final.json（绝对路径）。' },
  statePath: { type: 'string', description: '演化状态 out/state.json（绝对路径）。' },
  finalExists: { type: 'boolean', description: '运行结束时 out/final.json 是否存在。' },
})

const EVALUATE_OUTPUT_SCHEMA = objectSchema({
  ...COMMON_OUTPUT_PROPERTIES,
  evaluators: { type: 'array', items: { type: 'string' } },
  pairs: { type: 'string' },
  cache: { type: 'string' },
})

const MINE_SELECT_OUTPUT_SCHEMA = objectSchema({
  ...COMMON_OUTPUT_PROPERTIES,
  config: { type: 'string' },
  out: { type: 'string' },
  questionsPath: { type: 'string', description: '盲评问题 out/annotation/questions.jsonl（绝对路径）。' },
  keyPath: { type: 'string', description: '盲评密钥 out/annotation/key.json（绝对路径）。' },
})

const MINE_INGEST_OUTPUT_SCHEMA = objectSchema({
  ...COMMON_OUTPUT_PROPERTIES,
  out: { type: 'string' },
  answers: { type: 'string' },
  pairsPath: { type: 'string', description: '汇总出的训练偏好对 out/pairs.jsonl（绝对路径）。' },
  needsAdjudicationPath: { type: 'string', description: '需要第三位裁决者的问题 out/annotation/needs_adjudication.jsonl（绝对路径）。' },
})

const REFINE_OUTPUT_SCHEMA = objectSchema({
  ...COMMON_OUTPUT_PROPERTIES,
  inputs: { type: 'string' },
  out: { type: 'string' },
  cache: { type: 'string' },
})

const TRIM_OUTPUT_SCHEMA = objectSchema({
  ...COMMON_OUTPUT_PROPERTIES,
  evaluator: { type: 'string' },
  out: { type: 'string' },
})

const TIMEOUT_PARAM = { type: 'integer', description: '本次调用超时（毫秒），省略用插件配置 timeoutMs，上限为插件配置 maxTimeoutMs。' }

const SCORE_PARAMETERS = {
  type: 'object',
  additionalProperties: false,
  required: ['spec', 'task', 'candidate'],
  properties: {
    spec: { type: 'string', description: 'evaluator spec JSON 路径（如 configs/t2i_seed.json 或演化产出的 final.json）；相对路径以会话工作目录为基准，支持 ~。' },
    task: { type: 'string', description: '任务文本（与 pairs 里的 task 相同）。' },
    candidate: {
      type: 'object',
      additionalProperties: false,
      properties: {
        content: { type: 'string', description: '候选输出的文本内容（文案/答案/代码等）。' },
        images: { type: 'array', items: { type: 'string' }, description: '候选输出的图片路径列表（生成的图、渲染截图等）；相对路径以会话工作目录为基准。' },
      },
    },
    taskImages: { type: 'array', items: { type: 'string' }, description: '任务自带图片路径列表（如图片描述任务的输入图）；相对路径以会话工作目录为基准。' },
    cacheDir: { type: 'string', description: '缓存目录；省略则不缓存（每次都请求模型）。sheet/observation 调用按内容哈希缓存，复跑同一 task/candidate 可复用。' },
    top: { type: 'integer', description: 'critique 返回的失分最多字段条数，默认 5。' },
    timeoutMs: TIMEOUT_PARAM,
  },
}

const EVOLVE_PARAMETERS = {
  type: 'object',
  additionalProperties: false,
  required: ['seed', 'pairs', 'out'],
  properties: {
    seed: { type: 'string', description: '种子 evaluator spec JSON（对应 --seed）。' },
    pairs: { type: 'string', description: '训练偏好对 JSONL（对应 --pairs）。' },
    out: { type: 'string', description: '运行目录（对应 --out，写 state.json / cache/ / final.json；重跑同一目录会断点续跑）。' },
    fit: { type: 'integer', description: '对应 --fit：残差分析与拟合 utilities 的偏好对数，默认 1500。' },
    check: { type: 'integer', description: '对应 --check：实现检查与有效性检查的偏好对数，默认 1000。' },
    confirm: { type: 'integer', description: '对应 --confirm：验证用偏好对数，默认 1500。' },
    steps: { type: 'integer', description: '对应 --steps：总尝试次数，默认 12。' },
    maxSteps: { type: 'integer', description: '对应 --max-steps：每个方向最多尝试次数，默认 4。' },
    noReweight: { type: 'boolean', description: '对应 --no-reweight：不做 reweight 方向。' },
    priorValidations: { type: 'integer', description: '对应 --prior-validations：此前在同一 CONFIRM 上做过的选择次数（默认 0）。' },
    exclude: { type: 'array', items: { type: 'string' }, description: '对应 --exclude：JSON 文件列表，每个文件是应排除的 pair id 数组。' },
    splitSeed: { type: 'string', description: '对应 --split-seed：任务不相交 FIT/CHECK/CONFIRM 切分的种子，默认 split。' },
    model: { type: 'string', description: '对应 --model：演化 agent 的模型（默认 EVALOPT_MODEL）。' },
    effort: { type: 'string', description: '对应 --effort：推理模型的 reasoning effort。' },
    domain: { type: 'string', description: '对应 --domain：输出类型，如 text-to-image、webpage、slides、summarization，默认 text-to-image。' },
    workers: { type: 'integer', description: '对应 --workers：judge 并行度，默认 64。' },
    discover: { type: 'integer', description: '对应 --discover：discover 方向每个方向的 screen 数（推荐 3）；0 表示用 correct 方向。' },
    resumeFrom: { type: 'string', description: '对应 --resume-from：更早一次运行的 state.json，继承其 pool 与 screening 记录。' },
    timeoutMs: TIMEOUT_PARAM,
  },
}

const EVALUATE_PARAMETERS = {
  type: 'object',
  additionalProperties: false,
  required: ['evaluators', 'pairs', 'cache'],
  properties: {
    evaluators: { type: 'array', items: { type: 'string' }, description: 'evaluator spec 列表（逐个传 --evaluator）；第一个是基线，其余与它比较（至少 1 个）。' },
    pairs: { type: 'string', description: '留出集偏好对 JSONL（对应 --pairs）。' },
    cache: { type: 'string', description: '调用缓存目录（对应 --cache）；共享同一 task sheet / observation group 的 evaluator 复用缓存。' },
    workers: { type: 'integer', description: '对应 --workers：并行 judge 调用数，默认 64。' },
    tie: { type: 'number', description: '对应 --tie：平局权重，默认 0.0。' },
    timeoutMs: TIMEOUT_PARAM,
  },
}

const MINE_SELECT_PARAMETERS = {
  type: 'object',
  additionalProperties: false,
  required: ['config', 'out'],
  properties: {
    config: { type: 'string', description: 'mining 配置 JSON（对应 mine.py select --config，格式见 configs/mining.example.json）。' },
    out: { type: 'string', description: '采集输出目录（对应 --out）：selected.jsonl / labelled_pairs.jsonl / annotation/questions.jsonl / annotation/key.json。' },
    workers: { type: 'integer', description: '对应 --workers：signal 打分并行度，默认 32。' },
    timeoutMs: TIMEOUT_PARAM,
  },
}

const MINE_INGEST_PARAMETERS = {
  type: 'object',
  additionalProperties: false,
  required: ['out', 'answers'],
  properties: {
    out: { type: 'string', description: 'select 阶段的输出目录（对应 --out，需含 selected.jsonl 与 annotation/key.json）。' },
    answers: { type: 'string', description: '标注答案 JSONL（对应 --answers）：每行 {question_id, rater, answer: A|B|tie, adjudicator}。' },
    raters: { type: 'integer', description: '对应 --raters：每人问题需要几位评分者才裁决，默认 2。' },
    timeoutMs: TIMEOUT_PARAM,
  },
}

const REFINE_PARAMETERS = {
  type: 'object',
  additionalProperties: false,
  required: ['inputs', 'out', 'cache'],
  properties: {
    inputs: { type: 'string', description: '输入 JSONL（对应 --inputs）：每行 {id, task, task_images?, output, output_images?}。' },
    out: { type: 'string', description: '输出 JSONL（对应 --out）：追加 critique 与 revised。' },
    cache: { type: 'string', description: 'evaluator 与 generator 调用缓存目录（对应 --cache）。' },
    evaluator: { type: 'string', description: '对应 --evaluator：用其 critique 指导改写（省略则无 critique 的基线改写）。' },
    model: { type: 'string', description: '对应 --model：generator 模型（默认 EVALOPT_MODEL）。' },
    effort: { type: 'string', description: '对应 --effort：generator 的 reasoning effort。' },
    domain: { type: 'string', description: '对应 --domain：输出类型，如 image caption、summary、webpage，默认 text。' },
    top: { type: 'integer', description: '对应 --top：每条 critique 列出的薄弱项数，默认 5。' },
    sameLength: { type: 'boolean', description: '对应 --same-length：要求改写后的长度与原文接近（±10%）。' },
    workers: { type: 'integer', description: '对应 --workers：并行度，默认 32。' },
    timeoutMs: TIMEOUT_PARAM,
  },
}

const TRIM_PARAMETERS = {
  type: 'object',
  additionalProperties: false,
  required: ['evaluator', 'out'],
  properties: {
    evaluator: { type: 'string', description: '演化后的 evaluator spec（对应 --evaluator，如某次 run 的 final.json）。' },
    out: { type: 'string', description: '裁剪后可部署 evaluator 的输出路径（对应 --out）。' },
    timeoutMs: TIMEOUT_PARAM,
  },
}

const renderText = (_args, value) => [{ type: 'text', text: value.text }]

export async function apply(ctx, rawConfig) {
  const config = resolveConfig(rawConfig)

  function childEnv() {
    const env = { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONDONTWRITEBYTECODE: '1' }
    if (config.baseUrl !== undefined) env.EVALOPT_BASE_URL = config.baseUrl
    if (config.apiKey !== undefined) env.EVALOPT_API_KEY = config.apiKey
    if (config.model !== undefined) env.EVALOPT_MODEL = config.model
    if (config.maxConcurrency !== undefined) env.EVALOPT_MAX_CONCURRENCY = String(config.maxConcurrency)
    return env
  }

  /** 跑一个 python 脚本；script 必须存在，不存在时返回可读失败而不是抛异常。 */
  async function spawnPython(script, argv, options) {
    if (!existsSync(script)) {
      return {
        exitCode: null,
        stdout: '',
        stderr: '脚本不存在：' + script + '（检查 dsh-evalopt 的 config.repo / 随包 scripts/score.py）',
        timedOut: false,
      }
    }
    return runProcess([config.python, script, ...argv], {
      cwd: options.cwd,
      env: childEnv(),
      timeoutMs: options.timeoutMs,
      signal: options.signal,
      input: options.input,
    })
  }

  async function runRepoScript(scriptName, argv, cwd, timeoutMs, signal) {
    return spawnPython(path.join(config.repo, 'scripts', scriptName), argv, { cwd, timeoutMs, signal })
  }

  const scoreTool = {
    name: 'evalopt_score',
    description: '用 EvalOpt 的 evaluator spec 给单个输出打分（薄包装 evalopt.evaluator.Evaluator：load → sheet → observe → score/critique）。返回数值 score、observations、按失分排序的 critique 与可读 critiqueText/report；模型端点由 EVALOPT_BASE_URL / EVALOPT_API_KEY / EVALOPT_MODEL 或插件配置 baseUrl/apiKey/model 决定，必须支持 strict JSON-schema 输出（候选含图时还需视觉输入）。',
    parameters: SCORE_PARAMETERS,
    output: { schema: SCORE_OUTPUT_SCHEMA, render: renderText },
    async execute(args, exec) {
      if (!isRecord(args)) throw new Error('evalopt_score 需要一个对象参数')
      const spec = requireString(args, 'spec')
      const task = requireString(args, 'task')
      if (!isRecord(args.candidate)) throw new Error('参数 candidate 必须是对象（content 或 images 至少给一项）')
      const cand = args.candidate
      if (cand.content !== undefined && typeof cand.content !== 'string') throw new Error('参数 candidate.content 必须是字符串')
      let images
      if (cand.images !== undefined) {
        if (!Array.isArray(cand.images) || cand.images.some(v => typeof v !== 'string' || v.trim() === '')) {
          throw new Error('参数 candidate.images 必须是非空字符串数组')
        }
        images = cand.images
      }
      const content = typeof cand.content === 'string' ? cand.content : ''
      if (content.trim() === '' && (images === undefined || images.length === 0)) {
        throw new Error('参数 candidate 至少要给非空的 content 或 images 之一')
      }
      const top = optionalInteger(args, 'top', value => value > 0, '必须是正整数') ?? 5
      const cacheDir = optionalString(args, 'cacheDir')
      const taskImages = optionalStringArray(args, 'taskImages') ?? []
      const timeoutMs = resolveTimeout(args, config)
      const cwd = await sessionCwd(ctx, exec)
      const specAbs = path.resolve(cwd, expandHome(spec))
      const cacheAbs = cacheDir === undefined ? null : path.resolve(cwd, expandHome(cacheDir))
      const payload = {
        spec: specAbs,
        task,
        candidate: {
          ...(content !== '' ? { content } : {}),
          ...(images !== undefined ? { images: images.map(item => path.resolve(cwd, expandHome(item))) } : {}),
        },
        task_images: taskImages.map(item => path.resolve(cwd, expandHome(item))),
        cache_dir: cacheAbs,
        top,
      }
      const run = await spawnPython(SCORE_SCRIPT, ['--repo', config.repo], {
        cwd,
        timeoutMs,
        signal: exec.signal,
        input: JSON.stringify(payload),
      })
      const parsed = run.exitCode === 0 && !run.timedOut ? parseJsonObject(run.stdout) : null
      const extras = {
        spec: specAbs,
        score: parsed !== null && typeof parsed.score === 'number' ? parsed.score : null,
        sheet: parsed !== null && isRecord(parsed.sheet) ? parsed.sheet : null,
        observations: parsed !== null && isRecord(parsed.observations) ? parsed.observations : null,
        critique: parsed !== null && Array.isArray(parsed.critique) ? parsed.critique : null,
        critiqueText: parsed !== null && typeof parsed.critique_text === 'string' ? parsed.critique_text : null,
        report: parsed !== null && typeof parsed.report === 'string' ? parsed.report : null,
      }
      return finish('evalopt_score', run, timeoutMs, config.maxOutputBytes, extras)
    },
  }

  const evolveTool = {
    name: 'evalopt_evolve',
    description: '用成对偏好演化 evaluator（包装 scripts/evolve.py）：深度优先搜索 reweight / discover / correct 方向，产出 out/final.json（验证选出的最佳 spec）、state.json 与 cache/。重跑同一 out 断点续跑。这是重离线任务（默认数千对、大量模型调用，可能运行很久）：默认 300s 超时，需要时调大 timeoutMs（上限 config.maxTimeoutMs，默认 1h）或在会话外直接跑脚本。',
    parameters: EVOLVE_PARAMETERS,
    output: { schema: EVOLVE_OUTPUT_SCHEMA, render: renderText },
    async execute(args, exec) {
      if (!isRecord(args)) throw new Error('evalopt_evolve 需要一个对象参数')
      const seed = requireString(args, 'seed')
      const pairs = requireString(args, 'pairs')
      const out = requireString(args, 'out')
      const fit = optionalInteger(args, 'fit', value => value > 0, '必须是正整数')
      const check = optionalInteger(args, 'check', value => value > 0, '必须是正整数')
      const confirm = optionalInteger(args, 'confirm', value => value > 0, '必须是正整数')
      const steps = optionalInteger(args, 'steps', value => value > 0, '必须是正整数')
      const maxSteps = optionalInteger(args, 'maxSteps', value => value > 0, '必须是正整数')
      const noReweight = optionalBoolean(args, 'noReweight')
      const priorValidations = optionalInteger(args, 'priorValidations', value => value >= 0, '必须是非负整数')
      const exclude = optionalStringArray(args, 'exclude')
      const splitSeed = optionalString(args, 'splitSeed')
      const model = optionalString(args, 'model')
      const effort = optionalString(args, 'effort')
      const domain = optionalString(args, 'domain')
      const workers = optionalInteger(args, 'workers', value => value > 0, '必须是正整数')
      const discover = optionalInteger(args, 'discover', value => value >= 0, '必须是非负整数')
      const resumeFrom = optionalString(args, 'resumeFrom')
      const timeoutMs = resolveTimeout(args, config)
      const cwd = await sessionCwd(ctx, exec)
      const seedAbs = path.resolve(cwd, expandHome(seed))
      const pairsAbs = path.resolve(cwd, expandHome(pairs))
      const outAbs = path.resolve(cwd, expandHome(out))
      const argv = ['--seed', seedAbs, '--pairs', pairsAbs, '--out', outAbs]
      const numeric = [['fit', '--fit', fit], ['check', '--check', check], ['confirm', '--confirm', confirm], ['steps', '--steps', steps], ['maxSteps', '--max-steps', maxSteps], ['priorValidations', '--prior-validations', priorValidations], ['workers', '--workers', workers], ['discover', '--discover', discover]]
      for (const entry of numeric) {
        if (entry[2] !== undefined) argv.push(entry[1], String(entry[2]))
      }
      if (noReweight === true) argv.push('--no-reweight')
      const textual = [['splitSeed', '--split-seed', splitSeed], ['model', '--model', model], ['effort', '--effort', effort], ['domain', '--domain', domain], ['resumeFrom', '--resume-from', resumeFrom]]
      for (const entry of textual) {
        if (entry[2] !== undefined) argv.push(entry[1], entry[2])
      }
      if (exclude !== undefined && exclude.length > 0) {
        argv.push('--exclude', ...exclude.map(item => path.resolve(cwd, expandHome(item))))
      }
      const run = await runRepoScript('evolve.py', argv, cwd, timeoutMs, exec.signal)
      return finish('evalopt_evolve', run, timeoutMs, config.maxOutputBytes, {
        seed: seedAbs,
        pairs: pairsAbs,
        out: outAbs,
        finalPath: path.join(outAbs, 'final.json'),
        statePath: path.join(outAbs, 'state.json'),
        finalExists: existsSync(path.join(outAbs, 'final.json')),
      })
    },
  }

  const evaluateTool = {
    name: 'evalopt_evaluate',
    description: '在留出偏好对上评测并对比 evaluator（包装 scripts/evaluate.py）：第一个 evaluator 是基线，其余与它比较 vote-weighted agreement 与 accuracy（按 input 聚类的 bootstrap 95% 区间）。返回脚本输出的对比指标文本。',
    parameters: EVALUATE_PARAMETERS,
    output: { schema: EVALUATE_OUTPUT_SCHEMA, render: renderText },
    async execute(args, exec) {
      if (!isRecord(args)) throw new Error('evalopt_evaluate 需要一个对象参数')
      const evaluators = requireStringArray(args, 'evaluators')
      const pairs = requireString(args, 'pairs')
      const cache = requireString(args, 'cache')
      const workers = optionalInteger(args, 'workers', value => value > 0, '必须是正整数')
      const tie = optionalNumber(args, 'tie', undefined, undefined)
      const timeoutMs = resolveTimeout(args, config)
      const cwd = await sessionCwd(ctx, exec)
      const evaluatorsAbs = evaluators.map(item => path.resolve(cwd, expandHome(item)))
      const pairsAbs = path.resolve(cwd, expandHome(pairs))
      const cacheAbs = path.resolve(cwd, expandHome(cache))
      const argv = []
      for (const item of evaluatorsAbs) argv.push('--evaluator', item)
      argv.push('--pairs', pairsAbs, '--cache', cacheAbs)
      if (workers !== undefined) argv.push('--workers', String(workers))
      if (tie !== undefined) argv.push('--tie', String(tie))
      const run = await runRepoScript('evaluate.py', argv, cwd, timeoutMs, exec.signal)
      return finish('evalopt_evaluate', run, timeoutMs, config.maxOutputBytes, {
        evaluators: evaluatorsAbs,
        pairs: pairsAbs,
        cache: cacheAbs,
      })
    },
  }

  const mineSelectTool = {
    name: 'evalopt_mine_select',
    description: '偏好采集第一步（包装 scripts/mine.py select）：按 mining 配置给候选池打分，选出信号分歧的对比与锚点对，写出 selected.jsonl / labelled_pairs.jsonl 与盲评问题 annotation/questions.jsonl + annotation/key.json（答案需另行收集后交 evalopt_mine_ingest）。',
    parameters: MINE_SELECT_PARAMETERS,
    output: { schema: MINE_SELECT_OUTPUT_SCHEMA, render: renderText },
    async execute(args, exec) {
      if (!isRecord(args)) throw new Error('evalopt_mine_select 需要一个对象参数')
      const configPath = requireString(args, 'config')
      const out = requireString(args, 'out')
      const workers = optionalInteger(args, 'workers', value => value > 0, '必须是正整数')
      const timeoutMs = resolveTimeout(args, config)
      const cwd = await sessionCwd(ctx, exec)
      const configAbs = path.resolve(cwd, expandHome(configPath))
      const outAbs = path.resolve(cwd, expandHome(out))
      const argv = ['select', '--config', configAbs, '--out', outAbs]
      if (workers !== undefined) argv.push('--workers', String(workers))
      const run = await runRepoScript('mine.py', argv, cwd, timeoutMs, exec.signal)
      return finish('evalopt_mine_select', run, timeoutMs, config.maxOutputBytes, {
        config: configAbs,
        out: outAbs,
        questionsPath: path.join(outAbs, 'annotation', 'questions.jsonl'),
        keyPath: path.join(outAbs, 'annotation', 'key.json'),
      })
    },
  }

  const mineIngestTool = {
    name: 'evalopt_mine_ingest',
    description: '偏好采集第二步（包装 scripts/mine.py ingest）：按 annotation/key.json 裁决标注答案，写出 pairs.jsonl / pairs_<dimension>.jsonl 与 annotation/needs_adjudication.jsonl。',
    parameters: MINE_INGEST_PARAMETERS,
    output: { schema: MINE_INGEST_OUTPUT_SCHEMA, render: renderText },
    async execute(args, exec) {
      if (!isRecord(args)) throw new Error('evalopt_mine_ingest 需要一个对象参数')
      const out = requireString(args, 'out')
      const answers = requireString(args, 'answers')
      const raters = optionalInteger(args, 'raters', value => value > 0, '必须是正整数')
      const timeoutMs = resolveTimeout(args, config)
      const cwd = await sessionCwd(ctx, exec)
      const outAbs = path.resolve(cwd, expandHome(out))
      const answersAbs = path.resolve(cwd, expandHome(answers))
      const argv = ['ingest', '--out', outAbs, '--answers', answersAbs]
      if (raters !== undefined) argv.push('--raters', String(raters))
      const run = await runRepoScript('mine.py', argv, cwd, timeoutMs, exec.signal)
      return finish('evalopt_mine_ingest', run, timeoutMs, config.maxOutputBytes, {
        out: outAbs,
        answers: answersAbs,
        pairsPath: path.join(outAbs, 'pairs.jsonl'),
        needsAdjudicationPath: path.join(outAbs, 'annotation', 'needs_adjudication.jsonl'),
      })
    },
  }

  const refineTool = {
    name: 'evalopt_refine',
    description: '用 evaluator 的 critique 指导改写输出（包装 scripts/refine.py）：对输入 JSONL 的每条输出给出 critique 与 revised，写回输出 JSONL。',
    parameters: REFINE_PARAMETERS,
    output: { schema: REFINE_OUTPUT_SCHEMA, render: renderText },
    async execute(args, exec) {
      if (!isRecord(args)) throw new Error('evalopt_refine 需要一个对象参数')
      const inputs = requireString(args, 'inputs')
      const out = requireString(args, 'out')
      const cache = requireString(args, 'cache')
      const evaluator = optionalString(args, 'evaluator')
      const model = optionalString(args, 'model')
      const effort = optionalString(args, 'effort')
      const domain = optionalString(args, 'domain')
      const top = optionalInteger(args, 'top', value => value > 0, '必须是正整数')
      const sameLength = optionalBoolean(args, 'sameLength')
      const workers = optionalInteger(args, 'workers', value => value > 0, '必须是正整数')
      const timeoutMs = resolveTimeout(args, config)
      const cwd = await sessionCwd(ctx, exec)
      const inputsAbs = path.resolve(cwd, expandHome(inputs))
      const outAbs = path.resolve(cwd, expandHome(out))
      const cacheAbs = path.resolve(cwd, expandHome(cache))
      const argv = ['--inputs', inputsAbs, '--out', outAbs, '--cache', cacheAbs]
      if (evaluator !== undefined) argv.push('--evaluator', path.resolve(cwd, expandHome(evaluator)))
      if (model !== undefined) argv.push('--model', model)
      if (effort !== undefined) argv.push('--effort', effort)
      if (domain !== undefined) argv.push('--domain', domain)
      if (top !== undefined) argv.push('--top', String(top))
      if (sameLength === true) argv.push('--same-length')
      if (workers !== undefined) argv.push('--workers', String(workers))
      const run = await runRepoScript('refine.py', argv, cwd, timeoutMs, exec.signal)
      return finish('evalopt_refine', run, timeoutMs, config.maxOutputBytes, {
        inputs: inputsAbs,
        out: outAbs,
        cache: cacheAbs,
      })
    },
  }

  const trimTool = {
    name: 'evalopt_trim',
    description: '把演化后的 evaluator 裁剪成可部署版本（包装 scripts/trim.py）：保留种子的 observation groups，把演化新增且 program 实际打分的字段合并进一个组（每个输出一次 judge 调用）。裁剪后应先用 evalopt_evaluate 在留出集复核。',
    parameters: TRIM_PARAMETERS,
    output: { schema: TRIM_OUTPUT_SCHEMA, render: renderText },
    async execute(args, exec) {
      if (!isRecord(args)) throw new Error('evalopt_trim 需要一个对象参数')
      const evaluator = requireString(args, 'evaluator')
      const out = requireString(args, 'out')
      const timeoutMs = resolveTimeout(args, config)
      const cwd = await sessionCwd(ctx, exec)
      const evaluatorAbs = path.resolve(cwd, expandHome(evaluator))
      const outAbs = path.resolve(cwd, expandHome(out))
      const argv = ['--evaluator', evaluatorAbs, '--out', outAbs]
      const run = await runRepoScript('trim.py', argv, cwd, timeoutMs, exec.signal)
      return finish('evalopt_trim', run, timeoutMs, config.maxOutputBytes, {
        evaluator: evaluatorAbs,
        out: outAbs,
      })
    },
  }

  for (const tool of [scoreTool, evolveTool, evaluateTool, mineSelectTool, mineIngestTool, refineTool, trimTool]) {
    ctx.tools.register(tool)
  }
}
