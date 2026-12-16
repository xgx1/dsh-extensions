/* dsh-key-pool — 浏览器半边（手写 CJS，走 shell 的 __ModuleLoader__ 契约）。 */
window.__ModuleLoader__.load({ id: 'dsh-key-pool', factory: (require) => {
var module = { exports: {} }; var exports = module.exports;

const React = require('react')
const h = React.createElement
const { useState, useEffect, useCallback } = React

const PANEL_ID = 'key-pool'
const PANEL_ORDER = 14
// auto-router 端口跟着 GUI 实例走：主实例 10001→10003、梨子 10002→10004；Windows 3080 也走 10003（2026-12-15 统一）。
// 不写死端口：浏览器从哪个 GUI 端口加载，就向对应实例的 auto-router 取 /status。
const ROUTER_PORT_BY_UI_PORT = { '10001': '10003', '10002': '10004', '3080': '10003' }
function resolveStatusUrl() {
  let port = '10003'
  try {
    const uiPort = window.location && window.location.port
    if (uiPort && ROUTER_PORT_BY_UI_PORT[uiPort]) port = ROUTER_PORT_BY_UI_PORT[uiPort]
  } catch (e) { /* 取不到 location 时用默认端口 10003 */ }
  return 'http://127.0.0.1:' + port + '/status'
}
const STATUS_URL = resolveStatusUrl()
const STATUS_ADDR = STATUS_URL.replace(/^https?:\/\//, '').replace(/\/status$/, '')
const POLL_MS = 3000

// 样式全部走主题暴露的 --md-sys-color-* 角色令牌（dsh-dracula-theme 在 body 上提供，深浅双主题）。
// 每个 --kp-* 只在这里定义一次；light-dark() 仅在没有主题令牌时兜底，不改写默认观感。
const CLIENT_CSS = `
.kp-root{
  --kp-mono:ui-monospace,SFMono-Regular,Menlo,Consolas,"Liberation Mono",monospace;
  --kp-surface:var(--md-sys-color-surface,light-dark(#fef7ff,#151218));
  --kp-surface-low:var(--md-sys-color-surface-container-low,light-dark(#f9f1fa,#1d1a21));
  --kp-surface-high:var(--md-sys-color-surface-container-high,light-dark(#ede6ef,#2c292f));
  --kp-surface-highest:var(--md-sys-color-surface-container-highest,light-dark(#e8e0e9,#37333a));
  --kp-on-surface:var(--md-sys-color-on-surface,light-dark(#1d1a21,#e8e0e9));
  --kp-on-variant:var(--md-sys-color-on-surface-variant,light-dark(#4a4451,#ccc3d3));
  --kp-on-subtle:var(--md-sys-color-on-surface-subtle,light-dark(#62596b,#b1a8b7));
  --kp-outline:var(--md-sys-color-outline-variant,light-dark(#ccc3d3,#4a4451));
  --kp-primary:var(--md-sys-color-primary,light-dark(#714aaa,#d7baff));
  --kp-success:var(--md-sys-color-success,light-dark(#006e2b,#31e368));
  --kp-warning:var(--md-sys-color-warning,light-dark(#87520d,#ffb86c));
  --kp-error:var(--md-sys-color-error,light-dark(#b71f29,#ffb3ae));
  container-type:inline-size;box-sizing:border-box;height:100%;overflow-y:auto;
  padding:22px 26px 36px;color:var(--kp-on-surface);font-size:14px;line-height:1.5;
}
.kp-root *{box-sizing:border-box}
.kp-inner{max-width:1280px;margin:0 auto}
.kp-head{margin-bottom:18px}
.kp-head-row{display:flex;align-items:baseline;flex-wrap:wrap;gap:12px}
.kp-title{margin:0;font-size:20px;font-weight:600;line-height:1.3;letter-spacing:.01em}
.kp-updated{font-size:12.5px;color:var(--kp-on-variant);font-variant-numeric:tabular-nums}
.kp-summary{display:flex;align-items:center;flex-wrap:wrap;gap:4px 8px;margin-top:6px;font-size:12.5px;color:var(--kp-on-variant);font-variant-numeric:tabular-nums}
.kp-sep{color:var(--kp-on-subtle)}
.kp-meta-tail{margin-left:4px;color:var(--kp-on-subtle)}
.kp-alerts{display:inline-flex;align-items:center;flex-wrap:wrap;gap:6px}
.kp-alert-pill{display:inline-flex;align-items:center;min-height:20px;padding:0 8px;border-radius:999px;font-size:12px;font-weight:500;line-height:20px}
.kp-alert-pill[data-tone="warn"]{color:var(--kp-warning);background:color-mix(in srgb,var(--kp-warning) 13%,transparent)}
.kp-alert-pill[data-tone="err"]{color:var(--kp-error);background:color-mix(in srgb,var(--kp-error) 13%,transparent)}
.kp-pool{margin-bottom:14px;border-radius:16px;background:var(--kp-surface-low);overflow:hidden}
.kp-pool-head{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:10px 20px;padding:14px 18px;background:color-mix(in srgb,var(--kp-on-surface) 4%,var(--kp-surface-low))}
.kp-pool-title{min-width:0}
.kp-pool-name{margin:0;font-size:15px;font-weight:600;line-height:1.35}
.kp-pool-sub{margin-top:2px;font-size:12px;color:var(--kp-on-variant)}
.kp-pool-id{font-family:var(--kp-mono);font-size:11.5px;letter-spacing:.02em}
.kp-pool-meter{display:flex;align-items:center;flex:none;gap:8px}
.kp-meter-label{font-size:12px;color:var(--kp-on-subtle)}
.kp-meter-num{min-width:64px;text-align:right;font-size:13px;font-weight:600;font-variant-numeric:tabular-nums;white-space:nowrap}
.kp-members{display:flex;flex-direction:column}
.kp-member{display:grid;grid-template-columns:minmax(200px,310px) 104px 168px minmax(300px,1fr);align-items:start;column-gap:18px;row-gap:8px;padding:12px 18px}
.kp-member + .kp-member{border-top:1px solid color-mix(in srgb,var(--kp-outline) 45%,transparent)}
.kp-member:hover{background:color-mix(in srgb,var(--kp-on-surface) 3%,transparent)}
.kp-id{min-width:0}
.kp-id-code{font-family:var(--kp-mono);font-size:13px;font-weight:600;line-height:1.45;letter-spacing:.01em}
.kp-id-sub{margin-top:2px;font-size:12px;color:var(--kp-on-variant);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.kp-status{padding-top:1px;white-space:nowrap}
.kp-pill{display:inline-flex;align-items:center;justify-content:center;min-height:22px;padding:1px 8px;border-radius:999px;font-size:12px;font-weight:500;line-height:18px;white-space:nowrap}
.kp-pill[data-tone="ok"]{color:var(--kp-success);background:color-mix(in srgb,var(--kp-success) 14%,transparent)}
.kp-pill[data-tone="warn"]{color:var(--kp-warning);background:color-mix(in srgb,var(--kp-warning) 14%,transparent)}
.kp-pill[data-tone="err"]{color:var(--kp-error);background:color-mix(in srgb,var(--kp-error) 14%,transparent)}
.kp-pill[data-tone="mute"]{color:var(--kp-on-variant);background:color-mix(in srgb,var(--kp-on-surface) 8%,transparent)}
.kp-conc{display:flex;align-items:center;gap:8px;min-width:0;padding-top:3px}
.kp-conc-num{flex:none;min-width:44px;text-align:right;font-size:12.5px;color:var(--kp-on-variant);font-variant-numeric:tabular-nums;white-space:nowrap}
.kp-conc-num[data-active="true"]{color:var(--kp-on-surface);font-weight:500}
.kp-bar{display:block;flex:1 1 auto;height:6px;min-width:44px;border-radius:999px;background:color-mix(in srgb,var(--kp-on-surface) 11%,transparent);overflow:hidden}
.kp-bar-wide{flex:none;width:120px;min-width:0}
.kp-bar-fill{display:block;height:100%;border-radius:999px;background:var(--kp-primary)}
.kp-bar-fill[data-tone="ok"]{background:var(--kp-success)}
.kp-bar-fill[data-tone="primary"]{background:var(--kp-primary)}
.kp-bar-fill[data-tone="warn"]{background:var(--kp-warning)}
.kp-bar-fill[data-tone="err"]{background:var(--kp-error)}
.kp-bar-fill[data-tone="idle"]{background:var(--kp-on-subtle)}
.kp-usage{display:flex;flex-direction:column;gap:3px;min-width:0;padding-top:1px}
.kp-usage-row{display:grid;grid-template-columns:164px minmax(56px,1fr) 46px 140px 88px;align-items:center;column-gap:10px;min-height:20px}
.kp-usage[data-amounts="false"] .kp-usage-row{grid-template-columns:164px minmax(56px,1fr) 46px 88px}
.kp-usage-label{font-size:12.5px;color:var(--kp-on-variant);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.kp-usage-pct{text-align:right;font-size:13px;font-weight:600;font-variant-numeric:tabular-nums;color:var(--kp-on-surface)}
.kp-usage-pct[data-tone="warn"]{color:var(--kp-warning)}
.kp-usage-pct[data-tone="err"]{color:var(--kp-error)}
.kp-usage-amount{text-align:right;font-size:12px;color:var(--kp-on-variant);font-variant-numeric:tabular-nums;white-space:nowrap}
.kp-usage-reset{font-size:12px;color:var(--kp-on-subtle);font-variant-numeric:tabular-nums;white-space:nowrap}
.kp-usage-meta{display:flex;align-items:center;flex-wrap:wrap;gap:6px;margin-top:2px;font-size:12px;color:var(--kp-on-variant)}
.kp-tag{display:inline-flex;align-items:center;min-height:19px;padding:0 7px;border-radius:6px;background:color-mix(in srgb,var(--kp-on-surface) 8%,transparent);font-size:11px;font-weight:600;letter-spacing:.02em;color:var(--kp-on-variant)}
.kp-empty{font-size:12.5px;color:var(--kp-on-subtle)}
.kp-notice{grid-column:1 / -1;display:flex;align-items:flex-start;gap:8px;padding:7px 10px;border-radius:10px;font-size:12.5px;line-height:1.5;overflow-wrap:anywhere}
.kp-notice[data-tone="warn"]{color:var(--kp-warning);background:color-mix(in srgb,var(--kp-warning) 10%,transparent)}
.kp-notice[data-tone="err"]{color:var(--kp-error);background:color-mix(in srgb,var(--kp-error) 10%,transparent)}
.kp-notice-tag{flex:none;font-weight:600;white-space:nowrap}
.kp-banner{display:flex;align-items:flex-start;flex-wrap:wrap;gap:8px;margin-bottom:14px;padding:9px 12px;border-radius:12px;font-size:12.5px;line-height:1.5;background:color-mix(in srgb,var(--kp-warning) 12%,transparent);color:var(--kp-warning)}
.kp-banner-tag{flex:none;font-weight:600}
.kp-state{display:flex;flex-direction:column;align-items:flex-start;gap:8px;padding:18px 20px;border-radius:16px;background:var(--kp-surface-low);font-size:13px}
.kp-state[data-tone="err"]{background:color-mix(in srgb,var(--kp-error) 10%,var(--kp-surface-low))}
.kp-state-title{font-size:15px;font-weight:600}
.kp-state-line{display:flex;align-items:center;flex-wrap:wrap;gap:6px;color:var(--kp-on-variant)}
.kp-state[data-tone="err"] .kp-state-line{color:var(--kp-error)}
.kp-state-hint{display:flex;align-items:center;flex-wrap:wrap;gap:6px;font-size:12px;color:var(--kp-on-variant)}
.kp-code{display:inline-block;padding:1px 7px;border-radius:6px;background:color-mix(in srgb,var(--kp-on-surface) 8%,transparent);font-family:var(--kp-mono);font-size:12px;color:var(--kp-on-surface)}
@container (max-width:1260px){
  .kp-member{grid-template-columns:minmax(180px,280px) 104px 150px minmax(280px,1fr);column-gap:14px}
  .kp-usage[data-amounts="true"] .kp-usage-row{grid-template-columns:156px minmax(56px,1fr) 44px 88px}
  .kp-usage[data-amounts="true"] .kp-usage-amount{display:none}
}
@container (max-width:1120px){
  .kp-member{grid-template-columns:minmax(0,1fr) auto;row-gap:10px}
  .kp-id{grid-column:1;grid-row:1}
  .kp-status{grid-column:2;grid-row:1;justify-self:end}
  .kp-conc{grid-column:1 / -1;grid-row:2;max-width:280px}
  .kp-usage{grid-column:1 / -1;grid-row:3}
}
@container (max-width:640px){
  .kp-pool-head{padding:12px 14px}
  .kp-member{padding:12px 14px}
  .kp-usage-row{grid-template-columns:132px minmax(44px,1fr) 42px 84px}
  .kp-usage[data-amounts="false"] .kp-usage-row{grid-template-columns:132px minmax(44px,1fr) 42px 84px}
}
@container (max-width:520px){
  .kp-usage-row{grid-template-columns:112px minmax(36px,1fr) 40px 76px}
  .kp-usage[data-amounts="false"] .kp-usage-row{grid-template-columns:112px minmax(36px,1fr) 40px 76px}
}
`

const STYLE_ATTR = 'data-dsh-key-pool-style'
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

function toDate(v) {
  if (v == null || v === '') return null
  if (typeof v === 'number') {
    const d = new Date(v < 1e12 ? v * 1000 : v)
    return isNaN(d.getTime()) ? null : d
  }
  if (typeof v === 'string' && /^\d+$/.test(v)) {
    const n = Number(v)
    const d = new Date(n < 1e12 ? n * 1000 : n)
    return isNaN(d.getTime()) ? null : d
  }
  const d = new Date(v)
  return isNaN(d.getTime()) ? null : d
}

function fmtMs(ms) {
  if (ms == null || !isFinite(ms)) return '—'
  const s = Math.max(0, Math.round(ms / 1000))
  if (s < 60) return s + ' 秒'
  if (s < 3600) return Math.round(s / 60) + ' 分钟'
  return (s / 3600).toFixed(1) + ' 小时'
}

function fmtTime(v) {
  const d = toDate(v)
  if (!d) return '—'
  return d.toLocaleTimeString('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' })
}

function fmtReset(v) {
  const d = toDate(v)
  if (!d) return ''
  const p = (n) => String(n).padStart(2, '0')
  const hm = p(d.getHours()) + ':' + p(d.getMinutes())
  const now = new Date()
  const sameDay = d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate()
  return sameDay ? hm : (d.getMonth() + 1) + '/' + d.getDate() + ' ' + hm
}

function fmtAmount(n) {
  if (n == null || !isFinite(n)) return '?'
  return Math.abs(n) >= 1000 ? Math.round(n).toLocaleString('en-US') : Number(n).toLocaleString('en-US', { maximumFractionDigits: 2 })
}

function fmtMoney(b) {
  if (!b) return ''
  const value = b.amount == null ? '?' : b.amount
  const amount = b.currency === 'USD' ? '$' + value : value + (b.currency ? ' ' + b.currency : '')
  return (b.label || '余额') + ' ' + amount
}

function Bar({ value, max, tone, wide }) {
  const pct = Math.max(0, Math.min(100, (value / Math.max(1, max)) * 100))
  return h('span', { className: 'kp-bar' + (wide ? ' kp-bar-wide' : '') },
    h('span', { className: 'kp-bar-fill', 'data-tone': tone || 'active', style: { width: Math.round(pct) + '%' } }))
}

function memberStatus(m) {
  if (m.usageOnly) return { tone: 'mute', label: '只读额度' }
  if (!m.keyLoaded) return { tone: 'err', label: '未读到 key' }
  if (m.cooldownMs > 0) return { tone: 'warn', label: '冷却 ' + fmtMs(m.cooldownMs) }
  return { tone: 'ok', label: '可用' }
}

function usageTone(rem) {
  if (rem == null) return 'idle'
  if (rem <= 10) return 'err'
  if (rem <= 30) return 'warn'
  return 'ok'
}

function noticesOf(m) {
  const list = []
  if (m.lastError) list.push({ key: 'err', tone: 'err', tag: '最近错误', text: String(m.lastError) })
  if (m.usage && m.usage.status !== 'ok') {
    const fallback = m.usage.status === 'unavailable' ? '不可用' : '读取失败'
    list.push({ key: 'usage', tone: 'warn', tag: '额度读取', text: m.usage.message || fallback })
  }
  return list
}

// 上游额度读数：每窗口一条「剩余百分比」条 + 重置时间；有余额/积分时补数量。
function UsageCell({ m }) {
  const u = m.usage
  if (!u) return h('div', { className: 'kp-usage' }, h('span', { className: 'kp-empty' }, '暂无额度读数'))
  if (u.status !== 'ok') return h('div', { className: 'kp-usage' }, h('span', { className: 'kp-empty' }, '读取失败'))
  const windows = u.windows || []
  const hasAmounts = windows.some((w) => w.remaining != null && w.limit != null)
  const rows = windows.map((w) => {
    const rem = w.usedPct == null ? null : Math.max(0, Math.min(100, 100 - w.usedPct))
    const tone = usageTone(rem)
    const cells = [
      h('span', { key: 'label', className: 'kp-usage-label', title: w.label }, w.label),
      h(Bar, { key: 'bar', value: rem == null ? 0 : rem, max: 100, tone: tone === 'ok' ? 'primary' : tone }),
      h('span', { key: 'pct', className: 'kp-usage-pct', 'data-tone': tone }, rem == null ? '—' : Math.round(rem) + '%')
    ]
    if (hasAmounts) {
      cells.push(w.remaining != null && w.limit != null
        ? h('span', { key: 'amount', className: 'kp-usage-amount', title: '剩余 / 额度' + (w.unit ? '（' + w.unit + '）' : '') }, fmtAmount(w.remaining) + ' / ' + fmtAmount(w.limit))
        : h('span', { key: 'amount', className: 'kp-usage-amount' }))
    }
    cells.push(h('span', { key: 'reset', className: 'kp-usage-reset', title: w.resetsAt ? '重置：' + (toDate(w.resetsAt) ? toDate(w.resetsAt).toLocaleString('zh-CN') : '') : '' }, fmtReset(w.resetsAt)))
    return h('div', { key: w.key, className: 'kp-usage-row' }, cells)
  })
  const meta = []
  if (u.balance) {
    if (u.plan) meta.push(h('span', { key: 'plan', className: 'kp-tag' }, u.plan))
    meta.push(h('span', { key: 'bal' }, fmtMoney(u.balance)))
  }
  if (meta.length > 0) rows.push(h('div', { key: 'meta', className: 'kp-usage-meta' }, meta))
  if (rows.length === 0) return h('div', { className: 'kp-usage' }, h('span', { className: 'kp-empty' }, '暂无额度读数'))
  return h('div', { className: 'kp-usage', 'data-amounts': hasAmounts ? 'true' : 'false' }, rows)
}

function memberRow(m) {
  const st = memberStatus(m)
  const sub = []
  if (m.label) sub.push(m.label)
  if (!m.usageOnly && m.served != null) sub.push('已转发 ' + m.served)
  if (!m.usageOnly && m.lastOkAt) sub.push('最近成功 ' + fmtTime(m.lastOkAt))
  const concurrency = m.usageOnly
    ? h('span', { className: 'kp-conc-num' }, '—')
    : [
        h(Bar, { key: 'bar', value: m.inflight, max: m.maxConcurrent || 1, tone: m.maxConcurrent != null && m.inflight >= m.maxConcurrent ? 'err' : (m.inflight > 0 ? 'active' : 'idle') }),
        h('span', { key: 'num', className: 'kp-conc-num', 'data-active': m.inflight > 0 ? 'true' : 'false' }, m.inflight + ' / ' + (m.maxConcurrent == null ? '∞' : m.maxConcurrent))
      ]
  return h('div', { key: m.id, className: 'kp-member' },
    h('div', { className: 'kp-id' },
      h('div', { className: 'kp-id-code' }, m.id),
      sub.length > 0 ? h('div', { className: 'kp-id-sub', title: sub.join(' · ') }, sub.join(' · ')) : null),
    h('div', { className: 'kp-status' }, h('span', { className: 'kp-pill', 'data-tone': st.tone }, st.label)),
    h('div', { className: 'kp-conc' }, concurrency),
    h(UsageCell, { m }),
    noticesOf(m).map((n) => h('div', { key: 'note-' + n.key, className: 'kp-notice', 'data-tone': n.tone },
      h('span', { className: 'kp-notice-tag' }, n.tag),
      h('span', null, n.text))))
}

function PoolCard({ p }) {
  const members = Array.isArray(p.members) ? p.members : []
  const totalServed = members.reduce((sum, m) => sum + (m.usageOnly ? 0 : (m.served || 0)), 0)
  const subParts = [
    h('span', { key: 'id', className: 'kp-pool-id' }, p.id),
    members.length + ' 个账号'
  ]
  if (!p.usageOnly && totalServed > 0) subParts.push('已转发 ' + totalServed)
  return h('section', { className: 'kp-pool' },
    h('div', { className: 'kp-pool-head' },
      h('div', { className: 'kp-pool-title' },
        h('h2', { className: 'kp-pool-name' }, p.label),
        h('div', { className: 'kp-pool-sub' }, subParts.flatMap((x, i) => i === 0 ? [x] : [h('span', { key: 'sep' + i, className: 'kp-sep' }, ' · '), x]))),
      p.usageOnly
        ? h('span', { className: 'kp-pill', 'data-tone': 'mute' }, '只读额度')
        : h('div', { className: 'kp-pool-meter' },
            h('span', { className: 'kp-meter-label' }, '并发'),
            h(Bar, { value: p.inflight, max: p.maxConcurrent || 1, wide: true, tone: p.maxConcurrent != null && p.inflight >= p.maxConcurrent ? 'err' : 'active' }),
            h('span', { className: 'kp-meter-num' }, p.inflight + ' / ' + (p.maxConcurrent == null ? '∞' : p.maxConcurrent)))),
    h('div', { className: 'kp-members' }, members.map(memberRow)))
}

function summarize(pools) {
  let members = 0, inflight = 0, max = 0, cooldown = 0, missing = 0, usageErrors = 0, quotaAlerts = 0
  for (const p of pools) {
    if (!p.usageOnly) { inflight += p.inflight || 0; max += p.maxConcurrent || 0 }
    for (const m of (Array.isArray(p.members) ? p.members : [])) {
      members += 1
      if (!m.usageOnly) {
        if (!m.keyLoaded) missing += 1
        if (m.cooldownMs > 0) cooldown += 1
      }
      const u = m.usage
      if (u && u.status !== 'ok') usageErrors += 1
      if (u && u.status === 'ok') {
        for (const w of (u.windows || [])) {
          if (w.usedPct == null) continue
          if (100 - w.usedPct <= 10) quotaAlerts += 1
        }
      }
    }
  }
  const alerts = []
  if (missing > 0) alerts.push({ key: 'missing', tone: 'err', label: missing + ' 个未读到 key' })
  if (cooldown > 0) alerts.push({ key: 'cooldown', tone: 'warn', label: cooldown + ' 个冷却中' })
  if (quotaAlerts > 0) alerts.push({ key: 'quota', tone: 'warn', label: quotaAlerts + ' 项额度告警' })
  if (usageErrors > 0) alerts.push({ key: 'usage', tone: 'warn', label: usageErrors + ' 项额度读取失败' })
  return { pools: pools.length, members, inflight, max, alerts }
}

function KeyPoolPanel() {
  const [snap, setSnap] = useState(null)
  const [err, setErr] = useState(null)

  const load = useCallback(() => {
    fetch(STATUS_URL, { cache: 'no-store' })
      .then((res) => { if (!res.ok) throw new Error('HTTP ' + res.status); return res.json() })
      .then((data) => { setSnap(data); setErr(null) })
      .catch((e) => { setErr(String((e && e.message) || e)) })
  }, [])

  useEffect(() => {
    load()
    const timer = setInterval(load, POLL_MS)
    return () => clearInterval(timer)
  }, [load])

  const pools = snap && Array.isArray(snap.pools) ? snap.pools : []
  const summary = snap ? summarize(pools) : null
  const usageAt = snap
    ? pools.flatMap((p) => (Array.isArray(p.members) ? p.members : [])).map((m) => m.usage && m.usage.at).filter(Boolean).sort((a, b) => a - b).pop()
    : null

  return h('div', { className: 'kp-root' },
    h('div', { className: 'kp-inner' },
      h('header', { className: 'kp-head' },
        h('div', { className: 'kp-head-row' },
          h('h1', { className: 'kp-title' }, 'API 池'),
          h('span', { className: 'kp-updated' }, snap ? '更新于 ' + fmtTime(snap.at) : (err !== null ? '未连接' : '等待 auto-router…'))),
        snap && summary && h('div', { className: 'kp-summary' },
          h('span', null, summary.pools + ' 个账号池'),
          h('span', { className: 'kp-sep' }, '·'),
          h('span', null, summary.members + ' 个账号'),
          h('span', { className: 'kp-sep' }, '·'),
          h('span', null, '并发 ' + summary.inflight + ' / ' + summary.max),
          summary.alerts.length > 0 && h('span', { className: 'kp-alerts' },
            summary.alerts.map((a) => h('span', { key: a.key, className: 'kp-alert-pill', 'data-tone': a.tone }, a.label))),
          h('span', { className: 'kp-meta-tail' },
            '下次探活 ' + fmtMs(snap.probeInMs) + '后' + (usageAt ? ' · 额度更新 ' + fmtTime(usageAt) : '')))),
      err !== null && snap && h('div', { className: 'kp-banner' },
        h('span', { className: 'kp-banner-tag' }, '连接中断'),
        h('span', null, STATUS_ADDR + ' · ' + err + ' · 当前显示 ' + fmtTime(snap.at) + ' 的快照，每 3 秒自动重试')),
      err !== null && !snap && h('div', { className: 'kp-state', 'data-tone': 'err' },
        h('div', { className: 'kp-state-title' }, '连不上 auto-router'),
        h('div', { className: 'kp-state-line' }, h('span', null, '地址'), h('span', { className: 'kp-code' }, STATUS_ADDR), h('span', null, err)),
        h('div', { className: 'kp-state-hint' }, '检查服务', h('span', { className: 'kp-code' }, 'systemctl --user status dsh-auto-router'), '每 3 秒自动重试')),
      !snap && err === null && h('div', { className: 'kp-state' },
        h('div', { className: 'kp-state-title' }, '正在连接 auto-router…'),
        h('div', { className: 'kp-state-line' }, h('span', { className: 'kp-code' }, STATUS_ADDR))),
      snap && pools.length === 0 && h('div', { className: 'kp-state' },
        h('div', { className: 'kp-state-title' }, 'auto-router 里没有账号池'),
        h('div', { className: 'kp-state-line' }, '检查 auto-router.json 的 pool 配置')),
      snap && pools.map((p) => h(PoolCard, { key: p.id, p }))))
}

function PoolIcon(props) {
  const size = (props && props.size) || 18
  return h('svg', {
    viewBox: '0 0 20 20', width: size, height: size, fill: 'none', stroke: 'currentColor',
    strokeWidth: 1.65, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true', focusable: 'false',
  },
    h('ellipse', { cx: 10, cy: 5.5, rx: 6, ry: 2.5 }),
    h('path', { d: 'M4 5.5v9c0 1.4 2.7 2.5 6 2.5s6-1.1 6-2.5v-9' }),
    h('path', { d: 'M4 10c0 1.4 2.7 2.5 6 2.5s6-1.1 6-2.5' }))
}

function seated(ctx, slot, field, value) {
  try {
    const entries = ctx.slots.entries ? ctx.slots.entries(slot) : null
    if (!Array.isArray(entries)) return false
    return entries.some((line) => line && line.options && line.options[field] === value)
  } catch (e) { return false }
}

function apply(ctx) {
  if (typeof ctx.effect === 'function') ctx.effect(() => installStyles(), 'dsh-key-pool: styles')
  else installStyles()
  if (!seated(ctx, 'main', 'key', PANEL_ID)) {
    ctx.slots.inject('main', () => ctx.slots.register(
      { name: 'main', key: PANEL_ID },
      () => h(KeyPoolPanel),
    ))
  }
  if (!seated(ctx, 'sidebar.panellist', 'id', PANEL_ID)) {
    ctx.slots.inject('sidebar.panellist', () => ctx.slots.register(
      { name: 'sidebar.panellist', id: PANEL_ID, order: PANEL_ORDER, label: () => 'API 池' },
      (props) => h(PoolIcon, props),
    ))
  }
}

module.exports = { inject: ['slots'], apply }
return module.exports; } });
