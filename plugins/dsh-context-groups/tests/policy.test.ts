import { describe, expect, it } from 'vitest'
import { groupForSkill, mergeConfigs, type ContextGroup, type ContextGroupsConfig, type ProjectContextGroupsConfig, type SkillPathLike } from '../src/config.ts'
import { isSkillVisibleByPolicy } from '../src/policy.ts'

function makeGroup(partial: Partial<ContextGroup> & Pick<ContextGroup, 'id'>): ContextGroup {
  return {
    name: partial.id,
    description: '',
    scope: 'global',
    skillPatterns: [],
    skillRoots: [],
    resolvedSkillRoots: [],
    toolPatterns: [],
    pinned: false,
    mcp: [],
    ...partial,
  }
}

function makeConfig(groups: ContextGroup[], extra: Partial<ContextGroupsConfig> = {}): ContextGroupsConfig {
  return {
    filePath: '/tmp/context-groups.toml',
    groups,
    byId: new Map(groups.map(group => [group.id, group])),
    excludedSkills: [],
    alwaysVisible: [],
    inlineSkills: [],
    catalogDescriptionMaxLength: 100,
    ...extra,
  }
}

function visible(config: ContextGroupsConfig, skill: SkillPathLike, loaded: string[] = []): boolean {
  const cache = new Map<string, string>()
  return isSkillVisibleByPolicy({
    config,
    skill,
    loadedGroupIds: new Set(loaded),
    groupOf: candidate => groupForSkill(config, candidate, cache),
  })
}

describe('isSkillVisibleByPolicy', () => {
  const cfg = makeConfig([
    makeGroup({ id: 'base', pinned: true, skillPatterns: ['base-*'] }),
    makeGroup({ id: 'ue', skillPatterns: ['ue-*'] }),
    makeGroup({ id: 'skill-evolution', skillPatterns: ['darwin-skill', 'writing-skills'] }),
  ], {
    excludedSkills: ['excluded-one'],
    alwaysVisible: ['always-*'],
  })

  it('shows pinned groups and hides unloaded groups until loaded', () => {
    expect(visible(cfg, { name: 'base-rule', source: 'user-dsh' })).toBe(true)
    expect(visible(cfg, { name: 'ue-build', source: 'user-dsh' })).toBe(false)
    expect(visible(cfg, { name: 'ue-build', source: 'user-dsh' }, ['ue'])).toBe(true)
  })

  it('hides ungrouped user skills but keeps direct /name lookup independent', () => {
    expect(visible(cfg, { name: 'not-in-catalog', source: 'user-dsh' })).toBe(false)
  })

  it('keeps project, agents, bundled and unmatched plugin-derived skills visible', () => {
    for (const source of ['project-dsh', 'project-agents', 'bundled', 'runtime', 'plugin-x']) {
      expect(visible(cfg, { name: 'anything', source })).toBe(true)
    }
  })

  it('gates plugin-derived skills when explicitly named in a group', () => {
    expect(visible(cfg, { name: 'darwin-skill', source: 'plugin-darwin' })).toBe(false)
    expect(visible(cfg, { name: 'darwin-skill', source: 'plugin-darwin' }, ['skill-evolution'])).toBe(true)
  })

  it('lets exclusions win and supports always-visible patterns', () => {
    expect(visible(cfg, { name: 'excluded-one', source: 'project-dsh' })).toBe(false)
    expect(visible(cfg, { name: 'always-visible', source: 'user-dsh' })).toBe(true)
  })

  it('supports project-level pin_global_groups, hide_global_groups, project groups, and ungrouped project fail-open', () => {
    const project: ProjectContextGroupsConfig = {
      filePath: '/repo/.dsh/context-groups.toml',
      projectRoot: '/repo',
      pinGlobalGroups: ['ue'],
      hideGlobalGroups: ['base'],
      excludedSkills: ['proj-secret'],
      alwaysVisible: [],
      inlineSkills: [],
      groups: [
        makeGroup({ id: 'proj-qa', scope: 'project', skillPatterns: ['qa-*'] }),
      ],
    }
    const effective = mergeConfigs(cfg, project)
    // Pinned by project: ue becomes visible without load_group
    expect(visible(effective, { name: 'ue-build', source: 'user-dsh' })).toBe(true)
    // Hidden by project: base is hidden even though globally pinned
    expect(visible(effective, { name: 'base-rule', source: 'user-dsh' })).toBe(false)
    // Project skill matched by unloaded project group is hidden until loaded
    expect(visible(effective, { name: 'qa-smoke', source: 'project-dsh' })).toBe(false)
    expect(visible(effective, { name: 'qa-smoke', source: 'project-dsh' }, ['proj-qa'])).toBe(true)
    // Ungrouped project skill stays visible (fail-open iron law)
    expect(visible(effective, { name: 'my-local-helper', source: 'project-dsh' })).toBe(true)
    // Project excluded_skills hides across all sources
    expect(visible(effective, { name: 'proj-secret', source: 'project-dsh' })).toBe(false)
  })
})
