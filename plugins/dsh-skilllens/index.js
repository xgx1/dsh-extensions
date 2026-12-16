/**
 * dsh-skilllens — 把 Microsoft SkillLens（repos/skill-evolution/SkillLens）的
 * 技能抽取 CLI（python -m skilllens extract）与 SKILL.md 导出适配器包成 DSH host 工具：
 * skilllens_extract、skilllens_export。
 *
 * 子进程直接 spawn（不经过 shell）；相对路径以会话工作目录为基准，~ 由插件展开。
 * 抽取用 Python 走独立 venv（默认 ~/.dsh/venvs/skilllens/bin/python），
 * 通过 PYTHONPATH 指向只读的 SkillLens 仓库根，不往子模块写安装产物。
 * @module dsh-skilllens
 */
import { spawn } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const name = 'dsh-skilllens'
export const inject = ['tools', 'workingDirectory']

const HERE = path.dirname(fileURLToPath(import.meta.url))
const EXPORT_SCRIPT = path.join(HERE, 'scripts', 'export_skills.py')
const DEFAULT_REPO = path.resolve(HERE, '..', '..', '..', 'repos', 'skill-evolution', 'SkillLens')

const CONFIG_DEFAULTS = {
  python: '~/.dsh/venvs/skilllens/bin/python',
  repo: DEFAULT_REPO,
  model: 'auto',
  baseUrl: 'http://127.0.0.1:10003/v1',
  timeoutMs: 600_000,
  maxTimeoutMs: 3_600_000,
  maxOutputBytes: 262_144,
}

function expandHome(value) {
  if (value === '~') return homedir()
  if (value.startsWith('~/') || value.startsWith('~\\')) return path.join(homedir(), value.slice(2))
  return value
}

