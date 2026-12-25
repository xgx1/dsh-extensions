/** Pure skill-visibility policy shared by the host plugin and focused tests. */
import {
  groupForExplicitSkillName,
  matchesSkillPattern,
  type ContextGroup,
  type ContextGroupsConfig,
  type EffectiveContextGroupsConfig,
  type SkillPathLike,
} from './config.ts'

export interface VisibilityInput<S extends SkillPathLike = SkillPathLike> {
  readonly config: ContextGroupsConfig | EffectiveContextGroupsConfig
  readonly skill: S
  readonly loadedGroupIds: ReadonlySet<string>
  readonly groupOf: (skill: S) => ContextGroup | undefined
}

function isEffectiveConfig(config: ContextGroupsConfig | EffectiveContextGroupsConfig): config is EffectiveContextGroupsConfig {
  return 'hiddenGlobalGroups' in config && 'projectGroups' in config
}

/**
 * Decide whether a skill is visible in the model catalog and `skill` tool:
 * 1. `excludedSkills` (global ∪ project) always hides across every source.
 * 2. `alwaysVisible` (global ∪ project) always shows.
 * 3. `project-dsh` / `project-agents`: hidden only if matched by an unloaded, non-pinned project group;
 *    ungrouped project skills stay visible by default (zero-config & fail-open compatibility).
 * 4. `user-dsh`: hidden when ungrouped or hidden by `hide_global_groups`; otherwise visible iff pinned or loaded.
 * 5. Other sources (`bundled`, `runtime`, plugins): visible by default, unless explicitly named in a group's `skills` patterns.
 */
export function isSkillVisibleByPolicy<S extends SkillPathLike>(input: VisibilityInput<S>): boolean {
  const { config, skill, loadedGroupIds, groupOf } = input
  if (config.excludedSkills.includes(skill.name)) return false
  if (config.alwaysVisible.some(pattern => matchesSkillPattern(skill.name, pattern))) return true

  const effective = isEffectiveConfig(config) ? config : undefined

  if (skill.source === 'project-dsh' || skill.source === 'project-agents') {
    if (effective === undefined || effective.projectGroups.length === 0) return true
    const projectGroup = groupOf(skill)
    if (projectGroup === undefined || projectGroup.scope !== 'project') return true
    return projectGroup.pinned || loadedGroupIds.has(projectGroup.id)
  }

  if (skill.source !== 'user-dsh') {
    const explicit = groupForExplicitSkillName(config.groups, skill.name)
    if (explicit === undefined) return true
    return explicit.pinned || loadedGroupIds.has(explicit.id)
  }

  const group = groupOf(skill)
  if (group === undefined) return false
  if (effective !== undefined) {
    if (effective.hiddenGlobalGroups.has(group.id)) return false
    const resolved = effective.byId.get(group.id)
    if (resolved === undefined) return false
    return resolved.pinned || loadedGroupIds.has(resolved.id)
  }
  return group.pinned || loadedGroupIds.has(group.id)
}
