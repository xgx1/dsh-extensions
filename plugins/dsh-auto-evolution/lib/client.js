/* dsh-auto-evolution — 浏览器半边：自动化观察台面板（手写 CJS，走 shell 的 __ModuleLoader__ 契约）。 */
window.__ModuleLoader__.load({ id: 'dsh-auto-evolution', factory: (require) => {
var module = { exports: {} }; var exports = module.exports;

const React = require('react')
const h = React.createElement
const { useState, useEffect, useCallback } = React

const PANEL_ID = 'auto-observatory'
const PANEL_ORDER = 17
const POLL_MS = 10000
const PORT = (typeof window !== 'undefined' && Number.isInteger(window.__DSH_AUTO_EVOLUTION_PORT__)) ? window.__DSH_AUTO_EVOLUTION_PORT__ : 10030
const BASE = 'http://127.0.0.1:' + PORT
const STATUS_LABEL = { idle: '空闲', running: '运行中', completed: '已完成', interrupted: '已中断', failed: '失败', done: '完成', skipped: '跳过', queued: '排队中', ok: '正常', warn: '注意' }
const KIND_LABEL = { skill: '新技能', staged: '待审技能', archive: '记忆归档', toolchain: 'pstool 工具提案', 'dsh-bug': 'DSH/工具链 bug', issue: '其他问题' }
const STYLE_ATTR = 'data-dsh-auto-evolution-style'
let styleMounts = 0

const CLIENT_CSS = [
  '.ao-root{--ao-mono:ui-monospace,SFMono-Regular,Menlo,Consolas,"Liberation Mono",monospace;--ao-surface:var(--md-sys-color-surface,light-dark(#fef7ff,#151218));--ao-low:var(--md-sys-color-surface-container-low,light-dark(#f9f1fa,#1d1a21));--ao-high:var(--md-sys-color-surface-container-high,light-dark(#ede6ef,#2c292f));--ao-on:var(--md-sys-color-on-surface,light-dark(#1d1a21,#e8e0e9));--ao-onvar:var(--md-sys-color-on-surface-variant,light-dark(#4a4451,#ccc3d3));--ao-subtle:var(--md-sys-color-on-surface-subtle,light-dark(#62596b,#b1a8b7));--ao-outline:var(--md-sys-color-outline-variant,light-dark(#ccc3d3,#4a4451));--ao-primary:var(--md-sys-color-primary,light-dark(#714aaa,#d7baff));--ao-success:var(--md-sys-color-success,light-dark(#006e2b,#31e368));--ao-warn:var(--md-sys-color-warning,light-dark(#87520d,#ffb86c));--ao-err:var(--md-sys-color-error,light-dark(#b71f29,#ffb3ae));container-type:inline-size;box-sizing:border-box;height:100%;overflow-y:auto;padding:22px 26px 36px;color:var(--ao-on);font-size:14px;line-height:1.5}',
  '.ao-root *{box-sizing:border-box}',
  '.ao-inner{max-width:1280px;margin:0 auto}',
  '.ao-head{display:flex;align-items:flex-start;justify-content:space-between;flex-wrap:wrap;gap:10px 16px;margin-bottom:10px}',
  '.ao-headline{display:flex;align-items:center;gap:10px;flex-wrap:wrap}',
  '.ao-title{margin:0;font-size:20px;font-weight:600;line-height:1.3}',
  '.ao-updated{font-size:12.5px;color:var(--ao-onvar);font-variant-numeric:tabular-nums}',
  '.ao-summary{display:flex;align-items:center;flex-wrap:wrap;gap:6px 8px;margin-top:8px;font-size:12.5px;color:var(--ao-onvar);font-variant-numeric:tabular-nums}',
  '.ao-sep{color:var(--ao-subtle)}',
  '.ao-chip{display:inline-flex;align-items:center;min-height:22px;padding:0 9px;border-radius:999px;font-size:12px;font-weight:500;color:var(--ao-onvar);background:color-mix(in srgb,var(--ao-on) 7%,transparent)}',
  '.ao-chip[data-tone=ok]{color:var(--ao-success);background:color-mix(in srgb,var(--ao-success) 13%,transparent)}',
  '.ao-chip[data-tone=warn]{color:var(--ao-warn);background:color-mix(in srgb,var(--ao-warn) 13%,transparent)}',
  '.ao-chip[data-tone=err]{color:var(--ao-err);background:color-mix(in srgb,var(--ao-err) 13%,transparent)}',
  '.ao-chip[data-tone=pri]{color:var(--ao-primary);background:color-mix(in srgb,var(--ao-primary) 13%,transparent)}',
  '.ao-refresh{display:inline-flex;align-items:center;justify-content:center;min-height:30px;padding:0 12px;border:1px solid color-mix(in srgb,var(--ao-outline) 70%,transparent);border-radius:999px;background:var(--ao-low);color:var(--ao-on);font-size:12.5px;font-weight:500;cursor:pointer;font-family:inherit}',
  '.ao-refresh:hover{background:var(--ao-high)}',
  '.ao-refresh:disabled{cursor:default;color:var(--ao-subtle)}',
  '.ao-banner{display:flex;gap:8px;flex-wrap:wrap;margin-bottom:12px;padding:9px 12px;border-radius:12px;font-size:12.5px;background:color-mix(in srgb,var(--ao-warn) 12%,transparent);color:var(--ao-warn)}',
  '.ao-state{padding:18px 20px;border-radius:16px;background:var(--ao-low);font-size:13px;margin-top:10px}',
  '.ao-state[data-tone=err]{background:color-mix(in srgb,var(--ao-err) 10%,var(--ao-low))}',
  '.ao-state-title{font-weight:600;margin-bottom:6px}',
  '.ao-code{font-family:var(--ao-mono);font-size:12px}',
  '.ao-sec{margin-top:18px;padding:14px 16px;border-radius:16px;background:var(--ao-low);border:1px solid color-mix(in srgb,var(--ao-outline) 42%,transparent)}',
  '.ao-sec-title{margin:0 0 10px;font-size:15px;font-weight:600;display:flex;align-items:center;gap:8px;flex-wrap:wrap}',
  '.ao-sec-count{font-size:12px;font-weight:500;color:var(--ao-subtle)}',
  '.ao-items{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:6px}',
  '.ao-item{display:flex;align-items:baseline;gap:8px;flex-wrap:wrap;font-size:13px;padding:6px 0;border-top:1px dashed color-mix(in srgb,var(--ao-outline) 35%,transparent)}',
  '.ao-item:first-child{border-top:none;padding-top:0}',
  '.ao-tag{flex:none;display:inline-flex;align-items:center;min-height:20px;padding:0 7px;border-radius:6px;font-size:11.5px;font-weight:500;color:var(--ao-onvar);background:color-mix(in srgb,var(--ao-on) 8%,transparent)}',
  '.ao-tag[data-line=memory]{color:var(--ao-primary);background:color-mix(in srgb,var(--ao-primary) 13%,transparent)}',
  '.ao-tag[data-line=drawing]{color:var(--ao-success);background:color-mix(in srgb,var(--ao-success) 13%,transparent)}',
  '.ao-item-title{font-weight:500;color:var(--ao-on);overflow-wrap:anywhere}',
  '.ao-item-detail{color:var(--ao-onvar);overflow-wrap:anywhere}',
  '.ao-item-path{font-family:var(--ao-mono);font-size:11px;color:var(--ao-subtle);overflow-wrap:anywhere}',
  '.ao-empty{font-size:12.5px;color:var(--ao-subtle)}',
  '.ao-lines{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px;margin-top:8px}',
  '.ao-line{padding:10px 12px;border-radius:12px;background:color-mix(in srgb,var(--ao-on) 3%,transparent)}',
  '.ao-line-head{display:flex;align-items:center;gap:8px;flex-wrap:wrap;font-size:13px;font-weight:600}',
  '.ao-line-msg{margin-top:3px;font-size:12px;color:var(--ao-onvar);overflow-wrap:anywhere}',
  '@container (max-width:760px){.ao-lines{grid-template-columns:1fr}}',
  '.ao-feats{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px}',
  '@container (max-width:760px){.ao-feats{grid-template-columns:1fr}}',
  '.ao-feat{padding:10px 12px;border-radius:12px;background:color-mix(in srgb,var(--ao-on) 3%,transparent)}',
  '.ao-feat h3{margin:0 0 6px;font-size:13px;font-weight:600}',
  '.ao-feat ul{margin:0;padding-left:18px;font-size:12.5px;color:var(--ao-onvar);line-height:1.6}',
  '.ao-reports{display:flex;gap:6px;flex-wrap:wrap;margin-bottom:8px}',
  '.ao-rbtn{padding:3px 9px;border-radius:999px;border:1px solid color-mix(in srgb,var(--ao-outline) 60%,transparent);background:transparent;color:var(--ao-onvar);font-size:12px;cursor:pointer;font-family:inherit}',
  '.ao-rbtn[data-active="1"]{color:var(--ao-primary);border-color:color-mix(in srgb,var(--ao-primary) 50%,transparent);background:color-mix(in srgb,var(--ao-primary) 10%,transparent)}',
  '.ao-report{margin:0;padding:12px 14px;border-radius:12px;background:var(--ao-surface);border:1px solid color-mix(in srgb,var(--ao-outline) 35%,transparent);font-family:var(--ao-mono);font-size:12px;line-height:1.6;white-space:pre-wrap;overflow-wrap:anywhere;max-height:520px;overflow:auto}',
  '.ao-ps2{display:flex;gap:6px;flex-wrap:wrap}',
  '.ao-foot{margin-top:14px;font-size:11.5px;color:var(--ao-subtle)}',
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
function label(s) { return STATUS_LABEL[s] || String(s || '未知') }
function tone(s) { if (s === 'completed' || s === 'done' || s === 'ok') return 'ok'; if (s === 'failed' || s === 'interrupted') return 'err'; if (s === 'running' || s === 'queued') return 'pri'; return 'warn' }

function Chip(props) { return h('span', { className: 'ao-chip', 'data-tone': props.tone || undefined }, props.children) }

function OutputsSection({ outputs }) {
  const list = Array.isArray(outputs) ? outputs : []
  const counts = {}
  for (const o of list) counts[o.kind] = (counts[o.kind] || 0) + 1
  const kinds = Object.keys(counts)
  return h('section', { className: 'ao-sec' },
    h('h2', { className: 'ao-sec-title' }, '本轮优化产出', h('span', { className: 'ao-sec-count' }, list.length + ' 项')),
    list.length === 0 ? h('div', { className: 'ao-empty' }, '本轮暂无产出（等待夜间 22:00–05:00 运行或手动强制运行）。') : null,
    kinds.length ? h('div', { className: 'ao-summary', style: { marginBottom: '6px' } }, kinds.map((k) => h(Chip, { key: k, tone: k === 'skill' ? 'ok' : (k === 'dsh-bug' ? 'err' : undefined) }, (KIND_LABEL[k] || k) + ' ' + counts[k]))) : null,
    list.length ? h('ul', { className: 'ao-items' }, list.slice().reverse().slice(0, 80).map((o, i) => h('li', { key: i, className: 'ao-item' },
      h('span', { className: 'ao-tag', 'data-line': o.line }, KIND_LABEL[o.kind] || o.kind),
      h('span', { className: 'ao-item-title' }, o.title || ''),
      o.detail ? h('span', { className: 'ao-item-detail' }, o.detail) : null,
      o.path ? h('span', { className: 'ao-item-path' }, o.path) : null))) : null)
}

function ObservatoryPanel() {
  const [snap, setSnap] = useState(null)
  const [err, setErr] = useState(null)
  const [busy, setBusy] = useState(false)
  const [reportSel, setReportSel] = useState(null)
  const [reportText, setReportText] = useState(null)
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
    fetch(BASE + '/report?date=' + encodeURIComponent(reportSel), { cache: 'no-store' }).then((r) => r.ok ? r.text() : Promise.reject(new Error('HTTP ' + r.status))).then((t) => { if (alive) setReportText(t) }).catch((e) => { if (alive) setReportText('读取失败：' + String((e && e.message) || e)) })
    return () => { alive = false }
  }, [reportSel])

  if (!snap) {
    return h('div', { className: 'ao-root' }, h('div', { className: 'ao-inner' },
      h('header', { className: 'ao-head' }, h('h1', { className: 'ao-title' }, '自动化观察台'), h('button', { className: 'ao-refresh', onClick: () => load(true), disabled: busy }, busy ? '刷新中…' : '手动刷新')),
      err !== null ? h('div', { className: 'ao-state', 'data-tone': 'err' }, h('div', { className: 'ao-state-title' }, '连不上自动化观察台服务'), h('div', null, '地址 ', h('span', { className: 'ao-code' }, BASE + '/observatory'), ' · ', err), h('div', null, '每 10 秒自动重试。')) : h('div', { className: 'ao-state' }, '正在读取运行状态…')))
  }
  const win = snap.window || {}
  const run = snap.run || {}
  const lines = snap.lines || {}
  const mem = lines.memory || {}; const draw = lines.drawing || {}
  const tasks = snap.tasks || { active: [], recent: [], counts: {}, total: 0 }
  const stats = snap.stats || {}
  const reports = (snap.report && snap.report.reports) || []
  const latestDate = snap.report && snap.report.latestDate
  const activeTasks = tasks.active || []
  const features = snap.features || { memory: [], drawing: [] }
  const ps2 = snap.ps2 || { names: [] }
  const shownReport = reportSel && reportText !== null ? reportText : ((snap.report && snap.report.markdown) || '')

  return h('div', { className: 'ao-root' }, h('div', { className: 'ao-inner' },
    h('header', { className: 'ao-head' },
      h('div', null,
        h('div', { className: 'ao-headline' }, h('h1', { className: 'ao-title' }, '自动化观察台'), h('span', { className: 'ao-updated' }, '更新于 ' + fmtTime(snap.generatedAt))),
        h('div', { className: 'ao-summary' },
          h(Chip, { tone: win.active ? 'pri' : undefined }, '夜间窗口 ' + win.start + '–' + win.end + (win.active ? ' · 进行中' : ' · 等待中')),
          h(Chip, { tone: tone(run.status) }, '运行 ' + label(run.status) + (run.id ? ' · ' + run.id : '')),
          h(Chip, { tone: tone(mem.status) }, '记忆线 ' + label(mem.status || 'idle') + ' · ' + (mem.poolSize || win.aiParallel || 10) + ' 路'),
          h(Chip, { tone: tone(draw.status) }, '绘图线 ' + label(draw.status || 'idle') + ' · ' + (draw.poolSize || win.drawingParallel || 10) + ' 路'),
          h(Chip, null, 'AI 调用 ' + (stats.llmCalls || 0) + ' · 并发峰值 ' + (stats.maxInFlight || 0)),
          h('span', { className: 'ao-sep' }, '·'), h('span', null, '数据源 ' + BASE + ' · 每 10 秒自动刷新'))),
      h('button', { className: 'ao-refresh', type: 'button', onClick: () => load(true), disabled: busy }, busy ? '刷新中…' : '手动刷新')),
    err !== null ? h('div', { className: 'ao-banner' }, h('b', null, '连接中断'), h('span', null, BASE + ' · ' + err + ' · 当前显示上次快照')) : null,
    h('section', { className: 'ao-sec' },
      h('h2', { className: 'ao-sec-title' }, '正在进行的优化', h('span', { className: 'ao-sec-count' }, activeTasks.length + ' 项进行中')),
      h('div', { className: 'ao-lines' },
        h('div', { className: 'ao-line' }, h('div', { className: 'ao-line-head' }, h('span', { className: 'ao-tag', 'data-line': 'memory' }, '记忆线'), h(Chip, { tone: tone(mem.status) }, label(mem.status || 'idle')), h('span', { className: 'ao-sec-count' }, '固定 10 路')), h('div', { className: 'ao-line-msg' }, mem.message || '尚未运行')),
        h('div', { className: 'ao-line' }, h('div', { className: 'ao-line-head' }, h('span', { className: 'ao-tag', 'data-line': 'drawing' }, '绘图线'), h(Chip, { tone: tone(draw.status) }, label(draw.status || 'idle')), h('span', { className: 'ao-sec-count' }, '固定 10 路')), h('div', { className: 'ao-line-msg' }, draw.message || '尚未运行'))),
      activeTasks.length === 0 ? h('div', { className: 'ao-empty', style: { marginTop: '10px' } }, '当前没有正在运行的优化任务。') : h('ul', { className: 'ao-items', style: { marginTop: '10px' } }, activeTasks.slice(0, 40).map((t) => h('li', { key: t.id, className: 'ao-item' }, h('span', { className: 'ao-tag', 'data-line': t.line }, t.line === 'memory' ? '记忆' : '绘图'), h('span', { className: 'ao-item-title' }, t.title || t.id), h('span', { className: 'ao-item-detail' }, (label(t.status) || '') + (t.startedAt ? ' · 开始 ' + fmtTime(t.startedAt) : '') + (t.detail ? ' · ' + t.detail : ''))))),
      activeTasks.length > 40 ? h('div', { className: 'ao-empty' }, '…其余 ' + (activeTasks.length - 40) + ' 项') : null),
    h(OutputsSection, { outputs: snap.outputs }),
    h('section', { className: 'ao-sec' },
      h('h2', { className: 'ao-sec-title' }, '每日报表', h('span', { className: 'ao-sec-count' }, latestDate ? '最新 ' + latestDate : '暂无')),
      reports.length ? h('div', { className: 'ao-reports' }, reports.slice(0, 14).map((r) => h('button', { key: r.date, type: 'button', className: 'ao-rbtn', 'data-active': (!reportSel && r.date === latestDate) || reportSel === r.date ? '1' : '0', onClick: () => setReportSel(r.date === latestDate ? null : r.date) }, r.date))) : null,
      shownReport ? h('pre', { className: 'ao-report' }, shownReport) : h('div', { className: 'ao-empty' }, '还没有日报。夜间 22:00–05:00 运行结束后会写入 reports/<日期>.md。')),
    h('section', { className: 'ao-sec' },
      h('h2', { className: 'ao-sec-title' }, '两条线功能清单'),
      h('div', { className: 'ao-feats' },
        h('div', { className: 'ao-feat' }, h('h3', null, '记忆 → 技能线'), h('ul', null, (features.memory || []).map((x, i) => h('li', { key: i }, x)))),
        h('div', { className: 'ao-feat' }, h('h3', null, '今日绘图 → 技能 / PS2 工具线'), h('ul', null, (features.drawing || []).map((x, i) => h('li', { key: i }, x)))))),
    h('section', { className: 'ao-sec' },
      h('h2', { className: 'ao-sec-title' }, 'PS2（pstool）工具清单', h('span', { className: 'ao-sec-count' }, (ps2.count || 0) + ' 个 · 每次提示词注入')),
      h('div', { className: 'ao-ps2' }, (ps2.names || []).map((n) => h('span', { key: n, className: 'ao-tag' }, 'pstool ' + n))),
      h('div', { className: 'ao-empty', style: { marginTop: '8px' } }, '每次提示词输入时先阅读 PS2 工具清单；可联网且 pstool 能快速执行时优先用 PS2 工具。清单生成于 ' + (ps2.generatedAt || '—'))),
    h('div', { className: 'ao-foot' }, '状态目录 ' + (snap.stateDir || '') + ' · 只读展示；运行由 systemd 夜间 22:00 触发，05:00 截止并生成日报。')))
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

module.exports = { inject: ['slots'], apply }
return module.exports; } });
