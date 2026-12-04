/**
 * dsh-task-manager — tool registration wiring (the host-bundle boundary, ADR-0004).
 *
 * The definitions come from the core, so these tests pin the GLUE only: what we
 * hand `defineTool`, how a call is forwarded, and which names a captain may hold.
 */
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { validateJsonSchemaValue } from '@deepseek-ai/dsh-tools'
import { CoreClient, resolveCoreBin } from '../src/core.ts'
import { registerTaskTools } from '../src/tools.ts'

interface Captured {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  output: { schema: Record<string, unknown>; render: (args: unknown, value: unknown) => Array<{ type: string; text: string }> };
  execute: (args: unknown, exec: unknown) => Promise<unknown>;
}

/** Minimal fake core: records calls, answers specs and tool calls. */
function fakeCore(specs: Array<Record<string, unknown>>): {
  calls: Array<{ method: string; params: Record<string, unknown> }>;
  call: (method: string, params: Record<string, unknown>) => Promise<unknown>;
} {
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  return {
    calls,
    async call(method, params) {
      calls.push({ method, params });
      if (method === 'tool.specs') return specs;
      if (method === 'tool.call') {
        const text = `ran ${String(params['name'])}`;
        return { data: { echoed: params['name'], text }, text };
      }
      throw new Error(`unexpected method ${method}`);
    },
  };
}

/** One spec shaped exactly as the Rust core serves it. */
function spec(name: string, role: 'management' | 'exec' = 'management', parameters: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    name,
    description: `${name} description`,
    parameters,
    // The harness value-schema DSL takes requiredness PER PROPERTY; a root
    // `required: [...]` array is rejected outright by defineTool.
    outputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        ok: { type: 'boolean', required: true },
        text: { type: 'string', required: true },
      },
    },
    role,
  };
}

describe('task 工具注册（唯一注册点，ADR-0004）', () => {
  it('t1 把核心播出的每条 spec 都注册，且每条进一个独立 effect', async () => {
    const core = fakeCore([spec('task_alpha'), spec('task_beta', 'exec')]);
    const registered: Captured[] = [];
    const disposers: string[] = [];
    const disposed: string[] = [];
    const effects: string[] = [];
    const registrar = {
      register(definition: unknown) {
        registered.push(definition as Captured);
        const id = `d${registered.length}`;
        disposers.push(id);
        return () => { disposed.push(id); };
      },
    };
    await registerTaskTools(registrar, core as never, (factory, label) => {
      effects.push(label ?? '');
      factory();
    });
    expect(registered.map((entry) => entry.name)).toEqual(['task_alpha', 'task_beta']);
    expect(effects).toEqual(['task-manager: task_alpha tool', 'task-manager: task_beta tool']);
    expect(registered[0]?.output.schema['additionalProperties']).toBe(false);

    expect(disposers).toHaveLength(2);
    expect(disposed).toEqual([]);
  });

  it('t2 render 只把核心给的 text 交给模型，不重排不加工', async () => {
    const core = fakeCore([spec('task_text')]);
    const registered: Captured[] = [];
    await registerTaskTools({ register: (d) => { registered.push(d as Captured); return () => undefined; } }, core as never, (factory) => { factory(); });
    const blocks = registered[0]?.output.render({}, { ok: true, text: '  共 2 个任务  ' });
    expect(blocks).toEqual([{ type: 'text', text: '  共 2 个任务  ' }]);
  });

  it('t3 execute 转发 callerSessionId（身份校验线的输入）并透传核心规范 data（含 text），缺省时不伪造', async () => {
    const core = fakeCore([spec('task_report', 'exec')]);
    const registered: Captured[] = [];
    await registerTaskTools({ register: (d) => { registered.push(d as Captured); return () => undefined; } }, core as never, (factory) => { factory(); });
    const tool = registered[0] as Captured;

    const out = await tool.execute({ taskId: 't-1' }, { agent: { id: 'session-captain' } });
    expect(out).toEqual({ echoed: 'task_report', text: 'ran task_report' });
    const forwarded = core.calls.find((entry) => entry.method === 'tool.call');
    expect(forwarded?.params).toEqual({ name: 'task_report', args: { taskId: 't-1' }, callerSessionId: 'session-captain' });

    await tool.execute({ taskId: 't-2' }, undefined);
    const second = core.calls.filter((entry) => entry.method === 'tool.call')[1];
    expect(second?.params).toEqual({ name: 'task_report', args: { taskId: 't-2' } });
  });

  it('t4 注册表在转发前就把非对象参数挡掉，核心只会收到对象', async () => {
    const core = fakeCore([spec('task_list')]);
    const registered: Captured[] = [];
    await registerTaskTools({ register: (d) => { registered.push(d as Captured); return () => undefined; } }, core as never, (factory) => { factory(); });
    const tool = registered[0] as Captured;
    // defineTool validates against the parameter table before calling us, so an
    // undefined argument set never turns into a core round trip at all.
    await expect(tool.execute(undefined, {})).rejects.toThrow('must be an object');
    expect(core.calls.filter((entry) => entry.method === 'tool.call')).toHaveLength(0);
  });

  it('t5 specs 拉取失败时注册一个都不做（不留半套工具面）', async () => {
    const registered: Captured[] = [];
    const core = { calls: [], async call() { throw new Error('core exploded'); } };
    await expect(
      registerTaskTools({ register: (d) => { registered.push(d as Captured); return () => undefined; } }, core as never, (factory) => { factory(); }),
    ).rejects.toThrow('core exploded');
    expect(registered).toHaveLength(0);
  });
});

