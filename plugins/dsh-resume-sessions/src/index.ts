/**
 * `dsh-resume-sessions` — thin DSH Cordis boundary backed by the Rust core
 * (`rust/`). Observes `session/event` and host startup readiness, and delegates
 * config validation, SQLite tracking, event disposition, sweep selection, and
 * goal/writer-held checks to `ResumeCoreClient`.
 *
 * @module dsh-resume-sessions
 */
import { randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-session'
import {
  ResumeCoreClient,
  resolveConfig,
  resolveDefaultCore,
  type Config,
  type EventAction,
  type LiveAgent,
  type ResolvedConfig,
  type ResumeCoreOptions,
  type ResumeSelection,
  type StoredHeader,
} from './core.ts'

export {
  ResumeCoreClient,
  resolveConfig,
  resolveDefaultCore,
  type Config,
  type EventAction,
  type LiveAgent,
  type ResolvedConfig,
  type ResumeCoreOptions,
  type ResumeSelection,
  type StoredHeader,
}

export const name = 'resume-sessions'

/** The Session store dispatches the turn boundaries this plugin tracks. */
export const inject = ['sessions'] as const

/** The Harness-home path resolver `app-boot` provides. */
type HomePath = (...segments: string[]) => string

/** The launcher-provided successful-startup signal. */
export interface AppReady {
  onReady(listener: () => void): () => void
}

/** The loader-readiness slice: `await` settles the whole plugin tree. */
export interface LoaderSlice {
  await(): Promise<unknown>
}

/** The stored header fields this plugin reads. */
export interface ResumeHeader {
  readonly origin?: string
  readonly parentSession?: string
}

/** A stored session header, as the persistence listing reports it. */
export interface PersistenceSnapshot {
  readonly header: ResumeHeader & { readonly id: string }
}

/** The persistence list slice the sweep needs. */
export interface PersistenceSlice {
  list(): Promise<readonly PersistenceSnapshot[]>
}

/** A live conversation this plugin can wake; only the delivery state and method are used. */
export interface ResumeTarget {
  followup(message: unknown): void
  /** The loop's liveness flag: `running` covers maintenance, `idle` has no driver. */
  readonly status?: string
}

/** The cold-resume slice, the same one a reply delivery uses. */
export interface SessionControllerSlice {
  resolveAgent(sessionId: string): Promise<{ agent?: ResumeTarget; error?: unknown }>
}

interface SubagentsSlice {
  prompt(request: {
    requestId: string
    childSessionId: string
    delivery: 'queue'
    content: { type: 'text'; text: string }[]
  }, signal: AbortSignal): Promise<unknown>
}

/** The archive set the sweep honors. */
interface WorkspaceSlice {
  readonly archivedSessionIds: readonly string[]
}

/** The live goal view the sweep honors. */
interface GoalsSlice {
  get(agent: ResumeTarget): { readonly phase: string } | undefined
}

/** The Agents registry slice: only a live agent whose turn is `running` skips resume. */
interface AgentsSlice {
  get(sessionId: string): { readonly status?: string } | undefined
}

/** A `turn/end` reason, forwarded verbatim to the Rust core. */
export interface TurnEndReason {
  readonly kind: string
  readonly reason?: { readonly kind?: string }
}

function renderThrown(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function resumeMessage(prompt: string): unknown {
  return Object.freeze({
    id: randomUUID(),
    role: 'user' as const,
    content: [{ type: 'text' as const, text: prompt }],
    source: { kind: name },
  })
}

function reportWrite(ctx: Context, write: Promise<unknown>): void {
  void write.catch((error: unknown) => {
    ctx.logger.warn(`resume-sessions: could not persist the in-progress set: ${renderThrown(error)}`)
  })
}

async function retire(ctx: Context, core: ResumeCoreClient, id: string): Promise<void> {
  try {
    await core.drop(id)
  } catch (error: unknown) {
    ctx.logger.warn(`resume-sessions: could not retire conversation "${id}": ${renderThrown(error)}`)
  }
}

/** Check writer-held via Rust core; returns `'held' | 'other' | 'abort'` so core failures fail-safe. */
async function classifyResolveError(
  ctx: Context,
  core: ResumeCoreClient,
  id: string,
  error: unknown,
  signal: AbortSignal,
): Promise<'held' | 'other' | 'abort'> {
  if (signal.aborted) return 'abort'
  try {
    const held = await core.isWriterHeldError(error)
    if (signal.aborted) return 'abort'
    return held ? 'held' : 'other'
  } catch (checkError: unknown) {
    if (!signal.aborted) {
      ctx.logger.warn(`resume-sessions: could not classify error for "${id}"; keeping row: ${renderThrown(checkError)}`)
    }
    return 'abort'
  }
}

/** Check whether a live agent still needs boot resume; returns `'abort'` fail-safe on core errors. */
async function checkLiveNeedsResume(
  ctx: Context,
  core: ResumeCoreClient,
  id: string,
  status: string | undefined,
  signal: AbortSignal,
): Promise<'resume' | 'running' | 'abort'> {
  if (signal.aborted) return 'abort'
  try {
    const needs = await core.liveAgentNeedsResume(status)
    if (signal.aborted) return 'abort'
    return needs ? 'resume' : 'running'
  } catch (error: unknown) {
    if (!signal.aborted) {
      ctx.logger.warn(`resume-sessions: could not check agent status for "${id}"; keeping row: ${renderThrown(error)}`)
    }
    return 'abort'
  }
}

/**
 * Resume one tracked conversation and deliver the follow-up message.
 * Preserves the row when the session already has a `running` agent, the sweep
 * aborts, or `resolveAgent` reports a writer-held lock; retires immediately
 * before `followup(...)` and restores on abort between retire and delivery.
 */
export async function resumeOne(
  ctx: Context,
  core: ResumeCoreClient,
  controller: SessionControllerSlice,
  id: string,
  prompt: string,
  signal: AbortSignal,
  rootId = id,
): Promise<void> {
  // Running live session (HMR reload or opened during delayMs): preserve its row.
  // An idle or status-less live agent (e.g. startup hook seed) still needs resume.
  const agents = ctx.get('agents') as AgentsSlice | undefined
  const preLive = agents?.get(id)
  if (preLive !== undefined) {
    const preDecision = await checkLiveNeedsResume(ctx, core, id, preLive.status, signal)
    if (preDecision === 'abort') return
    if (preDecision === 'running') {
      ctx.logger.info(`resume-sessions: conversation "${id}" already has a live agent; leaving it to its own turn`)
      return
    }
  }
  if (signal.aborted) return

  let resolved: { agent?: ResumeTarget; error?: unknown }
  try {
    const root = rootId === id ? undefined : agents?.get(rootId) as ResumeTarget | undefined
    resolved = root ? { agent: root } : await controller.resolveAgent(rootId)
  } catch (error: unknown) {
    const kind = await classifyResolveError(ctx, core, id, error, signal)
    if (kind === 'abort') return
    if (kind === 'held') {
      ctx.logger.warn(`resume-sessions: conversation "${id}" is held by another writer; keeping row for a later boot`)
      return
    }
    ctx.logger.warn(`resume-sessions: conversation "${id}" failed to resume: ${renderThrown(error)}`)
    await retire(ctx, core, id)
    return
  }

  if (signal.aborted) return

  if (resolved.error !== undefined || resolved.agent === undefined) {
    const kind = await classifyResolveError(ctx, core, id, resolved.error, signal)
    if (kind === 'abort') return
    if (kind === 'held') {
      ctx.logger.warn(`resume-sessions: conversation "${id}" is held by another writer; keeping row for a later boot`)
      return
    }
    ctx.logger.warn(`resume-sessions: could not resume conversation "${id}": ${renderThrown(resolved.error ?? 'no agent')}`)
    await retire(ctx, core, id)
    return
  }

  const agent = resolved.agent
  // A live agent stays untouched while its turn runs; an idle one is what a
  // startup seed or a finished turn leaves behind, and still needs the delivery.
  const status = rootId === id ? agent.status : agents?.get(id)?.status
  const liveDecision = await checkLiveNeedsResume(ctx, core, id, status, signal)
  if (liveDecision === 'abort') return
  if (liveDecision === 'running') {
    ctx.logger.info(`resume-sessions: conversation "${id}" already has a live agent; leaving it to its own turn`)
    return
  }

  const goals = ctx.get('goals') as GoalsSlice | undefined
  let phase: string | undefined
  try {
    phase = goals?.get(agent)?.phase
  } catch (error: unknown) {
    // A goal that cannot be read is not permission to spend another model call.
    ctx.logger.warn(`resume-sessions: could not read the goal of conversation "${id}": ${renderThrown(error)}`)
    await retire(ctx, core, id)
    return
  }

  let blocked: boolean
  try {
    blocked = await core.goalBlocksResume(phase)
  } catch (error: unknown) {
    if (!signal.aborted) {
      ctx.logger.warn(`resume-sessions: could not check goal phase for "${id}": ${renderThrown(error)}`)
    }
    return
  }
  if (signal.aborted) return
  if (blocked) {
    ctx.logger.info(`resume-sessions: conversation "${id}" has a ${phase} goal; leaving it stopped`)
    await retire(ctx, core, id)
    return
  }

  await retire(ctx, core, id)
  if (signal.aborted) {
    // Restore the row if teardown aborted between retire and delivery.
    await core.keep(id).catch(() => {})
    return
  }
  try {
    if (rootId === id) {
      agent.followup(resumeMessage(prompt))
    } else {
      const subagents = ctx.get('subagents') as SubagentsSlice | undefined
      if (!subagents?.prompt) throw new Error('subagent service unavailable')
      await subagents.prompt({
        requestId: randomUUID(), childSessionId: id, delivery: 'queue',
        content: [{ type: 'text', text: prompt }],
      }, signal)
    }
    ctx.logger.info(`resume-sessions: resumed conversation "${id}"`)
  } catch (error: unknown) {
    if (signal.aborted) await core.keep(id).catch(() => {})
    ctx.logger.warn(`resume-sessions: conversation "${id}" failed to deliver follow-up: ${renderThrown(error)}`)
  }
}

/**
 * Resume tracked conversations once, serially, spaced by `delayMs`.
 */
export async function sweep(
  ctx: Context,
  core: ResumeCoreClient,
  delayMs: number,
  prompt: string,
  signal: AbortSignal,
): Promise<void> {
  if (signal.aborted) return
  const tracked = await core.list()
  if (signal.aborted || tracked.length === 0) return
  const persistence = ctx.get('sessionPersistence') as PersistenceSlice | undefined
  const controller = ctx.get('sessionController') as SessionControllerSlice | undefined
  if (persistence === undefined || controller === undefined) {
    ctx.logger.warn('resume-sessions: this composition cannot resolve stored conversations; keeping the in-progress set for a later boot')
    return
  }
  const snapshots = await persistence.list()
  if (signal.aborted) return
  const byId = new Map(snapshots.map(({ header }) => [header.id, header]))

  let archivedIds: string[] = []
  try {
    const workspaceRegistry = (ctx.get('workspaceRegistry') ?? ctx.get('workspace')) as WorkspaceSlice | undefined
    if (workspaceRegistry !== undefined) {
      archivedIds = [...(workspaceRegistry.archivedSessionIds ?? [])]
    }
  } catch (error: unknown) {
    ctx.logger.warn(`resume-sessions: could not read archived sessions; proceeding without archive filter: ${renderThrown(error)}`)
  }

  const agents = ctx.get('agents') as AgentsSlice | undefined
  const liveAgents: LiveAgent[] = []
  if (agents !== undefined) {
    for (const id of tracked) {
      const live = agents.get(id)
      if (live !== undefined) {
        liveAgents.push({
          id,
          ...(live.status !== undefined ? { status: live.status } : {}),
        })
      }
    }
  }

  const archived = new Set(archivedIds)
  const roots = new Map<string, string>()
  const headers: StoredHeader[] = []
  for (const id of tracked) {
    const header = byId.get(id)
    if (!header) continue
    let root = header
    const seen = new Set<string>()
    while (root.origin === 'subagent') {
      if (!root.parentSession || seen.has(root.id) || archived.has(root.id)) break
      seen.add(root.id)
      const parent = byId.get(root.parentSession)
      if (!parent) break
      root = parent
    }
    if (root.origin === 'subagent' || archived.has(root.id)) continue
    roots.set(id, root.id)
    headers.push({ id, ...(header.origin !== undefined ? { origin: header.origin } : {}) })
  }
  const selected = await core.selectResumes({ headers, archivedIds: [], liveAgents })
  if (signal.aborted) return
  try {
    // A new turn may have started while persistence.list() was in flight.
    const initial = new Set(tracked)
    await core.dropAll(selected.drop.filter(id => initial.has(id)))
  } catch (error: unknown) {
    ctx.logger.warn(`resume-sessions: could not retire un-resumable rows: ${renderThrown(error)}`)
  }

  for (const [index, id] of selected.resume.entries()) {
    if (signal.aborted) return
    if (index > 0 && delayMs > 0) {
      if (!await sleep(delayMs, undefined, { signal }).then(() => true, () => false)) return
    }
    if (signal.aborted) return
    await resumeOne(ctx, core, controller, id, prompt, signal, roots.get(id))
  }
}

/**
 * Run the boot sweep once the application is ready: the launcher signal when
 * present, otherwise Loader settlement.
 */
export function scheduleSweep(ctx: Context, start: () => void): () => void {
  const ready = ctx.get('appReady') as AppReady | undefined
  if (ready !== undefined) return ready.onReady(start)
  const loader = ctx.get('loader') as LoaderSlice | undefined
  if (loader === undefined) {
    start()
    return () => {}
  }
  let cancelled = false
  void loader.await().then(() => { if (!cancelled) start() }, () => {})
  return () => { cancelled = true }
}

/**
 * Track turn boundaries and, after a successful startup, resume what the last
 * process left unfinished.
 */
export function apply(ctx: Context, config: Config = {}): void {
  const resolved = resolveConfig(config)
  const home = ctx.get('dshHomePath') as HomePath | undefined
  const dbPath = resolved.dbPath ?? home?.('resume-sessions.db')
  if (dbPath === undefined) {
    ctx.logger.warn('resume-sessions: this composition has no Harness home path; tracking nothing')
    return
  }
  const core = new ResumeCoreClient(dbPath)

  ctx.effect(() => {
    const disposeEvents = ctx.on('session/event', (session, event) => {
      if (event.type !== 'turn/start' && event.type !== 'turn/end') return
      const reason = event.type === 'turn/end' ? event.data.reason : undefined
      reportWrite(
        ctx,
        core.recordSessionEvent({
          sessionId: session.id,
          origin: session.header.origin,
          eventType: event.type,
          reason,
          nowMs: Date.now(),
        }),
      )
    })

    const lifetime = new AbortController()
    let started: Promise<void> | undefined
    let cancel: () => void = () => {}

    if (resolved.enabled) {
      const start = (): void => {
        if (lifetime.signal.aborted) return
        started = sweep(ctx, core, resolved.delayMs, resolved.prompt, lifetime.signal).catch((error: unknown) => {
          ctx.logger.warn(`resume-sessions: boot sweep failed: ${renderThrown(error)}`)
        })
      }
      cancel = scheduleSweep(ctx, start)
    }

    return async () => {
      cancel()
      lifetime.abort()
      await started
      disposeEvents()
      await core.close()
    }
  }, 'resume-sessions: tracking and boot sweep')
}
