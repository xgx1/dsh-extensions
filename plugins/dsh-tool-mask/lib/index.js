// dsh-tool-mask — 按配置的 deny 名单在 agent 作用域 restrict 掉继承工具。
// 由 profile 的 cordis.patch.toml 以 file:///.../dsh-tool-mask/lib/index.js 或包名加载。
export const name = 'tool-mask'
export const inject = ['agents']

export function apply(ctx, config) {
  try {
    const raw = config && typeof config === 'object' ? config.deny : undefined
    const deny = Array.isArray(raw) ? [...new Set(raw.filter((x) => typeof x === 'string' && x))] : []
    if (deny.length === 0) return
    const masks = new Map()
    let disposed = false
    // tools.restrict() 同步触发 tools/change；本插件的 tools/change 监听若再 restrict
    // 会无限递归（栈溢出后还会把进行中的工具查询打成 inclusion cycle）。
    // 与 timeline / task-manager 同类插件一致：刷新期间忽略自己（或别人）发出的变更事件。
    let refreshing = false
    const refresh = () => {
      if (disposed || refreshing) return
      refreshing = true
      try {
        const live = new Set(ctx.agents.list())
        for (const [agent, dispose] of masks) {
          if (!live.has(agent)) {
            try { dispose() } catch {}
            masks.delete(agent)
          }
        }
        for (const agent of live) {
          if (masks.has(agent)) continue
          const tools = agent && agent.ctx && agent.ctx.tools
          if (!tools || typeof tools.restrict !== 'function') continue
          try {
            masks.set(agent, tools.restrict({ deny }))
          } catch (error) {
            console.warn('[tool-mask] restrict failed:', error && error.message ? error.message : error)
          }
        }
      } catch (error) {
        console.warn('[tool-mask] refresh failed:', error && error.message ? error.message : error)
      } finally {
        refreshing = false
      }
    }
    ctx.on('agent/created', refresh, { global: true })
    ctx.on('tools/change', refresh, { global: true })
    ctx.on('agent/disposed', ({ agent }) => {
      const dispose = masks.get(agent)
      if (!dispose) return
      masks.delete(agent)
      try { dispose() } catch {}
    }, { global: true })
    ctx.effect(() => () => {
      disposed = true
      for (const dispose of masks.values()) { try { dispose() } catch {} }
      masks.clear()
    }, 'tool-mask: dispose')
    refresh()
    console.info(`[tool-mask] installed deny list (${deny.length}): ${deny.join(', ')}`)
  } catch (error) {
    console.warn('[tool-mask] init failed:', error && error.message ? error.message : error)
  }
}
