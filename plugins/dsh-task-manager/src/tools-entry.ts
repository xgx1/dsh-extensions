/**
 * dsh-task-manager — tools-only subpath entry (ADR-0004).
 *
 * The preset row (`dsh-task-manager/tools`) imports THIS entry, not the package
 * root: mounting the whole package from a preset collides with the web profile's
 * host-bundle instance. This entry registers the `task_*` tools into the
 * CALLER-SCOPED tools registry and mounts no routes and no host service.
 *
 * The definitions live in the Rust core. Prefer the host bundle's `taskManager`
 * service (one core process shared with the routes); when that is unreachable,
 * fall back to a private core for this session's composition. The service must
 * NOT go into `inject`: a declared dependency the session fiber cannot resolve
 * leaves the row silently unactivated, so it is looked up lazily at runtime.
 *
 * A missing/broken core must NOT fail the session: a preset row that throws takes
 * the whole session down. Degrade loudly instead — the session starts without
 * task tools, and the reason is on stderr and in `state.unavailable`.
 */
import type { Context } from '@deepseek-ai/cordis'
import { leaseCore, type CoreCaller } from './core.ts'
import { createHostBridge, type HostServices } from './host-bridge.ts'
import { TASK_MANAGER_SERVICE } from './service.ts'
import { registerTaskTools } from './tools.ts'

export const name = 'dsh-task-manager/tools'

/** Only `tools` is a declared injection: the session's own tool registry. */
export const inject = ['tools']

/** Last mount failure, surfaced for diagnostics (undefined when the mount is healthy). */
export const state: { unavailable?: string; core?: 'host' | 'leased' } = {}

/** Register the 14 task tools into the caller's tools scope. */
export async function apply(ctx: Context, config?: { stateDir?: string }): Promise<void> {
  // Lazy lookup, never `inject`: an unresolvable dependency would silently drop the row.
  const host = ctx.get(TASK_MANAGER_SERVICE) as CoreCaller | undefined;
  let core: CoreCaller;
  if (host === undefined) {
    // No host bundle in this scope: lease the process-wide core ourselves and
    // wire the DSH callbacks from the services THIS scope can see, so tool calls
    // that need delivery still reach real sessions.
    const lease = leaseCore({ stateDir: config?.stateDir });
    const services: HostServices = {
      agents: () => ctx.get('agents') as never,
      sessions: () => ctx.get('sessions') as never,
      sessionQuery: () => ctx.get('sessionQuery') as never,
      sessionController: () => ctx.get('sessionController') as never,
      subagents: () => ctx.get('subagents') as never,
      workspaces: () => (ctx.get('workspaceRegistry') ?? ctx.get('workspace')) as never,
      storageDomain: () => ctx.get('storageDomain') as never,
    };
    lease.hostRequest(createHostBridge(services), 'tools');
    core = lease.client;
    // Dispose first: if the spec fetch fails below, the lease still gets released.
    ctx.effect(() => () => {
      lease.release();
    }, 'task-manager: core lease');
  } else {
    core = host;
  }
  state.core = host === undefined ? 'leased' : 'host';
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
