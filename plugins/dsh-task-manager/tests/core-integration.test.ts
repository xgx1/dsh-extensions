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

  it('http.routes exposes the 33 v3 routes under /plugins/dsh-task-manager', async () => {
    const res = await client.call<{ routes: string[] }>('http.routes', {})
    expect([...res.routes].sort()).toEqual([
      '/plugins/dsh-task-manager/acceptance/batch',
      '/plugins/dsh-task-manager/alerts',
      '/plugins/dsh-task-manager/alerts/ack',
      '/plugins/dsh-task-manager/alerts/ack-all',
      '/plugins/dsh-task-manager/alerts/config',
      '/plugins/dsh-task-manager/alerts/snooze',
      '/plugins/dsh-task-manager/alerts/wait-on',
      '/plugins/dsh-task-manager/answer',
      '/plugins/dsh-task-manager/context',
      '/plugins/dsh-task-manager/decisions',
      '/plugins/dsh-task-manager/device-status',
      '/plugins/dsh-task-manager/dispatch',
      '/plugins/dsh-task-manager/evidence',
      '/plugins/dsh-task-manager/graph/action',
      '/plugins/dsh-task-manager/guide/launch',
      '/plugins/dsh-task-manager/mode',
      '/plugins/dsh-task-manager/owner/rollover',
      '/plugins/dsh-task-manager/reconcile',
      '/plugins/dsh-task-manager/requirements',
      '/plugins/dsh-task-manager/resume-paused',
      '/plugins/dsh-task-manager/retry-failed',
      '/plugins/dsh-task-manager/routing',
      '/plugins/dsh-task-manager/self-check',
      '/plugins/dsh-task-manager/sidebar-done',
      '/plugins/dsh-task-manager/start',
      '/plugins/dsh-task-manager/state',
      '/plugins/dsh-task-manager/status',
      '/plugins/dsh-task-manager/structure-review',
      '/plugins/dsh-task-manager/stuck-notify',
      '/plugins/dsh-task-manager/tasks',
      '/plugins/dsh-task-manager/trigger',
      '/plugins/dsh-task-manager/worktree/merge',
      '/plugins/dsh-task-manager/worktree/merge-preview',
    ])
  })

  it('v3 /mode cycles atomically and /decisions creates & resolves pending decisions over stdio', async () => {
    const m0 = await client.call<HttpResponse>('http.handle', {
      method: 'GET', path: '/plugins/dsh-task-manager/mode', query: '', body: '', bodyTooLarge: false,
    })
    expect(m0.status).toBe(200)
    expect(JSON.parse(m0.body).mode).toBe('auto_by_time')

    const m1 = await client.call<HttpResponse>('http.handle', {
      method: 'POST', path: '/plugins/dsh-task-manager/mode', query: '', contentType: 'application/json',
      body: JSON.stringify({ action: 'cycle' }), bodyTooLarge: false,
    })
    expect(m1.status).toBe(200)
    expect(JSON.parse(m1.body).mode).toBe('locked_manual')

    const created = await client.call<HttpResponse>('http.handle', {
      method: 'POST', path: '/plugins/dsh-task-manager/decisions', query: '', contentType: 'application/json',
      body: JSON.stringify({
        action: 'create', project: stateDir, taskId: 'tk-1',
        question: 'Use strict mode?', purpose: 'Type safety', recommendedDefault: 'yes',
      }),
      bodyTooLarge: false,
    })
    expect(created.status).toBe(201)
    const pd = JSON.parse(created.body)
    expect(pd.status).toBe('pending')

    const resolved = await client.call<HttpResponse>('http.handle', {
      method: 'POST', path: '/plugins/dsh-task-manager/decisions', query: '', contentType: 'application/json',
      body: JSON.stringify({ items: [{ id: pd.id, confirmDefault: true }] }),
      bodyTooLarge: false,
    })
    expect(resolved.status).toBe(200)
    expect(JSON.parse(resolved.body).resolved[0].status).toBe('confirmed')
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
    // Order follows millisecond-granularity `started_at` (covered by resume.rs unit tests); assert membership rather than a timing-dependent order.
    expect([...selected.resume].sort()).toEqual(['sess-r1', 'sess-sub'])

    expect(await client.call<{ needsResume: boolean }>('resume.check_live', { status: 'running' })).toEqual({ needsResume: false })
    expect(await client.call<{ needsResume: boolean }>('resume.check_live', { status: 'idle' })).toEqual({ needsResume: true })
    expect(await client.call<{ blocks: boolean }>('resume.check_goal', { phase: 'paused' })).toEqual({ blocks: true })
    expect(await client.call<{ blocks: boolean }>('resume.check_goal', {})).toEqual({ blocks: false })
    expect(await client.call<{ writerHeld: boolean }>('resume.classify_error', { message: 'ordinary failure' })).toEqual({ writerHeld: false })
    expect(await client.call<{ ok: boolean }>('resume.drop', { sessionId: 'sess-r1' })).toEqual({ ok: true })
  })

  it('task attachments persist through POST /tasks and resolve via task.attachment_ref', async () => {
    const imageId = `sha256:${'a'.repeat(64)}`
    const fileId = `sha256:${'b'.repeat(64)}`
    const attachmentBody = {
      title: 'Attachment E2E',
      content: 'Carry image and clip',
      project: stateDir,
      runMode: 'cwd',
      attachments: [
        { kind: 'image', attachment: { attachmentId: imageId, mediaType: 'image/png', bytes: 120, width: 4, height: 4, name: 'shot.png' }, addedAt: 11 },
        { kind: 'file', attachment: { attachmentId: fileId, name: 'clip.mp4', bytes: 600 * 1024 }, addedAt: 22 },
        { kind: 'file', attachment: { attachmentId: fileId, name: 'clip.mp4', bytes: 600 * 1024 }, addedAt: 33 },
      ],
    }
    const created = await client.call<HttpResponse>('http.handle', {
      method: 'POST', path: '/plugins/dsh-task-manager/tasks', query: '', contentType: 'application/json', bodyTooLarge: false,
      body: JSON.stringify(attachmentBody),
    })
    expect(created.status).toBe(201)
    const task = JSON.parse(created.body) as { id: string; attachments: Array<{ kind: string; attachment: { attachmentId: string } }> }
    expect(task.attachments.map((a) => a.attachment.attachmentId)).toEqual([imageId, fileId])

    const found = await client.call<{ attachment: { kind: string; attachment: { attachmentId: string; name?: string; mediaType?: string } } | null }>(
      'task.attachment_ref', { taskId: task.id, attachmentId: imageId },
    )
    expect(found.attachment?.kind).toBe('image')
    expect(found.attachment?.attachment.attachmentId).toBe(imageId)
    expect(found.attachment?.attachment.mediaType).toBe('image/png')

    const viaAlias = await client.call<{ attachment: { kind: string } | null }>('task.attachment_ref', { taskId: task.id, id: fileId })
    expect(viaAlias.attachment?.kind).toBe('file')
    const missing = await client.call<{ attachment: unknown }>('task.attachment_ref', { taskId: task.id, attachmentId: `sha256:${'c'.repeat(64)}` })
    expect(missing.attachment).toBeNull()

    const badBody = { ...attachmentBody, attachments: [{ kind: 'file', attachment: { attachmentId: 'bad', name: 'x.bin', bytes: 1 } }] }
    const rejected = await client.call<HttpResponse>('http.handle', {
      method: 'POST', path: '/plugins/dsh-task-manager/tasks', query: '', contentType: 'application/json', bodyTooLarge: false,
      body: JSON.stringify(badBody),
    })
    expect(rejected.status).toBe(400)
    expect(JSON.parse(rejected.body)).toMatchObject({ code: 'INVALID_INPUT' })
  })
})
