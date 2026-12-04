/**
 * Integration test: drive the REAL Rust core over stdio.
 *
 * Skipped when the release binary is absent (a checkout without `cargo build`).
 * This is the test that would have caught the delete-route payload drift: it
 * asserts the bytes the GUI actually receives, not just internal state.
 */
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'

/** Scratch dir: /tmp (tmpfs) keeps test data off the near-full storage mount. */
const SCRATCH = '/tmp'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { CoreClient, resolveCoreBin } from '../src/core.ts'

const bin = resolveCoreBin();
const suite = bin === undefined ? describe.skip : describe;

interface HttpResponse {
  status: number;
  contentType: string;
  body: string;
  headers: Array<[string, string]>;
}

suite('Rust 核心集成（真实二进制 + 真实 stdio）', () => {
  let client: CoreClient;
  let stateDir: string;

  beforeAll(async () => {
    stateDir = await mkdtemp(join(SCRATCH, 'task-manager-core-int-'));
    client = new CoreClient({ bin, stateDir });
    // Minimal host stubs: every SDK callback answers with a safe default.
    client.onHostRequest(async (method) => {
      switch (method) {
        case 'createSession':
          return { sessionId: 'session-host-stub' };
        case 'deliverMessage':
          return { transport: 'live' };
        case 'probeSession':
          return { live: false, lastActivityMs: null };
        case 'listModelCatalog':
          return { models: [] };
        case 'listWorkspaces':
          return { workspaces: [] };
        case 'listSessions':
          return { sessions: [] };
        case 'getSessionCwd':
          return { cwd: stateDir };
        case 'readManagedSnapshot':
          return { snapshot: null };
        case 'readSessionEvents':
          return { events: [] };
        case 'subagentStart':
          return { sessionId: 'session-captain-stub' };
        case 'hasLiveAgent':
          return { live: false };
        default:
          return {};
      }
    });
  });

  afterAll(async () => {
    await client.dispose();
    await rm(stateDir, { recursive: true, force: true });
  });

  it('i1 engine.ping 报出真实状态目录与版本', async () => {
    const ping = await client.call<{ ok: boolean; stateDir: string; version: string }>('engine.ping', {});
    expect(ping.ok).toBe(true);
    expect(ping.stateDir).toBe(stateDir);
    expect(ping.version).toMatch(/^\d+\.\d+\.\d+$/);
  });

  it('i2 tool.specs 恰好 14 个且参数是参数表（不是 JSON Schema）', async () => {
    const specs = await client.call<Array<{ name: string; role: string; parameters: Record<string, unknown>; outputSchema: Record<string, unknown> }>>('tool.specs', {});
    expect(specs).toHaveLength(14);
    expect(new Set(specs.map((spec) => spec.name)).size).toBe(14);
    expect(specs.filter((spec) => spec.role === 'management')).toHaveLength(11);
    expect(specs.filter((spec) => spec.role === 'exec')).toHaveLength(3);
    for (const spec of specs) {
      // parameters is the per-property table defineTool consumes; the output is a sealed object schema.
      expect(spec.parameters['type']).toBeUndefined();
      expect(spec.outputSchema['type']).toBe('object');
      expect(spec.outputSchema['additionalProperties']).toBe(false);
    }
  });

  it('i3 http.routes 播出的路径与 http_router 的 18 条一致', async () => {
    const routes = await client.call<string[]>('http.routes', {});
    expect(routes).toHaveLength(18);
    for (const route of routes) expect(route.startsWith('/plugins/dsh-task-manager/')).toBe(true);
  });

  it('i4 create → state → set-status → delete 的响应体与 GUI 契约一致', async () => {
    const created = await client.call<HttpResponse>('http.handle', {
      method: 'POST',
      path: '/plugins/dsh-task-manager/create',
      query: '',
      body: JSON.stringify({ title: '集成单', content: '链路', runMode: 'cwd', directory: stateDir }),
    });
    expect(created.status).toBe(200);
    const task = JSON.parse(created.body) as { id: string; status: string; dispatchRound: number; needsFinalReview: boolean };
    expect(task.status).toBe('not-started');
    expect(task.dispatchRound).toBe(0);
    expect(task.needsFinalReview).toBe(false);

    const state = await client.call<HttpResponse>('http.handle', { method: 'GET', path: '/plugins/dsh-task-manager/state', query: '', body: '' });
    const listed = JSON.parse(state.body) as { tasks: Array<{ id: string }>; projects: unknown[] };
    expect(listed.tasks.some((item) => item.id === task.id)).toBe(true);
    expect(Array.isArray(listed.projects)).toBe(true);

    const closed = await client.call<HttpResponse>('http.handle', {
      method: 'POST',
      path: '/plugins/dsh-task-manager/set-status',
      query: '',
      body: JSON.stringify({ id: task.id, status: 'done' }),
    });
    expect(JSON.parse(closed.body)).toMatchObject({ status: 'done' });

    const removed = await client.call<HttpResponse>('http.handle', {
      method: 'POST',
      path: '/plugins/dsh-task-manager/delete',
      query: '',
      body: JSON.stringify({ id: task.id }),
    });
    // The GUI's tm-e2e asserts exactly this field name.
    expect(JSON.parse(removed.body)).toEqual({ taskId: task.id });
  });

  it('i5 读路由永不写：GET /reconcile 是 405，POST 才是 200', async () => {
    const got = await client.call<HttpResponse>('http.handle', { method: 'GET', path: '/plugins/dsh-task-manager/reconcile', query: '', body: '' });
    expect(got.status).toBe(405);
    expect(JSON.parse(got.body)).toMatchObject({ code: 'METHOD_NOT_ALLOWED' });
    const posted = await client.call<HttpResponse>('http.handle', { method: 'POST', path: '/plugins/dsh-task-manager/reconcile', query: '', body: '' });
    expect(posted.status).toBe(200);
  });

  it('i6 错误码映射到 HTTP 状态，且响应体带 code', async () => {
    const missing = await client.call<HttpResponse>('http.handle', {
      method: 'POST',
      path: '/plugins/dsh-task-manager/set-status',
      query: '',
      body: JSON.stringify({ id: 'no-such-task', status: 'done' }),
    });
    expect(missing.status).toBe(404);
    expect(JSON.parse(missing.body)).toMatchObject({ code: 'TASK_NOT_FOUND' });

    const badBody = await client.call<HttpResponse>('http.handle', {
      method: 'POST',
      path: '/plugins/dsh-task-manager/create',
      query: '',
      body: 'not json'
    });
    expect(badBody.status).toBe(400);
    expect(JSON.parse(badBody.body)).toMatchObject({ code: 'INVALID_INPUT' });
  });

  it('i7 tool.call 与 http.handle 命中同一份数据（进程内一致性）', async () => {
    const created = await client.call<HttpResponse>('http.handle', {
      method: 'POST',
      path: '/plugins/dsh-task-manager/create',
      query: '',
      body: JSON.stringify({ title: 'tool-vs-http', content: '一致性', runMode: 'cwd', directory: stateDir }),
    });
    const id = (JSON.parse(created.body) as { id: string }).id;
    const listed = await client.call<{ data: { total: number; tasks: Array<{ id: string }> }; text: string }>('tool.call', { name: 'task_list', args: {} });
    expect(listed.data.tasks.some((item) => item.id === id)).toBe(true);
    expect(listed.text).toContain('共');
    await client.call('http.handle', { method: 'POST', path: '/plugins/dsh-task-manager/delete', query: '', body: JSON.stringify({ id }) });
  });

  it('i8 核心播出的 14 个 spec 全部能过 defineTool（参数表与输出 schema 都合规）', async () => {
    const specs = await client.call<Array<{ name: string; description: string; parameters: Record<string, unknown>; outputSchema: Record<string, unknown> }>>('tool.specs', {});
    // This is the check that matters: the Rust core authors these shapes, and a
    // single unsupported construct would make the whole tools row fail to mount.
    for (const spec of specs) {
      expect(() =>
        defineTool({
          name: spec.name,
          description: spec.description,
          parameters: spec.parameters as never,
          output: { schema: spec.outputSchema as never, render: () => [] },
          execute: async () => ({}),
        } as never),
      ).not.toThrow();
    }
  });
});
