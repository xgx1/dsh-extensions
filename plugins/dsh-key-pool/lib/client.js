/* dsh-key-pool — 浏览器半边（手写 CJS，走 shell 的 __ModuleLoader__ 契约）。 */
window.__ModuleLoader__.load({ id: 'dsh-key-pool', factory: (require) => {
var module = { exports: {} }; var exports = module.exports;

const React = require('react')
const h = React.createElement
const { useState, useEffect, useCallback, useRef } = React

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
  // 页面从什么地址打开就用什么主机名：回环打开是 127.0.0.1，手机经 LAN 网关打开就是网关地址。
  let host = '127.0.0.1'
  try {
    const h = window.location && window.location.hostname
    if (h) host = h
  } catch (e) { /* 取不到 location 时回环兜底 */ }
  return 'http://' + host + ':' + port + '/status'
}
const STATUS_URL = resolveStatusUrl()
const STATUS_ADDR = STATUS_URL.replace(/^https?:\/\//, '').replace(/\/status$/, '')
const POLL_MS = 3000

// 折叠状态（用量总览 + 各池卡片）存在 localStorage；读写失败（隐私模式等）就静默退化成仅本次会话有效。
const COLLAPSE_KEY = 'dsh-key-pool:collapsed:v1'
const OVERVIEW_KEY = '__overview'
function readCollapsed() {
  try {
    const w = typeof window !== 'undefined' ? window : null
    const raw = w && w.localStorage ? w.localStorage.getItem(COLLAPSE_KEY) : null
    const v = raw ? JSON.parse(raw) : null
    return v && typeof v === 'object' && !Array.isArray(v) ? v : {}
  } catch (e) { return {} }
}
function writeCollapsed(v) {
  try {
    const w = typeof window !== 'undefined' ? window : null
    if (w && w.localStorage) w.localStorage.setItem(COLLAPSE_KEY, JSON.stringify(v))
  } catch (e) { /* 持久化失败不影响渲染 */ }
}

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
  padding:12px 20px 24px;color:var(--kp-on-surface);font-size:14px;line-height:1.5;
}
.kp-root *{box-sizing:border-box}
.kp-inner{max-width:1280px;margin:0 auto}
.kp-head{margin-bottom:10px}
.kp-head-row{display:flex;align-items:baseline;flex-wrap:wrap;gap:12px}
.kp-title{margin:0;font-size:20px;font-weight:600;line-height:1.3;letter-spacing:.01em}
.kp-updated{font-size:12.5px;color:var(--kp-on-variant);font-variant-numeric:tabular-nums}
.kp-summary{display:flex;align-items:center;flex-wrap:wrap;gap:4px 8px;margin-top:6px;font-size:12.5px;color:var(--kp-on-variant);font-variant-numeric:tabular-nums}
.kp-sep{color:var(--kp-on-subtle)}
.kp-meta-tail{margin-left:4px;color:var(--kp-on-subtle)}
.kp-head-tools{margin-left:auto;display:flex;align-items:center;gap:8px}
.kp-mini-btn{display:inline-flex;align-items:center;min-height:24px;padding:0 10px;border:1px solid var(--kp-outline);border-radius:8px;background:transparent;color:var(--kp-on-variant);font-family:inherit;font-size:12px;cursor:pointer}
.kp-mini-btn:hover{color:var(--kp-on-surface);background:color-mix(in srgb,var(--kp-on-surface) 6%,transparent)}
.kp-collapse-btn{flex:none;display:inline-flex;align-items:center;justify-content:center;width:24px;height:24px;border:0;border-radius:6px;background:transparent;color:var(--kp-on-variant);font-family:inherit;font-size:12px;line-height:1;cursor:pointer;padding:0}
.kp-collapse-btn:hover{background:color-mix(in srgb,var(--kp-on-surface) 8%,transparent);color:var(--kp-on-surface)}
.kp-alerts{display:inline-flex;align-items:center;flex-wrap:wrap;gap:6px}
.kp-alert-pill{display:inline-flex;align-items:center;min-height:20px;padding:0 8px;border-radius:999px;font-size:12px;font-weight:500;line-height:20px}
.kp-alert-pill[data-tone="warn"]{color:var(--kp-warning);background:color-mix(in srgb,var(--kp-warning) 13%,transparent)}
.kp-alert-pill[data-tone="err"]{color:var(--kp-error);background:color-mix(in srgb,var(--kp-error) 13%,transparent)}
.kp-pool{margin-bottom:10px;border-radius:16px;background:var(--kp-surface-low);overflow:hidden}
.kp-pool-head{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:8px 16px;padding:8px 14px;background:color-mix(in srgb,var(--kp-on-surface) 4%,var(--kp-surface-low))}
.kp-pool-heading{display:flex;align-items:center;gap:6px;flex:1;min-width:0}
.kp-pool-title{min-width:0}
.kp-pool-name{margin:0;font-size:15px;font-weight:600;line-height:1.35}
.kp-pool-sub{margin-top:2px;font-size:12px;color:var(--kp-on-variant)}
.kp-pool-id{font-family:var(--kp-mono);font-size:11.5px;letter-spacing:.02em}
.kp-pool-meter{display:flex;align-items:center;flex:none;gap:8px}
.kp-meter-label{font-size:12px;color:var(--kp-on-subtle)}
.kp-meter-num{min-width:64px;text-align:right;font-size:13px;font-weight:600;font-variant-numeric:tabular-nums;white-space:nowrap}
.kp-members{display:flex;flex-direction:column}
.kp-member{display:grid;grid-template-columns:minmax(200px,310px) 104px 168px minmax(300px,1fr);align-items:start;column-gap:18px;row-gap:6px;padding:8px 16px}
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
.kp-usage-row{display:grid;grid-template-columns:164px minmax(56px,1fr) 46px 140px 88px;align-items:center;column-gap:10px;min-height:18px}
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
.kp-notice{grid-column:1 / -1;display:flex;align-items:flex-start;gap:8px;padding:5px 9px;border-radius:10px;font-size:12.5px;line-height:1.45;overflow-wrap:anywhere}
.kp-notice-text{display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:2;overflow:hidden;min-width:0}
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
.kp-overview{margin-bottom:10px;padding:9px 14px 10px;border-radius:16px;background:var(--kp-surface-low)}
.kp-ov-head{display:flex;align-items:baseline;flex-wrap:wrap;gap:4px 10px;margin-bottom:9px}
.kp-ov-title{font-size:13px;font-weight:600}
.kp-ov-note{font-size:11.5px;color:var(--kp-on-subtle)}
.kp-ov-kpis{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:6px}
.kp-kpi{min-width:0;padding:5px 9px;border-radius:10px;background:color-mix(in srgb,var(--kp-on-surface) 4%,transparent)}
.kp-kpi-label{font-size:11.5px;line-height:1.4;color:var(--kp-on-variant);white-space:nowrap}
.kp-kpi-value{margin-top:1px;font-size:15px;font-weight:600;line-height:1.3;font-variant-numeric:tabular-nums;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.kp-metrics{margin-top:6px;padding:6px 10px 7px;border-radius:10px;background:color-mix(in srgb,var(--kp-on-surface) 4%,transparent)}
.kp-metrics-head{display:flex;align-items:baseline;flex-wrap:wrap;gap:2px 10px;padding:0 2px 4px}
.kp-metrics-title{font-size:12.5px;font-weight:600}
.kp-metrics-note{font-size:11.5px;color:var(--kp-on-subtle)}
.kp-metrics-grid{display:grid;grid-template-columns:repeat(7,minmax(0,1fr));gap:6px}
.kp-metric{min-width:0}
.kp-metric-value{margin-top:1px;font-size:14px;font-weight:600;line-height:1.3;font-variant-numeric:tabular-nums;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.kp-metric-sub{margin-top:1px;font-size:11px;line-height:1.4;color:var(--kp-on-subtle);font-variant-numeric:tabular-nums;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
@container (max-width:900px){.kp-metrics-grid{grid-template-columns:repeat(4,minmax(0,1fr))}}
@container (max-width:520px){.kp-metrics-grid{grid-template-columns:repeat(2,minmax(0,1fr))}}
.kp-ov-quota{margin-top:9px;display:flex;flex-direction:column;gap:5px}
.kp-ov-quota-row{display:flex;align-items:flex-start;gap:8px;font-size:12px;line-height:1.5}
.kp-ov-quota-label{flex:none;width:112px;padding-top:2px;color:var(--kp-on-variant);white-space:nowrap}
.kp-ov-chips{display:flex;align-items:center;flex-wrap:wrap;gap:5px 6px;min-width:0}
.kp-chip{display:inline-flex;align-items:baseline;flex-wrap:wrap;gap:4px;min-height:22px;padding:2px 8px;border-radius:8px;background:color-mix(in srgb,var(--kp-on-surface) 5%,transparent);font-size:12px}
.kp-chip-name{font-weight:600}
.kp-chip-win{color:var(--kp-on-variant)}
.kp-chip-pct{font-weight:600;font-variant-numeric:tabular-nums;white-space:nowrap}
.kp-chip-pct[data-tone="warn"]{color:var(--kp-warning)}
.kp-chip-pct[data-tone="err"]{color:var(--kp-error)}
.kp-chip-amt{color:var(--kp-on-subtle);font-variant-numeric:tabular-nums}
.kp-ov-empty{font-size:12px;color:var(--kp-on-subtle);padding-top:2px}
.kp-chart-card{margin-top:6px;padding:6px 10px 4px;border-radius:10px;background:color-mix(in srgb,var(--kp-on-surface) 4%,transparent)}
.kp-chart-head{display:flex;align-items:baseline;flex-wrap:wrap;gap:2px 10px;padding:0 2px 2px}
.kp-chart-title{font-size:12.5px;font-weight:600}
.kp-chart-note{font-size:11.5px;color:var(--kp-on-subtle)}
.kp-chart-host{min-height:132px}
.kp-chart-svg{display:block;width:100%;height:132px}
.kp-chart-grid{stroke:color-mix(in srgb,var(--kp-outline) 55%,transparent);stroke-width:1}
.kp-chart-tick{fill:var(--kp-on-subtle);font-size:10.5px;font-variant-numeric:tabular-nums}
.kp-chart-line{fill:none;stroke:var(--kp-primary);stroke-width:2;stroke-linecap:round;stroke-linejoin:round}
.kp-chart-area{fill:var(--kp-primary);fill-opacity:.1;stroke:none}
.kp-chart-dot{fill:var(--kp-primary)}
.kp-chart-hit{fill:transparent}
.kp-chart-hit:hover{fill:color-mix(in srgb,var(--kp-primary) 28%,transparent)}
.kp-chart-empty{display:flex;align-items:center;justify-content:center;min-height:120px;font-size:12px;color:var(--kp-on-subtle)}
@container (max-width:640px){
  .kp-ov-kpis{grid-template-columns:repeat(2,minmax(0,1fr))}
  .kp-ov-quota-row{flex-direction:column;gap:2px}
  .kp-ov-quota-label{width:auto}
}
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

function fmtDateTime(v) {
  const d = toDate(v)
  if (!d) return '—'
  return d.toLocaleString('zh-CN', { hour12: false })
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

// ── 顶部「用量总览」用的格式化与聚合 ─────────────────────────────────────
const TOKEN_HOUR_MS = 3600000
const TOKEN_DAY_MS = 86400000

const TOKEN_BILLION = 1000000000

function trimZeros(s) {
  return s.indexOf('.') >= 0 ? s.replace(/0+$/, '').replace(/\.$/, '') : s
}

// 所有 token 用量统一按 B（十亿 tokens）显示；<0.001 B 时多留几位小数，避免小用量被舍入成 0 B。
function fmtTokens(n) {
  if (n == null || !isFinite(Number(n))) return '—'
  const count = Math.max(0, Number(n))
  if (count === 0) return '0 B'
  const v = count / TOKEN_BILLION
  if (v >= 100) return Math.round(v).toLocaleString('en-US') + ' B'
  if (v >= 0.001) return trimZeros(v.toFixed(3)) + ' B'
  if (v >= 0.000001) return trimZeros(v.toFixed(6)) + ' B'
  return trimZeros(v.toFixed(9)) + ' B'
}

// 悬停用精确值：保留到单个 token 精度（1e-9 B）。
function fmtTokensExact(n) {
  if (n == null || !isFinite(Number(n))) return '—'
  const count = Math.max(0, Number(n))
  if (count === 0) return '0 B'
  return trimZeros((count / TOKEN_BILLION).toFixed(9)) + ' B'
}

// 折线图纵轴上限取 1/2/2.5/5×10^n 的整档，避免把最大值精确顶到图顶。
function niceCeil(v) {
  if (!(v > 0) || !isFinite(v)) return 0
  const exp = Math.floor(Math.log10(v))
  const base = Math.pow(10, exp)
  const f = v / base
  const step = f <= 1 ? 1 : f <= 2 ? 2 : f <= 2.5 ? 2.5 : f <= 5 ? 5 : 10
  return step * base
}

function chartSeries(daily) {
  if (!Array.isArray(daily)) return []
  return daily.map((d) => {
    const raw = d && d.tokens
    const n = raw == null ? NaN : Number(raw)
    return { date: String((d && d.date) || ''), tokens: isFinite(n) && n >= 0 ? n : null }
  })
}

const CHART_H = 132

function windowRemainingPct(w) {
  if (!w) return null
  if (w.usedPct != null) {
    const n = Number(w.usedPct)
    if (isFinite(n)) return Math.max(0, Math.min(100, 100 - n))
  }
  if (w.remaining != null && w.limit != null) {
    const rem = Number(w.remaining), lim = Number(w.limit)
    if (isFinite(rem) && isFinite(lim) && lim > 0) return Math.max(0, Math.min(100, rem / lim * 100))
  }
  return null
}

function windowUsedPct(w) {
  if (w && w.usedPct != null) {
    const n = Number(w.usedPct)
    if (isFinite(n)) return Math.max(0, Math.min(100, n))
  }
  const rem = windowRemainingPct(w)
  return rem == null ? null : Math.max(0, 100 - rem)
}

// 窗口周期：按月窗口用「重置时刻往前一个月」，其余按固定 7 天 / 5 小时。
function windowPeriodOf(w) {
  const text = String((w && w.key) || '') + ' ' + String((w && w.label) || '')
  if (/month|本月|近一月|月用量/i.test(text)) return 'month'
  if (/week|本周|7\s*天|7d|一周/i.test(text)) return 7 * TOKEN_DAY_MS
  if (/rolling|5\s*小时|5h/i.test(text)) return 5 * TOKEN_HOUR_MS
  return null
}

// 按窗口已过时间比例线性外推周期末已用百分比（已过重置点 / 刚开始不足 2% 时不出数）。
function windowForecastPct(w, usedPct, now) {
  if (usedPct == null) return null
  const endD = toDate(w && w.resetsAt)
  const period = windowPeriodOf(w)
  if (!endD || period == null) return null
  const end = endD.getTime()
  let start
  if (period === 'month') { const d = new Date(end); d.setMonth(d.getMonth() - 1); start = d.getTime() }
  else start = end - period
  const span = end - start
  const at = now == null ? Date.now() : now
  if (!(span > 0) || at >= end) return null
  const frac = (at - start) / span
  if (!(frac > 0.02)) return null
  return Math.max(0, Math.round(usedPct / frac))
}

function poolDisplayName(p) {
  const s = String((p && p.label) == null ? '' : p.label).replace(/\s*[（(].*$/, '').trim()
  return s || String((p && p.id) || '')
}

// 每池取剩余百分比最低的窗口（最紧）显示剩余额度；预测优先该池的月度窗口，其次最长周期窗口。
function poolQuotaSummary(pools, now) {
  const tightest = []
  const forecasts = []
  for (const p of (Array.isArray(pools) ? pools : [])) {
    if (!p) continue
    const name = poolDisplayName(p)
    let best = null
    let fc = null
    for (const m of (Array.isArray(p.members) ? p.members : [])) {
      const u = m && m.usage
      if (!u || u.status !== 'ok') continue
      for (const w of (Array.isArray(u.windows) ? u.windows : [])) {
        const remPct = windowRemainingPct(w)
        if (remPct == null) continue
        const usedPct = windowUsedPct(w)
        if (!best || remPct < best.remPct) {
          best = { poolId: p.id, poolName: name, memberId: m.id, windowKey: w.key, windowLabel: w.label || w.key || '', remPct, usedPct, remaining: w.remaining, limit: w.limit, unit: w.unit, resetsAt: w.resetsAt }
        }
        const period = windowPeriodOf(w)
        if (period == null) continue
        const rank = period === 'month' ? 3 : period >= 7 * TOKEN_DAY_MS ? 2 : 1
        const cand = { rank, usedPct: usedPct == null ? 0 : usedPct, w, memberId: m.id, windowKey: w.key, windowLabel: w.label || w.key || '', resetsAt: w.resetsAt }
        if (!fc || cand.rank > fc.rank || (cand.rank === fc.rank && cand.usedPct > fc.usedPct)) fc = cand
      }
    }
    if (best) tightest.push(best)
    if (fc) {
      const forecastPct = windowForecastPct(fc.w, fc.usedPct, now)
      if (forecastPct != null) forecasts.push({ poolId: p.id, poolName: name, memberId: fc.memberId, windowKey: fc.windowKey, windowLabel: fc.windowLabel, usedPct: fc.usedPct, forecastPct, resetsAt: fc.resetsAt })
    }
  }
  return { tightest, forecasts }
}

function quotaChip(item, kind) {
  const forecast = kind === 'forecast'
  const pct = forecast ? item.forecastPct : item.remPct
  const tone = forecast ? (pct > 100 ? 'err' : pct >= 85 ? 'warn' : 'ok') : usageTone(pct)
  const resetD = toDate(item.resetsAt)
  const resetText = resetD ? '，重置 ' + resetD.toLocaleString('zh-CN') : ''
  const title = forecast
    ? item.poolName + ' · ' + item.memberId + ' · ' + item.windowLabel + '：当前已用 ' + Math.round(item.usedPct) + '%，按窗口已过时间外推到重置时预计消耗 ' + item.forecastPct + '%' + resetText
    : item.poolName + ' · ' + item.memberId + ' · ' + item.windowLabel + '：已用 ' + Math.round(item.usedPct) + '%，剩余 ' + Math.round(item.remPct) + '%' + resetText
  const kids = [
    h('span', { key: 'name', className: 'kp-chip-name' }, item.poolName),
    h('span', { key: 'win', className: 'kp-chip-win' }, item.windowLabel),
    h('span', { key: 'pct', className: 'kp-chip-pct', 'data-tone': tone }, (forecast ? '预计 ' : '剩余 ') + Math.round(pct) + '%'),
  ]
  if (!forecast && item.remaining != null && item.limit != null) {
    kids.push(h('span', { key: 'amt', className: 'kp-chip-amt' }, fmtAmount(item.remaining) + ' / ' + fmtAmount(item.limit) + (item.unit ? ' ' + item.unit : '')))
  }
  return h('span', { key: item.poolId + ':' + item.windowKey, className: 'kp-chip', title }, kids)
}

function fmtRate(v) {
  if (v == null || !isFinite(Number(v))) return '—'
  return trimZeros((Number(v) * 100).toFixed(1)) + '%'
}

function CallMetrics({ usage }) {
  const m = usage && usage.metrics && typeof usage.metrics === 'object' ? usage.metrics : null
  if (!m || !m.today) {
    return h('div', { className: 'kp-metrics' },
      h('div', { className: 'kp-metrics-head' }, h('span', { className: 'kp-metrics-title' }, '调用指标')),
      h('span', { className: 'kp-ov-empty' }, 'auto-router 未提供调用指标（需要更新 auto-router）'))
  }
  const hr = m.hour || {}, day = m.today || {}, mo = m.month || {}
  const token = (key, label, hint) => h('div', { key, className: 'kp-metric' },
    h('div', { className: 'kp-kpi-label' }, label),
    h('div', { className: 'kp-metric-value', title: label + '：' + hint }, fmtTokens(day[key])),
    h('div', { className: 'kp-metric-sub', title: '本小时 ' + fmtTokens(hr[key]) + ' · 本月 ' + fmtTokens(mo[key]) }, '本小时 ' + fmtTokens(hr[key]) + ' · 本月 ' + fmtTokens(mo[key])))
  const rate = (key, label, countKey, baseKey, baseLabel, hint) => h('div', { key, className: 'kp-metric' },
    h('div', { className: 'kp-kpi-label' }, label),
    h('div', { className: 'kp-metric-value', title: label + '：' + hint + '；本日 ' + (day[countKey] ?? 0) + ' / ' + (day[baseKey] ?? 0) + ' ' + baseLabel }, fmtRate(day[key])),
    h('div', { className: 'kp-metric-sub', title: '本小时 ' + fmtRate(hr[key]) + ' · 本月 ' + fmtRate(mo[key]) }, '本小时 ' + fmtRate(hr[key]) + ' · 本月 ' + fmtRate(mo[key])))
  return h('div', { className: 'kp-metrics' },
    h('div', { className: 'kp-metrics-head' },
      h('span', { className: 'kp-metrics-title' }, '调用指标'),
      h('span', { className: 'kp-metrics-note' }, '主值本日 · 下方本小时 / 本月')),
    h('div', { className: 'kp-metrics-grid' },
      token('inputTokens', '输入 token', '上游 usage 报告的输入 token（含缓存命中部分）'),
      token('outputTokens', '输出 token', '上游 usage 报告的输出 token'),
      rate('cacheHitRate', '缓存命中率', 'cacheReadTokens', 'inputTokens', '输入 token', '缓存命中 token / 输入 token'),
      rate('keySwitchRate', '换 key 转移率', 'keySwitches', 'requests', '请求', '至少换过一次 key 的请求 / 总请求'),
      rate('modelSwitchRate', '换模型转移率', 'modelSwitches', 'requests', '请求', '至少换过一次上游模型的请求 / 总请求'),
      rate('accessFailureRate', '访问失败率', 'failedRequests', 'requests', '请求', '最终失败的请求 / 总请求'),
      rate('upstreamFailureRate', '上游访问失败率', 'upstreamFailures', 'upstreamAttempts', '上游尝试', '失败的上游尝试 / 上游总尝试')))
}

function UsageOverview({ snap, pools, collapsed, onToggle }) {
  const usage = snap && snap.usageSummary && typeof snap.usageSummary === 'object' ? snap.usageSummary : null
  const quota = poolQuotaSummary(pools, Date.now())
  const kpis = [
    { key: 'hour', label: '本小时用量', value: usage ? usage.hour : null, hint: '当前整点起累计的输入+输出 token' },
    { key: 'prevHour', label: '上小时用量', value: usage ? usage.prevHour : null, hint: '上一个整点小时累计的输入+输出 token' },
    { key: 'today', label: '本日用量', value: usage ? usage.today : null, hint: '今日 00:00 起累计的输入+输出 token' },
    { key: 'todayForecast', label: '本日预计用量', value: usage ? usage.todayForecast : null, hint: '按今日已过时间线性外推：本日用量 × 24 小时 / 已过时间（统计起点晚于今日 0 点时从统计起点算）' },
    { key: 'yesterday', label: '昨日用量', value: usage ? usage.yesterday : null, hint: '昨日 00:00–24:00 累计的输入+输出 token' },
    { key: 'month', label: '本月用量', value: usage ? usage.month : null, hint: '本月 1 日 00:00 起累计的输入+输出 token' },
    { key: 'prevMonth', label: '上月用量', value: usage ? usage.prevMonth : null, hint: usage && usage.prevMonth == null ? '开始统计于 ' + fmtDateTime(usage.trackingSince) + '，未覆盖上个完整自然月' : '上个自然月 1 日–月末累计的输入+输出 token' },
    { key: 'monthForecast', label: '预计本月总用量', value: usage ? usage.monthForecast : null, hint: '按本月已过时间线性外推：本月用量 × 当月总时长 / 已过时间（统计起点晚于月初时从统计起点算）' },
  ]
  const head = h('div', { className: 'kp-ov-head' },
    h('button', {
      className: 'kp-collapse-btn', type: 'button',
      'aria-expanded': collapsed ? 'false' : 'true',
      'aria-label': collapsed ? '展开用量总览' : '收起用量总览',
      title: collapsed ? '展开用量总览' : '收起用量总览',
      onClick: onToggle,
    }, collapsed ? '▸' : '▾'),
    h('span', { className: 'kp-ov-title' }, '用量总览'),
    h('span', { className: 'kp-ov-note' }, usage
      ? '单位 B · 输入 + 输出' + (usage.trackingSince ? ' · 统计自 ' + fmtDateTime(usage.trackingSince) : '')
      : 'auto-router 未提供 usageSummary（需要更新 auto-router）'))
  if (collapsed) return h('section', { className: 'kp-overview', 'aria-label': '用量总览' }, head)
  return h('section', { className: 'kp-overview', 'aria-label': '用量总览' },
    head,
    h('div', { className: 'kp-ov-kpis' },
      kpis.map((k) => h('div', { key: k.key, className: 'kp-kpi' },
        h('div', { className: 'kp-kpi-label' }, k.label),
        h('div', { className: 'kp-kpi-value', title: k.value == null ? k.hint : fmtTokensExact(k.value) + ' — ' + k.hint }, fmtTokens(k.value))))),
    h(CallMetrics, { usage }),
    h(DailyUsageChart, { usage }),
    h('div', { className: 'kp-ov-quota' },
      h('div', { className: 'kp-ov-quota-row' },
        h('span', { className: 'kp-ov-quota-label' }, '剩余额度'),
        quota.tightest.length > 0
          ? h('div', { className: 'kp-ov-chips' }, quota.tightest.map((it) => quotaChip(it, 'tight')))
          : h('span', { className: 'kp-ov-empty' }, '暂无额度读数')),
      h('div', { className: 'kp-ov-quota-row' },
        h('span', { className: 'kp-ov-quota-label' }, '预计本月消耗额度'),
        quota.forecasts.length > 0
          ? h('div', { className: 'kp-ov-chips' }, quota.forecasts.map((it) => quotaChip(it, 'forecast')))
          : h('span', { className: 'kp-ov-empty' }, '暂无可外推的额度窗口'))))
}

function DailyUsageChart({ usage }) {
  const hostRef = useRef(null)
  const [width, setWidth] = useState(0)
  useEffect(() => {
    const el = hostRef.current
    if (!el) return undefined
    const read = () => {
      try {
        const w = Math.round(el.getBoundingClientRect().width)
        if (w > 0) setWidth(w)
      } catch (e) { /* 量不到宽度时用 viewBox 兜底宽度 */ }
    }
    read()
    if (typeof ResizeObserver === 'undefined') {
      if (typeof window !== 'undefined' && window.addEventListener) {
        window.addEventListener('resize', read)
        return () => window.removeEventListener('resize', read)
      }
      return undefined
    }
    const ro = new ResizeObserver(read)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  const series = chartSeries(usage && usage.daily)
  const hasUsageData = series.length > 0 && series.some((p) => p.tokens != null)
  const rawMax = hasUsageData ? Math.max(...series.map((p) => (p.tokens == null ? 0 : p.tokens))) : 0
  const hasValues = hasUsageData && rawMax > 0
  let body
  if (!usage) {
    body = h('div', { className: 'kp-chart-empty' }, 'auto-router 未提供 usageSummary（需要更新 auto-router）')
  } else if (!Array.isArray(usage.daily)) {
    body = h('div', { className: 'kp-chart-empty' }, 'auto-router 未提供每日用量（需要更新 auto-router）')
  } else if (!hasValues) {
    body = h('div', { className: 'kp-chart-empty' }, hasUsageData ? '近 30 天暂无用量' : '暂无每日用量数据')
  } else {
    const widthUsed = width > 0 ? width : 760
    const right = 12
    const top = 12
    const bottom = 24
    const yMax = niceCeil(rawMax)
    const tickValues = [0, yMax / 2, yMax]
    const tickLabels = tickValues.map((v) => fmtTokens(v))
    const maxTickChars = tickLabels.reduce((m, s) => Math.max(m, String(s).length), 0)
    const left = Math.min(140, Math.max(widthUsed < 420 ? 46 : 56, Math.ceil(maxTickChars * 6.4) + 14))
    const plotW = Math.max(40, widthUsed - left - right)
    const plotH = CHART_H - top - bottom
    const n = series.length
    const xAt = (i) => left + (n <= 1 ? plotW / 2 : (i / (n - 1)) * plotW)
    const yAt = (v) => top + (1 - Math.min(1, Math.max(0, v / yMax))) * plotH
    const baseline = top + plotH
    const points = series.map((p, i) => (p.tokens == null ? null : { i, x: xAt(i), y: yAt(p.tokens), tokens: p.tokens, date: p.date }))
    const segments = []
    let cur = []
    for (const pt of points) {
      if (pt) cur.push(pt)
      else if (cur.length > 0) { segments.push(cur); cur = [] }
    }
    if (cur.length > 0) segments.push(cur)
    const lineChildren = []
    const areaChildren = []
    segments.forEach((seg, si) => {
      const d = seg.map((pt, idx) => (idx === 0 ? 'M' : 'L') + pt.x.toFixed(1) + ' ' + pt.y.toFixed(1)).join(' ')
      lineChildren.push(h('path', { key: 'line-' + si, className: 'kp-chart-line', d }))
      if (seg.length > 1) {
        const area = 'M' + seg[0].x.toFixed(1) + ' ' + baseline.toFixed(1) + ' ' + seg.map((pt) => 'L' + pt.x.toFixed(1) + ' ' + pt.y.toFixed(1)).join(' ') + ' L' + seg[seg.length - 1].x.toFixed(1) + ' ' + baseline.toFixed(1) + ' Z'
        areaChildren.push(h('path', { key: 'area-' + si, className: 'kp-chart-area', d: area }))
      }
    })
    const ticks = tickValues.map((v, idx) => {
      const y = yAt(v)
      return h('g', { key: 'tick-' + idx },
        h('line', { x1: left, x2: left + plotW, y1: y, y2: y, className: 'kp-chart-grid' }),
        h('text', { x: left - 7, y: y + 3.5, textAnchor: 'end', className: 'kp-chart-tick' }, tickLabels[idx]))
    })
    const labelCount = widthUsed < 420 ? 3 : 5
    const labelIdx = []
    if (n > 0) {
      for (let j = 0; j < labelCount; j++) {
        const idx = Math.round((j * (n - 1)) / Math.max(1, labelCount - 1))
        if (!labelIdx.includes(idx)) labelIdx.push(idx)
      }
    }
    const xLabels = labelIdx.map((idx, j) => {
      const date = series[idx] && series[idx].date ? String(series[idx].date) : ''
      const label = date.length >= 10 ? date.slice(5, 10) : date
      const anchor = labelIdx.length === 1 ? 'middle' : j === 0 ? 'start' : j === labelIdx.length - 1 ? 'end' : 'middle'
      return h('text', { key: 'x-' + idx, x: xAt(idx), y: CHART_H - 6, textAnchor: anchor, className: 'kp-chart-tick' }, label)
    })
    const hitDots = points.filter(Boolean).map((pt) => h('circle', { key: 'hit-' + pt.i, cx: pt.x, cy: pt.y, r: 7, className: 'kp-chart-hit' },
      h('title', null, (pt.date || '') + '：' + fmtTokensExact(pt.tokens))))
    const visibleDots = []
    for (const seg of segments) if (seg.length === 1) visibleDots.push(seg[0])
    const lastPoint = points.filter(Boolean).slice(-1)[0]
    const dotEls = visibleDots.concat(lastPoint && !visibleDots.includes(lastPoint) ? [lastPoint] : []).map((pt) => h('circle', { key: 'dot-' + pt.i, cx: pt.x, cy: pt.y, r: 2.8, className: 'kp-chart-dot' }))
    body = h('svg', { className: 'kp-chart-svg', viewBox: '0 0 ' + widthUsed + ' ' + CHART_H, width: widthUsed, height: CHART_H, role: 'img', 'aria-label': '每日用量折线图（近 30 天）' },
      ticks, areaChildren, lineChildren, xLabels, hitDots, dotEls)
  }
  return h('section', { className: 'kp-chart-card', 'aria-label': '每日用量曲线' },
    h('div', { className: 'kp-chart-head' },
      h('span', { className: 'kp-chart-title' }, '每日用量曲线'),
      h('span', { className: 'kp-chart-note' }, '近 30 天 · 单位 B（输入 + 输出）')),
    h('div', { className: 'kp-chart-host', ref: hostRef }, body))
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
      h('span', { className: 'kp-notice-text', title: n.text }, n.text))))
}

function PoolCard({ p, collapsed, onToggle }) {
  const members = Array.isArray(p.members) ? p.members : []
  const totalServed = members.reduce((sum, m) => sum + (m.usageOnly ? 0 : (m.served || 0)), 0)
  const subParts = [
    h('span', { key: 'id', className: 'kp-pool-id' }, p.id),
    members.length + ' 个账号'
  ]
  if (!p.usageOnly && totalServed > 0) subParts.push('已转发 ' + totalServed)
  return h('section', { className: 'kp-pool' },
    h('div', { className: 'kp-pool-head' },
      h('div', { className: 'kp-pool-heading' },
        h('button', {
          className: 'kp-collapse-btn', type: 'button',
          'aria-expanded': collapsed ? 'false' : 'true',
          'aria-label': (collapsed ? '展开 ' : '收起 ') + (p.label || p.id) + ' 成员',
          title: collapsed ? '展开成员' : '收起成员',
          onClick: onToggle,
        }, collapsed ? '▸' : '▾'),
        h('div', { className: 'kp-pool-title' },
          h('h2', { className: 'kp-pool-name' }, p.label),
          h('div', { className: 'kp-pool-sub' }, subParts.flatMap((x, i) => i === 0 ? [x] : [h('span', { key: 'sep' + i, className: 'kp-sep' }, ' · '), x])))),
      p.usageOnly
        ? h('span', { className: 'kp-pill', 'data-tone': 'mute' }, '只读额度')
        : h('div', { className: 'kp-pool-meter' },
            h('span', { className: 'kp-meter-label' }, '并发'),
            h(Bar, { value: p.inflight, max: p.maxConcurrent || 1, wide: true, tone: p.maxConcurrent != null && p.inflight >= p.maxConcurrent ? 'err' : 'active' }),
            h('span', { className: 'kp-meter-num' }, p.inflight + ' / ' + (p.maxConcurrent == null ? '∞' : p.maxConcurrent)))),
    collapsed ? null : h('div', { className: 'kp-members' }, members.map(memberRow)))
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
  const [collapsed, setCollapsed] = useState(readCollapsed)

  const toggleCollapsed = (key) => {
    setCollapsed((prev) => {
      const next = Object.assign({}, prev)
      if (next[key]) delete next[key]
      else next[key] = true
      writeCollapsed(next)
      return next
    })
  }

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
  const poolIds = pools.map((p) => p.id)
  const allCollapsed = poolIds.length > 0 && poolIds.every((id) => collapsed[id])
  const toggleAllPools = () => {
    setCollapsed((prev) => {
      const next = Object.assign({}, prev)
      const collapseAll = !(poolIds.length > 0 && poolIds.every((id) => next[id]))
      for (const id of poolIds) {
        if (collapseAll) next[id] = true
        else delete next[id]
      }
      writeCollapsed(next)
      return next
    })
  }
  const usageAt = snap
    ? pools.flatMap((p) => (Array.isArray(p.members) ? p.members : [])).map((m) => m.usage && m.usage.at).filter(Boolean).sort((a, b) => a - b).pop()
    : null

  return h('div', { className: 'kp-root' },
    h('div', { className: 'kp-inner' },
      h('header', { className: 'kp-head' },
        h('div', { className: 'kp-head-row' },
          h('h1', { className: 'kp-title' }, 'API 池'),
          h('span', { className: 'kp-updated' }, snap ? '更新于 ' + fmtTime(snap.at) : (err !== null ? '未连接' : '等待 auto-router…')),
          pools.length > 0 && h('span', { className: 'kp-head-tools' },
            h('button', { className: 'kp-mini-btn', type: 'button', onClick: toggleAllPools }, allCollapsed ? '全部展开' : '全部收起'))),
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
      snap && h(UsageOverview, { snap, pools, collapsed: !!collapsed[OVERVIEW_KEY], onToggle: () => toggleCollapsed(OVERVIEW_KEY) }),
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
      snap && pools.map((p) => h(PoolCard, { key: p.id, p, collapsed: !!collapsed[p.id], onToggle: () => toggleCollapsed(p.id) }))))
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

module.exports = { inject: ['slots'], apply, __test: { fmtTokens, fmtTokensExact, fmtRate, poolQuotaSummary, windowForecastPct, windowRemainingPct, niceCeil, chartSeries, UsageOverview, DailyUsageChart } }
return module.exports; } });
