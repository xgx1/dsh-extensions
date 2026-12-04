/**
 * dsh-task-manager — the only DSH-contact surface left in TypeScript.
 *
 * The Rust core owns every decision; this file answers its 14 host callbacks by
 * talking to cordis services. Anything policy-shaped (identity checks, final
 * review clamping, reconcile, worktree allocation) lives in Rust, so a missing
 * DSH service degrades a single callback instead of the whole plugin.
 */
import { randomUUID } from 'node:crypto'

/** Structural slice of a live Agent (followup/wakeup delivery). */
export interface AgentLike {
  followup(message: unknown): void;
}

interface AgentsRegistry {
  get(sessionId: string): AgentLike | undefined;
}

interface SessionHeaderLike {
  id?: string;
  cwd?: string;
  createdAt?: number;
  origin?: string;
}

interface SessionLike {
  header?: SessionHeaderLike;
}

interface SessionRecordLike {
  header?: SessionHeaderLike;
}

interface SessionQueryLike {
  listSessions?(signal?: AbortSignal): Promise<SessionRecordLike[]>;
  readSession?(sessionId: string): Promise<{ events?: readonly unknown[] }>;
  getListMetadata?(session: unknown): { lastPromptAt?: number | null };
}

interface SessionsLike {
  get(sessionId: string): SessionLike | undefined;
}

interface WorkspaceHandle {
  attachSession?(sessionId: string): Promise<void>;
}

interface WorkspaceLike {
  path?: unknown;
  title?: unknown;
  record?: { path?: unknown; title?: unknown };
}

interface WorkspaceRegistryLike {
  create(path: string, title?: string): Promise<WorkspaceHandle>;
  list?(): WorkspaceLike[];
}

interface ModelCatalogLike {
  groups?: Array<{ id?: string; models?: Array<{ id?: string; name?: string }> }>;
}

interface SessionControllerLike {
  create?(request: { sessionId?: string; cwd?: string; workspaceId?: string; agentPreset?: string }): Promise<{ sessionId?: string }>;
  resolveAgent?(sessionId: string): Promise<{ agent?: AgentLike }>;
  selectModel?(request: { sessionId: string; provider: string; model: string }): Promise<unknown>;
  modelCatalog?(): Promise<ModelCatalogLike>;
}

interface SubagentsLike {
  startContinuable?(spec: unknown): Promise<unknown>;
  followup?(parent: unknown, sessionId: string, content: unknown, options?: unknown): Promise<unknown>;
  sendMessage?(sender: unknown, targetId: string, content: unknown, options?: unknown): Promise<unknown>;
}

interface StorageDomainLike {
  get(name: string): { global: { get(): unknown } } | undefined;
}

/** The cordis services this bridge may read; all are resolved lazily. */
export interface HostServices {
  agents?(): AgentsRegistry | undefined;
  sessions?(): SessionsLike | undefined;
  sessionQuery?(): SessionQueryLike | undefined;
  sessionController?(): SessionControllerLike | undefined;
  subagents?(): SubagentsLike | undefined;
  workspaces?(): WorkspaceRegistryLike | undefined;
  storageDomain?(): StorageDomainLike | undefined;
}

/** Raised when a callback's DSH dependency is missing or refused the work. */
export class HostError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'HostError';
    this.code = code;
  }
}

function nonEmpty(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value : undefined;
}

/** One durable user message authored by the task manager (format v4 source kind). */
function outboundMessage(text: string, source: 'task-manager' | 'user'): unknown {
  return Object.freeze({
    id: randomUUID(),
    role: 'user' as const,
    content: [{ type: 'text' as const, text }],
    source: { kind: source },
  });
}

