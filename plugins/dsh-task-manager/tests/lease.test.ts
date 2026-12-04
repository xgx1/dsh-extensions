import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { leaseCore } from '../src/core.ts'

describe('进程级核心租约（一个状态目录只跑一个子进程）', () => {
  it('L1 同一 binary+stateDir 的两次租约共用同一个客户端', () => {
    const first = leaseCore({ bin: '/nonexistent/core', stateDir: '/tmp/lease-a' });
    const second = leaseCore({ bin: '/nonexistent/core', stateDir: '/tmp/lease-a' });
    expect(first.client).toBe(second.client);
    first.release();
    second.release();
  });

  it('L2 不同 stateDir 各自独立（隔离 home 的例子就靠这条）', () => {
    const a = leaseCore({ bin: '/nonexistent/core', stateDir: '/tmp/lease-b' });
    const b = leaseCore({ bin: '/nonexistent/core', stateDir: '/tmp/lease-b2' });
    expect(a.client).not.toBe(b.client);
    a.release();
    b.release();
  });

  it('L3 最后一个租约释放后表项消失，下一次是新客户端', () => {
    const first = leaseCore({ bin: '/nonexistent/core', stateDir: '/tmp/lease-c' });
    first.release();
    const second = leaseCore({ bin: '/nonexistent/core', stateDir: '/tmp/lease-c' });
    expect(second.client).not.toBe(first.client);
    second.release();
  });

  it('L4 工具行不能挤掉宿主 bundle 的回调面，宿主可以覆盖工具行', () => {
    const lease = leaseCore({ bin: '/nonexistent/core', stateDir: '/tmp/lease-d' });
    const tools = leaseCore({ bin: '/nonexistent/core', stateDir: '/tmp/lease-d' });
    const host = leaseCore({ bin: '/nonexistent/core', stateDir: '/tmp/lease-d' });
    expect(tools.hostRequest(async () => ({}), 'tools')).toBe(true);
    // A second tools row must not steal the handler from the first.
    expect(lease.hostRequest(async () => ({}), 'tools')).toBe(false);
    // The host bundle outlives session scopes, so it always wins the slot.
    expect(host.hostRequest(async () => ({}), 'host')).toBe(true);
    // And once the host owns it, tools rows cannot take it back.
    expect(tools.hostRequest(async () => ({}), 'tools')).toBe(false);
    lease.release();
    tools.release();
    host.release();
  });

  it('L5 重复 release 幂等，不会把仍在使用的其它租约提前回收', () => {
    const first = leaseCore({ bin: '/nonexistent/core', stateDir: '/tmp/lease-idem' });
    const second = leaseCore({ bin: '/nonexistent/core', stateDir: '/tmp/lease-idem' });
    first.release();
    first.release();
    first.release();
    const third = leaseCore({ bin: '/nonexistent/core', stateDir: '/tmp/lease-idem' });
    expect(third.client).toBe(second.client);
    second.release();
    third.release();
  });

  const leaseScratch: string[] = [];
  afterAll(async () => {
    for (const dir of leaseScratch) await rm(dir, { recursive: true, force: true });
  });

  it('L6 持有回调面的租约释放后，自动晋升存活租约的回调；无存活回调则清空', async () => {
    const dir = await mkdtemp(join('/tmp', 'tm-lease-promote-'));
    leaseScratch.push(dir);
    const script = join(dir, 'cb-core.mjs');
    await writeFile(
      script,
      [
        '#!/usr/bin/env node',
        'import { createInterface } from "node:readline";',
        'const rl = createInterface({ input: process.stdin });',
        'const pending = new Map();',
        'let hid = 1;',
        'rl.on("line", (line) => {',
        '  const frame = JSON.parse(line);',
        '  if (frame.type === "req") {',
        '    const id = hid++;',
        '    pending.set(id, frame.id);',
        '    console.log(JSON.stringify({ type: "host_req", id, method: "who", params: {} }));',
        '  } else if (frame.type === "host_res") {',
        '    const reqId = pending.get(frame.id);',
        '    pending.delete(frame.id);',
        '    if (frame.error) console.log(JSON.stringify({ type: "res", id: reqId, error: frame.error }));',
        '    else console.log(JSON.stringify({ type: "res", id: reqId, result: frame.result }));',
        '  }',
        '});',
      ].join('\n'),
    );
    await chmod(script, 0o755);

    const standby = leaseCore({ bin: script, stateDir: join(dir, 'state') });
    const host = leaseCore({ bin: script, stateDir: join(dir, 'state') });
    const bare = leaseCore({ bin: script, stateDir: join(dir, 'state') });
    try {
      expect(standby.hostRequest(async () => ({ owner: 'tools-standby' }), 'tools')).toBe(true);
      expect(host.hostRequest(async () => ({ owner: 'host-primary' }), 'host')).toBe(true);

      // Host owns callback initially.
      expect(await bare.client.call('ask', {})).toEqual({ owner: 'host-primary' });

      // Host releases -> standby tools lease is promoted!
      host.release();
      expect(await bare.client.call('ask', {})).toEqual({ owner: 'tools-standby' });

      // Standby releases -> only bare lease remains, callback cleared (DELIVERY_UNAVAILABLE).
      standby.release();
      await expect(bare.client.call('ask', {})).rejects.toMatchObject({ code: 'DELIVERY_UNAVAILABLE' });
    } finally {
      host.release();
      standby.release();
      bare.release();
    }
  });
});
