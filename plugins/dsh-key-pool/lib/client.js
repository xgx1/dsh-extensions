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

const BORDER = '1px solid color-mix(in srgb, currentColor 16%, transparent)'
const S = {
  root: { height: '100%', overflowY: 'auto', padding: '20px 24px', fontSize: 13, lineHeight: 1.55 },
  head: { display: 'flex', alignItems: 'baseline', gap: 12, marginBottom: 16 },
  h1: { fontSize: 15, fontWeight: 600, margin: 0 },
  dim: { opacity: 0.55 },
  pool: { border: BORDER, borderRadius: 10, marginBottom: 14, overflow: 'hidden' },
  poolHead: { display: 'flex', justifyContent: 'space-between', padding: '9px 14px', background: 'color-mix(in srgb, currentColor 6%, transparent)', fontWeight: 600, fontSize: 12.5 },
  table: { width: '100%', borderCollapse: 'collapse' },
  th: { textAlign: 'left', padding: '7px 14px', fontWeight: 500, fontSize: 12, opacity: 0.55, borderTop: BORDER },
  td: { padding: '7px 14px', borderTop: BORDER, verticalAlign: 'top' },
  bar: { display: 'inline-block', width: 72, height: 5, borderRadius: 3, background: 'color-mix(in srgb, currentColor 18%, transparent)', verticalAlign: 'middle', marginRight: 6, overflow: 'hidden' },
  err: { border: '1px solid #ff5555', borderRadius: 8, padding: '10px 14px', marginBottom: 14 },
}

function fmtMs(ms) {
  if (!ms) return '—'
  const s = Math.round(ms / 1000)
  return s < 60 ? s + 's' : Math.round(s / 60) + 'm'
}

function fmtTime(iso) {
  if (!iso) return '—'
  const d = new Date(iso)
  return isNaN(d.getTime()) ? '—' : d.toLocaleTimeString('zh-CN')
}

function fmtReset(iso) {
  if (!iso) return ''
  const d = new Date(iso)
  if (isNaN(d.getTime())) return ''
  const p = (n) => String(n).padStart(2, '0')
  const hm = p(d.getHours()) + ':' + p(d.getMinutes())
  return d.getTime() - Date.now() > 86400000 ? (d.getMonth() + 1) + '/' + d.getDate() + ' ' + hm : hm
}

function fmtAmount(n) {
  if (n == null || !isFinite(n)) return '?'
  return Math.abs(n) >= 1000 ? Math.round(n).toLocaleString('en-US') : Number(n).toFixed(Math.abs(n) < 1 ? 4 : 2)
}

function Bar({ value, max }) {
  const pct = Math.min(100, Math.round((value / Math.max(1, max)) * 100))
  return h('span', { style: S.bar },
    h('span', { style: { display: 'block', height: '100%', width: pct + '%', background: pct >= 100 ? '#ff5555' : '#8be9fd' } }))
}

function stateOf(m) {
  if (m.usageOnly) return h('span', { style: S.dim }, '外部套餐')
  if (!m.keyLoaded) return h('span', { style: { color: '#ff5555' } }, '未读到 key')
  if (m.cooldownMs > 0) return h('span', { style: { color: '#f1fa8c' } }, '冷却 ' + fmtMs(m.cooldownMs))
  return h('span', { style: { color: '#50fa7b' } }, '可用')
}

