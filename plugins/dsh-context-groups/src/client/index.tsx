/**
 * Read-only Context Groups browser panel, shown as a page in each Session's
 * right sidebar.
*
 * Registers a right-sidebar page type (opened from the sidebar guide or the
 * Session header button). State comes only from the host plugin's GET route;
 * this half never loads groups or changes config.
 */
import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type ComponentType } from 'react'
import { STATE_ROUTE, type GroupStateResponse, type GroupView, type McpStatus } from '../protocol.ts'
import { installStyles } from './styles.ts'

const TAB_ID = 'dsh-context-groups/panel'
const TAB_KIND = 'contextGroups'
const HEADER_ID = 'context-groups'
const TITLE = '上下文分组'
const POLL_MS = 3000

interface Observable<T> {
  getSnapshot(): T
  subscribe(listener: () => void): () => void
}

interface SessionBinding {
  readonly key?: string
  readonly props?: Readonly<Record<string, unknown>>
}

interface UiSessionAccess {
  readonly adapter?: { readonly current?: Observable<SessionBinding> }
}

interface Slots {
  inject(name: string, register: () => void | (() => void)): void
  register(
    options: { readonly name: string; readonly id?: string; readonly key?: string; readonly order?: number; readonly label?: string }, 
    component: ComponentType<any>,
  ): () => void
  entries?(slot: string): unknown
}

interface ClientContext {
  effect(factory: () => void | (() => void), label?: string): void
  slots: Slots
  uiSession?: UiSessionAccess
  sidebarRight: { openTab(kind: string): void }
  sidebarRightTabs: {
    register(definition: {
      readonly id: string
      readonly kind: string
      readonly title: () => string
      readonly guide?: readonly {
        readonly id: string
        readonly order: number
        readonly title: () => string
        readonly description?: () => string
        readonly icon?: ComponentType<{ size?: number }>
      }[]
    }): () => void
  }
}

