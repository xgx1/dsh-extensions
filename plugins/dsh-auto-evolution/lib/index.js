// dsh-auto-evolution — host 半边：启动自动化观察台 HTTP 服务（默认 127.0.0.1:10030）并在每次提示词注入 PS2(pstool) 工具清单。
import { startObservatoryServer, resolveObservatoryConfig, DEFAULT_PORT } from './observatory.js'
import { readPs2Catalog, renderPs2Prompt } from '../orchestrator/lib/ps2.mjs'

export const name = 'dsh-auto-evolution'
export const inject = ['systemPrompt']
export { DEFAULT_PORT, resolveObservatoryConfig }

export function apply(ctx, rawConfig = {}) {
  const config = resolveObservatoryConfig(rawConfig)
  const handle = startObservatoryServer(rawConfig, { logger: ctx?.logger || console })
  const dispose = () => { Promise.resolve(handle.close()).catch(() => {}) }
  let registered = false
  if (ctx && typeof ctx.effect === 'function') {
    try { ctx.effect(() => dispose, 'dsh-auto-evolution: http'); registered = true } catch { /* fall through */ }
  }
  if (!registered && ctx && typeof ctx.on === 'function') { try { ctx.on('dispose', dispose); registered = true } catch { /* ignore */ } }
  if (!registered) process.once('exit', dispose)
  // 每次组装提示词时读取 ps2-tools.json（pstool --help 生成），注入清单与优先使用规则。
  try {
    ctx.effect(() => ctx.systemPrompt.section({
      name: 'auto-evolution:ps2-tools',
      order: ctx.systemPrompt.getSectionOrder('PTC_ONLY') + 20,
      interpolate: false,
      text: () => renderPs2Prompt(readPs2Catalog(config.stateDir)),
    }), 'dsh-auto-evolution:ps2-prompt')
  } catch (e) { ctx?.logger?.warn?.('[dsh-auto-evolution] 注入 PS2 工具清单失败：' + String(e?.message || e)) }
}
