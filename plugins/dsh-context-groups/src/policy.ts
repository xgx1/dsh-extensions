/** Pure skill-visibility policy shared by the host plugin and focused tests. */
import { matchesSkillPattern, type ContextGroup, type ContextGroupsConfig, type SkillPathLike } from './config.ts'

export interface VisibilityInput<S extends SkillPathLike = SkillPathLike> {
  readonly config: ContextGroupsConfig
  readonly skill: S
  readonly loadedGroupIds: ReadonlySet<string>
  readonly groupOf: (skill: S) => ContextGroup | undefined
}

/**
 * Grouping only governs `~/.dsh/skills` (`user-dsh`). Project-local, bundled,
 * and plugin-provided skills remain visible. Excluded names are hidden even
 * from user `/name` invocation; visibility only gates the model catalog and
 * the model-facing `skill` tool.
 */
export function isSkillVisibleByPolicy<S extends SkillPathLike>(input: VisibilityInput<S>): boolean {
  const { config, skill, loadedGroupIds, groupOf } = input
  if (config.excludedSkills.includes(skill.name)) return false
  if (skill.source !== 'user-dsh') return true
  if (config.alwaysVisible.some(pattern => matchesSkillPattern(skill.name, pattern))) return true
  const group = groupOf(skill)
  if (group === undefined) return false
  return group.pinned || loadedGroupIds.has(group.id)
}
