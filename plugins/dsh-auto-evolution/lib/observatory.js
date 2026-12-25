// 统一自动化观察台与晨间审批台（10030）：合并 10012 全量 7 引擎状态 + 夜间 5 阶段流水线 + 一等公民一键入库审批（仅监听 127.0.0.1）。
import fs from 'node:fs'
import path from 'node:path'
import http from 'node:http'
import os from 'node:os'
import { parseWindow, isInWindow, nextBoundary, resolveStateDir, readJson, writeJsonAtomic, nowIso } from '../orchestrator/lib/state.mjs'
import { readPs2Catalog } from '../orchestrator/lib/ps2.mjs'
import { createSkillWriter, recommendSkillTarget, recordApprovalFeedback, AUTHORITATIVE_REPOS, CONTEXT_GROUPS_16 } from '../orchestrator/lib/skills.mjs'
import { collectUnifiedEngineStatus } from '../../dsh-evolution-status/lib/collector.js'

export const DEFAULT_PORT = 10030
export const FEATURES = {
  memory: [
    '读取全部记忆：用户记忆 + 各项目 peer 记忆（OpenViking memories 目录，逐文件哈希）',
    '记忆归档：新增/更新的记忆文件复制进 runs/<run>/memory-archive 并写索引',
    '候选只取规则类记忆（rules/preferences/tools/skills/identity|profile|soul）+ 带明确规则结构的 experience；events/trajectories/entities/cases 只归档不判定',
    '全链路走 auto-bg 路由、并发 ≤2（可配置）',
    '零自动发布铁律（publishMaxPerNight=0）：全部候选先入 staging，经 SkillEvaluator 全文去重 + AI 推荐目标权威仓与 16 细粒度分组',
    '彻底废弃 ~/projects/my-skills/_auto/：10030 审批台一键批准直接落盘目标权威仓库（self-dsh/self-ops/self-ue/self-desktop/项目 .dsh/skills/）并刷新软链',
  ],
  drawing: [
    '仅当日存在带 prompt/model 元数据的绘图产物时运行，否则 ~35ms 秒跳过、0 LLM 调用',
    '10 个分析视角串行/低并发（≤2）走 auto-bg 路由',
    '产出：技能先入 staging 待审；pstool(PS2) 工具提案、DSH bug、其他问题跨视角去重后记录',
    '每次提示词注入 PS2(pstool) 工具清单；可联网且更快时优先用 pstool',
  ],
}

export function resolveObservatoryConfig(rawConfig = {}) {
  const raw = rawConfig && typeof rawConfig === 'object' ? rawConfig : {}
  const envPort = process.env.DSH_AUTO_EVOLUTION_PORT
  const n = Number(raw.port !== undefined ? raw.port : envPort)
  const port = Number.isInteger(n) && n > 0 && n < 65536 ? n : DEFAULT_PORT
  // 强制本地回环监听，防止审批写接口暴露到局域网
  const requestedHost = typeof raw.host === 'string' && raw.host.trim() ? raw.host.trim() : '127.0.0.1'
  const host = (requestedHost === '127.0.0.1' || requestedHost === 'localhost' || requestedHost === '::1') ? requestedHost : '127.0.0.1'
  const stateDir = raw.stateDir || resolveStateDir()
  return { host, port, stateDir }
}

function safeRead(file, max = 40000) {
  try { return fs.readFileSync(file, 'utf8').slice(0, max) } catch { return null }
}

function isLoopback(req) {
  const addr = String(req?.socket?.remoteAddress || '')
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1'
}

function readJsonBody(req, maxBytes = 65536) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let total = 0
    req.on('data', (c) => {
      total += c.length
      if (total > maxBytes) { reject(new Error('request body too large')); req.destroy(); return }
      chunks.push(c)
    })
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim()
      if (!raw) return resolve({})
      try { resolve(JSON.parse(raw)) } catch { reject(new Error('invalid JSON body')) }
    })
    req.on('error', reject)
  })
}

