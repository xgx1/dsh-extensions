/**
 * dsh-task-manager — tools-only subpath entry (ADR-0004).
 *
 * The preset row (`dsh-task-manager/tools`) imports THIS entry, not the package
 * root: mounting the whole package from a preset collides with the web profile's
 * host-bundle instance. This entry registers the `task_*` tools into the
 * CALLER-SCOPED tools registry and mounts no routes and no host service.
 *
 * The definitions themselves come from the Rust core, so this entry starts one
 * core process per session composition (same store directory; SQLite/WAL makes
 * concurrent readers safe) and disposes it with the cordis effect.
 *
 * A missing/broken core must NOT fail the session: a preset row that throws takes
 * the whole session down. Degrade loudly instead — the session starts without
 * task tools, and the reason is on stderr and in `state.unavailable`.
 */
import type { Context } from '@deepseek-ai/cordis'
import { CoreClient } from './core.ts'
import { registerTaskTools } from './tools.ts'

export const name = 'dsh-task-manager/tools'

/** Only `tools` is a declared injection: the session's own tool registry. */
export const inject = ['tools']

/** Last mount failure, surfaced for diagnostics (undefined when the mount is healthy). */
export const state: { unavailable?: string } = {}

/** Register the 14 task tools into the caller's tools scope. */
export async function apply(ctx: Context, config?: { stateDir?: string }): Promise<void> {
  const core = new CoreClient({ stateDir: config?.stateDir });
  // Dispose first: if the spec fetch fails below, the child still gets torn down.
  ctx.effect(() => () => {
    void core.dispose();
  }, 'task-manager: core client');
  try {
    await registerTaskTools(
      ctx.tools as unknown as { register(definition: unknown): () => void },
      core,
      (factory, label) => ctx.effect(factory, label),
    );
    delete state.unavailable;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    state.unavailable = message;
    process.stderr.write(`[task-manager] task tools are unavailable in this session: ${message}\n`);
  }
}
