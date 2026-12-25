// 记忆线：读取全部 OpenViking 记忆 → 归档（新增/更新文件）→ 预筛 → 固定 10 路并行判定 → 技能写入。
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import crypto from 'node:crypto'
import { readJson, writeJsonAtomic, ensureDir, nowIso, addTask, updateTask, addOutput } from './state.mjs'
import { runPool } from './llm.mjs'
import { listKnownProjects, slugifySkillName } from './skills.mjs'

export const MEMORY_PARALLEL = 2
// 只把规则类目录 + 带明确规则结构的 experience 送模型判定；events/trajectories/entities/cases 只归档，不进入技能候选。
// （实测 9523 个记忆里宽泛关键词预筛会得到 5317 个候选，其中 98.7% 是事件流水噪音。）
export const RULE_CATEGORIES = new Set(['rules', 'preferences', 'tools', 'root', 'skills'])
export const EXCLUDED_CATEGORIES = new Set(['events', 'trajectories', 'entities', 'cases'])
const STRUCTURED_RULE_RE = /(^|\n)\s{0,3}(?:#{1,4}\s*)?(?:\*\*)?(?:规则|规范|约定|原则|流程|步骤|方法|方法论|检查清单|注意事项|SOP|Workflow|Guideline)(?:\*\*)?\s*[:：]?/i

export function classifyCategory(rel) {
  const m = /\/memories\/(.+)$/.exec(rel)
  if (!m) return 'other'
  const rest = m[1]
  if (!rest.includes('/')) return 'root'
  return rest.split('/')[0]
}

export function isRuleLike(rel, category = classifyCategory(rel)) {
  if (RULE_CATEGORIES.has(category)) return true
  const base = String(rel || '').split('/').pop() || ''
  return ['identity.md', 'profile.md', 'soul.md'].includes(base)
}

export function isMemoryCandidate({ rel, category = classifyCategory(rel), changed = false, text = '' } = {}) {
  if (isRuleLike(rel, category)) return { ok: true, reason: 'rule-like' }
  if (EXCLUDED_CATEGORIES.has(category)) return { ok: false, reason: 'excluded-category' }
  if (category === 'experiences') {
    if (STRUCTURED_RULE_RE.test(String(text || '').slice(0, 12000))) return { ok: true, reason: 'structured-experience' }
    return { ok: false, reason: 'unstructured-experience' }
  }
  return { ok: false, reason: 'category-not-included' }
}

function sha256(buf) { return crypto.createHash('sha256').update(buf).digest('hex') }
function isTrue(v) { return v === true || v === 'true' || v === 1 || v === '1' }

function listMemoryRoots(home) {
  const base = path.join(home, '.openviking', 'data', 'viking', 'default', 'user', 'default')
  const roots = []
  const userMem = path.join(base, 'memories')
  if (fs.existsSync(userMem)) roots.push({ root: userMem, prefix: 'user/memories', peerId: null })
  const peersDir = path.join(base, 'peers')
  if (fs.existsSync(peersDir)) {
    for (const peerId of fs.readdirSync(peersDir).sort()) {
      const mem = path.join(peersDir, peerId, 'memories')
      if (fs.existsSync(mem) && fs.statSync(mem).isDirectory()) roots.push({ root: mem, prefix: 'peer/' + peerId + '/memories', peerId })
    }
  }
  return { base, roots }
}

function walkFiles(root, out = []) {
  let entries = []
  try { entries = fs.readdirSync(root, { withFileTypes: true }) } catch { return out }
  for (const ent of entries) {
    if (ent.name.startsWith('.')) continue
    const p = path.join(root, ent.name)
    if (ent.isDirectory()) walkFiles(p, out)
    else if (ent.isFile() && ent.name.endsWith('.md')) out.push(p)
  }
  return out
}

const SYSTEM_PROMPT = [
  '你是「夜间自进化·记忆线」的判定器，只做一件事：判断一条记忆是否属于“规则/技能”材料，并在是的情况下产出一个可复用的 SKILL.md。',
  '事件、聊天记录、一次性任务结果、普通过程叙述 → is_skill_material=false，不生成技能。',
  '规则、约定、方法论、操作步骤、排查手册、用户长期偏好 → 可生成技能。',
  '技能必须是自包含、可执行的指导：适用场景 + 要点/步骤 + 检查清单；不要照抄大段事件原文，不要编造原文没有的依据。',
  'scope: 只对某个具体项目成立 → project（project 填已知项目名）；跨项目通用（某种开发方式、某引擎用法、设计理念、工具操作）→ generic。',
  '只输出一个 JSON 对象，不要代码块、不要额外解释。',
].join('\n')

function buildUserPrompt(item, knownProjects) {
  return [
    '已知项目（project 字段只能从这些名字或绝对路径中选）: ' + (knownProjects.map((p) => path.basename(p)).join(', ') || '(none)'),
    '记忆文件: ' + item.rel,
    '类别: ' + item.category + '；变更: ' + (item.changed ? '本轮新增/更新' : '历史未处理') + '；大小: ' + item.size + 'B',
    '--- 记忆内容（最多 6000 字）---',
    item.content,
    '--- 输出 JSON 结构 ---',
    '{',
    '  "memory_type": "event|rule|skill|preference|identity|other",',
    '  "is_skill_material": true|false,',
    '  "reason": "不超过 80 字的理由",',
    '  "scope": "project|generic|none",',
    '  "project": "项目名或 null",',
    '  "skill": {"name": "kebab-case-english-name（<=40 chars, a-z0-9-）", "description": "一句话描述（<=120字）", "body": "Markdown正文（适用场景/步骤或要点/检查清单，>=3行）"} 或 null',
    '}',
  ].join('\n')
}

export async function runMemoryLine({ store, llm, config = {}, stateDir, runDir, signal = null, log = () => {} }) {
  const home = config.home || os.homedir()
  const line = store.data.lines.memory
  const startedAt = nowIso()
  const parallel = Math.max(1, Number(config.aiParallel ?? MEMORY_PARALLEL))
  line.status = 'running'; line.startedAt = startedAt; line.message = '扫描记忆文件…'; line.poolSize = parallel
  store.touch()
  const stats = { totalFiles: 0, changedFiles: 0, archivedFiles: 0, candidates: 0, filteredOut: 0, processed: 0, skippedClassified: 0, capped: 0, failed: 0, skillsCreated: 0, skillsStaged: 0, skillsDuplicate: 0, skillsInvalid: 0, decisions: { event: 0, rule: 0, skill: 0, preference: 0, identity: 0, other: 0 } }
  try {
    const { roots } = listMemoryRoots(home)
    const prevArchive = readJson(path.join(stateDir, 'memory-index.json'), null) || { files: {} }
    const prevClassified = readJson(path.join(stateDir, 'memory-classified.json'), null) || { items: {} }
    const allFiles = []
    const changed = []
    const archiveDir = path.join(runDir, 'memory-archive')
    ensureDir(path.join(archiveDir, 'files'))
    for (const root of roots) {
      for (const abs of walkFiles(root.root)) {
        let buf, st
        try { buf = fs.readFileSync(abs); st = fs.statSync(abs) } catch { continue }
        const rel = root.prefix + '/' + path.relative(root.root, abs).split(path.sep).join('/')
        const digest = sha256(buf)
        const entry = { rel, abs, sha256: digest, size: st.size, mtimeMs: st.mtimeMs, peerId: root.peerId, changed: prevArchive.files?.[rel]?.sha256 !== digest }
        allFiles.push(entry)
        if (entry.changed) {
          changed.push(entry)
          const dest = path.join(archiveDir, 'files', rel)
          ensureDir(path.dirname(dest))
          try { fs.copyFileSync(abs, dest); entry.archivedTo = path.relative(runDir, dest) } catch { /* copy failure non-fatal */ }
        }
      }
    }
    stats.totalFiles = allFiles.length
    stats.changedFiles = changed.length
    stats.archivedFiles = changed.filter((f) => f.archivedTo).length
    line.totals = { ...stats }
    line.message = '归档完成：共 ' + stats.totalFiles + ' 个文件，新增/更新 ' + stats.changedFiles + ' 个'
    store.touch()
    const archiveIndex = {
      generatedAt: nowIso(),
      roots: roots.map((r) => r.root),
      totals: { totalFiles: stats.totalFiles, changedFiles: stats.changedFiles, archivedFiles: stats.archivedFiles },
      files: allFiles.map((f) => ({ rel: f.rel, sha256: f.sha256, size: f.size, mtimeMs: f.mtimeMs, changed: f.changed, archivedTo: f.archivedTo || null })),
    }
    writeJsonAtomic(path.join(archiveDir, 'index.json'), archiveIndex)
    writeJsonAtomic(path.join(stateDir, 'memory-index.json'), { updatedAt: nowIso(), files: Object.fromEntries(allFiles.map((f) => [f.rel, { sha256: f.sha256, size: f.size, mtimeMs: f.mtimeMs }])), lastArchive: path.relative(stateDir, path.join(archiveDir, 'index.json')) })
    addOutput(store, { kind: 'archive', line: 'memory', title: '记忆归档 ' + stats.totalFiles + ' 个文件（新增/更新 ' + stats.changedFiles + '）', detail: path.join(archiveDir, 'index.json') })

    const candidates = []
    for (const f of allFiles) {
      const category = classifyCategory(f.rel)
      f.category = category
      const classified = prevClassified.items?.[f.rel]?.sha === f.sha256
      if (classified) { stats.skippedClassified += 1; continue }
      if (isRuleLike(f.rel, category)) { candidates.push(f); continue }
      if (category === 'experiences') {
        let text = ''
        try { text = fs.readFileSync(f.abs, 'utf8').slice(0, 20000) } catch { /* unreadable -> filtered */ }
        if (isMemoryCandidate({ rel: f.rel, category, changed: f.changed, text }).ok) { candidates.push(f); continue }
      }
      stats.filteredOut += 1
    }
    stats.candidates = candidates.length
    candidates.sort((a, b) => {
      const pa = (isRuleLike(a.rel, a.category) ? 2 : 0) + (a.changed ? 1 : 0)
      const pb = (isRuleLike(b.rel, b.category) ? 2 : 0) + (b.changed ? 1 : 0)
      return pb - pa || b.mtimeMs - a.mtimeMs
    })
    const maxItems = Math.max(1, Number(config.memoryMaxItems || 120))
    const selected = candidates.slice(0, maxItems)
    stats.capped = Math.max(0, candidates.length - selected.length)
    line.message = '候选 ' + candidates.length + '（预筛排除 ' + stats.filteredOut + '），本轮判定 ' + selected.length + '（' + parallel + ' 路并行）'
    line.totals = { ...stats }
    store.touch()
    const knownProjects = listKnownProjects(home)
    const writer = config.skillWriter
    const tasks = selected.map((item, i) => addTask(store, { id: 'mem-' + String(i + 1).padStart(3, '0'), line: 'memory', kind: 'memory-classify', title: '记忆判定：' + path.basename(item.rel), status: 'queued', detail: item.rel, source: item.rel }))
    const selectedItems = selected
    const results = await runPool({
      items: selectedItems,
      concurrency: parallel,
      signal,
      worker: async (item, i) => {
        const task = tasks[i]
        updateTask(store, task.id, { status: 'running', startedAt: nowIso() })
        let content = ''
        try { content = fs.readFileSync(item.abs, 'utf8').slice(0, 6000) } catch (e) { throw new Error('read failed: ' + (e?.message || e)) }
        item.content = content
        const r = await llm.chatJson([{ role: 'system', content: SYSTEM_PROMPT }, { role: 'user', content: buildUserPrompt(item, knownProjects) }], { maxTokens: 5000, signal })
        const j = r.json || {}
        if (typeof j !== 'object' || Array.isArray(j)) throw new Error('model did not return an object')
        return { json: j, item }
      },
    })
    let failed = 0, processed = 0
    for (let i = 0; i < selectedItems.length; i++) {
      const item = selectedItems[i]
      const task = tasks[i]
      const res = results[i]
      if (!res || !res.ok) {
        failed += 1
        const err = res ? res.error : (signal?.aborted ? 'deadline/interrupted before start' : 'not run')
        updateTask(store, task.id, { status: signal?.aborted && !res ? 'skipped' : 'failed', finishedAt: nowIso(), detail: item.rel, error: String(err).slice(0, 300) })
        continue
      }
      processed += 1
      const j = res.value.json
      const mt = ['event', 'rule', 'skill', 'preference', 'identity', 'other'].includes(j.memory_type) ? j.memory_type : 'other'
      stats.decisions[mt] += 1
      const wantsSkill = isTrue(j.is_skill_material) && j.skill && typeof j.skill === 'object'
      prevClassified.items[item.rel] = { sha: item.sha256, memory_type: mt, is_skill_material: wantsSkill, at: nowIso() }
      let taskDetail = mt + (wantsSkill ? ' → 技能材料' : '')
      if (wantsSkill) {
        const w = writer.writeSkill({ name: j.skill.name, description: j.skill.description, body: j.skill.body, scope: j.scope, project: j.project, sourcePeer: item.peerId, line: 'memory', source: item.rel })
        if (w.status === 'staged') {
          stats.skillsStaged += 1
          taskDetail += ' → 待审技能 ' + w.name + ' (' + w.scope + '，质量 ' + w.quality + ')'
          prevClassified.items[item.rel].skill = w.name
        } else if (w.status === 'duplicate') { stats.skillsDuplicate += 1; taskDetail += ' → 技能重复(' + w.name + (w.reason ? '：' + w.reason : '') + ')' }
        else { stats.skillsInvalid += 1; taskDetail += ' → 技能无效: ' + (w.reason || '') }
      }
      updateTask(store, task.id, { status: 'done', finishedAt: nowIso(), detail: item.rel, result: taskDetail })
    }
    stats.processed = processed; stats.failed = failed
    Object.assign(line.totals, stats)
    line.message = '判定 ' + processed + ' 条，失败 ' + failed + '；技能待审 ' + stats.skillsStaged + ' 个（重复 ' + stats.skillsDuplicate + '，无效 ' + stats.skillsInvalid + '）' + (stats.capped ? '；超上限暂缓 ' + stats.capped + ' 条' : '')
    writeJsonAtomic(path.join(stateDir, 'memory-classified.json'), { updatedAt: nowIso(), items: prevClassified.items })
    line.status = 'done'; line.finishedAt = nowIso(); store.touch()
    log('[memory] ' + line.message)
    return stats
  } catch (e) {
    line.status = 'failed'; line.finishedAt = nowIso(); line.message = '记忆线失败: ' + String(e?.message || e)
    line.totals = { ...stats }
    store.data.lastError = line.message
    store.touch()
    log('[memory] ' + line.message)
    return stats
  }
}
