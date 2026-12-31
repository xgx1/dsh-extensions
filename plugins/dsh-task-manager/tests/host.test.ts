/**
 * Unit tests for the thin TypeScript host boundary (v0.8.0).
 *
 * Covers: CoreClient + resolveCoreBin + leaseCore, all 8 host-bridge callbacks,
 * role-filtered tools & tools-entry degradation, HTTP forwarding (512 KiB limit,
 * Content-Type pass-through, 500/503 sanitization), 60s reconcile timer, and
 * DSH interrupted-session resume hooks.
 */
import { EventEmitter } from 'node:events'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { delimiter, join } from 'node:path'
import { Readable } from 'node:stream'
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'
import {
  CoreClient,
  CoreError,
  FAST_CALL_TIMEOUT_MS,
  LONG_CALL_TIMEOUT_MS,
  defaultTimeoutFor,
  leaseCore,
  resolveCoreBin,
  type CoreCaller,
} from '../src/core.ts'
import { createHostBridge, hostServicesFromContext, HostError } from '../src/host-bridge.ts'
import { createTaskManagerProxy, TASK_MANAGER_SERVICE } from '../src/service.ts'
import { registerTaskTools, type ToolRole } from '../src/tools.ts'
import { apply as applyTools, inject as toolsInject, name as toolsName, state as toolsState } from '../src/tools-entry.ts'
import {
  apply as applyHost,
  DEFAULT_RESUME_DELAY_MS,
  DEFAULT_RESUME_PROMPT,
  MAX_BODY_BYTES,
  RECONCILE_INTERVAL_MS,
  forwarder,
  runResumeSweep,
  scheduleSweep,
} from '../src/index.ts'

const scratchDirs: string[] = []

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join('/tmp', prefix))
  scratchDirs.push(dir)
  return dir
}

async function writeFakeCore(dir: string, filename: string, bodyLines: string[]): Promise<string> {
  const script = join(dir, filename)
  await writeFile(script, ['#!/usr/bin/env node', ...bodyLines].join('\n') + '\n')
  await chmod(script, 0o755)
  return script
}

afterAll(async () => {
  for (const dir of scratchDirs) {
    await rm(dir, { recursive: true, force: true })
  }
})

/** Build a fake HTTP request stream + capturing ServerResponse. */
function makeHttpPair(opts: {
  method?: string
  url?: string
  headers?: Record<string, string | string[]>
  body?: string | Buffer
} = {}) {
  const chunks = opts.body === undefined ? [] : [typeof opts.body === 'string' ? Buffer.from(opts.body, 'utf8') : opts.body]
  const req = Readable.from(chunks) as unknown as IncomingMessage
  req.method = opts.method ?? 'GET'
  req.url = opts.url ?? '/plugins/dsh-task-manager/state'
  req.headers = opts.headers ?? {}

  let status = 0
  const headers: Record<string, string> = {}
  let body = ''
  const mockRes = {
    headersSent: false,
    writableEnded: false,
    setHeader(k: string, v: string) {
      headers[k.toLowerCase()] = String(v)
    },
    writeHead(code: number, hdrs?: Record<string, string>) {
      status = code
      mockRes.headersSent = true
      if (hdrs) {
        for (const [k, v] of Object.entries(hdrs)) headers[k.toLowerCase()] = String(v)
      }
      return mockRes
    },
    end(chunk?: string | Buffer) {
      if (chunk !== undefined) body += String(chunk)
      mockRes.writableEnded = true
      return mockRes
    },
  }

  return { req, res: mockRes as unknown as ServerResponse, read: () => ({ status, headers, body }) }
}

/** Build a minimal Cordis-like host Context for unit tests. */
function makeFakeHostCtx(services: Record<string, unknown> = {}) {
  const provided = new Map<string, unknown>(Object.entries(services))
  const effects: Array<{ label?: string; dispose: () => unknown }> = []
  const emitter = new EventEmitter()
  const logs: Array<{ level: string; msg: string }> = []
  const injectWaiters: Array<{ deps: string[]; cb: () => void }> = []

  const ctx = {
    logger: {
      info: (msg: string) => logs.push({ level: 'info', msg }),
      warn: (msg: string) => logs.push({ level: 'warn', msg }),
      error: (msg: string) => logs.push({ level: 'error', msg }),
    },
    get(key: string) {
      return provided.get(key)
    },
    provide(key: string, value: unknown) {
      provided.set(key, value)
      for (const waiter of injectWaiters) {
        if (waiter.deps.every((d) => provided.has(d))) waiter.cb()
      }
    },
    inject(deps: string[], cb: () => void) {
      if (deps.every((d) => provided.has(d))) cb()
      else injectWaiters.push({ deps, cb })
    },
    effect(factory: () => (() => unknown) | void, label?: string) {
      const disposer = factory()
      effects.push({ label, dispose: disposer ?? (() => {}) })
    },
    on(event: string, listener: (...args: unknown[]) => void) {
      emitter.on(event, listener)
      return () => { emitter.off(event, listener) }
    },
    emit(event: string, ...args: unknown[]) {
      emitter.emit(event, ...args)
    },
    async disposeAll() {
      // Cordis disposes effects in LIFO order.
      for (let i = effects.length - 1; i >= 0; i--) {
        await effects[i]!.dispose()
      }
      effects.length = 0
    },
  }
  return { ctx, provided, effects, logs }
}

async function withCapturedStderr(fn: () => Promise<void>): Promise<string> {
  const chunks: string[] = []
  const orig = process.stderr.write.bind(process.stderr)
  process.stderr.write = ((chunk: unknown) => {
    chunks.push(String(chunk))
    return true
  }) as typeof process.stderr.write
  try {
    await fn()
  } finally {
    process.stderr.write = orig
  }
  return chunks.join('')
}

