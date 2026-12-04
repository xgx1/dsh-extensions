/**
 * Turso-backed in-progress set: one file (`resume.db`) under the Harness
 * home, one row per session whose turn had not ended when the host stopped.
 *
 * The set is kept out of the Session logs on purpose: answering "which sessions
 * were mid-turn" from the logs at boot would mean reading every stored log, while
 * the live listener already knows the answer at the moment it changes.
 */
import { connect, type Database } from '@tursodatabase/database'
import { mkdir } from 'node:fs/promises'
import { dirname } from 'node:path'

/** Table DDL: membership only, one row per in-progress session. */
const CREATE_TABLE = `CREATE TABLE IF NOT EXISTS active (
  session_id TEXT PRIMARY KEY
) STRICT`

/**
 * Open the database, creating its directory and the `active` table.
 * Closes the handle if initialization fails so no descriptor leaks.
 * @param path - the database file, created owner-only when missing.
 * @returns the open connection.
 */
async function openDatabase(path: string): Promise<Database> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  const db = await connect(path)
  try {
    await db.exec('PRAGMA busy_timeout = 5000')
    await db.exec('PRAGMA journal_mode = WAL')
    await db.exec(CREATE_TABLE)
  } catch (error: unknown) {
    await db.close().catch(() => {})
    throw error
  }
  return db
}

/** The Turso in-progress set. Operations are serialized in submission order. */
export class ActiveStore {
  private readonly ready: Promise<Database>
  /** Tail of the serialized queue: reads and writes never land out of order. */
  private queue: Promise<void> = Promise.resolve()
  private closed = false
  private closing: Promise<void> | undefined

  /**
   * @param path - the database file to keep the in-progress set in.
   */
  constructor(path: string) {
    this.ready = openDatabase(path)
    // Every operation re-awaits `ready`, so an open failure surfaces to its caller.
    this.ready.catch(() => {})
  }

  /**
   * Read every tracked session id, serialized behind prior mutations.
   * @returns the ids, in no promised order.
   */
  list(): Promise<string[]> {
    return this.serialize(async () => {
      const db = await this.ready
      const statement = await db.prepare('SELECT session_id FROM active')
      const rows: unknown[] = await statement.all()
      return rows.map((value) => {
        const row = value as { session_id?: unknown }
        if (typeof row.session_id !== 'string') throw new Error('resume database row does not match the active layout')
        return row.session_id
      })
    })
  }

  /**
   * Record one session as in progress. Idempotent.
   * @param sessionId - the session whose turn started.
   */
  keep(sessionId: string): Promise<void> {
    return this.serialize(async () => {
      const db = await this.ready
      await (await db.prepare('INSERT OR REPLACE INTO active (session_id) VALUES (?)')).run(sessionId)
    })
  }

  /**
   * Drop one session from the set. Idempotent.
   * @param sessionId - the session whose turn ended, or that needs no resume.
   */
  drop(sessionId: string): Promise<void> {
    return this.serialize(async () => {
      const db = await this.ready
      await (await db.prepare('DELETE FROM active WHERE session_id = ?')).run(sessionId)
    })
  }

  /**
   * Retire every tracked session the boot sweep will handle differently, in one
   * write, so a restart does not turn into one round trip per row.
   * @param sessionIds - rows to remove; absent rows are ignored.
   */
  async dropAll(sessionIds: readonly string[]): Promise<void> {
    if (this.closed) throw new Error('ActiveStore is closed')
    if (sessionIds.length === 0) return
    await this.serialize(async () => {
      const db = await this.ready
      await db.exec('BEGIN IMMEDIATE')
      try {
        const statement = await db.prepare('DELETE FROM active WHERE session_id = ?')
        for (const id of sessionIds) await statement.run(id)
        await db.exec('COMMIT')
      } catch (error: unknown) {
        try {
          await db.exec('ROLLBACK')
        } catch {
          // Preserve the original failure if rollback also fails.
        }
        throw error
      }
    })
  }

  /**
   * Release the connection. Idempotent: rejects any new operations submitted
   * after `close()` begins, drains already-queued work, then closes the database.
   * @returns resolution after the connection is closed.
   */
  close(): Promise<void> {
    if (this.closing !== undefined) return this.closing
    this.closed = true
    this.closing = (async () => {
      await this.queue.catch(() => {})
      const db = await this.ready.catch(() => undefined)
      await db?.close()
    })()
    return this.closing
  }

  /**
   * Run one operation past every previously submitted operation.
   * Rejects immediately if the store is already closing or closed.
   */
  private serialize<T>(work: () => Promise<T>): Promise<T> {
    if (this.closed) return Promise.reject(new Error('ActiveStore is closed'))
    const run = this.queue.then(work, work)
    this.queue = run.then(() => {}, () => {})
    return run
  }
}
