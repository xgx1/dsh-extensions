/**
 * Durable session skill catalog (baseline + incremental delta) and model-facing `skill` loader tool.
 *
 * @module @deepseek-ai/dsh-tool-skill
 */

import type {} from '@deepseek-ai/dsh-working-directory'
import { createHash } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent, PreStepDecision } from '@deepseek-ai/dsh-agent'
import { defineTool, ToolArgsError } from '@deepseek-ai/dsh-tools'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionSeq, type UserMessage } from '@deepseek-ai/dsh-session'
import {
  escapeText,
  isModelInvocable,
  isSkillName,
  isUserInvocable,
  renderSkillContent,
  SkillError,
  type SkillInvocationSource,
  type SkillResourceBase,
  type SkillSummary,
  type SkillViewOptions,
} from '@deepseek-ai/dsh-skill'

export const name = 'context-groups-skill'
export const inject = ['tools', 'skills', 'workingDirectory']

/** Group-policy hooks supplied by the context-groups host. */
export interface SkillVisibilityPolicy {
  /** Hidden grouped skills stay absent from the model catalog and `skill` tool. */
  visible(agent: Agent, skill: SkillSummary): Promise<boolean> | boolean
  /** Excluded skills also refuse user `/name` invocation. */
  excluded(agent: Agent | undefined, name: string): boolean
  /** Skills already inlined into the static system prompt prefix are omitted from `<available_skills>`. */
  inlined?(agent: Agent, name: string): boolean
  /** Hook run before assembling the catalog (e.g. to sync persisted loaded groups). */
  beforeCatalog?(agent: Agent): Promise<void> | void
}

const DEFAULT_CATALOG_DESCRIPTION_MAX_LENGTH = 500
const DEFAULT_COMPACT_DESCRIPTION_MAX_LENGTH = 60

export interface CatalogEntry {
  readonly name: string
  readonly description: string
}

export interface CatalogDiff {
  readonly added: readonly CatalogEntry[]
  readonly removed: readonly string[]
  readonly updated: readonly CatalogEntry[]
}

/**
 * Durable provider and item records for one published session skill catalog.
 * `entries` always stores the complete current visible snapshot so consumers
 * (UI and subsequent delta diffs) never need to replay a chain of deltas,
 * while model-facing text for updates renders only the compact delta.
 */
export interface SkillCatalogSource {
  readonly kind: 'skill-catalog'
  readonly form: 'catalog'
  /** Marks an incremental update rather than this session's baseline publication. */
  readonly update?: true
  /** Marks that the model-facing text carries a compact +/-/~ delta rather than a full table. */
  readonly delta?: true
  /** Some discovery failed; entries contain only skills found in this observation. Absence means complete. */
  readonly incomplete?: true
  /** Complete snapshot of currently visible entries, in catalog order. */
  readonly entries: readonly CatalogEntry[]
}

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'skill-catalog': SkillCatalogSource
  }
}

/** Compute exact added, removed, and description-changed entries between two catalog snapshots. */
export function diffCatalogEntries(previous: readonly CatalogEntry[], current: readonly CatalogEntry[]): CatalogDiff {
  const prevMap = new Map<string, string>(previous.map(entry => [entry.name, entry.description]))
  const currNames = new Set<string>(current.map(entry => entry.name))
  const added: CatalogEntry[] = []
  const updated: CatalogEntry[] = []
  for (const entry of current) {
    const prior = prevMap.get(entry.name)
    if (prior === undefined) added.push(entry)
    else if (prior !== entry.description) updated.push(entry)
  }
  const removed: string[] = []
  for (const entry of previous) {
    if (!currNames.has(entry.name)) removed.push(entry.name)
  }
  return { added, removed, updated }
}

/** Durable entry list mirroring the rendered catalog lines, for non-model consumers. */
function catalogSourceEntries(
  skills: SkillSummary[],
  descriptionMaxLength: number,
): SkillCatalogSource['entries'] {
  return skills.map(skill => ({
    name: skill.name,
    description: catalogDescription(skill.description, descriptionMaxLength),
  }))
}

