/**
 * dsh-scoped-input — 受控桌面输入与观察工具（niri scoped-input fork + agent-seat-probe）。
 *
 * 为什么单独做一个插件：@deepseek-ai/dsh-experimental-computer-use-cua-driver-native 只在
 * all 预设挂、且依赖 computerUse 单例注册，任务台的 task-exec / task-console-* 里拿不到。
 * 这里直接走 fork 的 IPC（scoped-target / scoped-shot）与 agent-0 席位探针（agent-seat-probe），
 * 不占用 computerUse 注册名额，按预设挂载。
 *
 * 暴露的工具（均为会话内工具，不依赖宿主单例）：
 *   desktop_list / window_list / window_info / window_shot / window_pin / window_unpin / seat_input
 * 刻意不暴露：剪贴板、bring_to_front/focus、kill_app、任意 shell。
 * 桌面选择：默认 auto = 当前会话工作区对应的 agent 桌面（worktree 归一到主仓根，与
 * agent-shell-env.sh / agent-desktop.py 的 key 算法一致）；desktop="prod" 显式选生产桌面
 * （wayland-1 / :0，输入只走 agent-0 席位，不抢 seat0）。每次调用重新校验 socket/pid，
 * 失败直接报错，绝不回退到另一个桌面。
 *
 * 二进制路径稳定化：优先 DSH_SCOPED_INPUT_BIN_DIR / config.binDir，其次
 * ~/.local/lib/agent-seat-probe/bin（与 ~/.local/bin 软链同源），最后才退回
 * System/repos/agent-seat-probe 的 target/release|debug。
 * @module dsh-scoped-input
 */
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const name = 'dsh-scoped-input'
export const inject = ['tools', 'workingDirectory']

const DEFAULTS = {
  timeoutMs: 20000,
  maxTimeoutMs: 120000,
  maxOutputBytes: 131072,
  prodWayland: 'wayland-1',
  prodDisplay: ':0',
}
const BIN_NAMES = ['agent-seat-probe', 'scoped-target', 'scoped-shot', 'sink']
const WS_MARKERS = ['.git', 'AGENTS.md', '.dsh']
const PROD_KEY = 'prod'

const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const renderText = (_args, value) => [{ type: 'text', text: typeof value?.text === 'string' ? value.text : JSON.stringify(value) }]
const OUT_PROP = {
  ok: { type: 'boolean', description: '操作已完成且校验通过。' },
  text: { type: 'string', description: '给模型看的可读结论。' },
}
const OUT_SCHEMA = {
  type: 'object',
  additionalProperties: true,
  properties: OUT_PROP,
  required: ['ok', 'text'],
}

function resolveConfig(raw) {
  const src = isRecord(raw) ? raw : {}
  const str = (value, fallback) => typeof value === 'string' && value.trim() !== '' ? value.trim() : fallback
  const num = (value, fallback) => typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback
  const maxTimeoutMs = Math.max(num(src.maxTimeoutMs, DEFAULTS.maxTimeoutMs), 1000)
  return {
    binDir: str(src.binDir, ''),
    niriBin: str(src.niriBin, ''),
    runtimeDir: str(src.runtimeDir, ''),
    prodWayland: str(src.prodWayland, DEFAULTS.prodWayland),
    prodDisplay: str(src.prodDisplay, DEFAULTS.prodDisplay),
    timeoutMs: Math.min(num(src.timeoutMs, DEFAULTS.timeoutMs), maxTimeoutMs),
    maxTimeoutMs,
    maxOutputBytes: num(src.maxOutputBytes, DEFAULTS.maxOutputBytes),
  }
}

function runtimeDir(cfg) {
  if (cfg.runtimeDir) return cfg.runtimeDir
  if (process.env.XDG_RUNTIME_DIR) return process.env.XDG_RUNTIME_DIR
  const uid = typeof process.getuid === 'function' ? process.getuid() : 1000
  return path.join('/run/user', String(uid))
}

function desktopsRoot() {
  return path.join(os.homedir(), '.dsh', 'agent-desktops')
}

function sanitizeKey(key) {
  return String(key ?? '').replace(/[^A-Za-z0-9._-]/g, '-').slice(0, 64)
}

