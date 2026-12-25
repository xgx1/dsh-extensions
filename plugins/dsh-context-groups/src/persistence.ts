/** Session-log persistence and recovery for dynamically loaded context groups. */
import { SessionSeq, type Session } from '@deepseek-ai/dsh-session'

export const LOADED_GROUPS_EVENT = 'context-groups/loaded' as const

export interface LoadedGroupsEventData {
  readonly groups: string[]
}

declare module '@deepseek-ai/dsh-session' {
  interface SessionEventMap {
    /** Persisted loaded context-group ids; log-only, survives restart, resume, fork, and compaction. */
    'context-groups/loaded': LoadedGroupsEventData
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

/**
 * Reconstruct all loaded group ids recorded in this Session's durable log.
 * Reads both native `context-groups/loaded` records (covers PTC `run_code` calls)
 * and legacy non-errored `tool/call` (`load_group`) records.
 */
export function readPersistedLoadedGroups(session: Session): Set<string> {
  const restored = new Set<string>()
  const toolCalls = new Map<string, string[]>()
  const failedCalls = new Set<string>()
  for (let index = 0; index < session.seq; index += 1) {
    // oxlint-disable-next-line typescript/no-deprecated -- Existing Session history read.
    const event = session.eventAt(SessionSeq(index))
    if (event === undefined) continue
    if (event.type === LOADED_GROUPS_EVENT) {
      const groups = (event.data as { groups?: unknown } | undefined)?.groups
      if (Array.isArray(groups)) {
        for (const id of groups) {
          if (typeof id === 'string' && id.trim() !== '') restored.add(id.trim())
        }
      }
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
 * Persist newly loaded group ids to the Session's durable log.
 * Safe no-op (returns false) if the Session is read-only or not yet entered.
 */
export function persistLoadedGroups(session: Session, groupIds: Iterable<string>): boolean {
  const groups = [...new Set([...groupIds].map(id => id.trim()).filter(id => id !== ''))].sort()
  if (groups.length === 0) return false
  try {
    session.append(LOADED_GROUPS_EVENT, { groups })
    return true
  } catch {
    return false
  }
}