/** Model-facing skill catalog configuration. */
export interface Config {
  /** Maximum normalized description length rendered in the session catalog; minimum 3. */
  catalogDescriptionMaxLength?: number
  /** Exact skill names omitted from this tool's catalog, named loads and user invocations. */
  excludedSkills?: string[]
  /** Render `<available_skills>` in a compact single-line format with short summaries. */
  compactCatalog?: boolean
  /** Maximum normalized description length when `compactCatalog` is enabled; minimum 3. */
  compactDescriptionMaxLength?: number
}

/**
 * Register the model-facing skill loader and its visibility-matched
 * durable session catalog (baseline + incremental delta).
 */
export function applySkills(ctx: Context, config: Config, policy: SkillVisibilityPolicy): void {
  const catalogDescriptionMaxLength = config.catalogDescriptionMaxLength ?? DEFAULT_CATALOG_DESCRIPTION_MAX_LENGTH
  assertPositiveInteger('catalogDescriptionMaxLength', catalogDescriptionMaxLength, 3)
  const compactCatalog = config.compactCatalog === true
  const compactDescriptionMaxLength = config.compactDescriptionMaxLength ?? DEFAULT_COMPACT_DESCRIPTION_MAX_LENGTH
  assertPositiveInteger('compactDescriptionMaxLength', compactDescriptionMaxLength, 3)
  const descriptionMaxLength = compactCatalog ? compactDescriptionMaxLength : catalogDescriptionMaxLength

  const excluded = (agent: Agent | undefined, skillName: string): boolean => policy.excluded(agent, skillName)

  const lookupFor = async (agent: Agent, signal: AbortSignal): Promise<SkillViewOptions> => {
    const host = ctx.workingDirectory.host(agent.session)
    return host === undefined
      ? { cwd: await ctx.workingDirectory.ensure(agent, signal), signal, scope: agent }
      : { cwd: host.cwd, host: host.id, signal, scope: agent }
  }

  const usable = (lookup: SkillViewOptions, skill: SkillSummary): boolean => {
    if (lookup.host === undefined || (ctx.get('toolExecHosts') as { allowHostSwitch?: boolean } | undefined)?.allowHostSwitch !== false) return true
    const base = skill.resourceBase
    return base === undefined || base.kind === 'url' || (base.kind === 'directory' && base.host === lookup.host)
  }

  const located = (base: SkillResourceBase | undefined): { resourceBase?: SkillResourceBase } => {
    if (base === undefined) return {}
    if (base.kind !== 'directory') return { resourceBase: { ...base } }
    const toolExecHosts = ctx.get('toolExecHosts') as { allowHostSwitch?: boolean; localAlias?: string } | undefined
    if (toolExecHosts?.allowHostSwitch !== true) return { resourceBase: { kind: 'directory', path: base.path } }
    return { resourceBase: { kind: 'directory', path: base.path, host: base.host ?? toolExecHosts.localAlias } }
  }

  const skillTool = defineTool({
    name: 'skill',
    host: 'independent',
    description: 'Load the full instructions for a skill. Call it before acting on a task that names or clearly matches a skill in the session skill catalog.',
    parameters: {
      name: { type: 'string', required: true, description: 'The exact skill name from the available skills list.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          name: { type: 'string', required: true },
          provider: { type: 'string', required: true },
          resourceBase: {
            oneOf: [
              {
                type: 'object',
                additionalProperties: false,
                properties: {
                  kind: { type: 'string', required: true, const: 'directory' },
                  path: { type: 'string', required: true },
                  host: { type: 'string' },
                },
              },
              {
                type: 'object',
                additionalProperties: false,
                properties: {
                  kind: { type: 'string', required: true, const: 'url' },
                  url: { type: 'string', required: true },
                },
              },
              {
                type: 'object',
                additionalProperties: false,
                properties: {
                  kind: { type: 'string', required: true, const: 'opaque' },
                  description: { type: 'string', required: true },
                },
              },
            ],
          },
          content: { type: 'string', required: true },
        },
      },
      render: (_args, value) => [{ type: 'text', text: renderSkillContent(value) }],
    },
    async execute(args, exec) {
      if (!isSkillName(args.name)) {
        throw new ToolArgsError([`invalid skill name "${args.name}"`])
      }
      const lookup = exec.agent === undefined ? { signal: exec.signal } : await lookupFor(exec.agent, exec.signal)
      const summary = (await ctx.skills.list(lookup)).find(skill => skill.name === args.name && usable(lookup, skill))
      if (!summary || excluded(exec.agent, args.name) || (exec.agent !== undefined && !(await policy.visible(exec.agent, summary)))) {
        throw new SkillError(`skill "${args.name}" is unknown or no longer available`, 'SKILL_NOT_FOUND')
      }
      if (!isModelInvocable(summary)) {
        throw new SkillError(`skill "${args.name}" is not available for model invocation`, 'SKILL_NOT_MODEL_INVOCABLE')
      }
      const skill = await ctx.skills.get(args.name, lookup)
      if (!skill || !usable(lookup, skill) || excluded(exec.agent, args.name) || (exec.agent !== undefined && !(await policy.visible(exec.agent, skill)))) {
        throw new SkillError(`skill "${args.name}" is unknown or no longer available`, 'SKILL_NOT_FOUND')
      }
      if (!isModelInvocable(skill)) {
        throw new SkillError(`skill "${args.name}" is not available for model invocation`, 'SKILL_NOT_MODEL_INVOCABLE')
      }
      return {
        name: skill.name,
        provider: skill.provider,
        ...located(skill.resourceBase),
        content: skill.content,
      }
    },
    presentCall(args) {
      return { card: 'generic', title: `Load skill ${args.name}`, kind: 'read', rawInput: args.name }
    },
  })
  ctx.tools.register(skillTool)

  ctx.on('agent/pre-step', async (
    { agent, messages, signal },
    next,
  ): Promise<PreStepDecision> => {
    const decision = await next()
    if (decision.kind === 'reject') return decision
    const names = invokedSkillNames(messages).filter(skillName => !excluded(agent, skillName))
    if (names.length === 0) return decision
    signal.throwIfAborted()
    const lookup = await lookupFor(agent, signal)
    const injections: UserMessage[] = []
    for (const skillName of names) {
      const skill = await ctx.skills.get(skillName, lookup)
      signal.throwIfAborted()
      if (skill === undefined || excluded(agent, skillName) || !isUserInvocable(skill) || !usable(lookup, skill)) continue
      const source: SkillInvocationSource = { kind: 'skill-invocation', name: skillName, form: 'instructions' }
      injections.push(createUserMessage({
        content: [{ type: 'text', text: renderSkillContent({ ...skill, ...located(skill.resourceBase) }) }],
        source,
      }))
    }
    if (injections.length === 0) return decision
    return { ...decision, messages: [...decision.messages, ...injections] }
  })

  ctx.on('agent/pre-step', async (
    { agent, signal },
    next,
  ): Promise<PreStepDecision> => {
    const decision = await next()
    if (decision.kind === 'reject') return decision
    signal.throwIfAborted()
    if (policy.beforeCatalog !== undefined) await policy.beforeCatalog(agent)
    signal.throwIfAborted()
    const lookup = await lookupFor(agent, signal)
    const snapshot = await ctx.skills.snapshot(lookup)
    signal.throwIfAborted()
    const skills: SkillSummary[] = []
    for (const skill of snapshot.skills) {
      if (!isModelInvocable(skill) || excluded(agent, skill.name) || !usable(lookup, skill)) continue
      if (policy.inlined?.(agent, skill.name) === true) continue
      if (!(await policy.visible(agent, skill))) continue
      skills.push(skill)
    }
    const entries = catalogSourceEntries(skills, descriptionMaxLength)
    const incomplete = !snapshot.complete
    const digest = digestCatalogEntries(entries, incomplete)
    const history = catalogHistory(agent)
    const existing = catalogMessage(decision.messages)
    // With Layer 0 pinned baseline on surface, unchanged catalogs emit 0 re-injection after compaction.
    if (history.lastVisible?.digest === digest) {
      return existing === undefined
        ? decision
        : { ...decision, messages: decision.messages.filter(message => message.id !== existing.message.id) }
    }
    if (existing !== undefined && digestCatalogEntries(existing.entries, existing.incomplete) === digest) return decision
    if (!history.published && skills.length === 0 && !incomplete) {
      return existing === undefined
        ? decision
        : { ...decision, messages: decision.messages.filter(message => message.id !== existing.message.id) }
    }
    const catalog = history.lastVisible !== undefined
      ? renderCatalogDelta(history.lastVisible.entries, entries, incomplete, compactCatalog)
      : renderCatalogMessage(entries, incomplete, compactCatalog)
    return {
      ...decision,
      messages: existing === undefined
        ? [...decision.messages, catalog]
        : decision.messages.map(message => message.id === existing.message.id ? catalog : message),
    }
  })
}

