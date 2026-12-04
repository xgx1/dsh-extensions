/**
 * Host bundle entry test: the DSH boundary around the Rust core.
 *
 * Registered against a fake cordis ctx + a fake webServer so we can assert the
 * three things that have historically broken here: route registration timing,
 * the status/header passthrough from the core, and the reconcile cadence.
 */
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { apply } from '../src/index.ts'
import { CoreClient, resolveCoreBin } from '../src/core.ts'
import { TASK_MANAGER_SERVICE } from '../src/service.ts'

const bin = resolveCoreBin();
const suite = bin === undefined ? describe.skip : describe;
const scratch: string[] = [];

afterAll(async () => {
  for (const dir of scratch) await rm(dir, { recursive: true, force: true });
});

interface Route { kind: string; path: string; handler: (req: unknown, res: unknown) => Promise<void> }

/** A cordis-shaped ctx that records services, effects, injections and routes. */
function fakeCtx() {
  const provided = new Map<string, unknown>();
  const effects: string[] = [];
  const disposers: Array<() => void> = [];
  const routes: Route[] = [];
  const injections: string[][] = [];
  const webServer = {
    register(route: Route) {
      routes.push(route);
      return () => {
        const at = routes.indexOf(route);
        if (at >= 0) routes.splice(at, 1);
      };
    },
  };
  const ctx = {
    get(key: string) {
      if (key === 'webServer') return webServer;
      return undefined;
    },
    provide(key: string, value: unknown) {
      provided.set(key, value);
    },
    effect(factory: () => () => void, label?: string) {
      effects.push(label ?? '');
      const disposer = factory();
      disposers.push(disposer);
      return disposer;
    },
    inject(deps: string[], run: () => void) {
      injections.push(deps);
      run();
    },
  };
  return { ctx, provided, effects, disposers, routes, injections, webServer };
}

/** One HTTP-ish request/response pair that captures what the handler wrote. */
function fakeExchange(status: { code?: number; headers?: Record<string, string>; body?: string }) {
  const writes: Array<{ code: number; headers: Record<string, string>; body: string }> = [];
  const res = {
    writeHead(code: number, headers: Record<string, string>) {
      status.code = code;
      status.headers = headers;
      return res;
    },
    end(body?: string) {
      status.body = body ?? '';
      writes.push({ code: status.code ?? 0, headers: status.headers ?? {}, body: status.body });
    },
  };
  return { res, writes };
}

/** A request whose body streams one JSON chunk (the shape readBody consumes). */
function fakeRequest(method: string, url: string, accept: string | undefined, payload: unknown): unknown {
  const chunks = [Buffer.from(JSON.stringify(payload), 'utf8')];
  return {
    method,
    url,
    headers: accept === undefined ? {} : { accept },
    async *[Symbol.asyncIterator]() {
      for (const chunk of chunks) yield chunk;
    },
  };
}

