// 绘图线：扫描今天的绘图产物 → 固定 10 路并行（10 个分析视角各 1 次调用，不多不少）→ 技能 / Rust(pstool) 工具提案 / DSH bug 与问题记录。
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { readJson, writeJsonAtomic, writeTextAtomic, ensureDir, nowIso, addTask, updateTask, addOutput } from './state.mjs'
import { runPool } from './llm.mjs'

export const DRAWING_PARALLEL = 2
export const DRAWING_ASPECTS = [
  { id: 'prompt', name: '提示词与构图', focus: '提示词结构、风格关键词、负面约束、构图/镜头/光照描述里可复用的写法' },
  { id: 'params', name: '模型与参数', focus: '模型/尺寸/种子/步数/参考图等参数选择与组合' },
  { id: 'preprocess', name: '预处理与后处理', focus: '输入预处理、批量裁剪/缩放/水印/转码/归档等可自动化步骤' },
  { id: 'failures', name: '失败与重试', focus: '失败样本、重试原因、超时/限流/鉴权/路径错误' },
  { id: 'speed', name: '成本与速度', focus: '耗时、并发、费用、缓存与批处理优化' },
  { id: 'skills', name: '技能沉淀', focus: '能沉淀成 SKILL.md 的步骤、清单与规范' },
  { id: 'dsh-bugs', name: 'DSH 与工具链问题', focus: 'DSH 会话/插件/工具调用里暴露的 bug 或体验问题' },
  { id: 'pstool', name: 'PS2(pstool) 工具链', focus: '可以用 Rust / pstool 子命令实现的工具、脚本与预处理' },
  { id: 'archive', name: '归档与命名', focus: '文件命名、目录结构、清单、可追溯性' },
  { id: 'quality', name: '质量评估', focus: '质量评价标准、筛选与复盘指标' },
]
const IMG_EXT = new Set(['.png', '.jpg', '.jpeg', '.webp', '.bmp', '.gif'])

function expandHome(p, home) { return p.startsWith('~/') ? path.join(home, p.slice(2)) : p }
function startOfDay(d) { const x = new Date(d); x.setHours(0, 0, 0, 0); return x.getTime() }

function walkBounded(dir, cb, opts = {}) {
  const maxDepth = opts.maxDepth ?? 6
  const maxVisited = opts.maxVisited ?? 20000
  const skip = new Set(['node_modules', '.git', 'target', '.cache'])
  let visited = 0
  const stack = [{ dir, depth: 0 }]
  while (stack.length) {
    const { dir: cur, depth } = stack.pop()
    let entries
    try { entries = fs.readdirSync(cur, { withFileTypes: true }) } catch { continue }
    for (const ent of entries) {
      if (++visited > maxVisited) return
      if (ent.name.startsWith('.') && ent.name !== '.dsh') continue
      const p = path.join(cur, ent.name)
      if (ent.isDirectory()) { if (!skip.has(ent.name) && !/^screenshots?$/i.test(ent.name) && depth < maxDepth) stack.push({ dir: p, depth: depth + 1 }) }
      else if (ent.isFile()) cb(p, ent.name)
    }
  }
}

