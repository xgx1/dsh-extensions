/* dsh-key-pool 自检：不依赖浏览器，验证 client bundle 的模块契约、slot 注册与样式令牌。 */
const assert = require('node:assert')
const fs = require('node:fs')
const path = require('node:path')

const fakeReact = {
  createElement: (type, props, ...kids) => ({ type, props, kids }),
  useState: (v) => [v, () => {}],
  useEffect: () => {},
  useCallback: (f) => f,
  useRef: (v) => ({ current: v }),
}

// 最小 DOM：只够 installStyles 挂一个 <style> 并读回内容。
const appended = []
const styleEl = { textContent: '', attrs: {}, setAttribute(k, v) { this.attrs[k] = v } }
global.document = {
  head: { querySelector: () => null, appendChild: (el) => { appended.push(el) } },
  createElement: () => styleEl,
}

let loaded = null
global.window = { __ModuleLoader__: { load: ({ id, factory }) => { loaded = { id, exports: factory((n) => (n === 'react' ? fakeReact : {})) } } } }
require('../lib/client.js')

assert.equal(loaded.id, 'dsh-key-pool', 'module id')
assert.ok(Array.isArray(loaded.exports.inject), 'inject is an array')
assert.equal(typeof loaded.exports.apply, 'function', 'apply is a function')

const seen = []
const ctx = {
  slots: {
    entries: () => [],
    inject: (_slot, fn) => fn(),
    register: (opts, render) => { seen.push({ opts, render }); return opts },
  },
}
loaded.exports.apply(ctx)

assert.equal(seen.length, 2, 'registers two slots, got ' + seen.length)
assert.equal(seen[0].opts.name, 'main')
assert.equal(seen[0].opts.key, 'key-pool')
assert.equal(seen[1].opts.name, 'sidebar.panellist')
assert.equal(seen[1].opts.order, 14)

// 样式只注入一次，并且挂到 head 上。
assert.equal(appended.length, 1, 'injects one style tag, got ' + appended.length)
const css = appended[0].textContent
assert.ok(css.includes('.kp-root'), 'style contains panel root rule')
assert.ok(css.includes('container-type:inline-size'), 'style uses container queries')
assert.ok(css.includes('@container (max-width:1260px)'), 'style has compact breakpoint')
assert.ok(css.includes('@container (max-width:1120px)'), 'style stacks member rows when narrow')
assert.ok(css.includes('@container (max-width:640px)'), 'style has phone breakpoint')
assert.ok(css.includes('.kp-collapse-btn') && css.includes('.kp-mini-btn'), 'collapse controls styled')
assert.ok(css.includes('.kp-pool-heading') && css.includes('.kp-notice-text'), 'pool heading group + clamped notice styled')

