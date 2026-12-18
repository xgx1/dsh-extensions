// 自动化观察台：读取 ~/.dsh/auto-evolution 下的运行状态与日报，提供只读 JSON/文本 HTTP 服务。
import fs from 'node:fs'
import path from 'node:path'
import http from 'node:http'
import os from 'node:os'
import { parseWindow, isInWindow, nextBoundary, resolveStateDir, readJson, nowIso } from '../orchestrator/lib/state.mjs'
import { readPs2Catalog } from '../orchestrator/lib/ps2.mjs'

export const DEFAULT_PORT = 10030
export const FEATURES = {
  memory: [
    '读取全部记忆：用户记忆 + 各项目 peer 记忆（OpenViking memories 目录，逐文件哈希）',
    '记忆归档：新增/更新的记忆文件复制进 runs/<run>/memory-archive 并写索引',
    '候选只取规则类记忆（rules/preferences/tools/skills/identity|profile|soul）+ 带明确规则结构的 experience；events/trajectories/entities/cases 只归档不判定',
    '固定 10 路并行 AI 判定：规则/技能材料 vs 其他',
    '规则/技能材料 → SKILL.md 先写 staging 待审，经质量评分与相似度去重；按配置上限自动发布，其余留待人工审阅',
    '发布落点：项目相关 <项目>/.dsh/skills/，通用 ~/projects/my-skills/_auto/；支持 skills list/publish/reject/retire 回滚',
  ],
  drawing: [
    '只扫明确绘图目录（默认不扫 ~/Pictures，且忽略 Screenshots 目录）；缺少 prompt/model 元数据时跳过分析、不发起调用',
    '固定 10 路并行：10 个分析视角各恰好 1 次调用（不多不少）',
    '每个视角按自己的关注点从今日产物里挑最相关的前 N 个；视角：提示词/参数/预处理/失败重试/成本速度/技能沉淀/DSH 问题/pstool 工具链/归档命名/质量评估',
    '产出：技能先入 staging 待审；pstool(PS2) 工具提案、DSH bug、其他问题跨视角去重后记录',
    '每次提示词注入 PS2(pstool) 工具清单；可联网且更快时优先用 pstool',
  ],
}

export function resolveObservatoryConfig(rawConfig = {}) {
  const raw = rawConfig && typeof rawConfig === 'object' ? rawConfig : {}
  const envPort = process.env.DSH_AUTO_EVOLUTION_PORT
  const n = Number(raw.port !== undefined ? raw.port : envPort)
  const port = Number.isInteger(n) && n > 0 && n < 65536 ? n : DEFAULT_PORT
  const host = typeof raw.host === 'string' && raw.host.trim() ? raw.host.trim() : '127.0.0.1'
  const stateDir = raw.stateDir || resolveStateDir()
  return { host, port, stateDir }
}

function safeRead(file, max = 40000) {
  try { return fs.readFileSync(file, 'utf8').slice(0, max) } catch { return null }
}

// 把候审/已发布技能登记表里的描述与范围补进产出条目，观察台才能显示摘要与徽章（只读，不改 state）。
function enrichOutputs(outputs, stateDir) {
  if (!outputs.length) return outputs
  const stagedReg = readJson(path.join(stateDir, 'staged-skills.json'), {}) || {}
  const generatedReg = readJson(path.join(stateDir, 'generated-skills.json'), {}) || {}
  const staged = stagedReg.items && typeof stagedReg.items === 'object' ? stagedReg.items : {}
  const generated = generatedReg.skills && typeof generatedReg.skills === 'object' ? generatedReg.skills : {}
  return outputs.map((o) => {
    if (!o || (o.kind !== 'staged' && o.kind !== 'skill')) return o
    const meta = o.kind === 'staged' ? staged[o.title] : generated[o.title]
    if (!meta || typeof meta !== 'object') return o
    return {
      ...o,
      description: o.description || meta.description || '',
      scope: o.scope || meta.scope || null,
      projectPath: o.projectPath || meta.projectPath || null,
    }
  })
}

