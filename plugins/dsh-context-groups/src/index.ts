import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Context } from '@deepseek-ai/cordis'
import { McpClientHost, type McpServerInstance } from '@deepseek-ai/dsh-mcp-client'
import { createScope, type Scope } from '@deepseek-ai/dsh-scope'
import { defineTool, ToolArgsError } from '@deepseek-ai/dsh-tools'
import type { SkillSummary } from '@deepseek-ai/dsh-skill'
import type { IncomingMessage, ServerResponse } from 'node:http'
import {
  groupForSkill, loadContextGroupsConfig,
  type ContextGroup, type ContextGroupsConfig, type GroupMcpServer,
} from './config.ts'
import { isSkillVisibleByPolicy } from './policy.ts'
import { STATE_ROUTE, type GroupMcpState, type GroupStateResponse, type GroupView } from './protocol.ts'
import { applySkills, type SkillVisibilityPolicy } from './skill.ts'

export { groupForSkill, loadContextGroupsConfig, matchesSkillPattern } from './config.ts'
export type { ContextGroup, ContextGroupsConfig, GroupMcpServer, SkillPathLike } from './config.ts'

export const name = 'context-groups'
export const inject = ['tools', 'skills', 'workingDirectory']

export interface PluginConfig {
  /** Path of the group TOML file; defaults to ~/.dsh/context-groups.toml. */
  configPath?: string
}

type ServerState = { readonly instance: McpServerInstance; readonly server: GroupMcpServer; readonly groupId: string }

interface AgentState {
  readonly loaded: Set<string>
  readonly servers: Map<string, ServerState>
  readonly loading: Map<string, Promise<ServerOutcome>>
  readonly failures: Map<string, string>
  inventory?: InventoryState
  scope?: Scope
  host?: McpClientHost
}

interface InventoryState {
  names?: Map<string, SkillSummary>
  error?: string
  pending?: Promise<void>
}

type ServerOutcome = { serverName: string; ok: boolean; error?: string }

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function createAgentState(): AgentState {
  return { loaded: new Set(), servers: new Map(), loading: new Map(), failures: new Map() }
}

interface WebServerLike {
  register(route: {
    kind: 'exact'
    path: string
    handler: (req: IncomingMessage, res: ServerResponse) => Promise<void>
  }): () => void
}

function jsonResponse(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  })
  res.end(text)
}

function renderGuidance(config: ContextGroupsConfig): string {
  const lines = [
    '## Context groups',
    'Skills and MCP servers in the groups below stay hidden until their group is loaded. Loading is cheap and idempotent, so load proactively instead of working without the right skills or tools:',
    '- At the start of every task, and again whenever the work moves into another domain, compare the request with every group description and call `load_group` once with all matching group ids.',
    '- When unsure whether a group applies, load it: an unneeded group costs a few catalog lines, a missing one means working without its skills and MCP tools.',
    '- After loading, read the skill catalog on the next step and use the matching skill instead of improvising.',
    '- Do not conclude that a skill or MCP tool is unavailable until the group whose description covers it is loaded.',
  ]
  for (const group of config.groups) {
    const parts: string[] = []
    if (group.pinned) parts.push('skills always visible')
    if (group.mcp.length > 0) parts.push('MCP: ' + group.mcp.map(server => server.serverName).join(', '))
    const suffix = parts.length > 0 ? ` [${parts.join('; ')}]` : ''
    const description = group.description.trim()
    lines.push(`- \`${group.id}\` (${group.name})${description === '' ? '' : ' — ' + description}${suffix}`)
  }
  return lines.join('\n')
}

