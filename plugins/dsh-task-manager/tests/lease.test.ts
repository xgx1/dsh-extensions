import { describe, expect, it } from 'vitest'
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
});
