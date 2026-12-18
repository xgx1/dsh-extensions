/* dsh-view-panel — 浏览器半边（手写 CJS，走 shell 的 __ModuleLoader__ 契约）。 */
window.__ModuleLoader__.load({ id: 'dsh-view-panel', factory: (require) => {
var module = { exports: {} }; var exports = module.exports;

const React = require('react')
const h = React.createElement

const PANEL_ID = 'dsh-view'
const PANEL_ORDER = 15
function viewHost() {
  try {
    const host = window.location && window.location.hostname
    if (host) return host
  } catch (e) { /* 取不到 location 时回环兜底 */ }
  return '127.0.0.1'
}
const VIEW_URL = 'http://' + viewHost() + ':10005/'

const S = {
  root: { display: 'flex', flexDirection: 'column', flex: '1 1 auto', width: '100%', height: '100%', minHeight: 0, background: '#0f1115' },
  frame: { display: 'block', flex: '1 1 auto', width: '100%', minHeight: 0, border: 0, background: '#0f1115' },
}

function ViewPanel() {
  return h('div', { style: S.root, 'data-dsh-plugin': 'dsh-view-panel' },
    h('iframe', {
      src: VIEW_URL,
      title: 'DSH 观察台',
      style: S.frame,
      referrerPolicy: 'no-referrer',
    }))
}

function ViewIcon(props) {
  const size = (props && props.size) || 18
  return h('svg', {
    viewBox: '0 0 20 20', width: size, height: size, fill: 'none', stroke: 'currentColor',
    strokeWidth: 1.65, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true', focusable: 'false',
  },
    h('rect', { x: 2.5, y: 3.5, width: 15, height: 10, rx: 1.6 }),
    h('path', { d: 'M7 16.5h6' }),
    h('path', { d: 'M10 13.5v3' }),
    h('path', { d: 'M5.2 8.7h2.1l1.2-2.2 1.9 4.1 1.2-1.9h3.2' }))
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
      () => h(ViewPanel),
    ))
  }
  if (!seated(ctx, 'sidebar.panellist', 'id', PANEL_ID)) {
    ctx.slots.inject('sidebar.panellist', () => ctx.slots.register(
      { name: 'sidebar.panellist', id: PANEL_ID, order: PANEL_ORDER, label: () => '观察台' },
      (props) => h(ViewIcon, props),
    ))
  }
}

module.exports = { inject: ['slots'], apply }
return module.exports; } });
