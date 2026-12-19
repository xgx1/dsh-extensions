// dsh-tool-mask — 按配置的 deny 名单在 agent 作用域 restrict 掉继承工具。
// 由 profile 的 cordis.patch.toml 以包名 dsh-tool-mask 加载（软链在 profiles/web/node_modules）。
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
    let retryTimer
    let attempts = 0
    const scheduleRetry = () => {
      if (disposed || retryTimer || attempts >= 60) return
      attempts++
      retryTimer = setTimeout(() => {
        retryTimer = undefined
        refresh()
      }, 150)
    }
    const refresh = () => {
      if (disposed || refreshing) return
      refreshing = true
      let failed = false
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
            failed = true
            const message = error && error.message ? error.message : String(error)
            // inclusion cycle = 工具表正在读（常见于启动/agent 创建瞬间），稍后重试
            if (!/inclusion cycle/.test(message)) console.warn('[tool-mask] restrict failed:', message)
          }
        }
      } catch (error) {
        failed = true
        console.warn('[tool-mask] refresh failed:', error && error.message ? error.message : error)
      } finally {
        refreshing = false
      }
      if (failed) scheduleRetry()
      else attempts = 0
    }
    ctx.on('agent/created', () => { attempts = 0; refresh() }, { global: true })
    ctx.on('tools/change', refresh, { global: true })
    ctx.on('agent/disposed', ({ agent }) => {
      const dispose = masks.get(agent)
      if (!dispose) return
      masks.delete(agent)
      try { dispose() } catch {}
    }, { global: true })
    ctx.effect(() => () => {
      disposed = true
      if (retryTimer) clearTimeout(retryTimer)
      for (const dispose of masks.values()) { try { dispose() } catch {} }
      masks.clear()
    }, 'tool-mask: dispose')
    refresh()
    console.info(`[tool-mask] installed deny list (${deny.length}): ${deny.join(', ')}`)
  } catch (error) {
    console.warn('[tool-mask] init failed:', error && error.message ? error.message : error)
  }
}
