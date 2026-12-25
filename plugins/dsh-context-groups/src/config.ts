/** TOML configuration loader, project discovery, merging, and skill/tool matchers for dsh-context-groups. */
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { parse } from 'smol-toml'

export type GroupScope = 'global' | 'project'
export type PonytailMode = 'off' | 'lite' | 'full' | 'ultra'

export interface GroupMcpServer {
  readonly serverName: string
  readonly raw: Record<string, unknown>
}

export interface ContextGroup {
  readonly id: string
  readonly name: string
  readonly description: string
  readonly scope: GroupScope
  readonly skillPatterns: readonly string[]
  readonly skillRoots: readonly string[]
  /** Roots expanded with realpath, so symlinked skill dirs also match their source repository. */
  readonly resolvedSkillRoots: readonly string[]
  /** Exact tool names or `*`/`?` glob patterns gated by this group via `tools.restrict({ deny })`. */
  readonly toolPatterns: readonly string[]
  readonly pinned: boolean
  readonly pinnedByProject?: boolean
  readonly mcp: readonly GroupMcpServer[]
}

export interface ContextGroupsConfig {
  readonly filePath: string
  readonly groups: readonly ContextGroup[]
  readonly byId: ReadonlyMap<string, ContextGroup>
  readonly excludedSkills: readonly string[]
  readonly alwaysVisible: readonly string[]
  readonly inlineSkills: readonly string[]
  readonly catalogDescriptionMaxLength: number
  readonly ponytailMode?: PonytailMode
  readonly ponytailSkillPath?: string
}

export interface ProjectContextGroupsConfig {
  readonly filePath: string
  readonly projectRoot: string
  readonly pinGlobalGroups: readonly string[]
  readonly hideGlobalGroups: readonly string[]
  readonly excludedSkills: readonly string[]
  readonly alwaysVisible: readonly string[]
  readonly inlineSkills: readonly string[]
  readonly groups: readonly ContextGroup[]
}

export interface EffectiveContextGroupsConfig extends ContextGroupsConfig {
  readonly hasProjectConfig: boolean
  readonly projectRoot?: string
  readonly projectConfigPath?: string
  readonly projectError?: string
  readonly globalGroups: readonly ContextGroup[]
  readonly projectGroups: readonly ContextGroup[]
  readonly hiddenGlobalGroups: ReadonlySet<string>
  readonly pinnedByProject: ReadonlySet<string>
}

export interface DiscoveredProjectConfig {
  readonly projectRoot: string
  readonly filePath: string
  readonly mtimeMs: number
}

interface RawGroup {
  id?: unknown
  name?: unknown
  description?: unknown
  skills?: unknown
  skill_roots?: unknown
  tools?: unknown
  pinned?: unknown
  mcp?: unknown
}

interface RawConfig {
  groups?: unknown
  excluded_skills?: unknown
  always_visible?: unknown
  inline_skills?: unknown
  catalog_description_max_length?: unknown
  ponytail_mode?: unknown
  ponytail_skill_path?: unknown
}

interface RawProjectConfig {
  pin_global_groups?: unknown
  hide_global_groups?: unknown
  excluded_skills?: unknown
  always_visible?: unknown
  inline_skills?: unknown
  groups?: unknown
}

const PONYTAIL_MODES = new Set<string>(['off', 'lite', 'full', 'ultra'])
const PROTECTED_TOOLS = new Set<string>(['run_code', 'load_group', 'skill'])

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(item => typeof item === 'string')
}

export function expandHome(value: string): string {
  if (value === '~') return homedir()
  if (value.startsWith('~/')) return join(homedir(), value.slice(2))
  return value
}

function normalizeRoot(value: string, baseDir?: string): string {
  const expanded = expandHome(value)
  if (baseDir !== undefined && !isAbsolute(expanded)) return resolve(baseDir, expanded)
  return resolve(expanded)
}

function realOrSelf(value: string): string {
  try {
    return existsSync(value) ? realpathSync(value) : value
  } catch {
    return value
  }
}

function isWithin(child: string, root: string): boolean {
  const rel = relative(root, child)
  return rel === '' || (!rel.startsWith('..' + sep) && rel !== '..' && !isAbsolute(rel))
}

