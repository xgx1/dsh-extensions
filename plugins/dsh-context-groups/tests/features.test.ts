import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, describe, expect, it } from 'vitest'
import { buildSessionHeader, SessionLogOffset, SessionSeq, type SessionEvent, type SessionId } from '@deepseek-ai/dsh-session'
import { Session } from '@deepseek-ai/dsh-session-store'
import {
  apply,
  diffCatalogEntries,
  LOADED_GROUPS_EVENT,
  persistLoadedGroups,
  readPersistedLoadedGroups,
  renderCatalogDelta,
  renderInlineSkills,
  renderPonytailRules,
} from '../src/index.ts'
import { renderCatalogMessage, type CatalogEntry } from '../src/skill.ts'

const tempDirs: string[] = []
function makeTempDir(prefix = 'cg-feat-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

interface FakeEvent {
  type: string
  seq: ReturnType<typeof SessionSeq>
  time: number
  data: any
}

function makeFakeSession(id = 'sess-1') {
  const events: FakeEvent[] = []
  const surfaceNodes: ReturnType<typeof SessionSeq>[] = []
  return {
    id,
    get seq() { return events.length },
    surface: { get nodes() { return surfaceNodes } },
    eventAt(seq: ReturnType<typeof SessionSeq>) { return events[seq as unknown as number] },
    append(type: string, data: any, opts?: { surfaceOp?: 'append' }) {
      const seq = SessionSeq(events.length)
      const ev: FakeEvent = { type, seq, time: Date.now(), data }
      events.push(ev)
      if (opts?.surfaceOp === 'append') surfaceNodes.push(seq)
      return ev
    },
    /** Simulate Layer 0 pinned compaction: keep only specified surface seqs. */
    compactKeeping(keepSeqs: ReturnType<typeof SessionSeq>[]) {
      surfaceNodes.splice(0, surfaceNodes.length, ...keepSeqs)
    },
    events,
  }
}

function makeHarness(configText: string, options: { skillsRoot?: string; cwd?: string; registeredTools?: string[]; skills?: any[] } = {}) {
  const dir = makeTempDir()
  const configPath = join(dir, 'context-groups.toml')
  writeFileSync(configPath, configText)

  const listeners = new Map<string, ((...args: any[]) => any)[]>()
  const sections = new Map<string, any>()
  const registeredTools = new Map<string, any>()
  const allToolNames = new Set<string>(options.registeredTools ?? [])
  const cwds = new Map<any, string>()

  const ctx: any = {
    logger: { warn: () => {}, info: () => {}, error: () => {} },
    on(event: string, fn: (...args: any[]) => any) {
      const arr = listeners.get(event) ?? []
      arr.push(fn)
      listeners.set(event, arr)
      return () => {}
    },
    effect(_fn: () => any) { return () => {} },
    inject() {},
    get() { return undefined },
    workingDirectory: {
      get(session: any) { return cwds.get(session) ?? options.cwd ?? dir },
      host() { return undefined },
      async ensure(agent: any) { return cwds.get(agent.session) ?? options.cwd ?? dir },
    },
    systemPrompt: {
      getSectionOrder(key: string) { return key === 'MCP_SERVERS' ? 3100 : 0 },
      section(def: any) { sections.set(def.name, def); return () => { sections.delete(def.name) } },
    },
    tools: {
      register(def: any) { registeredTools.set(def.name, def); allToolNames.add(def.name); return () => {} },
      getRegistration(name: string) { return registeredTools.get(name) },
      getAll() { return [...allToolNames].map(name => ({ name })) },
      names() { return { restrictable: new Set(allToolNames), known: new Set(allToolNames) } },
    },
    skills: {
      async snapshot() { return { complete: true, skills: options.skills ?? [] } },
      async list() { return options.skills ?? [] },
      async get(name: string) { return (options.skills ?? []).find((s: any) => s.name === name) },
    },
  }

  apply(ctx, { configPath, skillsRoot: options.skillsRoot })

  const makeAgent = (session: any = makeFakeSession(), cwd?: string) => {
    if (cwd !== undefined) cwds.set(session, cwd)
    const activeRestrictions = new Set<ReadonlySet<string>>()
    const agent: any = {
      session,
      ctx: {
        tools: {
          restrict(filter: { deny?: string[] }) {
            const denied = new Set(filter.deny ?? [])
            activeRestrictions.add(denied)
            // Emit tools/change synchronously just like real DSH ToolsService!
            for (const fn of listeners.get('tools/change') ?? []) fn()
            return () => {
              activeRestrictions.delete(denied)
              for (const fn of listeners.get('tools/change') ?? []) fn()
            }
          },
        },
      },
      isDenied(toolName: string) {
        for (const set of activeRestrictions) if (set.has(toolName)) return true
        return false
      },
    }
    return agent
  }

  const emitCreated = async (agent: any) => {
    for (const fn of listeners.get('agent/created') ?? []) await fn({ agent })
  }

  const runPreStep = async (agent: any) => {
    const preStepListeners = listeners.get('agent/pre-step') ?? []
    let idx = 0
    const next = async (): Promise<any> => {
      if (idx >= preStepListeners.length) return { kind: 'proceed', messages: [] }
      const fn = preStepListeners[idx++]!
      return await fn({ agent, messages: [], signal: new AbortController().signal }, next)
    }
    return await next()
  }

  return { ctx, dir, sections, registeredTools, allToolNames, listeners, makeAgent, emitCreated, runPreStep }
}

describe('incremental skill-catalog delta', () => {
  it('computes added, removed, and updated entries cleanly', () => {
    const prev: CatalogEntry[] = [
      { name: 'a', description: 'alpha' },
      { name: 'b', description: 'beta' },
    ]
    const next: CatalogEntry[] = [
      { name: 'a', description: 'alpha v2' },
      { name: 'c', description: 'gamma' },
    ]
    expect(diffCatalogEntries(prev, next)).toEqual({
      added: [{ name: 'c', description: 'gamma' }],
      removed: ['b'],
      updated: [{ name: 'a', description: 'alpha v2' }],
    })
    const msg = renderCatalogDelta(prev, next, false)
    const text = (msg.content[0] as { text: string }).text
    expect(text).toContain('<available_skills_delta>')
    expect(text).toContain('+ `c`: gamma')
    expect(text).toContain('- `b`')
    expect(text).toContain('~ `a`: alpha v2')
    expect(msg.source).toMatchObject({ kind: 'skill-catalog', update: true, delta: true, entries: next })
  })

  it('emits baseline once, delta on load_group, and 0 re-injection after compaction when pinned baseline is unchanged', async () => {
    const skills = [
      { name: 'base-one', description: 'Base skill', source: 'user-dsh', provider: 'fs', invocation: { modelInvocable: true, userInvocable: true } },
      { name: 'rust-one', description: 'Rust skill', source: 'user-dsh', provider: 'fs', invocation: { modelInvocable: true, userInvocable: true } },
    ]
    const h = makeHarness([
      '[[groups]]', 'id = "base"', 'pinned = true', 'skills = ["base-*"]',
      '[[groups]]', 'id = "rust"', 'skills = ["rust-*"]',
    ].join('\n'), { skills })
    const session = makeFakeSession()
    const agent = h.makeAgent(session)
    await h.emitCreated(agent)

    // Step 1: emits baseline <available_skills>
    const step1 = await h.runPreStep(agent)
    expect(step1.messages).toHaveLength(1)
    expect(step1.messages[0].content[0].text).toContain('<available_skills>')
    const baselineEv = session.append('user/message', step1.messages[0], { surfaceOp: 'append' })

    // Step 2 (unchanged): 0 re-injection
    const step2 = await h.runPreStep(agent)
    expect(step2.messages).toHaveLength(0)

    // Compaction keeping Layer 0 pinned baseline (unchanged): 0 re-injection
    session.compactKeeping([baselineEv.seq])
    const stepAfterCompact = await h.runPreStep(agent)
    expect(stepAfterCompact.messages).toHaveLength(0)

    // load_group(['rust']) -> next step emits minimal Delta (+ rust-one only, NOT base-one!)
    const loadGroup = h.registeredTools.get('load_group')
    await loadGroup.execute({ groups: ['rust'] }, { agent })
    const step3 = await h.runPreStep(agent)
    expect(step3.messages).toHaveLength(1)
    const deltaText = step3.messages[0].content[0].text
    expect(deltaText).toContain('<available_skills_delta>')
    expect(deltaText).toContain('+ `rust-one`: Rust skill')
    expect(deltaText).not.toContain('base-one')
    const deltaEv = session.append('user/message', step3.messages[0], { surfaceOp: 'append' })

    // Compaction drops middle delta but keeps Layer 0 pinned baseline -> emits only Delta (+ rust-one) against baseline
    expect(deltaEv.seq).toBeGreaterThan(baselineEv.seq)
    session.compactKeeping([baselineEv.seq])
    const stepAfterDeltaCompacted = await h.runPreStep(agent)
    expect(stepAfterDeltaCompacted.messages).toHaveLength(1)
    expect(stepAfterDeltaCompacted.messages[0].content[0].text).toContain('+ `rust-one`')
    expect(stepAfterDeltaCompacted.messages[0].content[0].text).not.toContain('base-one')
  })
})

describe('tools = [...] gating and session persistence', () => {
  it('hides unloaded cold tools on startup, catches late tools/change without recursion, unlocks on load_group, and restores across restart', async () => {
    const configText = [
      '[[groups]]', 'id = "browser"', 'tools = ["ego_*"]',
      '[[groups]]', 'id = "3d"', 'tools = ["blender_*"]',
      '[[groups]]', 'id = "desktop-ops"', 'tools = ["desktop_*", "window_*", "seat_input"]',
    ].join('\n')
    const h = makeHarness(configText, {
      registeredTools: ['bash', 'ego_click', 'ego_navigate', 'blender_py', 'desktop_list', 'window_shot', 'seat_input'],
    })
    const events: SessionEvent[] = []
    const session = Session.fromData({
      header: buildSessionHeader('persist-1' as SessionId),
      inheritedEventCount: SessionLogOffset(0),
      get seq() { return SessionLogOffset(events.length) },
      get isEmpty() { return events.length === 0 },
      snapshotEvents() { return events },
      eventAt(seq: ReturnType<typeof SessionSeq>) { return events[seq as unknown as number] },
      append(batch: readonly SessionEvent[]) { events.push(...batch) },
    } as any, { mode: 'create' })
    const agent = h.makeAgent(session)
    await h.emitCreated(agent)

    // Cold tools hidden, bash untouched
    expect(agent.isDenied('bash')).toBe(false)
    expect(agent.isDenied('ego_click')).toBe(true)
    expect(agent.isDenied('ego_navigate')).toBe(true)
    expect(agent.isDenied('blender_py')).toBe(true)
    expect(agent.isDenied('desktop_list')).toBe(true)
    expect(agent.isDenied('seat_input')).toBe(true)

    // Late-registered tool matching ego_* is denied on tools/change
    h.allToolNames.add('ego_snapshot')
    for (const fn of h.listeners.get('tools/change') ?? []) fn()
    expect(agent.isDenied('ego_snapshot')).toBe(true)

    // load_group(['browser']) immediately unlocks ego_* while keeping blender_* denied
    const loadGroup = h.registeredTools.get('load_group')
    const res = await loadGroup.execute({ groups: ['browser'] }, { agent })
    expect(res).toContain('Unlocked tools: browser (ego_*)')
    expect(agent.isDenied('ego_click')).toBe(false)
    expect(agent.isDenied('ego_snapshot')).toBe(false)
    expect(agent.isDenied('blender_py')).toBe(true)

    // Persisted in session log as an ignorable plugin record so harness persistence reads never refuse it
    const persisted = events.find(e => (e.type as string) === LOADED_GROUPS_EVENT)
    expect(persisted).toBeDefined()
    expect(persisted?.ignorable).toBe(true)
    expect([...readPersistedLoadedGroups(session as any)]).toEqual(['browser'])

    // Simulate restart/resume: fresh plugin instance with same session log
    const h2 = makeHarness(configText, {
      registeredTools: ['bash', 'ego_click', 'blender_py'],
    })
    const resumedAgent = h2.makeAgent(session)
    await h2.emitCreated(resumedAgent)
    // browser automatically restored -> ego_click NOT denied; 3d still denied
    expect(resumedAgent.isDenied('ego_click')).toBe(false)
    expect(resumedAgent.isDenied('blender_py')).toBe(true)
  })

  it('also recovers loaded groups from legacy non-errored tool/call(load_group) records', () => {
    const events: SessionEvent[] = []
    const session = Session.fromData({
      header: buildSessionHeader('legacy-1' as SessionId),
      inheritedEventCount: SessionLogOffset(0),
      get seq() { return SessionLogOffset(events.length) },
      get isEmpty() { return events.length === 0 },
      snapshotEvents() { return events },
      eventAt(seq: ReturnType<typeof SessionSeq>) { return events[seq as unknown as number] },
      append(batch: readonly SessionEvent[]) { events.push(...batch) },
    } as any, { mode: 'create' })
    session.append('tool/call', { turn: 1, step: 1, callId: 'c1' as any, name: 'load_group', arguments: JSON.stringify({ groups: ['rust', 'gis'] }) })
    session.append('tool/result', { turn: 1, step: 1, message: { role: 'tool', toolCallId: 'c1' as any, content: [{ type: 'text', text: 'ok' }], isError: false } } as any, { surfaceOp: 'append' })
    session.append('tool/call', { turn: 1, step: 2, callId: 'c2' as any, name: 'load_group', arguments: JSON.stringify({ groups: ['bad'] }) })
    session.append('tool/result', { turn: 1, step: 2, message: { role: 'tool', toolCallId: 'c2' as any, content: [{ type: 'text', text: 'err' }], isError: true } } as any, { surfaceOp: 'append' })
    expect([...readPersistedLoadedGroups(session as any)].sort()).toEqual(['gis', 'rust'])
    expect(persistLoadedGroups(session as any, ['3d'])).toBe(true)
    expect(events.some(e => (e.type as string) === LOADED_GROUPS_EVENT && e.ignorable === true)).toBe(true)
    expect([...readPersistedLoadedGroups(session as any)].sort()).toEqual(['3d', 'gis', 'rust'])
  })
})

describe('inline_skills, static ponytail, and dynamic per-session context-groups section', () => {
  it('inlines skill bodies byte-stably into static prefix and omits them from catalog', async () => {
    const skillsRoot = makeTempDir('cg-skills-')
    mkdirSync(join(skillsRoot, 'iron-law'), { recursive: true })
    writeFileSync(join(skillsRoot, 'iron-law', 'SKILL.md'), '---\nname: iron-law\ndescription: short\n---\n\nAlways verify before claiming done.\n')

    const rendered1 = renderInlineSkills(['iron-law'], { globalSkillsRoot: skillsRoot })
    const rendered2 = renderInlineSkills(['iron-law'], { globalSkillsRoot: skillsRoot })
    expect(rendered1.text).toBe(rendered2.text)
    expect(rendered1.text).toContain('### iron-law')
    expect(rendered1.text).toContain('Always verify before claiming done.')
    expect(rendered1.text).not.toContain('name: iron-law')
    expect(rendered1.inlinedNames.has('iron-law')).toBe(true)

    const h = makeHarness([
      'inline_skills = ["iron-law"]',
      'ponytail_mode = "ultra"',
      '[[groups]]', 'id = "base"', 'pinned = true', 'skills = ["iron-law", "other-base"]',
    ].join('\n'), {
      skillsRoot,
      skills: [
        { name: 'iron-law', description: 'short', source: 'user-dsh', provider: 'fs', invocation: { modelInvocable: true, userInvocable: true } },
        { name: 'other-base', description: 'visible', source: 'user-dsh', provider: 'fs', invocation: { modelInvocable: true, userInvocable: true } },
      ],
    })

    // Static ponytail section registered with ultra rules
    const ponySection = h.sections.get('ponytail')
    expect(ponySection).toBeDefined()
    expect(ponySection.text).toContain('PONYTAIL MODE ACTIVE — level: ultra')
    expect(ponySection.text).toContain('question the request')
    expect(renderPonytailRules('off')).toBe('')

    // Inline section renders iron-law
    const inlineSection = h.sections.get('context-groups:inline-skills')
    const session = makeFakeSession()
    const agent = h.makeAgent(session)
    await h.emitCreated(agent)
    expect(inlineSection.text({ session, scope: agent })).toContain('Always verify before claiming done.')

    // Catalog omits already-inlined iron-law, keeps other-base
    const step = await h.runPreStep(agent)
    const text = step.messages[0].content[0].text
    expect(text).toContain('other-base')
    expect(text).not.toContain('iron-law')
  })

  it('renders project groups dynamically per session cwd and degrades cleanly on broken project TOML', async () => {
    const repoGood = makeTempDir('cg-good-')
    writeFileSync(join(repoGood, '.git'), 'gitdir: /tmp/a\n')
    mkdirSync(join(repoGood, '.dsh'), { recursive: true })
    writeFileSync(join(repoGood, '.dsh', 'context-groups.toml'), [
      'pin_global_groups = ["code-search"]',
      '[[groups]]', 'id = "good-qa"', 'name = "Good QA"', 'description = "Project smoke"',
    ].join('\n'))

    const repoBad = makeTempDir('cg-bad-')
    writeFileSync(join(repoBad, '.git'), 'gitdir: /tmp/b\n')
    mkdirSync(join(repoBad, '.dsh'), { recursive: true })
    writeFileSync(join(repoBad, '.dsh', 'context-groups.toml'), 'this = [broken toml')

    const h = makeHarness([
      '[[groups]]', 'id = "code-search"', 'name = "代码检索"', 'description = "XERJ/CBM"',
    ].join('\n'))

    const sec = h.sections.get('context-groups')
    const sessGood = makeFakeSession('s-good')
    const agentGood = h.makeAgent(sessGood, repoGood)
    const sessBad = makeFakeSession('s-bad')
    const agentBad = h.makeAgent(sessBad, repoBad)

    const textGood = sec.text({ session: sessGood, scope: agentGood })
    expect(textGood).toContain('[pinned by project]')
    expect(textGood).toContain('### Project context groups')
    expect(textGood).toContain('`good-qa`')

    // Broken TOML never throws; falls back to global config
    const textBad = sec.text({ session: sessBad, scope: agentBad })
    expect(textBad).toContain('`code-search`')
    expect(textBad).not.toContain('Project context groups')
  })
})

// Sanity check for exported renderCatalogMessage
describe('renderCatalogMessage baseline', () => {
  it('creates baseline skill-catalog message without delta flag', () => {
    const msg = renderCatalogMessage([{ name: 's1', description: 'd1' }], false)
    expect((msg.source as any).delta).toBeUndefined()
    expect((msg.source as any).update).toBeUndefined()
  })
})