export function renderCatalogMessage(
  entries: SkillCatalogSource['entries'],
  incomplete: boolean,
  compact = false,
): UserMessage {
  return createUserMessage({
    content: [{
      type: 'text',
      text: [
        '<system-reminder>',
        entries.length === 0
          ? 'No skills could be confirmed in this discovery attempt.'
          : '技能是一组可复用的任务专用说明。本会话可用的技能如下：',
        '',
        '<available_skills>',
        ...renderCatalogEntries(entries, compact),
        '</available_skills>',
        '',
        ...incomplete ? [incompleteCatalogNotice(), ''] : [],
        entries.length === 0
          ? 'Wait for an updated catalog before calling the `skill` tool. Do not infer skill instructions from an empty catalog.'
          : "If the user names a skill, or the task clearly matches a skill's description, call the `skill` tool with the exact skill name before taking task actions. Load all applicable skills, then follow their full instructions. This catalog contains summaries only; do not infer or follow a skill's instructions until it has been loaded.",
        'A user may also invoke a skill directly; its <skill_content> block then appears in this conversation. Follow it, and do not call the `skill` tool again for that skill.',
        '</system-reminder>',
      ].join('\n'),
    }],
    source: {
      kind: 'skill-catalog',
      form: 'catalog',
      entries,
      ...incomplete ? { incomplete: true } : {},
    },
  })
}