// 把候审/已发布技能登记表里的描述、范围、推荐目标仓与分组补进产出条目（只读，不改 state）。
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
      targetRepo: o.targetRepo || meta.targetRepo || null,
      targetGroup: o.targetGroup || meta.targetGroup || null,
    }
  })
}

export function collectStagingCandidates(stateDir) {
  const stagedReg = readJson(path.join(stateDir, 'staged-skills.json'), {}) || {}
  const manifest = readJson(path.join(stateDir, 'staging', 'manifest.json'), {}) || {}
  const byName = new Map()
  const regItems = stagedReg.items && typeof stagedReg.items === "object" ? Object.values(stagedReg.items) : []
  for (const it of regItems) {
    if (!it || !it.name) continue
    const rec = recommendSkillTarget({ name: it.name, description: it.description, body: it.preview || '', scope: it.scope, projectPath: it.projectPath, targetRepo: it.targetRepo, targetGroup: it.targetGroup })
    byName.set(it.name, {
      name: it.name,
      description: it.description || '',
      quality: it.quality ?? null,
      qualityNotes: it.qualityNotes || [],
      scope: it.scope || 'generic',
      projectPath: it.projectPath || null,
      targetRepo: it.targetRepo || rec.targetRepo,
      targetGroup: it.targetGroup || rec.targetGroup,
      targetPathHint: it.targetPathHint || rec.targetPathHint,
      targetReason: it.targetReason || rec.reason,
      engine: it.engine || it.line || 'dsh-auto-evolution',
      line: it.line || null,
      source: it.source || null,
      stageFile: it.stageFile || null,
      evaloptScore: it.evaloptScore ?? null,
      darwinVerdict: it.darwinVerdict || null,
      dedupeStatus: it.dedupeStatus || null,
      preview: it.preview || (it.stageFile ? (safeRead(it.stageFile, 1200) || '') : ''),
      createdAt: it.createdAt || null,
      origin: 'staged-registry',
    })
  }
  const mItems = Array.isArray(manifest.items) ? manifest.items : []
  for (const it of mItems) {
    if (!it || !it.name || it.status === 'approved' || it.status === 'rejected') continue
    const prev = byName.get(it.name)
    const rec = recommendSkillTarget({ name: it.name, description: it.description, body: it.preview || '', scope: it.scope, projectPath: it.projectPath, targetRepo: it.targetRepo, targetGroup: it.targetGroup })
    byName.set(it.name, {
      ...(prev || {}),
      name: it.name,
      description: it.description || prev?.description || '',
      quality: it.quality ?? prev?.quality ?? null,
      qualityNotes: it.qualityNotes || prev?.qualityNotes || [],
      scope: it.scope || prev?.scope || 'generic',
      projectPath: it.projectPath || prev?.projectPath || null,
      targetRepo: it.targetRepo || prev?.targetRepo || rec.targetRepo,
      targetGroup: it.targetGroup || prev?.targetGroup || rec.targetGroup,
      targetPathHint: it.targetPathHint || prev?.targetPathHint || rec.targetPathHint,
      targetReason: it.targetReason || prev?.targetReason || rec.reason,
      engine: it.engine || prev?.engine || 'overnight-pipeline',
      line: it.line || prev?.line || null,
      source: it.source || prev?.source || null,
      stageFile: it.stageFile || prev?.stageFile || null,
      evaloptScore: it.evaloptScore ?? prev?.evaloptScore ?? null,
      darwinVerdict: it.darwinVerdict || prev?.darwinVerdict || null,
      dedupeStatus: it.dedupeStatus || prev?.dedupeStatus || null,
      preview: it.preview || prev?.preview || (it.stageFile ? (safeRead(it.stageFile, 1200) || '') : ''),
      createdAt: it.createdAt || prev?.createdAt || null,
      origin: prev ? 'both' : 'overnight-manifest',
    })
  }
  return Array.from(byName.values()).sort((a, b) => Number(b.quality || 0) - Number(a.quality || 0) || String(a.name).localeCompare(String(b.name)))
}

