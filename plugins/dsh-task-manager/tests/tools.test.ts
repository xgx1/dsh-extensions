/**
 * dsh-task-manager — tool registration wiring (the host-bundle boundary, ADR-0004).
 *
 * The definitions come from the core, so these tests pin the GLUE only: what we
 * hand `defineTool`, how a call is forwarded, and which names a captain may hold.
 */
import { describe, expect, it } from 'vitest'
import { CAPTAIN_TOOL_FILTER, MANAGEMENT_TOOL_NAMES, registerTaskTools } from '../src/tools.ts'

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
      if (method === 'tool.call') return { data: { echoed: params['name'] }, text: `ran ${String(params['name'])}` };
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
    outputSchema: { type: 'object', additionalProperties: false, properties: { ok: { type: 'boolean', required: true } } },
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
    const blocks = registered[0]?.output.render({}, { data: {}, text: '  共 2 个任务  ' });
    expect(blocks).toEqual([{ type: 'text', text: '  共 2 个任务  ' }]);
  });

  it('t3 execute 转发 callerSessionId（身份校验线的输入），缺省时不伪造', async () => {
    const core = fakeCore([spec('task_report', 'exec')]);
    const registered: Captured[] = [];
    await registerTaskTools({ register: (d) => { registered.push(d as Captured); return () => undefined; } }, core as never, (factory) => { factory(); });
    const tool = registered[0] as Captured;

    const out = await tool.execute({ taskId: 't-1' }, { agent: { id: 'session-captain' } });
    expect(out).toEqual({ echoed: 'task_report' });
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

describe('队长工具面（ADR-0003 的 deny 清单）', () => {
  it('d1 管理面 11 个名字齐全且互不重复', () => {
    expect(MANAGEMENT_TOOL_NAMES).toHaveLength(11);
    expect(new Set(MANAGEMENT_TOOL_NAMES).size).toBe(11);
    for (const name of MANAGEMENT_TOOL_NAMES) expect(name.startsWith('task_')).toBe(true);
  });

  it('d2 队长 filter 逐字 deny 全部管理工具，且不含执行面工具', () => {
    expect(CAPTAIN_TOOL_FILTER.deny).toEqual([...MANAGEMENT_TOOL_NAMES]);
    for (const exec of ['task_claim', 'task_report', 'task_test_doc']) {
      expect(CAPTAIN_TOOL_FILTER.deny).not.toContain(exec);
    }
  });
});
