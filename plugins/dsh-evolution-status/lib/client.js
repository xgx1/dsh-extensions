/* dsh-evolution-status — 浏览器半边（手写 CJS，走 shell 的 __ModuleLoader__ 契约）。 */
window.__ModuleLoader__.load({ id: 'dsh-evolution-status', factory: (require) => {
var module = { exports: {} }; var exports = module.exports;

const React = require('react')
const h = React.createElement
const { useState, useEffect, useCallback } = React

const PANEL_ID = 'evolution-status'
const PANEL_ORDER = 16
const POLL_MS = 10000
const STATUS_PORT = (typeof window !== 'undefined' && Number.isInteger(window.__DSH_EVOLUTION_STATUS_PORT__))
  ? window.__DSH_EVOLUTION_STATUS_PORT__
  : 10012
// 页面从什么地址打开就用什么主机名（手机走 LAN 时是网关的局域网地址），
// 回环打开时仍是 127.0.0.1；端口不变。
function statusHost() {
  try {
    const host = window.location && window.location.hostname
    if (host) return host
  } catch (e) { /* 取不到 location 时回环兜底 */ }
  return '127.0.0.1'
}
const STATUS_HOST = statusHost()
const STATUS_URL = 'http://' + STATUS_HOST + ':' + STATUS_PORT + '/status'
const STATUS_ADDR = STATUS_HOST + ':' + STATUS_PORT
const STATUS_LABEL = { ok: '正常', warn: '注意', off: '未配置', error: '采集异常' }
const STATUS_TONE = { ok: 'ok', warn: 'warn', off: 'mute', error: 'err' }

const CLIENT_CSS = `
.es-root{
  --es-mono:ui-monospace,SFMono-Regular,Menlo,Consolas,"Liberation Mono",monospace;
  --es-surface:var(--md-sys-color-surface,light-dark(#fef7ff,#151218));
  --es-surface-low:var(--md-sys-color-surface-container-low,light-dark(#f9f1fa,#1d1a21));
  --es-surface-high:var(--md-sys-color-surface-container-high,light-dark(#ede6ef,#2c292f));
  --es-on-surface:var(--md-sys-color-on-surface,light-dark(#1d1a21,#e8e0e9));
  --es-on-variant:var(--md-sys-color-on-surface-variant,light-dark(#4a4451,#ccc3d3));
  --es-on-subtle:var(--md-sys-color-on-surface-subtle,light-dark(#62596b,#b1a8b7));
  --es-outline:var(--md-sys-color-outline-variant,light-dark(#ccc3d3,#4a4451));
  --es-primary:var(--md-sys-color-primary,light-dark(#714aaa,#d7baff));
  --es-success:var(--md-sys-color-success,light-dark(#006e2b,#31e368));
  --es-warning:var(--md-sys-color-warning,light-dark(#87520d,#ffb86c));
  --es-error:var(--md-sys-color-error,light-dark(#b71f29,#ffb3ae));
  container-type:inline-size;box-sizing:border-box;height:100%;overflow-y:auto;
  padding:22px 26px 36px;color:var(--es-on-surface);font-size:14px;line-height:1.5;
}
.es-root *{box-sizing:border-box}
.es-inner{max-width:1320px;margin:0 auto}
.es-head{display:flex;align-items:flex-start;justify-content:space-between;flex-wrap:wrap;gap:10px 16px;margin-bottom:12px}
.es-title{margin:0;font-size:20px;font-weight:600;line-height:1.3;letter-spacing:.01em}
.es-updated{font-size:12.5px;color:var(--es-on-variant);font-variant-numeric:tabular-nums}
.es-head-actions{display:flex;align-items:center;gap:10px}
.es-refresh{display:inline-flex;align-items:center;justify-content:center;min-height:30px;padding:0 12px;border:1px solid color-mix(in srgb,var(--es-outline) 70%,transparent);border-radius:999px;background:var(--es-surface-low);color:var(--es-on-surface);font-size:12.5px;font-weight:500;cursor:pointer;font-family:inherit}
.es-refresh:hover{background:var(--es-surface-high)}
.es-refresh:disabled{cursor:default;color:var(--es-on-subtle)}
.es-summary{display:flex;align-items:center;flex-wrap:wrap;gap:6px 8px;margin-top:6px;font-size:12.5px;color:var(--es-on-variant);font-variant-numeric:tabular-nums}
.es-sep{color:var(--es-on-subtle)}
.es-chip{display:inline-flex;align-items:center;min-height:20px;padding:0 8px;border-radius:999px;font-size:12px;font-weight:500;line-height:20px;color:var(--es-on-variant);background:color-mix(in srgb,var(--es-on-surface) 7%,transparent)}
.es-chip[data-tone="ok"]{color:var(--es-success);background:color-mix(in srgb,var(--es-success) 13%,transparent)}
.es-chip[data-tone="warn"]{color:var(--es-warning);background:color-mix(in srgb,var(--es-warning) 13%,transparent)}
.es-chip[data-tone="err"]{color:var(--es-error);background:color-mix(in srgb,var(--es-error) 13%,transparent)}
.es-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(340px,1fr));gap:14px;align-items:start;margin-top:14px}
.es-card{display:flex;flex-direction:column;gap:10px;min-width:0;padding:14px 16px 12px;border-radius:16px;background:var(--es-surface-low);border:1px solid color-mix(in srgb,var(--es-outline) 42%,transparent)}
.es-card-head{display:flex;align-items:flex-start;justify-content:space-between;gap:10px}
.es-card-title{margin:0;font-size:15px;font-weight:600;line-height:1.35}
.es-card-kind{margin-top:2px;font-size:11.5px;color:var(--es-on-subtle)}
.es-pill{display:inline-flex;align-items:center;justify-content:center;flex:none;min-height:22px;padding:1px 9px;border-radius:999px;font-size:12px;font-weight:500;line-height:18px;white-space:nowrap}
.es-pill[data-tone="ok"]{color:var(--es-success);background:color-mix(in srgb,var(--es-success) 14%,transparent)}
.es-pill[data-tone="warn"]{color:var(--es-warning);background:color-mix(in srgb,var(--es-warning) 14%,transparent)}
.es-pill[data-tone="err"]{color:var(--es-error);background:color-mix(in srgb,var(--es-error) 14%,transparent)}
.es-pill[data-tone="mute"]{color:var(--es-on-variant);background:color-mix(in srgb,var(--es-on-surface) 8%,transparent)}
.es-facts{margin:0;display:flex;flex-direction:column;gap:6px}
.es-fact{display:grid;grid-template-columns:64px minmax(0,1fr);gap:8px;align-items:baseline}
.es-fact-label{margin:0;font-size:11.5px;font-weight:500;color:var(--es-on-subtle);line-height:1.55}
.es-fact-value{margin:0;font-size:12.5px;color:var(--es-on-variant);line-height:1.55;overflow-wrap:anywhere}
.es-fact-value[data-tone="err"]{color:var(--es-error)}
.es-fact-value[data-tone="warn"]{color:var(--es-warning)}
.es-fact-value[data-tone="ok"]{color:var(--es-success)}
.es-sources{margin-top:auto;padding-top:2px;font-size:11.5px;color:var(--es-on-subtle)}
.es-sources summary{cursor:pointer;color:var(--es-on-variant)}
.es-sources-list{margin:6px 0 0;padding-left:16px;font-family:var(--es-mono);font-size:11px;line-height:1.55;color:var(--es-on-subtle);overflow-wrap:anywhere}
.es-empty-facts{font-size:12px;color:var(--es-on-subtle)}
.es-banner{display:flex;align-items:flex-start;flex-wrap:wrap;gap:8px;margin-bottom:12px;padding:9px 12px;border-radius:12px;font-size:12.5px;line-height:1.5;background:color-mix(in srgb,var(--es-warning) 12%,transparent);color:var(--es-warning)}
.es-banner-tag{flex:none;font-weight:600}
.es-state{display:flex;flex-direction:column;align-items:flex-start;gap:8px;padding:18px 20px;border-radius:16px;background:var(--es-surface-low);font-size:13px}
.es-state[data-tone="err"]{background:color-mix(in srgb,var(--es-error) 10%,var(--es-surface-low))}
.es-state-title{font-size:15px;font-weight:600}
.es-state-line{display:flex;align-items:center;flex-wrap:wrap;gap:6px;color:var(--es-on-variant)}
.es-state[data-tone="err"] .es-state-line{color:var(--es-error)}
.es-state-hint{font-size:12px;color:var(--es-on-variant)}
.es-code{display:inline-block;padding:1px 7px;border-radius:6px;background:color-mix(in srgb,var(--es-on-surface) 8%,transparent);font-family:var(--es-mono);font-size:12px;color:var(--es-on-surface)}
@container (max-width:760px){
  .es-grid{grid-template-columns:minmax(0,1fr)}
  .es-fact{grid-template-columns:58px minmax(0,1fr)}
}
@container (max-width:520px){
  .es-root{padding:16px 14px 28px}
  .es-card{padding:12px 13px 10px}
}
`

const STYLE_ATTR = 'data-dsh-evolution-status-style'
let styleMounts = 0
function installStyles() {
  if (typeof document === 'undefined' || !document.head) return () => {}
  styleMounts += 1
  let el = document.head.querySelector('style[' + STYLE_ATTR + ']')
  if (!el) {
    el = document.createElement('style')
    el.setAttribute(STYLE_ATTR, '')
    document.head.appendChild(el)
  }
  el.textContent = CLIENT_CSS
  let released = false
  return () => {
    if (released) return
    released = true
    styleMounts = Math.max(0, styleMounts - 1)
    if (styleMounts === 0) {
      const cur = document.head.querySelector('style[' + STYLE_ATTR + ']')
      if (cur) cur.remove()
    }
  }
}

function fmtTime(at) {
  if (at == null || !isFinite(Number(at))) return '—'
  try {
    const d = new Date(Number(at))
    if (isNaN(d.getTime())) return '—'
    return d.toLocaleTimeString('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' })
  } catch { return '—' }
}

function StatusPill({ status }) {
  const label = STATUS_LABEL[status] || String(status || '未知')
  const tone = STATUS_TONE[status] || 'mute'
  return h('span', { className: 'es-pill', 'data-tone': tone }, label)
}

function ToolCard({ tool }) {
  const facts = Array.isArray(tool.facts) ? tool.facts : []
  const sources = Array.isArray(tool.sources) ? tool.sources : []
  return h('section', { className: 'es-card', 'data-tool': tool.id, 'data-status': tool.status },
    h('div', { className: 'es-card-head' },
      h('div', null,
        h('h2', { className: 'es-card-title' }, tool.title || tool.id),
        tool.kind ? h('div', { className: 'es-card-kind' }, tool.kind) : null),
      h(StatusPill, { status: tool.status })),
    facts.length > 0
      ? h('dl', { className: 'es-facts' }, facts.map((f, i) => h('div', { key: i, className: 'es-fact' },
          h('dt', { className: 'es-fact-label' }, f.label),
          h('dd', { className: 'es-fact-value', 'data-tone': f.tone || undefined }, f.value))))
      : h('div', { className: 'es-empty-facts' }, '暂无状态信息'),
    sources.length > 0
      ? h('details', { className: 'es-sources' },
          h('summary', null, '数据源（' + sources.length + '）'),
          h('ul', { className: 'es-sources-list' }, sources.map((s, i) => h('li', { key: i }, s))))
      : null)
}

function summarize(snap) {
  if (snap && snap.summary && typeof snap.summary === 'object') return snap.summary
  const out = { total: 0, ok: 0, warn: 0, off: 0, error: 0 }
  const tools = snap && Array.isArray(snap.tools) ? snap.tools : []
  out.total = tools.length
  for (const t of tools) { if (t && out[t.status] !== undefined) out[t.status] += 1 }
  return out
}

function EvolutionPanel() {
  const [snap, setSnap] = useState(null)
  const [err, setErr] = useState(null)
  const [busy, setBusy] = useState(false)

  const load = useCallback((manual) => {
    if (manual) setBusy(true)
    fetch(STATUS_URL, { cache: 'no-store' })
      .then((res) => { if (!res.ok) throw new Error('HTTP ' + res.status); return res.json() })
      .then((data) => {
        if (!data || typeof data !== 'object' || !Array.isArray(data.tools)) throw new Error('响应格式异常')
        setSnap(data)
        setErr(null)
      })
      .catch((e) => { setErr(String((e && e.message) || e)) })
      .finally(() => { if (manual) setBusy(false) })
  }, [])

  useEffect(() => {
    load(false)
    const timer = setInterval(() => load(false), POLL_MS)
    return () => clearInterval(timer)
  }, [load])

  const tools = snap && Array.isArray(snap.tools) ? snap.tools : []
  const summary = summarize(snap)
  const updatedText = snap ? '更新于 ' + fmtTime(snap.at) : (err !== null ? '未连接' : '正在读取…')

  return h('div', { className: 'es-root' },
    h('div', { className: 'es-inner' },
      h('header', { className: 'es-head' },
        h('div', null,
          h('div', { className: 'es-head-actions' },
            h('h1', { className: 'es-title' }, '自进化状态'),
            h('span', { className: 'es-updated' }, updatedText)),
          snap
            ? h('div', { className: 'es-summary' },
                h('span', null, summary.total + ' 个工具'),
                h('span', { className: 'es-sep' }, '·'),
                h('span', { className: 'es-chip', 'data-tone': 'ok' }, '正常 ' + summary.ok),
                h('span', { className: 'es-chip', 'data-tone': 'warn' }, '注意 ' + summary.warn),
                h('span', { className: 'es-chip' }, '未配置 ' + summary.off),
                summary.error > 0 ? h('span', { className: 'es-chip', 'data-tone': 'err' }, '异常 ' + summary.error) : null,
                h('span', { className: 'es-sep' }, '·'),
                h('span', null, '数据源 ' + STATUS_ADDR + '/status · 每 10 秒自动刷新'))
            : null),
        h('button', { className: 'es-refresh', type: 'button', onClick: () => load(true), disabled: busy }, busy ? '刷新中…' : '手动刷新')),
      err !== null && snap
        ? h('div', { className: 'es-banner' },
            h('span', { className: 'es-banner-tag' }, '连接中断'),
            h('span', null, STATUS_ADDR + ' · ' + err + ' · 当前显示 ' + fmtTime(snap.at) + ' 的快照，每 10 秒自动重试'))
        : null,
      err !== null && !snap
        ? h('div', { className: 'es-state', 'data-tone': 'err' },
            h('div', { className: 'es-state-title' }, '连不上自进化状态服务'),
            h('div', { className: 'es-state-line' }, h('span', null, '地址'), h('span', { className: 'es-code' }, STATUS_ADDR), h('span', null, err)),
            h('div', { className: 'es-state-hint' }, '检查 dsh-web 是否加载了 dsh-evolution-status 插件及端口（默认 10012）；每 10 秒自动重试。'))
        : null,
      !snap && err === null
        ? h('div', { className: 'es-state' },
            h('div', { className: 'es-state-title' }, '正在读取自进化工具状态…'),
            h('div', { className: 'es-state-line' }, h('span', { className: 'es-code' }, STATUS_ADDR + '/status')))
        : null,
      snap && tools.length === 0
        ? h('div', { className: 'es-state' }, h('div', { className: 'es-state-title' }, '没有状态数据'))
        : null,
      snap && tools.length > 0
        ? h('div', { className: 'es-grid' }, tools.map((tool) => h(ToolCard, { key: tool.id, tool })))
        : null))
}

function EvolutionIcon(props) {
  const size = (props && props.size) || 18
  return h('svg', {
    viewBox: '0 0 20 20', width: size, height: size, fill: 'none', stroke: 'currentColor',
    strokeWidth: 1.65, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true', focusable: 'false',
  },
    h('path', { d: 'M16.2 8.2A6.5 6.5 0 0 0 5.2 5.3L3.5 7.2' }),
    h('path', { d: 'M3.5 3.6v3.6h3.6' }),
    h('path', { d: 'M3.8 11.8a6.5 6.5 0 0 0 11 2.9l1.7-1.9' }),
    h('path', { d: 'M16.5 16.4v-3.6h-3.6' }))
}

function seated(ctx, slot, field, value) {
  try {
    const entries = ctx.slots.entries ? ctx.slots.entries(slot) : null
    if (!Array.isArray(entries)) return false
    return entries.some((line) => line && line.options && line.options[field] === value)
  } catch { return false }
}

function apply(ctx) {
  if (ctx && typeof ctx.effect === 'function') ctx.effect(() => installStyles(), 'dsh-evolution-status: styles')
  else installStyles()
  if (!seated(ctx, 'main', 'key', PANEL_ID)) {
    ctx.slots.inject('main', () => ctx.slots.register(
      { name: 'main', key: PANEL_ID },
      () => h(EvolutionPanel),
    ))
  }
  if (!seated(ctx, 'sidebar.panellist', 'id', PANEL_ID)) {
    ctx.slots.inject('sidebar.panellist', () => ctx.slots.register(
      { name: 'sidebar.panellist', id: PANEL_ID, order: PANEL_ORDER, label: () => '自进化' },
      (props) => h(EvolutionIcon, props),
    ))
  }
}

module.exports = { inject: ['slots'], apply }
return module.exports; } });
