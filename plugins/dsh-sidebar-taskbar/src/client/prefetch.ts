/** Bounded, staggered retention queue keeping visible task-bar sessions warm for instant switches. */
import type { SessionId } from '@deepseek-ai/dsh-session'

export const PREFETCH_MAX = 25
export const PREFETCH_CONCURRENCY = 2
export const PREFETCH_STAGGER_MS = 40

export interface RetainedSessionRef {
  readonly ready: Promise<unknown>
  release(): void
}

export interface TaskBarPrefetcherOptions {
  readonly max?: number
  readonly concurrency?: number
  readonly staggerMs?: number
}

export class TaskBarPrefetcher {
  private readonly held = new Map<SessionId, RetainedSessionRef>()
  private readonly inFlight = new Set<SessionId>()
  private queue: SessionId[] = []
  private timer: ReturnType<typeof setTimeout> | undefined
  private disposed = false
  private readonly max: number
  private readonly concurrency: number
  private readonly staggerMs: number

  constructor(
    private readonly retain: (id: SessionId) => RetainedSessionRef,
    options: TaskBarPrefetcherOptions = {},
  ) {
    this.max = options.max ?? PREFETCH_MAX
    this.concurrency = options.concurrency ?? PREFETCH_CONCURRENCY
    this.staggerMs = options.staggerMs ?? PREFETCH_STAGGER_MS
  }

  sync(orderedIds: readonly SessionId[], ready: boolean): void {
    if (this.disposed || !ready) return
    const wanted: SessionId[] = []
    const wantedSet = new Set<SessionId>()
    for (const id of orderedIds) {
      if (wantedSet.has(id)) continue
      wantedSet.add(id)
      wanted.push(id)
      if (wanted.length >= this.max) break
    }
    for (const [id, ref] of [...this.held]) {
      if (wantedSet.has(id)) continue
      this.held.delete(id)
      this.inFlight.delete(id)
      ref.release()
    }
    this.queue = wanted.filter(id => !this.held.has(id) && !this.inFlight.has(id))
    this.pump()
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    if (this.timer !== undefined) {
      clearTimeout(this.timer)
      this.timer = undefined
    }
    this.queue = []
    this.inFlight.clear()
    for (const ref of this.held.values()) ref.release()
    this.held.clear()
  }

  private pump(): void {
    if (this.disposed) return
    while (this.inFlight.size < this.concurrency && this.queue.length > 0) {
      const id = this.queue.shift()!
      if (this.held.has(id) || this.inFlight.has(id)) continue
      let ref: RetainedSessionRef
      try {
        ref = this.retain(id)
      } catch {
        continue
      }
      this.held.set(id, ref)
      this.inFlight.add(id)
      void ref.ready.catch(() => {}).finally(() => {
        this.inFlight.delete(id)
        if (this.disposed || this.queue.length === 0) return
        if (this.staggerMs <= 0) {
          this.pump()
          return
        }
        if (this.timer !== undefined) return
        this.timer = setTimeout(() => {
          this.timer = undefined
          this.pump()
        }, this.staggerMs)
      })
    }
  }
}