const realBin = resolveCoreBin();
const e2eSuite = realBin === undefined ? describe.skip : describe;

e2eSuite('队长工具面（ADR-0003：由 Rust tool.specs 的 role 单一定义）', () => {
  it('d1 核心播出的 14 个工具按 role 严格切分为 11 个 management 与 3 个 exec，且每个 outputSchema 自带必填 text', async () => {
    const tmp = await mkdtemp(join('/tmp', 'task-manager-roles-'));
    e2eScratch.push(tmp);
    const client = new CoreClient({ bin: realBin, stateDir: join(tmp, 'state') });
    try {
      const specs = await client.call<Array<{ name: string; role: string; outputSchema: { properties?: Record<string, { type?: string; required?: boolean }> } }>>('tool.specs', {});
      expect(specs).toHaveLength(14);
      const mgmt = specs.filter((s) => s.role === 'management').map((s) => s.name);
      const exec = specs.filter((s) => s.role === 'exec').map((s) => s.name);
      expect(mgmt).toHaveLength(11);
      expect(new Set(mgmt).size).toBe(11);
      for (const name of mgmt) expect(name.startsWith('task_')).toBe(true);
      expect(exec).toEqual(['task_claim', 'task_report', 'task_test_doc']);
      for (const name of exec) expect(mgmt).not.toContain(name);
      for (const item of specs) {
        expect(item.outputSchema.properties?.['text']?.type).toBe('string');
        expect(item.outputSchema.properties?.['text']?.required).toBe(true);
      }
    } finally {
      await client.dispose();
    }
  });
});
const e2eScratch: string[] = [];

afterAll(async () => {
  for (const dir of e2eScratch) await rm(dir, { recursive: true, force: true });
});