function readJsonFile(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

function pidAlive(pid) {
  const n = Number(pid)
  if (!Number.isInteger(n) || n <= 0) return false
  try {
    process.kill(n, 0)
    return true
  } catch {
    return false
  }
}

function isSocket(file) {
  try {
    return statSync(file).isSocket()
  } catch {
    return false
  }
}

function canonicalPath(p) {
  try {
    return realpathSync(p)
  } catch {
    return p
  }
}

/** git worktree（.git 是文件）归一到主仓根；与 agent-shell-env.sh / agent-desktop.py 一致。 */
function normalizeGitRoot(root) {
  const git = path.join(root, '.git')
  let st
  try {
    st = statSync(git)
  } catch {
    return root
  }
  if (!st.isFile()) return root
  let first = ''
  try {
    first = readFileSync(git, 'utf8').split('\n')[0].trim()
  } catch {
    return root
  }
  if (!first.startsWith('gitdir:')) return root
  let gitdir = first.slice('gitdir:'.length).trim()
  if (gitdir === '') return root
  if (!path.isAbsolute(gitdir)) gitdir = path.join(root, gitdir)
  const commondir = path.join(gitdir, 'commondir')
  if (existsSync(commondir)) {
    try {
      const rel = readFileSync(commondir, 'utf8').split('\n')[0].trim()
      if (rel !== '') gitdir = path.isAbsolute(rel) ? rel : path.normalize(path.join(gitdir, rel))
    } catch { /* 保持原 gitdir */ }
  }
  gitdir = path.normalize(gitdir)
  if (path.basename(gitdir) === '.git') return path.dirname(gitdir)
  const marker = path.sep + '.git' + path.sep + 'modules' + path.sep
  if (gitdir.includes(marker)) return gitdir.split(marker)[0]
  return root
}

/** 工作区根：向上找到 .git / AGENTS.md / .dsh，$HOME 不是工作区（返回 home 供调用方拒绝）。 */
function workspaceRoot(cwd) {
  const home = canonicalPath(os.homedir())
  let start
  try {
    start = realpathSync(cwd)
  } catch {
    start = path.resolve(cwd)
  }
  let root = start
  let cur = start
  for (let i = 0; i < 64; i += 1) {
    if (cur === home) {
      root = home
      break
    }
    if (WS_MARKERS.some(marker => existsSync(path.join(cur, marker)))) {
      root = cur
      break
    }
    const parent = path.dirname(cur)
    if (parent === cur) break
    cur = parent
  }
  return canonicalPath(normalizeGitRoot(root))
}

function keyForRoot(root) {
  // 与 agent-shell-env.sh 的 md5sum | cut -c1-8、agent-desktop.py 的 key_for_cwd 对齐。
  return 'ws-' + createHash('md5').update(root, 'utf8').digest('hex').slice(0, 8)
}

function binSearchDirs(cfg) {
  // 显式指定（配置 binDir 或环境变量）就只认它：配错了立刻报错，不悄悄回退到别的目录。
  const explicit = [cfg.binDir, process.env.DSH_SCOPED_INPUT_BIN_DIR || ''].filter(Boolean)
  if (explicit.length > 0) return explicit
  return [
    path.join(os.homedir(), '.local', 'lib', 'agent-seat-probe', 'bin'),
    '/usr/local/lib/agent-seat-probe/bin',
    '/mnt/Storage/projects/System/repos/agent-seat-probe/target/release',
    '/mnt/Video2/System/repos/agent-seat-probe/target/release',
    '/mnt/Storage/projects/System/repos/agent-seat-probe/target/debug',
    '/mnt/Video2/System/repos/agent-seat-probe/target/debug',
  ]
}

function resolveBins(cfg) {
  const tried = []
  for (const dir of binSearchDirs(cfg)) {
    tried.push(dir)
    const bins = {}
    let ok = true
    for (const binName of BIN_NAMES) {
      const file = path.join(dir, binName)
      if (!existsSync(file)) {
        ok = false
        break
      }
      bins[binName] = file
    }
    if (ok) {
      return {
        dir,
        agentSeatProbe: bins['agent-seat-probe'],
        scopedTarget: bins['scoped-target'],
        scopedShot: bins['scoped-shot'],
        sink: bins['sink'],
      }
    }
  }
  throw new Error('找不到 agent-seat-probe 工具集（' + BIN_NAMES.join('/') + '）；已找过：' + tried.join(', ') + '。可用 DSH_SCOPED_INPUT_BIN_DIR 或插件配置 binDir 指定。')
}

function resolveNiriBin(cfg) {
  if (cfg.niriBin !== '') return cfg.niriBin
  if (process.env.DSH_SCOPED_INPUT_NIRI_BIN) return process.env.DSH_SCOPED_INPUT_NIRI_BIN
  if (existsSync('/usr/local/bin/niri')) return '/usr/local/bin/niri'
  return 'niri'
}

function agentDesktop(key, cfg) {
  if (!key) return null
  const dir = path.join(desktopsRoot(), sanitizeKey(key))
  const doc = readJsonFile(path.join(dir, 'desk.json'))
  if (!doc) return null
  if (!pidAlive(doc.niri_pid)) return null
  const wayland = typeof doc.wayland === 'string' ? doc.wayland : ''
  const niriSocket = typeof doc.niri_socket === 'string' ? doc.niri_socket : ''
  if (wayland === '' || niriSocket === '') return null
  if (!isSocket(path.join(runtimeDir(cfg), wayland))) return null
  if (!isSocket(niriSocket)) return null
  return {
    kind: 'agent',
    key: doc.key || key,
    workspace: typeof doc.workspace === 'string' ? doc.workspace : '',
    wayland,
    display: typeof doc.app_display === 'string' ? doc.app_display : ':0',
    niriSocket,
    pid: doc.niri_pid ?? null,
    dir,
  }
}

function prodDesktop(cfg) {
  const rt = runtimeDir(cfg)
  const wayland = cfg.prodWayland
  const sock = path.join(rt, wayland)
  if (!isSocket(sock)) {
    throw new Error('生产桌面未就绪：' + sock + ' 不是 socket（期望 ' + wayland + '）')
  }
  const esc = wayland.replace(/[.*+?^$()|[\]\\]/g, '\\$&')
  const rx = new RegExp('^niri\\.' + esc + '\\.(\\d+)\\.sock$')
  let niriSocket = ''
  let pid = null
  let entries = []
  try {
    entries = readdirSync(rt)
  } catch { /* 下面统一报错 */ }
  for (const entry of entries.sort()) {
    const m = rx.exec(entry)
    if (!m) continue
    const file = path.join(rt, entry)
    if (!isSocket(file)) continue
    if (!pidAlive(m[1])) continue
    niriSocket = file
    pid = Number(m[1])
    break
  }
  if (niriSocket === '') {
    throw new Error('生产桌面未就绪：' + rt + ' 下没有活着的 niri.' + wayland + '.*.sock')
  }
  return {
    kind: 'prod',
    key: PROD_KEY,
    workspace: '生产桌面（人的桌面；输入只走 agent-0 席位）',
    wayland,
    display: cfg.prodDisplay,
    niriSocket,
    pid,
    dir: null,
  }
}

function desktopSummary(desk) {
  const env = {
    WAYLAND_DISPLAY: desk.wayland,
    DISPLAY: desk.display,
    NIRI_SOCKET: desk.niriSocket,
  }
  return {
    kind: desk.kind,
    key: desk.key,
    workspace: desk.workspace,
    wayland: desk.wayland,
    display: desk.display,
    niri_socket: desk.niriSocket,
    pid: desk.pid ?? null,
    env,
  }
}

function desktopEnv(desk, cfg) {
  return {
    PATH: path.join(os.homedir(), '.local', 'bin') + ':/usr/local/bin:/usr/bin:/bin',
    HOME: os.homedir(),
    XDG_RUNTIME_DIR: runtimeDir(cfg),
    WAYLAND_DISPLAY: desk.wayland,
    DISPLAY: desk.display,
    NIRI_SOCKET: desk.niriSocket,
    XDG_CURRENT_DESKTOP: 'niri',
    XDG_SESSION_TYPE: 'wayland',
  }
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

async function resolveDesktop(args, exec, ctx, cfg) {
  const spec = typeof args?.desktop === 'string' && args.desktop.trim() !== '' ? args.desktop.trim() : 'auto'
  if (spec === 'auto' || spec === 'agent') {
    const cwd = await sessionCwd(ctx, exec)
    const root = workspaceRoot(cwd)
    if (root === canonicalPath(os.homedir())) {
      throw new Error('当前会话工作目录在 $HOME（不是工作区），没有对应的 agent 桌面；要访问生产桌面请显式传 desktop: "prod"。')
    }
    const key = keyForRoot(root)
    const desk = agentDesktop(key, cfg)
    if (!desk) {
      throw new Error('agent 桌面 ' + key + '（工作区 ' + root + '）未运行或已死；先在 bash 工具里执行一条命令触发钩子（agent-desktop.py up）再重试。不会自动回退生产桌面。')
    }
    return desk
  }
  if (spec === 'prod') return prodDesktop(cfg)
  if (/^ws-[0-9a-f]{8}$/.test(spec)) {
    const desk = agentDesktop(spec, cfg)
    if (!desk) throw new Error('agent 桌面 ' + spec + ' 未运行或已死。')
    return desk
  }
  throw new Error('desktop 必须是 auto（默认）/agent、prod 或 ws-xxxxxxxx，收到：' + JSON.stringify(spec))
}

function expandHome(p) {
  if (p === '~') return os.homedir()
  if (p.startsWith('~/')) return path.join(os.homedir(), p.slice(2))
  return p
}

function resolveUserPath(p, cwd) {
  return path.resolve(cwd, expandHome(p))
}

function optionalInt(args, key, check, message) {
  const value = args?.[key]
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'number' || !Number.isInteger(value)) throw new Error('参数 ' + key + ' 必须是整数')
  if (check && !check(value)) throw new Error('参数 ' + key + ' ' + message)
  return value
}

function optionalBool(args, key) {
  const value = args?.[key]
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'boolean') throw new Error('参数 ' + key + ' 必须是布尔值')
  return value
}

