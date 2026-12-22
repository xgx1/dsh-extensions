import { describe, expect, it } from 'vitest'
import { groupForSkill, type ContextGroup, type ContextGroupsConfig, type SkillPathLike } from '../src/config.ts'
import { isSkillVisibleByPolicy } from '../src/policy.ts'

function group(id: string, partial: Partial<ContextGroup> = {}): ContextGroup {
  return {
    id, name: id, description: '', skillPatterns: [], skillRoots: [], resolvedSkillRoots: [], pinned: false, mcp: [],
    ...partial,
  }
}

function config(groups: ContextGroup[], excludedSkills: string[] = [], alwaysVisible: string[] = []): ContextGroupsConfig {
  return {
    filePath: '/tmp/groups.toml', groups, byId: new Map(groups.map(item => [item.id, item])),
    excludedSkills, alwaysVisible, catalogDescriptionMaxLength: 100,
  }
}

function visible(cfg: ContextGroupsConfig, skill: SkillPathLike, loaded: string[] = []): boolean {
  return isSkillVisibleByPolicy({
    config: cfg, skill, loadedGroupIds: new Set(loaded), groupOf: item => groupForSkill(cfg, item, new Map()),
  })
}

describe('skill visibility policy', () => {
  const base = group('base', { pinned: true, skillPatterns: ['speak-human'] })
  const ue = group('ue', { skillPatterns: ['ue-*'] })
  const cfg = config([base, ue], ['excluded-one'], ['always-*'])

  it('auto-loads pinned groups and hides unloaded groups', () => {
    expect(visible(cfg, { name: 'speak-human', source: 'user-dsh' })).toBe(true)
    expect(visible(cfg, { name: 'ue-build', source: 'user-dsh' })).toBe(false)
    expect(visible(cfg, { name: 'ue-build', source: 'user-dsh' }, ['ue'])).toBe(true)
  })

  it('hides ungrouped user skills but keeps direct /name lookup independent', () => {
    expect(visible(cfg, { name: 'not-in-catalog', source: 'user-dsh' })).toBe(false)
  })

  it('keeps project, agents, bundled and plugin-derived skills visible', () => {
    for (const source of ['project-dsh', 'project-agents', 'bundled', 'runtime', 'plugin-x']) {
      expect(visible(cfg, { name: 'anything', source })).toBe(true)
    }
  })

  it('lets exclusions win and supports always-visible patterns', () => {
    expect(visible(cfg, { name: 'excluded-one', source: 'project-dsh' })).toBe(false)
    expect(visible(cfg, { name: 'always-visible', source: 'user-dsh' })).toBe(true)
  })
})
