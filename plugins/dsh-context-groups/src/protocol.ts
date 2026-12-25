/** Wire contract shared by the host state route and the read-only browser panel. */
export const STATE_ROUTE = '/plugins/dsh-context-groups/state'

export type McpStatus = 'idle' | 'loading' | 'connected' | 'failed'

export interface GroupMcpState {
  readonly serverName: string
  readonly status: McpStatus
  readonly error?: string
}

export interface GroupView {
  readonly id: string
  readonly name: string
  readonly description: string
  readonly scope?: 'global' | 'project'
  readonly pinned: boolean
  readonly pinnedByProject?: boolean
  readonly loaded: boolean
  readonly skills: readonly string[]
  readonly skillPatterns: readonly string[]
  readonly skillRoots: readonly string[]
  readonly toolPatterns?: readonly string[]
  readonly mcp: readonly GroupMcpState[]
}

export interface GroupStateResponse {
  readonly configPath: string
  readonly projectRoot?: string
  readonly projectConfigPath?: string
  readonly projectError?: string
  readonly hiddenGlobalGroups?: readonly string[]
  readonly inlineSkills?: readonly string[]
  readonly updatedAt: number
  readonly sessionId?: string
  readonly sessionFound: boolean
  readonly snapshotLive: boolean
  readonly snapshotError?: string
  readonly groups: readonly GroupView[]
  readonly excludedSkills: readonly string[]
  readonly alwaysVisible: readonly string[]
  readonly error?: string
}
