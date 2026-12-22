import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { parse } from 'smol-toml'

/** One MCP server entry exactly as it will be handed to `@deepseek-ai/dsh-mcp-client`. */
export interface GroupMcpServer {
  readonly serverName: string
  readonly raw: Record<string, unknown>
}

/** A curated group: zero or more skill matchers and zero or more MCP servers. */
export interface ContextGroup {
  readonly id: string
  readonly name: string
  readonly description: string
  readonly skillPatterns: readonly string[]
  readonly skillRoots: readonly string[]
  /** Roots expanded with realpath, so symlinked skill dirs also match their source repository. */
  readonly resolvedSkillRoots: readonly string[]
  readonly pinned: boolean
  readonly mcp: readonly GroupMcpServer[]
}

export interface ContextGroupsConfig {
  readonly filePath: string
  readonly groups: readonly ContextGroup[]
  readonly byId: ReadonlyMap<string, ContextGroup>
  readonly excludedSkills: readonly string[]
  readonly alwaysVisible: readonly string[]
  readonly catalogDescriptionMaxLength: number
}

interface RawGroup { id?: unknown; name?: unknown; description?: unknown; skills?: unknown; skill_roots?: unknown; pinned?: unknown; mcp?: unknown }
interface RawConfig { groups?: unknown; excluded_skills?: unknown; always_visible?: unknown; catalog_description_max_length?: unknown }

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(item => typeof item === 'string')
}

function expandHome(value: string): string {
  if (value === '~') return homedir()
  if (value.startsWith('~/')) return join(homedir(), value.slice(2))
  return value
}

function normalizeRoot(value: string): string {
  return resolve(expandHome(value))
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
  const catalogDescriptionMaxLength = parsed.catalog_description_max_length ?? 100
  if (!Number.isInteger(catalogDescriptionMaxLength) || (catalogDescriptionMaxLength as number) < 3) {
    throw new Error(`context-groups: ${expanded}: catalog_description_max_length must be an integer >= 3`)
  }
  const groups: ContextGroup[] = []
  const byId = new Map<string, ContextGroup>()
  const serverOwners = new Map<string, string>()
  parsed.groups.forEach((entry, index) => {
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
    if (raw.pinned !== undefined && typeof raw.pinned !== 'boolean') throw new Error(`context-groups: ${raw.id}: pinned must be a boolean`)
    if (raw.mcp !== undefined && !Array.isArray(raw.mcp)) throw new Error(`context-groups: ${raw.id}: mcp must be an array of tables`)
    const roots = (raw.skill_roots ?? []).map(normalizeRoot)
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
      skillPatterns: raw.skills ?? [],
      skillRoots: roots,
      resolvedSkillRoots: resolvedRoots,
      pinned: raw.pinned === true,
      mcp,
    }
    groups.push(group)
    byId.set(group.id, group)
  })
  return {
    filePath: expanded,
    groups,
    byId,
    excludedSkills: parsed.excluded_skills ?? [],
    alwaysVisible: parsed.always_visible ?? [],
    catalogDescriptionMaxLength: catalogDescriptionMaxLength as number,
  }
}

export interface SkillPathLike {
  readonly name: string
  readonly source: string
  readonly resourceBase?: { readonly kind: string; readonly path?: string } | undefined
}

/** Resolve which group owns one skill; undefined means ungrouped. */
export function groupForSkill(config: ContextGroupsConfig, skill: SkillPathLike, realpathCache: Map<string, string>): ContextGroup | undefined {
  for (const group of config.groups) {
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
  for (const group of config.groups) {
    if (group.skillRoots.some(root => isWithin(rawPath, root)) || group.resolvedSkillRoots.some(root => isWithin(realPath, root))) {
      return group
    }
  }
  return undefined
}

/** Project-local and bundled skills stay outside the grouped corpus by policy. */
export function isExemptSource(source: string): boolean {
  return source === 'project-dsh' || source === 'project-agents' || source === 'bundled' || source === 'runtime'
}
