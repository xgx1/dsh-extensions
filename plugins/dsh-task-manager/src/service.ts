/**
 * dsh-task-manager — the host service published as `taskManager`.
 *
 * Everything the GUI or a model tool can do is one round trip to the Rust core.
 * This module exists so the service key and its shape stay in one place instead
 * of being re-declared per entry point.
 */
import type { CoreCaller, CoreClient } from './core.ts'

/** Service key published on the host context (consumed via `ctx.get`). */
export const TASK_MANAGER_SERVICE = 'taskManager'

/** The service surface: one call primitive over the core. */
export type TaskManagerService = CoreCaller

/** Build the forwarding service. */
export function createTaskManagerProxy(core: CoreClient): TaskManagerService {
  return {
    async call<T>(method: string, params: Record<string, unknown>, timeoutMs?: number): Promise<T> {
      return await core.call<T>(method, params, timeoutMs);
    },
  };
}
