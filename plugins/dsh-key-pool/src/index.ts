/**
 * dsh-key-pool host bridge: thin Cordis entry that leases the Rust core
 * (the former auto-router service) and supervises its lifecycle. No business
 * logic lives in TypeScript; the browser panel (lib/client.js) polls the Rust
 * core's /status endpoint directly.
 */
import type { Context } from '@deepseek-ai/cordis'
import { CoreSupervisor, resolveConfigPaths, resolveCorePath } from './core.ts'

export { CoreSupervisor, resolveConfigPaths, resolveCorePath }
export type { ConfigPaths, ConfigPathInput, SupervisorOptions } from './core.ts'

export const name = 'dsh-key-pool'

/** Plugin configuration; every field is optional, so an empty row is valid. */
export interface Config {
  /** Path to the auto-router JSON config (default: $AUTO_ROUTER_CONFIG or ~/.dsh/bin/auto-router.json). */
  configPath?: string
  /** Optional extra pools/models JSON (default: auto-router.pools.json next to the config). */
  extraConfigPath?: string
  /** Optional Rust core binary override. */
  core?: string
  /** Extra environment variables merged into the core's env. */
  env?: Record<string, string>
  /** Delay before restarting a crashed core (ms), default 3000. */
  restartDelayMs?: number
  /** Set false to keep the plugin loaded without starting the core. */
  enabled?: boolean
}

/**
 * Install the core supervisor. Never throws synchronously: a missing binary or
 * failed spawn is logged and retried so the GUI keeps working.
 */
export function apply(ctx: Context, config: Config = {}): void {
  if (config.enabled === false) {
    ctx.logger.info('key-pool: disabled by config; Rust core not started')
    return
  }
  const paths = resolveConfigPaths(config)
  const supervisor = new CoreSupervisor({
    core: config.core ?? resolveCorePath(),
    configPath: paths.configPath,
    extraConfigPath: paths.extraConfigPath,
    env: config.env,
    restartDelayMs: config.restartDelayMs,
    log: (line) => ctx.logger.info(line),
    warn: (line) => ctx.logger.warn(line),
  })
  ctx.effect(() => {
    supervisor.start()
    return async () => { await supervisor.stop() }
  }, 'dsh-key-pool: supervise Rust core')
}
