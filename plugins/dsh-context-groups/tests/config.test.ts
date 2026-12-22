import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, describe, expect, it } from 'vitest'
import { groupForSkill, loadContextGroupsConfig, matchesSkillPattern } from '../src/config.ts'

const tempDirs: string[] = []
function withConfig(text: string) {
  const dir = mkdtempSync(join(tmpdir(), 'context-groups-test-'))
  tempDirs.push(dir)
  const path = join(dir, 'groups.toml')
  writeFileSync(path, text)
  return path
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('matchesSkillPattern', () => {
  it('supports exact names and the tiny * / ? glob grammar', () => {
    expect(matchesSkillPattern('base-skill', 'base-skill')).toBe(true)
    expect(matchesSkillPattern('ue-code', 'ue-*')).toBe(true)
    expect(matchesSkillPattern('ue-code', 'ue-?ode')).toBe(true)
    expect(matchesSkillPattern('ue-code', 'other-*')).toBe(false)
    expect(matchesSkillPattern('a.b', 'a.b')).toBe(true)
  })
})

describe('loadContextGroupsConfig', () => {
  it('loads groups, roots, MCP servers and the legacy catalog limit', () => {
    const path = withConfig([
      'catalog_description_max_length = 88',
      'excluded_skills = ["hidden"]',
      'always_visible = ["wanted-*"]',
      '[[groups]]',
      'id = "base"',
      'name = "基础"',
      'description = "常驻组"',
      'pinned = true',
      'skills = ["wanted-*"]',
      '[[groups.mcp]]',
      'serverName = "srv"',
      'toolLoading = "on-demand"',
    ].join('\n'))
    const config = loadContextGroupsConfig(path)
    expect(config.catalogDescriptionMaxLength).toBe(88)
    expect(config.excludedSkills).toEqual(['hidden'])
    expect(config.alwaysVisible).toEqual(['wanted-*'])
    expect(config.groups[0]).toMatchObject({ id: 'base', pinned: true, skillPatterns: ['wanted-*'] })
    expect(config.groups[0]?.mcp[0]).toMatchObject({ serverName: 'srv', raw: { serverName: 'srv', toolLoading: 'on-demand' } })
  })

  it('defaults catalog_description_max_length to the old tool-skill value', () => {
    const config = loadContextGroupsConfig(withConfig('[[groups]]\nid = "base"\n'))
    expect(config.catalogDescriptionMaxLength).toBe(100)
  })

  it('rejects duplicate groups and duplicate MCP ownership', () => {
    expect(() => loadContextGroupsConfig(withConfig([
      '[[groups]]', 'id = "a"', '[[groups]]', 'id = "a"',
    ].join('\n')))).toThrow(/duplicate group id/)
    expect(() => loadContextGroupsConfig(withConfig([
      '[[groups]]', 'id = "a"', '[[groups.mcp]]', 'serverName = "srv"',
      '[[groups]]', 'id = "b"', '[[groups.mcp]]', 'serverName = "srv"',
    ].join('\n')))).toThrow(/MCP server srv is in both a and b/)
  })
})

describe('groupForSkill', () => {
  it('matches explicit names first, then symlink-aware skill roots', () => {
    const path = withConfig([
      '[[groups]]', 'id = "named"', 'skills = ["special"]',
      '[[groups]]', 'id = "rooted"', 'skill_roots = ["/tmp/root-a"]',
    ].join('\n'))
    const config = loadContextGroupsConfig(path)
    const cache = new Map<string, string>()
    expect(groupForSkill(config, { name: 'special', source: 'user-dsh' }, cache)?.id).toBe('named')
    expect(groupForSkill(config, {
      name: 'inside', source: 'user-dsh', resourceBase: { kind: 'directory', path: '/tmp/root-a/pkg/inside' },
    }, cache)?.id).toBe('rooted')
    expect(groupForSkill(config, {
      name: 'outside', source: 'user-dsh', resourceBase: { kind: 'directory', path: '/tmp/root-b/outside' },
    }, cache)).toBeUndefined()
  })
})
