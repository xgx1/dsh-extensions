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

console.log('SELFTEST OK:', JSON.stringify(seen.map((s) => s.opts)))