/** 合并并校验插件配置；非法字段直接抛错，避免带着坏配置静默跑。 */
function resolveConfig(raw) {
  const config = { ...CONFIG_DEFAULTS, python: expandHome(CONFIG_DEFAULTS.python), repo: expandHome(CONFIG_DEFAULTS.repo) }
  if (raw === undefined || raw === null) return config
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new Error('dsh-skilllens: config 必须是对象')
  for (const key of ['python', 'repo', 'model', 'baseUrl']) {
    if (raw[key] === undefined) continue
    if (typeof raw[key] !== 'string' || raw[key].trim() === '') throw new Error(`dsh-skilllens: config.${key} 必须是非空字符串`)
    config[key] = key === 'python' || key === 'repo' ? expandHome(raw[key]) : raw[key].trim()
  }
  for (const key of ['timeoutMs', 'maxTimeoutMs', 'maxOutputBytes']) {
    if (raw[key] === undefined) continue
    if (typeof raw[key] !== 'number' || !Number.isFinite(raw[key]) || raw[key] <= 0) {
      throw new Error(`dsh-skilllens: config.${key} 必须是正数`)
    }
    config[key] = Math.floor(raw[key])
  }
  if (config.maxTimeoutMs < config.timeoutMs) {
    throw new Error('dsh-skilllens: config.maxTimeoutMs 不能小于 config.timeoutMs')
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

/**
 * 起一个 python 子进程并等它退出；超时或 exec.signal 取消时 SIGKILL。
 * 取消抛名字为 AbortError 的 Error，让宿主按取消记账；其余结果（含启动失败）都落到返回值里。
 */
function runProcess(argv, options) {
  return new Promise((resolve, reject) => {
    let child
    try {
      child = spawn(options.python, argv, {
        cwd: options.cwd,
        env: { ...process.env, ...(options.env ?? {}), PYTHONIOENCODING: 'utf-8', NO_COLOR: '1' },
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
        const error = new Error('skilllens 调用已取消')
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

/** 从 runProcess 结果拼出模型/程序两用的统一结果对象。 */
function finish(command, run, timeoutMs, maxOutputBytes, extras, extraLines = []) {
  const out = clipOutput(run.stdout, maxOutputBytes)
  const err = clipOutput(run.stderr, maxOutputBytes)
  const ok = run.exitCode === 0 && !run.timedOut
  const parts = []
  if (run.timedOut) parts.push(`[${command} 超时：超过 ${timeoutMs}ms，已终止子进程]`)
  else if (run.exitCode !== 0) parts.push(`[${command} 失败：退出码 ${run.exitCode ?? 'null'}]`)
  if (out.text.trim() !== '') parts.push(out.text.trimEnd())
  if (err.text.trim() !== '') parts.push(`[stderr]\n${err.text.trimEnd()}`)
  if (parts.length === 0) parts.push(`[${command}] 已执行，退出码 0（无输出）`)
  for (const line of extraLines) if (line) parts.push(line)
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

function pythonPathWith(repo) {
  const existing = process.env.PYTHONPATH
  return existing && existing !== '' ? `${repo}${path.delimiter}${existing}` : repo
}

/** 子进程 env：默认 loopback 端点时清空代理（DSH 环境带 all_proxy=socks5，httpx2 未装 socksio 会在构造 AsyncOpenAI 时报 ImportError；本机 API 池应直连）。 */
function extractChildEnv(config) {
  const env = { PYTHONPATH: pythonPathWith(config.repo) }
  let host = ''
  try {
    host = new URL(config.baseUrl).hostname.replace(/^\[|\]$/g, '')
  } catch {
    return env
  }
  if (host === '127.0.0.1' || host === 'localhost' || host === '::1') {
    for (const key of ['all_proxy', 'ALL_PROXY', 'http_proxy', 'HTTP_PROXY', 'https_proxy', 'HTTPS_PROXY']) env[key] = ''
    env.NO_PROXY = 'localhost,127.0.0.1,::1'
    env.no_proxy = env.NO_PROXY
  }
  return env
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
  text: { type: 'string', description: '给模型看的可读文本：状态行 + stdout + stderr + 结果摘要。' },
}

function objectSchema(properties, required) {
  return { type: 'object', additionalProperties: false, properties, required: required ?? Object.keys(properties) }
}

const SKILL_SUMMARY_SCHEMA = objectSchema({
  name: { type: 'string' },
  description: { type: 'string' },
  bodyChars: { type: 'integer' },
  references: { type: 'integer' },
  scripts: { type: 'integer' },
})

const EXTRACT_OUTPUT_SCHEMA = objectSchema({
  ...COMMON_OUTPUT_PROPERTIES,
  runDir: { oneOf: [{ type: 'string' }, { type: 'null' }], description: '本次抽取的 run 目录（从日志 Run directory: 解析，按会话工作目录解析成绝对路径）；失败时为 null。' },
  skillSetPath: { oneOf: [{ type: 'string' }, { type: 'null' }], description: '产出的 skill_set.json 绝对路径（从日志 Skill set saved to 解析）；失败时为 null。' },
  skills: {
    oneOf: [
      { type: 'array', items: SKILL_SUMMARY_SCHEMA },
      { type: 'null' },
    ],
    description: '从 skill_set.json 读到的技能清单（name/description/bodyChars/references/scripts）；失败或解析失败时为 null。',
  },
  parseError: OUT_STR_OR_NULL,
})

const EXPORTED_SKILL_SCHEMA = objectSchema({
  name: { type: 'string' },
  dir: { type: 'string' },
  skillMd: { type: 'string' },
  references: { type: 'array', items: { type: 'string' } },
  scripts: { type: 'array', items: { type: 'string' } },
  overwritten: { type: 'boolean' },
})

const EXPORT_OUTPUT_SCHEMA = objectSchema({
  ...COMMON_OUTPUT_PROPERTIES,
  outDir: { type: 'string', description: '导出目录（已按会话工作目录解析为绝对路径）。' },
  skillSet: { type: 'string', description: 'skill_set.json 路径（已按会话工作目录解析为绝对路径）。' },
  exported: {
    oneOf: [
      { type: 'array', items: EXPORTED_SKILL_SCHEMA },
      { type: 'null' },
    ],
    description: '写出的技能目录清单；失败时为 null。',
  },
  parseError: OUT_STR_OR_NULL,
})

const TIMEOUT_PARAM = { type: 'integer', description: '本次调用超时（毫秒），省略用插件配置 timeoutMs，上限为插件配置 maxTimeoutMs。' }

const EXTRACT_PARAMETERS = {
  type: 'object',
  additionalProperties: false,
  required: ['input'],
  properties: {
    input: {
      type: 'string',
      description: '对应 extract -i：经验池/轨迹 JSON 文件或目录路径。文件可以是 {trajectories:[...]}、顶层 Trajectory 数组、或单条 Trajectory（generic 字段：id/task_name/agent/steps[{role,content,tool_calls?,observation?}]/final_answer/reward/outcome/benchmark/task_id/metadata）；单文件还会自动探测 ATIF / mini-swe-agent / SpreadsheetBench 格式。相对路径以会话工作目录为基准。',
    },
    outputDir: {
      type: 'string',
      description: '对应 extract -o：输出目录；省略时用会话工作目录下的 output/。产物落在 <outputDir>/<benchmark>/<run_name>/skill_set.json（默认 benchmark=swebench）。',
    },
    model: { type: 'string', description: '对应 --set llm.model=...：抽取模型名；省略时用插件配置 model（默认 auto，本机 API 池 auto-router），单次可覆盖。' },
    baseUrl: { type: 'string', description: '对应 --set llm.base_url=...：OpenAI 兼容端点；省略时用插件配置 baseUrl（默认 http://127.0.0.1:10003/v1，本机 API 池 auto-router）。API key 为空时客户端用占位 EMPTY，本机路由不校验入站 Authorization。' },
    apiStyle: { type: 'string', enum: ['chat', 'responses'], description: '对应 --set llm.api_style=...：默认 chat（Chat Completions），兼容多数本机 OpenAI 路由；responses 走 /responses。' },
    method: { type: 'string', enum: ['parallel', 'sequential'], description: '对应 --set extraction.method=...：默认 parallel（论文主方法）。注意上游 471e833 的 sequential 路径读取了 config 里不存在的 extraction.snapshot_interval，会 AttributeError（未改只读子模块）。' },
    maxSkills: { type: 'integer', description: '对应 --set extraction.max_skills=N：最多产出多少个技能（正整数 >=1）。' },
    maxTrajectories: { type: 'integer', description: '对应 --max-trajectories N：限制参与抽取的轨迹条数（非负整数，0 = 全部；省略时由 CLI 默认 0 决定）。' },
    timeoutMs: TIMEOUT_PARAM,
  },
}

const EXPORT_PARAMETERS = {
  type: 'object',
  additionalProperties: false,
  required: ['skillSet'],
  properties: {
    skillSet: {
      type: 'string',
      description: 'skill_set.json 路径（SkillLens extract 的产物；schema：skills[].{name,description,body,references[{filename,content}],scripts[{filename,content}]}）。相对路径以会话工作目录为基准。',
    },
    outDir: {
      type: 'string',
      description: '导出目录；每个技能写到 <outDir>/<name>/SKILL.md，并附 references/<filename>、scripts/<filename>。省略时默认 <skillSet 所在目录>/<文件名>-skills/。不自动启用、不写 ~/.dsh/skills。',
    },
    timeoutMs: TIMEOUT_PARAM,
  },
}

const renderText = (_args, value) => [{ type: 'text', text: value.text }]

function truncate(text, max) {
  if (text.length <= max) return text
  return `${text.slice(0, max)}…`
}

function summarizeSkills(parsed) {
  if (!isRecord(parsed) || !Array.isArray(parsed.skills)) return { skills: null, parseError: 'skill_set.json 缺少 skills 数组' }
  const skills = parsed.skills.map(item => {
    const skill = isRecord(item) ? item : {}
    return {
      name: typeof skill.name === 'string' ? skill.name : '',
      description: typeof skill.description === 'string' ? skill.description : '',
      bodyChars: typeof skill.body === 'string' ? skill.body.length : 0,
      references: Array.isArray(skill.references) ? skill.references.length : 0,
      scripts: Array.isArray(skill.scripts) ? skill.scripts.length : 0,
    }
  })
  return { skills, parseError: null }
}

export async function apply(ctx, rawConfig) {
  const config = resolveConfig(rawConfig)
  const extractEnv = extractChildEnv(config)

  const extractTool = {
    name: 'skilllens_extract',
    description: 'SkillLens 技能抽取（包装 `python -m skilllens extract`）：从经验池/轨迹 JSON 里用 LLM tool-calling 提炼可复用技能，输出 skill_set.json（Agent Skills 对齐：skills[].{name,description,body,references,scripts}）。默认 parallel 方法、chat API 风格、provider=vllm；输入支持 {trajectories:[...]}、Trajectory 数组、单条 Trajectory 或目录。返回 runDir、skillSetPath 与技能清单；相对路径按会话工作目录解析。',
    parameters: EXTRACT_PARAMETERS,
    output: { schema: EXTRACT_OUTPUT_SCHEMA, render: renderText },
    async execute(args, exec) {
      if (!isRecord(args)) throw new Error('skilllens_extract 需要一个对象参数')
      const input = requireString(args, 'input')
      const outputDir = optionalString(args, 'outputDir')
      const model = optionalString(args, 'model') ?? config.model
      const baseUrl = optionalString(args, 'baseUrl') ?? config.baseUrl
      const apiStyle = optionalString(args, 'apiStyle') ?? 'chat'
      if (apiStyle !== 'chat' && apiStyle !== 'responses') throw new Error('参数 apiStyle 必须是 chat 或 responses')
      const method = optionalString(args, 'method') ?? 'parallel'
      if (method !== 'parallel' && method !== 'sequential') throw new Error('参数 method 必须是 parallel 或 sequential')
      const maxSkills = optionalInteger(args, 'maxSkills', value => value >= 1, '必须是正整数（>=1）')
      const maxTrajectories = optionalInteger(args, 'maxTrajectories', value => value >= 0, '必须是非负整数（0 = 全部）')
      const timeoutMs = resolveTimeout(args, config)

      const cwd = await sessionCwd(ctx, exec)
      const inputAbs = path.resolve(cwd, expandHome(input))
      const outputAbs = path.resolve(cwd, expandHome(outputDir ?? 'output'))

      const argv = [
        '-m', 'skilllens', 'extract',
        '-i', inputAbs,
        '-o', outputAbs,
        '--set', 'llm.provider=vllm',
        '--set', `llm.api_style=${apiStyle}`,
        '--set', `extraction.method=${method}`,
        '--set', `llm.model=${model}`,
        '--set', `llm.base_url=${baseUrl}`,
      ]
      if (maxSkills !== undefined) argv.push('--set', `extraction.max_skills=${maxSkills}`)
      if (maxTrajectories !== undefined) argv.push('--max-trajectories', String(maxTrajectories))

      const result = await runProcess(argv, {
        python: config.python,
        cwd,
        timeoutMs,
        signal: exec.signal,
        env: extractEnv,
      })

      let runDir = null
      let skillSetPath = null
      let skills = null
      let parseError = null
      if (result.exitCode === 0 && !result.timedOut) {
        const combined = `${result.stdout}\n${result.stderr}`
        const dirMatch = /Run directory:\s*(.+?)\s*$/m.exec(combined)
        const savedMatch = /Skill set saved to\s*(.+?)\s*$/m.exec(combined)
        if (dirMatch) runDir = path.resolve(cwd, expandHome(dirMatch[1].trim()))
        if (savedMatch) skillSetPath = path.resolve(cwd, expandHome(savedMatch[1].trim()))
        if (skillSetPath === null && runDir !== null) skillSetPath = path.join(runDir, 'skill_set.json')
        if (skillSetPath !== null) {
          if (runDir === null) runDir = path.dirname(skillSetPath)
          try {
            const parsed = JSON.parse(await readFile(skillSetPath, 'utf8'))
            const summarized = summarizeSkills(parsed)
            skills = summarized.skills
            parseError = summarized.parseError
          } catch (error) {
            parseError = `读取或解析 ${skillSetPath} 失败：${error.message}`
          }
        } else {
          parseError = '命令成功退出，但日志里没找到 skill_set.json 路径'
        }
      }

      const extraLines = []
      if (skillSetPath !== null) extraLines.push(`[skilllens] skill_set: ${skillSetPath}${skills === null ? '' : `（${skills.length} 个技能）`}`)
      if (skills !== null) for (const skill of skills) extraLines.push(`- ${skill.name}: ${truncate(skill.description, 120)}`)

      return finish('skilllens_extract', result, timeoutMs, config.maxOutputBytes, { runDir, skillSetPath, skills, parseError }, extraLines)
    },
  }

  const exportTool = {
    name: 'skilllens_export',
    description: 'SkillLens 技能导出适配器：把 skill_set.json 的 skills[] 写成 DSH/Agent Skills 目录结构（<outDir>/<name>/SKILL.md，frontmatter name/description + body，附 references/、scripts/），返回写出的路径。只落盘，不自动启用、不写 ~/.dsh/skills；拒绝非法技能名/路径穿越与软链接目标。',
    parameters: EXPORT_PARAMETERS,
    output: { schema: EXPORT_OUTPUT_SCHEMA, render: renderText },
    async execute(args, exec) {
      if (!isRecord(args)) throw new Error('skilllens_export 需要一个对象参数')
      const skillSet = requireString(args, 'skillSet')
      const outDir = optionalString(args, 'outDir')
      const timeoutMs = resolveTimeout(args, config)

      const cwd = await sessionCwd(ctx, exec)
      const skillSetAbs = path.resolve(cwd, expandHome(skillSet))
      const outDirAbs = outDir === undefined
        ? path.join(path.dirname(skillSetAbs), `${path.basename(skillSetAbs, path.extname(skillSetAbs))}-skills`)
        : path.resolve(cwd, expandHome(outDir))

      const argv = [EXPORT_SCRIPT, '--skill-set', skillSetAbs, '--out-dir', outDirAbs]
      const result = await runProcess(argv, {
        python: config.python,
        cwd,
        timeoutMs,
        signal: exec.signal,
      })

      let exported = null
      let parseError = null
      let resolvedOutDir = outDirAbs
      if (result.exitCode === 0 && !result.timedOut) {
        try {
          const parsed = JSON.parse(result.stdout)
          if (!isRecord(parsed) || !Array.isArray(parsed.skills)) {
            parseError = 'export_skills.py 的输出缺少 skills 数组'
          } else {
            if (typeof parsed.outDir === 'string' && parsed.outDir !== '') resolvedOutDir = parsed.outDir
            exported = parsed.skills.map(item => {
              const record = isRecord(item) ? item : {}
              return {
                name: typeof record.name === 'string' ? record.name : '',
                dir: typeof record.dir === 'string' ? record.dir : '',
                skillMd: typeof record.skillMd === 'string' ? record.skillMd : '',
                references: Array.isArray(record.references) ? record.references.map(String) : [],
                scripts: Array.isArray(record.scripts) ? record.scripts.map(String) : [],
                overwritten: record.overwritten === true,
              }
            })
          }
        } catch (error) {
          parseError = `解析 export_skills.py 输出失败：${error.message}`
        }
      }

      const extraLines = []
      if (exported !== null) {
        extraLines.push(`[skilllens] 已导出 ${exported.length} 个技能到 ${resolvedOutDir}`)
        for (const item of exported) extraLines.push(`- ${item.name}: ${item.skillMd}${item.overwritten ? '（覆盖已有目录）' : ''}`)
      }

      return finish('skilllens_export', result, timeoutMs, config.maxOutputBytes, {
        outDir: resolvedOutDir,
        skillSet: skillSetAbs,
        exported,
        parseError,
      }, extraLines)
    },
  }

  for (const tool of [extractTool, exportTool]) ctx.tools.register(tool)
}