export function discoverDrawings({ config = {}, home = os.homedir(), now = new Date() } = {}) {
  const dirsRaw = config.drawingDirs || (process.env.DSH_AUTO_EVOLUTION_DRAWING_DIRS ? process.env.DSH_AUTO_EVOLUTION_DRAWING_DIRS.split(':') : ['~/projects/ps-tool/workspace', '~/.local/share/pstool', '~/.dsh/auto-evolution/inbox/drawings'])
  const dirs = Array.from(new Set(dirsRaw.map((d) => expandHome(d, home)).filter((d) => { try { return fs.statSync(d).isDirectory() } catch { return false } })))
  const dayStart = startOfDay(now)
  const dayEnd = dayStart + 24 * 3600 * 1000
  const dateStr = new Date(dayStart).getFullYear() + '-' + String(new Date(dayStart).getMonth() + 1).padStart(2, '0') + '-' + String(new Date(dayStart).getDate()).padStart(2, '0')
  const map = new Map()
  let scannedFiles = 0
  for (const dir of dirs) {
    walkBounded(dir, (p, name) => {
      scannedFiles += 1
      if (name === 'images.json' || name === 'manifest.json') {
        const j = readJson(p, null)
        const list = Array.isArray(j) ? j : (Array.isArray(j?.images) ? j.images : (j && j.prompt ? [j] : []))
        for (const ent of list) {
          if (!ent || typeof ent !== 'object') continue
          const created = String(ent.createdAt || ent.created_at || '')
          if (!created.startsWith(dateStr)) continue
          let file = null
          if (ent.file) { const cand = path.resolve(path.dirname(p), String(ent.file)); if (fs.existsSync(cand)) file = cand }
          const key = file || (p + '#prompt:' + String(ent.prompt || '').slice(0, 40))
          const hasMeta = Boolean(ent.prompt || ent.model || ent.seed !== undefined || ent.steps !== undefined || ent.params || ent.taskId)
          map.set(key, { path: file, exists: !!file, manifest: p, prompt: ent.prompt || '', model: ent.model || '', sizeSpec: ent.size || '', seed: ent.seed, steps: ent.steps, taskId: ent.taskId || null, status: ent.status || ent.error || null, attempt: ent.attempt ?? ent.retry ?? null, durationMs: ent.durationMs ?? ent.elapsedMs ?? null, hasMeta, createdAt: created, size: file ? safeSize(file) : 0 })
        }
        return
      }
      const ext = path.extname(name).toLowerCase()
      if (!IMG_EXT.has(ext)) return
      let st; try { st = fs.statSync(p) } catch { return }
      if (st.mtimeMs < dayStart || st.mtimeMs >= dayEnd) return
      if (!map.has(p)) map.set(p, { path: p, exists: true, prompt: '', model: '', hasMeta: false, size: st.size, mtimeMs: st.mtimeMs, createdAt: new Date(st.mtimeMs).toISOString() })
    })
  }
  const items = Array.from(map.values()).sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt))).slice(0, Math.max(1, Number(config.drawingMaxItems || 50)))
  return { dirs, scannedFiles, dateStr, items }
}

function safeSize(p) { try { return fs.statSync(p).size } catch { return 0 } }

export function assessDrawingInput(items, config = {}) {
  const requireMeta = config.drawingRequireMetadata !== false
  const eligible = (items || []).filter((it) => Boolean(it.hasMeta || it.prompt || it.model || it.seed !== undefined || it.steps !== undefined || it.taskId))
  return { requireMeta, eligible, ok: requireMeta ? eligible.length > 0 : (items || []).length > 0 }
}

// 每个分析视角按自己的关注点从今日产物里挑最相关的前 N 个；无元数据的项只作上下文，不可臆测提示词/模型。
export function selectItemsForAspect(items, aspect, limit = 5, aspectIndex = 0) {
  if (!Array.isArray(items) || items.length === 0) return []
  const max = Math.max(1, Number(limit) || 5)
  const aid = aspect && aspect.id || ''
  const scored = items.map((it, idx) => {
    const hasMeta = Boolean(it.hasMeta || it.prompt || it.model || it.seed !== undefined || it.steps !== undefined || it.taskId)
    let s = hasMeta ? 30 : 0
    if (it.prompt) s += Math.min(25, Math.floor(String(it.prompt).length / 12))
    if (it.model) s += 10
    const bad = /fail|error|失败/i.test(String(it.status || ''))
    if (aid === 'failures') {
      if (bad) s += 80
      if (/_\d+\.(png|jpe?g|webp|bmp|gif)$/i.test(String(it.path || ''))) s += 40
      if (Number(it.attempt) > 1) s += 30
    } else if (bad) s -= 10
    if (aid === 'speed' && it.durationMs) s += Math.min(30, Number(it.durationMs) / 1000)
    if (['prompt', 'params', 'quality', 'skills'].includes(aid) && hasMeta) s += 15
    const seed = String(it.path || it.createdAt || idx).split('').reduce((a, c) => a + c.charCodeAt(0), 0) + aspectIndex * 7
    s += seed % 11
    return { it, s }
  }).sort((a, b) => b.s - a.s)
  return scored.slice(0, Math.min(max, scored.length)).map((x) => x.it)
}

function textGrams(s) {
  const t = String(s || '').toLowerCase().replace(/\s+/g, '')
  const set = new Set()
  for (let i = 0; i < t.length - 1; i++) set.add(t.slice(i, i + 2))
  return set
}
function similarText(a, b) {
  const A = textGrams(a), B = textGrams(b)
  if (!A.size || !B.size) return 0
  let inter = 0
  for (const x of A) if (B.has(x)) inter += 1
  return inter / (A.size + B.size - inter)
}

