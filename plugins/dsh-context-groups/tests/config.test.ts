import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, describe, expect, it } from 'vitest'
import {
  collectGroupDenyTools,
  discoverProjectConfig,
  discoverProjectRoot,
  groupForSkill,
  loadContextGroupsConfig,
  loadProjectContextGroupsConfig,
  matchesSkillPattern,
  matchesToolPattern,
  mergeConfigs,
} from '../src/config.ts'

const tempDirs: string[] = []
function makeTempDir(prefix = 'context-groups-test-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function withConfig(text: string): string {
  const dir = makeTempDir()
  const path = join(dir, 'groups.toml')
  writeFileSync(path, text)
  return path
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('matchesSkillPattern & matchesToolPattern', () => {
  it('supports exact names and the tiny * / ? glob grammar', () => {
    expect(matchesSkillPattern('base-skill', 'base-skill')).toBe(true)
    expect(matchesSkillPattern('ue-code', 'ue-*')).toBe(true)
    expect(matchesSkillPattern('ue-code', 'ue-?ode')).toBe(true)
    expect(matchesSkillPattern('ue-code', 'other-*')).toBe(false)
    expect(matchesSkillPattern('a.b', 'a.b')).toBe(true)
    expect(matchesToolPattern('ego_click', 'ego_*')).toBe(true)
    expect(matchesToolPattern('blender_py', 'blender_*')).toBe(true)
    expect(matchesToolPattern('seat_input', 'seat_input')).toBe(true)
    expect(matchesToolPattern('bash', 'ego_*')).toBe(false)
  })
})

describe('collectGroupDenyTools', () => {
  it('expands glob patterns against restrictable tools, preserves exact names, and protects core tools', () => {
    const denied = collectGroupDenyTools(
      { toolPatterns: ['ego_*', 'seat_input', 'run_code', 'load_group', 'skill', 'unregistered_exact'] },
      ['bash', 'ego_click', 'ego_navigate', 'blender_py', 'run_code', 'load_group'],
    )
    expect(denied).toEqual(['ego_click', 'ego_navigate', 'seat_input', 'unregistered_exact'])
  })
})

describe('loadContextGroupsConfig', () => {
  it('loads groups, roots, tools, inline_skills, ponytail_mode, MCP servers and catalog limit', () => {
    const path = withConfig([
      'catalog_description_max_length = 88',
      'excluded_skills = ["hidden"]',
      'always_visible = ["wanted-*"]',
      'inline_skills = ["short-rule"]',
      'ponytail_mode = "ultra"',
      '[[groups]]',
      'id = "base"',
      'name = "基础"',
      'description = "常驻组"',
      'pinned = true',
      'skills = ["wanted-*"]',
      'tools = ["ego_*", "seat_input"]',
      '[[groups.mcp]]',
      'serverName = "srv"',
      'toolLoading = "on-demand"',
    ].join('\n'))
    const config = loadContextGroupsConfig(path)
    expect(config.catalogDescriptionMaxLength).toBe(88)
    expect(config.excludedSkills).toEqual(['hidden'])
    expect(config.alwaysVisible).toEqual(['wanted-*'])
    expect(config.inlineSkills).toEqual(['short-rule'])
    expect(config.ponytailMode).toBe('ultra')
    expect(config.groups[0]).toMatchObject({
      id: 'base',
      scope: 'global',
      pinned: true,
      skillPatterns: ['wanted-*'],
      toolPatterns: ['ego_*', 'seat_input'],
    })
    expect(config.groups[0]?.mcp[0]).toMatchObject({ serverName: 'srv', raw: { serverName: 'srv', toolLoading: 'on-demand' } })
  })

  it('defaults catalog_description_max_length to the old tool-skill value', () => {
    const config = loadContextGroupsConfig(withConfig('[[groups]]\nid = "base"\n'))
    expect(config.catalogDescriptionMaxLength).toBe(100)
    expect(config.inlineSkills).toEqual([])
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

describe('project-level discovery and merging', () => {
  it('walks upward to .git (dir or worktree file) and discovers .dsh/context-groups.toml', () => {
    const repo = makeTempDir('cg-repo-')
    const nested = join(repo, 'packages', 'sub')
    mkdirSync(nested, { recursive: true })
    writeFileSync(join(repo, '.git'), 'gitdir: /tmp/fake\n')
    expect(discoverProjectRoot(nested)).toBe(repo)
    expect(discoverProjectConfig(nested)).toBeUndefined()

    mkdirSync(join(repo, '.dsh'), { recursive: true })
    const projToml = join(repo, '.dsh', 'context-groups.toml')
    writeFileSync(projToml, 'pin_global_groups = ["code-search"]\n')
    const found = discoverProjectConfig(nested)
    expect(found?.projectRoot).toBe(repo)
    expect(found?.filePath).toBe(projToml)
  })

  it('rejects project group ids colliding with global group ids gracefully without throwing', () => {
    const globalCfg = loadContextGroupsConfig(withConfig([
      '[[groups]]', 'id = "base"', 'pinned = true',
      '[[groups]]', 'id = "code-search"', '[[groups.mcp]]', 'serverName = "cbm"',
    ].join('\n')))
    const repo = makeTempDir('cg-merge-')
    mkdirSync(join(repo, '.dsh'), { recursive: true })
    const projPath = join(repo, '.dsh', 'context-groups.toml')
    writeFileSync(projPath, [
      'pin_global_groups = ["code-search", "base"]',
      'hide_global_groups = ["base"]',
      'excluded_skills = ["bad-skill"]',
      '[[groups]]',
      'id = "code-search"',
      'name = "Collision"',
      '[[groups]]',
      'id = "myproj-qa"',
      'name = "Project QA"',
      'skill_roots = [".dsh/skills/qa"]',
    ].join('\n'))
    const projCfg = loadProjectContextGroupsConfig(projPath, repo)
    const effective = mergeConfigs(globalCfg, projCfg)
    expect(effective.hasProjectConfig).toBe(true)
    // hide wins over pin
    expect(effective.hiddenGlobalGroups.has('base')).toBe(true)
    expect(effective.byId.has('base')).toBe(false)
    // code-search pinned by project
    expect(effective.byId.get('code-search')?.pinned).toBe(true)
    expect(effective.byId.get('code-search')?.pinnedByProject).toBe(true)
    // colliding project group ignored, non-colliding kept
    expect(effective.projectGroups.map(g => g.id)).toEqual(['myproj-qa'])
    expect(effective.projectGroups[0]?.skillRoots).toEqual([join(repo, '.dsh', 'skills', 'qa')])
    expect(effective.projectError).toContain('collides with global group id')
    expect(effective.projectError).toContain('hide_global_groups wins')
    expect(effective.excludedSkills).toContain('bad-skill')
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
