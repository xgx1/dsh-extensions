/* dsh-auto-evolution — 浏览器半边：自动化观察台面板（手写 CJS，走 shell 的 __ModuleLoader__ 契约）。 */
window.__ModuleLoader__.load({ id: 'dsh-auto-evolution', factory: (require) => {
var module = { exports: {} }; var exports = module.exports;

const React = require('react')
const h = React.createElement
const { useState, useEffect, useCallback, useRef } = React

const PANEL_ID = 'auto-observatory'
const PANEL_ORDER = 17
const POLL_MS = 10000
const PORT = (typeof window !== 'undefined' && Number.isInteger(window.__DSH_AUTO_EVOLUTION_PORT__)) ? window.__DSH_AUTO_EVOLUTION_PORT__ : 10030
function statusHost() {
  try {
    const host = window.location && window.location.hostname
    if (host) return host
  } catch (e) { /* 取不到 location 时回环兜底 */ }
  return '127.0.0.1'
}
const BASE = 'http://' + statusHost() + ':' + PORT
const STATUS_LABEL = { idle: '空闲', running: '运行中', completed: '已完成', interrupted: '已中断', failed: '失败', done: '完成', skipped: '跳过', queued: '排队中', ok: '正常', warn: '注意' }
const KIND_LABEL = { skill: '新技能', staged: '待审技能', archive: '记忆归档', toolchain: 'pstool 工具提案', 'dsh-bug': 'DSH/工具链 bug', issue: '其他问题' }
const KIND_TONE = { staged: 'warn', skill: 'ok', archive: 'mute', toolchain: 'pri', 'dsh-bug': 'err', issue: 'warn' }
const GROUP_ORDER = ['staged', 'skill', 'toolchain', 'dsh-bug', 'issue', 'archive']
const TRIGGER_LABEL = { timer: '定时', manual: '手动', 'manual-force': '手动强制' }
const SCOPE_LABEL = { generic: '通用', project: '项目' }
const GROUP_PREVIEW = 8
const STYLE_ATTR = 'data-dsh-auto-evolution-style'
const CODE_TICK = String.fromCharCode(96)
let styleMounts = 0

const CLIENT_CSS = [
  '.ao-root{--ao-mono:ui-monospace,SFMono-Regular,Menlo,Consolas,"Liberation Mono",monospace;--ao-surface:var(--md-sys-color-surface,light-dark(#fef7ff,#151218));--ao-low:var(--md-sys-color-surface-container-low,light-dark(#f9f1fa,#1d1a21));--ao-high:var(--md-sys-color-surface-container-high,light-dark(#ede6ef,#2c292f));--ao-on:var(--md-sys-color-on-surface,light-dark(#1d1a21,#e8e0e9));--ao-onvar:var(--md-sys-color-on-surface-variant,light-dark(#4a4451,#ccc3d3));--ao-subtle:var(--md-sys-color-on-surface-subtle,light-dark(#62596b,#b1a8b7));--ao-outline:var(--md-sys-color-outline-variant,light-dark(#ccc3d3,#4a4451));--ao-primary:var(--md-sys-color-primary,light-dark(#714aaa,#d7baff));--ao-success:var(--md-sys-color-success,light-dark(#006e2b,#31e368));--ao-warn:var(--md-sys-color-warning,light-dark(#87520d,#ffb86c));--ao-err:var(--md-sys-color-error,light-dark(#b71f29,#ffb3ae));container-type:inline-size;box-sizing:border-box;height:100%;overflow-y:auto;padding:22px 26px 36px;color:var(--ao-on);font-size:14px;line-height:1.5}',
  '.ao-root *{box-sizing:border-box}',
  '.ao-inner{max-width:1280px;margin:0 auto}',
  '.ao-head{display:flex;align-items:flex-start;justify-content:space-between;flex-wrap:wrap;gap:10px 16px;margin-bottom:12px}',
  '.ao-head-main{min-width:0}',
  '.ao-title-row{display:flex;align-items:baseline;flex-wrap:wrap;gap:6px 12px}',
  '.ao-title{margin:0;font-size:20px;font-weight:600;line-height:1.3;letter-spacing:.01em}',
  '.ao-updated{font-size:12.5px;color:var(--ao-onvar);font-variant-numeric:tabular-nums}',
  '.ao-sub{margin-top:3px;font-size:12.5px;color:var(--ao-subtle);display:flex;align-items:center;flex-wrap:wrap;gap:4px 8px}',
  '.ao-sep{color:var(--ao-subtle)}',
  '.ao-head-actions{display:flex;align-items:center;gap:8px;flex-wrap:wrap}',
  '.ao-btn{display:inline-flex;align-items:center;justify-content:center;min-height:30px;padding:0 12px;border:1px solid color-mix(in srgb,var(--ao-outline) 70%,transparent);border-radius:999px;background:var(--ao-low);color:var(--ao-on);font-size:12.5px;font-weight:500;cursor:pointer;font-family:inherit;white-space:nowrap}',
  '.ao-btn:hover{background:var(--ao-high)}',
  '.ao-btn:disabled{cursor:default;color:var(--ao-subtle)}',
  '.ao-btn-sm{min-height:24px;padding:0 9px;font-size:11.5px}',
  '.ao-btn[data-tone=pri]{color:var(--ao-primary);border-color:color-mix(in srgb,var(--ao-primary) 45%,transparent);background:color-mix(in srgb,var(--ao-primary) 10%,transparent)}',
  '.ao-btn[aria-pressed=true]{color:var(--ao-primary);border-color:color-mix(in srgb,var(--ao-primary) 50%,transparent);background:color-mix(in srgb,var(--ao-primary) 12%,transparent)}',
  '.ao-badge{display:inline-flex;align-items:center;min-height:22px;padding:1px 9px;border-radius:999px;font-size:12px;font-weight:500;line-height:18px;white-space:nowrap;color:var(--ao-onvar);background:color-mix(in srgb,var(--ao-on) 7%,transparent)}',
  '.ao-badge[data-tone=ok]{color:var(--ao-success);background:color-mix(in srgb,var(--ao-success) 13%,transparent)}',
  '.ao-badge[data-tone=warn]{color:var(--ao-warn);background:color-mix(in srgb,var(--ao-warn) 13%,transparent)}',
  '.ao-badge[data-tone=err]{color:var(--ao-err);background:color-mix(in srgb,var(--ao-err) 13%,transparent)}',
  '.ao-badge[data-tone=pri]{color:var(--ao-primary);background:color-mix(in srgb,var(--ao-primary) 13%,transparent)}',
  '.ao-badge[data-tone=mute]{color:var(--ao-onvar);background:color-mix(in srgb,var(--ao-on) 7%,transparent)}',
  '.ao-tag{flex:none;display:inline-flex;align-items:center;min-height:20px;padding:0 7px;border-radius:6px;font-size:11.5px;font-weight:500;color:var(--ao-onvar);background:color-mix(in srgb,var(--ao-on) 8%,transparent);white-space:nowrap}',
  '.ao-tag[data-line=memory]{color:var(--ao-primary);background:color-mix(in srgb,var(--ao-primary) 13%,transparent)}',
  '.ao-tag[data-line=drawing]{color:var(--ao-success);background:color-mix(in srgb,var(--ao-success) 13%,transparent)}',
  '.ao-tag[data-kind=staged]{color:var(--ao-warn);background:color-mix(in srgb,var(--ao-warn) 15%,transparent)}',
  '.ao-tag[data-kind=skill]{color:var(--ao-success);background:color-mix(in srgb,var(--ao-success) 15%,transparent)}',
  '.ao-tag[data-kind=toolchain]{color:var(--ao-primary);background:color-mix(in srgb,var(--ao-primary) 13%,transparent)}',
  '.ao-tag[data-kind=dsh-bug]{color:var(--ao-err);background:color-mix(in srgb,var(--ao-err) 15%,transparent)}',
  '.ao-tag[data-kind=issue]{color:var(--ao-warn);background:color-mix(in srgb,var(--ao-warn) 13%,transparent)}',
  '.ao-tag[data-scope=project]{color:var(--ao-primary);background:color-mix(in srgb,var(--ao-primary) 12%,transparent)}',
  '.ao-tag[data-scope=generic]{color:var(--ao-onvar);background:color-mix(in srgb,var(--ao-on) 8%,transparent)}',
  '.ao-banner{display:flex;align-items:center;flex-wrap:wrap;gap:8px;margin-bottom:12px;padding:9px 12px;border-radius:12px;font-size:12.5px;background:color-mix(in srgb,var(--ao-warn) 12%,transparent);color:var(--ao-warn)}',
  '.ao-banner b{font-weight:600}',
  '.ao-state{display:flex;flex-direction:column;align-items:flex-start;gap:8px;padding:18px 20px;border-radius:16px;background:var(--ao-low);font-size:13px;margin-top:10px}',
  '.ao-state[data-tone=err]{background:color-mix(in srgb,var(--ao-err) 10%,var(--ao-low))}',
  '.ao-state-title{font-size:15px;font-weight:600}',
  '.ao-state-hint{font-size:12px;color:var(--ao-onvar)}',
  '.ao-code{font-family:var(--ao-mono);font-size:12px}',
  '.ao-overview{display:flex;flex-direction:column;gap:10px;margin-bottom:16px}',
  '.ao-status{display:flex;align-items:center;flex-wrap:wrap;gap:6px 10px;font-size:12.5px;color:var(--ao-onvar)}',
  '.ao-run-meta{font-size:12.5px;color:var(--ao-onvar);font-variant-numeric:tabular-nums;overflow-wrap:anywhere}',
  '.ao-kpis{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:10px}',
  '.ao-kpi{display:flex;flex-direction:column;gap:2px;min-width:0;padding:12px 14px;border-radius:14px;background:var(--ao-low);border:1px solid color-mix(in srgb,var(--ao-outline) 45%,transparent)}',
  '.ao-kpi-label{font-size:12px;font-weight:500;color:var(--ao-onvar)}',
  '.ao-kpi-value{font-size:22px;font-weight:600;line-height:1.25;font-variant-numeric:tabular-nums}',
  '.ao-kpi-unit{margin-left:4px;font-size:12px;font-weight:500;color:var(--ao-subtle)}',
  '.ao-kpi-sub{margin-top:3px;font-size:11.5px;color:var(--ao-subtle);line-height:1.45;overflow-wrap:anywhere}',
  '.ao-kpi-actions{margin-top:6px}',
  '.ao-sec{margin-top:16px;padding:14px 16px;border-radius:16px;background:var(--ao-low);border:1px solid color-mix(in srgb,var(--ao-outline) 42%,transparent)}',
  '.ao-sec-title{margin:0 0 10px;font-size:15px;font-weight:600;display:flex;align-items:center;gap:8px;flex-wrap:wrap}',
  '.ao-sec-count{font-size:12px;font-weight:500;color:var(--ao-subtle)}',
  '.ao-sec-action{margin-left:auto}',
  '.ao-lines{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px}',
  '.ao-line{min-width:0;padding:10px 12px;border-radius:12px;background:color-mix(in srgb,var(--ao-on) 3%,transparent)}',
  '.ao-line-head{display:flex;align-items:center;gap:8px;flex-wrap:wrap;font-size:13px;font-weight:600}',
  '.ao-line-msg{margin-top:4px;font-size:12px;color:var(--ao-onvar);overflow-wrap:anywhere}',
  '.ao-line-facts{display:flex;flex-wrap:wrap;gap:4px 12px;margin-top:8px;font-size:11.5px;color:var(--ao-onvar)}',
  '.ao-fact b{color:var(--ao-on);font-weight:600;font-variant-numeric:tabular-nums}',
  '.ao-toolbar{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:8px;margin-bottom:10px}',
  '.ao-filters{display:flex;align-items:center;flex-wrap:wrap;gap:6px}',
  '.ao-filter{display:inline-flex;align-items:center;gap:5px;min-height:26px;padding:0 10px;border-radius:999px;border:1px solid color-mix(in srgb,var(--ao-outline) 60%,transparent);background:transparent;color:var(--ao-onvar);font-size:12px;font-weight:500;cursor:pointer;font-family:inherit;white-space:nowrap}',
  '.ao-filter:hover{background:color-mix(in srgb,var(--ao-on) 5%,transparent)}',
  '.ao-filter[aria-pressed=true]{color:var(--ao-primary);border-color:color-mix(in srgb,var(--ao-primary) 50%,transparent);background:color-mix(in srgb,var(--ao-primary) 10%,transparent)}',
  '.ao-filter-n{font-size:11px;color:var(--ao-subtle);font-variant-numeric:tabular-nums}',
  '.ao-filter[aria-pressed=true] .ao-filter-n{color:var(--ao-primary)}',
  '.ao-search{flex:0 1 240px;min-width:160px;min-height:28px;padding:0 11px;border-radius:999px;border:1px solid color-mix(in srgb,var(--ao-outline) 60%,transparent);background:var(--ao-surface);color:var(--ao-on);font-size:12.5px;font-family:inherit}',
  '.ao-group{margin-top:10px;border-radius:12px;border:1px solid color-mix(in srgb,var(--ao-outline) 38%,transparent);background:color-mix(in srgb,var(--ao-on) 2%,transparent);overflow:hidden}',
  '.ao-group:first-of-type{margin-top:0}',
  '.ao-group-head{display:flex;align-items:center;flex-wrap:wrap;gap:6px 8px;padding:9px 12px;background:color-mix(in srgb,var(--ao-on) 3%,transparent)}',
  '.ao-group-count{font-size:12px;font-weight:500;color:var(--ao-onvar);font-variant-numeric:tabular-nums}',
  '.ao-group-meta{font-size:12px;color:var(--ao-subtle);font-variant-numeric:tabular-nums}',
  '.ao-group-hint{padding:8px 12px 2px;font-size:12px;color:var(--ao-onvar);line-height:1.55}',
  '.ao-group-foot{padding:7px 12px 8px;border-top:1px solid color-mix(in srgb,var(--ao-outline) 30%,transparent)}',
  '.ao-out-list{display:flex;flex-direction:column}',
  '.ao-out{border-top:1px solid color-mix(in srgb,var(--ao-outline) 30%,transparent)}',
  '.ao-out>summary{display:grid;grid-template-columns:12px minmax(0,1fr) auto;align-items:center;column-gap:6px;padding:7px 12px;cursor:pointer;list-style:none}',
  '.ao-out>summary::-webkit-details-marker{display:none}',
  ".ao-out>summary::before{content:'▸';font-size:10px;color:var(--ao-subtle);line-height:1}",
  ".ao-out[open]>summary::before{content:'▾'}",
  '.ao-out[open]>summary{background:color-mix(in srgb,var(--ao-on) 4%,transparent)}',
  '.ao-out>summary:hover{background:color-mix(in srgb,var(--ao-on) 4%,transparent)}',
  '.ao-out-main{display:flex;flex-direction:column;gap:1px;min-width:0}',
  '.ao-out-name{font-size:12.5px;font-weight:500;color:var(--ao-on);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
  '.ao-out-desc{font-size:11.5px;color:var(--ao-onvar);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
  '.ao-out-side{display:flex;align-items:center;justify-content:flex-end;flex-wrap:wrap;gap:5px}',
  '.ao-out-body{display:flex;flex-direction:column;gap:5px;padding:4px 12px 10px 30px}',
  '.ao-field{display:grid;grid-template-columns:44px minmax(0,1fr);gap:8px;align-items:baseline;font-size:12px}',
  '.ao-field-label{font-size:11.5px;color:var(--ao-subtle)}',
  '.ao-field-value{color:var(--ao-onvar);line-height:1.5;overflow-wrap:anywhere}',
  '.ao-mono{font-family:var(--ao-mono);font-size:11.5px}',
  '.ao-actions{display:flex;flex-wrap:wrap;gap:6px;margin-top:2px}',
  '.ao-q{display:inline-flex;align-items:center;min-height:20px;padding:0 7px;border-radius:999px;font-size:11px;font-weight:600;font-variant-numeric:tabular-nums;white-space:nowrap}',
  '.ao-q[data-tone=ok]{color:var(--ao-success);background:color-mix(in srgb,var(--ao-success) 13%,transparent)}',
  '.ao-q[data-tone=pri]{color:var(--ao-primary);background:color-mix(in srgb,var(--ao-primary) 13%,transparent)}',
  '.ao-q[data-tone=warn]{color:var(--ao-warn);background:color-mix(in srgb,var(--ao-warn) 14%,transparent)}',
  '.ao-tasks{margin-top:12px}',
  '.ao-subhead{display:flex;align-items:center;gap:8px;margin-bottom:6px;font-size:12.5px;font-weight:600}',
  '.ao-task{display:flex;align-items:center;flex-wrap:wrap;gap:6px 8px;padding:5px 0;border-top:1px dashed color-mix(in srgb,var(--ao-outline) 35%,transparent);font-size:12px}',
  '.ao-task:first-child{border-top:none}',
  '.ao-task-title{font-weight:500;color:var(--ao-on);overflow-wrap:anywhere}',
  '.ao-task-detail{color:var(--ao-subtle);overflow-wrap:anywhere}',
  '.ao-empty{font-size:12.5px;color:var(--ao-subtle)}',
  '.ao-dates{display:flex;gap:6px;flex-wrap:wrap;margin-bottom:8px}',
  '.ao-report-title{margin:2px 0 6px;font-size:14px;font-weight:600}',
  '.ao-report-sec{margin-top:8px;border-radius:12px;background:var(--ao-surface);border:1px solid color-mix(in srgb,var(--ao-outline) 35%,transparent);overflow:hidden}',
  '.ao-report-sec>summary{display:flex;align-items:center;gap:8px;padding:8px 12px;list-style:none;cursor:pointer;font-size:13px;font-weight:600;background:color-mix(in srgb,var(--ao-on) 3%,transparent)}',
  '.ao-report-sec>summary::-webkit-details-marker{display:none}',
  ".ao-report-sec>summary::before{content:'▸';font-size:10px;color:var(--ao-subtle);line-height:1}",
  ".ao-report-sec[open]>summary::before{content:'▾'}",
  '.ao-report-count{margin-left:auto;font-size:11.5px;font-weight:500;color:var(--ao-subtle);font-variant-numeric:tabular-nums}',
  '.ao-report-body{padding:4px 14px 10px;font-size:12.5px;color:var(--ao-onvar);line-height:1.65}',
  '.ao-report-body p{margin:6px 0}',
  '.ao-report-body ul{margin:6px 0;padding-left:18px;display:flex;flex-direction:column;gap:3px}',
  '.ao-report-body li{overflow-wrap:anywhere}',
  '.ao-report-body strong{color:var(--ao-on);font-weight:600}',
  '.ao-inline-code{font-family:var(--ao-mono);font-size:11.5px;padding:0 4px;border-radius:4px;background:color-mix(in srgb,var(--ao-on) 7%,transparent);color:var(--ao-onvar);overflow-wrap:anywhere}',
  '.ao-raw{margin:8px 0 0;padding:12px 14px;border-radius:12px;background:var(--ao-surface);border:1px solid color-mix(in srgb,var(--ao-outline) 35%,transparent);font-family:var(--ao-mono);font-size:12px;line-height:1.6;white-space:pre-wrap;overflow-wrap:anywhere;max-height:520px;overflow:auto}',
  '.ao-ref{margin-top:10px;padding:0;overflow:hidden}',
  '.ao-ref>summary{display:flex;align-items:center;gap:8px;padding:12px 16px;list-style:none;cursor:pointer;font-size:14px;font-weight:600}',
  '.ao-ref>summary::-webkit-details-marker{display:none}',
  ".ao-ref>summary::before{content:'▸';font-size:10px;color:var(--ao-subtle);line-height:1}",
  ".ao-ref[open]>summary::before{content:'▾'}",
  '.ao-ref-body{padding:0 16px 14px}',
  '.ao-feats{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px}',
  '.ao-feat{padding:10px 12px;border-radius:12px;background:color-mix(in srgb,var(--ao-on) 3%,transparent)}',
  '.ao-feat h3{margin:0 0 6px;font-size:13px;font-weight:600}',
  '.ao-feat ul{margin:0;padding-left:18px;font-size:12.5px;color:var(--ao-onvar);line-height:1.6}',
  '.ao-ps2{display:flex;gap:6px;flex-wrap:wrap}',
  '.ao-phases{display:grid;grid-template-columns:repeat(5,minmax(0,1fr));gap:8px}',
  '.ao-phase{padding:10px 11px;border-radius:12px;background:var(--ao-surface);border:1px solid color-mix(in srgb,var(--ao-outline) 35%,transparent);display:flex;flex-direction:column;gap:4px}',
  '.ao-phase-head{display:flex;align-items:center;justify-content:space-between;gap:6px;font-size:12px;font-weight:600}',
  '.ao-phase-sub{font-size:11px;color:var(--ao-subtle);line-height:1.45;overflow-wrap:anywhere}',
  '.ao-approve-list{display:flex;flex-direction:column;gap:10px}',
  '.ao-approve-card{padding:12px 14px;border-radius:14px;background:var(--ao-surface);border:1px solid color-mix(in srgb,var(--ao-outline) 40%,transparent);display:flex;flex-direction:column;gap:8px}',
  '.ao-approve-head{display:flex;align-items:center;gap:8px;flex-wrap:wrap}',
  '.ao-approve-controls{display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding-top:4px}',
  '.ao-select{height:30px;padding:0 8px;border-radius:8px;border:1px solid color-mix(in srgb,var(--ao-outline) 50%,transparent);background:var(--ao-card);color:var(--ao-on);font-size:12px}',
  '.ao-preview{margin:4px 0 0;padding:8px 10px;border-radius:8px;background:color-mix(in srgb,var(--ao-on) 4%,transparent);font-family:var(--ao-mono);font-size:11.5px;white-space:pre-wrap;max-height:180px;overflow:auto;color:var(--ao-onvar)}',
  '.ao-engines{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px}',
  '.ao-engine{padding:10px 12px;border-radius:12px;background:var(--ao-surface);border:1px solid color-mix(in srgb,var(--ao-outline) 35%,transparent);display:flex;flex-direction:column;gap:5px}',
  '.ao-engine-head{display:flex;align-items:center;justify-content:space-between;gap:8px}',
  '.ao-engine-facts{display:flex;flex-direction:column;gap:3px;font-size:11.5px;color:var(--ao-onvar)}',
  '.ao-engine-fact{display:flex;gap:6px;line-height:1.45;overflow-wrap:anywhere}',
  '.ao-engine-fact b{flex:0 0 auto;color:var(--ao-subtle);font-weight:600}',
  '.ao-foot{margin-top:14px;font-size:11.5px;color:var(--ao-subtle);overflow-wrap:anywhere}',
  '@container (max-width:960px){.ao-kpis{grid-template-columns:repeat(2,minmax(0,1fr))}.ao-phases{grid-template-columns:repeat(2,minmax(0,1fr))}.ao-engines{grid-template-columns:1fr}.ao-lines{grid-template-columns:1fr}.ao-feats{grid-template-columns:1fr}}',
  '@container (max-width:720px){.ao-root{padding:18px 16px 30px}.ao-out-body{padding-left:18px}}',
  '@container (max-width:640px){.ao-out-desc{display:none}.ao-out-body{padding-left:14px}}',
  '@container (max-width:520px){.ao-root{padding:16px 12px 28px}.ao-kpis{grid-template-columns:minmax(0,1fr)}.ao-sec{padding:12px 12px}.ao-search{flex:1 1 100%}}',
].join('\n')

function installStyles() {
  if (typeof document === 'undefined' || !document.head) return () => {}
  styleMounts += 1
  let el = document.head.querySelector('style[' + STYLE_ATTR + ']')
  if (!el) { el = document.createElement('style'); el.setAttribute(STYLE_ATTR, ''); document.head.appendChild(el) }
  el.textContent = CLIENT_CSS
  let released = false
  return () => { if (released) return; released = true; styleMounts = Math.max(0, styleMounts - 1); if (styleMounts === 0) { const cur = document.head.querySelector('style[' + STYLE_ATTR + ']'); if (cur) cur.remove() } }
}

function fmtTime(at) {
  if (at == null || at === '') return '—'
  try { const d = new Date(at); if (isNaN(d.getTime())) return String(at); return d.toLocaleTimeString('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' }) } catch (e) { return String(at) }
}
function fmtDateTime(at) {
  if (at == null || at === '') return '—'
  try {
    const d = new Date(at)
    if (isNaN(d.getTime())) return String(at)
    const p = (n) => String(n).padStart(2, '0')
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes())
  } catch (e) { return String(at) }
}
function fmtDuration(start, end) {
  if (!start || !end) return '—'
  const s = new Date(start).getTime()
  const e = new Date(end).getTime()
  if (!isFinite(s) || !isFinite(e) || e < s) return '—'
  const sec = Math.round((e - s) / 1000)
  if (sec < 60) return sec + ' 秒'
  const min = Math.floor(sec / 60)
  if (min < 60) return min + ' 分 ' + (sec % 60) + ' 秒'
  return Math.floor(min / 60) + ' 小时 ' + (min % 60) + ' 分'
}
function statusText(s) { return STATUS_LABEL[s] || String(s || '未知') }
function statusTone(s) {
  if (s === 'completed' || s === 'done' || s === 'ok') return 'ok'
  if (s === 'failed' || s === 'interrupted') return 'err'
  if (s === 'running' || s === 'queued') return 'pri'
  if (s === 'idle' || s === 'skipped' || !s) return 'mute'
  return 'warn'
}
function qualityTone(q) {
  if (q == null) return 'mute'
  if (q >= 90) return 'ok'
  if (q >= 75) return 'pri'
  return 'warn'
}

function Badge(props) {
  return h('span', { className: 'ao-badge', 'data-tone': props.tone || undefined, title: props.title || undefined }, props.children)
}

function splitLegacySkillDetail(detail) {
  const text = String(detail || '')
  const out = { scope: null, projectPath: null, source: null }
  if (text.indexOf('项目技能') === 0) {
    out.scope = 'project'
    const m = /^项目技能(?:\s*·\s*([^←]+?))?\s*←\s*(.*)$/.exec(text)
    if (m) { out.projectPath = (m[1] || '').trim() || null; out.source = (m[2] || '').trim() || null }
  } else if (text.indexOf('个人技能') === 0) {
    out.scope = 'generic'
    const m = /^个人技能\s*←\s*(.*)$/.exec(text)
    if (m) out.source = (m[1] || '').trim() || null
  } else if (text.indexOf('待审/限额') === 0) {
    const m = /←\s*(.*)$/.exec(text)
    if (m) out.source = (m[1] || '').trim() || null
  }
  return out
}

function normalizeOutput(o, index) {
  const raw = o && typeof o === 'object' ? o : {}
  const kind = String(raw.kind || 'other')
  const isSkill = kind === 'staged' || kind === 'skill'
  const legacy = isSkill ? splitLegacySkillDetail(raw.detail) : { scope: null, projectPath: null, source: null }
  let scope = null
  if (raw.scope === 'project') scope = 'project'
  else if (raw.scope === 'generic' || raw.scope === 'personal') scope = 'generic'
  else if (legacy.scope) scope = legacy.scope
  const qualityNum = raw.quality === null || raw.quality === undefined || raw.quality === '' ? null : Number(raw.quality)
  const title = String(raw.title || raw.name || '未命名')
  let path = raw.path || null
  let description = ''
  if (isSkill) description = String(raw.description || '')
  else if (kind === 'archive') { if (!path) path = raw.detail || null }
  else description = String(raw.detail || '')
  return {
    key: kind + ':' + title + ':' + index,
    kind,
    line: raw.line || null,
    title,
    name: title,
    description,
    detail: kind === 'archive' ? '' : String(raw.detail || ''),
    path,
    source: raw.source || legacy.source || null,
    quality: qualityNum != null && isFinite(qualityNum) ? qualityNum : null,
    scope,
    projectPath: raw.projectPath || legacy.projectPath || null,
    at: raw.at || null,
  }
}

function groupOutputs(outputs) {
  const list = Array.isArray(outputs) ? outputs : []
  const buckets = {}
  const seen = []
  list.forEach((o, i) => {
    const item = normalizeOutput(o, i)
    if (!buckets[item.kind]) { buckets[item.kind] = []; seen.push(item.kind) }
    buckets[item.kind].push(item)
  })
  const rank = (k) => { const i = GROUP_ORDER.indexOf(k); return i === -1 ? GROUP_ORDER.length + 100 : i }
  const kinds = seen.slice().sort((a, b) => rank(a) - rank(b) || String(a).localeCompare(String(b)))
  const groups = kinds.map((kind) => {
    const items = buckets[kind].slice()
    if (kind === 'staged' || kind === 'skill') items.sort((a, b) => (b.quality || 0) - (a.quality || 0) || a.title.localeCompare(b.title))
    else items.sort((a, b) => String(b.at || '').localeCompare(String(a.at || '')))
    const qualities = items.map((x) => x.quality).filter((q) => typeof q === 'number')
    let quality = null
    if (qualities.length) {
      const sum = qualities.reduce((s, q) => s + q, 0)
      const distMap = {}
      for (const q of qualities) distMap[q] = (distMap[q] || 0) + 1
      const dist = Object.keys(distMap).map(Number).sort((a, b) => b - a).map((value) => ({ value, count: distMap[value] }))
      quality = {
        min: Math.min.apply(null, qualities),
        max: Math.max.apply(null, qualities),
        avg: Math.round((sum / qualities.length) * 10) / 10,
        dist,
        label: dist.map((d) => d.value + '×' + d.count).join(' · '),
      }
    }
    const scopes = { generic: 0, project: 0, unknown: 0 }
    for (const it of items) {
      if (it.scope === 'generic') scopes.generic += 1
      else if (it.scope === 'project') scopes.project += 1
      else scopes.unknown += 1
    }
    return { kind, label: KIND_LABEL[kind] || kind, tone: KIND_TONE[kind] || 'mute', count: items.length, items, quality, scopes }
  })
  const counts = {}
  for (const g of groups) counts[g.kind] = g.count
  return { total: list.length, groups, counts }
}

function parseReport(markdown) {
  const lines = String(markdown == null ? '' : markdown).replace(/\r\n?/g, '\n').split('\n')
  const doc = { title: '', preamble: [], sections: [] }
  let section = null
  let block = null
  for (const raw of lines) {
    const line = raw.trim()
    if (!line) { block = null; continue }
    if (line.indexOf('# ') === 0) { doc.title = line.slice(2).trim(); block = null; continue }
    if (line.indexOf('## ') === 0) { section = { title: line.slice(3).trim(), blocks: [] }; doc.sections.push(section); block = null; continue }
    const target = section ? section.blocks : doc.preamble
    const bullet = /^[-*]\s+(.*)$/.exec(line)
    if (bullet) {
      if (!block || block.type !== 'ul') { block = { type: 'ul', items: [] }; target.push(block) }
      block.items.push(bullet[1])
      continue
    }
    block = null
    target.push({ type: 'p', text: line })
  }
  return doc
}
function reportSectionBulletCount(sec) {
  let n = 0
  if (sec && Array.isArray(sec.blocks)) for (const b of sec.blocks) if (b && b.type === 'ul' && Array.isArray(b.items)) n += b.items.length
  return n
}
function reportSectionOpen(sec) {
  const title = String((sec && sec.title) || '')
  if (title.indexOf('需要关注') !== -1) return true
  if (title.indexOf('正在进行的优化') !== -1) return true
  return reportSectionBulletCount(sec) <= 12
}

function shellArg(text) {
  const s = String(text)
  return /^[A-Za-z0-9_.:/-]+$/.test(s) ? s : "'" + s.replace(/'/g, "'\\''") + "'"
}
function buildSkillCommand(action, name) { return '~/.dsh/bin/dsh-auto-evolution.sh skills ' + action + ' ' + shellArg(name) }

function legacyCopyText(text) {
  try {
    if (typeof document === 'undefined' || !document.body) return false
    const ta = document.createElement('textarea')
    ta.value = text
    ta.setAttribute('readonly', '')
    ta.style.position = 'fixed'
    ta.style.top = '-1000px'
    ta.style.opacity = '0'
    document.body.appendChild(ta)
    ta.select()
    if (typeof ta.setSelectionRange === 'function') ta.setSelectionRange(0, text.length)
    const ok = typeof document.execCommand === 'function' && document.execCommand('copy')
    document.body.removeChild(ta)
    return Boolean(ok)
  } catch (e) { return false }
}
function copyText(text) {
  return new Promise((resolve, reject) => {
    let settled = false
    const finish = (ok) => {
      if (settled) return
      settled = true
      if (ok) resolve()
      else reject(new Error('copy failed'))
    }
    const fallback = () => finish(legacyCopyText(text))
    if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      let timer = null
      try {
        const p = navigator.clipboard.writeText(text)
        if (p && typeof p.then === 'function') {
          // 权限弹窗/失焦时 clipboard Promise 可能长期不落定；超时后退回 execCommand 并给出反馈。
          timer = setTimeout(() => { if (!settled) fallback() }, 800)
          p.then(() => { if (timer) clearTimeout(timer); finish(true) }, () => { if (timer) clearTimeout(timer); fallback() })
          return
        }
      } catch (e) { /* fall through */ }
    }
    fallback()
  })
}

function renderInline(text) {
  const src = String(text == null ? '' : text)
  const out = []
  const re = new RegExp('\\*\\*([^*]+)\\*\\*|' + CODE_TICK + '([^' + CODE_TICK + ']+)' + CODE_TICK, 'g')
  let last = 0
  let m
  let i = 0
  while ((m = re.exec(src)) !== null) {
    if (m.index > last) out.push(src.slice(last, m.index))
    if (m[1] != null) out.push(h('strong', { key: 'b' + i }, m[1]))
    else out.push(h('code', { key: 'c' + i, className: 'ao-inline-code' }, m[2]))
    last = re.lastIndex
    i += 1
  }
  if (last < src.length) out.push(src.slice(last))
  return out
}
function renderBlock(block, key) {
  if (!block) return null
  if (block.type === 'ul') return h('ul', { key }, block.items.map((t, i) => h('li', { key: i }, renderInline(t))))
  return h('p', { key }, renderInline(block.text))
}

function KpiCard(props) {
  return h('div', { className: 'ao-kpi' },
    h('div', { className: 'ao-kpi-label' }, props.label),
    h('div', { className: 'ao-kpi-value', title: props.title || undefined }, String(props.value), props.unit ? h('span', { className: 'ao-kpi-unit' }, props.unit) : null),
    props.sub ? h('div', { className: 'ao-kpi-sub' }, props.sub) : null,
    props.children || null)
}

function LineCard({ title, line, data }) {
  const d = data && typeof data === 'object' ? data : {}
  const totals = d.totals && typeof d.totals === 'object' ? d.totals : {}
  const status = d.status || 'idle'
  const pool = d.poolSize || 10
  const facts = []
  if (line === 'memory') {
    if (totals.totalFiles != null) facts.push(['记忆文件', totals.totalFiles])
    if (totals.candidates != null) facts.push(['候选', totals.candidates])
    if (totals.processed != null) facts.push(['判定', totals.processed])
    if (totals.skillsCreated != null) facts.push(['已发布', totals.skillsCreated])
    if (totals.skillsStaged != null) facts.push(['待审', totals.skillsStaged])
    if (totals.failed) facts.push(['失败', totals.failed])
  } else {
    if (totals.discovered != null) facts.push(['绘图产物', totals.discovered])
    if (totals.callsPlanned != null) facts.push(['分析', (totals.callsDone || 0) + '/' + totals.callsPlanned])
    if (totals.skillsCreated != null) facts.push(['已发布', totals.skillsCreated])
    if (totals.skillsStaged != null) facts.push(['待审', totals.skillsStaged])
    if (totals.toolchainIdeas != null) facts.push(['工具提案', totals.toolchainIdeas])
    if (totals.dshBugs) facts.push(['Bug', totals.dshBugs])
    if (totals.otherIssues) facts.push(['其他问题', totals.otherIssues])
  }
  return h('div', { className: 'ao-line' },
    h('div', { className: 'ao-line-head' },
      h('span', { className: 'ao-tag', 'data-line': line }, title),
      h(Badge, { tone: statusTone(status) }, statusText(status)),
      h('span', { className: 'ao-sec-count' }, '并发 ' + pool + ' 路')),
    d.message ? h('div', { className: 'ao-line-msg' }, d.message) : null,
    facts.length ? h('div', { className: 'ao-line-facts' }, facts.map((f) => h('span', { key: f[0], className: 'ao-fact' }, f[0] + ' ', h('b', null, String(f[1]))))) : null)
}

function ActiveTasks({ tasks }) {
  if (!tasks || !tasks.length) return null
  const list = tasks.slice(0, 40)
  return h('div', { className: 'ao-tasks' },
    h('div', { className: 'ao-subhead' }, '进行中的任务 ', h('span', { className: 'ao-sec-count' }, tasks.length + ' 项')),
    h('div', { className: 'ao-out-list' }, list.map((t) => h('div', { key: t.id, className: 'ao-task' },
      h('span', { className: 'ao-tag', 'data-line': t.line }, t.line === 'memory' ? '记忆' : '绘图'),
      h('span', { className: 'ao-task-title' }, t.title || t.id),
      h(Badge, { tone: statusTone(t.status) }, statusText(t.status) + (t.startedAt ? ' · ' + fmtTime(t.startedAt) : '')),
      t.detail ? h('span', { className: 'ao-task-detail' }, t.detail) : null))),
    tasks.length > 40 ? h('div', { className: 'ao-empty' }, '…其余 ' + (tasks.length - 40) + ' 项') : null)
}

function OutputItem({ item, copied, onCopy }) {
  const fields = []
  if (item.description) fields.push(['说明', item.description, false])
  if (item.projectPath) fields.push(['项目', item.projectPath, true])
  if (item.source) fields.push(['来源', item.source, true])
  if (item.path) fields.push(['文件', item.path, true])
  if (item.at) fields.push(['时间', fmtDateTime(item.at), false])
  const actions = []
  if (item.kind === 'staged') {
    actions.push({ key: 'pub:' + item.key, label: '复制发布命令', text: buildSkillCommand('publish', item.name), tone: 'pri' })
    actions.push({ key: 'rej:' + item.key, label: '复制丢弃命令', text: buildSkillCommand('reject', item.name) })
  }
  if (item.path) actions.push({ key: 'path:' + item.key, label: '复制路径', text: item.path })
  const desc = item.description || item.source || ''
  return h('details', { className: 'ao-out' },
    h('summary', null,
      h('span', { className: 'ao-out-main' },
        h('span', { className: 'ao-out-name', title: item.title }, item.title),
        desc ? h('span', { className: 'ao-out-desc', title: desc }, desc) : null),
      h('span', { className: 'ao-out-side' },
        item.quality != null ? h('span', { className: 'ao-q', 'data-tone': qualityTone(item.quality), title: '质量评分（0–100）' }, item.quality + ' 分') : null,
        item.scope ? h('span', { className: 'ao-tag', 'data-scope': item.scope }, SCOPE_LABEL[item.scope] || item.scope) : null,
        item.line ? h('span', { className: 'ao-tag', 'data-line': item.line }, item.line === 'memory' ? '记忆' : '绘图') : null)),
    h('div', { className: 'ao-out-body' },
      fields.map((f) => h('div', { key: f[0], className: 'ao-field' },
        h('span', { className: 'ao-field-label' }, f[0]),
        h('span', { className: 'ao-field-value' + (f[2] ? ' ao-mono' : '') }, f[1]))),
      actions.length ? h('div', { className: 'ao-actions' }, actions.map((a) => h('button', {
        key: a.key,
        type: 'button',
        className: 'ao-btn ao-btn-sm',
        'data-tone': a.tone || undefined,
        title: a.text,
        onClick: () => onCopy(a.key, a.text),
      }, copied === a.key ? '已复制' : (copied === 'err:' + a.key ? '复制失败' : a.label)))) : null))
}

function OutputGroup({ group, items, queryActive, expanded, onToggleExpand, copied, onCopy }) {
  const canCollapse = !queryActive && items.length > GROUP_PREVIEW
  const show = queryActive || expanded ? items : items.slice(0, GROUP_PREVIEW)
  const hidden = items.length - show.length
  const metas = []
  if (group.quality) metas.push('质量 ' + group.quality.label + ' · 均分 ' + group.quality.avg)
  if (group.kind === 'staged' || group.kind === 'skill') {
    const known = group.scopes.generic + group.scopes.project
    if (known > 0) metas.push('通用 ' + group.scopes.generic + ' · 项目 ' + group.scopes.project)
  }
  return h('div', { className: 'ao-group', 'data-kind': group.kind },
    h('div', { className: 'ao-group-head' },
      h('span', { className: 'ao-tag', 'data-kind': group.kind }, group.label),
      h('span', { className: 'ao-group-count' }, (queryActive ? items.length + ' / ' + group.count : group.count) + ' 项'),
      metas.length ? h('span', { className: 'ao-group-meta' }, metas.join(' · ')) : null),
    group.kind === 'staged' ? h('div', { className: 'ao-group-hint' }, '待审草稿放在候审区，不会生效、任何会话都读不到；发布后软链进 ~/.dsh/skills 供新会话读取，丢弃会删除草稿。展开条目可复制发布 / 丢弃命令。') : null,
    h('div', { className: 'ao-out-list' }, show.map((it) => h(OutputItem, { key: it.key, item: it, copied, onCopy }))),
    canCollapse ? h('div', { className: 'ao-group-foot' },
      h('button', { type: 'button', className: 'ao-btn ao-btn-sm', onClick: () => onToggleExpand(group.kind) }, expanded ? '收起' : '展开其余 ' + hidden + ' 项')) : null)
}

function OutputsSection({ summary, filter, onFilterChange, sectionRef }) {
  const [query, setQuery] = useState('')
  const [expanded, setExpanded] = useState({})
  const [copied, setCopied] = useState(null)
  const copyTimer = useRef(null)
  useEffect(() => () => { if (copyTimer.current) clearTimeout(copyTimer.current) }, [])
  const onCopy = useCallback((key, text) => {
    copyText(text).then(() => {
      setCopied(key)
      if (copyTimer.current) clearTimeout(copyTimer.current)
      copyTimer.current = setTimeout(() => setCopied(null), 1600)
    }).catch(() => setCopied('err:' + key))
  }, [])
  const q = query.trim().toLowerCase()
  const matchItem = (it) => !q || (it.title + ' ' + it.description + ' ' + (it.source || '') + ' ' + (it.path || '') + ' ' + (it.projectPath || '')).toLowerCase().indexOf(q) !== -1
  const activeKind = filter && summary.counts[filter] ? filter : 'all'
  const entries = summary.groups.map((group) => ({ group, items: q ? group.items.filter(matchItem) : group.items }))
  const visible = entries.filter((e) => (activeKind === 'all' || e.group.kind === activeKind) && (!q || e.items.length > 0))
  const totalVisible = visible.reduce((n, e) => n + e.items.length, 0)
  return h('section', { className: 'ao-sec', ref: sectionRef },
    h('h2', { className: 'ao-sec-title' }, '本轮优化产出', h('span', { className: 'ao-sec-count' }, summary.total + ' 项' + (q ? ' · 匹配 ' + totalVisible + ' 项' : ''))),
    summary.total === 0 ? h('div', { className: 'ao-empty' }, '本轮暂无产出（等待夜间 21:00–07:00 运行或手动强制运行）。')
      : h('div', null,
        h('div', { className: 'ao-toolbar' },
          h('div', { className: 'ao-filters', role: 'group', 'aria-label': '按类型筛选产出' },
            h('button', { key: 'all', type: 'button', className: 'ao-filter', 'aria-pressed': activeKind === 'all' ? 'true' : 'false', onClick: () => onFilterChange('all') }, '全部 ', h('span', { className: 'ao-filter-n' }, summary.total)),
            summary.groups.map((g) => h('button', { key: g.kind, type: 'button', className: 'ao-filter', 'aria-pressed': activeKind === g.kind ? 'true' : 'false', onClick: () => onFilterChange(g.kind) }, g.label, ' ', h('span', { className: 'ao-filter-n' }, g.count)))),
          h('input', { className: 'ao-search', type: 'search', placeholder: '筛选名称 / 描述 / 来源', 'aria-label': '筛选产出条目', value: query, onChange: (e) => setQuery(e.target.value || '') })),
        visible.length === 0 ? h('div', { className: 'ao-empty' }, '没有匹配的产出条目。') : visible.map((entry) => h(OutputGroup, {
          key: entry.group.kind,
          group: entry.group,
          items: entry.items,
          queryActive: Boolean(q),
          expanded: Boolean(expanded[entry.group.kind]),
          onToggleExpand: (kind) => setExpanded((prev) => {
            const next = {}
            for (const k of Object.keys(prev)) next[k] = prev[k]
            next[kind] = !prev[kind]
            return next
          }),
          copied,
          onCopy,
        }))))
}

function ReportView({ markdown, raw }) {
  if (raw) return h('pre', { className: 'ao-raw' }, String(markdown || ''))
  const doc = parseReport(markdown)
  return h('div', { className: 'ao-report' },
    doc.title ? h('div', { className: 'ao-report-title' }, doc.title) : null,
    doc.preamble.length ? h('div', { className: 'ao-report-body' }, doc.preamble.map((b, i) => renderBlock(b, 'pre' + i))) : null,
    doc.sections.map((sec, si) => {
      const count = reportSectionBulletCount(sec)
      return h('details', { key: sec.title + ':' + si, className: 'ao-report-sec', open: reportSectionOpen(sec) ? true : undefined },
        h('summary', null, sec.title, count ? h('span', { className: 'ao-report-count' }, count + ' 条') : null),
        h('div', { className: 'ao-report-body' }, sec.blocks.map((b, bi) => renderBlock(b, 's' + si + 'b' + bi))))
    }))
}


function OvernightPipelineSection({ overnight }) {
  const defaultPhases = [
    { id: 1, name: 'Phase 1 · SkillLens', slot: '21:00', desc: 'Turso 无锁桥接 + 轨迹抽样' },
    { id: 2, name: 'Phase 2 · 记忆/去重', slot: '22:30', desc: '记忆发现 + SkillEvaluator 全文去重' },
    { id: 3, name: 'Phase 3 · SkillOpt', slot: '00:30', desc: '活跃项目局部补丁优化' },
    { id: 4, name: 'Phase 4 · EvalOpt', slot: '02:00', desc: 'score 评分 / ≥60样本周末evolve' },
    { id: 5, name: 'Phase 5 · Darwin/Hermes', slot: '03:30', desc: '盲评建议 + 周末GEPA + 06:30简报' },
  ]
  const map = new Map(((overnight && Array.isArray(overnight.phases)) ? overnight.phases : []).map((p) => [Number(p.id), p]))
  const run = (overnight && overnight.run) || {}
  return h('section', { className: 'ao-sec' },
    h('h2', { className: 'ao-sec-title' }, '21:00–07:00 夜间五阶段串行流水线',
      h('span', { className: 'ao-sec-count' }, run.id ? ('最近 ' + run.id + ' · ' + statusText(run.status) + (run.dryRun ? '（dry-run）' : '')) : '等待 21:00 触发 · auto-bg · 并发 ≤2 · 0 自动发布')),
    h('div', { className: 'ao-phases' }, defaultPhases.map((dp) => {
      const live = map.get(dp.id) || {}
      const st = live.status || 'idle'
      return h('div', { key: dp.id, className: 'ao-phase' },
        h('div', { className: 'ao-phase-head' }, h('span', null, dp.name), h(Badge, { tone: statusTone(st) }, statusText(st))),
        h('div', { className: 'ao-phase-sub' }, live.summary || (dp.slot + ' · ' + dp.desc)))
    })))
}

function StagingApprovalSection({ items, catalogOptions, evaloptGate, onRefresh }) {
  const [choices, setChoices] = useState({})
  const [busyName, setBusyName] = useState(null)
  const [feedback, setFeedback] = useState(null)
  const repos = (catalogOptions && Array.isArray(catalogOptions.repos) && catalogOptions.repos.length) ? catalogOptions.repos : ['self-dsh', 'self-ops', 'self-ue', 'self-desktop', 'project']
  const groups = (catalogOptions && Array.isArray(catalogOptions.groups) && catalogOptions.groups.length) ? catalogOptions.groups : ['dsh-dev', 'desktop-ops', 'software-dev', 'media', 'unreal', 'docs-notes']
  const list = Array.isArray(items) ? items : []

  const getChoice = (it) => choices[it.name] || { targetRepo: it.targetRepo || 'self-dsh', targetGroup: it.targetGroup || 'dsh-dev' }
  const setChoice = (name, patch) => setChoices((prev) => ({ ...prev, [name]: { ...(prev[name] || {}), ...patch } }))

  const doApprove = (it) => {
    const ch = getChoice(it)
    setBusyName(it.name); setFeedback(null)
    fetch(BASE + '/staging/' + encodeURIComponent(it.name) + '/approve', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ targetRepo: ch.targetRepo, targetGroup: ch.targetGroup, projectPath: it.projectPath || null, force: true }),
    })
      .then((r) => r.json())
      .then((j) => {
        if (!j.ok) setFeedback({ tone: 'err', text: '批准失败：' + (j.error || '未知错误') })
        else { setFeedback({ tone: 'ok', text: '已批准入库一等公民：' + j.name + ' → ' + j.targetRepo + ' / ' + j.targetGroup + '（' + j.path + '）' }); onRefresh() }
      })
      .catch((e) => setFeedback({ tone: 'err', text: '请求失败：' + String((e && e.message) || e) }))
      .finally(() => setBusyName(null))
  }

  const doReject = (it) => {
    setBusyName(it.name); setFeedback(null)
    fetch(BASE + '/staging/' + encodeURIComponent(it.name) + '/reject', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reason: 'rejected-via-10030' }),
    })
      .then((r) => r.json())
      .then((j) => {
        if (!j.ok) setFeedback({ tone: 'err', text: '驳回失败：' + (j.error || '未知错误') })
        else { setFeedback({ tone: 'warn', text: '已驳回并记录 EvalOpt 负样本：' + it.name }); onRefresh() }
      })
      .catch((e) => setFeedback({ tone: 'err', text: '请求失败：' + String((e && e.message) || e) }))
      .finally(() => setBusyName(null))
  }

  const gateHint = evaloptGate ? ('EvalOpt 人类样本 ' + (evaloptGate.pairsCount || 0) + '/' + (evaloptGate.requiredPairs || 60) + (evaloptGate.evolveUnlocked ? '（周末 evolve 已解锁）' : '（攒满 ≥60 对后周末解锁 evolve）')) : ''

  return h('section', { className: 'ao-sec' },
    h('h2', { className: 'ao-sec-title' }, '一等公民待审入库队列（已彻底废弃 _auto/）',
      h('span', { className: 'ao-sec-count' }, list.length + ' 项待审批' + (gateHint ? ' · ' + gateHint : ''))),
    feedback ? h('div', { className: 'ao-alert', style: { marginBottom: '10px' } }, h(Badge, { tone: feedback.tone }, feedback.tone === 'ok' ? '已入库' : '提示'), h('span', null, feedback.text)) : null,
    list.length === 0
      ? h('div', { className: 'ao-empty' }, '当前无待审候选技能。所有夜间产出均严守 0 自动发布铁律，经去重门禁后在此等待你一键归位权威仓库。')
      : h('div', { className: 'ao-approve-list' }, list.map((it) => {
          const ch = getChoice(it)
          const busy = busyName === it.name
          return h('div', { key: it.name, className: 'ao-approve-card' },
            h('div', { className: 'ao-approve-head' },
              h('strong', null, it.name),
              h(Badge, { tone: 'pri' }, it.engine || it.line || 'evolution'),
              typeof it.quality === 'number' ? h(Badge, { tone: qualityTone(it.quality) }, '质量 ' + it.quality) : null,
              typeof it.evaloptScore === 'number' ? h(Badge, { tone: 'ok' }, 'EvalOpt ' + it.evaloptScore) : null,
              it.darwinVerdict ? h(Badge, { tone: it.darwinVerdict === 'keep' ? 'ok' : 'warn' }, 'Darwin ' + it.darwinVerdict) : null,
              h('span', { className: 'ao-sec-count' }, it.targetReason || '')),
            it.description ? h('div', { className: 'ao-out-detail' }, it.description) : null,
            h('div', { className: 'ao-approve-controls' },
              h('label', { style: { fontSize: '12px', color: 'var(--ao-subtle)' } }, '目标权威仓库：'),
              h('select', { className: 'ao-select', value: ch.targetRepo, onChange: (e) => setChoice(it.name, { targetRepo: e.target.value }) },
                repos.map((r) => h('option', { key: r, value: r }, r === 'project' ? '项目 .dsh/skills/' : ('dsh-extensions/skills/' + r)))),
              h('label', { style: { fontSize: '12px', color: 'var(--ao-subtle)' } }, '目标上下文分组：'),
              h('select', { className: 'ao-select', value: ch.targetGroup, onChange: (e) => setChoice(it.name, { targetGroup: e.target.value }) },
                (groups.includes(ch.targetGroup) ? groups : [ch.targetGroup, ...groups]).map((g) => h('option', { key: g, value: g }, g))),
              h('button', { className: 'ao-btn ao-btn-sm', type: 'button', 'data-tone': 'pri', disabled: busy, onClick: () => doApprove(it) }, busy ? '处理中…' : '一键批准入库'),
              h('button', { className: 'ao-btn ao-btn-sm', type: 'button', disabled: busy, onClick: () => doReject(it) }, '驳回')),
            it.preview ? h('details', null, h('summary', { style: { fontSize: '12px', cursor: 'pointer', color: 'var(--ao-subtle)' } }, '预览 SKILL.md 摘要'), h('pre', { className: 'ao-preview' }, it.preview)) : null)
        })))
}

