/**
 * Real Rust binary integration tests for dsh-task-manager v0.8.0.
 *
 * Skips cleanly via `describe.skipIf` when the Rust binary has not been built
 * yet (e.g. during parallel development). When the binary exists, verifies the
 * full frozen wire contract over real stdio NDJSON.
 */
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { CoreClient, resolveCoreBin } from '../src/core.ts'
import { registerTaskTools } from '../src/tools.ts'

const CORE_BIN = resolveCoreBin()

interface HttpResponse {
  status: number
  headers?: Array<[string, string]> | Record<string, string>
  body: string
}

function headerValue(headers: HttpResponse['headers'], name: string): string | undefined {
  const target = name.toLowerCase()
  if (Array.isArray(headers)) {
    return headers.find(([k]) => k.toLowerCase() === target)?.[1]
  }
  if (headers !== undefined) {
    for (const [k, v] of Object.entries(headers)) {
      if (k.toLowerCase() === target) return v
    }
  }
  return undefined
}

describe.skipIf(CORE_BIN === undefined)('Rust core v0.8.0 E2E (real binary over stdio)', () => {
  let client: CoreClient
  let stateDir: string

  beforeAll(async () => {
    stateDir = await mkdtemp(join('/tmp', 'task-manager-v08-int-'))
    client = new CoreClient({ bin: CORE_BIN, stateDir })
    // Stub the 8 frozen host callbacks.
    client.onHostRequest(async (method) => {
      switch (method) {
        case 'createSession':
          return { sessionId: 'sess-stub-1' }
        case 'deliverMessage':
          return { transport: 'live' }
        case 'probeSession':
          return { live: false, lastActivityMs: null }
        case 'listWorkspaces':
          return { workspaces: [{ path: stateDir, title: 'Integration' }] }
        case 'ensureWorkspaceSeat':
          return {}
        case 'listStoredSessions':
          return { sessions: [] }
        case 'listArchivedSessions':
          return { ids: [] }
        case 'getGoalPhase':
          return {}
        default:
          return {}
      }
    })
  })

  afterAll(async () => {
    await client.dispose()
    await rm(stateDir, { recursive: true, force: true })
  })

  it('engine.ping reports ok and version 0.8.0', async () => {
    const ping = await client.call<{ ok: boolean; version: string }>('engine.ping', {})
    expect(ping.ok).toBe(true)
    expect(ping.version).toBe('0.8.0')
  })

  it('tool.specs serves the 8 frozen tools filtered by role and compatible with defineTool', async () => {
    type Spec = { name: string; description: string; parameters: Record<string, unknown>; outputSchema: Record<string, unknown> }
    const general = await client.call<Spec[]>('tool.specs', { role: 'general' })
    expect(general.map((s) => s.name).sort()).toEqual([
      'task_acceptance_submit', 'task_create', 'task_dispatch', 'task_list', 'task_question', 'task_refactor', 'task_report', 'task_start',
    ])

    const globalSpecs = await client.call<Spec[]>('tool.specs', { role: 'global' })
    expect(globalSpecs.map((s) => s.name).sort()).toEqual(['task_dispatch', 'task_list', 'task_question'])

    const projectSpecs = await client.call<Spec[]>('tool.specs', { role: 'project' })
    expect(projectSpecs.map((s) => s.name).sort()).toEqual([
      'task_acceptance_submit', 'task_create', 'task_list', 'task_question', 'task_refactor', 'task_report', 'task_start',
    ])

    const execSpecs = await client.call<Spec[]>('tool.specs', { role: 'exec' })
    expect(execSpecs.map((s) => s.name).sort()).toEqual(['task_acceptance_submit', 'task_list', 'task_question', 'task_report'])

    const registered: Array<{ name: string }> = []
    await registerTaskTools(
      { register: (def) => { registered.push(def as { name: string }); return () => {} } },
      client,
      (factory) => { factory() },
      'general',
    )
    expect(registered.map((t) => t.name).sort()).toEqual(general.map((s) => s.name).sort())
  })

  it('http.routes exposes the 15 routes under /plugins/dsh-task-manager', async () => {
    const res = await client.call<{ routes: string[] }>('http.routes', {})
    expect([...res.routes].sort()).toEqual([
      '/plugins/dsh-task-manager/answer',
      '/plugins/dsh-task-manager/context',
      '/plugins/dsh-task-manager/dispatch',
      '/plugins/dsh-task-manager/graph/action',
      '/plugins/dsh-task-manager/guide/launch',
      '/plugins/dsh-task-manager/reconcile',
      '/plugins/dsh-task-manager/resume-paused',
      '/plugins/dsh-task-manager/retry-failed',
      '/plugins/dsh-task-manager/routing',
      '/plugins/dsh-task-manager/sidebar-done',
      '/plugins/dsh-task-manager/start',
      '/plugins/dsh-task-manager/state',
      '/plugins/dsh-task-manager/status',
      '/plugins/dsh-task-manager/tasks',
      '/plugins/dsh-task-manager/trigger',
    ])
  })

  it('HTTP task lifecycle: POST /tasks -> GET /state -> POST /status(done/acknowledge/delete)', async () => {
    const created = await client.call<HttpResponse>('http.handle', {
      method: 'POST',
      path: '/plugins/dsh-task-manager/tasks',
      query: '',
      contentType: 'application/json',
      bodyTooLarge: false,
      body: JSON.stringify({ title: 'E2E Task', content: 'Verify v0.8', project: stateDir, runMode: 'cwd' }),
    })
    expect(created.status).toBe(201)
    expect(headerValue(created.headers, 'cache-control')).toBe('no-store')
    const task = JSON.parse(created.body) as { id: string; status: string; acknowledged: boolean }
    expect(task.status).toBe('queued')
    expect(task.acknowledged).toBe(false)

    const state = await client.call<HttpResponse>('http.handle', {
      method: 'GET', path: '/plugins/dsh-task-manager/state', query: '', body: '', bodyTooLarge: false,
    })
    expect(state.status).toBe(200)
    const snap = JSON.parse(state.body) as { tasks: Array<{ id: string }>; projects: unknown[]; console: { projects: Record<string, unknown> } }
    expect(snap.tasks.some((t) => t.id === task.id)).toBe(true)
    expect(Array.isArray(snap.projects)).toBe(true)

    const done = await client.call<HttpResponse>('http.handle', {
      method: 'POST', path: '/plugins/dsh-task-manager/status', query: '', contentType: 'application/json', bodyTooLarge: false,
      body: JSON.stringify({ taskId: task.id, action: 'done' }),
    })
    expect(done.status).toBe(200)
    expect(JSON.parse(done.body)).toMatchObject({ ok: true, task: { id: task.id, status: 'done' } })

    const ack = await client.call<HttpResponse>('http.handle', {
      method: 'POST', path: '/plugins/dsh-task-manager/status', query: '', contentType: 'application/json', bodyTooLarge: false,
      body: JSON.stringify({ taskId: task.id, action: 'acknowledge' }),
    })
    expect(ack.status).toBe(200)
    expect(JSON.parse(ack.body)).toMatchObject({ ok: true, task: { id: task.id, acknowledged: true } })

    const del = await client.call<HttpResponse>('http.handle', {
      method: 'POST', path: '/plugins/dsh-task-manager/status', query: '', contentType: 'application/json', bodyTooLarge: false,
      body: JSON.stringify({ taskId: task.id, action: 'delete' }),
    })
    expect(del.status).toBe(200)
    expect(JSON.parse(del.body)).toMatchObject({ ok: true, deletedId: task.id })
  })

  it('HTTP guards enforce 405+Allow, 413 bodyTooLarge, 415 Content-Type, 400 bad JSON, and sidebar-done round-trip', async () => {
    const getRec = await client.call<HttpResponse>('http.handle', {
      method: 'GET', path: '/plugins/dsh-task-manager/reconcile', query: '', body: '', bodyTooLarge: false,
    })
    expect(getRec.status).toBe(405)
    expect(headerValue(getRec.headers, 'allow')).toBeTruthy()

    const postRec = await client.call<HttpResponse>('http.handle', {
      method: 'POST', path: '/plugins/dsh-task-manager/reconcile', query: '', contentType: 'application/json', body: '{}', bodyTooLarge: false,
    })
    expect(postRec.status).toBe(200)

    const tooBig = await client.call<HttpResponse>('http.handle', {
      method: 'POST', path: '/plugins/dsh-task-manager/tasks', query: '', contentType: 'application/json', body: '', bodyTooLarge: true,
    })
    expect(tooBig.status).toBe(413)

    const badCt = await client.call<HttpResponse>('http.handle', {
      method: 'POST', path: '/plugins/dsh-task-manager/tasks', query: '', contentType: 'text/plain', body: '{}', bodyTooLarge: false,
    })
    expect(badCt.status).toBe(415)

    const badJson = await client.call<HttpResponse>('http.handle', {
      method: 'POST', path: '/plugins/dsh-task-manager/tasks', query: '', contentType: 'application/json', body: 'not-json', bodyTooLarge: false,
    })
    expect(badJson.status).toBe(400)

    const putDone = await client.call<HttpResponse>('http.handle', {
      method: 'PUT', path: '/plugins/dsh-task-manager/sidebar-done', query: '', contentType: 'application/json', bodyTooLarge: false,
      body: JSON.stringify({ shown: ['s1', 's2'], unread: ['s2'] }),
    })
    expect(putDone.status).toBe(200)
    const getDone = await client.call<HttpResponse>('http.handle', {
      method: 'GET', path: '/plugins/dsh-task-manager/sidebar-done', query: '', body: '', bodyTooLarge: false,
    })
    expect(getDone.status).toBe(200)
    expect(JSON.parse(getDone.body)).toEqual({ shown: ['s1', 's2'], unread: ['s2'] })
  })

  it('resume.* RPCs track active turns including subagents, select sweeps, check live/goal/error, and drop rows', async () => {
    const subKept = await client.call<{ decision: string }>('resume.event', {
      sessionId: 'sess-sub', origin: 'subagent', eventType: 'turn/start',
    })
    expect(subKept.decision).toBe('kept')
    const subStopped = await client.call<{ decision: string }>('resume.event', {
      sessionId: 'sess-sub', origin: 'subagent', eventType: 'turn/end',
      reason: { kind: 'aborted', reason: { kind: 'user' } },
    })
    expect(subStopped.decision).toBe('dropped')
    const subRestart = await client.call<{ decision: string }>('resume.event', {
      sessionId: 'sess-sub', origin: 'subagent', eventType: 'turn/start',
    })
    expect(subRestart.decision).toBe('kept')

    const kept = await client.call<{ decision: string }>('resume.event', {
      sessionId: 'sess-r1', eventType: 'turn/start',
    })
    expect(kept.decision).toBe('kept')

    const selected = await client.call<{ resume: string[]; drop: string[]; live: string[] }>('resume.sweep_select', {
      headers: [
        { id: 'sess-r1' },
        { id: 'sess-sub', origin: 'subagent', parentSession: 'sess-r1' },
      ],
      archivedIds: [],
      liveAgents: [],
    })
    expect(selected.resume).toEqual(['sess-r1', 'sess-sub'])

    expect(await client.call<{ needsResume: boolean }>('resume.check_live', { status: 'running' })).toEqual({ needsResume: false })
    expect(await client.call<{ needsResume: boolean }>('resume.check_live', { status: 'idle' })).toEqual({ needsResume: true })
    expect(await client.call<{ blocks: boolean }>('resume.check_goal', { phase: 'paused' })).toEqual({ blocks: true })
    expect(await client.call<{ blocks: boolean }>('resume.check_goal', {})).toEqual({ blocks: false })
    expect(await client.call<{ writerHeld: boolean }>('resume.classify_error', { message: 'ordinary failure' })).toEqual({ writerHeld: false })
    expect(await client.call<{ ok: boolean }>('resume.drop', { sessionId: 'sess-r1' })).toEqual({ ok: true })
  })
})
