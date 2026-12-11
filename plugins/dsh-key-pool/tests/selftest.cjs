/* dsh-key-pool 自检：不依赖浏览器，验证 client bundle 的模块契约与 slot 注册。 */
const assert = require('node:assert')

const fakeReact = {
  createElement: (type, props, ...kids) => ({ type, props, kids }),
  useState: (v) => [v, () => {}],
  useEffect: () => {},
  useCallback: (f) => f,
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

// 面板组件能产出元素树（不挂载）
const tree = seen[0].render()
assert.equal(typeof tree.type, 'function', 'panel element wraps the panel component')
// 侧边栏图标能拿到 size 并渲染 svg
const iconEl = seen[1].render({ size: 20 })
assert.equal(typeof iconEl.type, 'function', 'icon element wraps the icon component')
const svg = iconEl.type(iconEl.props)
assert.equal(svg.type, 'svg')
assert.equal(svg.props.width, 20)

// 空快照也不炸：模拟 fetch 失败路径由组件内部兜住，这里只验 props 形状
console.log('SELFTEST OK:', JSON.stringify(seen.map((s) => s.opts)))