function updateManifestStatus(stateDir, name, status, extra = {}) {
  const mfPath = path.join(stateDir, 'staging', 'manifest.json')
  const mf = readJson(mfPath, null)
  if (!mf || !Array.isArray(mf.items)) return
  let touched = false
  for (const it of mf.items) {
    if (it && it.name === name) { Object.assign(it, { status, updatedAt: nowIso(), ...extra }); touched = true }
  }
  if (touched) { mf.updatedAt = nowIso(); writeJsonAtomic(mfPath, mf) }
}

export function collectObservatory({ stateDir = resolveStateDir(), now = new Date(), home = os.homedir() } = {}) {
  const config = readJson(path.join(stateDir, 'config.json'), {}) || {}
  const win = parseWindow(config)
  const state = readJson(path.join(stateDir, 'state.json'), null)
  const overnight = readJson(path.join(stateDir, 'overnight-state.json'), null)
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
  try { reportFiles = fs.readdirSync(reportsDir).filter((f) => /^\d{4}-\d{2}-\d{2}(-morning-brief)?\.md$/.test(f)).sort().reverse() } catch { /* none */ }
  let latestDate = state?.report?.latest?.date || overnight?.run?.date || (reportFiles[0] ? reportFiles[0].replace(/(-morning-brief)?\.md$/, '') : null)
  let latestMarkdown = null
  if (latestDate) latestMarkdown = safeRead(path.join(reportsDir, latestDate + '.md'), 40000)
  if (!latestMarkdown) latestMarkdown = safeRead(path.join(reportsDir, 'latest.md'), 40000)
  const morningBrief = safeRead(path.join(reportsDir, 'morning-brief-latest.md'), 40000) || (latestDate ? safeRead(path.join(reportsDir, latestDate + '-morning-brief.md'), 40000) : null) || ''
  const ps2 = readPs2Catalog(stateDir)
  const run = state?.run || overnight?.run || { status: 'idle' }
  const staging = collectStagingCandidates(stateDir)
  let enginesStatus = null
  try { enginesStatus = collectUnifiedEngineStatus({ home, stateDir, now: () => now.getTime() }) } catch (e) { enginesStatus = { ok: false, error: String(e?.message || e), engines: [], auxTools: [], tools: [], summary: { total: 0, ok: 0, warn: 0, off: 0, error: 1 } } }
  return {
    ok: true,
    generatedAt: nowIso(),
    now: now.toISOString(),
    stateDir,
    window: { start: win.start, end: win.end, aiParallel: win.aiParallel, drawingParallel: win.drawingParallel, active, nextStart: nextBoundary(now, win.start).toISOString() },
    run,
    overnight,
    lines: state?.lines || {},
    tasks: { counts: taskCounts, total: tasks.length, active: activeTasks, recent: recentTasks },
    outputs,
    staging,
    catalogOptions: { repos: AUTHORITATIVE_REPOS, groups: CONTEXT_GROUPS_16 },
    engines: enginesStatus,
    stats: state?.stats || {},
    lastError: state?.lastError || null,
    runHistory: Array.isArray(state?.runHistory) ? state.runHistory.slice(-14).reverse() : [],
    report: { latestDate, markdown: latestMarkdown || '', morningBrief, reports: reportFiles.map((f) => ({ date: f.replace(/\.md$/, ''), path: path.join(reportsDir, f) })) },
    ps2: { generatedAt: ps2.generatedAt || null, version: ps2.version || '', count: ps2.tools.length, names: ps2.tools.map((t) => t.name) },
    features: FEATURES,
  }
}

function setCors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*')
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS')
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type')
  res.setHeader('Cache-Control', 'no-store')
}
function sendJson(res, code, body) {
  const txt = JSON.stringify(body)
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(txt) })
  res.end(txt)
}