/** Translate the deliberately tiny group glob grammar: `*` and `?` only. */
export function matchesSkillPattern(name: string, pattern: string): boolean {
  if (pattern === name) return true
  if (!pattern.includes('*') && !pattern.includes('?')) return false
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replaceAll('*', '.*').replaceAll('?', '.')
  return new RegExp(`^${escaped}$`).test(name)
}

/** Match a tool name against an exact tool name or `*`/`?` glob pattern (e.g. `ego_*`). */
export function matchesToolPattern(name: string, pattern: string): boolean {
  return matchesSkillPattern(name, pattern)
}

/** Compute exact tool names to deny for one unloaded group. Never denies reserved core tools. */
export function collectGroupDenyTools(group: Pick<ContextGroup, 'toolPatterns'>, restrictableNames: readonly string[]): string[] {
  if (group.toolPatterns.length === 0) return []
  const denied = new Set<string>()
  for (const pattern of group.toolPatterns) {
    if (pattern === '') continue
    if (!pattern.includes('*') && !pattern.includes('?')) {
      if (!PROTECTED_TOOLS.has(pattern)) denied.add(pattern)
      continue
    }
    for (const candidate of restrictableNames) {
      if (!PROTECTED_TOOLS.has(candidate) && matchesToolPattern(candidate, pattern)) {
        denied.add(candidate)
      }
    }
  }
  return [...denied].sort()
}

