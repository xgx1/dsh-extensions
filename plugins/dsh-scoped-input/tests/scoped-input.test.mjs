import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import * as plugin from '../index.js'

const BENV_HOME = os.homedir()
const ORIGINAL_HOME = process.env.HOME

function md5Key(root) {
  return 'ws-' + createHash('md5').update(root, 'utf8').digest('hex').slice(0, 8)
}

function listenSocket(file) {
  try { rmSync(file, { force: true }) } catch {}
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.once('error', reject)
    server.listen(file, () => resolve(server))
  })
}

function closeServer(server) {
  return new Promise(resolve => server.close(() => resolve()))
}

function parseBlocks(text) {
  const blocks = []
  let cur = null
  for (const line of text.split('\n')) {
    if (line.startsWith('CMD ')) {
      cur = { cmd: line.slice(4), args: [], env: null }
    } else if (line.startsWith('A:') && cur) {
      cur.args.push(line.slice(2))
    } else if (line.startsWith('ENV ') && cur) {
      cur.env = line.slice(4)
    } else if (line === 'END' && cur) {
      blocks.push(cur)
      cur = null
    }
  }
  return blocks
}

function makeFixture({ auth = true, deadDesktop = false } = {}) {
  const base = mkdtempSync(path.join(os.tmpdir(), 'scoped-input-test-'))
  const home = path.join(base, 'home')
  const workspace = path.join(base, 'workspace')
  const runtime = path.join(base, 'runtime')
  const bin = path.join(base, 'bin')
  const log = path.join(base, 'calls.log')
  const windowsFile = path.join(base, 'windows.json')
  const servers = []
  for (const dir of [home, workspace, runtime, bin]) mkdirSync(dir, { recursive: true })
  mkdirSync(path.join(workspace, '.git'), { recursive: true })
  const wsRoot = realpathSync(workspace)
  const key = md5Key(wsRoot)
  const pk = process.pid
  const sockets = {
    agentWayland: path.join(runtime, 'wayland-9'),
    agentNiri: path.join(runtime, 'niri.wayland-9.' + pk + '.sock'),
    prodWayland: path.join(runtime, 'wayland-1'),
    prodNiri: path.join(runtime, 'niri.wayland-1.' + pk + '.sock'),
  }
  return {
    base, home, workspace, wsRoot, runtime, bin, log, windowsFile, key, sockets, servers,
    async startSockets() {
      for (const file of Object.values(sockets)) servers.push(await listenSocket(file))
      // 等待 listen 完成已由 await 保证
    },
    writeDesktop(name, doc) {
      const dir = path.join(home, '.dsh', 'agent-desktops', name)
      mkdirSync(dir, { recursive: true })
      writeFileSync(path.join(dir, 'desk.json'), JSON.stringify(doc))
      writeFileSync(path.join(dir, 'heartbeat'), String(Date.now()))
      return dir
    },
    async cleanup() {
      for (const s of servers) await closeServer(s)
      process.env.HOME = ORIGINAL_HOME
      rmSync(base, { recursive: true, force: true })
    },
  }
}

function writeFakeBins(bin, log, windowsFile) {
  const header = [
    '#!/bin/sh',
    '{',
    '  printf "CMD %s\\n" "$(basename "$0")"',
    '  for a in "$@"; do printf "A:%s\\n" "$a"; done',
    '  printf "ENV %s|%s|%s\\n" "$WAYLAND_DISPLAY" "$DISPLAY" "$NIRI_SOCKET"',
    '} >> "' + log + '"',
  ].join('\n')
  const footer = 'printf "END\\n" >> "' + log + '"'
  const cmds = {
    'niri': header + '\n' + [
      'if [ "$1" = msg ] && [ "$2" = -j ] && [ "$3" = windows ]; then',
      '  if [ -f "' + windowsFile + '" ]; then cat "' + windowsFile + '"; else printf "[]"; fi',
      'fi',
    ].join('\n') + '\n' + footer,
    'scoped-target': header + '\n' + [
      'if [ "$1" = info ]; then',
      '  printf "window id=%s size=400x300 floating=false pid=1 app_id=agent-seat-sink\\n" "$2"',
      'elif [ "$1" = none ]; then',
      '  printf "handled target=None\\n"',
      'else',
      '  printf "handled target=Some(%s) size=400x300\\n" "$1"',
      'fi',
    ].join('\n') + '\n' + footer,
    'scoped-shot': header + '\n' + [
      'if [ "$1" = "" ] || [ "$2" = "" ]; then echo "usage" >&2; exit 2; fi',
      'printf "PNGFAKE" > "$2"',
      'printf "handled legacy=false size=400x300\\n"',
    ].join('\n') + '\n' + footer,
    'agent-seat-probe': header + '\n' + 'printf "probe ok\\n"\n' + footer,
    'sink': header + '\n' + footer,
  }
  for (const [name, body] of Object.entries(cmds)) {
    const file = path.join(bin, name)
    writeFileSync(file, body + '\n')
    chmodSync(file, 0o755)
  }
}