function requireInt(args, key, check, message) {
  const value = optionalInt(args, key, check, message)
  if (value === undefined) throw new Error('缺少参数 ' + key)
  return value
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

function resolveTimeout(args, cfg) {
  const requested = optionalInt(args, 'timeoutMs', value => value > 0, '必须是正整数（毫秒）')
  if (requested === undefined) return Math.min(cfg.timeoutMs, cfg.maxTimeoutMs)
  return Math.min(requested, cfg.maxTimeoutMs)
}

function runProcess(command, argv, options) {
  const { env, cwd, timeoutMs, signal, maxOutputBytes } = options
  return new Promise((resolve, reject) => {
    let child
    try {
      child = spawn(command, argv, { env, cwd, stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (error) {
      reject(new Error('无法启动 ' + command + '：' + error.message))
      return
    }
    let stdout = ''
    let stderr = ''
    let stdoutLen = 0
    let stderrLen = 0
    let timedOut = false
    let aborted = false
    let settled = false
    let killTimer = null
    const append = (which, chunk) => {
      const text = chunk.toString('utf8')
      if (which === 'stdout') {
        if (stdoutLen < maxOutputBytes) {
          stdout += text.slice(0, maxOutputBytes - stdoutLen)
        }
        stdoutLen += text.length
      } else {
        if (stderrLen < maxOutputBytes) {
          stderr += text.slice(0, maxOutputBytes - stderrLen)
        }
        stderrLen += text.length
      }
    }
    const terminate = () => {
      try { child.kill('SIGTERM') } catch { /* 已退出 */ }
      killTimer = setTimeout(() => {
        try { child.kill('SIGKILL') } catch { /* 已退出 */ }
      }, 1500)
      killTimer.unref?.()
    }
    const timer = setTimeout(() => {
      timedOut = true
      terminate()
    }, timeoutMs)
    const onAbort = () => {
      aborted = true
      terminate()
    }
    const settle = (value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (killTimer) clearTimeout(killTimer)
      signal?.removeEventListener('abort', onAbort)
      resolve(value)
    }
    child.stdout.on('data', chunk => append('stdout', chunk))
    child.stderr.on('data', chunk => append('stderr', chunk))
    child.on('error', error => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (killTimer) clearTimeout(killTimer)
      signal?.removeEventListener('abort', onAbort)
      reject(new Error('无法启动 ' + command + '：' + error.message))
    })
    child.on('close', (code, sig) => {
      settle({ command, argv, exitCode: code, signal: sig, timedOut, aborted, stdout, stderr })
    })
    if (signal?.aborted) onAbort()
    else signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function throwOnFailure(result, what) {
  if (result.aborted) {
    const error = new Error(what + ' 已取消')
    error.name = 'AbortError'
    throw error
  }
  if (result.timedOut) throw new Error(what + ' 超时（' + result.command + '）')
  if (result.exitCode !== 0) {
    const detail = (result.stderr || result.stdout || '').trim()
    throw new Error(what + ' 失败（退出码 ' + (result.exitCode ?? 'null') + '）' + (detail !== '' ? '：' + detail : ''))
  }
  return result
}

async function listWindows(desk, exec, cfg) {
  const niri = resolveNiriBin(cfg)
  const result = await runProcess(niri, ['msg', '-j', 'windows'], {
    env: desktopEnv(desk, cfg),
    cwd: os.homedir(),
    timeoutMs: Math.min(cfg.timeoutMs, 15000),
    signal: exec.signal,
    maxOutputBytes: cfg.maxOutputBytes,
  })
  throwOnFailure(result, '读取窗口列表')
  let raw
  try {
    raw = JSON.parse(result.stdout)
  } catch {
    throw new Error('niri msg -j windows 输出不是 JSON：' + result.stdout.slice(0, 200))
  }
  if (!Array.isArray(raw)) throw new Error('niri msg -j windows 返回的不是窗口数组')
  return raw.map(w => ({
    id: w.id,
    title: typeof w.title === 'string' ? w.title : '',
    app_id: typeof w.app_id === 'string' ? w.app_id : '',
    pid: typeof w.pid === 'number' ? w.pid : null,
    workspace_id: typeof w.workspace_id === 'number' ? w.workspace_id : null,
    is_focused: w.is_focused === true,
    is_floating: w.is_floating === true,
    width: Array.isArray(w.layout?.window_size) ? w.layout.window_size[0] : null,
    height: Array.isArray(w.layout?.window_size) ? w.layout.window_size[1] : null,
  }))
}

function publicWindow(w) {
  return {
    id: w.id,
    title: w.title,
    app_id: w.app_id,
    pid: w.pid,
    workspace_id: w.workspace_id,
    is_focused: w.is_focused,
    is_floating: w.is_floating,
    width: w.width,
    height: w.height,
  }
}

const DESKTOP_PARAM = {
  type: 'string',
  description: '目标桌面：省略/auto = 当前会话工作区对应的 agent 桌面；prod = 生产桌面（wayland-1 / :0，显式才碰）；也接受 desktop_list 返回的 ws-xxxxxxxx。',
}
const TIMEOUT_PARAM = {
  type: 'integer',
  description: '本次调用的超时（毫秒），上限由插件配置 maxTimeoutMs 控制。',
}
const WINDOW_ID_PARAM = {
  type: 'integer',
  description: 'niri 窗口 id（先用 window_list 拿）。',
}

export function apply(ctx, rawConfig) {
  const cfg = resolveConfig(rawConfig)

  const desktopListTool = {
    name: 'desktop_list',
    description: '列出 agent 桌面（~/.dsh/agent-desktops，含 key/工作区/wayland/display/pid/是否活着/空闲秒数）与生产桌面状态、当前会话工作区与 key、探针二进制目录。只读；用于选 desktop 参数（auto=会话桌面，prod=生产桌面，ws-xxxxxxxx=指定桌面）。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        include_dead: { type: 'boolean', description: '是否同时列出已死/已回收的桌面条目（默认 false）。' },
        timeoutMs: TIMEOUT_PARAM,
      },
    },
    output: { schema: OUT_SCHEMA, render: renderText },
    async execute(args, exec) {
      if (!isRecord(args)) throw new Error('desktop_list 需要一个对象参数')
      const includeDead = optionalBool(args, 'include_dead') === true
      const rt = runtimeDir(cfg)
      const base = desktopsRoot()
      let names = []
      try {
        names = readdirSync(base)
      } catch { names = [] }
      const nowMs = Date.now()
      const desktops = []
      for (const entry of names.sort()) {
        const dir = path.join(base, entry)
        const doc = readJsonFile(path.join(dir, 'desk.json'))
        if (!doc) continue
        const key = typeof doc.key === 'string' && doc.key !== '' ? doc.key : entry
        const wayland = typeof doc.wayland === 'string' ? doc.wayland : ''
        const niriSocket = typeof doc.niri_socket === 'string' ? doc.niri_socket : ''
        const live = pidAlive(doc.niri_pid) && wayland !== '' && niriSocket !== ''
          && isSocket(path.join(rt, wayland)) && isSocket(niriSocket)
        let idleSeconds = null
        try {
          idleSeconds = Math.max(0, Math.round((nowMs - statSync(path.join(dir, 'heartbeat')).mtimeMs) / 1000))
        } catch { idleSeconds = null }
        if (!includeDead && !live) continue
        desktops.push({
          key,
          alive: live,
          workspace: typeof doc.workspace === 'string' ? doc.workspace : '',
          wayland,
          display: typeof doc.app_display === 'string' ? doc.app_display : '',
          niri_socket: niriSocket,
          pid: doc.niri_pid ?? null,
          idle_seconds: idleSeconds,
        })
      }
      desktops.sort((a, b) => Number(b.alive) - Number(a.alive) || (a.idle_seconds ?? Number.MAX_SAFE_INTEGER) - (b.idle_seconds ?? Number.MAX_SAFE_INTEGER))

      let prod
      try {
        const desk = prodDesktop(cfg)
        prod = { alive: true, wayland: desk.wayland, display: desk.display, niri_socket: desk.niriSocket, pid: desk.pid }
      } catch (error) {
        prod = { alive: false, wayland: cfg.prodWayland, display: cfg.prodDisplay, error: String(error?.message ?? error) }
      }
      let session = null
      const cwd = await sessionCwd(ctx, exec)
      const root = workspaceRoot(cwd)
      if (root === canonicalPath(os.homedir())) {
        session = { cwd, workspace_root: root, key: null, note: '$HOME 不是工作区，auto 桌面不可用' }
      } else {
        session = { cwd, workspace_root: root, key: keyForRoot(root) }
      }
      let bin
      try {
        const bins = resolveBins(cfg)
        bin = { ok: true, dir: bins.dir }
      } catch (error) {
        bin = { ok: false, error: String(error?.message ?? error) }
      }
      const lines = []
      lines.push('session: key=' + (session.key ?? 'null') + ' root=' + session.workspace_root)
      lines.push('prod: ' + (prod.alive ? 'up wayland=' + prod.wayland + ' display=' + prod.display + ' niri=' + prod.niri_socket : 'DOWN ' + prod.error))
      lines.push('bins: ' + (bin.ok ? bin.dir : '缺失：' + bin.error))
      lines.push('agent desktops (alive=' + desktops.filter(d => d.alive).length + '/' + desktops.length + '):')
      for (const d of desktops) {
        lines.push('  ' + (d.alive ? 'up  ' : 'dead') + ' ' + d.key + ' wayland=' + d.wayland + ' display=' + d.display + ' idle=' + (d.idle_seconds === null ? '?' : d.idle_seconds + 's') + ' ' + d.workspace)
      }
      return {
        ok: true,
        text: lines.join('\n'),
        session,
        prod,
        desktops,
        bin,
      }
    },
  }

  const windowListTool = {
    name: 'window_list',
    description: '列出指定桌面上的窗口（id / 标题 / app_id / pid / 工作区 / 尺寸 / 是否聚焦）。默认当前会话 agent 桌面（desktop 省略或 auto）；desktop:"prod" 列出生产桌面窗口（只读，不移动/不激活任何窗口）。支持 app_id/title 子串过滤。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        desktop: DESKTOP_PARAM,
        app_id: { type: 'string', description: '按 app_id 做不区分大小写的子串过滤。' },
        title: { type: 'string', description: '按标题做不区分大小写的子串过滤。' },
        timeoutMs: TIMEOUT_PARAM,
      },
    },
    output: { schema: OUT_SCHEMA, render: renderText },
    async execute(args, exec) {
      if (!isRecord(args)) throw new Error('window_list 需要一个对象参数')
      const desk = await resolveDesktop(args, exec, ctx, cfg)
      const appFilter = optionalString(args, 'app_id')?.toLowerCase()
      const titleFilter = optionalString(args, 'title')?.toLowerCase()
      let windows = await listWindows(desk, exec, cfg)
      if (appFilter !== undefined) windows = windows.filter(w => w.app_id.toLowerCase().includes(appFilter))
      if (titleFilter !== undefined) windows = windows.filter(w => w.title.toLowerCase().includes(titleFilter))
      const lines = ['desktop ' + desk.kind + ' ' + desk.key + ' (' + desk.wayland + ' ' + desk.display + '): ' + windows.length + ' 个窗口']
      for (const w of windows) {
        lines.push('  id=' + w.id + ' app=' + (w.app_id || '?') + ' title=' + JSON.stringify((w.title || '').slice(0, 80)) + ' pid=' + (w.pid ?? '?') + ' ' + (w.width ?? '?') + 'x' + (w.height ?? '?'))
      }
      return {
        ok: true,
        text: lines.join('\n'),
        desktop: desktopSummary(desk),
        count: windows.length,
        windows: windows.map(publicWindow),
      }
    },
  }

  const windowInfoTool = {
    name: 'window_info',
    description: '查一个窗口的详情：niri 窗口元数据（标题/app_id/pid/尺寸/工作区）+ 该桌面 compositor 的 scoped-target info 响应（确认 scoped-input fork 能定位这个窗口）。只读，不 pin、不激活。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['window_id'],
      properties: {
        desktop: DESKTOP_PARAM,
        window_id: WINDOW_ID_PARAM,
        timeoutMs: TIMEOUT_PARAM,
      },
    },
    output: { schema: OUT_SCHEMA, render: renderText },
    async execute(args, exec) {
      if (!isRecord(args)) throw new Error('window_info 需要一个对象参数')
      const windowId = requireInt(args, 'window_id', value => value > 0, '必须是正整数')
      const desk = await resolveDesktop(args, exec, ctx, cfg)
      const windows = await listWindows(desk, exec, cfg)
      const win = windows.find(w => w.id === windowId)
      if (!win) throw new Error('窗口 ' + windowId + ' 不在桌面 ' + desk.key + ' 上（先用 window_list 确认）')
      const bins = resolveBins(cfg)
      const result = await runProcess(bins.scopedTarget, ['info', String(windowId)], {
        env: desktopEnv(desk, cfg),
        cwd: os.homedir(),
        timeoutMs: resolveTimeout(args, cfg),
        signal: exec.signal,
        maxOutputBytes: cfg.maxOutputBytes,
      })
      const scoped = {
        ok: result.exitCode === 0 && !result.timedOut,
        exitCode: result.exitCode,
        stdout: result.stdout.trim(),
        stderr: result.stderr.trim(),
      }
      const lines = [
        '窗口 ' + windowId + ' 在 ' + desk.kind + ' 桌面 ' + desk.key + ': app=' + (win.app_id || '?') + ' title=' + JSON.stringify(win.title) + ' pid=' + (win.pid ?? '?') + ' ' + (win.width ?? '?') + 'x' + (win.height ?? '?'),
        'scoped-target info: ' + (scoped.ok ? (scoped.stdout || '(无输出)') : '失败 ' + (scoped.stderr || scoped.stdout)),
      ]
      return {
        ok: true,
        text: lines.join('\n'),
        desktop: desktopSummary(desk),
        window: publicWindow(win),
        scoped,
      }
    },
  }

  const windowShotTool = {
    name: 'window_shot',
    description: '用 fork 的 scoped-shot 把一个窗口截成 PNG（单窗口，不用整屏 grim、不碰剪贴板、不动焦点）。path 相对路径按会话工作目录解析，父目录不存在会创建。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['window_id', 'path'],
      properties: {
        desktop: DESKTOP_PARAM,
        window_id: WINDOW_ID_PARAM,
        path: { type: 'string', description: 'PNG 输出路径（相对会话工作目录或绝对路径，支持 ~）。' },
        timeoutMs: TIMEOUT_PARAM,
      },
    },
    output: { schema: OUT_SCHEMA, render: renderText },
    async execute(args, exec) {
      if (!isRecord(args)) throw new Error('window_shot 需要一个对象参数')
      const windowId = requireInt(args, 'window_id', value => value > 0, '必须是正整数')
      const rawPath = requireString(args, 'path')
      const desk = await resolveDesktop(args, exec, ctx, cfg)
      const cwd = await sessionCwd(ctx, exec)
      const outPath = resolveUserPath(rawPath, cwd)
      mkdirSync(path.dirname(outPath), { recursive: true })
      const bins = resolveBins(cfg)
      const result = await runProcess(bins.scopedShot, [String(windowId), outPath], {
        env: desktopEnv(desk, cfg),
        cwd,
        timeoutMs: resolveTimeout(args, cfg),
        signal: exec.signal,
        maxOutputBytes: cfg.maxOutputBytes,
      })
      throwOnFailure(result, '窗口截图')
      let bytes = 0
      try {
        bytes = statSync(outPath).size
      } catch {
        throw new Error('scoped-shot 退出码 0 但文件不存在：' + outPath)
      }
      return {
        ok: true,
        text: '已截图 窗口 ' + windowId + '（' + desk.kind + ' ' + desk.key + '）→ ' + outPath + '（' + bytes + ' 字节）',
        desktop: desktopSummary(desk),
        window_id: windowId,
        path: outPath,
        bytes,
      }
    },
  }

  const windowPinTool = {
    name: 'window_pin',
    description: '用 scoped-target 把 agent-0 席位的投递目标钉到指定窗口（先只读校验窗口存在）。之后 seat_input 只投进这个窗口；不会把窗口搬到前台/不抢 seat0。用 window_unpin 解除。desktop:"prod" 会改生产桌面的 agent-0 目标，仅在明确需要时用。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['window_id'],
      properties: {
        desktop: DESKTOP_PARAM,
        window_id: WINDOW_ID_PARAM,
        timeoutMs: TIMEOUT_PARAM,
      },
    },
    output: { schema: OUT_SCHEMA, render: renderText },
    async execute(args, exec) {
      if (!isRecord(args)) throw new Error('window_pin 需要一个对象参数')
      const windowId = requireInt(args, 'window_id', value => value > 0, '必须是正整数')
      const desk = await resolveDesktop(args, exec, ctx, cfg)
      const windows = await listWindows(desk, exec, cfg)
      const win = windows.find(w => w.id === windowId)
      if (!win) throw new Error('窗口 ' + windowId + ' 不在桌面 ' + desk.key + ' 上（先用 window_list 确认）')
      const bins = resolveBins(cfg)
      const result = await runProcess(bins.scopedTarget, [String(windowId)], {
        env: desktopEnv(desk, cfg),
        cwd: os.homedir(),
        timeoutMs: resolveTimeout(args, cfg),
        signal: exec.signal,
        maxOutputBytes: cfg.maxOutputBytes,
      })
      throwOnFailure(result, 'scoped-target 钉住窗口')
      return {
        ok: true,
        text: '已钉住 窗口 ' + windowId + '（' + (win.app_id || '?') + ' ' + JSON.stringify(win.title.slice(0, 60)) + '）在 ' + desk.kind + ' 桌面 ' + desk.key + ' 的 agent-0 座位',
        desktop: desktopSummary(desk),
        window: publicWindow(win),
        stdout: result.stdout.trim(),
        stderr: result.stderr.trim(),
      }
    },
  }

  const windowUnpinTool = {
    name: 'window_unpin',
    description: '用 scoped-target none 解除 agent-0 席位的窗口 pin（不关闭窗口、不改窗口状态）。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        desktop: DESKTOP_PARAM,
        timeoutMs: TIMEOUT_PARAM,
      },
    },
    output: { schema: OUT_SCHEMA, render: renderText },
    async execute(args, exec) {
      if (!isRecord(args)) throw new Error('window_unpin 需要一个对象参数')
      const desk = await resolveDesktop(args, exec, ctx, cfg)
      const bins = resolveBins(cfg)
      const result = await runProcess(bins.scopedTarget, ['none'], {
        env: desktopEnv(desk, cfg),
        cwd: os.homedir(),
        timeoutMs: resolveTimeout(args, cfg),
        signal: exec.signal,
        maxOutputBytes: cfg.maxOutputBytes,
      })
      throwOnFailure(result, 'scoped-target none')
      return {
        ok: true,
        text: '已解除 ' + desk.kind + ' 桌面 ' + desk.key + ' 的 agent-0 窗口 pin',
        desktop: desktopSummary(desk),
        pinned: false,
        stdout: result.stdout.trim(),
        stderr: result.stderr.trim(),
      }
    },
  }

  const seatInputTool = {
    name: 'seat_input',
    description: '向指定窗口投递受控输入：先校验窗口存在并用 scoped-target 钉住该窗口，再用 agent-seat-probe 在 agent-0 席位执行 click/motion/key/keys/text/wheel/drag/seq（坐标是相对被钉窗口的千分比 0..1000，或 px:true 按逻辑像素）。只走 agent-0 座位与指定窗口，不动剪贴板、不激活/不搬动窗口、不碰 seat0。text 只接受可打印 ASCII（非 ASCII 拒绝，避免剪贴板依赖）。默认本会话 agent 桌面；desktop:"prod" 显式才操作生产窗口。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['action', 'window_id'],
      properties: {
        desktop: DESKTOP_PARAM,
        window_id: WINDOW_ID_PARAM,
        action: {
          type: 'string',
          enum: ['click', 'motion', 'key', 'keys', 'text', 'wheel', 'drag', 'seq'],
          description: 'agent-seat-probe 的模式：click / motion / key / keys / text / wheel / drag / seq。',
        },
        x: { type: 'integer', description: '千分比（0..1000）或 px:true 时的逻辑像素 X。click/motion/wheel/drag 起点用。' },
        y: { type: 'integer', description: '同上，Y。' },
        x2: { type: 'integer', description: 'drag 终点 X。' },
        y2: { type: 'integer', description: 'drag 终点 Y。' },
        steps: { type: 'integer', description: 'drag 步数（1..100，默认探针 8）。' },
        key: { type: 'integer', description: '单个 evdev keycode（如 30=a、48=b）。' },
        keys: { type: 'string', description: '组合键表达式，如 "ctrl+v" 或 "shift+w,Return"。' },
        text: { type: 'string', description: '仅 US 布局可打印 ASCII（拒绝非 ASCII）。' },
        notches: { type: 'integer', description: 'wheel 滚动格数（正=向下，负=向上）。' },
        sequence: { type: 'string', description: 'seq 模式的步骤字符串（; 或换行分隔：move/down/up/click/wheel/keydown/keyup/key/text/sleep）。' },
        px: { type: 'boolean', description: '坐标按被钉窗口的逻辑像素解释（传 --px；需要 window_id/--window）。' },
        size: { type: 'string', description: '显式窗口尺寸 WxH（仅 px 模式，可选；不给由探针查询）。' },
        hold_ms: { type: 'integer', description: '按下保持毫秒数（--hold-ms）。' },
        settle_ms: { type: 'integer', description: '指针到位后等待毫秒数（--settle-ms）。' },
        step_ms: { type: 'integer', description: 'drag 每步间隔毫秒数（--step-ms）。' },
        interval_ms: { type: 'integer', description: '重复间隔毫秒数（--interval-ms）。' },
        timeoutMs: TIMEOUT_PARAM,
      },
    },
    output: { schema: OUT_SCHEMA, render: renderText },
    async execute(args, exec) {
      if (!isRecord(args)) throw new Error('seat_input 需要一个对象参数')
      const windowId = requireInt(args, 'window_id', value => value > 0, '必须是正整数')
      const action = requireString(args, 'action')
      const allowed = ['click', 'motion', 'key', 'keys', 'text', 'wheel', 'drag', 'seq']
      if (!allowed.includes(action)) throw new Error('action 必须是 ' + allowed.join('/') + ' 之一')
      const px = optionalBool(args, 'px') === true
      const coordCheck = px ? value => value >= 0 : value => value >= 0 && value <= 1000
      const coordMsg = px ? '必须 >= 0（逻辑像素）' : '必须在 0..1000（千分比）'
      const probeArgs = ['agent-0', action]
      const addCoords = (keys, required) => {
        for (const key of keys) {
          const value = required ? requireInt(args, key, coordCheck, coordMsg) : optionalInt(args, key, coordCheck, coordMsg)
          if (value !== undefined) probeArgs.push(String(value))
        }
      }
      if (action === 'click' || action === 'motion' || action === 'wheel') {
        const hasX = args.x !== undefined && args.x !== null
        const hasY = args.y !== undefined && args.y !== null
        if (hasX !== hasY) throw new Error('x 与 y 必须同时给出')
        if (action === 'motion' || action === 'wheel') {
          if (!hasX || !hasY) throw new Error(action + ' 需要 x 与 y')
        }
        if (hasX) addCoords(['x', 'y'], true)
        if (action === 'wheel') {
          const notches = requireInt(args, 'notches', value => value !== 0 && Math.abs(value) <= 100, '必须是非零整数（|n|<=100）')
          probeArgs.push(String(notches))
        }
      } else if (action === 'drag') {
        addCoords(['x', 'y', 'x2', 'y2'], true)
        const steps = optionalInt(args, 'steps', value => value >= 1 && value <= 100, '必须在 1..100')
        if (steps !== undefined) probeArgs.push(String(steps))
      } else if (action === 'key') {
        const key = requireInt(args, 'key', value => value >= 0 && value <= 255, '必须在 0..255（evdev keycode）')
        probeArgs.push(String(key))
      } else if (action === 'keys') {
        probeArgs.push(requireString(args, 'keys'))
      } else if (action === 'text') {
        const text = requireString(args, 'text')
        if (!/^[\x20-\x7E]+$/.test(text)) throw new Error('text 只接受可打印 ASCII（US 布局）；非 ASCII 需要剪贴板，本插件不提供')
        if (text.length > 512) throw new Error('text 过长（最多 512 字符）')
        probeArgs.push(text)
      } else if (action === 'seq') {
        const sequence = requireString(args, 'sequence')
        probeArgs.push(sequence)
      }
      if (px) {
        probeArgs.push('--px', '--window', String(windowId))
        const size = optionalString(args, 'size')
        if (size !== undefined) {
          if (!/^\d+x\d+$/.test(size)) throw new Error('size 必须是 WxH 形式')
          probeArgs.push('--size', size)
        }
      }
      for (const [argKey, flag] of [['hold_ms', '--hold-ms'], ['settle_ms', '--settle-ms'], ['step_ms', '--step-ms'], ['interval_ms', '--interval-ms']]) {
        const value = optionalInt(args, argKey, v => v >= 0 && v <= 60000, '必须在 0..60000')
        if (value !== undefined) probeArgs.push(flag, String(value))
      }

      const desk = await resolveDesktop(args, exec, ctx, cfg)
      const windows = await listWindows(desk, exec, cfg)
      if (!windows.some(w => w.id === windowId)) {
        throw new Error('窗口 ' + windowId + ' 不在桌面 ' + desk.key + ' 上（先用 window_list 确认）')
      }
      const bins = resolveBins(cfg)
      const env = desktopEnv(desk, cfg)
      const timeoutMs = resolveTimeout(args, cfg)
      // 先钉住目标窗口（等价 scoped-target <id>），保证输入不会落到上一次残留的 pin 上。
      const pin = await runProcess(bins.scopedTarget, [String(windowId)], {
        env,
        cwd: os.homedir(),
        timeoutMs: 10000,
        signal: exec.signal,
        maxOutputBytes: cfg.maxOutputBytes,
      })
      throwOnFailure(pin, 'scoped-target 钉住窗口')
      const probe = await runProcess(bins.agentSeatProbe, probeArgs, {
        env,
        cwd: os.homedir(),
        timeoutMs,
        signal: exec.signal,
        maxOutputBytes: cfg.maxOutputBytes,
      })
      throwOnFailure(probe, 'agent-seat-probe ' + action)
      return {
        ok: true,
        text: '已向 ' + desk.kind + ' 桌面 ' + desk.key + ' 的窗口 ' + windowId + ' 投递 ' + action + '（agent-0）' + (probe.stdout.trim() !== '' ? '：' + probe.stdout.trim() : ''),
        desktop: desktopSummary(desk),
        window_id: windowId,
        action,
        argv: probeArgs,
        stdout: probe.stdout.trim(),
        stderr: probe.stderr.trim(),
      }
    },
  }

  for (const tool of [desktopListTool, windowListTool, windowInfoTool, windowShotTool, windowPinTool, windowUnpinTool, seatInputTool]) {
    ctx.tools.register(tool)
  }
}

/** 测试用导出（不属于插件 API）。 */
export const __test = {
  resolveConfig,
  workspaceRoot,
  normalizeGitRoot,
  keyForRoot,
  resolveBins,
  binSearchDirs,
}
