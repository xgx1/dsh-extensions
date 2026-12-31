/**
 * dsh-task-manager/tools — per-session preset entry for role-filtered task tools.
 *
 * Reuses the host `taskManager` service when present, otherwise leases the
 * process-wide core. Degrades loudly to stderr without crashing the session if
 * the core is unavailable.
 */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-tools'
import { leaseCore, type CoreCaller } from './core.ts'
import { createHostBridge, hostServicesFromContext } from './host-bridge.ts'
import { TASK_MANAGER_SERVICE } from './service.ts'
import { registerTaskTools, type ToolRole, type ToolsRegistrar } from './tools.ts'

export type { ToolRole } from './tools.ts'

export const name = 'dsh-task-manager/tools'

/** Only `tools` is a declared injection: the session tool registry. */
export const inject = ['tools']

export interface ToolsEntryConfig {
  stateDir?: string
  role?: ToolRole
}

/** Last mount diagnostic state (undefined `unavailable` when healthy). */
export const state: { unavailable?: string; core?: 'host' | 'leased' } = {}

type ManagerRole = 'global' | 'project'

interface RestrictableTools extends ToolsRegistrar {
  getAll?: () => readonly { readonly name: string }[]
  restrict?: (filter: { readonly deny?: readonly string[] }) => () => void
  guard?: (fn: (exec: { readonly name: string }) => string | { readonly reason: string } | undefined) => () => void
}

const MANAGER_OWN_FALLBACK: Record<ManagerRole, readonly string[]> = {
  global: ['task_dispatch', 'task_list', 'task_question'],
  project: ['task_create', 'task_refactor', 'task_start', 'task_question', 'task_report', 'task_list'],
}

const MANAGER_ALLOWED_INHERITED: Record<ManagerRole, readonly string[]> = {
  // PTC 模式下模型只能直接调用 run_code，task_* 都要经程序里的 tools.<name> 调用；
  // guard 仍会检查程序内的每次嵌套调用，restrict 也禁止把 run_code 放进 deny，
  // 所以 run_code 本身必须放行，否则管理会话一个任务工具都调不到（2026-12-17 修）。
  global: ['run_code', 'ask_user_question'],
  project: ['run_code', 'ask_user_question', 'timeline_tree', 'timeline_tasks', 'timeline_pull', 'timeline_read', 'timeline_reply'],
}

// Baseline execution/shell/terminal/fs/browser tools denied even before root registries settle.
const MANAGER_STATIC_DENY: readonly string[] = [
  'bash', 'pwsh', 'read', 'write', 'edit', 'apply_patch', 'glob', 'grep',
  'terminal_open', 'terminal_send', 'terminal_read', 'terminal_close',
  'terminal_list', 'terminal_signal', 'user_terminal_list', 'user_terminal_read',
  'ego_wait', 'ego_cli', 'ego_navigate', 'ego_script', 'ego_click', 'ego_fill',
  'ego_snapshot', 'ego_screenshot', 'ego_js', 'ego_http', 'ego_cdp', 'ego_download',
  'subagent', 'subagent_fork', 'workflow', 'ralph', 'decompress',
]

function isManagerRole(role: ToolRole | undefined): role is ManagerRole {
  return role === 'global' || role === 'project'
}

/** Restrict manager presets (`global`/`project`) to their task tools (+ timeline for project) via deny-mask + guard. */
function installManagerToolRestriction(
  ctx: Context,
  tools: RestrictableTools,
  role: ManagerRole,
  ownNames: readonly string[],
): void {
  const allowed = new Set<string>([
    ...MANAGER_OWN_FALLBACK[role],
    ...ownNames,
    ...MANAGER_ALLOWED_INHERITED[role],
  ])

  if (typeof tools.guard === 'function') {
    const guardFn = tools.guard.bind(tools)
    ctx.effect(
      () => guardFn((exec) => (
        allowed.has(exec.name)
          ? undefined
          : {
              reason: `工具 "${exec.name}" 在任务台管理会话（role=${role}）中已被禁用；管理会话只负责编排与调度，请通过任务工具交给执行会话完成。`,
            }
      )),
      `task-manager: manager tool guard (${role})`,
    )
  }

  if (typeof tools.restrict !== 'function') return
  const restrictFn = tools.restrict.bind(tools)
  // Restricting on the preset scope with `deny` (never `allow`) keeps the preset's own task_* tools visible to child agents.
  const denied = new Set<string>(MANAGER_STATIC_DENY.filter((n) => !allowed.has(n)))
  let disposeRestrict: (() => void) | undefined
  let installedCount = -1
  let syncing = false
  let disposed = false

  const syncMask = (): void => {
    if (syncing || disposed) return
    syncing = true
    try {
      if (typeof tools.getAll === 'function') {
        try {
          for (const entry of tools.getAll()) {
            if (entry.name !== 'run_code' && !allowed.has(entry.name)) {
              denied.add(entry.name)
            }
          }
        } catch {
          // Root tool registry may not be selected yet during early boot; tools/change will re-sync.
        }
      }
      if (denied.size === installedCount || denied.size === 0) return
      const prev = disposeRestrict
      disposeRestrict = restrictFn({ deny: [...denied] })
      prev?.()
      installedCount = denied.size
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      process.stderr.write(`[task-manager] failed to restrict manager tools (${role}): ${message}\n`)
    } finally {
      syncing = false
    }
  }

  syncMask()
  if (typeof ctx.on === 'function') {
    ctx.on('tools/change' as never, syncMask as never, { global: true } as never)
  }
  ctx.effect(() => () => {
    disposed = true
    disposeRestrict?.()
    disposeRestrict = undefined
  }, `task-manager: manager tool restriction (${role})`)
}

/** Register the role-filtered task tools into the caller tools scope. */
export async function apply(ctx: Context, config?: ToolsEntryConfig): Promise<void> {
  // Lazy lookup, never `inject`: an unresolvable host service must not stall the preset row.
  const host = ctx.get(TASK_MANAGER_SERVICE) as CoreCaller | undefined
  let core: CoreCaller
  if (host === undefined) {
    const lease = leaseCore({ stateDir: config?.stateDir })
    lease.hostRequest(createHostBridge(hostServicesFromContext(ctx as never)), 'tools')
    core = lease.client
    ctx.effect(() => () => {
      void lease.release()
    }, 'task-manager: core lease')
  } else {
    core = host
  }
  state.core = host === undefined ? 'leased' : 'host'
  const tools = ctx.tools as unknown as RestrictableTools
  let registeredNames: string[] = []
  try {
    registeredNames = await registerTaskTools(
      tools,
      core,
      (factory, label) => ctx.effect(factory, label),
      config?.role,
    )
    delete state.unavailable
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    state.unavailable = message
    process.stderr.write(`[task-manager] task tools are unavailable in this session: ${message}\n`)
  }
  if (isManagerRole(config?.role)) {
    installManagerToolRestriction(ctx, tools, config.role, registeredNames)
  }
}
