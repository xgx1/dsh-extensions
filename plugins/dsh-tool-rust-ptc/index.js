/**
 * dsh-tool-rust-ptc — the blank preset's only tool.
 *
 * One persistent crate lives at ~/.dsh/rust_run; one call carries a list of ops that read,
 * write, edit, list and run it in order, stopping at the first failure. The program itself
 * does the bulk work (std::fs / std::process) with the session workspace as its cwd.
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

const ignoreExist = error => { if (error.code !== 'EEXIST') throw error }

/** Fill in what is missing; never touch a crate the model has already edited. */
async function ensureCrate() {
  await fs.mkdir(path.dirname(MAIN), { recursive: true })
  await fs.writeFile(MANIFEST, MANIFEST_TEXT, { flag: 'wx' }).catch(ignoreExist)
  await fs.writeFile(MAIN, 'fn main() {}\n', { flag: 'wx' }).catch(ignoreExist)
}

/** Spawn one process, merge stdout+stderr, cap the captured text, and enforce a deadline. */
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
      const capped = truncated ? `${value.text}\n[output truncated at ${MAX_OUTPUT_BYTES} bytes]` : value.text
      resolve({ ...value, text: capped })
    }
    child.stdout.on('data', append)
    child.stderr.on('data', append)
    child.on('error', error => settle({ code: null, text: `${text}\n[spawn failed] ${error.message}`, timedOut: false }))
    child.on('close', code => settle({ code, text, timedOut }))
  })
}

/** Relative paths resolve inside the crate; absolute paths are taken as given. */
const inside = value => path.resolve(CRATE_DIR, value ?? '.')

const clip = text => text.length > MAX_OUTPUT_BYTES
  ? `${text.slice(0, MAX_OUTPUT_BYTES)}\n[content truncated at ${MAX_OUTPUT_BYTES} bytes]`
  : text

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

/** Run one op. Never throws: every failure is text the model can read and react to. */
async function perform(op, context) {
  const kind = op?.op
  try {
    if (kind === 'read') {
      const file = inside(op.path)
      const info = await fs.stat(file)
      if (info.isDirectory()) return fail(`read ${op.path}`, 'is a directory; use op list')
      const body = await fs.readFile(file, 'utf8')
      return ok(`read ${op.path}`, `${info.size} B\n${clip(body)}`)
    }
    if (kind === 'write') {
      if (typeof op.content !== 'string') return fail('write', 'content must be a string')
      const file = inside(op.path)
      await fs.mkdir(path.dirname(file), { recursive: true })
      await fs.writeFile(file, op.content)
      return ok(`write ${op.path}`, `${Buffer.byteLength(op.content)} B`)
    }
    if (kind === 'edit') {
      if (typeof op.old !== 'string' || op.old === '') return fail('edit', 'old must be a non-empty string')
      if (typeof op.new !== 'string') return fail('edit', 'new must be a string')
      const file = inside(op.path)
      const body = await fs.readFile(file, 'utf8')
      const parts = body.split(op.old)
      if (parts.length === 1) return fail(`edit ${op.path}`, 'old not found')
      if (parts.length > 2) return fail(`edit ${op.path}`, `old matched ${parts.length - 1} times; make it unique`)
      await fs.writeFile(file, parts.join(op.new))
      return ok(`edit ${op.path}`, '1 replacement')
    }
    if (kind === 'list') {
      const dir = inside(op.path)
      const depth = Math.min(Math.max(Number(op.depth ?? 1) || 1, 1), 4)
      const rows = await listTree(dir, depth, '')
      return ok(`list ${op.path ?? '.'}`, rows.length === 0 ? '(empty)' : rows.join('\n'))
    }
    if (kind === 'run') {
      if (typeof op.source === 'string' && op.source.trim() !== '') await fs.writeFile(MAIN, op.source, 'utf8')
      const env = { ...process.env, CARGO_TARGET_DIR: TARGET_DIR }
      const build = await runProcess('cargo', ['build', '--quiet', '--manifest-path', MANIFEST], { cwd: CRATE_DIR, env, timeoutMs: BUILD_TIMEOUT_MS, signal: context.signal })
      if (build.timedOut) return fail('run', `build timed out after ${BUILD_TIMEOUT_MS} ms\n${build.text}`)
      if (build.code !== 0) return fail('run', `build exit=${String(build.code)}\n${build.text}`)
      const execution = await runProcess(BINARY, [], { cwd: context.cwd, env, timeoutMs: RUN_TIMEOUT_MS, signal: context.signal })
      const reason = execution.timedOut ? `run timed out after ${RUN_TIMEOUT_MS} ms` : `run exit=${String(execution.code)}`
      return execution.timedOut ? fail('run', `${reason}\n${execution.text}`) : ok('run', `${reason}\n${execution.text}`)
    }
    return fail(`unknown op ${JSON.stringify(kind)}`, 'expected one of read, write, edit, list, run')
  } catch (error) {
    return fail(`${kind ?? 'op'} ${op?.path ?? ''}`.trim(), error.message)
  }
}

