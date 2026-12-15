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

function Bar({ value, max }) {
  const pct = Math.min(100, Math.round((value / Math.max(1, max)) * 100))
  return h('span', { style: S.bar },
    h('span', { style: { display: 'block', height: '100%', width: pct + '%', background: pct >= 100 ? '#ff5555' : '#8be9fd' } }))
}

function stateOf(m) {
  if (!m.keyLoaded) return h('span', { style: { color: '#ff5555' } }, '未读到 key')
  if (m.cooldownMs > 0) return h('span', { style: { color: '#f1fa8c' } }, '冷却 ' + fmtMs(m.cooldownMs))
  return h('span', { style: { color: '#50fa7b' } }, '可用')
}

function quotaOf(m) {
  const b = m.usage && m.usage.billing
  if (!b) return '—'
  return '成本 ' + (b.list_cost == null ? '?' : b.list_cost) + ' / 额度 ' + (b.allowance == null ? '?' : b.allowance)
}

function memberRow(m) {
  return h('tr', { key: m.id },
    h('td', { style: S.td },
      h('div', { style: { fontFamily: 'ui-monospace, monospace' } }, m.id),
      h('div', { style: Object.assign({}, S.dim, { fontSize: 11.5 }) }, m.label || '')),
    h('td', { style: S.td }, h(Bar, { value: m.inflight, max: m.maxConcurrent }), m.inflight + '/' + m.maxConcurrent),
    h('td', { style: S.td }, stateOf(m)),
    h('td', { style: S.td }, m.served == null ? '—' : m.served),
    h('td', { style: Object.assign({}, S.td, S.dim) }, fmtTime(m.lastOkAt)),
    h('td', { style: Object.assign({}, S.td, S.dim) }, quotaOf(m)),
    h('td', {
      style: Object.assign({}, S.td, S.dim, { maxWidth: 320, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }),
      title: m.lastError || '',
    }, m.lastError || ''))
}

function PoolCard({ p }) {
  return h('section', { style: S.pool },
    h('div', { style: S.poolHead },
      h('span', null, p.label),
      h('span', { style: S.dim }, p.inflight + ' / ' + (p.maxConcurrent == null ? '∞' : p.maxConcurrent) + ' 并发')),
    h('table', { style: S.table },
      h('thead', null,
        h('tr', null,
          ['账号', '并发', '状态', '请求数', '最近成功', '上游额度读数', '最近错误']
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

  const meta = snap
    ? '更新 ' + fmtTime(snap.at) + ' · 下次探活 ' + fmtMs(snap.probeInMs)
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
