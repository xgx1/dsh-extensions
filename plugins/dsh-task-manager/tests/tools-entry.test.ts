/**
 * tools-entry mount test: boot the entry against the REAL core and a fake ctx.
 *
 * This seam decides whether a task-console preset session gets its tools at all.
 * A throw here takes the whole session down, so the entry must degrade instead —
 * and a healthy mount must register all 14 definitions.
 */
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { resolveCoreBin } from '../src/core.ts'
import { apply, inject, name, state } from '../src/tools-entry.ts'

const bin = resolveCoreBin();
const suite = bin === undefined ? describe.skip : describe;
const scratch: string[] = [];

afterAll(async () => {
  for (const dir of scratch) await rm(dir, { recursive: true, force: true });
});

interface FakeCtx {
  tools: { register(definition: unknown): () => void };
  effect(factory: () => () => void, label?: string): () => void;
}

/** A cordis-shaped ctx good enough for the entry: records effects and tools. */
function fakeCtx(): { ctx: FakeCtx; registered: Array<{ name: string }>; effects: string[]; disposers: Array<() => void> } {
  const registered: Array<{ name: string }> = [];
  const effects: string[] = [];
  const disposers: Array<() => void> = [];
  const ctx: FakeCtx = {
    tools: {
      register(definition) {
        registered.push(definition as { name: string });
        return () => undefined;
      },
    },
    effect(factory, label) {
      effects.push(label ?? '');
      const disposer = factory();
      disposers.push(disposer);
      return disposer;
    },
  };
  return { ctx, registered, effects, disposers };
}

/** Run `body` with stderr captured, so degradation diagnostics can be asserted. */
async function withCapturedStderr(body: () => Promise<void>): Promise<string[]> {
  const written: string[] = [];
  const original = process.stderr.write.bind(process.stderr);
  process.stderr.write = ((chunk: unknown) => {
    written.push(String(chunk));
    return true;
  }) as typeof process.stderr.write;
  try {
    await body();
  } finally {
    process.stderr.write = original;
  }
  return written;
}

suite('task-manager/tools 入口挂载', () => {
  it('m1 健康核心下注册 14 个工具，并把 core 的销毁挂在 effect 首位', async () => {
    const stateDir = await mkdtemp(join('/tmp', 'task-manager-entry-'));
    scratch.push(stateDir);
    const { ctx, registered, effects, disposers } = fakeCtx();
    await apply(ctx as never, { stateDir });

    expect(registered).toHaveLength(14);
    // The core must be released with the session fiber, not leaked to process exit.
    expect(effects[0]).toBe('task-manager: core client');
    expect(state.unavailable).toBeUndefined();
    for (const definition of registered) expect(definition.name.startsWith('task_')).toBe(true);

    // Dispose the client exactly the way the fiber would, and let it exit cleanly.
    await disposers[0]?.();
  });

  it('m2 声明的注入面只有 tools（多写一个会让这行永远等不到、静默不注册）', () => {
    expect(inject).toEqual(['tools']);
    expect(name).toBe('dsh-task-manager/tools');
  });

  it('m3 核心不可用时降级而不抛错：stderr 留痕、state 记因、零注册', async () => {
    const stateDir = await mkdtemp(join('/tmp', 'task-manager-entry-bad-'));
    scratch.push(stateDir);
    const { ctx, registered } = fakeCtx();
    const previous = process.env['DSH_TASK_MANAGER_CORE_BIN'];
    process.env['DSH_TASK_MANAGER_CORE_BIN'] = '/nonexistent/dsh-task-manager-core';
    try {
      const written = await withCapturedStderr(async () => {
        // A missing binary must not reject: a preset row that throws kills the session.
        await expect(apply(ctx as never, { stateDir })).resolves.toBeUndefined();
      });
      expect(written.join('')).toContain('task tools are unavailable');
    } finally {
      if (previous === undefined) delete process.env['DSH_TASK_MANAGER_CORE_BIN'];
      else process.env['DSH_TASK_MANAGER_CORE_BIN'] = previous;
    }
    expect(registered).toHaveLength(0);
    expect(state.unavailable).toBeTruthy();
    delete state.unavailable;
  });
});