suite('host bundle 入口', () => {
  it('e1 起核心、提供 taskManager 服务、按核心播出的路径注册 18 条路由', async () => {
    const stateDir = await mkdtemp(join('/tmp', 'task-manager-host-'));
    scratch.push(stateDir);
    const fake = fakeCtx();
    await apply(fake.ctx as never, { stateDir });

    expect(fake.provided.has(TASK_MANAGER_SERVICE)).toBe(true);
    // Routes come from the core (http.routes), so registration can never drift from Rust.
    expect(fake.routes).toHaveLength(18);
    for (const route of fake.routes) {
      expect(route.kind).toBe('exact');
      expect(route.path.startsWith('/plugins/dsh-task-manager/')).toBe(true);
    }
    // Injection is still wired for a late-mounting webServer; it must not double-register.
    expect(fake.injections).toEqual([['webServer']]);
    expect(fake.routes).toHaveLength(18);
    for (const disposer of fake.disposers) disposer?.();
  });

  it('e2 转发器把核心的状态码、content-type 与额外头原样交给浏览器', async () => {
    const stateDir = await mkdtemp(join('/tmp', 'task-manager-host2-'));
    scratch.push(stateDir);
    const fake = fakeCtx();
    await apply(fake.ctx as never, { stateDir });
    const stateRoute = fake.routes.find((route) => route.path.endsWith('/state'));
    expect(stateRoute).toBeDefined();

    const status: { code?: number; headers?: Record<string, string>; body?: string } = {};
    const { res } = fakeExchange(status);
    await stateRoute?.handler(fakeRequest('GET', '/plugins/dsh-task-manager/state', 'application/json', {}), res);

    expect(status.code).toBe(200);
    expect(status.headers?.['content-type']).toContain('application/json');
    // The GUI must never cache task state between polls.
    expect(status.headers?.['cache-control']).toBe('no-store');
    expect(JSON.parse(status.body ?? '{}')).toMatchObject({ tasks: [], projects: [] });
    for (const disposer of fake.disposers) disposer?.();
  });

  it('e3 核心自身的失败按 code/status 映射成 JSON 错误，而不是断连接', async () => {
    const stateDir = await mkdtemp(join('/tmp', 'task-manager-host3-'));
    scratch.push(stateDir);
    const fake = fakeCtx();
    await apply(fake.ctx as never, { stateDir });
    const deleteRoute = fake.routes.find((route) => route.path.endsWith('/delete'));

    const status: { code?: number; headers?: Record<string, string>; body?: string } = {};
    const { res } = fakeExchange(status);
    await deleteRoute?.handler(
      fakeRequest('POST', '/plugins/dsh-task-manager/delete', undefined, { id: 'no-such-task' }),
      res,
    );

    expect(status.code).toBe(404);
    expect(JSON.parse(status.body ?? '{}')).toMatchObject({ code: 'TASK_NOT_FOUND' });
    for (const disposer of fake.disposers) disposer?.();
  });

  it('e4 reconcile 定时器按 3 分钟发 POST（GET 会改库），并在销毁时清掉', async () => {
    const stateDir = await mkdtemp(join('/tmp', 'task-manager-host4-'));
    scratch.push(stateDir);
    const fake = fakeCtx();
    const interval = vi.spyOn(globalThis, 'setInterval');
    const clear = vi.spyOn(globalThis, 'clearInterval');
    const callSpy = vi.spyOn(CoreClient.prototype, 'call');
    try {
      await apply(fake.ctx as never, { stateDir });
      expect(interval).toHaveBeenCalledTimes(1);
      expect(interval.mock.calls[0]?.[1]).toBe(180_000);
      callSpy.mockClear();
      // Actually fire the timer callback and verify it sends a POST to /reconcile!
      const cb = interval.mock.calls[0]?.[0] as (() => void) | undefined;
      expect(typeof cb).toBe('function');
      cb?.();
      expect(callSpy).toHaveBeenCalledWith('http.handle', {
        method: 'POST',
        path: '/plugins/dsh-task-manager/reconcile',
        query: '',
        body: '',
      });
      // Wait for the in-flight reconcile call to settle before disposing the child.
      await Promise.resolve(callSpy.mock.results[0]?.value);
      const timerEffect = fake.effects.indexOf('task-manager: reconcile timer');
      expect(timerEffect).toBeGreaterThan(0);
      const disposer = fake.disposers[timerEffect] as (() => void) | undefined;
      disposer?.();
      expect(clear).toHaveBeenCalled();
    } finally {
      callSpy.mockRestore();
      interval.mockRestore();
      clear.mockRestore();
      for (const disposer of fake.disposers) disposer?.();
    }
  });

  it('e5 请求体超 1MB 在 Node 层立即返 413，流错误返 400（不打进 Rust 核心）', async () => {
    const stateDir = await mkdtemp(join('/tmp', 'task-manager-host5-'));
    scratch.push(stateDir);
    const fake = fakeCtx();
    const callSpy = vi.spyOn(CoreClient.prototype, 'call');
    try {
      await apply(fake.ctx as never, { stateDir });
      const createRoute = fake.routes.find((route) => route.path.endsWith('/create'));
      expect(createRoute).toBeDefined();
      callSpy.mockClear();

      // Oversized body (> 1_000_000 bytes) fails fast in Node with 413.
      const bigReq = {
        method: 'POST',
        url: '/plugins/dsh-task-manager/create',
        headers: {},
        async *[Symbol.asyncIterator]() {
          yield Buffer.alloc(600_000, 0x61);
          yield Buffer.alloc(600_000, 0x62);
        },
      };
      const status413: { code?: number; headers?: Record<string, string>; body?: string } = {};
      await createRoute?.handler(bigReq, fakeExchange(status413).res);
      expect(status413.code).toBe(413);
      expect(JSON.parse(status413.body ?? '{}')).toMatchObject({ code: 'PAYLOAD_TOO_LARGE' });
      expect(callSpy).not.toHaveBeenCalled();

      // Stream read error returns 400 instead of silently forwarding empty body.
      const brokenReq = {
        method: 'POST',
        url: '/plugins/dsh-task-manager/create',
        headers: {},
        async *[Symbol.asyncIterator]() {
          yield Buffer.from('{', 'utf8');
          throw new Error('ECONNRESET');
        },
      };
      const status400: { code?: number; headers?: Record<string, string>; body?: string } = {};
      await createRoute?.handler(brokenReq, fakeExchange(status400).res);
      expect(status400.code).toBe(400);
      expect(JSON.parse(status400.body ?? '{}')).toMatchObject({ code: 'INVALID_INPUT' });
      expect(callSpy).not.toHaveBeenCalled();
    } finally {
      callSpy.mockRestore();
      for (const disposer of fake.disposers) disposer?.();
    }
  });
});
