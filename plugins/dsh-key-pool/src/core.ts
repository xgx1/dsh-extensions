/**
 * Thin supervisor for the Rust core sidecar (dsh-key-pool-core).
 *
 * The Rust core owns the whole local auto-router service (HTTP /v1 proxy, /status,
 * quota polling, usage ledger, login checks). This module owns only path resolution,
 * process spawn/restart/shutdown, and forwarding the child's log lines.
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

export interface ConfigPaths { configPath: string; extraConfigPath?: string }

export interface ConfigPathInput { configPath?: string; extraConfigPath?: string }

export interface SupervisorOptions {
  core: string
  configPath: string
  extraConfigPath?: string
  env?: Record<string, string>
  restartDelayMs?: number
  maxRestartDelayMs?: number
  stopTimeoutMs?: number
  spawnFn?: typeof spawn
  log?: (line: string) => void
  warn?: (line: string) => void
}

function nonEmpty(value: string | undefined): string | undefined {
  const trimmed = value?.trim()
  return trimmed ? trimmed : undefined
}

const MAX_LINE_CHARS = 4000
const STABLE_RESET_MS = 60_000

/** Resolve the Rust core binary, honoring win32 .exe and CARGO_TARGET_DIR. */
export function resolveCorePath(env: NodeJS.ProcessEnv = process.env): string {
  const binName = process.platform === 'win32' ? 'dsh-key-pool-core.exe' : 'dsh-key-pool-core'
  const local = fileURLToPath(new URL('../rust/target/release/' + binName, import.meta.url))
  const targetDir = nonEmpty(env.CARGO_TARGET_DIR)
  if (targetDir !== undefined) {
    const fromEnv = join(targetDir, 'release', binName)
    if (existsSync(fromEnv) || !existsSync(local)) return fromEnv
  }
  return local
}

/** Resolve the auto-router JSON config path and optional extra pool config. */
export function resolveConfigPaths(config: ConfigPathInput = {}, env: NodeJS.ProcessEnv = process.env): ConfigPaths {
  // DSH_HOME differs per instance (lizi-ai runs with its own home); the Rust core resolves
  // its state/pins/usage under the same base.
  const dshHome = nonEmpty(env.DSH_HOME)
  const defaultConfig = dshHome !== undefined
    ? join(dshHome, 'bin', 'auto-router.json')
    : join(homedir(), '.dsh', 'bin', 'auto-router.json')
  const configPath = nonEmpty(config.configPath) ?? nonEmpty(env.AUTO_ROUTER_CONFIG) ?? defaultConfig
  const extra = nonEmpty(config.extraConfigPath) ?? nonEmpty(env.AUTO_ROUTER_EXTRA)
  return extra !== undefined ? { configPath, extraConfigPath: extra } : { configPath }
}

/** Supervises one long-running Rust core child process with restart-on-crash. */
export class CoreSupervisor {
  private readonly core: string
  private readonly configPath: string
  private readonly extraConfigPath: string | undefined
  private readonly env: Record<string, string> | undefined
  private readonly restartDelayMs: number
  private readonly maxRestartDelayMs: number
  private readonly stopTimeoutMs: number
  private readonly spawnFn: typeof spawn
  private readonly log: (line: string) => void
  private readonly warn: (line: string) => void
  private child: ChildProcess | undefined
  private closing = false
  private restartTimer: NodeJS.Timeout | undefined
  private restartDelay: number
  private startedAt = 0
  private outBuf = ''
  private errBuf = ''

  constructor(options: SupervisorOptions) {
    this.core = options.core
    this.configPath = options.configPath
    this.extraConfigPath = options.extraConfigPath
    this.env = options.env
    this.restartDelayMs = options.restartDelayMs ?? 3000
    this.maxRestartDelayMs = options.maxRestartDelayMs ?? 30_000
    this.stopTimeoutMs = options.stopTimeoutMs ?? 2000
    this.spawnFn = options.spawnFn ?? spawn
    this.log = options.log ?? (() => {})
    this.warn = options.warn ?? (() => {})
    this.restartDelay = this.restartDelayMs
  }

