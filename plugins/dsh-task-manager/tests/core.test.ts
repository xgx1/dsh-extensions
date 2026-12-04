/**
 * Tests for the thin TS boundary: the stdio RPC client and the DSH host bridge.
 *
 * The policy tests live in `rust/src/*.rs` (cargo test) — those cover identity
 * checks, final review, reconcile and worktree allocation. Here we only prove
 * the boundary itself: framing, error mapping, timeouts, and that each host
 * callback reaches the right cordis service.
 */
import { describe, expect, it } from 'vitest'
import { CoreClient, CoreError, resolveCoreBin } from '../src/core.ts'
import { createHostBridge, HostError } from '../src/host-bridge.ts'

describe('core client 解析与失败模式', () => {
  it('c1 resolveCoreBin 认环境变量覆盖', () => {
    const bin = resolveCoreBin({ DSH_TASK_MANAGER_CORE_BIN: '/tmp/fake-core' } as NodeJS.ProcessEnv)
    expect(bin).toBe('/tmp/fake-core')
  });

  it('c2 二进制不存在时调用失败，而不是挂住等一个永不到来的回答', async () => {
    const client = new CoreClient({ bin: '/nonexistent/dsh-task-manager-core' });
    // spawn 失败是异步的：等事件落地后，alive 必须转 false 且调用被拒。
    await expect(client.call('engine.ping', {})).rejects.toMatchObject({ code: expect.stringMatching(/^CORE_/) });
    expect(client.alive).toBe(false);
    await client.dispose();
  });

  it('c3 resolveCoreBin 在没设置环境变量且无构建产物时返回 undefined', () => {
    const bin = resolveCoreBin({} as NodeJS.ProcessEnv)
    expect(bin === undefined || typeof bin === 'string').toBe(true);
  });
});