/** Turn one DSH callback from the Rust core into a cordis service call. */
export function createHostBridge(services: HostServices): (method: string, params: unknown) => Promise<unknown> {
  /** Wake a session with one message; live agents get it directly. */
  const deliver = async (
    sessionId: string,
    text: string,
    source: 'task-manager' | 'user',
  ): Promise<{ transport: 'live' | 'resumed' }> => {
    const live = services.agents?.()?.get(sessionId);
    if (live !== undefined) {
      live.followup(outboundMessage(text, source));
      return { transport: 'live' };
    }
    const controller = services.sessionController?.();
    if (controller?.resolveAgent === undefined) {
      throw new HostError('DELIVERY_UNAVAILABLE', `session ${sessionId} is not live and this host cannot resume it`);
    }
    const resolved = await controller.resolveAgent(sessionId);
    if (resolved.agent === undefined) {
      throw new HostError('DELIVERY_UNAVAILABLE', `session ${sessionId} could not be resumed`);
    }
    resolved.agent.followup(outboundMessage(text, source));
    return { transport: 'resumed' };
  };

  return async (method: string, params: unknown): Promise<unknown> => {
    const p = (params ?? {}) as Record<string, unknown>;
    switch (method) {
      case 'createSession': {
        const controller = services.sessionController?.();
        if (controller?.create === undefined) {
          throw new HostError('DELIVERY_UNAVAILABLE', 'this host cannot create sessions (sessionController.create is absent)');
        }
        const request: { sessionId?: string; cwd: string; agentPreset: string } = {
          cwd: String(p['cwd'] ?? ''),
          agentPreset: String(p['agentPreset'] ?? ''),
        };
        const sessionId = nonEmpty(p['sessionId']);
        if (sessionId !== undefined) request.sessionId = sessionId;
        const created = await controller.create(request);
        const id = nonEmpty(created.sessionId);
        if (id === undefined) {
          throw new HostError('CREATION_FAILED', 'the session was created without an id');
        }
        return { sessionId: id };
      }
      case 'deliverMessage': {
        const kind = p['source'] === 'user' ? 'user' : 'task-manager';
        return await deliver(String(p['sessionId'] ?? ''), String(p['text'] ?? ''), kind);
      }
      case 'probeSession': {
        // Liveness comes from the live agent registry; recency from the session log.
        const id = String(p['sessionId'] ?? '');
        const agent = services.agents?.()?.get(id);
        const live = agent !== undefined;
        let lastActivityMs: number | undefined;
        const sessions = services.sessions?.();
        const sessionQuery = services.sessionQuery?.();
        const session = sessions?.get(id);
        const meta = session !== undefined ? sessionQuery?.getListMetadata?.(session).lastPromptAt : undefined;
        if (typeof meta === 'number') lastActivityMs = meta;
        return live ? { live, lastActivityMs: lastActivityMs ?? null } : { live: false, lastActivityMs: lastActivityMs ?? null };
      }
      case 'selectModel': {
        const controller = services.sessionController?.();
        if (controller?.selectModel === undefined) {
          throw new HostError('DELIVERY_UNAVAILABLE', 'this host cannot select a session model');
        }
        await controller.selectModel({
          sessionId: String(p['sessionId'] ?? ''),
          provider: String(p['provider'] ?? ''),
          model: String(p['model'] ?? ''),
        });
        return {};
      }
      case 'listModelCatalog': {
        const controller = services.sessionController?.();
        if (controller?.modelCatalog === undefined) return { models: [] };
        try {
          const catalog = await controller.modelCatalog();
          const models = (catalog.groups ?? []).flatMap((group) => {
            const route = nonEmpty(group.id);
            if (route === undefined) return [];
            return (group.models ?? []).flatMap((model) => {
              const id = nonEmpty(model.id);
              return id === undefined ? [] : [{ route: `${route}/${id}`, name: nonEmpty(model.name) ?? id }];
            });
          });
          return { models };
        } catch {
          return { models: [] };
        }
      }
      case 'ensureWorkspaceSeat': {
        const registry = services.workspaces?.();
        if (registry === undefined) return {};
        const path = String(p['path'] ?? '');
        const title = nonEmpty(p['title']);
        const sessionIds = Array.isArray(p['sessionIds'])
          ? (p['sessionIds'] as unknown[]).filter((item): item is string => typeof item === 'string' && item !== '')
          : [];
        try {
          const workspace = title === undefined ? await registry.create(path) : await registry.create(path, title);
          for (const sessionId of sessionIds) await workspace.attachSession?.(sessionId);
        } catch {
          // Seating is presentation only: a failure must not fail the dispatch.
        }
        return {};
      }
      case 'listWorkspaces': {
        const registry = services.workspaces?.();
        if (registry?.list === undefined) return { workspaces: [] };
        try {
          const workspaces = registry.list().map((row) => ({
            path: nonEmpty(row.record?.path) ?? nonEmpty(row.path) ?? null,
            title: nonEmpty(row.record?.title) ?? nonEmpty(row.title) ?? null,
          }));
          return { workspaces };
        } catch {
          return { workspaces: [] };
        }
      }
      case 'listSessions': {
        const sessions: Array<{ id: string; cwd: string | null; createdAt: number | null; origin: string | null }> = [];
        const query = services.sessionQuery?.();
        if (query?.listSessions !== undefined) {
          try {
            for (const record of await query.listSessions()) {
              const id = nonEmpty(record.header?.id);
              if (id === undefined) continue;
              sessions.push({
                id,
                cwd: nonEmpty(record.header?.cwd) ?? null,
                createdAt: typeof record.header?.createdAt === 'number' ? record.header.createdAt : null,
                origin: nonEmpty(record.header?.origin) ?? null,
              });
            }
            return { sessions };
          } catch {
            // Fall through to the live-only read below.
          }
        }
        return { sessions };
      }
      case 'getSessionCwd': {
        const id = String(p['sessionId'] ?? '');
        const cwd = nonEmpty(services.sessions?.()?.get(id)?.header?.cwd);
        return { cwd: cwd ?? null };
      }
      case 'readManagedSnapshot': {
        const domain = services.storageDomain?.();
        try {
          const snapshot = domain?.get('session_manager')?.global.get();
          return { snapshot: snapshot ?? null };
        } catch {
          return { snapshot: null };
        }
      }
      case 'readSessionEvents': {
        const query = services.sessionQuery?.();
        if (query?.readSession === undefined) return { events: [] };
        try {
          const snapshot = await query.readSession(String(p['sessionId'] ?? ''));
          return { events: snapshot.events ?? [] };
        } catch {
          return { events: [] };
        }
      }
      case 'subagentStart': {
        const subagents = services.subagents?.();
        const managerSessionId = String(p['managerSessionId'] ?? '');
        const parent = services.agents?.()?.get(managerSessionId);
        if (subagents?.startContinuable === undefined) {
          throw new HostError('DELIVERY_UNAVAILABLE', 'this host cannot start continuable subagents (use task_start_execution instead)');
        }
        if (parent === undefined) {
          throw new HostError('MANAGER_AGENT_REQUIRED', 'the manager session must be live to parent a captain session');
        }
        const persona = String(p['persona'] ?? '');
        const denyTools = Array.isArray(p['denyTools']) ? p['denyTools'] : [];
        const spec: Record<string, unknown> = {
          provider: 'spawn',
          label: nonEmpty(p['label']) ?? 'task-manager captain',
          request: {
            prompt: [{ type: 'text', text: persona }],
            parent,
            signal: new AbortController().signal,
            persona,
            toolFilter: { deny: denyTools },
          },
          signal: new AbortController().signal,
        };
        const personaLabel = nonEmpty(p['label']);
        if (personaLabel !== undefined) spec.label = personaLabel;
        const childId = nonEmpty(p['childId']);
        if (childId !== undefined) spec.childId = childId;
        const started = (await subagents.startContinuable(spec)) as { childId?: unknown };
        const sessionId = nonEmpty(started.childId) ?? childId;
        if (sessionId === undefined) {
          throw new HostError('CREATION_FAILED', 'the captain session was created without an id');
        }
        return { sessionId };
      }
      case 'subagentFollowup': {
        const subagents = services.subagents?.();
        const managerSessionId = String(p['managerSessionId'] ?? '');
        const parent = services.agents?.()?.get(managerSessionId);
        if (parent === undefined) {
          throw new HostError('MANAGER_AGENT_REQUIRED', 'cold-resume delivery needs a live manager session');
        }
        const text = String(p['text'] ?? '');
        if (subagents?.followup !== undefined) {
          await subagents.followup(parent, String(p['sessionId'] ?? ''), [{ type: 'text', text }], {
            source: { kind: 'task-manager' },
            signal: new AbortController().signal,
          });
          return {};
        }
        if (subagents?.sendMessage !== undefined) {
          await subagents.sendMessage(parent, String(p['sessionId'] ?? ''), [{ type: 'text', text }], {
            signal: new AbortController().signal,
          });
          return {};
        }
        throw new HostError('DELIVERY_UNAVAILABLE', 'this host cannot deliver into a subagent session');
      }
      case 'hasLiveAgent': {
        return { live: services.agents?.()?.get(String(p['sessionId'] ?? '')) !== undefined };
      }
      default:
        throw new HostError('INVALID_INPUT', `unknown host callback ${method}`);
    }
  };
}

/** Read the session_manager global state other plugins own (managed views). */
export function readManagedState(services: HostServices): unknown {
  try {
    return services.storageDomain?.()?.get('session_manager')?.global.get();
  } catch {
    return undefined;
  }
}