  /** Whether a child process handle currently exists. */
  get running(): boolean { return this.child !== undefined }

  /** Start (or restart) the child process. Never throws. */
  start(): void {
    if (this.closing || this.child !== undefined) return
    const args = ['--config', this.configPath]
    if (this.extraConfigPath !== undefined) args.push('--extra', this.extraConfigPath)
    const env: NodeJS.ProcessEnv = { ...process.env, AUTO_ROUTER_NODE: process.execPath, ...(this.env ?? {}) }
    let child: ChildProcess
    try {
      child = this.spawnFn(this.core, args, { env, stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (error) {
      this.warn('key-pool-core: spawn failed: ' + String(error))
      this.scheduleRestart()
      return
    }
    this.child = child
    this.startedAt = Date.now()
    child.stdout?.setEncoding('utf8')
    child.stderr?.setEncoding('utf8')
    child.stdout?.on('data', (chunk: string) => { this.outBuf += chunk; this.drainLines(true) })
    child.stderr?.on('data', (chunk: string) => { this.errBuf += chunk; this.drainLines(false) })
    child.once('error', (error) => { this.warn('key-pool-core: child error: ' + String(error)) })
    child.once('close', (code, signal) => {
      this.flushBuffers()
      if (this.child === child) this.child = undefined
      if (this.closing) return
      this.warn('key-pool-core: exited code=' + String(code) + ' signal=' + String(signal))
      if (Date.now() - this.startedAt >= STABLE_RESET_MS) this.restartDelay = this.restartDelayMs
      this.scheduleRestart()
    })
  }

  /** Stop supervising and terminate the child (SIGTERM, then SIGKILL after grace). */
  async stop(): Promise<void> {
    this.closing = true
    if (this.restartTimer !== undefined) { clearTimeout(this.restartTimer); this.restartTimer = undefined }
    const child = this.child
    if (child === undefined) return
    await new Promise<void>((resolve) => {
      let settled = false
      const finish = (): void => {
        if (settled) return
        settled = true
        clearTimeout(killTimer)
        resolve()
      }
      const killTimer = setTimeout(() => { try { child.kill('SIGKILL') } catch { /* already gone */ } }, this.stopTimeoutMs)
      killTimer.unref?.()
      child.once('close', finish)
      try { child.kill('SIGTERM') } catch { finish() }
    })
    if (this.child === child) this.child = undefined
    this.flushBuffers()
  }

  private scheduleRestart(): void {
    if (this.closing || this.restartTimer !== undefined) return
    const delay = this.restartDelay
    this.restartDelay = Math.min(this.maxRestartDelayMs, Math.max(this.restartDelayMs, Math.round(this.restartDelay * 2)))
    this.warn('key-pool-core: restarting in ' + String(delay) + 'ms')
    this.restartTimer = setTimeout(() => {
      this.restartTimer = undefined
      this.start()
    }, delay)
    this.restartTimer.unref?.()
  }

  private drainLines(isStdout: boolean): void {
    const source = isStdout ? 'outBuf' : 'errBuf'
    let buf = this[source]
    let idx = buf.indexOf('\n')
    while (idx >= 0) {
      this.emitLine(buf.slice(0, idx), isStdout)
      buf = buf.slice(idx + 1)
      idx = buf.indexOf('\n')
    }
    if (buf.length > MAX_LINE_CHARS) { this.emitLine(buf, isStdout); buf = '' }
    this[source] = buf
  }

  private flushBuffers(): void {
    if (this.outBuf) { this.emitLine(this.outBuf, true); this.outBuf = '' }
    if (this.errBuf) { this.emitLine(this.errBuf, false); this.errBuf = '' }
  }

  private emitLine(line: string, isStdout: boolean): void {
    const text = line.trimEnd()
    if (!text) return
    this[isStdout ? 'log' : 'warn'](text.length > MAX_LINE_CHARS ? text.slice(0, MAX_LINE_CHARS) : text)
  }
}
