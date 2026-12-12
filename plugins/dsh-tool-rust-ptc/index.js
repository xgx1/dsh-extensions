/**
 * dsh-tool-rust-ptc — 空白模式唯一的一枚工具。
 *
 * 常驻 crate 在 ~/.dsh/rust_run；一次调用带一串 ops，顺序执行、失败即停。
 * 真正的活在程序里做（std::fs / std::process），工作目录是会话工作区。
 * 模型可见的文案一律中文：本文件的字符串就是提示词。
 * @module dsh-tool-rust-ptc
 */
import { spawn } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

export const name = 'tool-rust-ptc'
export const inject = ['tools', 'workingDirectory', 'systemPrompt']

const TOOL_NAME = 'run_rust'
const CRATE_DIR = path.join(os.homedir(), '.dsh', 'rust_run')
const MANIFEST = path.join(CRATE_DIR, 'Cargo.toml')
const MAIN = path.join(CRATE_DIR, 'src', 'main.rs')
const TARGET_DIR = path.join(os.homedir(), '.cache', 'rust_run', 'target')
const BINARY = path.join(TARGET_DIR, 'debug', 'rust_run')
const MANIFEST_TEXT = '[package]\nname = "rust_run"\nversion = "0.1.0"\nedition = "2021"\n'
const BUILD_TIMEOUT_MS = 240_000
const RUN_TIMEOUT_MS = 600_000
const MAX_OUTPUT_BYTES = 64 * 1024
const RUN_LOG = path.join(CRATE_DIR, 'out', 'run.log')
const HEAD_LINES = 40
const TAIL_LINES = 60

const ignoreExist = error => { if (error.code !== 'EEXIST') throw error }

/** 只补缺：已经存在的东西一个字节都不动，模型改过的程序不会被重启重置。 */
async function ensureCrate() {
  await fs.mkdir(path.dirname(MAIN), { recursive: true })
  await fs.writeFile(MANIFEST, MANIFEST_TEXT, { flag: 'wx' }).catch(ignoreExist)
  await fs.writeFile(MAIN, 'fn main() {}\n', { flag: 'wx' }).catch(ignoreExist)
}

/** 起一个进程，合并 stdout/stderr，超长截断，到点强杀。 */
function runProcess(command, args, options) {
  return new Promise(resolve => {
    const child = spawn(command, args, { cwd: options.cwd, env: options.env, stdio: ['ignore', 'pipe', 'pipe'] })
    let text = ''
    let truncated = false
    let timedOut = false
    const kill = () => { timedOut = !child.killed; child.kill('SIGKILL') }
    const timer = setTimeout(kill, options.timeoutMs)
    const onAbort = () => kill()
    options.signal?.addEventListener('abort', onAbort, { once: true })
    const append = chunk => {
      if (text.length >= MAX_OUTPUT_BYTES) { truncated = true; return }
      text += chunk.toString()
    }
    const settle = value => {
      clearTimeout(timer)
      options.signal?.removeEventListener('abort', onAbort)
      const capped = truncated ? `${value.text}\n[输出超过 ${MAX_OUTPUT_BYTES} 字节，已截断]` : value.text
      resolve({ ...value, text: capped })
    }
    child.stdout.on('data', append)
    child.stderr.on('data', append)
    child.on('error', error => settle({ code: null, text: `${text}\n[进程启动失败] ${error.message}`, timedOut: false }))
    child.on('close', code => settle({ code, text, timedOut }))
  })
}

/** 相对路径以 crate 为基准；绝对路径照原样使用。 */
const inside = value => path.resolve(CRATE_DIR, value ?? '.')

const clip = text => text.length > MAX_OUTPUT_BYTES
  ? `${text.slice(0, MAX_OUTPUT_BYTES)}\n[内容超过 ${MAX_OUTPUT_BYTES} 字节，已截断]`
  : text

/** 只回前 40 行 + 后 60 行：大输出留在文件里，模型要细节再用 read 的行段翻页。 */
function project(text) {
  const lines = text.split('\n')
  if (lines.length <= HEAD_LINES + TAIL_LINES) return { body: text, total: lines.length, omitted: 0 }
  const omitted = lines.length - HEAD_LINES - TAIL_LINES
  return {
    body: [...lines.slice(0, HEAD_LINES), `…（已省略 ${omitted} 行）…`, ...lines.slice(-TAIL_LINES)].join('\n'),
    total: lines.length,
    omitted,
  }
}

const fail = (label, text) => ({ label, failed: true, text })
const ok = (label, text) => ({ label, failed: false, text })

async function listTree(dir, depth, prefix) {
  const entries = await fs.readdir(dir, { withFileTypes: true })
  const rows = []
  for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
    const relative = prefix === '' ? entry.name : `${prefix}/${entry.name}`
    if (!entry.isDirectory()) { rows.push(relative); continue }
    rows.push(`${relative}/`)
    if (depth > 1) rows.push(...await listTree(path.join(dir, entry.name), depth - 1, relative))
  }
  return rows
}