function summarizeItems(items) {
  return items.slice(0, 40).map((it, i) => {
    const parts = ['[' + (i + 1) + '] ' + (it.path || '(无文件，仅清单)')]
    if (it.createdAt) parts.push('时间=' + it.createdAt)
    if (it.size) parts.push('大小=' + Math.round(it.size / 1024) + 'KB')
    if (it.status) parts.push('状态=' + String(it.status).slice(0, 80))
    if (it.attempt !== undefined && it.attempt !== null) parts.push('attempt=' + it.attempt)
    if (it.durationMs) parts.push('耗时ms=' + it.durationMs)
    if (it.model) parts.push('模型=' + it.model)
    if (it.sizeSpec) parts.push('尺寸=' + it.sizeSpec)
    if (it.seed !== undefined) parts.push('seed=' + it.seed)
    if (it.steps !== undefined) parts.push('steps=' + it.steps)
    if (it.prompt) parts.push('提示词=' + String(it.prompt).replace(/\s+/g, ' ').slice(0, 400))
    if (!(it.hasMeta || it.prompt || it.model || it.seed !== undefined || it.steps !== undefined || it.taskId)) parts.push('元数据=无（不要猜测提示词/模型/参数）')
    return parts.join(' | ')
  }).join('\n')
}

const SYSTEM_PROMPT = [
  '你是「夜间自进化·绘图线」的分析器，只负责一个分析视角。',
  '你会收到今天绘图产物的清单（路径/时间/大小/提示词/模型/参数，不含像素内容），请给出有依据、可落地的结论，宁缺毋滥。',
  '缺少元数据的项只能说明“元数据缺失”，不要编造提示词、模型、seed 或质量结论。',
  '输出必须是单个 JSON 对象，不要 markdown 代码块、不要解释。',
].join('\n')

function buildUserPrompt(aspect, summary, dateStr, selectedCount = 0, totalCount = 0) {
  return [
    '日期: ' + dateStr + '；分析视角 #' + aspect.id + '：' + aspect.name + '。',
    '关注点: ' + aspect.focus,
    '--- 本视角从今日 ' + totalCount + ' 个产物中挑选的 ' + selectedCount + ' 个最相关项（最多 40 条）---',
    summary || '(空)',
    '--- 输出 JSON 结构（所有数组可以为空）---',
    '{',
    '  "summary": "本视角总结，<=80字",',
    '  "observations": ["观察/结论"],',
    '  "skill_candidates": [{"name": "kebab-case-name", "description": "<=120字", "scope": "project|generic", "project": "ps-tool 或 null", "body": "Markdown技能正文（适用场景/步骤/检查清单，>=3行）"}],',
    '  "toolchain_ideas": [{"name": "工具名", "summary": "<=80字", "proposal_markdown": "给 pstool（Rust）的提案：子命令/输入输出/实现要点/验收"}],',
    '  "dsh_bugs": [{"title": "<=60字", "symptom": "现象", "evidence": "依据", "suggested_fix": "建议修复方向"}],',
    '  "other_issues": ["其他问题或建议"]',
    '}',
    '要求：skill_candidates 只在确实能形成可复用技能时给；toolchain_ideas 必须能落成 pstool 的 Rust 子命令或脚本；不要重复清单原文。',
  ].join('\n')
}

function slug(s) { return String(s || '').trim().toLowerCase().replace(/[^a-z0-9\u4e00-\u9fa5]+/g, '-').replace(/^-|-$/g, '').slice(0, 48) || 'item' }