export function createObservatoryServer({ stateDir, home = os.homedir(), config: overrideConfig = null, logger = console } = {}) {
  const dir = stateDir || resolveStateDir()
  return http.createServer(async (req, res) => {
    setCors(res)
    try {
      const method = req.method || 'GET'
      if (method === 'OPTIONS') { res.writeHead(204); res.end(); return }
      const url = new URL(req.url || '/', 'http://127.0.0.1')
      const pathname = url.pathname

      // ── 只读 GET 接口 ──
      if (method === 'GET') {
        if (pathname === '/observatory') {
          try { sendJson(res, 200, collectObservatory({ stateDir: dir, home })) }
          catch (e) { logger?.error?.('[dsh-auto-evolution] collect failed: ' + String(e?.message || e)); sendJson(res, 500, { ok: false, error: String(e?.message || e) }) }
          return
        }
        if (pathname === '/engines' || pathname === '/status') {
          try { sendJson(res, 200, collectUnifiedEngineStatus({ home, stateDir: dir })) }
          catch (e) { sendJson(res, 500, { ok: false, error: String(e?.message || e) }) }
          return
        }
        if (pathname === '/staging') {
          const items = collectStagingCandidates(dir)
          sendJson(res, 200, { ok: true, count: items.length, items, catalogOptions: { repos: AUTHORITATIVE_REPOS, groups: CONTEXT_GROUPS_16 } })
          return
        }
        const stagingGet = /^\/staging\/([a-z0-9][a-z0-9-]*)$/.exec(pathname)
        if (stagingGet) {
          const item = collectStagingCandidates(dir).find((x) => x.name === stagingGet[1])
          if (!item) { sendJson(res, 404, { ok: false, error: 'not staged: ' + stagingGet[1] }); return }
          const content = item.stageFile ? safeRead(item.stageFile, 60000) : ''
          sendJson(res, 200, { ok: true, item, content })
          return
        }
        if (pathname === '/health') { sendJson(res, 200, { ok: true, name: 'dsh-auto-evolution', unified: true, at: Date.now() }); return }
        if (pathname === '/report/latest' || pathname === '/report' || pathname === '/morning-brief') {
          if (pathname === '/morning-brief') {
            const md = safeRead(path.join(dir, 'reports', 'morning-brief-latest.md'), 60000) || '(暂无晨间技能进化简报)'
            res.writeHead(200, { 'Content-Type': 'text/markdown; charset=utf-8', 'Content-Length': Buffer.byteLength(md) }); res.end(md); return
          }
          const date = pathname === '/report' ? url.searchParams.get('date') : null
          const file = date && /^\d{4}-\d{2}-\d{2}(-morning-brief)?$/.test(date) ? path.join(dir, 'reports', date + '.md') : path.join(dir, 'reports', 'latest.md')
          const md = safeRead(file, 60000) || '(暂无日报)'
          res.writeHead(200, { 'Content-Type': 'text/markdown; charset=utf-8', 'Content-Length': Buffer.byteLength(md) }); res.end(md); return
        }
        sendJson(res, 404, { ok: false, error: 'not found' }); return
      }

      // ── 审批写接口：严格限 127.0.0.1 本机回环访问 ──
      if (method === 'POST') {
        if (!isLoopback(req)) {
          sendJson(res, 403, { ok: false, error: 'approval write endpoints are localhost-only' })
          return
        }
        const body = await readJsonBody(req)
        const fileCfg = readJson(path.join(dir, 'config.json'), {}) || {}
        const cfg = { ...fileCfg, ...(overrideConfig || {}) }
        const writer = createSkillWriter({ stateDir: dir, home, config: cfg })

        const mApprove = /^\/staging\/([a-z0-9][a-z0-9-]*)\/approve$/.exec(pathname)
        if (mApprove) {
          const name = mApprove[1]
          // 若候选只存在于 overnight manifest.json，先自动导入 staged registry 再原子发布到权威仓
          if (!writer.staged.items[name]) {
            const mfItem = collectStagingCandidates(dir).find((x) => x.name === name)
            if (!mfItem || !mfItem.stageFile || !fs.existsSync(mfItem.stageFile)) { sendJson(res, 404, { ok: false, error: 'not staged: ' + name }); return }
            const rawMd = fs.readFileSync(mfItem.stageFile, 'utf8')
            const bodyMd = rawMd.replace(/^---[\s\S]*?---\s*/, '').trim()
            const st = writer.stageSkill({ name: mfItem.name, description: mfItem.description, body: bodyMd, scope: mfItem.scope, projectPath: mfItem.projectPath, targetRepo: body.targetRepo || mfItem.targetRepo, targetGroup: body.targetGroup || mfItem.targetGroup, line: mfItem.line || mfItem.engine, engine: mfItem.engine, source: mfItem.source })
            if (st.status !== 'staged' && !writer.staged.items[name]) { sendJson(res, 400, { ok: false, error: 'stage import failed: ' + (st.reason || st.status) }); return }
          }
          const r = writer.publishStaged(name, {
            force: body.force !== false,
            targetRepo: body.targetRepo || null,
            targetGroup: body.targetGroup || null,
            projectPath: body.projectPath || null,
            recordFeedback: true,
          })
          if (r.ok) updateManifestStatus(dir, name, 'approved', { publishedPath: r.path, targetRepo: r.targetRepo, targetGroup: r.targetGroup })
          sendJson(res, r.ok ? 200 : 400, r)
          return
        }

        const mReject = /^\/staging\/([a-z0-9][a-z0-9-]*)\/reject$/.exec(pathname)
        if (mReject) {
          const name = mReject[1]
          const reason = String(body.reason || '')
          let r
          if (writer.staged.items[name]) {
            r = writer.rejectStaged(name, { reason, recordFeedback: true })
          } else {
            const mfItem = collectStagingCandidates(dir).find((x) => x.name === name)
            if (!mfItem) { sendJson(res, 404, { ok: false, error: 'not staged: ' + name }); return }
            recordApprovalFeedback({ stateDir: dir, action: 'reject', item: mfItem, reason })
            r = { ok: true, name }
          }
          if (r.ok) updateManifestStatus(dir, name, 'rejected', { reason })
          sendJson(res, r.ok ? 200 : 400, r)
          return
        }

        const mRetire = /^\/skills\/([a-z0-9][a-z0-9-]*)\/retire$/.exec(pathname)
        if (mRetire) {
          const r = writer.retireSkill(mRetire[1])
          sendJson(res, r.ok ? 200 : 400, r)
          return
        }

        sendJson(res, 404, { ok: false, error: 'not found' }); return
      }

      sendJson(res, 405, { ok: false, error: 'method not allowed' })
    } catch (e) { try { if (!res.headersSent) sendJson(res, 500, { ok: false, error: String(e?.message || e) }); else res.end() } catch { /* ignore */ } }
  })
}

export function startObservatoryServer(rawConfig, deps = {}) {
  const config = resolveObservatoryConfig(rawConfig)
  const logger = deps.logger || console
  const server = createObservatoryServer({ stateDir: config.stateDir, logger })
  let listenError = null, closed = false
  server.on('error', (err) => { listenError = err; logger?.error?.('[dsh-auto-evolution] http 不可用 ' + config.host + ':' + config.port + '：' + String(err?.message || err) + '（观察台面板将读不到数据，宿主其余功能不受影响）') })
  try { server.listen(config.port, config.host, () => { logger?.log?.('[dsh-auto-evolution] 统一观察台与审批服务已启动：http://' + config.host + ':' + config.port + '/observatory') }) } catch (err) { listenError = err; logger?.error?.('[dsh-auto-evolution] http 启动失败：' + String(err?.message || err)) }
  const close = () => new Promise((resolve) => { if (closed) return resolve(); closed = true; if (!server.listening) return resolve(); try { server.close(() => resolve()) } catch { resolve() }; try { server.closeAllConnections?.() } catch { /* ignore */ } })
  return { config, server, close, get error() { return listenError }, get listening() { return server.listening } }
}