function parseMcpServer(value: unknown, path: string): GroupMcpServer {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${path}: expected a table`)
  }
  const raw = { ...(value as Record<string, unknown>) }
  const serverName = raw.serverName
  if (typeof serverName !== 'string' || serverName.trim() === '') {
    throw new Error(`${path}: missing string serverName`)
  }
  return { serverName, raw }
}

function parseGroups(rawGroups: unknown[], scope: GroupScope, baseDir?: string): { groups: ContextGroup[]; byId: Map<string, ContextGroup> } {
  const groups: ContextGroup[] = []
  const byId = new Map<string, ContextGroup>()
  const serverOwners = new Map<string, string>()
  rawGroups.forEach((entry, index) => {
    const where = `groups[${index}]`
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) throw new Error(`context-groups: ${where}: expected a table`)
    const raw = entry as RawGroup
    if (typeof raw.id !== 'string' || !/^[a-z0-9][a-z0-9_-]*$/.test(raw.id)) {
      throw new Error(`context-groups: ${where}: id must match [a-z0-9][a-z0-9_-]*`)
    }
    if (byId.has(raw.id)) throw new Error(`context-groups: duplicate group id ${raw.id}`)
    if (raw.name !== undefined && typeof raw.name !== 'string') throw new Error(`context-groups: ${raw.id}: name must be a string`)
    if (raw.description !== undefined && typeof raw.description !== 'string') throw new Error(`context-groups: ${raw.id}: description must be a string`)
    if (raw.skills !== undefined && !isStringArray(raw.skills)) throw new Error(`context-groups: ${raw.id}: skills must be an array of strings`)
    if (raw.skill_roots !== undefined && !isStringArray(raw.skill_roots)) throw new Error(`context-groups: ${raw.id}: skill_roots must be an array of strings`)
    if (raw.tools !== undefined && !isStringArray(raw.tools)) throw new Error(`context-groups: ${raw.id}: tools must be an array of strings`)
    if (raw.pinned !== undefined && typeof raw.pinned !== 'boolean') throw new Error(`context-groups: ${raw.id}: pinned must be a boolean`)
    if (raw.mcp !== undefined && !Array.isArray(raw.mcp)) throw new Error(`context-groups: ${raw.id}: mcp must be an array of tables`)
    const roots = (raw.skill_roots ?? []).map(root => normalizeRoot(root, baseDir))
    const resolvedRoots = [...new Set(roots.map(realOrSelf))]
    const mcp = (raw.mcp ?? []).map((item, mi) => parseMcpServer(item, `groups[${index}].mcp[${mi}]`))
    for (const server of mcp) {
      const prior = serverOwners.get(server.serverName)
      if (prior !== undefined) throw new Error(`context-groups: MCP server ${server.serverName} is in both ${prior} and ${raw.id}`)
      serverOwners.set(server.serverName, raw.id)
    }
    const group: ContextGroup = {
      id: raw.id,
      name: raw.name ?? raw.id,
      description: raw.description ?? '',
      scope,
      skillPatterns: raw.skills ?? [],
      skillRoots: roots,
      resolvedSkillRoots: resolvedRoots,
      toolPatterns: raw.tools ?? [],
      pinned: raw.pinned === true,
      mcp,
    }
    groups.push(group)
    byId.set(group.id, group)
  })
  return { groups, byId }
}

/** Load and structurally validate `~/.dsh/context-groups.toml`. */
export function loadContextGroupsConfig(filePath: string): ContextGroupsConfig {
  const expanded = expandHome(filePath)
  let parsed: RawConfig
  try {
    parsed = parse(readFileSync(expanded, 'utf8')) as RawConfig
  } catch (error) {
    throw new Error(`context-groups: cannot read ${expanded}: ${(error as Error).message}`)
  }
  if (!Array.isArray(parsed.groups)) throw new Error(`context-groups: ${expanded}: groups must be an array of tables`)
  if (parsed.excluded_skills !== undefined && !isStringArray(parsed.excluded_skills)) {
    throw new Error(`context-groups: ${expanded}: excluded_skills must be an array of strings`)
  }
  if (parsed.always_visible !== undefined && !isStringArray(parsed.always_visible)) {
    throw new Error(`context-groups: ${expanded}: always_visible must be an array of strings`)
  }
  if (parsed.inline_skills !== undefined && !isStringArray(parsed.inline_skills)) {
    throw new Error(`context-groups: ${expanded}: inline_skills must be an array of strings`)
  }
  if (parsed.ponytail_mode !== undefined && (typeof parsed.ponytail_mode !== 'string' || !PONYTAIL_MODES.has(parsed.ponytail_mode))) {
    throw new Error(`context-groups: ${expanded}: ponytail_mode must be one of off, lite, full, ultra`)
  }
  if (parsed.ponytail_skill_path !== undefined && typeof parsed.ponytail_skill_path !== 'string') {
    throw new Error(`context-groups: ${expanded}: ponytail_skill_path must be a string`)
  }
  const catalogDescriptionMaxLength = parsed.catalog_description_max_length ?? 100
  if (!Number.isInteger(catalogDescriptionMaxLength) || (catalogDescriptionMaxLength as number) < 3) {
    throw new Error(`context-groups: ${expanded}: catalog_description_max_length must be an integer >= 3`)
  }
  const { groups, byId } = parseGroups(parsed.groups, 'global')
  return {
    filePath: expanded,
    groups,
    byId,
    excludedSkills: parsed.excluded_skills ?? [],
    alwaysVisible: parsed.always_visible ?? [],
    inlineSkills: parsed.inline_skills ?? [],
    catalogDescriptionMaxLength: catalogDescriptionMaxLength as number,
    ponytailMode: parsed.ponytail_mode as PonytailMode | undefined,
    ponytailSkillPath: parsed.ponytail_skill_path === undefined ? undefined : expandHome(parsed.ponytail_skill_path),
  }
}

/** Walk upward from `cwd` to locate the enclosing `.git` root; falls back to `resolve(cwd)`. */
export function discoverProjectRoot(cwd: string): string {
  const start = resolve(cwd)
  let dir = start
  for (;;) {
    if (existsSync(join(dir, '.git'))) return dir
    const parent = dirname(dir)
    if (parent === dir) return start
    dir = parent
  }
}

/** Locate `<projectRoot>/.dsh/context-groups.toml` for a session `cwd`, if present. */
export function discoverProjectConfig(cwd: string): DiscoveredProjectConfig | undefined {
  const projectRoot = discoverProjectRoot(cwd)
  const filePath = join(projectRoot, '.dsh', 'context-groups.toml')
  try {
    const st = statSync(filePath)
    if (!st.isFile()) return undefined
    return { projectRoot, filePath, mtimeMs: st.mtimeMs }
  } catch {
    return undefined
  }
}

/** Load and validate `<projectRoot>/.dsh/context-groups.toml`. */
export function loadProjectContextGroupsConfig(filePath: string, projectRoot: string): ProjectContextGroupsConfig {
  const expanded = resolve(expandHome(filePath))
  let parsed: RawProjectConfig
  try {
    parsed = parse(readFileSync(expanded, 'utf8')) as RawProjectConfig
  } catch (error) {
    throw new Error(`project context-groups: cannot read ${expanded}: ${(error as Error).message}`)
  }
  if (parsed.pin_global_groups !== undefined && !isStringArray(parsed.pin_global_groups)) {
    throw new Error(`project context-groups: ${expanded}: pin_global_groups must be an array of strings`)
  }
  if (parsed.hide_global_groups !== undefined && !isStringArray(parsed.hide_global_groups)) {
    throw new Error(`project context-groups: ${expanded}: hide_global_groups must be an array of strings`)
  }
  if (parsed.excluded_skills !== undefined && !isStringArray(parsed.excluded_skills)) {
    throw new Error(`project context-groups: ${expanded}: excluded_skills must be an array of strings`)
  }
  if (parsed.always_visible !== undefined && !isStringArray(parsed.always_visible)) {
    throw new Error(`project context-groups: ${expanded}: always_visible must be an array of strings`)
  }
  if (parsed.inline_skills !== undefined && !isStringArray(parsed.inline_skills)) {
    throw new Error(`project context-groups: ${expanded}: inline_skills must be an array of strings`)
  }
  if (parsed.groups !== undefined && !Array.isArray(parsed.groups)) {
    throw new Error(`project context-groups: ${expanded}: groups must be an array of tables`)
  }
  const { groups } = parseGroups(parsed.groups ?? [], 'project', resolve(projectRoot))
  return {
    filePath: expanded,
    projectRoot: resolve(projectRoot),
    pinGlobalGroups: parsed.pin_global_groups ?? [],
    hideGlobalGroups: parsed.hide_global_groups ?? [],
    excludedSkills: parsed.excluded_skills ?? [],
    alwaysVisible: parsed.always_visible ?? [],
    inlineSkills: parsed.inline_skills ?? [],
    groups,
  }
}

/** Merge global and optional project configuration into an effective session config. Never throws on collisions; degrades and reports `projectError`. */
export function mergeConfigs(
  globalConfig: ContextGroupsConfig,
  projectConfig?: ProjectContextGroupsConfig,
  initialProjectError?: string,
  fallbackProjectMeta?: { readonly projectRoot?: string; readonly projectConfigPath?: string },
): EffectiveContextGroupsConfig {
  if (projectConfig === undefined) {
    return {
      ...globalConfig,
      hasProjectConfig: false,
      projectRoot: fallbackProjectMeta?.projectRoot,
      projectConfigPath: fallbackProjectMeta?.projectConfigPath,
      projectError: initialProjectError,
      globalGroups: globalConfig.groups,
      projectGroups: [],
      hiddenGlobalGroups: new Set(),
      pinnedByProject: new Set(),
    }
  }
  const warnings: string[] = initialProjectError ? [initialProjectError] : []
  const hiddenGlobalGroups = new Set<string>(projectConfig.hideGlobalGroups)
  const pinnedByProject = new Set<string>()
  for (const id of projectConfig.pinGlobalGroups) {
    if (hiddenGlobalGroups.has(id)) {
      warnings.push(`global group "${id}" is in both pin_global_groups and hide_global_groups; hide_global_groups wins`)
      continue
    }
    if (!globalConfig.byId.has(id)) {
      warnings.push(`pin_global_groups references unknown global group "${id}"`)
      continue
    }
    pinnedByProject.add(id)
  }

  const visibleGlobalGroups: ContextGroup[] = []
  const activeServers = new Map<string, string>()
  for (const group of globalConfig.groups) {
    if (hiddenGlobalGroups.has(group.id)) continue
    const extraPinned = pinnedByProject.has(group.id) && !group.pinned
    const effectiveGroup: ContextGroup = extraPinned
      ? { ...group, pinned: true, pinnedByProject: true }
      : group
    visibleGlobalGroups.push(effectiveGroup)
    for (const server of group.mcp) activeServers.set(server.serverName, group.id)
  }

  const validProjectGroups: ContextGroup[] = []
  for (const group of projectConfig.groups) {
    if (globalConfig.byId.has(group.id)) {
      warnings.push(`project group id "${group.id}" collides with global group id; ignored`)
      continue
    }
    const collidingServer = group.mcp.find(server => activeServers.has(server.serverName))
    if (collidingServer !== undefined) {
      warnings.push(`project group "${group.id}" MCP server "${collidingServer.serverName}" collides with group "${activeServers.get(collidingServer.serverName)}"; ignored`)
      continue
    }
    validProjectGroups.push(group)
    for (const server of group.mcp) activeServers.set(server.serverName, group.id)
  }

  const groups = [...visibleGlobalGroups, ...validProjectGroups]
  const byId = new Map<string, ContextGroup>(groups.map(group => [group.id, group]))
  return {
    ...globalConfig,
    groups,
    byId,
    excludedSkills: [...new Set([...globalConfig.excludedSkills, ...projectConfig.excludedSkills])],
    alwaysVisible: [...new Set([...globalConfig.alwaysVisible, ...projectConfig.alwaysVisible])],
    inlineSkills: [...new Set([...globalConfig.inlineSkills, ...projectConfig.inlineSkills])],
    hasProjectConfig: true,
    projectRoot: projectConfig.projectRoot,
    projectConfigPath: projectConfig.filePath,
    projectError: warnings.length > 0 ? warnings.join('; ') : undefined,
    globalGroups: globalConfig.groups,
    projectGroups: validProjectGroups,
    hiddenGlobalGroups,
    pinnedByProject,
  }
}

export interface SkillPathLike {
  readonly name: string
  readonly source: string
  readonly resourceBase?: { readonly kind: string; readonly path?: string } | undefined
}

function matchSkillInGroups(groups: readonly ContextGroup[], skill: SkillPathLike, realpathCache: Map<string, string>): ContextGroup | undefined {
  for (const group of groups) {
    if (group.skillPatterns.some(pattern => matchesSkillPattern(skill.name, pattern))) return group
  }
  const base = skill.resourceBase
  if (base?.kind !== 'directory' || typeof base.path !== 'string') return undefined
  const rawPath = resolve(base.path)
  let realPath = realpathCache.get(rawPath)
  if (realPath === undefined) {
    realPath = realOrSelf(rawPath)
    realpathCache.set(rawPath, realPath)
  }
  for (const group of groups) {
    if (group.skillRoots.some(root => isWithin(rawPath, root)) || group.resolvedSkillRoots.some(root => isWithin(realPath, root))) {
      return group
    }
  }
  return undefined
}

/** Resolve which group owns one skill within a group list or config; undefined means ungrouped. */
export function groupForSkill(
  config: Pick<ContextGroupsConfig, 'groups'> | EffectiveContextGroupsConfig,
  skill: SkillPathLike,
  realpathCache: Map<string, string>,
): ContextGroup | undefined {
  if ('projectGroups' in config && (skill.source === 'project-dsh' || skill.source === 'project-agents')) {
    return matchSkillInGroups(config.projectGroups, skill, realpathCache)
  }
  if ('globalGroups' in config && skill.source === 'user-dsh') {
    return matchSkillInGroups(config.globalGroups, skill, realpathCache)
  }
  return matchSkillInGroups(config.groups, skill, realpathCache)
}

/** Match a skill by explicit `skills` patterns only (used for gating plugin-bundled skills like `darwin-skill`). */
export function groupForExplicitSkillName(groups: readonly ContextGroup[], skillName: string): ContextGroup | undefined {
  for (const group of groups) {
    if (group.skillPatterns.some(pattern => matchesSkillPattern(skillName, pattern))) return group
  }
  return undefined
}

/** Project-local and bundled skills stay outside the global grouped corpus unless matched by a project group. */
export function isExemptSource(source: string): boolean {
  return source === 'project-dsh' || source === 'project-agents' || source === 'bundled' || source === 'runtime'
}