e2eSuite('14 个工具全链路管道（execute → validateJsonSchemaValue → output.render）', () => {
  it('p1 全部 14 个工具均通过真实 Rust 核心执行、schema 严校验与非空文本 render', async () => {
    const tmp = await mkdtemp(join('/tmp', 'task-manager-tools-e2e-'));
    e2eScratch.push(tmp);
    const stateDir = join(tmp, 'state');
    const projectDir = join(tmp, 'proj');
    const client = new CoreClient({ bin: realBin, stateDir });
    let seq = 1;
    client.onHostRequest(async (method, params) => {
      const p = (params ?? {}) as Record<string, unknown>;
      switch (method) {
        case 'createSession':
          return { sessionId: typeof p['sessionId'] === 'string' && p['sessionId'] !== '' ? p['sessionId'] : `session-e2e-${seq++}` };
        case 'deliverMessage':
          return { transport: 'live' };
        case 'subagentStart':
          return { sessionId: typeof p['childId'] === 'string' && p['childId'] !== '' ? p['childId'] : `session-cap-${seq++}` };
        case 'subagentFollowup':
        case 'ensureWorkspaceSeat':
        case 'selectModel':
          return {};
        case 'probeSession':
          return { live: true, lastActivityMs: Date.now() };
        case 'listWorkspaces':
          return { workspaces: [] };
        case 'listSessions':
          return { sessions: [] };
        case 'listModelCatalog':
          return { models: [] };
        case 'getSessionCwd':
          return { cwd: projectDir };
        case 'readManagedSnapshot':
          return { snapshot: null };
        case 'readSessionEvents':
          return { events: [] };
        case 'hasLiveAgent':
          return { live: true };
        default:
          throw new Error(`unexpected host callback ${method}`);
      }
    });

    try {
      const byName = new Map<string, Captured>();
      await registerTaskTools(
        {
          register(definition: unknown) {
            const cap = definition as Captured;
            byName.set(cap.name, cap);
            return () => undefined;
          },
        },
        client,
        (factory) => { factory(); },
      );
      expect(byName.size).toBe(14);

      const verified = new Set<string>();
      const invoke = async (name: string, args: Record<string, unknown>, caller?: string): Promise<Record<string, unknown>> => {
        const tool = byName.get(name);
        expect(tool, `tool ${name} must be registered`).toBeDefined();
        const execCtx = caller === undefined ? {} : { agent: { id: caller } };
        const value = (await tool!.execute(args, execCtx)) as Record<string, unknown>;
        const violations = validateJsonSchemaValue(tool!.output.schema as never, value, 'value');
        expect(violations, `output.schema violations for ${name}: ${violations.join('; ')}`).toEqual([]);
        const blocks = tool!.output.render(args, value);
        expect(blocks, `rendered blocks for ${name}`).toHaveLength(1);
        expect(blocks[0]?.type).toBe('text');
        expect(typeof blocks[0]?.text).toBe('string');
        expect((blocks[0]?.text ?? '').trim().length, `non-empty render text for ${name}`).toBeGreaterThan(0);
        verified.add(name);
        return value;
      };

      // 1. task_console_state
      await invoke('task_console_state', {});
      // 2. task_create (bare card with None optional fields)
      const created = await invoke('task_create', { title: 'E2E Bare', content: 'bare card', directory: tmp });
      const bareId = String(created['id']);
      // 3. task_list (strictly validates omitted optional keys!)
      await invoke('task_list', {});
      // 4. task_dispatch_project (with title + situation)
      const dispatched = await invoke('task_dispatch_project', {
        text: 'implement widget',
        title: 'Widget Task',
        project: projectDir,
        situation: 'simple',
      });
      const dispatchedId = String(dispatched['taskId']);
      const resolvedProject = String(dispatched['project']);
      // 5. task_project_sources
      await invoke('task_project_sources', { project: resolvedProject, sources: ['inbox'] });
      // 6. task_question
      await invoke('task_question', { taskId: dispatchedId, text: 'Confirm palette?', recommendation: 'Dracula' });
      // 7. task_next_step
      await invoke('task_next_step', { taskId: dispatchedId, text: 'Run checks', decidedBy: 'human' });
      // 8. task_start_execution
      const started = await invoke('task_start_execution', { taskId: dispatchedId });
      const execSid = String(started['sessionId']);
      // 9. task_nudge
      await invoke('task_nudge', { taskId: dispatchedId });
      // 10. task_assign
      const assigned = await invoke('task_assign', { taskId: bareId, category: 'qa', charter: 'verify' }, 'session-mgr');
      const capSid = String(assigned['captainSessionId']);
      // 11. task_claim
      await invoke('task_claim', {}, capSid);
      // 12. task_report
      await invoke('task_report', {
        taskId: dispatchedId,
        status: 'waiting-check',
        text: 'ready for review',
        evidence: ['tests passed'],
      }, execSid);
      // 13. task_test_doc
      await invoke('task_test_doc', { taskId: dispatchedId, text: '# Test Plan\n1. Open panel.' }, execSid);
      // 14. task_set_status
      await invoke('task_set_status', { taskId: bareId, status: 'done' });

      expect(verified.size).toBe(14);
    } finally {
      await client.dispose();
    }
  });
});
