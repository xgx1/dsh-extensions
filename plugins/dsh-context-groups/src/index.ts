import { join } from 'node:path'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Context } from '@deepseek-ai/cordis'
import { McpClientHost, type McpServerInstance } from '@deepseek-ai/dsh-mcp-client'
import { createScope, type Scope, type ScopeKey } from '@deepseek-ai/dsh-scope'
import type { Session } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-system-prompt'
import { defineTool, ToolArgsError, type ToolsService } from '@deepseek-ai/dsh-tools'
import type { SkillSummary } from '@deepseek-ai/dsh-skill'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { basename } from 'node:path'
import {
  collectGroupDenyTools,
  discoverProjectConfig,
  discoverProjectRoot,
  groupForSkill,
  loadContextGroupsConfig,
  loadProjectContextGroupsConfig,
  matchesToolPattern,
  mergeConfigs,
  type ContextGroup,
  type ContextGroupsConfig,
  type EffectiveContextGroupsConfig,
  type GroupMcpServer,
  type PonytailMode,
} from './config.ts'
import { persistLoadedGroups, readPersistedLoadedGroups } from './persistence.ts'
import { isSkillVisibleByPolicy } from './policy.ts'
import { STATE_ROUTE, type GroupMcpState, type GroupStateResponse, type GroupView } from './protocol.ts'
import { applySkills, diffCatalogEntries, renderCatalogDelta, type SkillVisibilityPolicy } from './skill.ts'
import { renderInlineSkills, renderPonytailRules } from './static-prompt.ts'

export {
  collectGroupDenyTools,
  discoverProjectConfig,
  discoverProjectRoot,
  groupForSkill,
  loadContextGroupsConfig,
  loadProjectContextGroupsConfig,
  matchesSkillPattern,
  matchesToolPattern,
  mergeConfigs,
} from './config.ts'
export type {
  ContextGroup,
  ContextGroupsConfig,
  EffectiveContextGroupsConfig,
  GroupMcpServer,
  PonytailMode,
  ProjectContextGroupsConfig,
  SkillPathLike,
} from './config.ts'
export { persistLoadedGroups, readPersistedLoadedGroups, LOADED_GROUPS_EVENT } from './persistence.ts'
export { diffCatalogEntries, renderCatalogDelta } from './skill.ts'
export { renderInlineSkills, renderPonytailRules, stripFrontmatter } from './static-prompt.ts'

export const name = 'context-groups'
export const inject = ['tools', 'skills', 'workingDirectory', 'systemPrompt']

export interface PluginConfig {
  /** Path of the global group TOML file; defaults to ~/.dsh/context-groups.toml. */
  configPath?: string
  /** Root of global user skills for inline_skills resolution; defaults to ~/.dsh/skills. */
  skillsRoot?: string
  /** Static ponytail rule mode injected via systemPrompt.section (overrides TOML ponytail_mode). */
  ponytailMode?: PonytailMode
  /** Optional path to ponytail SKILL.md for static rule rendering. */
  ponytailSkillPath?: string
}

type ServerState = { readonly instance: McpServerInstance; readonly server: GroupMcpServer; readonly groupId: string }
type ToolLockState = { readonly denyKey: string; readonly dispose: () => void }

interface AgentState {
  readonly loaded: Set<string>
  readonly persisted: Set<string>
  readonly servers: Map<string, ServerState>
  readonly loading: Map<string, Promise<ServerOutcome>>
  readonly failures: Map<string, string>
  readonly toolLocks: Map<string, ToolLockState>
  inventory?: InventoryState
  scope?: Scope
  host?: McpClientHost
  retryTimer?: ReturnType<typeof setTimeout>
  retryAttempts: number
}

interface InventoryState {
  names?: Map<string, SkillSummary>
  error?: string
  pending?: Promise<void>
}

interface CachedProjectEntry {
  readonly mtimeMs: number
  readonly effective: EffectiveContextGroupsConfig
}

