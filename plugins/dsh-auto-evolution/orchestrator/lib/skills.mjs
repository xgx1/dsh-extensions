// 技能候选治理：质量评分、启发式去重、staging 待审、限额发布与回滚。
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import crypto from 'node:crypto'
import { readJson, writeJsonAtomic, ensureDir, nowIso } from './state.mjs'

export function slugifySkillName(raw) {
  let s = String(raw || '').trim().toLowerCase()
  s = s.replace(/[\s_]+/g, '-').replace(/[^a-z0-9-]/g, '').replace(/-+/g, '-').replace(/^-|-$/g, '')
  if (s.length > 48) s = s.slice(0, 48).replace(/-+$/, '')
  return s
}

export function listKnownProjects(home = os.homedir()) {
  const dirs = []
  const projRoot = path.join(home, 'projects')
  try { for (const name of fs.readdirSync(projRoot)) { if (!name.startsWith('.')) dirs.push(path.join(projRoot, name)) } } catch { /* ignore */ }
  for (const extra of ['/mnt/Storage/projects/MyAI', '/mnt/Storage/projects-legacy/MyAI']) { try { if (fs.statSync(extra).isDirectory()) dirs.push(extra) } catch { /* ignore */ } }
  return Array.from(new Set(dirs))
}

// "-home-sx-projects-ps-tool" <-> "/home/sx/projects/ps-tool"
export function peerIdToPath(peerId) {
  const s = String(peerId || '')
  if (!s.startsWith('-')) return null
  return '/' + s.slice(1).replace(/-/g, '/')
}

export function resolveProject({ name, projectPath, sourcePeer, home = os.homedir() } = {}) {
  const candidates = []
  if (projectPath) candidates.push(String(projectPath))
  if (name) {
    const n = String(name).trim()
    if (n.startsWith('/')) candidates.push(n)
    else if (n.startsWith('~/')) candidates.push(path.join(home, n.slice(2)))
    else { candidates.push(n); candidates.push(path.join(home, 'projects', n)); if (home === '/home/sx') candidates.push(path.join('/mnt/Storage/projects', n)) }
  }
  if (sourcePeer) { const p = peerIdToPath(sourcePeer); if (p) candidates.push(p) }
  const allowedRoots = home === '/home/sx' ? [home + '/', '/mnt/Storage/projects/', '/mnt/Storage/projects-legacy/', '/mnt/Video2/'] : [home + '/']
  for (let c of candidates) {
    if (c.startsWith('~/')) c = path.join(home, c.slice(2))
    try {
      const real = fs.realpathSync(c)
      if (!fs.statSync(real).isDirectory()) continue
      const ok = allowedRoots.some((root) => real === root.slice(0, -1) || real.startsWith(root))
      if (ok && real !== home && real !== home + '/projects') return real
    } catch { /* next */ }
  }
  return null
}

const STAGE_META = '.dsh-auto-evolution.json'

const STOP_WORDS = new Set(['skill', 'skills', 'auto', 'rule', 'rules', 'workflow', 'guide', 'topic', 'topics', 'tool', 'tools', 'check', 'checklist', 'review', 'drawing', 'image', 'screenshot', 'artifact', 'ingest', 'normalize', 'policy', 'logging', 'archive', 'naming', 'quality', 'pipeline', 'step', 'steps', 'test', 'demo'])

function tokenSet(text) {
  const s = String(text || '').toLowerCase().replace(/[^0-9a-z\u4e00-\u9fff]+/g, ' ')
  const words = s.split(/\s+/).filter((w) => w.length >= 3)
  const compact = s.replace(/\s+/g, '')
  const grams = []
  for (let i = 0; i < compact.length - 2; i++) grams.push(compact.slice(i, i + 3))
  return new Set([...words, ...grams])
}

function nameTokens(name) {
  return new Set(String(name || '').toLowerCase().split(/[-_]+/).filter((t) => t.length >= 2 && !STOP_WORDS.has(t)))
}

function jaccard(a, b) {
  if (!a.size || !b.size) return 0
  let inter = 0
  for (const x of a) if (b.has(x)) inter += 1
  return inter / (a.size + b.size - inter)
}