export function collectObservatory({ stateDir = resolveStateDir(), now = new Date() } = {}) {
  const config = readJson(path.join(stateDir, 'config.json'), {}) || {}
  const win = parseWindow(config)
  const state = readJson(path.join(stateDir, 'state.json'), null)
  const active = isInWindow(now, win)
  const tasks = Array.isArray(state?.tasks) ? state.tasks : []
  const rawOutputs = Array.isArray(state?.outputs) ? state.outputs : []
  const outputs = enrichOutputs(rawOutputs, stateDir)
  const taskCounts = {}
  for (const t of tasks) taskCounts[t.status] = (taskCounts[t.status] || 0) + 1
  const activeTasks = tasks.filter((t) => t.status === 'running' || t.status === 'queued')
  const recentTasks = tasks.filter((t) => t.status !== 'running' && t.status !== 'queued').slice(-30).reverse()
  const reportsDir = path.join(stateDir, 'reports')
  let reportFiles = []
  try { reportFiles = fs.readdirSync(reportsDir).filter((f) => /^\d{4}-\d{2}-\d{2}\.md$/.test(f)).sort().reverse() } catch { /* none */ }
  let latestDate = state?.report?.latest?.date || (reportFiles[0] ? reportFiles[0].replace(/\.md$/, '') : null)
  let latestMarkdown = null
  if (latestDate) latestMarkdown = safeRead(path.join(reportsDir, latestDate + '.md'), 40000)
  if (!latestMarkdown) latestMarkdown = safeRead(path.join(reportsDir, 'latest.md'), 40000)
  const ps2 = readPs2Catalog(stateDir)
  const run = state?.run || { status: 'idle' }
  const runActive = run.status === 'running'
  return {
    ok: true,
    generatedAt: nowIso(),
    now: now.toISOString(),
    stateDir,
    window: { start: win.start, end: win.end, aiParallel: win.aiParallel, drawingParallel: win.drawingParallel, active, nextStart: nextBoundary(now, win.start).toISOString() },
    run,
    lines: state?.lines || {},
    tasks: { counts: taskCounts, total: tasks.length, active: activeTasks, recent: recentTasks },
    outputs,
    stats: state?.stats || {},
    lastError: state?.lastError || null,
    runHistory: Array.isArray(state?.runHistory) ? state.runHistory.slice(-14).reverse() : [],
    report: { latestDate, markdown: latestMarkdown || '', reports: reportFiles.map((f) => ({ date: f.replace(/\.md$/, ''), path: path.join(reportsDir, f) })) },
    ps2: { generatedAt: ps2.generatedAt || null, version: ps2.version || '', count: ps2.tools.length, names: ps2.tools.map((t) => t.name) },
    features: FEATURES,
  }
}

function setCors(res) { res.setHeader('Access-Control-Allow-Origin', '*'); res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS'); res.setHeader('Access-Control-Allow-Headers', 'Content-Type'); res.setHeader('Cache-Control', 'no-store') }
function sendJson(res, code, body) { const txt = JSON.stringify(body); res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(txt) }); res.end(txt) }

export function createObservatoryServer({ stateDir, logger = console } = {}) {
  const dir = stateDir || resolveStateDir()
  return http.createServer((req, res) => {
    setCors(res)
    try {
      const method = req.method || 'GET'
      if (method === 'OPTIONS') { res.writeHead(204); res.end(); return }
      if (method !== 'GET') { sendJson(res, 405, { ok: false, error: 'method not allowed' }); return }
      const pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname
      if (pathname === '/observatory') { try { sendJson(res, 200, collectObservatory({ stateDir: dir })) } catch (e) { logger?.error?.('[dsh-auto-evolution] collect failed: ' + String(e?.message || e)); sendJson(res, 500, { ok: false, error: String(e?.message || e) }) } return }
      if (pathname === '/health') { sendJson(res, 200, { ok: true, name: 'dsh-auto-evolution', at: Date.now() }); return }
      if (pathname === '/report/latest' || pathname === '/report') {
        const date = pathname === '/report' ? new URL(req.url || '/', 'http://127.0.0.1').searchParams.get('date') : null
        const file = date && /^\d{4}-\d{2}-\d{2}$/.test(date) ? path.join(dir, 'reports', date + '.md') : path.join(dir, 'reports', 'latest.md')
        const md = safeRead(file, 60000) || '(暂无日报)'
        res.writeHead(200, { 'Content-Type': 'text/markdown; charset=utf-8', 'Content-Length': Buffer.byteLength(md) }); res.end(md); return
      }
      sendJson(res, 404, { ok: false, error: 'not found' })
    } catch (e) { try { if (!res.headersSent) sendJson(res, 500, { ok: false, error: String(e?.message || e) }); else res.end() } catch { /* ignore */ } }
  })
}

export function startObservatoryServer(rawConfig, deps = {}) {
  const config = resolveObservatoryConfig(rawConfig)
  const logger = deps.logger || console
  const server = createObservatoryServer({ stateDir: config.stateDir, logger })
  let listenError = null, closed = false
  server.on('error', (err) => { listenError = err; logger?.error?.('[dsh-auto-evolution] http 不可用 ' + config.host + ':' + config.port + '：' + String(err?.message || err) + '（观察台面板将读不到数据，宿主其余功能不受影响）') })
  try { server.listen(config.port, config.host, () => { logger?.log?.('[dsh-auto-evolution] 观察台服务已启动：http://' + config.host + ':' + config.port + '/observatory') }) } catch (err) { listenError = err; logger?.error?.('[dsh-auto-evolution] http 启动失败：' + String(err?.message || err)) }
  const close = () => new Promise((resolve) => { if (closed) return resolve(); closed = true; if (!server.listening) return resolve(); try { server.close(() => resolve()) } catch { resolve() }; try { server.closeAllConnections?.() } catch { /* ignore */ } })
  return { config, server, close, get error() { return listenError }, get listening() { return server.listening } }
}
