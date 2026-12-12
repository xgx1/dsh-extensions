/**
 * dsh-tool-rust-ptc — one model-facing tool for the blank preset: compile and run a single
 * model-written Rust program. The program itself carries the file operations and process
 * execution (std::fs / std::process), so one call performs a whole batch with no host round trip.
 * @module dsh-tool-rust-ptc
 */
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

export const name = 'tool-rust-ptc'
export const inject = ['tools', 'workingDirectory', 'systemPrompt']

const TOOL_NAME = 'run_rust'
const BUILD_TIMEOUT_MS = 180_000
const RUN_TIMEOUT_MS = 600_000
const MAX_OUTPUT_BYTES = 64 * 1024
const CARGO_TOML = '[package]\nname = "rsptc"\nversion = "0.1.0"\nedition = "2021"\n'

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
      resolve(truncated ? { ...value, text: `${value.text}\n[output truncated at ${MAX_OUTPUT_BYTES} bytes]` } : value)
    }
    child.stdout.on('data', append)
    child.stderr.on('data', append)
    child.on('error', error => settle({ code: null, text: `${text}\n[spawn failed] ${error.message}`, timedOut: false }))
    child.on('close', code => settle({ code, text, timedOut }))
  })
}

function describe(step, result) {
  if (result.timedOut) return `${step} timed out after its deadline`
  return `${step} exit=${String(result.code)}`
}

export function apply(ctx) {
  ctx.tools.register({
    name: TOOL_NAME,
    description:
      'Compile and run one Rust program you write. The program is persisted at <workspace>/.dsh/rsptc/src/main.rs and may do a whole batch in one run: create, edit, rewrite or delete files, walk and rewrite a folder subtree, and run other programs — all with std (std::fs, std::process::Command). Print what you need to see with println!. Relative paths resolve against the workspace root. Returns merged stdout/stderr and the exit code; a compile error returns the rustc diagnostics.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        source: { type: 'string', description: 'Complete contents of src/main.rs (required for op=run).' },
        op: {
          type: 'string',
          enum: ['run', 'read'],
          description: "'run' (default) writes the program, builds it and runs it; 'read' returns the current program source without building.",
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
      if (exec.agent === undefined) throw new Error(`${TOOL_NAME} requires a Session (no agent on this call)`)
      const root = await ctx.workingDirectory.ensure(exec.agent, exec.signal)
      const crateDir = path.join(root, '.dsh', 'rsptc')
      const cargoPath = path.join(crateDir, 'Cargo.toml')
      const mainPath = path.join(crateDir, 'src', 'main.rs')
      await fs.mkdir(path.dirname(mainPath), { recursive: true })
      // The crate manifest is created once and left alone afterwards: the program may grow dependencies.
      await fs.writeFile(cargoPath, CARGO_TOML, { flag: 'wx' }).catch(error => {
        if (error.code !== 'EEXIST') throw error
      })
      if (args.op === 'read') {
        const current = await fs.readFile(mainPath, 'utf8').catch(() => '')
        return { text: current === '' ? '(no program yet)' : current }
      }
      if (typeof args.source !== 'string' || args.source.trim() === '') throw new Error(`${TOOL_NAME} needs source for op=run`)
      await fs.writeFile(mainPath, args.source, 'utf8')
      const targetDir = path.join(os.homedir(), '.cache', 'rsptc', createHash('sha1').update(root).digest('hex').slice(0, 12))
      const env = { ...process.env, CARGO_TARGET_DIR: targetDir }
      const build = await runProcess('cargo', ['build', '--quiet', '--manifest-path', cargoPath], { cwd: crateDir, env, timeoutMs: BUILD_TIMEOUT_MS, signal: exec.signal })
      if (build.code !== 0) return { text: `${describe('build', build)}\n${build.text}` }
      const binary = path.join(targetDir, 'debug', 'rsptc')
      const run = await runProcess(binary, [], { cwd: root, env, timeoutMs: RUN_TIMEOUT_MS, signal: exec.signal })
      return { text: `${describe('run', run)}\n${run.text}` }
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
    text: 'You are a coding agent. run_rust is your only tool: it builds and runs one Rust program you write, and that program does the whole job — listing, reading, writing, deleting files and running other commands with std::fs and std::process.',
  })
  ctx.on('agent/pre-step', async (_payload, next) => {
    const decision = await next()
    if (decision.kind !== 'enter') return decision
    return { ...decision, messages: decision.messages.filter(message => message.source.kind === 'user') }
  }, { prepend: true })
}
