/**
 * Host-side store for the finished group of the sidebar task bar: one
 * `taskbar.db` under the Harness home, one row per session the bar still
 * owes a look at. The Rust sidecar (`rust/`) owns the database; this module
 * only speaks its line-delimited JSON protocol over stdio. Classification and
 * dismissal rules stay in the client, so this owns durability alone — which
 * browser-local storage cannot give across browsers and host restarts.
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { mkdir } from 'node:fs/promises'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

/** The persisted finished-group state: the two sets the client folds. */
export interface DoneState {
  /** Sessions still listed in the finished group until closed. */
  readonly shown: readonly string[]
  /** Sessions whose current completion the bar already announced. */
  readonly unread: readonly string[]
}

/** One sidecar reply; `ok` decides which of the two bodies applies. */
type Reply =
  | { ok: true; shown?: string[]; unread?: string[] }
  | { ok: false; error: string }

/** One request waiting for its reply line. */
interface Waiter {
  resolve(line: string): void
  reject(error: Error): void
}

/** The built sidecar binary, resolved next to this module's package. */
const DEFAULT_CORE = fileURLToPath(new URL('../rust/target/release/dsh-sidebar-taskbar-core', import.meta.url))

/** Whether one reply body reports success. */
function failed(reply: Reply): string | undefined {
  return reply.ok ? undefined : reply.error
}

/**
 * The Rust sidecar's stdio client. Requests are answered in the order they are
 * sent, so one queue of waiters pairs each reply with its request. A sidecar
 * that died is respawned by the next request; the database keeps its state.
 */
export class DoneStore {
  private child: ChildProcessWithoutNullStreams | undefined
  /** Why the last spawn failed; the next request reports it instead of a bare exit. */
  private spawnError: Error | undefined
  /** Replies that arrived with no waiter left to take them. */
  private readonly replies: string[] = []
  /** Requests waiting for a reply, oldest first. */
  private readonly pending: Waiter[] = []
  private closing: Promise<void> | undefined

  /**
   * @param path - the database file the sidecar keeps the finished group in.
   * @param core - the sidecar binary; defaults to the built one in this package.
   */
  constructor(private readonly path: string, private readonly core: string = DEFAULT_CORE) {}

  /**
   * Read every stored session.
   * @returns the two sets, in no promised order.
   */
  async read(): Promise<DoneState> {
    const reply = await this.request({ cmd: 'read' })
    const error = failed(reply)
    if (error !== undefined) throw new Error('taskbar: read failed: ' + error)
    if (!reply.ok) throw new Error('taskbar: read failed')
    return { shown: reply.shown ?? [], unread: reply.unread ?? [] }
  }

  /**
   * Replace the stored sets with this state in one transaction.
   * @param state - the sets to keep; every other stored row is dropped.
   */
  async write(state: DoneState): Promise<void> {
    const reply = await this.request({ cmd: 'write', shown: state.shown, unread: state.unread })
    const error = failed(reply)
    if (error !== undefined) throw new Error('taskbar: write failed: ' + error)
  }

  /**
   * Stop the sidecar. Idempotent; the database is left openable by a restart.
   * @returns resolution after the process is gone or never started.
   */
  async close(): Promise<void> {
    this.closing ??= this.stop()
    await this.closing
  }

  /**
   * Send one request and await its reply.
   *
   * A sidecar that died while the request was in flight cannot answer it, so
   * that request fails and the next one starts a fresh sidecar; the host route
   * reports the failure rather than the bar silently persisting nothing.
   * @param body - the request payload.
   * @returns the sidecar's reply for that request.
   */
  private async request(body: Record<string, unknown>): Promise<Reply> {
    const child = this.ensureChild()
    const line = await this.exchange(child, JSON.stringify(body))
    return JSON.parse(line) as Reply
  }

  /**
   * Write one request line and read the reply line that answers it.
   * @param child - the live sidecar.
   * @param line - the serialized request.
   * @returns the serialized reply.
   */
  private exchange(child: ChildProcessWithoutNullStreams, line: string): Promise<string> {
    const ready = this.replies.shift()
    if (ready !== undefined) return Promise.resolve(ready)
    return new Promise<string>((resolve, reject) => {
      const waiter: Waiter = { resolve, reject }
      // A reply that arrives after the sidecar died cannot be trusted to
      // answer this request, so a failed write removes the waiter instead of
      // leaving it to take the next process's reply.
      const dropWaiter = (): void => {
        const at = this.pending.indexOf(waiter)
        if (at !== -1) this.pending.splice(at, 1)
        reject(new Error('taskbar: sidecar stdin closed'))
      }
      child.stdin.once('error', dropWaiter)
      this.pending.push(waiter)
      child.stdin.write(line + '\n')
    })
  }

  /**
   * Start the sidecar unless one is already live.
   * @returns the child to write to; a spawn failure surfaces on its first use.
   */
  private ensureChild(): ChildProcessWithoutNullStreams {
    if (this.child !== undefined) return this.child
    this.spawnError = undefined
    // The sidecar creates the directory too, but creating it here keeps its
    // stderr free of a first-run notice.
    void mkdir(dirname(this.path), { recursive: true, mode: 0o700 }).catch(() => {})
    const child = spawn(this.core, [this.path], { stdio: ['pipe', 'pipe', 'pipe'] })
    this.child = child
    let buffered = ''
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      buffered += chunk
      const lines = buffered.split('\n')
      buffered = lines.pop() ?? ''
      for (const line of lines) {
        if (line === '') continue
        const waiter = this.pending.shift()
        if (waiter === undefined) this.replies.push(line)
        else waiter.resolve(line)
      }
    })
    const drop = (): void => {
      if (this.child === child) this.child = undefined
      const reason = this.spawnError?.message ?? 'taskbar: sidecar exited'
      for (const waiter of this.pending.splice(0)) waiter.reject(new Error(reason))
    }
    child.once('exit', drop)
    child.once('error', (error: Error) => {
      // A missing binary is the usual cause; the caller's caller reports the
      // path so the fix (build the sidecar) is in the message.
      this.spawnError = new Error('taskbar: cannot start ' + this.core + ': ' + error.message)
      drop()
    })
    // A sidecar nobody reads would block on a full stderr pipe.
    child.stderr.resume()
    return child
  }

  /**
   * Ask the sidecar to exit and wait for it.
   * @returns resolution once the process is gone.
   */
  private async stop(): Promise<void> {
    const child = this.child
    if (child === undefined) return
    const exited = new Promise<void>((resolve) => { child.once('exit', () => { resolve() }) })
    child.stdin.end('{"cmd":"close"}\n')
    await exited
    this.child = undefined
  }
}