function UnifiedEnginesSection({ enginesData }) {
  const engines = (enginesData && Array.isArray(enginesData.engines)) ? enginesData.engines : []
  const aux = (enginesData && Array.isArray(enginesData.auxTools)) ? enginesData.auxTools : []
  const all = [...engines, ...aux]
  const sum = (enginesData && enginesData.summary) || { total: all.length, ok: 0, warn: 0, off: 0, error: 0 }
  return h('details', { className: 'ao-sec ao-ref', open: true },
    h('summary', null, '全量 7 大技能进化引擎状态总览（原 10012 已合并入 10030）',
      h('span', { className: 'ao-sec-count' }, '正常 ' + (sum.ok || 0) + ' · 注意 ' + (sum.warn || 0) + ' · 未启用 ' + (sum.off || 0) + ' · 异常 ' + (sum.error || 0))),
    h('div', { className: 'ao-ref-body' },
      all.length === 0
        ? h('div', { className: 'ao-empty' }, '暂无引擎采集数据。')
        : h('div', { className: 'ao-engines' }, all.map((t) => h('div', { key: t.id, className: 'ao-engine' },
            h('div', { className: 'ao-engine-head' },
              h('strong', { style: { fontSize: '13px' } }, t.title || t.id),
              h(Badge, { tone: statusTone(t.status) }, statusText(t.status))),
            h('div', { style: { fontSize: '11px', color: 'var(--ao-subtle)' } }, t.kind || ''),
            h('div', { className: 'ao-engine-facts' }, (t.facts || []).map((f, idx) => h('div', { key: idx, className: 'ao-engine-fact' },
              h('b', null, f.label + ':'), h('span', null, f.value)))))))))
}