function fakeCtx(cwdRef, tools) {
  return {
    tools: { register: tool => tools.push(tool) },
    workingDirectory: { ensure: async () => cwdRef.cwd },
  }
}

function defaultWindow() {
  return [{
    id: 3,
    title: 'Sink Window',
    app_id: 'agent-seat-sink',
    pid: 1234,
    workspace_id: 1,
    is_focused: true,
    is_floating: false,
    layout: { window_size: [400, 300] },
  }]
}

function readLog(file) {
  try {
    return readFileSync(file, 'utf8')
  } catch {
    return ''
  }
}

function countByCmd(text, cmd) {
  return parseBlocks(text).filter(b => b.cmd === cmd).length
}

test('keyForRoot/normalizeGitRoot 把 worktree 归一到主仓根并与 md5 对齐', () => {
  const base = mkdtempSync(path.join(os.tmpdir(), 'scoped-input-wt-'))
  try {
    const main = path.join(base, 'main')
    const wt = path.join(base, 'wt')
    mkdirSync(path.join(main, '.git', 'worktrees', 'wt'), { recursive: true })
    writeFileSync(path.join(main, '.git', 'worktrees', 'wt', 'commondir'), '../..\n')
    mkdirSync(wt, { recursive: true })
    writeFileSync(path.join(wt, '.git'), 'gitdir: ' + path.join(main, '.git', 'worktrees', 'wt') + '\n')
    const root = plugin.__test.workspaceRoot(wt)
    assert.equal(root, realpathSync(main))
    assert.equal(plugin.__test.keyForRoot(root), md5Key(realpathSync(main)))
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('workspaceRoot 把 $HOME 当非工作区返回 home', () => {
  assert.equal(plugin.__test.workspaceRoot(BENV_HOME), realpathSync(BENV_HOME))
})

test('resolveConfig 默认值与覆盖', () => {
  const cfg = plugin.__test.resolveConfig({ timeoutMs: 999999, maxTimeoutMs: 5000, prodDisplay: ':2', binDir: '/x' })
  assert.equal(cfg.timeoutMs, 5000)
  assert.equal(cfg.maxTimeoutMs, 5000)
  assert.equal(cfg.prodDisplay, ':2')
  assert.equal(cfg.binDir, '/x')
  const d = plugin.__test.resolveConfig(undefined)
  assert.equal(d.timeoutMs, 20000)
  assert.equal(d.maxTimeoutMs, 120000)
  assert.equal(d.prodWayland, 'wayland-1')
})

test('resolveBins 用配置目录并校验四件套', async () => {
  const base = mkdtempSync(path.join(os.tmpdir(), 'scoped-input-bin-'))
  try {
    const empty = path.join(base, 'empty')
    mkdirSync(empty)
    const prevHome = process.env.HOME
    process.env.HOME = base
    assert.throws(() => plugin.__test.resolveBins(plugin.__test.resolveConfig({ binDir: empty })), /找不到 agent-seat-probe/)
    writeFileSync(path.join(empty, 'agent-seat-probe'), '')
    writeFileSync(path.join(empty, 'scoped-target'), '')
    writeFileSync(path.join(empty, 'scoped-shot'), '')
    writeFileSync(path.join(empty, 'sink'), '')
    const bins = plugin.__test.resolveBins(plugin.__test.resolveConfig({ binDir: empty }))
    assert.equal(bins.dir, empty)
    process.env.HOME = prevHome
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('插件注册 7 个工具且不暴露危险工具', async () => {
  const tools = []
  plugin.apply(fakeCtx({ cwd: BENV_HOME }, tools), { binDir: '/nonexistent', timeoutMs: 1000 })
  const names = tools.map(t => t.name).sort()
  assert.deepEqual(names, ['desktop_list', 'seat_input', 'window_info', 'window_list', 'window_pin', 'window_shot', 'window_unpin'])
  for (const bad of ['clipboard_read', 'clipboard_write', 'bring_to_front', 'focus_window', 'kill_app', 'window_focus']) {
    assert.ok(!names.includes(bad), '不应暴露 ' + bad)
  }
  for (const tool of tools) {
    assert.equal(typeof tool.execute, 'function')
    assert.equal(tool.parameters.type, 'object')
    assert.equal(typeof tool.output.render, 'function')
  }
})

test('桌面解析、auto/prod 环境隔离、窗口与输入全链路（假探针）', async () => {
  const fx = makeFixture()
  process.env.HOME = fx.home
  try {
    await fx.startSockets()
    writeFakeBins(fx.bin, fx.log, fx.windowsFile)
    writeFileSync(fx.windowsFile, JSON.stringify(defaultWindow()))
    fx.writeDesktop(fx.key, {
      key: fx.key, workspace: fx.wsRoot, wayland: 'wayland-9', niri_socket: fx.sockets.agentNiri,
      app_display: ':9', niri_pid: process.pid, updated_at: Date.now(),
    })
    // 一个已死条目，用于 include_dead 过滤断言
    fx.writeDesktop('ws-deadbeef', {
      key: 'ws-deadbeef', workspace: '/gone', wayland: 'wayland-99', niri_socket: '/tmp/nope.sock',
      app_display: ':99', niri_pid: 999999, updated_at: Date.now(),
    })
    const tools = []
    const config = { binDir: fx.bin, niriBin: path.join(fx.bin, 'niri'), runtimeDir: fx.runtime, timeoutMs: 5000, maxOutputBytes: 4096 }
    plugin.apply(fakeCtx({ cwd: fx.workspace }, tools), config)
    const byName = Object.fromEntries(tools.map(t => [t.name, t]))
    const exec = { agent: 'test', signal: new AbortController().signal }
    const blocks = () => parseBlocks(readFileSync(fx.log, 'utf8'))

    // desktop_list
    const dl = await byName.desktop_list.execute({}, exec)
    assert.equal(dl.ok, true)
    assert.equal(dl.session.key, fx.key)
    assert.equal(dl.prod.alive, true)
    assert.ok(dl.desktops.some(d => d.key === fx.key && d.alive && d.wayland === 'wayland-9'))
    assert.ok(!dl.desktops.some(d => d.key === 'ws-deadbeef'))
    const dlAll = await byName.desktop_list.execute({ include_dead: true }, exec)
    assert.ok(dlAll.desktops.some(d => d.key === 'ws-deadbeef' && d.alive === false))
    assert.equal(dl.bin.ok, true)

    // window_list auto
    const wl = await byName.window_list.execute({}, exec)
    assert.equal(wl.count, 1)
    assert.equal(wl.windows[0].id, 3)
    assert.equal(wl.desktop.key, fx.key)
    assert.equal(wl.desktop.wayland, 'wayland-9')
    let last = blocks().at(-1)
    assert.equal(last.cmd, 'niri')
    assert.deepEqual(last.args, ['msg', '-j', 'windows'])
    assert.equal(last.env, ['wayland-9', ':9', fx.sockets.agentNiri].join('|'))

    // window_list prod 走生产桌面环境
    const wlp = await byName.window_list.execute({ desktop: 'prod' }, exec)
    assert.equal(wlp.desktop.kind, 'prod')
    last = blocks().at(-1)
    assert.equal(last.env, ['wayland-1', ':0', fx.sockets.prodNiri].join('|'))

    // 过滤
    assert.equal((await byName.window_list.execute({ app_id: 'SINK' }, exec)).count, 1)
    assert.equal((await byName.window_list.execute({ app_id: 'nope' }, exec)).count, 0)
    assert.equal((await byName.window_list.execute({ title: 'sink window' }, exec)).count, 1)

    // window_info
    const wi = await byName.window_info.execute({ window_id: 3 }, exec)
    assert.equal(wi.ok, true)
    assert.equal(wi.window.id, 3)
    assert.equal(wi.scoped.ok, true)
    assert.match(wi.scoped.stdout, /size=400x300/)
    last = blocks().at(-1)
    assert.equal(last.cmd, 'scoped-target')
    assert.deepEqual(last.args, ['info', '3'])
    await assert.rejects(byName.window_info.execute({ window_id: 999 }, exec), /不在桌面/)

    // window_shot（相对路径按会话工作目录解析）
    const shot = await byName.window_shot.execute({ window_id: 3, path: 'shots/one.png' }, exec)
    assert.equal(shot.ok, true)
    assert.equal(shot.path, path.join(fx.workspace, 'shots', 'one.png'))
    assert.equal(readFileSync(shot.path, 'utf8'), 'PNGFAKE')
    last = blocks().at(-1)
    assert.equal(last.cmd, 'scoped-shot')
    assert.deepEqual(last.args, ['3', path.join(fx.workspace, 'shots', 'one.png')])

    // window_pin：未知窗口不调用 scoped-target
    const before = blocks().length
    await assert.rejects(byName.window_pin.execute({ window_id: 999 }, exec), /不在桌面/)
    // 未知窗口会先查窗口列表（niri），但绝不能调用 scoped-target 去 pin
    const afterBadPin = blocks()
    assert.equal(afterBadPin.length, before + 1)
    assert.equal(afterBadPin.at(-1).cmd, 'niri')
    const pin = await byName.window_pin.execute({ window_id: 3 }, exec)
    assert.equal(pin.ok, true)
    last = blocks().at(-1)
    assert.equal(last.cmd, 'scoped-target')
    assert.deepEqual(last.args, ['3'])

    // window_unpin
    const unpin = await byName.window_unpin.execute({}, exec)
    assert.equal(unpin.ok, true)
    last = blocks().at(-1)
    assert.deepEqual(last.args, ['none'])

    // seat_input：先钉窗口，再投递 probe
    const beforeClick = blocks().length
    const click = await byName.seat_input.execute({ window_id: 3, action: 'click', x: 500, y: 500 }, exec)
    assert.equal(click.ok, true)
    const clickBlocks = blocks().slice(beforeClick)
    assert.equal(clickBlocks.length, 3)
    assert.equal(clickBlocks[0].cmd, 'niri')
    assert.equal(clickBlocks[1].cmd, 'scoped-target')
    assert.deepEqual(clickBlocks[1].args, ['3'])
    assert.equal(clickBlocks[2].cmd, 'agent-seat-probe')
    assert.deepEqual(clickBlocks[2].args, ['agent-0', 'click', '500', '500'])
    assert.equal(clickBlocks[2].env, clickBlocks[1].env)

    // text / drag / px / 选项传递
    await byName.seat_input.execute({ window_id: 3, action: 'text', text: 'hello world' }, exec)
    last = blocks().at(-1)
    assert.deepEqual(last.args, ['agent-0', 'text', 'hello world'])
    await byName.seat_input.execute({ window_id: 3, action: 'drag', x: 100, y: 200, x2: 900, y2: 300, steps: 12 }, exec)
    last = blocks().at(-1)
    assert.deepEqual(last.args, ['agent-0', 'drag', '100', '200', '900', '300', '12'])
    await byName.seat_input.execute({ window_id: 3, action: 'click', x: 100, y: 100, px: true, settle_ms: 25, hold_ms: 10 }, exec)
    last = blocks().at(-1)
    assert.deepEqual(last.args, ['agent-0', 'click', '100', '100', '--px', '--window', '3', '--hold-ms', '10', '--settle-ms', '25'])

    // seq / keys / wheel / key
    await byName.seat_input.execute({ window_id: 3, action: 'keys', keys: 'ctrl+v' }, exec)
    assert.deepEqual(blocks().at(-1).args, ['agent-0', 'keys', 'ctrl+v'])
    await byName.seat_input.execute({ window_id: 3, action: 'seq', sequence: 'move 500 500;click;text hi' }, exec)
    assert.deepEqual(blocks().at(-1).args, ['agent-0', 'seq', 'move 500 500;click;text hi'])
    await byName.seat_input.execute({ window_id: 3, action: 'wheel', x: 500, y: 500, notches: -2 }, exec)
    assert.deepEqual(blocks().at(-1).args, ['agent-0', 'wheel', '500', '500', '-2'])
    await byName.seat_input.execute({ window_id: 3, action: 'key', key: 30 }, exec)
    assert.deepEqual(blocks().at(-1).args, ['agent-0', 'key', '30'])

    // 校验失败不发任何调用
    const beforeBad = readFileSync(fx.log, 'utf8')
    const beforeScoped = countByCmd(beforeBad, 'scoped-target')
    const beforeProbe = countByCmd(beforeBad, 'agent-seat-probe')
    await assert.rejects(byName.seat_input.execute({ window_id: 3, action: 'text', text: '中文' }, exec), /可打印 ASCII/)
    await assert.rejects(byName.seat_input.execute({ window_id: 3, action: 'click', x: 1001, y: 2 }, exec), /0\.\.1000/)
    await assert.rejects(byName.seat_input.execute({ window_id: 3, action: 'click', x: 1 }, exec), /同时给出/)
    await assert.rejects(byName.seat_input.execute({ window_id: 999, action: 'click', x: 5, y: 5 }, exec), /不在桌面/)
    await assert.rejects(byName.window_list.execute({ desktop: 'bogus' }, exec), /desktop 必须是/)
    const afterBad = readFileSync(fx.log, 'utf8')
    assert.equal(countByCmd(afterBad, 'scoped-target'), beforeScoped)
    assert.equal(countByCmd(afterBad, 'agent-seat-probe'), beforeProbe)

    // prod 输入需显式 desktop:prod 且环境为生产
    const prodClick = await byName.seat_input.execute({ desktop: 'prod', window_id: 3, action: 'click', x: 10, y: 20 }, exec)
    assert.equal(prodClick.desktop.kind, 'prod')
    assert.equal(blocks().at(-1).env, ['wayland-1', ':0', fx.sockets.prodNiri].join('|'))
  } finally {
    await fx.cleanup()
  }
})

test('$HOME 作为会话 cwd 时拒绝 auto；缺桌面/死桌面不回退生产', async () => {
  const fx = makeFixture()
  process.env.HOME = fx.home
  try {
    await fx.startSockets()
    writeFakeBins(fx.bin, fx.log, fx.windowsFile)
    writeFileSync(fx.windowsFile, JSON.stringify(defaultWindow()))
    const cwdRef = { cwd: fx.home }
    const tools = []
    plugin.apply(fakeCtx(cwdRef, tools), { binDir: fx.bin, niriBin: path.join(fx.bin, 'niri'), runtimeDir: fx.runtime, timeoutMs: 5000 })
    const byName = Object.fromEntries(tools.map(t => [t.name, t]))
    const exec = { agent: 'test', signal: new AbortController().signal }
    await assert.rejects(byName.window_list.execute({}, exec), /在 \$HOME/)
    assert.equal(readLog(fx.log), '')

    // 指向空工作区（没有桌面 doc）→ 报未运行，且没有任何 niri 调用（不回退 prod）
    const ws2 = path.join(fx.base, 'another')
    mkdirSync(path.join(ws2, '.git'), { recursive: true })
    cwdRef.cwd = ws2
    await assert.rejects(byName.window_list.execute({}, exec), /未运行或已死/)
    assert.equal(readLog(fx.log), '')

    // 死桌面
    const deadKey = md5Key(realpathSync(ws2))
    fx.writeDesktop(deadKey, {
      key: deadKey, workspace: realpathSync(ws2), wayland: 'wayland-99', niri_socket: fx.sockets.agentNiri,
      app_display: ':99', niri_pid: 999999, updated_at: Date.now(),
    })
    await assert.rejects(byName.window_list.execute({}, exec), /未运行或已死/)
    assert.equal(readLog(fx.log), '')
  } finally {
    await fx.cleanup()
  }
})