type ServerOutcome = { serverName: string; ok: boolean; error?: string }

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function createAgentState(): AgentState {
  return {
    loaded: new Set(),
    persisted: new Set(),
    servers: new Map(),
    loading: new Map(),
    failures: new Map(),
    toolLocks: new Map(),
    retryAttempts: 0,
  }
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

function formatGroupLine(group: ContextGroup): string {
  const parts: string[] = []
  if (group.pinned) parts.push(group.pinnedByProject === true ? 'pinned by project' : 'skills always visible')
  if (group.mcp.length > 0) parts.push('MCP: ' + group.mcp.map(server => server.serverName).join(', '))
  if (group.toolPatterns.length > 0) parts.push('Tools: ' + group.toolPatterns.join(', '))
  const suffix = parts.length > 0 ? ` [${parts.join('; ')}]` : ''
  const description = group.description.trim()
  return `- \`${group.id}\` (${group.name})${description === '' ? '' : ' — ' + description}${suffix}`
}

export function renderGuidance(config: ContextGroupsConfig | EffectiveContextGroupsConfig): string {
  const lines = [
    '## Context groups',
    'Skills, MCP servers, and gated tools in the groups below stay hidden until their group is loaded. Loading is cheap and idempotent, so load proactively instead of working without the right skills or tools:',
    '- At the start of every task, and again whenever the work moves into another domain, compare the request with every group description and call `load_group` once with all matching group ids.',
    '- When unsure whether a group applies, load it: an unneeded group costs a few catalog lines, a missing one means working without its skills and tools.',
    '- After loading, read the updated skill catalog on the next step and use the matching skill instead of improvising.',
    '- Do not conclude that a skill, MCP tool, or gated tool is unavailable until the group whose description covers it is loaded.',
  ]
  const globalGroups = config.groups.filter(group => group.scope !== 'project')
  const projectGroups = config.groups.filter(group => group.scope === 'project')
  for (const group of globalGroups) lines.push(formatGroupLine(group))
  if (projectGroups.length > 0) {
    const projectLabel = 'projectRoot' in config && config.projectRoot !== undefined ? basename(config.projectRoot) : 'project'
    lines.push('', `### Project context groups (${projectLabel})`)
    for (const group of projectGroups) lines.push(formatGroupLine(group))
  }
  return lines.join('\n')
}

/**
 * Discover all inherited restrictable tool names for an agent scope.
 * Prefers DSH ToolsService's pre-restriction `names(scope).restrictable` (works under both PTC and Native roots),
 * falling back to `getAll(scope)` for simple registries and unit test mocks.
 */
function discoverRestrictableToolNames(toolsService: ToolsService, scope: ScopeKey): string[] {
  try {
    const internal = toolsService as unknown as {
      names?: (s?: ScopeKey) => { restrictable?: Iterable<string>; known?: Iterable<string> }
    }
    if (typeof internal.names === 'function') {
      const result = internal.names(scope)
      if (result?.restrictable !== undefined) return [...result.restrictable]
      if (result?.known !== undefined) return [...result.known]
    }
  } catch {
    // fall back to public getAll
  }
  try {
    return toolsService.getAll(scope).map(def => def.name)
  } catch {
    return []
  }
}

export function apply(ctx: Context, pluginConfig: PluginConfig = {}): void {
  const defaultConfigPath = process.env.DSH_HOME
    ? join(process.env.DSH_HOME, 'context-groups.toml')
    : '~/.dsh/context-groups.toml'
  const globalConfig = loadContextGroupsConfig(pluginConfig.configPath ?? defaultConfigPath)
  const globalEffective = mergeConfigs(globalConfig)
  const globalSkillsRoot = pluginConfig.skillsRoot ?? '~/.dsh/skills'
  const realpathCache = new Map<string, string>()
  const projectCache = new Map<string, CachedProjectEntry>()
  const states = new Map<Agent, AgentState>()
  let disposed = false
  let reconcilingTools = false

  const resolveEffectiveForCwd = (cwd: string | undefined): EffectiveContextGroupsConfig => {
    if (cwd === undefined || cwd === '') return globalEffective
    const discovered = discoverProjectConfig(cwd)
    if (discovered === undefined) return globalEffective
    const cached = projectCache.get(discovered.filePath)
    if (cached !== undefined && cached.mtimeMs === discovered.mtimeMs) return cached.effective
    let effective: EffectiveContextGroupsConfig
    try {
      const project = loadProjectContextGroupsConfig(discovered.filePath, discovered.projectRoot)
      effective = mergeConfigs(globalConfig, project)
      if (effective.projectError !== undefined) {
        ctx.logger.warn(`context-groups: ${discovered.filePath}: ${effective.projectError}`)
      }
    } catch (error) {
      const message = errorMessage(error)
      ctx.logger.warn(`context-groups: ignoring invalid project config ${discovered.filePath}: ${message}`)
      effective = mergeConfigs(globalConfig, undefined, message, {
        projectRoot: discovered.projectRoot,
        projectConfigPath: discovered.filePath,
      })
    }
    projectCache.set(discovered.filePath, { mtimeMs: discovered.mtimeMs, effective })
    return effective
  }

  const resolveEffectiveForSession = (session: Session | undefined): EffectiveContextGroupsConfig => {
    if (session === undefined) return globalEffective
    if (ctx.workingDirectory.host(session) !== undefined) return globalEffective
    return resolveEffectiveForCwd(ctx.workingDirectory.get(session))
  }

  const stateOf = (agent: Agent): AgentState => {
    let state = states.get(agent)
    if (state === undefined) {
      state = createAgentState()
      states.set(agent, state)
    }
    return state
  }

  const groupOf = (effective: EffectiveContextGroupsConfig, skill: SkillSummary): ContextGroup | undefined =>
    groupForSkill(effective, { name: skill.name, source: skill.source, resourceBase: skill.resourceBase }, realpathCache)

  const releaseToolLock = (state: AgentState, groupId: string): void => {
    const existing = state.toolLocks.get(groupId)
    if (existing === undefined) return
    state.toolLocks.delete(groupId)
    try {
      existing.dispose()
    } catch {
      // already disposed with scope
    }
  }

  const scheduleToolRetry = (agent: Agent, state: AgentState): void => {
    if (disposed || state.retryTimer !== undefined || state.retryAttempts >= 40) return
    state.retryAttempts += 1
    state.retryTimer = setTimeout(() => {
      state.retryTimer = undefined
      if (states.get(agent) === state) reconcileToolRestrictions(agent, state)
    }, 100)
  }

  const reconcileToolRestrictions = (agent: Agent, state: AgentState): void => {
    if (disposed || reconcilingTools) return
    const scopedTools = agent.ctx?.tools
    if (scopedTools === undefined || typeof scopedTools.restrict !== 'function') return
    const effective = resolveEffectiveForSession(agent.session)
    reconcilingTools = true
    let hitCycle = false
    try {
      const restrictable = discoverRestrictableToolNames(ctx.tools, agent)
      const activeGroupIds = new Set(effective.groups.map(group => group.id))
      for (const lockGroupId of [...state.toolLocks.keys()]) {
        if (!activeGroupIds.has(lockGroupId) || state.loaded.has(lockGroupId)) {
          releaseToolLock(state, lockGroupId)
        }
      }
      for (const group of effective.groups) {
        if (group.toolPatterns.length === 0) continue
        if (group.pinned || state.loaded.has(group.id)) {
          releaseToolLock(state, group.id)
          continue
        }
        const deny = collectGroupDenyTools(group, restrictable)
        if (deny.length === 0) {
          releaseToolLock(state, group.id)
          continue
        }
        const denyKey = deny.join('\0')
        const current = state.toolLocks.get(group.id)
        if (current !== undefined && current.denyKey === denyKey) continue
        if (current !== undefined) releaseToolLock(state, group.id)
        try {
          const dispose = scopedTools.restrict({ deny })
          state.toolLocks.set(group.id, { denyKey, dispose })
        } catch (error) {
          const message = errorMessage(error)
          if (/inclusion cycle/i.test(message)) hitCycle = true
          else ctx.logger.warn(`context-groups: tool restrict for group "${group.id}" failed: ${message}`)
        }
      }
    } finally {
      reconcilingTools = false
    }
    if (hitCycle) scheduleToolRetry(agent, state)
    else state.retryAttempts = 0
  }

  const mountServer = async (agent: Agent, state: AgentState, group: ContextGroup, server: GroupMcpServer): Promise<ServerOutcome> => {
    const pending = state.loading.get(server.serverName)
    if (pending !== undefined) return pending
    const job = (async (): Promise<ServerOutcome> => {
      try {
        if (state.scope === undefined) state.scope = createScope(ctx, agent)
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

  const mountGroupServers = async (agent: Agent, state: AgentState, groups: readonly ContextGroup[]): Promise<ServerOutcome[]> => {
    const servers = groups.flatMap(group => group.mcp
      .filter(server => !state.servers.has(server.serverName))
      .map(server => ({ group, server })))
    if (servers.length === 0) return []
    return await Promise.all(servers.map(({ group, server }) => mountServer(agent, state, group, server)))
  }

  const syncPersistedAndPinned = async (agent: Agent, state: AgentState, mountMcp: boolean): Promise<void> => {
    const effective = resolveEffectiveForSession(agent.session)
    const restored = readPersistedLoadedGroups(agent.session)
    const toMount: ContextGroup[] = []
    for (const id of restored) {
      const group = effective.byId.get(id)
      if (group === undefined) continue
      state.persisted.add(id)
      if (!state.loaded.has(id)) {
        state.loaded.add(id)
        toMount.push(group)
      } else if (group.mcp.some(server => !state.servers.has(server.serverName))) {
        toMount.push(group)
      }
    }
    for (const group of effective.groups) {
      if (!group.pinned) continue
      if (!state.loaded.has(group.id)) {
        state.loaded.add(group.id)
        toMount.push(group)
      } else if (group.mcp.some(server => !state.servers.has(server.serverName))) {
        toMount.push(group)
      }
    }
    reconcileToolRestrictions(agent, state)
    if (mountMcp && toMount.length > 0) {
      await mountGroupServers(agent, state, toMount)
    }
  }

  const loadGroups = async (agent: Agent, ids: string[], options: { persist?: boolean } = {}): Promise<string> => {
    const state = stateOf(agent)
    const effective = resolveEffectiveForSession(agent.session)
    const selected = ids.map(id => effective.byId.get(id)!)
    const already = new Set<string>()
    const newlyLoaded: string[] = []
    const unlockedToolGroups: string[] = []
    for (const group of selected) {
      if (state.loaded.has(group.id)) already.add(group.id)
      else newlyLoaded.push(group.id)
      state.loaded.add(group.id)
      if (group.toolPatterns.length > 0 && state.toolLocks.has(group.id)) {
        unlockedToolGroups.push(`${group.id} (${group.toolPatterns.join(', ')})`)
      }
    }
    reconcileToolRestrictions(agent, state)
    if (options.persist !== false) {
      const unpersisted = ids.filter(id => !state.persisted.has(id))
      if (unpersisted.length > 0 && persistLoadedGroups(agent.session, state.loaded)) {
        for (const id of state.loaded) state.persisted.add(id)
      }
    }
    const outcomes = await mountGroupServers(agent, state, selected)
    const lines: string[] = []
    lines.push(`Loaded groups: ${ids.join(', ')}`)
    if (already.size > 0) lines.push(`Already loaded: ${[...already].join(', ')}`)
    lines.push('Grouped skills from these groups are now eligible for the session skill catalog (incremental catalog updates apply on the next step).')
    if (unlockedToolGroups.length > 0) {
      lines.push(`Unlocked tools: ${unlockedToolGroups.join('; ')}`)
    }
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

  const policy: SkillVisibilityPolicy = {
    excluded: (agent, skillName) => {
      const effective = resolveEffectiveForSession(agent?.session)
      return effective.excludedSkills.includes(skillName)
    },
    inlined: (agent, skillName) => {
      const effective = resolveEffectiveForSession(agent.session)
      if (!effective.inlineSkills.includes(skillName)) return false
      const rendered = renderInlineSkills(effective.inlineSkills, {
        projectRoot: effective.projectRoot,
        globalSkillsRoot,
      })
      return rendered.inlinedNames.has(skillName)
    },
    beforeCatalog: async (agent) => {
      const state = stateOf(agent)
      await syncPersistedAndPinned(agent, state, true)
    },
    visible: (agent, skill) => {
      const effective = resolveEffectiveForSession(agent.session)
      const loaded = states.get(agent)?.loaded
      return isSkillVisibleByPolicy({
        config: effective,
        skill,
        loadedGroupIds: loaded ?? new Set<string>(),
        groupOf: candidate => groupOf(effective, candidate),
      })
    },
  }

  applySkills(ctx, { catalogDescriptionMaxLength: globalConfig.catalogDescriptionMaxLength }, policy)

  const tool = defineTool({
    name: 'load_group',
    description: 'Load one or more context groups: reveals their skills in the session skill catalog on the next step, unlocks their gated tools, and connects their MCP servers. Call it at the start of a task and whenever the task enters another domain, passing every group whose description matches; when in doubt, include the group. Repeating an already loaded group is harmless.',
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
      const effective = resolveEffectiveForSession(agent.session)
      const ids = [...new Set(args.groups.map(value => value.trim()).filter(value => value !== ''))]
      if (ids.length === 0) throw new ToolArgsError(['groups must contain at least one group id'])
      const unknown = ids.filter(id => !effective.byId.has(id))
      if (unknown.length > 0) {
        throw new ToolArgsError([`unknown group id(s): ${unknown.join(', ')}; available: ${effective.groups.map(group => group.id).join(', ')}`])
      }
      return await loadGroups(agent, ids, { persist: true })
    },
    presentCall(args) {
      return { card: 'generic', title: `Load context group ${args.groups.join(', ')}`, kind: 'read', rawInput: args.groups }
    },
  })
  ctx.tools.register(tool)

  // Dynamic per-session Context groups directory (reads session cwd synchronously).
  ctx.systemPrompt.section({
    name: 'context-groups',
    order: ctx.systemPrompt.getSectionOrder('MCP_SERVERS'),
    interpolate: false,
    text: (context) => {
      if (ctx.tools.getRegistration('load_group', context.scope) !== tool) return ''
      return renderGuidance(resolveEffectiveForSession(context.session))
    },
  })

  // Static KV-cache-friendly prefix section for inline_skills (Q29).
  ctx.systemPrompt.section({
    name: 'context-groups:inline-skills',
    order: ctx.systemPrompt.getSectionOrder('DEPLOYMENT_PERSONA_PREFIX') + 10,
    interpolate: false,
    text: (context) => {
      const effective = resolveEffectiveForSession(context.session)
      if (effective.inlineSkills.length === 0) return ''
      return renderInlineSkills(effective.inlineSkills, {
        projectRoot: effective.projectRoot,
        globalSkillsRoot,
      }).text
    },
  })

  // Static ponytail rules injected directly into the system prompt prefix (zero subprocess hooks on compact).
  const ponytailMode = pluginConfig.ponytailMode ?? globalConfig.ponytailMode ?? 'off'
  if (ponytailMode !== 'off') {
    const ponytailText = renderPonytailRules(
      ponytailMode,
      pluginConfig.ponytailSkillPath ?? globalConfig.ponytailSkillPath,
      globalSkillsRoot,
    )
    if (ponytailText !== '') {
      ctx.systemPrompt.section({
        name: 'ponytail',
        order: ctx.systemPrompt.getSectionOrder('DEPLOYMENT_PERSONA_PREFIX') + 20,
        interpolate: false,
        text: ponytailText,
      })
    }
  }

  ctx.on('agent/created', async ({ agent }) => {
    const state = stateOf(agent)
    try {
      await syncPersistedAndPinned(agent, state, true)
    } catch (error) {
      ctx.logger.warn(`context-groups: initializing session groups failed: ${errorMessage(error)}`)
    }
  })

  ctx.on('tools/change', () => {
    if (disposed || reconcilingTools) return
    for (const [agent, state] of states) {
      reconcileToolRestrictions(agent, state)
    }
  })

  ctx.on('agent/disposed', ({ agent }) => {
    const state = states.get(agent)
    if (state === undefined) return
    states.delete(agent)
    if (state.retryTimer !== undefined) clearTimeout(state.retryTimer)
    for (const groupId of [...state.toolLocks.keys()]) releaseToolLock(state, groupId)
    if (state.scope !== undefined) void state.scope.dispose()
    else {
      for (const { instance } of state.servers.values()) void instance.dispose()
    }
  })

  ctx.effect(() => () => {
    disposed = true
    for (const state of states.values()) {
      if (state.retryTimer !== undefined) clearTimeout(state.retryTimer)
      for (const groupId of [...state.toolLocks.keys()]) releaseToolLock(state, groupId)
    }
  }, 'context-groups: cleanup')

  const findAgent = (sessionId: string | null): Agent | undefined => {
    if (sessionId === null || sessionId === '') return undefined
    for (const agent of states.keys()) {
      if (agent.session.id === sessionId) return agent
    }
    return undefined
  }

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
    const effective = resolveEffectiveForSession(agent?.session)
    let snapshotNames: Map<string, SkillSummary> | undefined
    let snapshotError: string | undefined
    if (agent !== undefined && state !== undefined) {
      const inventory = inventoryOf(agent, state)
      snapshotNames = inventory.names
      snapshotError = inventory.error
    }
    const groupedSkills = new Map<string, string[]>()
    for (const group of effective.groups) groupedSkills.set(group.id, [])
    if (snapshotNames !== undefined) {
      for (const skill of snapshotNames.values()) {
        if (effective.excludedSkills.includes(skill.name)) continue
        if (skill.source !== 'user-dsh' && skill.source !== 'project-dsh' && skill.source !== 'project-agents') continue
        const group = groupOf(effective, skill)
        if (group !== undefined && groupedSkills.has(group.id)) {
          groupedSkills.get(group.id)!.push(skill.name)
        }
      }
    }
    const groups: GroupView[] = effective.groups.map(group => {
      const resolvedSkills = groupedSkills.get(group.id) ?? []
      const skills = resolvedSkills.length > 0
        ? resolvedSkills
        : group.skillPatterns.filter(pattern => !pattern.includes('*') && !pattern.includes('?'))
      return {
        id: group.id,
        name: group.name,
        description: group.description,
        scope: group.scope,
        pinned: group.pinned,
        pinnedByProject: group.pinnedByProject,
        loaded: state?.loaded.has(group.id) === true,
        skills,
        skillPatterns: [...group.skillPatterns],
        skillRoots: [...group.skillRoots],
        toolPatterns: [...group.toolPatterns],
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
      configPath: effective.filePath,
      projectRoot: effective.projectRoot,
      projectConfigPath: effective.projectConfigPath,
      projectError: effective.projectError,
      hiddenGlobalGroups: [...effective.hiddenGlobalGroups],
      inlineSkills: [...effective.inlineSkills],
      updatedAt: Date.now(),
      sessionId: sessionId ?? undefined,
      sessionFound: agent !== undefined,
      snapshotLive: snapshotNames !== undefined,
      snapshotError,
      groups,
      excludedSkills: [...effective.excludedSkills],
      alwaysVisible: [...effective.alwaysVisible],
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
          jsonResponse(res, 500, { error: errorMessage(error), updatedAt: Date.now(), groups: [], sessionFound: false, snapshotLive: false, configPath: globalConfig.filePath, excludedSkills: [], alwaysVisible: [] })
        }
      },
    }), 'context-groups: state route')
  }
  ctx.inject(['webServer'], (scoped) => {
    const webServer = (scoped.get('webServer') ?? scoped.get('httpServer')) as WebServerLike | undefined
    if (webServer !== undefined) registerStateRoute(webServer)
  })
}