export async function apply(ctx) {
  await ensureCrate().catch(error => ctx.logger?.warn?.('rust_run crate could not be prepared: %o', error))
  ctx.tools.register({
    name: TOOL_NAME,
    description:
      'Work on the one persistent Rust crate at ~/.dsh/rust_run: a single call carries an ordered ops list of read/write/edit/list (paths relative to the crate) and run (compiles the crate and executes its binary with the session workspace as cwd). The program does the bulk work — std::fs and std::process may touch any path on the machine. Execution stops at the first failing op and returns its error text.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['ops'],
      properties: {
        ops: {
          type: 'array',
          minItems: 1,
          description: 'Operations run in order until one fails.',
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['op'],
            properties: {
              op: { type: 'string', enum: ['read', 'write', 'edit', 'list', 'run'] },
              path: { type: 'string', description: 'File or directory; relative paths resolve inside ~/.dsh/rust_run, absolute paths are taken as given. read/write/edit/list.' },
              content: { type: 'string', description: 'Full file contents (write).' },
              old: { type: 'string', description: 'Exact text to replace, must match once (edit).' },
              new: { type: 'string', description: 'Replacement text (edit).' },
              depth: { type: 'integer', description: 'list recursion depth, 1-4, default 1.' },
              source: { type: 'string', description: 'Full src/main.rs written before building (run); omit to build what is there.' },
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
      if (!Array.isArray(ops) || ops.length === 0) return { text: `${TOOL_NAME} needs ops: [] holding at least one operation` }
      const root = await ctx.workingDirectory.ensure(exec.agent, exec.signal)
      const blocks = []
      for (const [index, op] of ops.entries()) {
        const outcome = await perform(op, { cwd: root, signal: exec.signal })
        blocks.push(`[${index + 1} ${outcome.label}]${outcome.failed ? ' FAILED' : ''}${outcome.text === '' ? '' : `\n${outcome.text}`}`)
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
  // 它只管工具，文本照样进系统提示。complete 段让装配只保留它自己，空白会话的系统提示就只剩这一句。
  ctx.systemPrompt.section({
    name: 'blank:prompt',
    order: 0,
    complete: true,
    text: 'You are a coding agent. run_rust is your only tool. One call carries an ordered ops list: read, write, edit and list the persistent Rust crate at ~/.dsh/rust_run — add, rewrite or delete its files and dependencies freely — and run it, which compiles that crate and executes it with the session workspace as cwd. The program does the real work: std::fs and std::process reach the whole machine, so one run can walk, rewrite, delete and launch anything. A failing op stops the call and returns its error.',
  })
  ctx.on('agent/pre-step', async (_payload, next) => {
    const decision = await next()
    if (decision.kind !== 'enter') return decision
    return { ...decision, messages: decision.messages.filter(message => message.source.kind === 'user') }
  }, { prepend: true })
}
