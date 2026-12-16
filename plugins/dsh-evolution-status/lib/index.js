// dsh-evolution-status — host 半边。
// 只读采集 8 个自进化工具的本机状态，并在 127.0.0.1 上提供 GET /status JSON；
// 浏览器半边（lib/client.js）轮询该端点渲染侧边栏「自进化」面板。
import http from 'node:http'
import { collectStatus, DEFAULT_PORT } from './collector.js'

export const name = 'dsh-evolution-status'
export { DEFAULT_PORT }

function parsePort(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback
  const n = typeof value === 'number' ? value : Number(String(value).trim())
  if (!Number.isInteger(n) || n < 0 || n > 65535) return fallback
  return n
}

export function resolveConfig(rawConfig) {
  const raw = rawConfig && typeof rawConfig === 'object' ? rawConfig : {}
  const envPort = process.env.DSH_EVOLUTION_STATUS_PORT
  const port = parsePort(raw.port !== undefined ? raw.port : envPort, DEFAULT_PORT)
  const host = typeof raw.host === 'string' && raw.host.trim() !== '' ? raw.host.trim() : '127.0.0.1'
  return { host, port }
}

function setCors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*')
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS')
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type')
  res.setHeader('Cache-Control', 'no-store')
}

function sendJson(res, statusCode, body) {
  const text = JSON.stringify(body)
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(text),
  })
  res.end(text)
}

export function createStatusServer(options = {}) {
  const collect = typeof options.collect === 'function' ? options.collect : collectStatus
  const logger = options.logger || console
  return http.createServer((req, res) => {
    setCors(res)
    try {
      const method = req.method || 'GET'
      if (method === 'OPTIONS') { res.writeHead(204); res.end(); return }
      if (method !== 'GET') { sendJson(res, 405, { ok: false, error: 'method not allowed' }); return }
      let pathname = '/'
      try { pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname } catch { pathname = '/' }
      if (pathname === '/status') {
        try {
          const payload = collect()
          sendJson(res, 200, payload)
        } catch (e) {
          const msg = String((e && e.message) || e)
          if (logger && typeof logger.error === 'function') logger.error('[dsh-evolution-status] collect failed:', msg)
          sendJson(res, 500, { ok: false, error: msg })
        }
        return
      }
      if (pathname === '/health') {
        sendJson(res, 200, { ok: true, name: 'dsh-evolution-status', at: Date.now() })
        return
      }
      sendJson(res, 404, { ok: false, error: 'not found' })
    } catch (e) {
      const msg = String((e && e.message) || e)
      try {
        if (!res.headersSent) sendJson(res, 500, { ok: false, error: msg })
        else res.end()
      } catch { /* ignore */ }
    }
  })
}

export function startStatusServer(rawConfig, deps = {}) {
  const config = resolveConfig(rawConfig)
  const logger = deps.logger || console
  const server = createStatusServer({ ...deps, logger })
  let listenError = null
  let closed = false
  server.on('error', (err) => {
    listenError = err
    const code = err && err.code ? ' [' + err.code + ']' : ''
    if (logger && typeof logger.error === 'function') {
      logger.error('[dsh-evolution-status] http server 不可用' + code + '（' + config.host + ':' + config.port + '）：' + String((err && err.message) || err) + '；面板将无法读取状态，宿主其余功能不受影响')
    }
  })
  try {
    server.listen(config.port, config.host, () => {
      const addr = server.address()
      const actualPort = addr && typeof addr === 'object' ? addr.port : config.port
      if (logger && typeof logger.log === 'function') {
        logger.log('[dsh-evolution-status] 状态服务已启动：http://' + config.host + ':' + actualPort + '/status')
      }
    })
  } catch (err) {
    listenError = err
    if (logger && typeof logger.error === 'function') {
      logger.error('[dsh-evolution-status] http server 启动失败：' + String((err && err.message) || err))
    }
  }
  const close = () => new Promise((resolve) => {
    if (closed) { resolve(); return }
    closed = true
    if (!server.listening) { resolve(); return }
    try { server.close(() => resolve()) } catch { resolve() }
    try { if (typeof server.closeAllConnections === 'function') server.closeAllConnections() } catch { /* ignore */ }
  })
  return { config, server, close, get error() { return listenError }, get listening() { return server.listening } }
}

export function apply(ctx, rawConfig) {
  const handle = startStatusServer(rawConfig, {})
  const dispose = () => { closeHandle(handle) }
  let registered = false
  if (ctx && typeof ctx.effect === 'function') {
    try {
      ctx.effect(() => dispose, 'dsh-evolution-status: http')
      registered = true
    } catch { /* fall through to ctx.on */ }
  }
  if (!registered && ctx && typeof ctx.on === 'function') {
    try { ctx.on('dispose', dispose); registered = true } catch { /* ignore */ }
  }
  if (!registered) {
    process.once('exit', dispose)
  }
}

function closeHandle(handle) {
  try { Promise.resolve(handle.close()).catch(() => {}) } catch { /* ignore */ }
}