// ---------------------------------------------------------------------------
// 1. CoreClient, resolveCoreBin & leaseCore
// ---------------------------------------------------------------------------
describe('CoreClient, resolveCoreBin & leaseCore', () => {
  it('resolveCoreBin honors DSH_TASK_MANAGER_CORE_BIN, CARGO_TARGET_DIR (release > debug), and PATH', async () => {
    expect(resolveCoreBin({ DSH_TASK_MANAGER_CORE_BIN: ' /tmp/custom-core ' } as NodeJS.ProcessEnv)).toBe('/tmp/custom-core')

    const dir = await makeTempDir('tm-resolve-')
    const binName = process.platform === 'win32' ? 'dsh-task-manager-core.exe' : 'dsh-task-manager-core'
    const cargoDir = join(dir, 'cargo-target')
    await mkdir(join(cargoDir, 'debug'), { recursive: true })
    const debugBin = join(cargoDir, 'debug', binName)
    await writeFile(debugBin, '#!/bin/sh\n')
    expect(resolveCoreBin({ CARGO_TARGET_DIR: cargoDir, PATH: '' } as NodeJS.ProcessEnv)).toBe(debugBin)

    await mkdir(join(cargoDir, 'release'), { recursive: true })
    const releaseBin = join(cargoDir, 'release', binName)
    await writeFile(releaseBin, '#!/bin/sh\n')
    expect(resolveCoreBin({ CARGO_TARGET_DIR: cargoDir, PATH: '' } as NodeJS.ProcessEnv)).toBe(releaseBin)

    const pathDir = join(dir, 'bin-on-path')
    await mkdir(pathDir, { recursive: true })
    const pathBin = join(pathDir, binName)
    await writeFile(pathBin, '#!/bin/sh\n')
    expect(resolveCoreBin({ PATH: [join(dir, 'empty'), pathDir].join(delimiter) } as NodeJS.ProcessEnv, join(dir, 'no-pkg'))).toBe(pathBin)
    expect(resolveCoreBin({ PATH: '' } as NodeJS.ProcessEnv, join(dir, 'no-pkg'))).toBeUndefined()
  })

  it('uses 5s default timeout for fast RPCs and 120s for http.handle / tool.call', () => {
    expect(FAST_CALL_TIMEOUT_MS).toBe(5_000)
    expect(LONG_CALL_TIMEOUT_MS).toBe(120_000)
    expect(defaultTimeoutFor('engine.ping')).toBe(5_000)
    expect(defaultTimeoutFor('http.routes')).toBe(5_000)
    expect(defaultTimeoutFor('tool.specs')).toBe(5_000)
    expect(defaultTimeoutFor('resume.event')).toBe(5_000)
    expect(defaultTimeoutFor('resume.sweep_select')).toBe(5_000)
    expect(defaultTimeoutFor('http.handle')).toBe(120_000)
    expect(defaultTimeoutFor('tool.call')).toBe(120_000)
  })

  it('rejects with CORE_MISSING when binary is empty and CORE_SPAWN_FAILED when absent on disk', async () => {
    const missing = new CoreClient({ bin: '' })
    await expect(missing.call('engine.ping', {})).rejects.toMatchObject({ code: 'CORE_MISSING' })
    await missing.dispose()

    const bad = new CoreClient({ bin: '/nonexistent/dsh-task-manager-core-v08' })
    await expect(bad.call('engine.ping', {})).rejects.toMatchObject({ code: expect.stringMatching(/^CORE_/) })
    expect(bad.alive).toBe(false)
    await bad.dispose()
  })

  it('triggers CORE_TIMEOUT (504) when core does not reply', async () => {
    const dir = await makeTempDir('tm-timeout-')
    const script = await writeFakeCore(dir, 'silent.mjs', ['process.stdin.resume();'])
    const client = new CoreClient({ bin: script, stopTimeoutMs: 50 })
    try {
      await expect(client.call('engine.ping', {}, 60)).rejects.toMatchObject({ code: 'CORE_TIMEOUT', status: 504 })
    } finally {
      await client.dispose()
    }
  })

  it('restarts automatically after crash and ignores delayed events from the dead child', async () => {
    const dir = await makeTempDir('tm-respawn-')
    const script = await writeFakeCore(dir, 'flaky.mjs', [
      'import { createInterface } from "node:readline";',
      'const rl = createInterface({ input: process.stdin });',
      'rl.on("line", (line) => {',
      '  const req = JSON.parse(line);',
      '  if (req.method === "die") process.exit(1);',
      '  console.log(JSON.stringify({ type: "res", id: req.id, result: { pid: process.pid } }));',
      '});',
    ])
    const client = new CoreClient({ bin: script })
    try {
      const r1 = await client.call<{ pid: number }>('engine.ping', {})
      expect(client.alive).toBe(true)
      await expect(client.call('die', {})).rejects.toMatchObject({ code: expect.stringMatching(/^CORE_/) })
      expect(client.alive).toBe(false)
      const r2 = await client.call<{ pid: number }>('engine.ping', {})
      expect(r2.pid).not.toBe(r1.pid)
      expect(client.alive).toBe(true)
      await new Promise((r) => setTimeout(r, 30))
      const r3 = await client.call<{ pid: number }>('engine.ping', {})
      expect(r3.pid).toBe(r2.pid)
    } finally {
      await client.dispose()
    }
  })

  it('registers only a single stdin error listener per child across many calls', async () => {
    const dir = await makeTempDir('tm-stdin-listener-')
    const script = await writeFakeCore(dir, 'echo.mjs', [
      'import { createInterface } from "node:readline";',
      'createInterface({ input: process.stdin }).on("line", (line) => {',
      '  const req = JSON.parse(line);',
      '  console.log(JSON.stringify({ type: "res", id: req.id, result: { n: req.id } }));',
      '});',
    ])
    const client = new CoreClient({ bin: script })
    try {
      for (let i = 0; i < 25; i++) {
        await client.call('engine.ping', {})
      }
      const child = (client as unknown as { child?: { stdin: EventEmitter } }).child
      expect(child?.stdin.listenerCount('error')).toBe(1)
    } finally {
      await client.dispose()
    }
  })

  it('escalates EOF -> SIGTERM -> SIGKILL on dispose when child refuses to exit', async () => {
    const dir = await makeTempDir('tm-teardown-')
    const sigLog = join(dir, 'signals.txt')
    const script = await writeFakeCore(dir, 'stubborn.mjs', [
      'import { appendFileSync } from "node:fs";',
      'import { createInterface } from "node:readline";',
      'process.on("SIGTERM", () => { appendFileSync(' + JSON.stringify(sigLog) + ', "SIGTERM\\n"); });',
      'const timer = setInterval(() => {}, 10000);',
      'createInterface({ input: process.stdin }).on("line", (line) => {',
      '  const req = JSON.parse(line);',
      '  console.log(JSON.stringify({ type: "res", id: req.id, result: { ok: true } }));',
      '});',
      'process.stdin.on("end", () => { void timer; });',
    ])
    const client = new CoreClient({ bin: script, stopTimeoutMs: 60 })
    await client.call('engine.ping', {})
    await client.dispose()
    expect(client.alive).toBe(false)
    await expect(client.call('engine.ping', {})).rejects.toMatchObject({ code: 'CORE_DISPOSED' })
    const received = await readFile(sigLog, 'utf8')
    expect(received).toContain('SIGTERM')
  })

  it('leaseCore shares one child, prioritizes host over tools callbacks, and promotes on release', async () => {
    const dir = await makeTempDir('tm-lease-')
    const script = await writeFakeCore(dir, 'cb.mjs', [
      'import { createInterface } from "node:readline";',
      'createInterface({ input: process.stdin }).on("line", (line) => {',
      '  const msg = JSON.parse(line);',
      '  if (msg.type === "req") {',
      '    if (msg.method === "who") {',
      '      console.log(JSON.stringify({ type: "host_req", id: msg.id, method: "probe", params: {} }));',
      '    } else {',
      '      console.log(JSON.stringify({ type: "res", id: msg.id, result: { pid: process.pid } }));',
      '    }',
      '  } else if (msg.type === "host_res") {',
      '    console.log(JSON.stringify({ type: "res", id: msg.id, result: msg.result ?? { err: msg.error } }));',
      '  }',
      '});',
    ])
    const toolsLease = leaseCore({ bin: script, stateDir: dir })
    const hostLease = leaseCore({ bin: script, stateDir: dir })
    try {
      expect(toolsLease.client).toBe(hostLease.client)
      expect(toolsLease.hostRequest(async () => ({ owner: 'tools' }), 'tools')).toBe(true)
      expect(hostLease.hostRequest(async () => ({ owner: 'host' }), 'host')).toBe(true)
      expect(await toolsLease.client.call('who', {})).toEqual({ owner: 'host' })
      const pid1 = (await toolsLease.client.call<{ pid: number }>('ping', {})).pid
      await hostLease.release()
      expect(await toolsLease.client.call('who', {})).toEqual({ owner: 'tools' })
      const pid2 = (await toolsLease.client.call<{ pid: number }>('ping', {})).pid
      expect(pid2).toBe(pid1)
    } finally {
      await hostLease.release()
      await toolsLease.release()
    }
    expect(toolsLease.client.alive).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// 2. host-bridge.ts — all 8 callbacks in contracts.md Section 6
// ---------------------------------------------------------------------------
describe('host-bridge (8 frozen callbacks)', () => {
  it('createSession creates via sessionController and validates id', async () => {
    const create = vi.fn(async (req: unknown) => ({ sessionId: 'sess-1', req }))
    const bridge = createHostBridge({ sessionController: () => ({ create }) })
    await expect(bridge('createSession', { cwd: '/repo', agentPreset: 'task-exec' })).resolves.toEqual({ sessionId: 'sess-1' })
    expect(create).toHaveBeenCalledWith({ cwd: '/repo', agentPreset: 'task-exec' })

    const emptyBridge = createHostBridge({})
    await expect(emptyBridge('createSession', { cwd: '/repo', agentPreset: 'task-exec' })).rejects.toMatchObject({ code: 'DELIVERY_UNAVAILABLE' })

    const badIdBridge = createHostBridge({ sessionController: () => ({ create: async () => ({ sessionId: '  ' }) }) })
    await expect(badIdBridge('createSession', { cwd: '/repo', agentPreset: 'task-exec' })).rejects.toMatchObject({ code: 'CREATION_FAILED' })
  })

  it('deliverMessage delivers to live agent or cold-resumes via sessionController', async () => {
    const liveMessages: unknown[] = []
    const resumedMessages: unknown[] = []
    const bridge = createHostBridge({
      agents: () => ({
        get: (id) => (id === 's-live' ? { followup: (m) => liveMessages.push(m), status: 'idle' } : undefined),
      }),
      sessionController: () => ({
        resolveAgent: async (id) => (id === 's-cold' ? { agent: { followup: (m) => resumedMessages.push(m) } } : {}),
      }),
    })

    await expect(bridge('deliverMessage', { sessionId: 's-live', text: 'hi', source: 'user' })).resolves.toEqual({ transport: 'live' })
    expect(liveMessages[0]).toMatchObject({ role: 'user', content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } })

    const imageRef = {
      attachmentId: `sha256:${'a'.repeat(64)}`,
      mediaType: 'image/png',
      bytes: 12_345,
      width: 800,
      height: 600,
      name: 'shot.png',
    }
    const fileRef = { attachmentId: `sha256:${'b'.repeat(64)}`, name: 'demo.mp4', bytes: 52_428_800 }
    await expect(
      bridge('deliverMessage', {
        sessionId: 's-live',
        text: '带附件',
        source: 'task-manager',
        attachments: [
          { kind: 'image', attachment: imageRef, addedAt: 100 },
          { kind: 'file', attachment: fileRef, addedAt: 200 },
          { kind: 'unknown', attachment: fileRef },
        ],
      }),
    ).resolves.toEqual({ transport: 'live' })
    expect(liveMessages[1]).toMatchObject({
      role: 'user',
      content: [
        { type: 'text', text: '带附件' },
        { type: 'image', attachment: imageRef },
        { type: 'file', attachment: fileRef },
      ],
      source: { kind: 'task-manager' },
    })
    expect((liveMessages[1] as { content: unknown[] }).content).toHaveLength(3)

    await expect(bridge('deliverMessage', { sessionId: 's-cold', text: 'go', source: 'task-manager' })).resolves.toEqual({ transport: 'resumed' })
    expect(resumedMessages[0]).toMatchObject({ role: 'user', content: [{ type: 'text', text: 'go' }], source: { kind: 'task-manager' } })

    await expect(bridge('deliverMessage', { sessionId: 's-miss', text: 'x', source: 'task-manager' })).rejects.toMatchObject({ code: 'DELIVERY_UNAVAILABLE' })

    const unarchived: string[] = []
    const archivedMsgs: unknown[] = []
    const archivedBridge = createHostBridge({
      workspaces: () => ({
        create: async () => ({}),
        archivedSessionIds: ['s-arch'],
        unarchiveSession: async (id) => { unarchived.push(id) },
      }),
      agents: () => ({
        get: (id) => (id === 's-arch' ? { followup: (m) => archivedMsgs.push(m), status: 'idle' } : undefined),
      }),
    })
    await expect(archivedBridge('deliverMessage', { sessionId: 's-arch', text: 'resume', source: 'task-manager' })).resolves.toEqual({ transport: 'live' })
    expect(unarchived).toEqual(['s-arch'])
    expect(archivedMsgs).toHaveLength(1)
  })

  it('readTimelineProgress, selectModel, and listModelCatalog bridge cleanly and degrade gracefully', async () => {
    const selectedCalls: unknown[] = []
    const bridge = createHostBridge({
      sessions: () => ({ get: (id) => (id === 's-exec' ? { header: { id } } : undefined) }),
      timeline: () => ({
        stateOf: () => ({
          view: {
            activeTreeId: 'tr-1',
            trees: [{
              id: 'tr-1', title: 'Build VR',
              tasks: [
                { title: 'Setup project', status: 'done' },
                { title: 'Wire camera', status: 'active' },
                { title: 'Old step', status: 'retired' },
              ],
            }],
          },
        }),
      }),
      sessionController: () => ({
        selectModel: async (req) => { selectedCalls.push(req) },
      }),
      modelController: () => ({
        catalog: async () => ({
          groups: [
            { id: 'sensenova', name: 'SenseNova', models: [{ id: 'deepseek-flash', name: 'DeepSeek Flash' }] },
            { id: 'nvidia-nim', name: 'NVIDIA NIM', models: [{ id: 'moonshotai/kimi-k3.1-pro', name: 'Kimi K3.1 Pro' }] },
          ],
        }),
      }),
    })
    await expect(bridge('readTimelineProgress', { sessionIds: ['s-exec', 'missing'] })).resolves.toEqual({
      summaries: {
        's-exec': { treeTitle: 'Build VR', done: 1, total: 2, currentStep: 'Wire camera', currentStatus: 'active' },
      },
    })
    await expect(bridge('selectModel', { sessionId: 's-exec', provider: 'nvidia-nim', model: 'moonshotai/kimi-k3.1-pro' }))
      .resolves.toEqual({ ok: true })
    expect(selectedCalls).toEqual([{ sessionId: 's-exec', provider: 'nvidia-nim', model: 'moonshotai/kimi-k3.1-pro' }])
    await expect(bridge('listModelCatalog', {})).resolves.toEqual({
      models: [
        { route: 'sensenova/deepseek-flash', provider: 'sensenova', model: 'deepseek-flash', name: 'DeepSeek Flash', providerName: 'SenseNova' },
        { route: 'nvidia-nim/moonshotai/kimi-k3.1-pro', provider: 'nvidia-nim', model: 'moonshotai/kimi-k3.1-pro', name: 'Kimi K3.1 Pro', providerName: 'NVIDIA NIM' },
      ],
    })
  })

  it('probeSession returns { live, status, lastActivityMs }', async () => {
    const bridge = createHostBridge({
      agents: () => ({
        get: (id) => {
          if (id === 's-run') return { followup: () => {}, status: 'running' }
          if (id === 's-nostatus') return { followup: () => {} }
          return undefined
        },
      }),
      sessions: () => ({ get: (id) => (id === 's-run' ? { header: { id } } : undefined) }),
      sessionQuery: () => ({ getListMetadata: () => ({ lastPromptAt: 1700000000 }) }),
    })

    await expect(bridge('probeSession', { sessionId: 's-run' })).resolves.toEqual({
      live: true,
      status: 'running',
      lastActivityMs: 1700000000,
    })
    await expect(bridge('probeSession', { sessionId: 's-nostatus' })).resolves.toEqual({
      live: true,
      lastActivityMs: null,
    })
    await expect(bridge('probeSession', { sessionId: 's-off' })).resolves.toEqual({
      live: false,
      lastActivityMs: null,
    })
  })

  it('listWorkspaces and ensureWorkspaceSeat talk to workspaceRegistry cleanly', async () => {
    const attached: string[] = []
    const create = vi.fn(async () => ({ attachSession: async (id: string) => { attached.push(id) } }))
    const bridge = createHostBridge({
      workspaces: () => ({
        create,
        list: () => [
          { record: { path: '/a', title: 'Alpha' } },
          { path: '/b', title: '' },
        ],
      }),
    })

    await expect(bridge('listWorkspaces', {})).resolves.toEqual({
      workspaces: [
        { path: '/a', title: 'Alpha' },
        { path: '/b', title: null },
      ],
    })
    await expect(bridge('ensureWorkspaceSeat', { path: '/a', title: 'Alpha', sessionIds: ['s1', '', 's2'] })).resolves.toEqual({})
    expect(create).toHaveBeenCalledWith('/a', 'Alpha')
    expect(attached).toEqual(['s1', 's2'])
  })

  it('listStoredSessions reads sessionPersistence (with sessionQuery fallback)', async () => {
    const bridge = createHostBridge({
      sessionPersistence: () => ({
        list: async () => [
          { header: { id: 's1', origin: 'user' } },
          { header: { id: 's2' } },
          { header: { id: '' } },
        ],
      }),
    })
    await expect(bridge('listStoredSessions', {})).resolves.toEqual({
      sessions: [{ id: 's1', origin: 'user' }, { id: 's2' }],
    })

    const fallbackBridge = createHostBridge({
      sessionQuery: () => ({
        listSessions: async () => [{ header: { id: 'q1', origin: 'subagent' } }],
      }),
    })
    await expect(fallbackBridge('listStoredSessions', {})).resolves.toEqual({
      sessions: [{ id: 'q1', origin: 'subagent' }],
    })
  })

  it('listArchivedSessions reads workspaceRegistry.archivedSessionIds', async () => {
    const bridge = createHostBridge({
      workspaces: () => ({
        create: async () => ({}),
        archivedSessionIds: ['arch-1', '', 'arch-2'],
      }),
    })
    await expect(bridge('listArchivedSessions', {})).resolves.toEqual({ ids: ['arch-1', 'arch-2'] })
    await expect(createHostBridge({})('listArchivedSessions', {})).resolves.toEqual({ ids: [] })
  })

  it('getGoalPhase resolves phase for live agent via goals service', async () => {
    const liveAgent = { followup: () => {} }
    const bridge = createHostBridge({
      agents: () => ({ get: (id) => (id === 's-goal' ? liveAgent : undefined) }),
      goals: () => ({ get: (agent) => (agent === liveAgent ? { phase: 'paused' } : undefined) }),
    })
    await expect(bridge('getGoalPhase', { sessionId: 's-goal' })).resolves.toEqual({ phase: 'paused' })
    await expect(bridge('getGoalPhase', { sessionId: 's-none' })).resolves.toEqual({})
  })

  it('rejects removed legacy callbacks with HostError(INVALID_INPUT)', async () => {
    const bridge = createHostBridge(hostServicesFromContext({ get: () => undefined }))
    for (const legacy of ['subagentStart', 'subagentFollowup', 'hasLiveAgent', 'readManagedSnapshot']) {
      await expect(bridge(legacy, {})).rejects.toBeInstanceOf(HostError)
      await expect(bridge(legacy, {})).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    }
  })
})

// ---------------------------------------------------------------------------
// 3. tools.ts & tools-entry.ts
// ---------------------------------------------------------------------------
describe('tools & tools-entry (role filtering & degradation)', () => {
  afterEach(() => {
    delete toolsState.unavailable
    delete toolsState.core
  })

  it('registerTaskTools passes role to tool.specs and tool.call, and renders value.text', async () => {
    const calls: Array<{ method: string; params: Record<string, unknown> }> = []
    const core: CoreCaller = {
      async call<T>(method: string, params: Record<string, unknown>): Promise<T> {
        calls.push({ method, params })
        if (method === 'tool.specs') {
          return [
            {
              name: 'task_report',
              description: 'report execution',
              parameters: { taskId: { type: 'string', required: true } },
              outputSchema: { type: 'object', additionalProperties: false, properties: { text: { type: 'string', required: true } } },
            },
          ] as T
        }
        return { data: { text: 'reported ok', ok: true } } as T
      },
    }

    const registered: Array<{ name: string; execute: (a: unknown, e: unknown) => Promise<unknown>; output: { render: (a: unknown, v: unknown) => unknown } }> = []
    await registerTaskTools(
      { register: (def) => { registered.push(def as never); return () => {} } },
      core,
      (factory) => { factory() },
      'exec',
    )

    expect(calls[0]).toEqual({ method: 'tool.specs', params: { role: 'exec' } })
    expect(registered).toHaveLength(1)
    const tool = registered[0]!
    const out = await tool.execute({ taskId: 't1' }, { agent: { id: 'sess-exec-1' } })
    expect(out).toEqual({ text: 'reported ok', ok: true })
    expect(calls[1]).toEqual({
      method: 'tool.call',
      params: { name: 'task_report', args: { taskId: 't1' }, callerSessionId: 'sess-exec-1', role: 'exec' },
    })
    expect(tool.output.render({}, out)).toEqual([{ type: 'text', text: 'reported ok' }])
  })

  it('waits only for blocking task cards, even past the old timeout', async () => {
    vi.useFakeTimers()
    try {
      let answered = false
      const core: CoreCaller = {
        async call<T>(method: string, params: Record<string, unknown>) {
          if (method === 'tool.specs') return [{ name: 'task_question', description: 'ask', parameters: {}, outputSchema: { type: 'json' } }] as T
          if (method === 'tool.call') return { data: { taskId: 't', questionId: 'q', question: params.args, text: 'pending' } } as T
          expect(method).toBe('task.question_answer')
          return (answered ? { text: 'answer', question: { answer: { text: 'answer' } } } : null) as T
        },
      }
      let tool!: { execute(a: unknown, e: unknown): Promise<unknown> }
      await registerTaskTools({ register: def => { tool = def as typeof tool; return () => {} } }, core, factory => { factory() })
      expect(await tool.execute({}, {})).toMatchObject({ text: 'pending' })
      const settled = vi.fn()
      const wait = tool.execute({ blocking: true }, {}).then(settled)
      await vi.advanceTimersByTimeAsync(125_000)
      expect(settled).not.toHaveBeenCalled()
      answered = true
      await vi.advanceTimersByTimeAsync(1_000)
      await wait
      expect(settled).toHaveBeenCalledWith(expect.objectContaining({ text: 'answer' }))
    } finally { vi.useRealTimers() }
  })

  it('registerTaskTools adapts standard JSON Schema (nested required arrays & omitted additionalProperties) for defineTool', async () => {
    const core: CoreCaller = {
      async call<T>(method: string): Promise<T> {
        if (method === 'tool.specs') {
          return [
            {
              name: 'task_report',
              description: 'submit report with nested items',
              parameters: {
                type: 'object',
                properties: {
                  taskId: { type: 'string', description: 'id' },
                  items: {
                    type: 'array',
                    items: {
                      type: 'object',
                      properties: {
                        id: { type: 'string' },
                        label: { type: 'string' },
                        kind: { type: 'string', enum: ['log', 'diff'] },
                      },
                      required: ['label', 'kind'],
                      additionalProperties: false,
                    },
                  },
                },
                required: ['taskId', 'items'],
                additionalProperties: false,
              },
              outputSchema: {
                type: 'object',
                properties: { text: { type: 'string' }, taskId: { type: 'string' }, items: { type: 'array' } },
                required: ['text'],
              },
            },
          ] as T
        }
        return { data: { text: 'reported', taskId: 't1', items: [] } } as T
      },
    }
    const registered: Array<{ name: string; parameters: { required?: string[] } }> = []
    await registerTaskTools(
      { register: (def) => { registered.push(def as never); return () => {} } },
      core,
      (factory) => { factory() },
      'exec',
    )
    expect(registered).toHaveLength(1)
    expect(registered[0]!.name).toBe('task_report')
    expect(registered[0]!.parameters.required).toEqual(['taskId', 'items'])
  })

  it('tools-entry exports inject=[tools], reuses host service with role, and degrades loudly without crashing', async () => {
    expect(toolsName).toBe('dsh-task-manager/tools')
    expect(toolsInject).toEqual(['tools'])

    const calls: Array<{ method: string; params: Record<string, unknown> }> = []
    const host: CoreCaller = {
      async call<T>(method: string, params: Record<string, unknown>): Promise<T> {
        calls.push({ method, params })
        if (method === 'tool.specs') {
          return [
            {
              name: 'task_dispatch',
              description: 'dispatch',
              parameters: {},
              outputSchema: { type: 'object', additionalProperties: false, properties: { text: { type: 'string', required: true } } },
            },
          ] as T
        }
        return { data: { text: 'dispatched' } } as T
      },
    }

    const registered: Array<{ name: string }> = []
    const { ctx, effects } = makeFakeHostCtx({ [TASK_MANAGER_SERVICE]: host })
    ;(ctx as Record<string, unknown>)['tools'] = { register: (d: { name: string }) => { registered.push(d); return () => {} } }
    const role: ToolRole = 'global'
    await applyTools(ctx as never, { role })
    expect(toolsState.core).toBe('host')
    expect(toolsState.unavailable).toBeUndefined()
    expect(effects.map((e) => e.label)).not.toContain('task-manager: core lease')
    expect(calls[0]).toEqual({ method: 'tool.specs', params: { role: 'global' } })
    expect(registered.map((r) => r.name)).toEqual(['task_dispatch'])

    const brokenHost: CoreCaller = {
      async call() {
        throw new CoreError('CORE_MISSING', 'binary not built', 500)
      },
    }
    const reg2: unknown[] = []
    const { ctx: ctx2 } = makeFakeHostCtx({ [TASK_MANAGER_SERVICE]: brokenHost })
    ;(ctx2 as Record<string, unknown>)['tools'] = { register: (d: unknown) => { reg2.push(d); return () => {} } }
    const stderr = await withCapturedStderr(async () => {
      await expect(applyTools(ctx2 as never, { role: 'general' })).resolves.toBeUndefined()
    })
    expect(stderr).toContain('task tools are unavailable')
    expect(toolsState.unavailable).toContain('binary not built')
    expect(reg2).toHaveLength(0)
  })

  it('restricts manager roles (project/global) to task tools (+ timeline for project) and leaves exec/general unrestricted', async () => {
    const makeHost = (names: string[]): CoreCaller => ({
      async call<T>(method: string): Promise<T> {
        if (method === 'tool.specs') {
          return names.map((name) => ({
            name,
            description: name,
            parameters: {},
            outputSchema: { type: 'object', additionalProperties: false, properties: { text: { type: 'string', required: true } } },
          })) as T
        }
        return { data: { text: 'ok' } } as T
      },
    })

    // Project manager: allows own task_* + timeline_*, denies/guards terminal/ego/mcp, skips run_code, reacts to tools/change.
    const globalTools = [
      { name: 'run_code' },
      { name: 'ask_user_question' },
      { name: 'terminal_open' },
      { name: 'terminal_send' },
      { name: 'ego_wait' },
      { name: 'mcp__cbm__search_code' },
      { name: 'timeline_tree' },
      { name: 'timeline_tasks' },
    ]
    const restrictCalls: Array<{ deny: string[]; disposed: boolean }> = []
    const guards: Array<(exec: { name: string }) => unknown> = []
    const listeners: Array<() => void> = []
    const { ctx: projCtx, effects: projEffects } = makeFakeHostCtx({ [TASK_MANAGER_SERVICE]: makeHost(['task_list', 'task_refactor', 'task_start']) })
    ;(projCtx as Record<string, unknown>)['on'] = (event: string, fn: () => void) => {
      if (event === 'tools/change') listeners.push(fn)
      return () => {}
    }
    ;(projCtx as Record<string, unknown>)['tools'] = {
      register: () => () => {},
      getAll: () => globalTools,
      restrict: (filter: { deny?: readonly string[] }) => {
        const rec = { deny: [...(filter.deny ?? [])], disposed: false }
        restrictCalls.push(rec)
        return () => { rec.disposed = true }
      },
      guard: (fn: (exec: { name: string }) => unknown) => {
        guards.push(fn)
        return () => {}
      },
    }
    await applyTools(projCtx as never, { role: 'project' })
    expect(restrictCalls).toHaveLength(1)
    expect(restrictCalls[0]!.deny).toContain('terminal_open')
    expect(restrictCalls[0]!.deny).toContain('terminal_send')
    expect(restrictCalls[0]!.deny).toContain('ego_wait')
    expect(restrictCalls[0]!.deny).toContain('mcp__cbm__search_code')
    expect(restrictCalls[0]!.deny).not.toContain('run_code')
    expect(restrictCalls[0]!.deny).not.toContain('timeline_tree')
    expect(restrictCalls[0]!.deny).not.toContain('task_refactor')
    expect(guards).toHaveLength(1)
    expect(guards[0]!({ name: 'task_refactor' })).toBeUndefined()
    expect(guards[0]!({ name: 'timeline_tree' })).toBeUndefined()
    // PTC 模式下管理会话只能经 run_code 调任务工具：run_code 本体必须放行（嵌套仍由同一 guard 检查）。
    expect(guards[0]!({ name: 'run_code' })).toBeUndefined()
    expect(guards[0]!({ name: 'ask_user_question' })).toBeUndefined()
    expect(restrictCalls[0]!.deny).not.toContain('ask_user_question')
    expect(guards[0]!({ name: 'terminal_open' })).toMatchObject({ reason: expect.stringContaining('已被禁用') })
    expect(guards[0]!({ name: 'ego_wait' })).toMatchObject({ reason: expect.stringContaining('已被禁用') })

    // Late-registered MCP tool triggers tools/change -> updated deny mask swaps cleanly.
    globalTools.push({ name: 'mcp__unity__manage_scene' })
    for (const fn of listeners) fn()
    expect(restrictCalls).toHaveLength(2)
    expect(restrictCalls[0]!.disposed).toBe(true)
    expect(restrictCalls[1]!.deny).toContain('mcp__unity__manage_scene')
    for (const eff of projEffects) eff.dispose()
    expect(restrictCalls[1]!.disposed).toBe(true)

    // Global manager: denies even timeline_tree, allows only global task_* tools.
    const globalRestricts: string[][] = []
    const globalGuards: Array<(exec: { name: string }) => unknown> = []
    const { ctx: globCtx } = makeFakeHostCtx({ [TASK_MANAGER_SERVICE]: makeHost(['task_dispatch', 'task_list']) })
    ;(globCtx as Record<string, unknown>)['tools'] = {
      register: () => () => {},
      getAll: () => [{ name: 'run_code' }, { name: 'ask_user_question' }, { name: 'timeline_tree' }, { name: 'terminal_open' }],
      restrict: (f: { deny?: readonly string[] }) => { globalRestricts.push([...(f.deny ?? [])]); return () => {} },
      guard: (fn: (exec: { name: string }) => unknown) => { globalGuards.push(fn); return () => {} },
    }
    await applyTools(globCtx as never, { role: 'global' })
    expect(globalRestricts[0]).toContain('timeline_tree')
    expect(globalRestricts[0]).toContain('terminal_open')
    expect(globalRestricts[0]).not.toContain('run_code')
    expect(globalGuards[0]!({ name: 'task_dispatch' })).toBeUndefined()
    expect(globalGuards[0]!({ name: 'run_code' })).toBeUndefined()
    expect(globalGuards[0]!({ name: 'ask_user_question' })).toBeUndefined()
    expect(globalRestricts[0]).not.toContain('ask_user_question')
    expect(globalGuards[0]!({ name: 'timeline_tree' })).toMatchObject({ reason: expect.stringContaining('已被禁用') })

    // Exec & general roles: no restrict or guard installed.
    for (const role of ['exec', 'general'] as const) {
      let restricted = 0
      let guarded = 0
      const { ctx: openCtx } = makeFakeHostCtx({ [TASK_MANAGER_SERVICE]: makeHost(['task_list']) })
      ;(openCtx as Record<string, unknown>)['tools'] = {
        register: () => () => {},
        getAll: () => [{ name: 'terminal_open' }],
        restrict: () => { restricted += 1; return () => {} },
        guard: () => { guarded += 1; return () => {} },
      }
      await applyTools(openCtx as never, { role })
      expect(restricted).toBe(0)
      expect(guarded).toBe(0)
    }
  })
})

// ---------------------------------------------------------------------------
// 4. index.ts — HTTP forwarding (512 KiB, Content-Type, 500/503) & reconcile
// ---------------------------------------------------------------------------
describe('HTTP forwarding & 60s reconcile timer', () => {
  it('MAX_BODY_BYTES is 512 KiB and RECONCILE_INTERVAL_MS is 60s', () => {
    expect(MAX_BODY_BYTES).toBe(512 * 1024)
    expect(RECONCILE_INTERVAL_MS).toBe(60_000)
  })

  it('forwards method, path, query, body, contentType, bodyTooLarge and passes through response headers', async () => {
    const calls: Array<{ method: string; params: Record<string, unknown> }> = []
    const core: CoreCaller = {
      async call<T>(method: string, params: Record<string, unknown>): Promise<T> {
        calls.push({ method, params })
        return {
          status: 201,
          headers: [['content-type', 'application/json; charset=utf-8'], ['x-custom', 'yes']],
          body: JSON.stringify({ id: 't1' }),
        } as T
      },
    }
    const handle = forwarder(core)
    const pair = makeHttpPair({
      method: 'POST',
      url: '/plugins/dsh-task-manager/tasks?project=demo',
      headers: { 'content-type': 'application/json; charset=utf-8' },
      body: JSON.stringify({ content: 'do it' }),
    })
    await handle(pair.req, pair.res)
    expect(calls[0]).toEqual({
      method: 'http.handle',
      params: {
        method: 'POST',
        path: '/plugins/dsh-task-manager/tasks',
        query: 'project=demo',
        body: JSON.stringify({ content: 'do it' }),
        contentType: 'application/json; charset=utf-8',
        bodyTooLarge: false,
      },
    })
    expect(pair.read()).toEqual({
      status: 201,
      headers: { 'cache-control': 'no-store', 'content-type': 'application/json; charset=utf-8', 'x-custom': 'yes' },
      body: JSON.stringify({ id: 't1' }),
    })
  })

  it('flags bodyTooLarge=true above 512 KiB and allows exact 512 KiB', async () => {
    const received: Array<Record<string, unknown>> = []
    const core: CoreCaller = {
      async call<T>(_m: string, params: Record<string, unknown>): Promise<T> {
        received.push(params)
        const tooLarge = Boolean(params['bodyTooLarge'])
        return {
          status: tooLarge ? 413 : 200,
          headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
          body: JSON.stringify({ ok: !tooLarge }),
        } as T
      },
    }
    const handle = forwarder(core)

    const exact = makeHttpPair({ method: 'POST', url: '/plugins/dsh-task-manager/tasks', body: Buffer.alloc(512 * 1024, 0x61) })
    await handle(exact.req, exact.res)
    expect(received[0]!['bodyTooLarge']).toBe(false)
    expect(String(received[0]!['body']).length).toBe(512 * 1024)
    expect(exact.read().status).toBe(200)

    const over = makeHttpPair({ method: 'POST', url: '/plugins/dsh-task-manager/tasks', body: Buffer.alloc(512 * 1024 + 1, 0x61) })
    await handle(over.req, over.res)
    expect(received[1]!['bodyTooLarge']).toBe(true)
    expect(received[1]!['body']).toBe('')
    expect(over.read().status).toBe(413)
  })

  it('sanitizes core errors into 503 (unavailable) and 500 (internal) without leaking details', async () => {
    const logged: string[] = []
    const unavailableCore: CoreCaller = {
      async call() {
        throw new CoreError('CORE_EXITED', 'secret /home/sx/internal/path crash dump', 500)
      },
    }
    const p503 = makeHttpPair()
    await forwarder(unavailableCore, (m) => logged.push(m))(p503.req, p503.res)
    expect(p503.read().status).toBe(503)
    expect(p503.read().headers['cache-control']).toBe('no-store')
    expect(p503.read().body).not.toContain('/home/sx')
    expect(JSON.parse(p503.read().body)).toEqual({ error: 'task manager core unavailable', code: 'CORE_UNAVAILABLE' })
    expect(logged[0]).toContain('/home/sx')

    const internalCore: CoreCaller = {
      async call() {
        throw new Error('SQLITE_CORRUPT at /var/secret/db')
      },
    }
    const p500 = makeHttpPair()
    await forwarder(internalCore, (m) => logged.push(m))(p500.req, p500.res)
    expect(p500.read().status).toBe(500)
    expect(p500.read().body).not.toContain('SQLITE_CORRUPT')
    expect(JSON.parse(p500.read().body)).toEqual({ error: 'task manager core failed', code: 'INTERNAL' })
  })

  it('apply mounts routes from http.routes ({ routes }), provides taskManager, and runs 60s POST /reconcile timer', async () => {
    const dir = await makeTempDir('tm-apply-')
    const logFile = join(dir, 'rpc.jsonl')
    const script = await writeFakeCore(dir, 'host-core.mjs', [
      'import { appendFileSync } from "node:fs";',
      'import { createInterface } from "node:readline";',
      'createInterface({ input: process.stdin }).on("line", (line) => {',
      '  const req = JSON.parse(line);',
      '  appendFileSync(' + JSON.stringify(logFile) + ', JSON.stringify(req) + "\\n");',
      '  if (req.method === "http.routes") {',
      '    console.log(JSON.stringify({ type: "res", id: req.id, result: { routes: ["/plugins/dsh-task-manager/state", "/plugins/dsh-task-manager/reconcile"] } }));',
      '    return;',
      '  }',
      '  if (req.method === "http.handle") {',
      '    console.log(JSON.stringify({ type: "res", id: req.id, result: { status: 200, headers: [["content-type", "application/json; charset=utf-8"]], body: "{}" } }));',
      '    return;',
      '  }',
      '  if (req.method === "resume.event") {',
      '    console.log(JSON.stringify({ type: "res", id: req.id, result: { decision: "kept" } }));',
      '    return;',
      '  }',
      '  console.log(JSON.stringify({ type: "res", id: req.id, result: { ok: true } }));',
      '});',
    ])
    const prevBin = process.env['DSH_TASK_MANAGER_CORE_BIN']
    process.env['DSH_TASK_MANAGER_CORE_BIN'] = script

    const registeredPaths: string[] = []
    const { ctx, provided } = makeFakeHostCtx({
      webServer: {
        register(route: { kind: 'exact'; path: string; handler: (req: IncomingMessage, res: ServerResponse) => Promise<void> }) {
          registeredPaths.push(route.path)
          return () => {}
        },
      },
    })

    const intervals: Array<{ fn: () => void; ms: number; unrefCalled: boolean; cleared: boolean }> = []
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval').mockImplementation(((fn: () => void, ms?: number) => {
      const entry = { fn, ms: ms ?? 0, unrefCalled: false, cleared: false }
      intervals.push(entry)
      return { unref() { entry.unrefCalled = true }, __entry: entry } as unknown as NodeJS.Timeout
    }) as unknown as typeof setInterval)
    const clearIntervalSpy = vi.spyOn(globalThis, 'clearInterval').mockImplementation(((handle: unknown) => {
      const entry = (handle as { __entry?: { cleared: boolean } } | undefined)?.__entry
      if (entry) entry.cleared = true
    }) as unknown as typeof clearInterval)

    try {
      await applyHost(ctx as never, { stateDir: dir, resumeEnabled: false })
      expect(provided.has(TASK_MANAGER_SERVICE)).toBe(true)
      await vi.waitFor(() => {
        expect(registeredPaths).toHaveLength(4)
        expect(intervals).toHaveLength(1)
      }, { timeout: 3000, interval: 10 })
      expect(registeredPaths).toEqual(expect.arrayContaining([
        '/plugins/dsh-task-manager/state',
        '/plugins/dsh-task-manager/reconcile',
        '/plugins/dsh-task-manager/attachments/upload',
        '/plugins/dsh-task-manager/attachment',
      ]))
      expect(intervals[0]!.ms).toBe(60_000)
      expect(intervals[0]!.unrefCalled).toBe(true)

      intervals[0]!.fn()
      ctx.emit('session/event', { id: 's-ev-1', header: { origin: 'user' } }, { type: 'turn/start', data: {} })
      ctx.emit('session/event', { id: 's-ev-1', header: { origin: 'user' } }, { type: 'turn/end', data: { reason: { kind: 'shutdown' } } })
      ctx.emit('session/event', { id: 's-ev-1', header: { origin: 'user' } }, { type: 'message/delta', data: {} })

      await new Promise((r) => setTimeout(r, 80))
      await ctx.disposeAll()
      expect(intervals[0]!.cleared).toBe(true)

      const frames = (await readFile(logFile, 'utf8')).trim().split('\n').map((l) => JSON.parse(l) as { method: string; params: Record<string, unknown> })
      const reconcileCall = frames.find((f) => f.method === 'http.handle' && f.params['path'] === '/plugins/dsh-task-manager/reconcile')
      expect(reconcileCall?.params['method']).toBe('POST')
      const resumeEvents = frames.filter((f) => f.method === 'resume.event')
      expect(resumeEvents.map((f) => f.params)).toEqual([
        { sessionId: 's-ev-1', origin: 'user', eventType: 'turn/start' },
        { sessionId: 's-ev-1', origin: 'user', eventType: 'turn/end', reason: { kind: 'shutdown' } },
      ])
    } finally {
      setIntervalSpy.mockRestore()
      clearIntervalSpy.mockRestore()
      if (prevBin === undefined) delete process.env['DSH_TASK_MANAGER_CORE_BIN']
      else process.env['DSH_TASK_MANAGER_CORE_BIN'] = prevBin
    }
  })
})