const MCP_LABELS: Record<McpStatus, string> = {
  idle: '未连接',
  loading: '连接中',
  connected: '已连接',
  failed: '连接失败',
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function useCurrentSessionId(source: Observable<SessionBinding> | undefined): string | undefined {
  const subscribe = useCallback((listener: () => void) => (source === undefined ? () => {} : source.subscribe(listener)), [source])
  const getSnapshot = useCallback((): string | undefined => {
    const binding = source?.getSnapshot()
    if (binding === undefined) return undefined
    if (typeof binding.key === 'string' && binding.key !== '') return binding.key
    const sessionId = binding.props?.sessionId
    return typeof sessionId === 'string' && sessionId !== '' ? sessionId : undefined
  }, [source])
  return useSyncExternalStore(subscribe, getSnapshot, () => undefined)
}

interface LoadedState {
  readonly data?: GroupStateResponse
  readonly error?: string
  readonly loading: boolean
  readonly refreshing: boolean
  readonly refresh: () => void
}

function useGroupState(sessionId: string | undefined): LoadedState {
  const [data, setData] = useState<GroupStateResponse>()
  const [error, setError] = useState<string>()
  const [loading, setLoading] = useState(true)
  const [refreshing, setRefreshing] = useState(false)
  const [reloadToken, setReloadToken] = useState(0)
  const requestSerial = useRef(0)

  useEffect(() => {
    const controller = new AbortController()
    const serial = ++requestSerial.current
    let timer: ReturnType<typeof setTimeout> | undefined
    const schedule = (): void => {
      if (controller.signal.aborted) return
      clearTimeout(timer)
      timer = setTimeout(() => { void run(true) }, POLL_MS)
    }
    const run = async (background: boolean): Promise<void> => {
      const query = sessionId === undefined ? '' : `?sessionId=${encodeURIComponent(sessionId)}`
      try {
        const response = await fetch(`${STATE_ROUTE}${query}`, {
          cache: 'no-store',
          credentials: 'same-origin',
          signal: controller.signal,
        })
        const body = await response.json() as GroupStateResponse
        if (!response.ok) throw new Error(body.error ?? `HTTP ${response.status}`)
        if (controller.signal.aborted || serial !== requestSerial.current) return
        setData(body)
        setError(undefined)
      } catch (caught) {
        if (controller.signal.aborted || serial !== requestSerial.current) return
        setError(errorText(caught))
      } finally {
        if (!controller.signal.aborted && serial === requestSerial.current) {
          setLoading(false)
          setRefreshing(false)
        }
      }
      schedule()
    }
    const onVisibility = (): void => {
      if (document.visibilityState === 'visible') {
        clearTimeout(timer)
        void run(true)
      }
    }
    document.addEventListener('visibilitychange', onVisibility)
    void run(false)
    return () => {
      controller.abort()
      clearTimeout(timer)
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [sessionId, reloadToken])

  return {
    data,
    error,
    loading,
    refreshing,
    refresh: () => { setRefreshing(true); setReloadToken(value => value + 1) },
  }
}

function GroupCard({ group }: { group: GroupView }) {
  const loaded = group.loaded
  return (
    <section className="cg-card" data-group={group.id} data-loaded={loaded ? 'true' : 'false'}>
      <div className="cg-card-head">
        <div className="cg-card-title-wrap">
          <h2 className="cg-card-title">{group.name}</h2>
          <code className="cg-id">{group.id}</code>
        </div>
        <div className="cg-badges">
          {group.scope === 'project' && <span className="cg-badge cg-badge-pinned">项目组</span>}
          {group.pinned && <span className="cg-badge cg-badge-pinned">{group.pinnedByProject ? '项目自动激活' : '常驻自动加载'}</span>}
          <span className={`cg-badge ${loaded ? 'cg-badge-loaded' : 'cg-badge-idle'}`}>
            {loaded ? '本会话已加载' : '未加载'}
          </span>
        </div>
      </div>
      <p className="cg-desc">{group.description}</p>

      <div className="cg-section">
        <details>
          <summary>技能成员（{group.skills.length}）</summary>
          {group.skills.length > 0
            ? <div className="cg-chips">{group.skills.map(name => <span className="cg-skill" key={name}>{name}</span>)}</div>
            : <p className="cg-empty">没有可枚举的技能成员（技能快照不可用，或该组只含 MCP）。</p>}
        </details>
        {group.skillRoots.length > 0 && (
          <details className="cg-subdetails">
            <summary>技能来源根目录（{group.skillRoots.length}）</summary>
            <div className="cg-chips">
              {group.skillRoots.map(path => <span className="cg-root-chip" key={path}>{path}</span>)}
            </div>
          </details>
        )}
      </div>

      {(group.toolPatterns?.length ?? 0) > 0 && (
        <div className="cg-section">
          <div className="cg-section-title">门控工具 <span className="cg-count">{group.toolPatterns!.length}</span></div>
          <div className="cg-chips">{group.toolPatterns!.map(pattern => <span className="cg-skill" key={pattern}>{pattern}</span>)}</div>
        </div>
      )}

      {group.mcp.length > 0 && (
        <div className="cg-section">
          <div className="cg-section-title">MCP 服务 <span className="cg-count">{group.mcp.length}</span></div>
          <div className="cg-mcp">
            {group.mcp.map(server => (
              <div className="cg-mcp-row" key={server.serverName}>
                <span className="cg-mcp-name">{server.serverName}</span>
                <span className={`cg-mcp-status cg-mcp-status-${server.status}`}>{MCP_LABELS[server.status]}</span>
                {server.error !== undefined && server.error !== '' && <p className="cg-mcp-error">{server.error}</p>}
              </div>
            ))}
          </div>
        </div>
      )}
    </section>
  )
}

function ContextGroupsPanel({ current }: { current?: Observable<SessionBinding> }) {
  const sessionId = useCurrentSessionId(current)
  const { data, error, loading, refreshing, refresh } = useGroupState(sessionId)
  const groups = data?.groups ?? []
  const loadedCount = groups.filter(group => group.loaded).length
  const skillCount = groups.reduce((total, group) => total + group.skills.length, 0)
  const mcpCount = groups.reduce((total, group) => total + group.mcp.length, 0)
  const mcpConnected = groups.reduce((total, group) => total + group.mcp.filter(server => server.status === 'connected').length, 0)

  return (
    <div className="cg-root">
      <div className="cg-inner">
        <header className="cg-head">
          <div>
            <h1 className="cg-title">{TITLE}</h1>
            <p className="cg-sub">按需加载的技能组与 MCP 连接；本面板只读，加载由模型调用 load_group 完成。</p>
          </div>
          <div className="cg-head-actions">
            <button className="cg-btn" type="button" onClick={refresh} disabled={refreshing}>
              {refreshing ? '刷新中…' : '刷新'}
            </button>
          </div>
        </header>

        {data !== undefined && (
          <div className="cg-metrics">
            <span className="cg-metric"><strong>{groups.length}</strong> 组</span>
            <span className="cg-metric"><strong>{loadedCount}</strong> 已加载</span>
            <span className="cg-metric"><strong>{skillCount}</strong> 技能</span>
            <span className="cg-metric"><strong>{mcpConnected}/{mcpCount}</strong> MCP 已连接</span>
          </div>
        )}

        {error !== undefined && <div className="cg-notice cg-notice-error">读取分组状态失败：{error}</div>}
        {data?.projectError !== undefined && <div className="cg-notice cg-notice-error">项目级分组配置告警：{data.projectError}</div>}
        {data !== undefined && data.sessionId !== undefined && !data.sessionFound && (
          <div className="cg-notice">当前会话尚未在宿主插件中建立分组状态；已加载状态可能显示为未加载。</div>
        )}
        {data !== undefined && data.sessionId === undefined && (
          <div className="cg-notice">当前没有活动会话，下面只显示配置中的分组目录。</div>
        )}
        {data !== undefined && !data.snapshotLive && (
          <div className="cg-notice">
            技能目录快照{data.snapshotError ? `读取失败：${data.snapshotError}` : '正在后台读取'}；成员暂只显示配置的显式技能名。
          </div>
        )}

        {loading && data === undefined && <div className="cg-loading">正在读取分组目录…</div>}
        {groups.length > 0 && <div className="cg-grid">{groups.map(group => <GroupCard group={group} key={group.id} />)}</div>}

        {data !== undefined && data.excludedSkills.length > 0 && (
          <details className="cg-details">
            <summary>已排除技能（{data.excludedSkills.length}）</summary>
            <div className="cg-chips">{data.excludedSkills.map(name => <span className="cg-skill" key={name}>{name}</span>)}</div>
          </details>
        )}
        {data !== undefined && data.alwaysVisible.length > 0 && (
          <details className="cg-details">
            <summary>始终可见模式（{data.alwaysVisible.length}）</summary>
            <div className="cg-chips">{data.alwaysVisible.map(pattern => <span className="cg-skill" key={pattern}>{pattern}</span>)}</div>
          </details>
        )}

        {data !== undefined && (
          <footer className="cg-footer">
            <span className="cg-footer-path">{data.configPath}</span>
            <span>每 {Math.round(POLL_MS / 1000)} 秒刷新</span>
            <span>上次读取 {new Date(data.updatedAt).toLocaleTimeString('zh-CN', { hour12: false })}</span>
          </footer>
        )}
      </div>
    </div>
  )
}

function ContextGroupsIcon({ size = 18 }: { size?: number }) {
  return (
    <svg
      viewBox="0 0 20 20" width={size} height={size} fill="none" stroke="currentColor"
      strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false"
    >
      <path d="M10 2.8 17 6.3l-7 3.5-7-3.5 7-3.5Z" />
      <path d="m3 10 7 3.5 7-3.5" />
      <path d="m3 13.7 7 3.5 7-3.5" />
    </svg>
  )
}

function HeaderButton({ onOpen }: { onOpen: () => void }) {
  return (
    <button type="button" className="cg-header-btn" aria-label={TITLE} title={TITLE} onClick={onOpen}>
      <ContextGroupsIcon size={16} />
    </button>
  )
}

export const inject = ['slots', 'uiSession', 'sidebarRight', 'sidebarRightTabs'] as const

function seated(ctx: ClientContext, slot: string, field: 'id' | 'key', value: string): boolean {
  try {
    const entries = ctx.slots.entries?.(slot)
    return Array.isArray(entries)
      && entries.some(line => (line as { options?: Record<string, unknown> } | null)?.options?.[field] === value)
  } catch {
    return false
  }
}

export function apply(ctx: ClientContext): void {
  const current = ctx.uiSession?.adapter?.current
  ctx.effect(() => installStyles(), 'dsh-context-groups: styles')
  if (!seated(ctx, 'sidebar.right.pane.tab', 'key', TAB_ID)) {
    ctx.effect(() => ctx.sidebarRightTabs.register({
      id: TAB_ID,
      kind: TAB_KIND,
      title: () => TITLE,
      guide: [{
        id: 'context-groups',
        order: 60,
        title: () => TITLE,
        description: () => '本会话已加载的技能组与 MCP 连接',
        icon: ContextGroupsIcon,
      }],
    }), 'dsh-context-groups: tab type')
    ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register(
      { name: 'sidebar.right.pane.tab', key: TAB_ID },
      () => <ContextGroupsPanel current={current} />,
    ))
  }
  if (!seated(ctx, 'conversation.session.header.utilities', 'id', HEADER_ID)) {
    const openPanel = (): void => { ctx.sidebarRight.openTab(TAB_KIND) }
    ctx.slots.inject('conversation.session.header.utilities', () => ctx.slots.register(
      // Left of the schedule reminder (-5) and the overflow menu (0).
      { name: 'conversation.session.header.utilities', id: HEADER_ID, order: -6 },
      () => <HeaderButton onOpen={openPanel} />,
    ))
  }
}
