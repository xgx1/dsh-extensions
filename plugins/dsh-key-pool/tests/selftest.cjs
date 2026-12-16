/* dsh-key-pool 自检：不依赖浏览器，验证 client bundle 的模块契约、slot 注册与样式令牌。 */
const assert = require('node:assert')
const fs = require('node:fs')
const path = require('node:path')

const fakeReact = {
  createElement: (type, props, ...kids) => ({ type, props, kids }),
  useState: (v) => [v, () => {}],
  useEffect: () => {},
  useCallback: (f) => f,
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

// 顶部「用量总览」：7 项指标文案 + 响应式样式 + 聚合函数。
for (const label of ['本小时用量', '上小时用量', '本日用量', '本日预计用量', '昨日用量', '剩余额度', '预计本月消耗额度']) {
  assert.ok(src.includes(label), 'overview label: ' + label)
}
assert.ok(src.includes('usageSummary'), 'reads auto-router usageSummary')
assert.ok(css.includes('.kp-overview') && css.includes('.kp-ov-kpis') && css.includes('.kp-chip'), 'overview styles present')
const t = loaded.exports.__test
assert.equal(t.fmtTokens(423405), '42.3 万', 'fmtTokens 万')
assert.equal(t.fmtTokens(278625189), '2.79 亿', 'fmtTokens 亿')
assert.equal(t.fmtTokens(999), '999', 'fmtTokens small')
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
