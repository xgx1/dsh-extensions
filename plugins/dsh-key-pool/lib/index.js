/**
 * dsh-key-pool — host half.
 * 面板数据由浏览器半边直接向本地 auto-router 的 /status 取（端口随 GUI 实例：
 * 主实例 10001→10003、梨子 10002→10004；Windows 3080 也走 10003，见 lib/client.js），
 * 宿主侧只需要一个能插进 profile roster 的条目，不注册服务或路由。
 */
export const name = 'dsh-key-pool'

export function apply() { /* 浏览器半边承担全部工作 */ }
