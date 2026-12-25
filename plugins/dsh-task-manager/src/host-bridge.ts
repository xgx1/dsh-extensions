/**
 * dsh-task-manager — thin DSH callback bridge (8 callbacks per v0.8.0 contract).
 *
 * Every scheduling/routing/resume decision lives in Rust; this module only maps
 * inbound `host_req` calls to Cordis services.
 */
import { randomUUID } from 'node:crypto'

/** Structural slice of a live Agent (followup delivery + liveness status). */
export interface AgentLike {
  followup(message: unknown): void
  readonly status?: string
}

interface AgentsRegistry {
  get(sessionId: string): AgentLike | undefined
}

interface SessionHeaderLike {
  id?: string
  origin?: string
}

interface SessionLike {
  header?: SessionHeaderLike
}

interface SessionsLike {
  get(sessionId: string): SessionLike | undefined
}

interface SessionQueryLike {
  listSessions?(signal?: AbortSignal): Promise<readonly SessionLike[]>
  getListMetadata?(session: unknown): { lastPromptAt?: number | null } | undefined
}

interface SessionPersistenceLike {
  list(): Promise<readonly { readonly header: { readonly id: string; readonly origin?: string } }[]>
}

interface WorkspaceHandle {
  attachSession?(sessionId: string): Promise<void>
}

interface WorkspaceLike {
  path?: unknown
  title?: unknown
  record?: { path?: unknown; title?: unknown }
}

interface WorkspaceRegistryLike {
  create(path: string, title?: string): Promise<WorkspaceHandle>
  list?(): readonly WorkspaceLike[]
  readonly archivedSessionIds?: readonly string[]
  unarchiveSession?(sessionId: string): Promise<void>
}

interface ModelCatalogGroupLike {
  readonly id?: unknown
  readonly name?: unknown
  readonly models?: readonly { readonly id?: unknown; readonly name?: unknown }[]
}

interface SessionControllerLike {
  create?(request: { sessionId?: string; cwd: string; agentPreset: string }): Promise<{ sessionId?: string }>
  resolveAgent?(sessionId: string): Promise<{ agent?: AgentLike }>
  selectModel?(request: { sessionId: string; provider: string; model: string }): Promise<unknown>
}

/** Host service backing the `models/catalog` Remote (`ctx.modelController`). */
interface ModelControllerLike {
  catalog?(): Promise<{ readonly groups?: readonly ModelCatalogGroupLike[] }>
}

interface GoalsLike {
  get(agent: AgentLike): { readonly phase?: string } | undefined
}

interface TimelineTaskLike {
  readonly title?: unknown
  readonly status?: unknown
}

interface TimelineTreeLike {
  readonly id?: unknown
  readonly title?: unknown
  readonly tasks?: readonly TimelineTaskLike[]
}

interface TimelineStorageLike {
  stateOf?(session: SessionLike): { readonly view?: { readonly activeTreeId?: unknown; readonly trees?: readonly TimelineTreeLike[] } } | undefined
}

/** Lazy Cordis service lookups consumed by the host callbacks. */
export interface HostServices {
  agents?(): AgentsRegistry | undefined
  sessions?(): SessionsLike | undefined
  sessionQuery?(): SessionQueryLike | undefined
  sessionPersistence?(): SessionPersistenceLike | undefined
  sessionController?(): SessionControllerLike | undefined
  modelController?(): ModelControllerLike | undefined
  workspaces?(): WorkspaceRegistryLike | undefined
  goals?(): GoalsLike | undefined
  timeline?(): TimelineStorageLike | undefined
}

/** Bind lazy Cordis lookups from any host or session Context. */
export function hostServicesFromContext(ctx: { get(key: string): unknown }): HostServices {
  return {
    agents: () => ctx.get('agents') as never,
    sessions: () => ctx.get('sessions') as never,
    sessionQuery: () => ctx.get('sessionQuery') as never,
    sessionPersistence: () => ctx.get('sessionPersistence') as never,
    sessionController: () => ctx.get('sessionController') as never,
    modelController: () => ctx.get('modelController') as never,
    workspaces: () => (ctx.get('workspaceRegistry') ?? ctx.get('workspace')) as never,
    goals: () => ctx.get('goals') as never,
    timeline: () => ctx.get('timeline') as never,
  }
}

/** Raised when a callback dependency is missing or refused the work. */
export class HostError extends Error {
  readonly code: string
  constructor(code: string, message: string) {
    super(message)
    this.name = 'HostError'
    this.code = code
  }
}

function nonEmpty(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value : undefined
}

interface OutboundAttachmentLike {
  readonly kind?: unknown
  readonly attachment?: unknown
}

function outboundMessage(
  text: string,
  source: 'task-manager' | 'user',
  attachments: readonly OutboundAttachmentLike[] = [],
): unknown {
  const content: unknown[] = [{ type: 'text' as const, text }]
  for (const item of attachments) {
    if (item === null || typeof item !== 'object') continue
    if (item.kind === 'image') content.push({ type: 'image' as const, attachment: item.attachment })
    else if (item.kind === 'file') content.push({ type: 'file' as const, attachment: item.attachment })
  }
  return Object.freeze({
    id: randomUUID(),
    role: 'user' as const,
    content,
    source: { kind: source },
  })
}