export async function runDrawingLine({ store, llm, config = {}, stateDir, runDir, signal = null, log = () => {}, now = new Date() }) {
  const home = config.home || os.homedir()
  const line = store.data.lines.drawing
  const parallel = Math.max(1, Number(config.drawingParallel ?? DRAWING_PARALLEL))
  line.status = 'running'; line.startedAt = nowIso(); line.poolSize = parallel; line.message = '扫描今日绘图…'; store.touch()
  const stats = { discovered: 0, eligible: 0, gateSkipped: 0, workers: 0, callsPlanned: DRAWING_ASPECTS.length, callsDone: 0, callsFailed: 0, skillsCreated: 0, skillsStaged: 0, skillsDuplicate: 0, skillsInvalid: 0, toolchainIdeas: 0, dshBugs: 0, otherIssues: 0 }
  try {
    const found = discoverDrawings({ config, home, now })
    stats.discovered = found.items.length
    const assessed = assessDrawingInput(found.items, config)
    stats.eligible = assessed.eligible.length
    line.totals = { ...stats }
    if (found.items.length === 0) {
      line.status = 'done'; line.finishedAt = nowIso()
      line.message = '今日未发现绘图产物（扫描 ' + found.dirs.length + ' 个目录 / ' + found.scannedFiles + ' 个文件）；不发起绘图分析调用'
      line.totals = { ...stats }
      store.touch(); log('[drawing] ' + line.message); return stats
    }
    if (!assessed.ok) {
      stats.gateSkipped = 1
      line.status = 'skipped'; line.finishedAt = nowIso()
      line.message = '今日发现 ' + found.items.length + ' 个绘图文件，但都缺少 prompt/model 等元数据（Screenshots 目录已排除），跳过分析、不发起调用；请检查 drawingDirs 或设置 drawingRequireMetadata:false 强制分析'
      line.totals = { ...stats }
      addOutput(store, { kind: 'issue', line: 'drawing', title: '今日绘图缺少元数据，已跳过分析', detail: '发现 ' + found.items.length + ' 个文件，其中 0 个带 prompt/model 元数据；未发起 10 路绘图分析', path: null })
      store.touch(); log('[drawing] ' + line.message); return stats
    }
    const poolItems = assessed.requireMeta ? assessed.eligible : found.items
    const tasks = DRAWING_ASPECTS.map((a, i) => addTask(store, { id: 'draw-' + String(i + 1).padStart(2, '0'), line: 'drawing', kind: 'drawing-analyze', title: '绘图分析·' + a.name, status: 'queued', detail: poolItems.length + ' 个产物 · ' + a.id }))
    line.message = '今日绘图 ' + found.items.length + ' 个（带元数据 ' + stats.eligible + ' 个）；' + parallel + ' 路并行分析中'
    store.touch()
    // 10 个分析视角，并发上限受 config.drawingParallel 约束（默认 ≤2，走 auto-bg）。
    const results = await runPool({
      items: DRAWING_ASPECTS,
      concurrency: parallel,
      signal,
      worker: async (aspect, i) => {
        const task = tasks[i]
        updateTask(store, task.id, { status: 'running', startedAt: nowIso() })
        stats.workers += 1
        const selectedItems = selectItemsForAspect(poolItems, aspect, Number(config.drawingPerViewItems || 5), i)
        const summary = summarizeItems(selectedItems)
        const r = await llm.chatJson([{ role: 'system', content: SYSTEM_PROMPT }, { role: 'user', content: buildUserPrompt(aspect, summary, found.dateStr, selectedItems.length, poolItems.length) }], { maxTokens: 5500, signal })
        return { aspect, json: r.json }
      },
    })
    const writer = config.skillWriter
    const proposalsDir = path.join(runDir, 'proposals')
    ensureDir(proposalsDir)
    const otherIssues = []
    const seenTools = []
    const seenBugs = []
    const seenIssues = []
    for (let i = 0; i < DRAWING_ASPECTS.length; i++) {
      const aspect = DRAWING_ASPECTS[i]
      const task = tasks[i]
      const res = results[i]
      if (!res || !res.ok) {
        stats.callsFailed += 1
        const err = res ? res.error : (signal?.aborted ? 'deadline/interrupted before start' : 'not run')
        updateTask(store, task.id, { status: signal?.aborted && !res ? 'skipped' : 'failed', finishedAt: nowIso(), error: String(err).slice(0, 300) })
        continue
      }
      stats.callsDone += 1
      const j = res.value.json || {}
      const parts = []
      if (j.summary) parts.push(String(j.summary).slice(0, 120))
      const skills = Array.isArray(j.skill_candidates) ? j.skill_candidates : []
      const perAspectSkillLimit = Math.max(0, Number(config.drawingSkillsPerAspect ?? 1))
      for (const sk of skills.slice(0, perAspectSkillLimit)) {
        if (!sk || typeof sk !== 'object') continue
        const w = writer.writeSkill({ name: sk.name, description: sk.description, body: sk.body, scope: sk.scope, project: sk.project, line: 'drawing', source: 'drawing:' + found.dateStr + '#' + aspect.id })
        if (w.status === 'staged') { stats.skillsStaged += 1; parts.push('待审技能 ' + w.name) }
        else if (w.status === 'duplicate') { stats.skillsDuplicate += 1; parts.push('技能重复 ' + w.name) }
        else stats.skillsInvalid += 1
      }
      const ideas = Array.isArray(j.toolchain_ideas) ? j.toolchain_ideas : []
      for (const idea of ideas) {
        if (!idea || typeof idea !== 'object') continue
        const name = String(idea.name || 'pstool-tool').slice(0, 80)
        if (seenTools.some((t) => similarText(t, name) >= 0.55)) continue
        seenTools.push(name)
        const f = path.join(proposalsDir, 'toolchain-' + aspect.id + '-' + slug(name) + '.md')
        writeTextAtomic(f, '# pstool/PS2 工具提案：' + name + '\n\n- 来源：绘图线 ' + found.dateStr + ' #' + aspect.id + '（' + aspect.name + '）\n- 摘要：' + String(idea.summary || '') + '\n\n' + String(idea.proposal_markdown || '') + '\n')
        stats.toolchainIdeas += 1
        addOutput(store, { kind: 'toolchain', line: 'drawing', title: name, detail: String(idea.summary || '').slice(0, 160), path: f })
      }
      const bugs = Array.isArray(j.dsh_bugs) ? j.dsh_bugs : []
      for (const bug of bugs) {
        if (!bug || typeof bug !== 'object') continue
        const title = String(bug.title || 'dsh-bug').slice(0, 100)
        if (seenBugs.some((t) => similarText(t, title) >= 0.55)) continue
        seenBugs.push(title)
        const f = path.join(proposalsDir, 'dsh-bug-' + aspect.id + '-' + slug(title) + '.md')
        writeTextAtomic(f, '# DSH/工具链问题：' + title + '\n\n- 来源：绘图线 ' + found.dateStr + ' #' + aspect.id + '（' + aspect.name + '）\n- 现象：' + String(bug.symptom || '') + '\n- 依据：' + String(bug.evidence || '') + '\n- 建议修复：' + String(bug.suggested_fix || '') + '\n')
        stats.dshBugs += 1
        addOutput(store, { kind: 'dsh-bug', line: 'drawing', title, detail: String(bug.symptom || '').slice(0, 160), path: f })
      }
      const others = Array.isArray(j.other_issues) ? j.other_issues : []
      for (const issue of others) {
        const text = String(issue || '').trim(); if (!text) continue
        if (seenIssues.some((t) => similarText(t, text) >= 0.55)) continue
        seenIssues.push(text)
        stats.otherIssues += 1
        otherIssues.push('- [' + aspect.id + '] ' + text)
        addOutput(store, { kind: 'issue', line: 'drawing', title: text.slice(0, 80), detail: aspect.name, path: null })
      }
      updateTask(store, task.id, { status: 'done', finishedAt: nowIso(), detail: poolItems.length + ' 个产物 · ' + aspect.id, result: parts.join('；').slice(0, 300) })
    }
    if (otherIssues.length) writeTextAtomic(path.join(proposalsDir, 'other-issues.md'), '# 绘图线其他问题 ' + found.dateStr + '\n\n' + otherIssues.join('\n') + '\n')
    Object.assign(line.totals, stats)
    line.status = 'done'; line.finishedAt = nowIso()
    line.message = '10 路分析完成 ' + stats.callsDone + '/10；技能待审 ' + stats.skillsStaged + ' 个（重复 ' + stats.skillsDuplicate + '），工具提案 ' + stats.toolchainIdeas + ' 条，DSH bug ' + stats.dshBugs + ' 条，其他问题 ' + stats.otherIssues + ' 条'
    store.touch(); log('[drawing] ' + line.message)
    return stats
  } catch (e) {
    line.status = 'failed'; line.finishedAt = nowIso(); line.message = '绘图线失败: ' + String(e?.message || e); line.totals = { ...stats }
    store.data.lastError = line.message
    store.touch(); log('[drawing] ' + line.message)
    return stats
  }
}