function ObservatoryPanel() {
  const [snap, setSnap] = useState(null)
  const [err, setErr] = useState(null)
  const [busy, setBusy] = useState(false)
  const [reportSel, setReportSel] = useState(null)
  const [reportText, setReportText] = useState(null)
  const [outputFilter, setOutputFilter] = useState('all')
  const [showRaw, setShowRaw] = useState(false)
  const outputsRef = useRef(null)
  const load = useCallback((manual) => {
    if (manual) setBusy(true)
    fetch(BASE + '/observatory', { cache: 'no-store' })
      .then((res) => { if (!res.ok) throw new Error('HTTP ' + res.status); return res.json() })
      .then((data) => { if (!data || typeof data !== 'object' || !data.window) throw new Error('响应格式异常'); setSnap(data); setErr(null) })
      .catch((e) => setErr(String((e && e.message) || e)))
      .finally(() => { if (manual) setBusy(false) })
  }, [])
  useEffect(() => { load(false); const t = setInterval(() => load(false), POLL_MS); return () => clearInterval(t) }, [load])
  useEffect(() => {
    if (!reportSel) { setReportText(null); return }
    let alive = true
    setReportText(null)
    fetch(BASE + '/report?date=' + encodeURIComponent(reportSel), { cache: 'no-store' }).then((r) => r.ok ? r.text() : Promise.reject(new Error('HTTP ' + r.status))).then((t) => { if (alive) setReportText(t) }).catch((e) => { if (alive) setReportText('读取失败：' + String((e && e.message) || e)) })
    return () => { alive = false }
  }, [reportSel])

  if (!snap) {
    return h('div', { className: 'ao-root' }, h('div', { className: 'ao-inner' },
      h('header', { className: 'ao-head' },
        h('div', { className: 'ao-head-main' }, h('div', { className: 'ao-title-row' }, h('h1', { className: 'ao-title' }, '自动化观察台'))),
        h('div', { className: 'ao-head-actions' }, h('button', { className: 'ao-btn', type: 'button', onClick: () => load(true), disabled: busy }, busy ? '刷新中…' : '重试'))),
      err !== null
        ? h('div', { className: 'ao-state', 'data-tone': 'err' },
          h('div', { className: 'ao-state-title' }, '连不上自动化观察台服务'),
          h('div', null, '地址 ', h('span', { className: 'ao-code' }, BASE + '/observatory'), ' · ', err),
          h('div', { className: 'ao-state-hint' }, '每 10 秒自动重试；也可以点右上角「重试」。'))
        : h('div', { className: 'ao-state' }, '正在读取运行状态…')))
  }

  const win = snap.window || {}
  const run = snap.run || {}
  const lines = snap.lines || {}
  const mem = lines.memory || {}
  const draw = lines.drawing || {}
  const tasks = snap.tasks || { active: [], recent: [], counts: {}, total: 0 }
  const stats = snap.stats || {}
  const reports = (snap.report && snap.report.reports) || []
  const latestDate = snap.report && snap.report.latestDate
  const activeTasks = tasks.active || []
  const features = snap.features || { memory: [], drawing: [] }
  const ps2 = snap.ps2 || { names: [] }
  const latestReport = (snap.report && snap.report.markdown) || ''
  const reportLoading = Boolean(reportSel && reportText === null)
  const shownReport = reportSel ? (reportText || '') : latestReport
  const summary = groupOutputs(snap.outputs)
  const stagedGroup = summary.groups.filter((g) => g.kind === 'staged')[0] || null
  const stagedCount = stagedGroup ? stagedGroup.count : 0
  const publishedCount = summary.counts.skill || 0
  const archiveCount = summary.counts.archive || 0
  const proposalCount = summary.total - stagedCount - publishedCount - archiveCount
  const pendingQuality = stagedGroup ? stagedGroup.quality : null
  const pendingScopes = stagedGroup ? stagedGroup.scopes : null
  const runMetaBits = []
  if (run.startedAt) runMetaBits.push(fmtDateTime(run.startedAt) + (run.endedAt ? ' – ' + fmtTime(run.endedAt) : ''))
  if (run.trigger) runMetaBits.push(TRIGGER_LABEL[run.trigger] || run.trigger)
  const runMeta = runMetaBits.length ? runMetaBits.join(' · ') : '尚无运行记录'
  const duration = fmtDuration(run.startedAt, run.endedAt)
  const runValue = run.status === 'running' ? '进行中' : duration
  const llmCalls = stats.llmCalls || 0
  const llmOk = stats.llmOk || 0
  const llmFailed = stats.llmFailed || 0
  const tokenTotal = (stats.promptTokens || 0) + (stats.completionTokens || 0)
  const openPending = () => {
    setOutputFilter('staged')
    if (outputsRef.current && typeof outputsRef.current.scrollIntoView === 'function') outputsRef.current.scrollIntoView({ block: 'start' })
  }
  const pendingSubBits = []
  if (pendingQuality) pendingSubBits.push('质量 ' + pendingQuality.label + ' · 均分 ' + pendingQuality.avg)
  if (pendingScopes && (pendingScopes.generic + pendingScopes.project) > 0) pendingSubBits.push('通用 ' + pendingScopes.generic + ' · 项目 ' + pendingScopes.project)
  const pendingSub = pendingSubBits.length ? pendingSubBits.join(' · ') : '暂无待审草稿'
  const outputSub = '新技能 ' + publishedCount + ' · 待审 ' + stagedCount + ' · 归档 ' + archiveCount + (proposalCount > 0 ? ' · 其他 ' + proposalCount : '')

  return h('div', { className: 'ao-root' }, h('div', { className: 'ao-inner' },
    h('header', { className: 'ao-head' },
      h('div', { className: 'ao-head-main' },
        h('div', { className: 'ao-title-row' }, h('h1', { className: 'ao-title' }, '自动化观察台'), h('span', { className: 'ao-updated' }, '更新于 ' + fmtTime(snap.generatedAt))),
        h('div', { className: 'ao-sub' }, h('span', null, 'DSH 夜间自进化'), h('span', { className: 'ao-sep' }, '·'), h('span', null, '每日 ' + (win.start || '21:00') + '–' + (win.end || '06:45') + ' 自动运行'), h('span', { className: 'ao-sep' }, '·'), h('span', null, '每 ' + (POLL_MS / 1000) + ' 秒自动刷新'))),
      h('div', { className: 'ao-head-actions' }, h('button', { className: 'ao-btn', type: 'button', onClick: () => load(true), disabled: busy }, busy ? '刷新中…' : '手动刷新'))),
    err !== null ? h('div', { className: 'ao-banner' }, h('b', null, '连接中断'), h('span', null, BASE + ' · ' + err + ' · 当前显示上次快照'), h('button', { className: 'ao-btn ao-btn-sm', type: 'button', onClick: () => load(true), disabled: busy }, '重试')) : null,
    h('section', { className: 'ao-overview', 'aria-label': '运行摘要' },
      h('div', { className: 'ao-status' },
        h(Badge, { tone: win.active ? 'pri' : 'mute', title: win.nextStart ? '下次窗口开始：' + fmtDateTime(win.nextStart) : undefined }, '夜间窗口 ' + (win.start || '22:00') + '–' + (win.end || '05:00') + (win.active ? ' · 进行中' : ' · 等待中')),
        h(Badge, { tone: statusTone(run.status || 'idle') }, '最近运行 ' + statusText(run.status || 'idle')),
        h('span', { className: 'ao-run-meta', title: run.id ? '运行 ID：' + run.id : undefined }, runMeta),
        stagedCount > 0 ? h(Badge, { tone: 'warn' }, '待审技能 ' + stagedCount + ' 篇待处理') : null,
        (llmFailed > 0 || run.status === 'failed') ? h(Badge, { tone: 'err' }, '失败 ' + (llmFailed || 1) + ' 项') : null,
        snap.lastError ? h(Badge, { tone: 'err', title: String(snap.lastError) }, '最近有错误') : null),
      h('div', { className: 'ao-kpis' },
        h(KpiCard, { label: '本轮产出', value: summary.total, unit: '项', sub: outputSub, title: '最近一次夜间运行写入 state.outputs 的产出条数' }),
        h(KpiCard, { label: '待审技能', value: stagedCount, unit: '篇', sub: pendingSub, title: '候审区草稿：发布前不生效，任何会话都读不到' },
          stagedCount > 0 ? h('div', { className: 'ao-kpi-actions' }, h('button', { className: 'ao-btn ao-btn-sm', type: 'button', 'data-tone': 'pri', onClick: openPending }, '查看待审技能')) : null),
        h(KpiCard, { label: 'AI 调用', value: llmCalls, unit: '次', sub: '成功 ' + llmOk + ' · 失败 ' + llmFailed + ' · 并发峰值 ' + (stats.maxInFlight || 0), title: tokenTotal ? '输入 ' + (stats.promptTokens || 0) + ' / 输出 ' + (stats.completionTokens || 0) + ' tokens' : undefined }),
        h(KpiCard, { label: '最近运行', value: runValue, unit: '', sub: runMeta, title: run.id ? '运行 ID：' + run.id : undefined }))),
    h(OvernightPipelineSection, { overnight: snap.overnight }),
    h(StagingApprovalSection, { items: snap.staging, catalogOptions: snap.catalogOptions, evaloptGate: snap.engines && snap.engines.evaloptGate, onRefresh: () => load(true) }),
    h(UnifiedEnginesSection, { enginesData: snap.engines }),
    (snap.report && snap.report.morningBrief) ? h('section', { className: 'ao-sec' },
      h('h2', { className: 'ao-sec-title' }, '晨间技能进化简报', h('span', { className: 'ao-sec-count' }, '06:30 汇总推送')),
      h(ReportView, { markdown: snap.report.morningBrief, raw: false })) : null,
    h('section', { className: 'ao-sec' },
      h('h2', { className: 'ao-sec-title' }, '两条线运行状态', h('span', { className: 'ao-sec-count' }, activeTasks.length > 0 ? activeTasks.length + ' 项正在进行' : '当前无进行中任务')),
      h('div', { className: 'ao-lines' },
        h(LineCard, { title: '记忆 → 技能线', line: 'memory', data: mem }),
        h(LineCard, { title: '绘图 → 技能 / 工具线', line: 'drawing', data: draw })),
      activeTasks.length > 0 ? h(ActiveTasks, { tasks: activeTasks }) : null),
    h(OutputsSection, { summary, filter: outputFilter, onFilterChange: setOutputFilter, sectionRef: outputsRef }),
    h('section', { className: 'ao-sec' },
      h('h2', { className: 'ao-sec-title' }, '每日报表', h('span', { className: 'ao-sec-count' }, latestDate ? '最新 ' + latestDate : '暂无'),
        h('button', { className: 'ao-btn ao-btn-sm ao-sec-action', type: 'button', 'aria-pressed': showRaw ? 'true' : 'false', onClick: () => setShowRaw(!showRaw) }, showRaw ? '渲染视图' : '查看原始 Markdown')),
      reports.length ? h('div', { className: 'ao-dates' }, reports.slice(0, 14).map((r) => h('button', {
        key: r.date,
        type: 'button',
        className: 'ao-filter',
        'aria-pressed': ((!reportSel && r.date === latestDate) || reportSel === r.date) ? 'true' : 'false',
        onClick: () => setReportSel(r.date === latestDate ? null : r.date),
      }, r.date, r.date === latestDate ? h('span', { className: 'ao-filter-n' }, '最新') : null))) : null,
      reportLoading ? h('div', { className: 'ao-empty' }, '正在读取 ' + reportSel + ' 的日报…') : (shownReport ? h(ReportView, { markdown: shownReport, raw: showRaw }) : h('div', { className: 'ao-empty' }, '还没有日报。夜间 ' + (win.start || '21:00') + '–' + (win.end || '06:45') + ' 运行结束后会写入 reports/<日期>.md。'))),
    h('details', { className: 'ao-sec ao-ref' },
      h('summary', null, '两条线功能清单', h('span', { className: 'ao-sec-count' }, (features.memory || []).length + ' + ' + (features.drawing || []).length + ' 项')),
      h('div', { className: 'ao-ref-body' }, h('div', { className: 'ao-feats' },
        h('div', { className: 'ao-feat' }, h('h3', null, '记忆 → 技能线'), h('ul', null, (features.memory || []).map((x, i) => h('li', { key: i }, x)))),
        h('div', { className: 'ao-feat' }, h('h3', null, '今日绘图 → 技能 / PS2 工具线'), h('ul', null, (features.drawing || []).map((x, i) => h('li', { key: i }, x))))))),
    h('details', { className: 'ao-sec ao-ref' },
      h('summary', null, 'PS2（pstool）工具清单', h('span', { className: 'ao-sec-count' }, (ps2.count || 0) + ' 个 · 每次提示词注入')),
      h('div', { className: 'ao-ref-body' },
        h('div', { className: 'ao-ps2' }, (ps2.names || []).map((n) => h('span', { key: n, className: 'ao-tag' }, 'pstool ' + n))),
        h('div', { className: 'ao-empty', style: { marginTop: '8px' } }, '每次提示词输入时先阅读 PS2 工具清单；可联网且 pstool 能快速执行时优先用 PS2 工具。清单生成于 ' + (ps2.generatedAt ? fmtDateTime(ps2.generatedAt) : '—')))),
    h('div', { className: 'ao-foot' }, '状态目录 ' + (snap.stateDir || '—') + ' · 数据源 ' + BASE + '（仅 127.0.0.1 本机审批）· 每 ' + (POLL_MS / 1000) + ' 秒自动刷新 · 夜间 21:00–06:45 五阶段串行运行，0 自动发布。')))
}