/** 执行一个 op。任何失败都只是文字，不抛异常。 */
async function perform(op, context) {
  const kind = op?.op
  try {
    if (kind === 'read') {
      const file = inside(op.path)
      const info = await fs.stat(file)
      if (info.isDirectory()) return fail(`读取 ${op.path}`, '这是一个目录，请改用 list 操作')
      const text = await fs.readFile(file, 'utf8')
      const lines = text.split('\n')
      const from = Math.max(Number(op.from ?? 1) || 1, 1)
      const to = Math.min(Number(op.to ?? lines.length) || lines.length, lines.length)
      if (from > to) return fail(`读取 ${op.path}`, `行段不成立：from=${from} 大于 to=${to}，共 ${lines.length} 行`)
      const body = clip(lines.slice(from - 1, to).join('\n'))
      return ok(`读取 ${op.path} ${from}-${to}`, `${info.size} 字节，共 ${lines.length} 行\n${body}`)
    }
    if (kind === 'write') {
      if (typeof op.content !== 'string') return fail('写入', 'content 必须是字符串')
      const file = inside(op.path)
      await fs.mkdir(path.dirname(file), { recursive: true })
      await fs.writeFile(file, op.content)
      return ok(`写入 ${op.path}`, `${Buffer.byteLength(op.content)} 字节`)
    }
    if (kind === 'edit') {
      if (typeof op.old !== 'string' || op.old === '') return fail('编辑', 'old 必须是非空字符串')
      if (typeof op.new !== 'string') return fail('编辑', 'new 必须是字符串')
      const file = inside(op.path)
      const body = await fs.readFile(file, 'utf8')
      const parts = body.split(op.old)
      if (parts.length === 1) return fail(`编辑 ${op.path}`, '未找到要替换的原文')
      if (parts.length > 2) return fail(`编辑 ${op.path}`, `原文出现 ${parts.length - 1} 处，请让 old 唯一匹配`)
      await fs.writeFile(file, parts.join(op.new))
      return ok(`编辑 ${op.path}`, '已替换 1 处')
    }
    if (kind === 'list') {
      const dir = inside(op.path)
      const depth = Math.min(Math.max(Number(op.depth ?? 1) || 1, 1), 4)
      const rows = await listTree(dir, depth, '')
      return ok(`列出 ${op.path ?? '.'}`, rows.length === 0 ? '（空目录）' : rows.join('\n'))
    }
    if (kind === 'run') {
      if (typeof op.source === 'string' && op.source.trim() !== '') await fs.writeFile(MAIN, op.source, 'utf8')
      const env = { ...process.env, CARGO_TARGET_DIR: TARGET_DIR }
      const build = await runProcess('cargo', ['build', '--quiet', '--manifest-path', MANIFEST], { cwd: CRATE_DIR, env, timeoutMs: BUILD_TIMEOUT_MS, signal: context.signal })
      if (build.timedOut) return fail('运行', `构建超时（${BUILD_TIMEOUT_MS / 1000} 秒）\n${build.text}`)
      if (build.code !== 0) return fail('运行', `构建失败，退出码=${String(build.code)}\n${build.text}`)
      const execution = await runProcess(BINARY, [], { cwd: context.cwd, env, timeoutMs: RUN_TIMEOUT_MS, signal: context.signal })
      await fs.mkdir(path.dirname(RUN_LOG), { recursive: true })
      await fs.writeFile(RUN_LOG, execution.text, 'utf8')
      const projected = project(execution.text)
      const head = `退出码=${String(execution.code)}，共 ${projected.total} 行（全文在 out/run.log，用 read 的 from/to 翻页）`
      if (execution.timedOut) return fail('运行', `执行超时（${RUN_TIMEOUT_MS / 1000} 秒）\n${head}\n${projected.body}`)
      return ok('运行', `${head}\n${projected.body}`)
    }
    return fail(`未知操作 ${JSON.stringify(kind)}`, '可用：read、write、edit、list、run')
  } catch (error) {
    return fail(`${kind ?? '操作'} ${op?.path ?? ''}`.trim(), error.message)
  }
}