// ---------------------------------------------------------------------------
// 5. DSH interrupted-session resume hooks (scheduleSweep & appReady serial sweep)
// ---------------------------------------------------------------------------
describe('interrupted-session resume hooks', () => {
  it('defaults delay to 2000ms and non-empty resume prompt', () => {
    expect(DEFAULT_RESUME_DELAY_MS).toBe(2_000)
    expect(DEFAULT_RESUME_PROMPT.length).toBeGreaterThan(20)
  })

  it('scheduleSweep prefers appReady, falls back to loader, then immediate, and supports cancel', async () => {
    let readyCb: (() => void) | undefined
    let unsubCalled = false
    const { ctx: c1 } = makeFakeHostCtx({
      appReady: {
        onReady(cb: () => void) {
          readyCb = cb
          return () => { unsubCalled = true }
        },
      },
    })
    const start1 = vi.fn()
    const cancel1 = scheduleSweep(c1 as never, start1)
    expect(start1).not.toHaveBeenCalled()
    readyCb?.()
    expect(start1).toHaveBeenCalledTimes(1)
    cancel1()
    expect(unsubCalled).toBe(true)

    let resolveLoader!: () => void
    const loaderPromise = new Promise<void>((r) => { resolveLoader = r })
    const { ctx: c2 } = makeFakeHostCtx({ loader: { await: () => loaderPromise } })
    const start2 = vi.fn()
    const cancel2 = scheduleSweep(c2 as never, start2)
    cancel2()
    resolveLoader()
    await Promise.resolve()
    expect(start2).not.toHaveBeenCalled()

    const { ctx: c3 } = makeFakeHostCtx({})
    const start3 = vi.fn()
    scheduleSweep(c3 as never, start3)
    expect(start3).toHaveBeenCalledTimes(1)
  })

  it('appReady serial sweep drops retired rows, skips paused/blocked goals, skips running live agents, resumes idle live agents, and preserves writer-held rows', async () => {
    const timeline: string[] = []
    const dropped: string[] = []
    const sweepSelectInputs: unknown[] = []
    const followups: Array<{ id: string; msg: unknown }> = []

    const idleLiveAgent = { status: 'idle', followup: (msg: unknown) => { timeline.push('followup:s-idle'); followups.push({ id: 's-idle', msg }) } }
    const runningLiveAgent = { status: 'running', followup: (msg: unknown) => { followups.push({ id: 's-running', msg }) } }
    const pausedGoalAgent = { status: 'idle', followup: (msg: unknown) => { followups.push({ id: 's-paused', msg }) } }
    const coldAgent = { status: 'idle', followup: (msg: unknown) => { timeline.push('followup:s-cold'); followups.push({ id: 's-cold', msg }) } }

    const { ctx } = makeFakeHostCtx({
      sessionPersistence: {
        list: async () => [
          { header: { id: 's-retired', origin: 'subagent' } },
          { header: { id: 's-running', origin: 'user' } },
          { header: { id: 's-paused', origin: 'user' } },
          { header: { id: 's-held', origin: 'user' } },
          { header: { id: 's-idle', origin: 'user' } },
          { header: { id: 's-cold', origin: 'user' } },
          { header: { id: 's-broken', origin: 'user' } },
        ],
      },
      workspaceRegistry: { archivedSessionIds: ['s-retired'] },
      agents: {
        get: (id: string) => {
          if (id === 's-running') return runningLiveAgent
          if (id === 's-idle') return idleLiveAgent
          return undefined
        },
      },
      goals: {
        get: (agent: unknown) => (agent === pausedGoalAgent ? { phase: 'paused' } : undefined),
      },
      sessionController: {
        resolveAgent: async (id: string) => {
          timeline.push('resolve:' + id)
          if (id === 's-paused') return { agent: pausedGoalAgent }
          if (id === 's-held') return { error: Object.assign(new Error('writer lock held'), { code: 'WRITER_HELD' }) }
          if (id === 's-idle') return { agent: idleLiveAgent }
          if (id === 's-cold') return { agent: coldAgent }
          if (id === 's-broken') throw new Error('corrupt file')
          return {}
        },
      },
    })

    const core: CoreCaller = {
      async call<T>(method: string, params: Record<string, unknown>): Promise<T> {
        if (method === 'resume.sweep_select') {
          sweepSelectInputs.push(params)
          return {
            resume: ['s-running', 's-paused', 's-held', 's-idle', 's-cold', 's-broken'],
            drop: ['s-retired'],
            live: [],
          } as T
        }
        if (method === 'resume.drop') {
          const sid = String(params['sessionId'])
          dropped.push(sid)
          timeline.push('drop:' + sid)
          return { ok: true } as T
        }
        if (method === 'resume.check_live') {
          return { needsResume: params['status'] !== 'running' } as T
        }
        if (method === 'resume.check_goal') {
          return { blocks: params['phase'] === 'paused' || params['phase'] === 'blocked' } as T
        }
        if (method === 'resume.classify_error') {
          return { writerHeld: params['code'] === 'WRITER_HELD' } as T
        }
        throw new Error('unexpected method ' + method)
      },
    }

    const ac = new AbortController()
    await runResumeSweep(ctx as never, core, 15, 'continue please', ac.signal)

    expect(sweepSelectInputs[0]).toEqual({
      headers: [
        { id: 's-retired', origin: 'subagent' },
        { id: 's-running', origin: 'user' },
        { id: 's-paused', origin: 'user' },
        { id: 's-held', origin: 'user' },
        { id: 's-idle', origin: 'user' },
        { id: 's-cold', origin: 'user' },
        { id: 's-broken', origin: 'user' },
      ],
      archivedIds: ['s-retired'],
      liveAgents: [
        { id: 's-running', status: 'running' },
        { id: 's-idle', status: 'idle' },
      ],
    })

    expect(dropped).toEqual(['s-retired', 's-paused', 's-idle', 's-cold', 's-broken'])
    expect(dropped).not.toContain('s-running')
    expect(dropped).not.toContain('s-held')

    expect(followups.map((f) => f.id)).toEqual(['s-idle', 's-cold'])
    expect(followups[0]!.msg).toMatchObject({ role: 'user', content: [{ type: 'text', text: 'continue please' }] })
    expect(timeline.indexOf('drop:s-idle')).toBeLessThan(timeline.indexOf('followup:s-idle'))
    expect(timeline.indexOf('drop:s-cold')).toBeLessThan(timeline.indexOf('followup:s-cold'))
  })

  it('respects dispose abort mid-delay and mid-resolve without delivering after abort', async () => {
    const delivered: string[] = []
    const restored: Array<Record<string, unknown>> = []
    const ac = new AbortController()
    let releaseDrop!: () => void
    const dropHold = new Promise<void>((r) => { releaseDrop = r })

    const { ctx } = makeFakeHostCtx({
      sessionPersistence: {
        list: async () => [{ header: { id: 's-1' } }, { header: { id: 's-2' } }],
      },
      sessionController: {
        resolveAgent: async (id: string) => ({
          agent: { status: 'idle', followup: () => delivered.push(id) },
        }),
      },
    })

    const core: CoreCaller = {
      async call<T>(method: string, params: Record<string, unknown>): Promise<T> {
        if (method === 'resume.sweep_select') return { resume: ['s-1', 's-2'], drop: [], live: [] } as T
        if (method === 'resume.check_live') return { needsResume: true } as T
        if (method === 'resume.check_goal') return { blocks: false } as T
        if (method === 'resume.drop') {
          ac.abort()
          await dropHold
          return { ok: true } as T
        }
        if (method === 'resume.event') {
          restored.push(params)
          return { decision: 'kept' } as T
        }
        throw new Error('unexpected ' + method)
      },
    }

    const p = runResumeSweep(ctx as never, core, 5000, 'go', ac.signal)
    releaseDrop()
    await p

    expect(delivered).toEqual([])
    expect(restored).toEqual([{ sessionId: 's-1', eventType: 'turn/start' }])
  })

  it('preserves rows when sessionPersistence or sessionController is unavailable and aborts cleanly during inter-resume delay', async () => {
    const calls: string[] = []
    const core: CoreCaller = {
      async call<T>(method: string): Promise<T> {
        calls.push(method)
        return { resume: ['a', 'b'], drop: [], live: [] } as T
      },
    }
    const { ctx: noServices } = makeFakeHostCtx({})
    await runResumeSweep(noServices as never, core, 10, 'go', new AbortController().signal)
    expect(calls).toEqual([])

    const delivered: string[] = []
    const ac = new AbortController()
    const { ctx: delayCtx } = makeFakeHostCtx({
      sessionPersistence: { list: async () => [{ header: { id: 'a' } }, { header: { id: 'b' } }] },
      sessionController: {
        resolveAgent: async (id: string) => ({
          agent: {
            status: 'idle',
            followup: () => {
              delivered.push(id)
              // Abort right after first resume while sleeping before second.
              ac.abort()
            },
          },
        }),
      },
    })
    const delayCore: CoreCaller = {
      async call<T>(method: string): Promise<T> {
        if (method === 'resume.sweep_select') return { resume: ['a', 'b'], drop: [], live: [] } as T
        if (method === 'resume.check_live') return { needsResume: true } as T
        if (method === 'resume.check_goal') return { blocks: false } as T
        if (method === 'resume.drop') return { ok: true } as T
        throw new Error('unexpected ' + method)
      },
    }
    const t0 = Date.now()
    await runResumeSweep(delayCtx as never, delayCore, 10_000, 'go', ac.signal)
    expect(Date.now() - t0).toBeLessThan(1_000)
    expect(delivered).toEqual(['a'])
  })

  it('createTaskManagerProxy forwards calls directly to underlying CoreCaller', async () => {
    const spy = vi.fn(async () => ({ ok: true }))
    const proxy = createTaskManagerProxy({ call: spy as CoreCaller['call'] })
    await expect(proxy.call('engine.ping', {}, 1000)).resolves.toEqual({ ok: true })
    expect(spy).toHaveBeenCalledWith('engine.ping', {}, 1000)
  })
})
// ---------------------------------------------------------------------------
// 6. Additional edge cases (deferred webServer, tools lease, post-resolve live, writer-held throw)
// ---------------------------------------------------------------------------
describe('host boundary edge cases', () => {
  afterEach(() => {
    delete toolsState.unavailable
    delete toolsState.core
  })

  it('CoreClient handles unwired host_req, throwing host_req, and malformed stdout lines gracefully', async () => {
    const dir = await makeTempDir('tm-core-edge-')
    const script = await writeFakeCore(dir, 'edge.mjs', [
      'import { createInterface } from "node:readline";',
      'createInterface({ input: process.stdin }).on("line", (line) => {',
      '  const msg = JSON.parse(line);',
      '  if (msg.type === "req" && msg.method === "cb") {',
      '    console.log("not valid json line");',
      '    console.log(JSON.stringify({ type: "host_req", id: msg.id, method: "boom", params: {} }));',
      '  } else if (msg.type === "host_res") {',
      '    console.log(JSON.stringify({ type: "res", id: msg.id, result: { gotError: msg.error ?? null } }));',
      '  }',
      '});',
    ])
    const client = new CoreClient({ bin: script })
    try {
      const stderr = await withCapturedStderr(async () => {
        const unwired = await client.call<{ gotError: { code: string } }>('cb', {})
        expect(unwired.gotError.code).toBe('DELIVERY_UNAVAILABLE')
        client.onHostRequest(async () => { throw new HostError('CREATION_FAILED', 'no session id') })
        const thrown = await client.call<{ gotError: { code: string; message: string } }>('cb', {})
        expect(thrown.gotError).toEqual({ code: 'CREATION_FAILED', message: 'no session id' })
      })
      expect(stderr).toContain('ignoring malformed line')
    } finally {
      await client.dispose()
    }
  })

  it('tools-entry leases process-wide core when taskManager service is absent and releases it on dispose', async () => {
    const dir = await makeTempDir('tm-tools-lease-')
    const script = await writeFakeCore(dir, 'tools-core.mjs', [
      'import { createInterface } from "node:readline";',
      'createInterface({ input: process.stdin }).on("line", (line) => {',
      '  const req = JSON.parse(line);',
      '  if (req.method === "tool.specs") {',
      '    console.log(JSON.stringify({ type: "res", id: req.id, result: [{ name: "task_list", description: "list", parameters: {}, outputSchema: { type: "object", additionalProperties: false, properties: { text: { type: "string", required: true } } } }] }));',
      '    return;',
      '  }',
      '  console.log(JSON.stringify({ type: "res", id: req.id, result: { data: { text: "role=" + String(req.params.role) } } }));',
      '});',
    ])
    const prevBin = process.env['DSH_TASK_MANAGER_CORE_BIN']
    process.env['DSH_TASK_MANAGER_CORE_BIN'] = script
    try {
      const registered: Array<{ name: string; execute: (a: unknown, e: unknown) => Promise<unknown> }> = []
      const { ctx, effects } = makeFakeHostCtx({})
      ;(ctx as Record<string, unknown>)['tools'] = { register: (d: never) => { registered.push(d); return () => {} } }
      await applyTools(ctx as never, { stateDir: dir, role: 'project' })
      expect(toolsState.core).toBe('leased')
      expect(toolsState.unavailable).toBeUndefined()
      expect(effects[0]?.label).toBe('task-manager: core lease')
      expect(registered).toHaveLength(1)
      expect(await registered[0]!.execute({}, {})).toEqual({ text: 'role=project' })
      await ctx.disposeAll()
    } finally {
      if (prevBin === undefined) delete process.env['DSH_TASK_MANAGER_CORE_BIN']
      else process.env['DSH_TASK_MANAGER_CORE_BIN'] = prevBin
    }
  })

  it('forwarder passes array Content-Type, omits absent Content-Type, handles stream read errors (400), and maps CORE_TIMEOUT to 503', async () => {
    const seen: Array<Record<string, unknown>> = []
    const core: CoreCaller = {
      async call<T>(_m: string, params: Record<string, unknown>): Promise<T> {
        seen.push(params)
        return { status: 200, headers: [], body: '{}' } as T
      },
    }
    const handle = forwarder(core)

    const pArr = makeHttpPair({ method: 'PUT', url: '/plugins/dsh-task-manager/sidebar-done', headers: { 'content-type': ['application/json', 'text/plain'] }, body: '{}' })
    await handle(pArr.req, pArr.res)
    expect(seen[0]!['contentType']).toBe('application/json')

    const pNone = makeHttpPair({ method: 'GET', url: '/plugins/dsh-task-manager/state' })
    await handle(pNone.req, pNone.res)
    expect('contentType' in seen[1]!).toBe(false)

    const badReq = new Readable({ read() { this.destroy(new Error('socket reset')) } }) as unknown as IncomingMessage
    badReq.method = 'POST'
    badReq.url = '/plugins/dsh-task-manager/tasks'
    badReq.headers = {}
    const pErr = makeHttpPair()
    await handle(badReq, pErr.res)
    expect(pErr.read().status).toBe(400)
    expect(pErr.read().body).not.toContain('socket reset')
    expect(pErr.read().headers['cache-control']).toBe('no-store')

    const timeoutCore: CoreCaller = {
      async call() { throw new CoreError('CORE_TIMEOUT', 'timed out after 5000 ms', 504) },
    }
    const pTimeout = makeHttpPair()
    await forwarder(timeoutCore, () => {})(pTimeout.req, pTimeout.res)
    expect(pTimeout.read().status).toBe(503)
  })

  it('apply defers webServer route registration via ctx.inject and triggers appReady resume sweep end-to-end', async () => {
    const dir = await makeTempDir('tm-deferred-ws-')
    const script = await writeFakeCore(dir, 'full.mjs', [
      'import { createInterface } from "node:readline";',
      'createInterface({ input: process.stdin }).on("line", (line) => {',
      '  const req = JSON.parse(line);',
      '  if (req.method === "http.routes") { console.log(JSON.stringify({ type: "res", id: req.id, result: { routes: ["/plugins/dsh-task-manager/state"] } })); return; }',
      '  if (req.method === "resume.sweep_select") { console.log(JSON.stringify({ type: "res", id: req.id, result: { resume: ["s-auto"], drop: [], live: [] } })); return; }',
      '  if (req.method === "resume.check_live") { console.log(JSON.stringify({ type: "res", id: req.id, result: { needsResume: true } })); return; }',
      '  if (req.method === "resume.check_goal") { console.log(JSON.stringify({ type: "res", id: req.id, result: { blocks: false } })); return; }',
      '  console.log(JSON.stringify({ type: "res", id: req.id, result: { ok: true } }));',
      '});',
    ])
    const prevBin = process.env['DSH_TASK_MANAGER_CORE_BIN']
    process.env['DSH_TASK_MANAGER_CORE_BIN'] = script
    try {
      let fireReady!: () => void
      const resumed: string[] = []
      const { ctx } = makeFakeHostCtx({
        appReady: { onReady: (cb: () => void) => { fireReady = cb; return () => {} } },
        sessionPersistence: { list: async () => [{ header: { id: 's-auto', origin: 'user' } }] },
        sessionController: { resolveAgent: async (id: string) => ({ agent: { status: 'idle', followup: () => resumed.push(id) } }) },
      })
      await applyHost(ctx as never, { stateDir: dir, resumeDelayMs: 0 })
      const paths: string[] = []
      // Provide webServer AFTER applyHost -> ctx.inject registers routes once.
      ctx.provide('webServer', { register: (r: { path: string }) => { paths.push(r.path); return () => {} } })
      await vi.waitFor(() => { expect(paths).toHaveLength(3) }, { timeout: 3000, interval: 10 })
      expect(paths).toEqual(expect.arrayContaining([
        '/plugins/dsh-task-manager/state',
        '/plugins/dsh-task-manager/attachments/upload',
        '/plugins/dsh-task-manager/attachment',
      ]))
      fireReady()
      await new Promise((r) => setTimeout(r, 80))
      expect(resumed).toEqual(['s-auto'])
      await ctx.disposeAll()
    } finally {
      if (prevBin === undefined) delete process.env['DSH_TASK_MANAGER_CORE_BIN']
      else process.env['DSH_TASK_MANAGER_CORE_BIN'] = prevBin
    }
  })

  it('resume sweep handles post-resolve running agent, thrown writer-held error, throwing goals.get, and agents.list()', async () => {
    const dropped: string[] = []
    const delivered: string[] = []
    const seenLiveAgents: unknown[] = []
    const badGoalAgent = { status: 'idle', followup: () => delivered.push('s-badgoal') }
    const postRunningAgent = { status: 'running', followup: () => delivered.push('s-postrun') }

    const { ctx } = makeFakeHostCtx({
      sessionPersistence: {
        list: async () => [
          { header: { id: 's-postrun' } },
          { header: { id: 's-throwheld' } },
          { header: { id: 's-badgoal' } },
        ],
      },
      agents: {
        list: () => [{ id: 's-extra-live', status: 'running' }],
      },
      goals: {
        get: (agent: unknown) => {
          if (agent === badGoalAgent) throw new Error('goal store broken')
          return undefined
        },
      },
      sessionController: {
        resolveAgent: async (id: string) => {
          if (id === 's-postrun') return { agent: postRunningAgent }
          if (id === 's-throwheld') throw Object.assign(new Error('lock busy'), { code: 'WRITER_HELD' })
          if (id === 's-badgoal') return { agent: badGoalAgent }
          return {}
        },
      },
    })

    const core: CoreCaller = {
      async call<T>(method: string, params: Record<string, unknown>): Promise<T> {
        if (method === 'resume.sweep_select') {
          seenLiveAgents.push(params['liveAgents'])
          return { resume: ['s-postrun', 's-throwheld', 's-badgoal'], drop: [], live: [] } as T
        }
        if (method === 'resume.drop') {
          dropped.push(String(params['sessionId']))
          return { ok: true } as T
        }
        if (method === 'resume.check_live') return { needsResume: params['status'] !== 'running' } as T
        if (method === 'resume.classify_error') return { writerHeld: params['code'] === 'WRITER_HELD' } as T
        throw new Error('unexpected ' + method)
      },
    }

    await runResumeSweep(ctx as never, core, 0, 'resume', new AbortController().signal)
    expect(seenLiveAgents[0]).toEqual([{ id: 's-extra-live', status: 'running' }])
    expect(delivered).toEqual([])
    // Only s-badgoal dropped; s-postrun (running) and s-throwheld (writer-held throw) preserved.
    expect(dropped).toEqual(['s-badgoal'])
  })
})