// 颜色必须来自主题角色令牌：只允许 light-dark() 兜底里出现十六进制。
const withoutFallbacks = css.replace(/light-dark\(#[0-9a-f]{6},#[0-9a-f]{6}\)/gi, '')
assert.ok(!/#[0-9a-f]{6}/i.test(withoutFallbacks), 'no raw hex colors outside token fallbacks')
const tokenRefs = (css.match(/var\(--md-sys-color-[a-z-]+[,)]/g) || []).length
assert.ok(tokenRefs >= 10, 'uses theme color roles, got ' + tokenRefs)
assert.ok(!/transition|animation|backdrop-filter/.test(css), 'no motion or backdrop effects')

// 面板组件能产出元素树（不挂载）
const tree = seen[0].render()
assert.equal(typeof tree.type, 'function', 'panel element wraps the panel component')
// 侧边栏图标能拿到 size 并渲染 svg
const iconEl = seen[1].render({ size: 20 })
assert.equal(typeof iconEl.type, 'function', 'icon element wraps the icon component')
const svg = iconEl.type(iconEl.props)
assert.equal(svg.type, 'svg')
assert.equal(svg.props.width, 20)

// 源码层面的契约：状态地址跟随 GUI 端口、轮询间隔固定。
const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'client.js'), 'utf8')
assert.ok(src.includes("'10001': '10003'") && src.includes("'10002': '10004'"), 'router port mapping')
assert.ok(src.includes('const POLL_MS = 3000'), 'poll interval')
assert.ok(src.includes("data-amounts"), 'usage grid adapts to amount columns')

// 顶部「用量总览」：8 项 token 指标 + 折线图 + 响应式样式 + 聚合函数。
for (const label of ['本小时用量', '上小时用量', '本日用量', '本日预计用量', '昨日用量', '本月用量', '上月用量', '预计本月总用量', '剩余额度', '预计本月消耗额度', '每日用量曲线', '调用指标']) {
  assert.ok(src.includes(label), 'overview label: ' + label)
}
for (const label of ['输入 token', '输出 token', '缓存命中率', '换 key 转移率', '换模型转移率', '访问失败率', '上游访问失败率']) {
  assert.ok(src.includes(label), 'metrics label: ' + label)
}
assert.ok(src.includes('usageSummary'), 'reads auto-router usageSummary')
assert.ok(src.includes('usage.daily'), 'line chart reads usageSummary.daily')
assert.ok(css.includes('.kp-overview') && css.includes('.kp-ov-kpis') && css.includes('.kp-chip') && css.includes('.kp-metrics-grid') && css.includes('.kp-metric'), 'overview styles present')
assert.ok(css.includes('.kp-chart-card') && css.includes('.kp-chart-svg') && css.includes('.kp-chart-line'), 'daily chart styles present')
const t = loaded.exports.__test
assert.equal(t.fmtTokens(423405), '0.000423 B', 'fmtTokens small in B')
assert.equal(t.fmtTokens(278625189), '0.279 B', 'fmtTokens in B')
assert.equal(t.fmtTokens(999), '0.000000999 B', 'fmtTokens sub-million in B')
assert.equal(t.fmtTokens(400000000), '0.4 B', 'fmtTokens trims trailing zeros')
assert.equal(t.fmtTokens(250000000), '0.25 B', 'fmtTokens keeps fractional B')
assert.equal(t.fmtTokens(0), '0 B', 'fmtTokens zero in B')
assert.equal(t.fmtTokens(null), '—', 'fmtTokens null')
assert.equal(t.fmtTokensExact(398860933), '0.398860933 B', 'fmtTokensExact keeps token precision in B')
assert.equal(t.fmtRate(0.4444), '44.4%', 'fmtRate rounds to one decimal')
assert.equal(t.fmtRate(0.3), '30%', 'fmtRate trims trailing zeros')
assert.equal(t.fmtRate(null), '—', 'fmtRate null')
assert.equal(t.fmtRate(undefined), '—', 'fmtRate undefined')
assert.equal(t.niceCeil(423405), 500000, 'niceCeil rounds up to 5e5')
assert.equal(t.niceCeil(760000000), 1000000000, 'niceCeil rounds up to 1e9')
assert.equal(t.niceCeil(0), 0, 'niceCeil zero')
const series = t.chartSeries([{ date: '2026-12-15', tokens: 0 }, { date: '2026-12-16', tokens: null }, { date: '2026-12-17', tokens: '1200' }])
assert.deepEqual(series, [{ date: '2026-12-15', tokens: 0 }, { date: '2026-12-16', tokens: null }, { date: '2026-12-17', tokens: 1200 }], 'chartSeries normalizes daily points')

// 总览组件树：8 项指标（上月未覆盖显示 —）与近 30 天折线（断点分段、面积、悬停点）。
const daily = []
for (let i = 0; i < 30; i++) {
  const tokens = i < 5 ? null : i === 12 ? null : 1000 * (i + 1)
  daily.push({ date: '2026-12-' + String(i + 1).padStart(2, '0'), tokens })
}
const ov = t.UsageOverview({
  snap: { usageSummary: { hour: 10, prevHour: 20, today: 30, todayForecast: 40, yesterday: 50, month: 6000000, prevMonth: null, monthForecast: 12000000, daily, trackingSince: '2026-12-15T10:00:00.000Z' } },
  pools: [],
})
const flat = []
const walk = (node) => {
  if (Array.isArray(node)) { node.forEach(walk); return }
  if (!node || typeof node !== 'object') return
  flat.push(node)
  if (typeof node.type === 'function') { walk(node.type(node.props)); return }
  walk(node.kids)
}
walk(ov)
const kpiLabels = flat.filter((n) => n.props && n.props.className === 'kp-kpi-label').map((n) => n.kids.join(''))
for (const l of ['本月用量', '上月用量', '预计本月总用量']) assert.ok(kpiLabels.includes(l), 'renders month kpi: ' + l)
assert.ok(flat.some((n) => n.props && n.props.className === 'kp-ov-empty' && n.kids[0].includes('未提供调用指标')), 'missing metrics renders fallback note')
const kpiCards = flat.filter((n) => n.props && n.props.className === 'kp-kpi')
const prevCard = kpiCards.find((c) => JSON.stringify(c.kids).includes('上月用量'))
assert.ok(prevCard && prevCard.kids.some((k) => k.props && k.props.className === 'kp-kpi-value' && k.kids[0] === '—'), 'uncovered previous month renders dash')
const chartSvg = flat.find((n) => n.type === 'svg')
assert.ok(chartSvg && chartSvg.props.className === 'kp-chart-svg', 'renders daily chart svg')
const linePaths = flat.filter((n) => n.type === 'path' && n.props && n.props.className === 'kp-chart-line')
assert.equal(linePaths.length, 2, 'null days split the line into two segments')
assert.ok(linePaths.every((p) => p.props.d.includes('L')), 'line segments join consecutive days')
const areaPaths = flat.filter((n) => n.type === 'path' && n.props && n.props.className === 'kp-chart-area')
assert.equal(areaPaths.length, 2, 'area path per non-empty segment')
const hits = flat.filter((n) => n.type === 'circle' && n.props && n.props.className === 'kp-chart-hit')
assert.equal(hits.length, 24, 'hover target per non-null day')

// 调用指标：7 项本日值 + 本小时/本月副值，缺 metrics 时回退提示。
const metricBlock = {
  hour: { inputTokens: 1000, outputTokens: 200, cacheReadTokens: 600, cacheHitRate: 0.6, requests: 2, failedRequests: 0, accessFailureRate: 0, keySwitches: 1, keySwitchRate: 0.5, modelSwitches: 0, modelSwitchRate: 0, upstreamAttempts: 2, upstreamFailures: 1, upstreamFailureRate: 0.5 },
  today: { inputTokens: 900000, outputTokens: 250000000, cacheReadTokens: 400000, cacheHitRate: 0.4444, requests: 10, failedRequests: 2, accessFailureRate: 0.2, keySwitches: 3, keySwitchRate: 0.3, modelSwitches: 1, modelSwitchRate: 0.1, upstreamAttempts: 20, upstreamFailures: 5, upstreamFailureRate: 0.25 },
  month: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheHitRate: 0, requests: 0, failedRequests: 0, accessFailureRate: 0, keySwitches: 0, keySwitchRate: 0, modelSwitches: 0, modelSwitchRate: 0, upstreamAttempts: 0, upstreamFailures: 0, upstreamFailureRate: null },
}
const ovMetrics = t.UsageOverview({ snap: { usageSummary: { hour: 10, today: 20, month: 30, daily, metrics: metricBlock } }, pools: [] })
const flatMetrics = []
const walkMetrics = (node) => {
  if (Array.isArray(node)) { node.forEach(walkMetrics); return }
  if (!node || typeof node !== 'object') return
  flatMetrics.push(node)
  if (typeof node.type === 'function') { walkMetrics(node.type(node.props)); return }
  walkMetrics(node.kids)
}
walkMetrics(ovMetrics)
const metricLabels = flatMetrics.filter((n) => n.props && n.props.className === 'kp-kpi-label').map((n) => n.kids.join(''))
for (const l of ['输入 token', '输出 token', '缓存命中率', '换 key 转移率', '换模型转移率', '访问失败率', '上游访问失败率']) assert.ok(metricLabels.includes(l), 'renders metric: ' + l)
const metricValues = flatMetrics.filter((n) => n.props && n.props.className === 'kp-metric-value').map((n) => n.kids.join(''))
assert.ok(metricValues.includes('0.0009 B') && metricValues.includes('0.25 B'), 'renders input/output tokens')
assert.ok(metricValues.includes('44.4%') && metricValues.includes('30%') && metricValues.includes('10%') && metricValues.includes('20%') && metricValues.includes('25%'), 'renders rates')
assert.equal(flatMetrics.filter((n) => n.props && n.props.className === 'kp-metric-sub').length, 7, 'each metric has hour/month subtext')