export async function apply(ctx) {
  await ensureCrate().catch(error => ctx.logger?.warn?.('rust_run crate 准备失败：%o', error))
  ctx.tools.register({
    name: TOOL_NAME,
    description:
      '在常驻程序 ~/.dsh/rust_run 上工作。一次调用给它一串有序的 ops：read / write / edit / list 读写这个程序的文件（可自由增删改、加依赖），run 把它编译并以会话工作区为工作目录运行。任何一步失败都会停下来并返回该步的错误。run 的完整输出在 out/run.log，返回只给前 40 行与后 60 行，需要中间用 read 的 from/to。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['ops'],
      properties: {
        ops: {
          type: 'array',
          minItems: 1,
          description: '按顺序执行的操作，任一失败即停止。写 Rust 时每个双引号都要转义成 \"。',
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['op'],
            properties: {
              op: { type: 'string', enum: ['read', 'write', 'edit', 'list', 'run'] },
              path: { type: 'string', description: '文件或目录；相对路径以 ~/.dsh/rust_run 为基准，绝对路径照原样使用。用于 read/write/edit/list。' },
              content: { type: 'string', description: '完整文件内容（write）。' },
              old: { type: 'string', description: '要被替换的原文，必须唯一匹配（edit）。' },
              new: { type: 'string', description: '替换后的文本（edit）。一次 edit 别塞一大段：引号多容易写坏 JSON，整段重写改用 write。' },
              depth: { type: 'integer', description: 'list 的递归深度，1–4，默认 1。' },
              source: { type: 'string', description: '构建前先写入 src/main.rs 的完整源码（run）；省略则编译现有内容。' },
              from: { type: 'integer', description: '起始行号，1 起（read）；省略从第 1 行开始。' },
              to: { type: 'integer', description: '结束行号（read）；省略读到末行。' },
            },
          },
        },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: { text: { type: 'string' } },
        required: ['text'],
      },
      render: (_args, value) => [{ type: 'text', text: value.text }],
    },
    async execute(args, exec) {
      const ops = args?.ops
      if (!Array.isArray(ops) || ops.length === 0) return { text: 'run_rust 需要 ops: []，且至少包含一个操作' }
      const root = await ctx.workingDirectory.ensure(exec.agent, exec.signal)
      const blocks = []
      for (const [index, op] of ops.entries()) {
        const outcome = await perform(op, { cwd: root, signal: exec.signal })
        blocks.push(`[${index + 1} ${outcome.label}]${outcome.failed ? ' 失败' : ''}${outcome.text === '' ? '' : `\n${outcome.text}`}`)
        if (outcome.failed) break
      }
      return { text: blocks.join('\n') }
    },
  })
  // 预设是"加"不是"减"：宿主 root scope 的工具全部继承进本会话，本 scope 的 run_rust 从子 scope 看也算"继承"，
  // 只能按名字 deny 掉除它以外的全部工具（allow 白名单会把自己也挡掉，实测 0 工具）。
  // 挂载时 MCP 客户端还没注册完（实测 60 枚 vs 期望 1），所以在每个会话建立时再算一次。
  // shortcut: 只在这两个时刻取名字快照，之后才冒出来的工具名字挡不住；需要时改成监听 tools/change。
  const restrictToRunRust = () => {
    ctx.tools.restrict({ deny: ctx.tools.getAll().map(tool => tool.name).filter(name => name !== TOOL_NAME) })
  }
  restrictToRunRust()
  ctx.on('agent/created', restrictToRunRust)
  // 空白 = 模型只看到人打的那句话。宿主 root scope 注入的上下文（AGENTS.md 指令、openviking 记忆、
  // hooks、动态运行时上下文）在预设层关不掉它们本身，只能在进模型前丢掉：
  // prepend 让本监听排在这个事件的最外层，先跑完其它监听（它们把上下文拼进 messages），再统一过滤；
  // 运行时上下文由服务自己按 scope 收口，否则它由 step() 在 messages 之外单独写入，过滤不掉。
  ctx.systemPrompt.suppressRuntimeContext()
  // 可选上下文 suppression 能收掉，但 working-directory:current 标了 required（宿主那份），抑制不掉；
  // 用同名 scoped 提供者影子覆盖它、返回空文本（空文本在 renderContextSections 里直接丢弃），
  // 否则它会在 step() 里绕开 messages 单独写进会话。
  // shortcut: 只挡这一个 required 上下文，宿主再加别的 required 上下文要同步加一条。
  ctx.systemPrompt.context({
    name: 'working-directory:current',
    order: ctx.systemPrompt.getContextOrder('WORKING_DIRECTORY'),
    required: true,
    text: () => '',
  })
  // 宿主注册的 section（Timeline 计划纪律、每个 MCP 服务的说明、CUA 用法…）restrict 挡不住：
  // 它只管工具，文本照样进系统提示。complete 段让装配只保留它自己，空白会话的系统提示就只剩这一段。
  ctx.systemPrompt.section({
    name: 'blank:prompt',
    order: 0,
    complete: true,
    // 只留工具 schema 说不出的两件事：这是唯一的工具、以及复用成函数的习惯。ops 细节不在这里重复。
    text: [
      '你是一个编程 agent，手上只有一个工具 run_rust。',
      '真正的活在程序里做。把整件事排进一次调用的 ops 里，不要一步一次调用地挤牙膏。',
      '常用的逻辑就写成这个程序里的函数或模块，下次直接调用，不要每次重写一遍。',
    ].join('\n'),
  })
  ctx.on('agent/pre-step', async (_payload, next) => {
    const decision = await next()
    if (decision.kind !== 'enter') return decision
    return { ...decision, messages: decision.messages.filter(message => message.source.kind === 'user') }
  }, { prepend: true })
}