function ObservatoryIcon(props) {
  const size = (props && props.size) || 18
  return h('svg', { viewBox: '0 0 20 20', width: size, height: size, fill: 'none', stroke: 'currentColor', strokeWidth: 1.65, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true', focusable: 'false' },
    h('path', { d: 'M2.5 10s2.7-5 7.5-5 7.5 5 7.5 5-2.7 5-7.5 5-7.5-5-7.5-5Z' }),
    h('circle', { cx: 10, cy: 10, r: 2.3 }))
}

function seated(ctx, slot, field, value) {
  try { const entries = ctx.slots.entries ? ctx.slots.entries(slot) : null; if (!Array.isArray(entries)) return false; return entries.some((line) => line && line.options && line.options[field] === value) } catch (e) { return false }
}

function apply(ctx) {
  if (ctx && typeof ctx.effect === 'function') ctx.effect(() => installStyles(), 'dsh-auto-evolution: styles')
  else installStyles()
  if (!seated(ctx, 'main', 'key', PANEL_ID)) ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: PANEL_ID }, () => h(ObservatoryPanel)))
  if (!seated(ctx, 'sidebar.panellist', 'id', PANEL_ID)) ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({ name: 'sidebar.panellist', id: PANEL_ID, order: PANEL_ORDER, label: () => '自动化观察台' }, (props) => h(ObservatoryIcon, props)))
}

module.exports = {
  inject: ['slots'],
  apply,
  __test: {
    fmtTime,
    fmtDateTime,
    fmtDuration,
    statusTone,
    qualityTone,
    splitLegacySkillDetail,
    normalizeOutput,
    groupOutputs,
    parseReport,
    reportSectionBulletCount,
    reportSectionOpen,
    buildSkillCommand,
    KIND_LABEL,
  },
}
return module.exports; } });