export function apply(ctx: Context, pluginConfig: PluginConfig = {}): void {
  const config = loadContextGroupsConfig(pluginConfig.configPath ?? '~/.dsh/context-groups.toml')
  const excluded = new Set(config.excludedSkills)
  const realpathCache = new Map<string, string>()
  const states = new Map<Agent, AgentState>()

  const stateOf = (agent: Agent): AgentState => {
    let state = states.get(agent)
    if (state === undefined) {
      state = createAgentState()
      states.set(agent, state)
    }
    return state
  }

  const groupOf = (skill: SkillSummary): ContextGroup | undefined =>
    groupForSkill(config, { name: skill.name, source: skill.source, resourceBase: skill.resourceBase }, realpathCache)

  const policy: SkillVisibilityPolicy = {
    excluded: name => excluded.has(name),
    visible: (agent, skill) => {
      const loaded = states.get(agent)?.loaded
      return isSkillVisibleByPolicy({
        config,
        skill,
        loadedGroupIds: loaded ?? new Set<string>(),
        groupOf,
      })
    },
  }

  applySkills(ctx, { catalogDescriptionMaxLength: config.catalogDescriptionMaxLength }, policy)

  const mountServer = async (agent: Agent, state: AgentState, group: ContextGroup, server: GroupMcpServer): Promise<ServerOutcome> => {
    const pending = state.loading.get(server.serverName)
    if (pending !== undefined) return pending
    const job = (async (): Promise<ServerOutcome> => {
      try {
        if (state.scope === undefined) state.scope = createScope(ctx, agent)
        // The web profile already provides ctx.mcpClientHost from mcp-manager;
        // isolate the per-agent host so its service registration does not collide.
        if (state.host === undefined) state.host = new McpClientHost(state.scope.ctx.isolate('mcpClientHost'))
        const resolved = state.host.validate(server.raw as never, ['context-groups', group.id, server.serverName])
        const instance = state.host.mount(resolved)
        try {
          await instance.ready
        } catch (error) {
          void instance.dispose()
          const message = errorMessage(error)
          state.failures.set(server.serverName, message)
          return { serverName: server.serverName, ok: false, error: message }
        }
        state.servers.set(server.serverName, { instance, server, groupId: group.id })
        state.failures.delete(server.serverName)
        return { serverName: server.serverName, ok: true }
      } catch (error) {
        const message = errorMessage(error)
        state.failures.set(server.serverName, message)
        return { serverName: server.serverName, ok: false, error: message }
      }
    })()
    state.loading.set(server.serverName, job)
    try {
      return await job
    } finally {
      state.loading.delete(server.serverName)
    }
  }

  const loadGroups = async (agent: Agent, ids: string[]): Promise<string> => {
    const state = stateOf(agent)
    const selected = ids.map(id => config.byId.get(id)!)
    const already = new Set<string>()
    for (const group of selected) {
      if (state.loaded.has(group.id)) already.add(group.id)
      state.loaded.add(group.id)
    }
    const servers = selected.flatMap(group => group.mcp
      .filter(server => !state.servers.has(server.serverName))
      .map(server => ({ group, server })))
    const outcomes = await Promise.all(servers.map(({ group, server }) => mountServer(agent, state, group, server)))
    const lines: string[] = []
    lines.push(`Loaded groups: ${ids.join(', ')}`)
    if (already.size > 0) lines.push(`Already loaded: ${[...already].join(', ')}`)
    lines.push('Grouped skills from these groups are now eligible for the session skill catalog (catalog updates apply on the next step).')
    lines.push('Next: open the matching skill from the updated catalog before acting, and call load_group again whenever the task reaches another group\'s domain.')
    if (outcomes.length === 0) {
      if (selected.every(group => group.mcp.length === 0)) lines.push('MCP servers: none in these groups')
      else lines.push('MCP servers: all already connected')
    } else {
      lines.push('MCP servers:')
      for (const outcome of outcomes) {
        lines.push(outcome.ok ? `- ${outcome.serverName}: connected` : `- ${outcome.serverName}: failed — ${outcome.error}`)
      }
    }
    return lines.join('\n')
  }

  const tool = defineTool({
    name: 'load_group',
    description: 'Load one or more context groups: reveals their skills in the session skill catalog on the next step and connects their MCP servers. Call it at the start of a task and whenever the task enters another domain, passing every group whose description matches; when in doubt, include the group. Repeating an already loaded group is harmless.',
    guidance: {
      section: 'context-groups',
      order: 'MCP_SERVERS',
      text: () => renderGuidance(config),
    },
    parameters: {
      groups: {
        type: 'array',
        required: true,
        items: { type: 'string' },
        description: 'One or more group ids from the Context groups section.',
      },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    async execute(args, exec) {
      const agent = exec.agent
      if (agent === undefined) throw new ToolArgsError(['load_group requires an agent session'])
      const ids = [...new Set(args.groups.map(value => value.trim()).filter(value => value !== ''))]
      if (ids.length === 0) throw new ToolArgsError(['groups must contain at least one group id'])
      const unknown = ids.filter(id => !config.byId.has(id))
      if (unknown.length > 0) {
        throw new ToolArgsError([`unknown group id(s): ${unknown.join(', ')}; available: ${config.groups.map(group => group.id).join(', ')}`])
      }
      return await loadGroups(agent, ids)
    },
    presentCall(args) {
      return { card: 'generic', title: `Load context group ${args.groups.join(', ')}`, kind: 'read', rawInput: args.groups }
    },
  })
  ctx.tools.register(tool)

  const pinnedIds = config.groups.filter(group => group.pinned).map(group => group.id)
  if (pinnedIds.length > 0) {
    ctx.on('agent/created', async ({ agent }) => {
      try {
        await loadGroups(agent, pinnedIds)
      } catch (error) {
        ctx.logger.warn(`context-groups: auto-loading pinned groups failed: ${errorMessage(error)}`)
      }
    })
  }

  ctx.on('agent/disposed', ({ agent }) => {
    const state = states.get(agent)
    if (state === undefined) return
    states.delete(agent)
    if (state.scope !== undefined) void state.scope.dispose()
    else {
      for (const { instance } of state.servers.values()) void instance.dispose()
    }
  })

  const findAgent = (sessionId: string | null): Agent | undefined => {
    if (sessionId === null || sessionId === '') return undefined
    for (const agent of states.keys()) {
      if (agent.session.id === sessionId) return agent
    }
    return undefined
  }

  // Skill discovery reads every skill file; cache it per agent so the 3s panel
  // poll stays cheap instead of rescanning the catalog on every GET.
  const inventoryOf = (agent: Agent, state: AgentState): InventoryState => {
    const inventory = state.inventory ?? (state.inventory = {})
    if (inventory.names !== undefined || inventory.error !== undefined || inventory.pending !== undefined) {
      return inventory
    }
    inventory.pending = (async () => {
      try {
        const signal = AbortSignal.timeout(30000)
        const host = ctx.workingDirectory.host(agent.session)
        const lookup = host === undefined
          ? { cwd: await ctx.workingDirectory.ensure(agent, signal), signal, scope: agent }
          : { cwd: host.cwd, host: host.id, signal, scope: agent }
        const snapshot = await ctx.skills.snapshot(lookup)
        if (states.get(agent) !== state) return
        inventory.names = new Map(snapshot.skills.map(skill => [skill.name, skill]))
      } catch (error) {
        if (states.get(agent) === state) inventory.error = errorMessage(error)
      } finally {
        inventory.pending = undefined
      }
    })()
    return inventory
  }

  const buildStatePayload = async (sessionId: string | null): Promise<GroupStateResponse> => {
    const agent = findAgent(sessionId)
    const state = agent === undefined ? undefined : states.get(agent)
    let snapshotNames: Map<string, SkillSummary> | undefined
    let snapshotError: string | undefined
    if (agent !== undefined && state !== undefined) {
      const inventory = inventoryOf(agent, state)
      snapshotNames = inventory.names
      snapshotError = inventory.error
    }
    const groupedSkills = new Map<string, string[]>()
    for (const group of config.groups) groupedSkills.set(group.id, [])
    if (snapshotNames !== undefined) {
      for (const skill of snapshotNames.values()) {
        if (excluded.has(skill.name)) continue
        if (skill.source !== 'user-dsh') continue
        const group = groupOf(skill)
        if (group !== undefined) groupedSkills.get(group.id)!.push(skill.name)
      }
    }
    const groups: GroupView[] = config.groups.map(group => {
      const resolvedSkills = groupedSkills.get(group.id) ?? []
      const skills = resolvedSkills.length > 0
        ? resolvedSkills
        : group.skillPatterns.filter(pattern => !pattern.includes('*') && !pattern.includes('?'))
      return {
        id: group.id,
        name: group.name,
        description: group.description,
        pinned: group.pinned,
        loaded: state?.loaded.has(group.id) === true,
        skills,
        skillPatterns: [...group.skillPatterns],
        skillRoots: [...group.skillRoots],
        mcp: group.mcp.map(server => {
          const connected = state?.servers.has(server.serverName) === true
          const failed = !connected && state?.failures.has(server.serverName) === true
          const loading = state?.loading.has(server.serverName) === true
          const mcpState: GroupMcpState = {
            serverName: server.serverName,
            status: connected ? 'connected' : failed ? 'failed' : loading ? 'loading' : 'idle',
            error: failed ? state?.failures.get(server.serverName) : undefined,
          }
          return mcpState
        }),
      }
    })
    return {
      configPath: config.filePath,
      updatedAt: Date.now(),
      sessionId: sessionId ?? undefined,
      sessionFound: agent !== undefined,
      snapshotLive: snapshotNames !== undefined,
      snapshotError,
      groups,
      excludedSkills: [...config.excludedSkills],
      alwaysVisible: [...config.alwaysVisible],
    }
  }

  const registerStateRoute = (webServer: WebServerLike): void => {
    ctx.effect(() => webServer.register({
      kind: 'exact',
      path: STATE_ROUTE,
      handler: async (req, res) => {
        try {
          if (req.method !== 'GET') {
            jsonResponse(res, 405, { error: 'method not allowed' })
            return
          }
          const url = new URL(req.url ?? '/', 'http://localhost')
          jsonResponse(res, 200, await buildStatePayload(url.searchParams.get('sessionId')))
        } catch (error) {
          jsonResponse(res, 500, { error: errorMessage(error), updatedAt: Date.now(), groups: [], sessionFound: false, snapshotLive: false, configPath: config.filePath, excludedSkills: [], alwaysVisible: [] })
        }
      },
    }), 'context-groups: state route')
  }
  ctx.inject(['webServer'], (scoped) => {
    const webServer = (scoped.get('webServer') ?? scoped.get('httpServer')) as WebServerLike | undefined
    if (webServer !== undefined) registerStateRoute(webServer)
  })
}
