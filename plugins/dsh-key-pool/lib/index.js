/**
 * dsh-key-pool — host half.
 * 面板数据由浏览器半边直接向本地 auto-router（127.0.0.1:5099/status）取，
 * 宿主侧只需要一个能插进 profile roster 的条目，不注册服务或路由。
 */
export const name = 'dsh-key-pool'

export function apply() { /* 浏览器半边承担全部工作 */ }