/**
 * Render a compact incremental delta (`+ Added` / `- Removed` / `~ Updated`) against the last visible catalog.
 * `source.entries` keeps the full current snapshot for UI consumers and subsequent diffs.
 */
export function renderCatalogDelta(
  previous: readonly CatalogEntry[],
  current: readonly CatalogEntry[],
  incomplete: boolean,
  compact = false,
): UserMessage {
  const diff = diffCatalogEntries(previous, current)
  const deltaLines: string[] = []
  for (const entry of diff.added) {
    const desc = escapeText(entry.description)
    deltaLines.push(compact
      ? (desc === '' ? `+ ${entry.name}` : `+ ${entry.name}: ${desc}`)
      : `+ \`${entry.name}\`: ${desc}`)
  }
  for (const removedName of diff.removed) {
    deltaLines.push(compact ? `- ${removedName}` : `- \`${removedName}\``)
  }
  for (const entry of diff.updated) {
    const desc = escapeText(entry.description)
    deltaLines.push(compact
      ? (desc === '' ? `~ ${entry.name}` : `~ ${entry.name}: ${desc}`)
      : `~ \`${entry.name}\`: ${desc}`)
  }
  const bodyLines = deltaLines.length > 0
    ? [
      'Skill catalog delta (+ Added / - Removed / ~ Updated). Unmentioned skills from the earlier catalog remain unchanged:',
      '<available_skills_delta>',
      ...deltaLines,
      '</available_skills_delta>',
    ]
    : [
      incomplete
        ? incompleteCatalogNotice()
        : 'Skill discovery completed; available skills are unchanged from the earlier catalog.',
    ]
  return createUserMessage({
    content: [{
      type: 'text',
      text: [
        '<system-reminder>',
        ...bodyLines,
        ...(deltaLines.length > 0 && incomplete ? ['', incompleteCatalogNotice()] : []),
        '</system-reminder>',
      ].join('\n'),
    }],
    source: {
      kind: 'skill-catalog',
      form: 'catalog',
      update: true,
      delta: true,
      entries: current,
      ...incomplete ? { incomplete: true } : {},
    },
  })
}