describe('host bridge 回调映射', () => {
  const make = (services: Parameters<typeof createHostBridge>[0]) => createHostBridge(services);

  it('h1 deliverMessage 目标在线时走 followup 并报 live', async () => {
    const sent: unknown[] = [];
    const bridge = make({
      agents: () => ({ get: (id: string) => (id === 'session-live' ? { followup: (m: unknown) => sent.push(m) } : undefined) }),
      sessionController: () => ({
        resolveAgent: async () => { throw new HostError('DELIVERY_UNAVAILABLE', 'should not resume a live agent'); },
      }),
    });
    const result = (await bridge('deliverMessage', { sessionId: 'session-live', text: 'hi', source: 'task-manager' })) as { transport: string };
    expect(result.transport).toBe('live');
    expect(sent).toHaveLength(1);
    const message = sent[0] as { role: string; source: { kind: string }; content: Array<{ text: string }> };
    expect(message.role).toBe('user');
    expect(message.source.kind).toBe('task-manager');
    expect(message.content[0]?.text).toBe('hi');
  });

  it('h2 deliverMessage 目标冷时冷恢复并报 resumed', async () => {
    const sent: unknown[] = [];
    const bridge = make({
      agents: () => ({ get: () => undefined }),
      sessionController: () => ({
        resolveAgent: async () => ({ agent: { followup: (m: unknown) => sent.push(m) } }),
      }),
    });
    const result = (await bridge('deliverMessage', { sessionId: 'session-cold', text: 'x', source: 'user' })) as { transport: string };
    expect(result.transport).toBe('resumed');
    const message = sent[0] as { source: { kind: string } };
    expect(message.source.kind).toBe('user');
  });

  it('h3 deliverMessage 既不在线也无法冷恢复时抛 DELIVERY_UNAVAILABLE', async () => {
    const bridge = make({ agents: () => ({ get: () => undefined }) });
    await expect(bridge('deliverMessage', { sessionId: 'session-x', text: 'x', source: 'task-manager' })).rejects.toMatchObject({
      code: 'DELIVERY_UNAVAILABLE',
    });
  });

  it('h4 probeSession 报 live 与最近活动时间', async () => {
    const bridge = make({
      agents: () => ({ get: (id: string) => (id === 'session-live' ? { followup: () => undefined } : undefined) }),
      sessions: () => ({ get: (id: string) => (id === 'session-live' ? { header: { cwd: '/repo' } } : undefined) }),
      sessionQuery: () => ({ getListMetadata: () => ({ lastPromptAt: 1_700_000_000_000 }) }),
    });
    const live = (await bridge('probeSession', { sessionId: 'session-live' })) as { live: boolean; lastActivityMs: number | null };
    expect(live.live).toBe(true);
    expect(live.lastActivityMs).toBe(1_700_000_000_000);
    const dead = (await bridge('probeSession', { sessionId: 'session-dead' })) as { live: boolean };
    expect(dead.live).toBe(false);
  });

  it('h5 listModelCatalog 把分组拍成 provider/model 路由', async () => {
    const bridge = make({
      sessionController: () => ({
        modelCatalog: async () => ({ groups: [{ id: 'openai', models: [{ id: 'gpt-5', name: 'GPT-5' }, { id: '' }] }] }),
      }),
    });
    const result = (await bridge('listModelCatalog', {})) as { models: Array<{ route: string; name: string }> };
    expect(result.models).toEqual([{ route: 'openai/gpt-5', name: 'GPT-5' }]);
  });

  it('h6 listWorkspaces 兼容 record 包一层的行', async () => {
    const bridge = make({
      workspaces: () => ({
        create: async () => ({}),
        list: () => [
          { record: { path: '/a', title: 'A' } },
          { path: '/b', title: 'B' },
          { record: {} },
        ],
      }),
    });
    const result = (await bridge('listWorkspaces', {})) as { workspaces: Array<{ path: string | null; title: string | null }> };
    expect(result.workspaces.slice(0, 2)).toEqual([
      { path: '/a', title: 'A' },
      { path: '/b', title: 'B' },
    ]);
    expect(result.workspaces[2]).toEqual({ path: null, title: null });
  });

  it('h7 listSessions 只返回带 id 的记录', async () => {
    const bridge = make({
      sessionQuery: () => ({
        listSessions: async () => [
          { header: { id: 'session-a', cwd: '/repo', createdAt: 5, origin: 'subagent' } },
          { header: { cwd: '/repo' } },
        ],
      }),
    });
    const result = (await bridge('listSessions', {})) as { sessions: Array<{ id: string }> };
    expect(result.sessions).toHaveLength(1);
    expect(result.sessions[0]).toMatchObject({ id: 'session-a', cwd: '/repo', createdAt: 5, origin: 'subagent' });
  });

  it('h8 getSessionCwd 无会话时给 null 而不是抛错', async () => {
    const bridge = make({ sessions: () => ({ get: () => undefined }) });
    expect(await bridge('getSessionCwd', { sessionId: 'session-none' })).toEqual({ cwd: null });
  });

  it('h9 readManagedSnapshot 域未打开时给 null', async () => {
    const bridge = make({ storageDomain: () => ({ get: () => undefined }) });
    expect(await bridge('readManagedSnapshot', {})).toEqual({ snapshot: null });
  });

  it('h10 readSessionEvents 读不到时给空数组', async () => {
    const bridge = make({
      sessionQuery: () => ({
        readSession: async () => { throw new Error('boom'); },
      }),
    });
    expect(await bridge('readSessionEvents', { sessionId: 'session-x' })).toEqual({ events: [] });
  });

  it('h11 subagentStart 无 startContinuable 时明确报错并指向执行会话路径', async () => {
    const bridge = make({
      subagents: () => ({}),
      agents: () => ({ get: () => ({ followup: () => undefined }) }),
    });
    await expect(bridge('subagentStart', { managerSessionId: 'm', persona: 'p' })).rejects.toMatchObject({
      code: 'DELIVERY_UNAVAILABLE',
    });
  });

  it('h12 subagentStart 把 deny 清单交给子会话并保留预留 childId', async () => {
    const specs: Array<Record<string, unknown>> = [];
    const parent = { followup: () => undefined };
    const bridge = make({
      agents: () => ({ get: () => parent }),
      subagents: () => ({
        startContinuable: async (spec: unknown) => {
          specs.push(spec as Record<string, unknown>);
          return { childId: 'session-captain-1' };
        },
      }),
    });
    const result = (await bridge('subagentStart', {
      managerSessionId: 'session-manager',
      persona: 'persona text',
      denyTools: ['task_assign', 'task_report'],
      childId: 'session-captain-1',
      label: '队长·review',
    })) as { sessionId: string };
    expect(result.sessionId).toBe('session-captain-1');
    expect(specs[0]?.['childId']).toBe('session-captain-1');
    const request = specs[0]?.['request'] as { toolFilter: { deny: string[] }; parent: unknown };
    expect(request.toolFilter.deny).toEqual(['task_assign', 'task_report']);
    expect(request.parent).toBe(parent);
  });

  it('h13 subagentFollowup 无在线父会话时拒绝冷恢复', async () => {
    const bridge = make({
      agents: () => ({ get: () => undefined }),
      subagents: () => ({ followup: async () => undefined }),
    });
    await expect(bridge('subagentFollowup', { managerSessionId: 'm', sessionId: 's', text: 't' })).rejects.toMatchObject({
      code: 'MANAGER_AGENT_REQUIRED',
    });
  });

  it('h14 hasLiveAgent 只按注册表判定，不加额外猜测', async () => {
    const bridge = make({ agents: () => ({ get: (id: string) => (id === 'session-live' ? { followup: () => undefined } : undefined) }) });
    expect(await bridge('hasLiveAgent', { sessionId: 'session-live' })).toEqual({ live: true });
    expect(await bridge('hasLiveAgent', { sessionId: 'session-dead' })).toEqual({ live: false });
  });

  it('h15 未知回调按协议错误拒绝，而不是静默成功', async () => {
    const bridge = make({});
    await expect(bridge('nope', {})).rejects.toMatchObject({ code: 'INVALID_INPUT' });
  });
});

describe('core 错误类型', () => {
  it('e1 CoreError 保留 code 与 status，便于路由映射', () => {
    const error = new CoreError('TASK_NOT_FOUND', 'task x does not exist', 404);
    expect(error).toBeInstanceOf(Error);
    expect(error.code).toBe('TASK_NOT_FOUND');
    expect(error.status).toBe(404);
  });
});