// 轻量相似度：描述字符 trigram 相似 75% + 名称 token 相似 25%（过滤通用词）。用于挡住近重复/改写，不追求语义理解。
export function skillSimilarity(a, b) {
  const A = { d: tokenSet(a.description), n: nameTokens(a.name) }
  const B = { d: tokenSet(b.description), n: nameTokens(b.name) }
  if (a._d && a._n) { A.d = a._d; A.n = a._n }
  if (b._d && b._n) { B.d = b._d; B.n = b._n }
  return 0.75 * jaccard(A.d, B.d) + 0.25 * jaccard(A.n, B.n)
}

export function scoreSkill({ name, description, body } = {}) {
  let score = 40
  const notes = []
  const b = String(body || '')
  const len = b.length
  if (len >= 200 && len <= 8000) { score += 15; notes.push('body-good') }
  else if (len >= 80) { score += 8; notes.push('body-short') }
  else notes.push('body-too-short')
  if (/(^|\n)\s*#{1,4}\s*.*(适用场景|适用|何时使用|触发)/.test(b)) { score += 10; notes.push('has-scenario') }
  if (/(^|\n)\s*#{1,4}\s*.*(步骤|流程|方法|做法|操作)/.test(b)) { score += 10; notes.push('has-steps') }
  if (/(^|\n)\s*#{1,4}\s*.*(检查清单|注意事项|验证|完成标准|验收|自查)/.test(b)) { score += 10; notes.push('has-checks') }
  const dl = String(description || '').length
  if (dl >= 12 && dl <= 240) { score += 5; notes.push('desc-ok') } else notes.push('desc-weak')
  if (/^[a-z0-9]+(?:-[a-z0-9]+)+$/.test(String(name || ''))) { score += 5; notes.push('name-kebab') }
  else notes.push('name-non-kebab')
  if (/TODO|TBD|待补充|占位|不确定|可能吧/i.test(b)) { score -= 10; notes.push('hedging') }
  return { score: Math.max(0, Math.min(100, score)), notes }
}

function parseDescription(content) {
  const m = /^---\s*\n([\s\S]*?)\n---/.exec(content)
  const fm = m ? m[1] : ''
  const d = /description:\s*(.*)/.exec(fm)
  let desc = d ? d[1].trim() : ''
  try { if (desc.startsWith('"')) desc = JSON.parse(desc) } catch { /* raw */ }
  return String(desc || '')
}

export function createSkillWriter({ stateDir, home = os.homedir(), runDir = null, runId = null, config = {} } = {}) {
  const registryFile = path.join(stateDir, 'generated-skills.json')
  let registry = readJson(registryFile, null)
  if (!registry || typeof registry !== 'object') registry = { updatedAt: nowIso(), skills: {}, hashes: {} }
  if (!registry.skills) registry.skills = {}
  if (!registry.hashes) registry.hashes = {}
  const stagedFile = path.join(stateDir, 'staged-skills.json')
  let staged = readJson(stagedFile, null)
  if (!staged || typeof staged !== 'object') staged = { updatedAt: nowIso(), items: {}, hashes: {} }
  if (!staged.items) staged.items = {}
  if (!staged.hashes) staged.hashes = {}
  const runtimeSkillsDir = path.join(home, '.dsh', 'skills')
  const personalDir = path.join(home, 'projects', 'my-skills', '_auto')
  const stagingDir = path.join(stateDir, 'staging', 'skills')
  const retiredDir = path.join(stateDir, 'retired-skills')
  const maxPublishPerRun = Math.max(0, Number(config.maxPublishPerRun ?? config.publishMaxPerNight ?? 10))
  const minQuality = Number(config.minSkillQuality ?? 60)
  const simThreshold = Number(config.dedupeSimilarity ?? 0.35)
  let corpus = null

  function saveRegistry() { registry.updatedAt = nowIso(); writeJsonAtomic(registryFile, registry) }
  function saveStaged() { staged.updatedAt = nowIso(); writeJsonAtomic(stagedFile, staged) }

  function liveTaken(name) {
    if (registry.skills[name] || staged.items[name]) return true
    try { fs.lstatSync(path.join(runtimeSkillsDir, name)); return true } catch { return false }
  }

  function loadCorpus() {
    if (corpus) return corpus
    corpus = []
    const seen = new Set()
    try {
      for (const name of fs.readdirSync(runtimeSkillsDir)) {
        if (seen.has(name)) continue
        const p = path.join(runtimeSkillsDir, name, 'SKILL.md')
        let content = ''; try { content = fs.readFileSync(p, 'utf8') } catch { continue }
        const description = parseDescription(content)
        corpus.push({ name, description, _d: tokenSet(description), _n: nameTokens(name) })
        seen.add(name)
      }
    } catch { /* no runtime skills dir */ }
    for (const it of Object.values(registry.skills)) {
      if (seen.has(it.name)) continue
      corpus.push({ name: it.name, description: it.description || '', _d: tokenSet(it.description || ''), _n: nameTokens(it.name) })
      seen.add(it.name)
    }
    for (const it of Object.values(staged.items)) {
      if (seen.has(it.name)) continue
      corpus.push({ name: it.name, description: it.description || '', _d: tokenSet(it.description || ''), _n: nameTokens(it.name) })
      seen.add(it.name)
    }
    return corpus
  }

  function bestSimilar(name, description) {
    const cand = { name, description, _d: tokenSet(description), _n: nameTokens(name) }
    let best = { score: 0, name: null }
    for (const it of loadCorpus()) {
      if (it.name === name) return { score: 1.0, name: it.name }
      const score = skillSimilarity(cand, it)
      if (score > best.score) best = { score, name: it.name }
    }
    return best
  }

  function rememberCorpus(name, description) {
    if (!corpus) return
    if (corpus.some((x) => x.name === name)) return
    corpus.push({ name, description, _d: tokenSet(description), _n: nameTokens(name) })
  }

  function stageSkill(input = {}) {
    const srcName = slugifySkillName(input.name)
    if (!srcName || srcName.length < 3) return { status: 'invalid', reason: 'bad skill name' }
    const description = String(input.description || '').replace(/\s+/g, ' ').trim().slice(0, 240)
    if (description.length < 12) return { status: 'invalid', reason: 'description too short' }
    let body = String(input.body || '').trim()
    if (body.length < 40) return { status: 'invalid', reason: 'body too short' }
    if (body.length > 12000) body = body.slice(0, 12000) + '\n…（已截断）'
    const hash = crypto.createHash('sha256').update(srcName + '\n' + description + '\n' + body).digest('hex')
    if (registry.hashes[hash]) return { status: 'duplicate', name: registry.hashes[hash], reason: 'same content already published' }
    if (staged.hashes[hash]) return { status: 'duplicate', name: staged.hashes[hash], reason: 'same content already staged' }
    const sim = bestSimilar(srcName, description)
    if (sim.score >= simThreshold) return { status: 'duplicate', name: sim.name, reason: 'similar to ' + sim.name + ' (' + sim.score.toFixed(2) + ')', similarity: Number(sim.score.toFixed(3)) }
    let scope = input.scope === 'project' ? 'project' : 'generic'
    let projectPath = null
    let fallback = null
    if (scope === 'project') {
      const projName = input.project || input.projectName || input.projectPath
      projectPath = resolveProject({ name: input.project || input.projectName, projectPath: input.projectPath, sourcePeer: input.sourcePeer, home })
      if (!projectPath) { scope = 'generic'; fallback = 'project target unresolved: ' + String(projName || '(none)') }
    }
    let name = srcName
    for (let i = 2; liveTaken(name) && i < 40; i++) name = srcName.slice(0, 44) + '-' + i
    if (liveTaken(name)) return { status: 'duplicate', name, reason: 'name taken' }
    const destDir = path.join(stagingDir, name)
    ensureDir(destDir)
    const content = '---\nname: ' + name + '\ndescription: ' + JSON.stringify(description) + '\n---\n\n' + body + '\n'
    const skillFile = path.join(destDir, 'SKILL.md')
    const q = scoreSkill({ name, description, body })
    const meta = { generatedBy: 'dsh-auto-evolution', name, requestedName: srcName, description, scope, projectPath, fallback, line: input.line || null, source: input.source || null, hash, quality: q.score, qualityNotes: q.notes, createdAt: nowIso(), runId: input.runId || runId || null }
    fs.writeFileSync(skillFile, content)
    fs.writeFileSync(path.join(destDir, STAGE_META), JSON.stringify(meta, null, 2))
    if (runDir) {
      const runStage = path.join(runDir, 'staged-skills', name)
      ensureDir(runStage)
      fs.writeFileSync(path.join(runStage, 'SKILL.md'), content)
      fs.writeFileSync(path.join(runStage, STAGE_META), JSON.stringify(meta, null, 2))
    }
    const rec = { ...meta, stagePath: destDir, stageFile: skillFile }
    staged.items[name] = rec
    staged.hashes[hash] = name
    saveStaged()
    rememberCorpus(name, description)
    return { status: 'staged', name, scope, projectPath, path: skillFile, stageFile: skillFile, description, hash, quality: q.score, qualityNotes: q.notes, fallback }
  }

  function publishStaged(name, { force = false } = {}) {
    const rec = staged.items[name]
    if (!rec) return { ok: false, error: 'not staged: ' + name }
    if (!force && rec.quality < minQuality) return { ok: false, error: 'quality ' + rec.quality + ' below min ' + minQuality + ' (use --force to publish)' }
    let finalName = rec.name
    let targetDir = ''
    for (let i = 1; i < 40; i++) {
      const candName = i === 1 ? rec.name : rec.requestedName.slice(0, 40) + '-' + i
      const candDir = rec.scope === 'project' && rec.projectPath ? path.join(rec.projectPath, '.dsh', 'skills', candName) : path.join(personalDir, candName)
      let linkExists = false; try { fs.lstatSync(path.join(runtimeSkillsDir, candName)); linkExists = true } catch { /* none */ }
      if (!registry.skills[candName] && !linkExists && !fs.existsSync(candDir)) { finalName = candName; targetDir = candDir; break }
    }
    if (!targetDir) return { ok: false, error: 'cannot allocate name for ' + name }
    ensureDir(targetDir)
    let content = fs.readFileSync(rec.stageFile, 'utf8')
    if (finalName !== rec.name) content = content.replace(/^name:\s*.*$/m, 'name: ' + finalName)
    const skillFile = path.join(targetDir, 'SKILL.md')
    fs.writeFileSync(skillFile, content)
    const meta = { generatedBy: 'dsh-auto-evolution', name: finalName, requestedName: rec.requestedName, description: rec.description, scope: rec.scope, projectPath: rec.projectPath, fallback: rec.fallback || null, line: rec.line, source: rec.source, hash: rec.hash, quality: rec.quality, qualityNotes: rec.qualityNotes, createdAt: rec.createdAt, publishedAt: nowIso() }
    fs.writeFileSync(path.join(targetDir, STAGE_META), JSON.stringify(meta, null, 2))
    ensureDir(runtimeSkillsDir)
    const linkPath = path.join(runtimeSkillsDir, finalName)
    try { fs.symlinkSync(targetDir, linkPath, 'dir') } catch (e) { if (e?.code !== 'EEXIST') throw e }
    let copyPath = null
    if (runDir) { copyPath = path.join(runDir, 'skills', finalName, 'SKILL.md'); ensureDir(path.dirname(copyPath)); fs.writeFileSync(copyPath, content) }
    registry.skills[finalName] = { name: finalName, scope: rec.scope, projectPath: rec.projectPath, path: skillFile, link: linkPath, line: rec.line, source: rec.source, description: rec.description, hash: rec.hash, quality: rec.quality, qualityNotes: rec.qualityNotes, generatedBy: 'dsh-auto-evolution', status: 'published', createdAt: rec.createdAt, publishedAt: meta.publishedAt, copyPath, fallback: rec.fallback || null }
    registry.hashes[rec.hash] = finalName
    saveRegistry()
    delete staged.items[name]
    if (staged.hashes[rec.hash] === name) delete staged.hashes[rec.hash]
    saveStaged()
    try { fs.rmSync(rec.stagePath, { recursive: true, force: true }) } catch { /* ignore */ }
    return { status: 'published', ok: true, name: finalName, requestedName: rec.name, scope: rec.scope, projectPath: rec.projectPath, path: skillFile, link: linkPath, description: rec.description, quality: rec.quality, line: rec.line, source: rec.source, fallback: rec.fallback || null, copyPath }
  }

  function promotePending({ limit = maxPublishPerRun, runId = null } = {}) {
    const pool = runId ? Object.values(staged.items).filter((it) => it.runId === runId) : Object.values(staged.items)
    const eligible = pool.filter((it) => it.quality >= minQuality).sort((a, b) => b.quality - a.quality || String(a.createdAt).localeCompare(String(b.createdAt)))
    const published = []
    const errors = []
    for (const rec of eligible) {
      if (published.length >= limit) break
      const r = publishStaged(rec.name)
      if (r.ok) published.push(r); else errors.push({ name: rec.name, error: r.error })
    }
    const remaining = (runId ? Object.values(staged.items).filter((it) => it.runId === runId) : Object.values(staged.items)).map((it) => ({ ...it }))
    return { published, staged: remaining, errors, limit }
  }

  function rejectStaged(name) {
    const rec = staged.items[name]
    if (!rec) return { ok: false, error: 'not staged: ' + name }
    delete staged.items[name]
    for (const [h, n] of Object.entries(staged.hashes)) if (n === name) delete staged.hashes[h]
    saveStaged()
    try { fs.rmSync(rec.stagePath, { recursive: true, force: true }) } catch { /* ignore */ }
    return { ok: true, name }
  }

  function retireSkill(name) {
    const rec = registry.skills[name]
    if (!rec) return { ok: false, error: 'not a generated published skill: ' + name }
    const skillFile = String(rec.path || '')
    const dir = path.dirname(skillFile)
    if (path.basename(dir) !== name || path.basename(skillFile) !== 'SKILL.md') return { ok: false, error: 'unexpected skill path' }
    const allowed = [path.join(home, 'projects') + path.sep, '/mnt/Storage/projects/', '/mnt/Storage/projects-legacy/']
    if (!allowed.some((root) => dir.startsWith(root))) return { ok: false, error: 'skill path outside allowed roots: ' + dir }
    const isAutoPath = dir.startsWith(personalDir + path.sep) || dir.includes(path.sep + '.dsh' + path.sep + 'skills' + path.sep)
    if (!isAutoPath) return { ok: false, error: 'not an auto-skill path: ' + dir }
    ensureDir(retiredDir)
    const retiredTo = path.join(retiredDir, name + '-' + new Date().toISOString().replace(/[:.]/g, '-'))
    let moved = false
    if (fs.existsSync(dir)) { try { fs.renameSync(dir, retiredTo); moved = true } catch (e) { try { fs.cpSync(dir, retiredTo, { recursive: true }); fs.rmSync(dir, { recursive: true, force: true }); moved = true } catch (e2) { return { ok: false, error: 'retire move failed: ' + String(e2?.message || e2) } } } }
    const link = path.join(runtimeSkillsDir, name)
    try { if (fs.lstatSync(link).isSymbolicLink()) fs.unlinkSync(link) } catch { /* ignore */ }
    delete registry.skills[name]
    for (const [h, n] of Object.entries(registry.hashes)) if (n === name) delete registry.hashes[h]
    saveRegistry()
    corpus = null
    return { ok: true, name, retiredTo: moved ? retiredTo : null }
  }

  function listSkills() {
    return { published: Object.values(registry.skills), staged: Object.values(staged.items) }
  }

  return { writeSkill: stageSkill, stageSkill, publishStaged, promotePending, rejectStaged, retireSkill, listSkills, registry, staged, personalDir, runtimeSkillsDir, stagingDir, retiredDir, saveRegistry, saveStaged }
}