function incompleteCatalogNotice(): string {
  return 'Some skill sources could not be read, so additional skills may be unavailable. Discovery will be retried on the next request.'
}

function renderCatalogEntries(entries: SkillCatalogSource['entries'], compact = false): string[] {
  if (!compact) return entries.map(entry => `- \`${entry.name}\`: ${escapeText(entry.description)}`)
  return entries.map((entry) => {
    const summary = escapeText(entry.description)
    return summary.length === 0 ? entry.name : `${entry.name}: ${summary}`
  })
}

export function digestCatalogEntries(entries: SkillCatalogSource['entries'], incomplete = false): string {
  const canonical = entries.map(entry => JSON.stringify([entry.name, entry.description])).join('\n')
  return createHash('sha256')
    .update(incomplete ? 'incomplete\n' : '')
    .update(canonical)
    .digest('hex')
}

function readCatalogEntries(source: unknown): SkillCatalogSource['entries'] | undefined {
  const entries = (source as { entries?: unknown }).entries
  if (!Array.isArray(entries)) return undefined
  const readable: { name: string; description: string }[] = []
  for (const entry of entries as readonly unknown[]) {
    if (typeof entry !== 'object' || entry === null) return undefined
    const { name: entryName, description } = entry as { name?: unknown; description?: unknown }
    if (typeof entryName !== 'string' || entryName === '' || typeof description !== 'string') return undefined
    readable.push({ name: entryName, description })
  }
  return readable
}

interface VisibleCatalogSnapshot {
  readonly digest: string
  readonly entries: SkillCatalogSource['entries']
  readonly incomplete: boolean
}

export function catalogHistory(agent: Agent): { lastVisible?: VisibleCatalogSnapshot; published: boolean } {
  const visible = new Set(agent.session.surface.nodes)
  let published = false
  for (let index = agent.session.seq - 1; index >= 0; index -= 1) {
    // oxlint-disable-next-line typescript/no-deprecated -- Existing Session history read; migration deferred.
    const event = agent.session.eventAt(SessionSeq(index))
    if (event === undefined) {
      throw new Error(`skill catalog cannot read seq ${String(index)} below the current Session length`)
    }
    if (event.type !== 'user/message' || event.data.source.kind !== 'skill-catalog') continue
    const entries = readCatalogEntries(event.data.source)
    if (entries === undefined) continue
    const incomplete = event.data.source.incomplete === true
    const digest = digestCatalogEntries(entries, incomplete)
    published = true
    if (visible.has(event.seq)) {
      return { lastVisible: { digest, entries, incomplete }, published }
    }
  }
  return { published }
}

function catalogMessage(
  messages: readonly UserMessage[],
): { message: UserMessage; entries: SkillCatalogSource['entries']; incomplete: boolean } | undefined {
  for (const message of messages) {
    if (message.source.kind !== 'skill-catalog') continue
    const entries = readCatalogEntries(message.source)
    if (entries !== undefined) return { message, entries, incomplete: message.source.incomplete === true }
  }
  return undefined
}

function catalogDescription(value: string, maxLength: number): string {
  const normalized = value.replaceAll(/\s+/g, ' ').trim()
  return normalized.length <= maxLength ? normalized : `${normalized.slice(0, maxLength - 3)}...`
}

function assertPositiveInteger(label: string, value: number, minimum = 1): void {
  if (!Number.isInteger(value) || value < minimum) {
    throw new Error(`tool-skill: ${label} must be an integer greater than or equal to ${minimum}`)
  }
}

const SKILL_GESTURE = /(^|\s)\/([a-z0-9]+(?:-[a-z0-9]+)*)(?=\s|$)/g

function invokedSkillNames(messages: readonly UserMessage[]): string[] {
  const names: string[] = []
  for (const message of messages) {
    if ((message.source as { kind?: unknown }).kind !== 'user') continue
    for (const block of message.content) {
      if (block.type !== 'text') continue
      for (const match of block.text.matchAll(SKILL_GESTURE)) {
        const matchedName = match[2]
        if (matchedName !== undefined && !names.includes(matchedName)) names.push(matchedName)
      }
    }
  }
  return names
}
