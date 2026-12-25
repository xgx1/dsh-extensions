/** Session-log persistence and recovery for dynamically loaded context groups. */
import { SessionSeq, type Session } from '@deepseek-ai/dsh-session'
import { appendPluginRecord, pluginRecordOf } from '@deepseek-ai/dsh-session-store'

export const LOADED_GROUPS_EVENT = 'plugin:context-groups/loaded' as const
const LEGACY_LOADED_GROUPS_EVENT = 'context-groups/loaded' as const

export interface LoadedGroupsEventData {
  readonly groups: string[]
}

declare module '@deepseek-ai/dsh-session/types' {
  interface PluginRecordMap {
    /** Persisted loaded context-group ids; ignorable plugin record surviving restart, resume, fork, and compaction. */
    'plugin:context-groups/loaded': LoadedGroupsEventData
  }
}

function parseLoadGroupArgs(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw) as { groups?: unknown }
    if (!Array.isArray(parsed?.groups)) return []
    return parsed.groups
      .filter((item): item is string => typeof item === 'string')
      .map(item => item.trim())
      .filter(item => item !== '')
  } catch {
    return []
  }
}

function collectGroups(raw: unknown, target: Set<string>): void {
  const groups = (raw as { groups?: unknown } | undefined)?.groups
  if (!Array.isArray(groups)) return
  for (const id of groups) {
    if (typeof id === 'string' && id.trim() !== '') target.add(id.trim())
  }
}

/**
 * Reconstruct all loaded group ids recorded in this Session's durable log.
 * Reads `plugin:context-groups/loaded` plugin records, legacy `context-groups/loaded`
 * records, and legacy non-errored `tool/call` (`load_group`) records.
 */
export function readPersistedLoadedGroups(session: Session): Set<string> {
  const restored = new Set<string>()
  const toolCalls = new Map<string, string[]>()
  const failedCalls = new Set<string>()
  for (let index = 0; index < session.seq; index += 1) {
    // oxlint-disable-next-line typescript/no-deprecated -- Existing Session history read.
    const event = session.eventAt(SessionSeq(index))
    if (event === undefined) continue
    const pluginRecord = pluginRecordOf(event)
    if (pluginRecord?.type === LOADED_GROUPS_EVENT) {
      collectGroups(pluginRecord.data, restored)
      continue
    }
    if ((event.type as string) === LEGACY_LOADED_GROUPS_EVENT) {
      collectGroups(event.data, restored)
      continue
    }
    if (event.type === 'tool/call' && event.data.name === 'load_group') {
      const ids = parseLoadGroupArgs(event.data.arguments)
      if (ids.length > 0) toolCalls.set(String(event.data.callId), ids)
      continue
    }
    if (event.type === 'tool/result' && event.data.message.isError === true) {
      failedCalls.add(String(event.data.message.toolCallId))
    }
  }
  for (const [callId, ids] of toolCalls) {
    if (failedCalls.has(callId)) continue
    for (const id of ids) restored.add(id)
  }
  return restored
}

/**
 * Persist newly loaded group ids to the Session's durable log as an ignorable plugin record.
 * Safe no-op (returns false) if the Session is read-only or not yet entered.
 */
export function persistLoadedGroups(session: Session, groupIds: Iterable<string>): boolean {
  const groups = [...new Set([...groupIds].map(id => id.trim()).filter(id => id !== ''))].sort()
  if (groups.length === 0) return false
  try {
    appendPluginRecord(session, LOADED_GROUPS_EVENT, { groups })
    return true
  } catch {
    return false
  }
}