/** Answer the 8 frozen Rust -> Node host callbacks via Cordis services. */
export function createHostBridge(services: HostServices): (method: string, params: unknown) => Promise<unknown> {
  const deliver = async (
    sessionId: string,
    text: string,
    source: 'task-manager' | 'user',
    attachments: readonly OutboundAttachmentLike[] = [],
  ): Promise<{ transport: 'live' | 'resumed' }> => {
    // Unarchive before followup so ArchivedSessionGate does not silently block resumed task sessions.
    const ws = services.workspaces?.()
    if (ws?.archivedSessionIds?.includes(sessionId) && typeof ws.unarchiveSession === 'function') {
      await ws.unarchiveSession(sessionId).catch(() => {})
    }
    const live = services.agents?.()?.get(sessionId)
    if (live !== undefined) {
      live.followup(outboundMessage(text, source, attachments))
      return { transport: 'live' }
    }
    const controller = services.sessionController?.()
    if (controller?.resolveAgent === undefined) {
      throw new HostError('DELIVERY_UNAVAILABLE', `session ${sessionId} is not live and this host cannot resume it`)
    }
    const resolved = await controller.resolveAgent(sessionId)
    if (resolved.agent === undefined) {
      throw new HostError('DELIVERY_UNAVAILABLE', `session ${sessionId} could not be resumed`)
    }
    resolved.agent.followup(outboundMessage(text, source, attachments))
    return { transport: 'resumed' }
  }

  return async (method: string, params: unknown): Promise<unknown> => {
    const p = (params ?? {}) as Record<string, unknown>
    switch (method) {
      case 'createSession': {
        const controller = services.sessionController?.()
        if (controller?.create === undefined) {
          throw new HostError('DELIVERY_UNAVAILABLE', 'this host cannot create sessions (sessionController.create is absent)')
        }
        const request: { sessionId?: string; cwd: string; agentPreset: string } = {
          cwd: String(p['cwd'] ?? ''),
          agentPreset: String(p['agentPreset'] ?? ''),
        }
        const sessionId = nonEmpty(p['sessionId'])
        if (sessionId !== undefined) request.sessionId = sessionId
        const created = await controller.create(request)
        const id = nonEmpty(created.sessionId)
        if (id === undefined) {
          throw new HostError('CREATION_FAILED', 'the session was created without an id')
        }
        return { sessionId: id }
      }
      case 'deliverMessage': {
        const source = p['source'] === 'user' ? 'user' : 'task-manager'
        const attachments = Array.isArray(p['attachments'])
          ? (p['attachments'] as OutboundAttachmentLike[])
          : []
        return await deliver(String(p['sessionId'] ?? ''), String(p['text'] ?? ''), source, attachments)
      }
      case 'probeSession': {
        const id = String(p['sessionId'] ?? '')
        const agent = services.agents?.()?.get(id)
        const live = agent !== undefined
        const status = nonEmpty(agent?.status)
        const session = services.sessions?.()?.get(id)
        const meta = session !== undefined ? services.sessionQuery?.()?.getListMetadata?.(session)?.lastPromptAt : undefined
        return {
          live,
          ...(status !== undefined ? { status } : {}),
          lastActivityMs: typeof meta === 'number' ? meta : null,
        }
      }
      case 'listWorkspaces': {
        const registry = services.workspaces?.()
        if (registry?.list === undefined) return { workspaces: [] }
        try {
          const workspaces = registry.list().map((row) => ({
            path: nonEmpty(row.record?.path) ?? nonEmpty(row.path) ?? null,
            title: nonEmpty(row.record?.title) ?? nonEmpty(row.title) ?? null,
          }))
          return { workspaces }
        } catch {
          return { workspaces: [] }
        }
      }
      case 'ensureWorkspaceSeat': {
        const registry = services.workspaces?.()
        if (registry === undefined) return {}
        const path = String(p['path'] ?? '')
        const title = nonEmpty(p['title'])
        const sessionIds = Array.isArray(p['sessionIds'])
          ? (p['sessionIds'] as unknown[]).filter((item): item is string => typeof item === 'string' && item !== '')
          : []
        try {
          const workspace = title === undefined ? await registry.create(path) : await registry.create(path, title)
          for (const sessionId of sessionIds) await workspace.attachSession?.(sessionId)
        } catch {
          // Seating is presentation only: never fail dispatch on seating errors.
        }
        return {}
      }
      case 'listStoredSessions': {
        const sessions: Array<{ id: string; origin?: string }> = []
        try {
          const persistence = services.sessionPersistence?.()
          if (persistence !== undefined) {
            for (const row of await persistence.list()) {
              const id = nonEmpty(row.header?.id)
              if (id === undefined) continue
              const origin = nonEmpty(row.header?.origin)
              sessions.push(origin === undefined ? { id } : { id, origin })
            }
            return { sessions }
          }
          const query = services.sessionQuery?.()
          if (query?.listSessions !== undefined) {
            for (const row of await query.listSessions()) {
              const id = nonEmpty(row.header?.id)
              if (id === undefined) continue
              const origin = nonEmpty(row.header?.origin)
              sessions.push(origin === undefined ? { id } : { id, origin })
            }
          }
        } catch {
          return { sessions: [] }
        }
        return { sessions }
      }
      case 'listArchivedSessions': {
        try {
          const raw = services.workspaces?.()?.archivedSessionIds
          const ids = Array.isArray(raw)
            ? raw.filter((id): id is string => typeof id === 'string' && id !== '')
            : []
          return { ids }
        } catch {
          return { ids: [] }
        }
      }
      case 'getGoalPhase': {
        const id = String(p['sessionId'] ?? '')
        const agent = services.agents?.()?.get(id)
        if (agent === undefined) return {}
        try {
          const phase = nonEmpty(services.goals?.()?.get(agent)?.phase)
          return phase === undefined ? {} : { phase }
        } catch {
          return {}
        }
      }
      case 'readTimelineProgress': {
        const timeline = services.timeline?.()
        const sessions = services.sessions?.()
        const rawIds = Array.isArray(p['sessionIds']) ? (p['sessionIds'] as unknown[]) : []
        if (timeline?.stateOf === undefined || sessions === undefined || rawIds.length === 0) {
          return { summaries: {} }
        }
        const summaries: Record<string, { treeTitle: string; done: number; total: number; currentStep?: string; currentStatus?: string }> = {}
        for (const raw of rawIds) {
          const sid = nonEmpty(raw)
          if (sid === undefined) continue
          const session = sessions.get(sid)
          if (session === undefined) continue
          try {
            const view = timeline.stateOf(session)?.view
            const trees = Array.isArray(view?.trees) ? view.trees : []
            if (trees.length === 0) continue
            const activeId = nonEmpty(view?.activeTreeId)
            const tree = (activeId !== undefined ? trees.find((tr) => tr.id === activeId) : undefined) ?? trees[trees.length - 1]
            if (tree === undefined) continue
            const rawTasks: readonly TimelineTaskLike[] = Array.isArray(tree.tasks) ? tree.tasks : []
            const activeTasks = rawTasks.filter((item) => item.status !== 'retired')
            if (activeTasks.length === 0) continue
            const done = activeTasks.filter((item) => item.status === 'done').length
            const focus = activeTasks.find((item) => item.status === 'active')
              ?? activeTasks.find((item) => item.status === 'blocked' || item.status === 'paused')
              ?? activeTasks.find((item) => item.status === 'pending')
              ?? activeTasks[activeTasks.length - 1]
            const currentStep = nonEmpty(focus?.title)
            const currentStatus = nonEmpty(focus?.status)
            summaries[sid] = {
              treeTitle: nonEmpty(tree.title) ?? '',
              done,
              total: activeTasks.length,
              ...(currentStep !== undefined ? { currentStep } : {}),
              ...(currentStatus !== undefined ? { currentStatus } : {}),
            }
          } catch {
            // Read-only enrichment: never break /state if timeline state is unavailable.
          }
        }
        return { summaries }
      }
      case 'selectModel': {
        const controller = services.sessionController?.()
        const sessionId = nonEmpty(p['sessionId'])
        const provider = nonEmpty(p['provider'])
        const model = nonEmpty(p['model'])
        if (controller?.selectModel === undefined) return { ok: false, error: 'this host cannot select a session model' }
        if (!sessionId || !provider || !model) return { ok: false, error: 'sessionId, provider and model are required' }
        try {
          await controller.selectModel({ sessionId, provider, model })
          return { ok: true }
        } catch (error) {
          // The task keeps running on the host default; the caller records that in model_history.
          return { ok: false, error: error instanceof Error ? error.message : String(error) }
        }
      }
      case 'listModelCatalog': {
        const controller = services.modelController?.()
        if (controller?.catalog === undefined) return { models: [] }
        try {
          const catalog = await controller.catalog()
          const groups = Array.isArray(catalog?.groups) ? catalog.groups : []
          const models: Array<{ route: string; provider: string; model: string; name: string; providerName: string }> = []
          for (const g of groups) {
            const provider = nonEmpty(g.id)
            if (provider === undefined) continue
            const providerName = nonEmpty(g.name) ?? provider
            const list = Array.isArray(g.models) ? g.models : []
            for (const m of list) {
              const model = nonEmpty(m.id)
              if (model === undefined) continue
              models.push({
                route: `${provider}/${model}`,
                provider,
                model,
                name: nonEmpty(m.name) ?? model,
                providerName,
              })
            }
          }
          return { models }
        } catch {
          return { models: [] }
        }
      }
      default:
        throw new HostError('INVALID_INPUT', `unknown host callback ${method}`)
    }
  }
}