// 上游额度读数：每窗口一条「剩余百分比」条 + 重置时间；有余额/积分时补数量。
function UsageCell({ m }) {
  const u = m.usage
  if (!u) return h('span', { style: S.dim }, '—')
  if (u.status !== 'ok') return h('span', { style: { color: '#f1fa8c' } }, u.message || (u.status === 'unavailable' ? '不可用' : '读取失败'))
  const rows = (u.windows || []).map((w) => {
    const rem = w.usedPct == null ? null : Math.max(0, 100 - w.usedPct)
    const color = rem == null ? '#6272a4' : rem <= 10 ? '#ff5555' : rem <= 30 ? '#f1fa8c' : '#50fa7b'
    return h('div', { key: w.key, style: { display: 'flex', alignItems: 'center', gap: 6, whiteSpace: 'nowrap' } },
      h('span', { style: { width: 52, opacity: 0.68, fontSize: 11.5 } }, w.label),
      h('span', { style: S.bar }, h('span', { style: { display: 'block', height: '100%', width: (rem || 0) + '%', background: color } })),
      h('span', { style: { minWidth: 34 } }, rem == null ? '?' : Math.round(rem) + '%'),
      w.remaining != null && w.limit != null
        ? h('span', { style: { opacity: 0.55, fontSize: 11.5 } }, fmtAmount(w.remaining) + '/' + fmtAmount(w.limit))
        : null,
      w.resetsAt
        ? h('span', { style: { opacity: 0.5, fontSize: 11.5 }, title: '重置：' + new Date(w.resetsAt).toLocaleString('zh-CN') }, fmtReset(w.resetsAt))
        : null)
  })
  if (u.balance) {
    const amount = u.balance.currency === 'USD' ? '$' + u.balance.amount : u.balance.amount + ' ' + (u.balance.currency || '')
    rows.push(h('div', { key: 'balance', style: { opacity: 0.7, fontSize: 11.5 } },
      (u.plan ? u.plan + ' · ' : '') + (u.balance.label || '余额') + ' ' + amount))
  }
  return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 2 }, title: u.plan ? '套餐 ' + u.plan : '' }, rows)
}

function memberRow(m) {
  const concurrency = m.usageOnly
    ? h('span', { style: S.dim }, '—')
    : h('span', null, h(Bar, { value: m.inflight, max: m.maxConcurrent }), m.inflight + '/' + m.maxConcurrent)
  return h('tr', { key: m.id },
    h('td', { style: S.td },
      h('div', { style: { fontFamily: 'ui-monospace, monospace' } }, m.id),
      h('div', { style: Object.assign({}, S.dim, { fontSize: 11.5 }) }, m.label || '')),
    h('td', { style: S.td }, concurrency),
    h('td', { style: S.td }, stateOf(m)),
    h('td', { style: S.td }, m.usageOnly || m.served == null ? '—' : m.served),
    h('td', { style: Object.assign({}, S.td, S.dim) }, m.usageOnly ? '—' : fmtTime(m.lastOkAt)),
    h('td', { style: Object.assign({}, S.td, { minWidth: 240 }) }, h(UsageCell, { m })),
    h('td', {
      style: Object.assign({}, S.td, S.dim, { maxWidth: 320, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }),
      title: m.lastError || '',
    }, m.lastError || ''))
}

function PoolCard({ p }) {
  return h('section', { style: S.pool },
    h('div', { style: S.poolHead },
      h('span', null, p.label),
      h('span', { style: S.dim }, p.usageOnly ? '只读额度' : p.inflight + ' / ' + (p.maxConcurrent == null ? '∞' : p.maxConcurrent) + ' 并发')),
    h('table', { style: S.table },
      h('thead', null,
        h('tr', null,
          ['账号', '并发', '状态', '请求数', '最近成功', '额度 / 余额', '最近错误']
            .map((t) => h('th', { key: t, style: S.th }, t)))),
      h('tbody', null, p.members.map(memberRow))))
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

  const usageAt = snap
    ? snap.pools.flatMap((p) => p.members).map((m) => m.usage && m.usage.at).filter(Boolean).sort().pop()
    : null
  const meta = snap
    ? '更新 ' + fmtTime(snap.at) + ' · 下次探活 ' + fmtMs(snap.probeInMs) + (usageAt ? ' · 额度更新 ' + fmtTime(usageAt) : '')
    : '等待 auto-router…'

  return h('div', { style: S.root },
    h('div', { style: S.head },
      h('h1', { style: S.h1 }, 'API 池'),
      h('span', { style: Object.assign({}, S.dim, { fontSize: 12 }) }, meta)),
    err !== null && h('div', { style: S.err },
      '连不上 auto-router（' + STATUS_ADDR + '）：' + err,
      h('div', { style: Object.assign({}, S.dim, { fontSize: 12 }) }, '检查 systemctl --user status dsh-auto-router')),
    snap && snap.pools.map((p) => h(PoolCard, { key: p.id, p: p })))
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
