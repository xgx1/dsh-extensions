/* dsh-view-panel 自检：不依赖浏览器，验证 client bundle 的模块契约、slot 注册与 iframe 目标。 */
const assert = require('node:assert')

const fakeReact = {
  createElement: (type, props, ...kids) => ({ type, props, kids }),
}

let loaded = null
global.window = { __ModuleLoader__: { load: ({ id, factory }) => { loaded = { id, exports: factory((n) => (n === 'react' ? fakeReact : {})) } } } }
require('../lib/client.js')

assert.equal(loaded.id, 'dsh-view-panel', 'module id')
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
assert.equal(seen[0].opts.key, 'dsh-view')
assert.equal(seen[1].opts.name, 'sidebar.panellist')
assert.equal(seen[1].opts.id, 'dsh-view')
assert.equal(seen[1].opts.order, 15)
assert.equal(seen[1].opts.label(), '观察台')

// 面板组件能产出 iframe，指向 dsh-view 的 10005 端口（不挂载）
const tree = seen[0].render()
assert.equal(typeof tree.type, 'function', 'panel element wraps the panel component')
const root = tree.type(tree.props)
assert.equal(root.type, 'div')
const frame = root.kids[0]
assert.equal(frame.type, 'iframe')
assert.equal(frame.props.src, 'http://127.0.0.1:10005/')
assert.equal(frame.props.title, 'DSH 观察台')
assert.equal(frame.props.style.border, 0)

// 侧边栏图标能拿到 size 并渲染 svg
const iconEl = seen[1].render({ size: 20 })
assert.equal(typeof iconEl.type, 'function', 'icon element wraps the icon component')
const svg = iconEl.type(iconEl.props)
assert.equal(svg.type, 'svg')
assert.equal(svg.props.width, 20)

// 已就位时不重复注册
const seatedSeen = []
loaded.exports.apply({
  slots: {
    entries: (slot) => slot === 'main'
      ? [{ options: { key: 'dsh-view' } }]
      : [{ options: { id: 'dsh-view' } }],
    inject: (_slot, fn) => fn(),
    register: (opts) => { seatedSeen.push(opts); return opts },
  },
})
assert.equal(seatedSeen.length, 0, 'no duplicate registration')

console.log('SELFTEST OK:', JSON.stringify(seen.map((s) => s.opts)))
