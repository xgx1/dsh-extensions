/**
 * dsh-view-panel — host half.
 * 面板数据由浏览器半边用 iframe 直接加载本地 dsh-view（127.0.0.1:10005/），
 * 宿主侧只需要一个能插进 profile roster 的条目，不注册服务或路由。
 */
export const name = 'dsh-view-panel'

export function apply() { /* 浏览器半边承担全部工作 */ }