// 折叠态：总览只留标题行（不渲染 KPI 与图），折叠按钮带 aria-expanded。
const ovCollapsed = t.UsageOverview({
  snap: { usageSummary: { hour: 1, daily } },
  pools: [],
  collapsed: true,
  onToggle: () => {},
})
const flatCollapsed = []
const walkCollapsed = (node) => {
  if (Array.isArray(node)) { node.forEach(walkCollapsed); return }
  if (!node || typeof node !== 'object') return
  flatCollapsed.push(node)
  if (typeof node.type === 'function') { walkCollapsed(node.type(node.props)); return }
  walkCollapsed(node.kids)
}
walkCollapsed(ovCollapsed)
assert.equal(flatCollapsed.filter((n) => n.props && n.props.className === 'kp-kpi').length, 0, 'collapsed overview hides kpis')
assert.equal(flatCollapsed.filter((n) => n.props && n.props.className === 'kp-chart-card').length, 0, 'collapsed overview hides chart')
assert.equal(flatCollapsed.filter((n) => n.props && n.props.className === 'kp-metrics').length, 0, 'collapsed overview hides metrics')
const ovBtn = flatCollapsed.find((n) => n.props && n.props.className === 'kp-collapse-btn')
assert.ok(ovBtn && ovBtn.props['aria-expanded'] === 'false', 'collapsed overview toggle reports aria-expanded=false')
assert.ok(flatCollapsed.some((n) => n.props && n.props.className === 'kp-ov-title' && n.kids[0] === '用量总览'), 'collapsed overview keeps title')
const sample = [{
  id: 'ocgo', label: 'OpenCode Go（3 个 org）',
  members: [{ id: 'ocgo-1', usage: { status: 'ok', windows: [
    { key: 'rolling', label: '5 小时', usedPct: 15, resetsAt: '2026-12-16T12:25:06.000Z' },
    { key: 'weekly', label: '本周', usedPct: 44, resetsAt: '2026-12-21T00:00:00.000Z' },
    { key: 'monthly', label: '本月', usedPct: 35, resetsAt: '2027-01-08T05:45:53.000Z' },
  ] } }],
}, {
  id: 'odgo', label: 'OpenDesign Go（2 个订阅）',
  members: [{ id: 'odgo-1', usage: { status: 'ok', windows: [
    { key: '5h', label: '5 小时', usedPct: 21, remaining: 39239, limit: 50000, unit: 'credits', resetsAt: '2026-12-16T12:15:32.101Z' },
    { key: '7d', label: '7 天', usedPct: 70, remaining: 44616, limit: 150000, unit: 'credits', resetsAt: '2026-12-21T16:15:32.101Z' },
  ] } }],
}]
const q = t.poolQuotaSummary(sample, Date.parse('2026-12-16T11:00:00Z'))
assert.equal(q.tightest.length, 2, 'two pools have quota chips')
assert.equal(q.tightest[0].poolName, 'OpenCode Go', 'pool label strips parenthetical')
assert.equal(q.tightest[0].windowKey, 'weekly', 'tightest window picked (lowest remaining)')
assert.equal(Math.round(q.tightest[0].remPct), 56, 'remaining pct')
assert.equal(q.forecasts[0].windowKey, 'monthly', 'forecast prefers monthly window')
assert.ok(q.forecasts[0].forecastPct > 100, 'monthly projection exceeds 100 at current pace')
assert.equal(q.tightest[1].windowKey, '7d', 'second pool tightest is 7d credits')
assert.equal(q.forecasts[1].windowKey, '7d', 'second pool forecast falls back to longest window')
assert.ok(q.forecasts[1].forecastPct > Math.round(q.tightest[1].usedPct), 'forecast extrapolates beyond current used pct')

console.log('SELFTEST OK:', JSON.stringify(seen.map((s) => s.opts)))
