/**
 * Tests for the thin TS boundary: the stdio RPC client and the DSH host bridge.
 *
 * The policy tests live in `rust/src/*.rs` (cargo test) — those cover identity
 * checks, final review, reconcile and worktree allocation. Here we only prove
 * the boundary itself: framing, error mapping, timeouts, and that each host
 * callback reaches the right cordis service.
 */
import { existsSync } from 'node:fs'
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, describe, expect, it } from 'vitest'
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

  const coreScratch: string[] = [];
  afterAll(async () => {
    for (const dir of coreScratch) await rm(dir, { recursive: true, force: true });
  });

  it('c3 resolveCoreBin 未设环境变量（或仅空白）时按 release → debug 顺序解析', () => {
    const pkgRoot = dirname(dirname(fileURLToPath(import.meta.url)));
    const releaseBin = join(pkgRoot, 'rust', 'target', 'release', 'dsh-task-manager-core');
    const debugBin = join(pkgRoot, 'rust', 'target', 'debug', 'dsh-task-manager-core');
    const expected = existsSync(releaseBin) ? releaseBin : existsSync(debugBin) ? debugBin : undefined;
    expect(resolveCoreBin({} as NodeJS.ProcessEnv)).toBe(expected);
    expect(resolveCoreBin({ DSH_TASK_MANAGER_CORE_BIN: '   ' } as NodeJS.ProcessEnv)).toBe(expected);
  });

  it('c4 子进程不回复时触发 CORE_TIMEOUT', async () => {
    const dir = await mkdtemp(join('/tmp', 'tm-core-timeout-'));
    coreScratch.push(dir);
    const script = join(dir, 'silent-core.mjs');
    await writeFile(script, '#!/usr/bin/env node\nprocess.stdin.resume();\n');
    await chmod(script, 0o755);
    const client = new CoreClient({ bin: script });
    try {
      await expect(client.call('engine.ping', {}, 80)).rejects.toMatchObject({
        code: 'CORE_TIMEOUT',
        status: 504,
      });
    } finally {
      await client.dispose();
    }
  });

  it('c5 旧子进程退出后重连拉起新子进程时，旧子进程的延迟事件不会击杀新子进程', async () => {
    const dir = await mkdtemp(join('/tmp', 'tm-core-respawn-'));
    coreScratch.push(dir);
    const script = join(dir, 'flaky-core.mjs');
    await writeFile(
      script,
      [
        '#!/usr/bin/env node',
        'import { createInterface } from "node:readline";',
        'const rl = createInterface({ input: process.stdin });',
        'rl.on("line", (line) => {',
        '  const req = JSON.parse(line);',
        '  if (req.method === "die") { process.exit(1); }',
        '  console.log(JSON.stringify({ type: "res", id: req.id, result: { ok: true, pid: process.pid } }));',
        '});',
      ].join('\n'),
    );
    await chmod(script, 0o755);
    const client = new CoreClient({ bin: script });
    try {
      const first = await client.call<{ ok: boolean; pid: number }>('ping', {});
      expect(first.ok).toBe(true);
      await expect(client.call('die', {})).rejects.toMatchObject({ code: expect.stringMatching(/^CORE_/) });
      expect(client.alive).toBe(false);
      // Respawn immediately on next call; delayed exit/close from old child must not kill the new child.
      const second = await client.call<{ ok: boolean; pid: number }>('ping', {});
      expect(second.ok).toBe(true);
      expect(second.pid).not.toBe(first.pid);
      expect(client.alive).toBe(true);
      await new Promise((r) => setTimeout(r, 30));
      const third = await client.call<{ ok: boolean; pid: number }>('ping', {});
      expect(third.pid).toBe(second.pid);
    } finally {
      await client.dispose();
    }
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
    const request = specs[0]?.['request'] as { prompt: Array<{ text: string }>; persona: string; toolFilter: { deny: string[] }; parent: unknown };
    expect(request.toolFilter.deny).toEqual(['task_assign', 'task_report']);
    expect(request.parent).toBe(parent);
    expect(request.prompt[0]?.text).toBe('persona text');

    // Explicit prompt takes precedence over persona while keeping persona intact.
    await bridge('subagentStart', {
      managerSessionId: 'session-manager',
      prompt: 'initial task prompt',
      persona: 'captain persona',
      denyTools: [],
    });
    const req2 = specs[1]?.['request'] as { prompt: Array<{ text: string }>; persona: string };
    expect(req2.prompt[0]?.text).toBe('initial task prompt');
    expect(req2.persona).toBe('captain persona');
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
