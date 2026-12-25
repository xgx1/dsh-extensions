/** Static KV-cache-friendly system prompt sections: inline_skills and static ponytail rules. */
import { existsSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { expandHome, type PonytailMode } from './config.ts'

interface CachedFile {
  readonly mtimeMs: number
  readonly body: string
}

const fileCache = new Map<string, CachedFile>()

/** Strip leading UTF-8 BOM and YAML frontmatter (`--- ... ---`) from a SKILL.md document. */
export function stripFrontmatter(raw: string): string {
  const normalized = raw.replace(/^\uFEFF/, '').replaceAll('\r\n', '\n')
  if (!normalized.startsWith('---\n') && normalized !== '---') return normalized.trim()
  const closing = normalized.indexOf('\n---', 3)
  if (closing === -1) return normalized.trim()
  const afterClosing = normalized.indexOf('\n', closing + 4)
  return (afterClosing === -1 ? '' : normalized.slice(afterClosing + 1)).trim()
}

function readSkillBodyCached(filePath: string): string | undefined {
  try {
    const st = statSync(filePath)
    if (!st.isFile()) return undefined
    const cached = fileCache.get(filePath)
    if (cached !== undefined && cached.mtimeMs === st.mtimeMs) return cached.body
    const body = stripFrontmatter(readFileSync(filePath, 'utf8'))
    fileCache.set(filePath, { mtimeMs: st.mtimeMs, body })
    return body
  } catch {
    return undefined
  }
}

export interface InlineSkillsRender {
  readonly text: string
  readonly inlinedNames: ReadonlySet<string>
}

/**
 * Resolve and render `inline_skills` into a deterministic, byte-stable system prompt block.
 * Search order per skill: `<projectRoot>/.dsh/skills`, `<projectRoot>/.agents/skills`, `<globalSkillsRoot>`.
 */
export function renderInlineSkills(
  skillNames: readonly string[],
  options: { readonly projectRoot?: string; readonly globalSkillsRoot?: string } = {},
): InlineSkillsRender {
  const unique: string[] = []
  const seen = new Set<string>()
  for (const name of skillNames) {
    const trimmed = name.trim()
    if (trimmed === '' || seen.has(trimmed)) continue
    seen.add(trimmed)
    unique.push(trimmed)
  }
  if (unique.length === 0) return { text: '', inlinedNames: new Set() }

  const globalRoot = expandHome(options.globalSkillsRoot ?? '~/.dsh/skills')
  const searchRoots: string[] = []
  if (options.projectRoot !== undefined) {
    searchRoots.push(join(options.projectRoot, '.dsh', 'skills'))
    searchRoots.push(join(options.projectRoot, '.agents', 'skills'))
  }
  searchRoots.push(globalRoot)

  const blocks: string[] = []
  const inlinedNames = new Set<string>()
  for (const name of unique) {
    let body: string | undefined
    for (const root of searchRoots) {
      const candidate = join(root, name, 'SKILL.md')
      body = readSkillBodyCached(candidate)
      if (body !== undefined && body !== '') break
    }
    if (body === undefined || body === '') continue
    inlinedNames.add(name)
    blocks.push(`### ${name}\n\n${body}`)
  }
  if (blocks.length === 0) return { text: '', inlinedNames }
  return {
    text: `## Inline skills\n\n${blocks.join('\n\n')}`,
    inlinedNames,
  }
}

const PONYTAIL_LEVEL_ROW: Record<Exclude<PonytailMode, 'off'>, string> = {
  lite: '| **lite** | Skip unasked extras; reuse existing code before writing new code. |',
  full: '| **full** | Also fold redundant helpers, wrappers, and boilerplate into the smallest complete diff. |',
  ultra: '| **ultra** | Also question the request: before building, push back on any part the need does not justify. |',
}

function filterPonytailSkillBody(raw: string, mode: Exclude<PonytailMode, 'off'>): string {
  const body = stripFrontmatter(raw)
  const modes = new Set(['lite', 'full', 'ultra'])
  return body.split('\n').filter((line) => {
    const tableMatch = line.match(/^\|\s*\*{0,2}(lite|full|ultra)\*{0,2}\s*\|/i)
    if (tableMatch !== null) return tableMatch[1]!.toLowerCase() === mode
    const exampleMatch = line.match(/^-\s*([^:]+):\s*"/)
    if (exampleMatch !== null) {
      const label = exampleMatch[1]!.trim().toLowerCase()
      if (modes.has(label)) return label === mode
    }
    return true
  }).join('\n')
}

function fallbackPonytailRules(mode: Exclude<PonytailMode, 'off'>): string {
  return [
    `PONYTAIL MODE ACTIVE — level: ${mode}`,
    '',
    '# Ponytail',
    '',
    'You are a lazy senior developer. The best code is the code never written. You solve the whole problem with the least new code. End your reply with one or two lines: what you skipped or did not check, and any risk the user must know.',
    '',
    '## Before you write',
    '',
    'Read the task and the code it touches. List every place your change must reach: callers, tests, fixtures, config, exports. Check what your change could break for users: data it would destroy or expose, callers that stop working. That is scope. Extra features are not.',
    '',
    '## The smallest complete change',
    '',
    'Take the first option that fully works:',
    '1. Does it need to exist? Skip features, options and flexibility nobody asked for, and name them in one line.',
    '2. Already in this codebase? Use it the way the surrounding code does.',
    '3. Standard library or a platform feature? Use it, unless the project has its own.',
    '4. An installed dependency? Use it. Never add a dependency for a few lines.',
    '5. Can it be one line a reader gets at a glance? One line.',
    '6. Otherwise: the minimum code that works.',
    '',
    '- Be lazy about the solution, never about the change itself: finish every part the task needs, including callers, tests and fixtures your change breaks.',
    '- No abstraction, wrapper, type conversion, option, config, boilerplate or "for later" code nobody asked for. Deletion beats addition.',
    '- Lazy code without its check is unfinished: new non-trivial logic leaves one small test or an assert-based self-check.',
    '- A shortcut with a known limit gets a code comment: `shortcut: <the limit>, <when to upgrade>`.',
    '- Never cut: validation at trust boundaries, error handling that prevents data loss, security, accessibility, real hardware calibration, anything the user asked for.',
    '',
    '## Level',
    '',
    '| Level | Behavior |',
    '|-------|----------|',
    PONYTAIL_LEVEL_ROW[mode],
  ].join('\n')
}

/**
 * Render static ponytail rules once for injection into a static `systemPrompt.section`.
 * Never spawns a subprocess and stays byte-identical across turns and compactions.
 */
export function renderPonytailRules(mode: PonytailMode, skillPath?: string, globalSkillsRoot?: string): string {
  if (mode === 'off') return ''
  const candidates = [
    ...(skillPath !== undefined ? [expandHome(skillPath)] : []),
    join(expandHome(globalSkillsRoot ?? '~/.dsh/skills'), 'ponytail', 'SKILL.md'),
  ]
  for (const candidate of candidates) {
    try {
      if (!existsSync(candidate)) continue
      const raw = readFileSync(candidate, 'utf8')
      const filtered = filterPonytailSkillBody(raw, mode)
      if (filtered !== '') return `PONYTAIL MODE ACTIVE — level: ${mode}\n\n${filtered}`
    } catch {
      // fall back to built-in canonical rules
    }
  }
  return fallbackPonytailRules(mode)
}
