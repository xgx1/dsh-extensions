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

// 一等公民权威技能仓库（彻底废弃 ~/projects/my-skills/_auto/）
export const AUTHORITATIVE_REPOS = ['self-dsh', 'self-ops', 'self-ue', 'self-desktop', 'project']
// 16 个细粒度全局上下文分组（外加按需工具组 browser/reverse-eng/skill-evolution）
export const CONTEXT_GROUPS_16 = [
  'base', 'code-search', 'software-dev', 'dotnet', 'git-release', 'rust',
  'unreal', 'unity', '3d', 'gis', 'ui-design', 'docs-notes',
  'dsh-dev', 'desktop-ops', 'media', 'browser', 'reverse-eng', 'skill-evolution',
]

export function recommendSkillTarget({ name = '', description = '', body = '', scope = 'generic', projectPath = null, targetRepo = null, targetGroup = null } = {}) {
  if (scope === 'project' && projectPath) {
    const projName = path.basename(String(projectPath))
    return {
      targetRepo: 'project',
      targetGroup: targetGroup && CONTEXT_GROUPS_16.includes(targetGroup) ? targetGroup : ('project:' + projName),
      targetPathHint: path.join(String(projectPath), '.dsh', 'skills', String(name || '<skill>')),
      reason: '项目范围技能，直接归位项目 .dsh/skills/',
    }
  }
  const blob = (String(name) + ' ' + String(description) + ' ' + String(body).slice(0, 1200)).toLowerCase()
  let repo = 'self-dsh'
  let group = 'dsh-dev'
  let reason = '默认归位 self-dsh / dsh-dev'
  const rules = [
    { re: /unreal|ue5|ue6|umg|commonui|blueprint|uasset|vr|openxr|game-mod|modding|游戏修改/, repo: 'self-ue', group: 'unreal', reason: '匹配 UE/VR/游戏领域关键词' },
    { re: /unity|il2cpp/, repo: 'self-ue', group: 'unity', reason: '匹配 Unity 领域关键词' },
    { re: /blender|sculta|3d|mesh|fbx|glb/, repo: 'self-ops', group: '3d', reason: '匹配 3D/Blender 领域关键词' },
    { re: /rustgis|qgis|geojson|shapefile|gis/, repo: 'self-ops', group: 'gis', reason: '匹配 GIS 领域关键词' },
    { re: /niri|wayland|openrgb|rgb|printer|打印|喷墨|桌面|fcitx|waybar|seat-probe|scoped-input/, repo: 'self-desktop', group: 'desktop-ops', reason: '匹配 Linux 桌面/硬件运维关键词' },
    { re: /clash|mihomo|proxy|代理|dns|网盘|传输|ssh|nushell|systemd/, repo: 'self-ops', group: 'desktop-ops', reason: '匹配代理/网络/系统运维关键词' },
    { re: /ego|browser|浏览器|登录|spa|cookie|captcha|playwright/, repo: 'self-ops', group: 'browser', reason: '匹配浏览器自动化关键词' },
    { re: /av1|jxl|ffmpeg|transcode|转码|音频|视频|图片|绘图|drawing|image|watermark|ocr|anime|番剧|pstool/, repo: 'self-ops', group: 'media', reason: '匹配媒体/绘图/转码关键词' },
    { re: /reverse|apk|dex|jar|ghidra|ida|逆向|反编译/, repo: 'self-ops', group: 'reverse-eng', reason: '匹配逆向工程关键词' },
    { re: /rust|cargo|tokio|clippy/, repo: 'self-ops', group: 'rust', reason: '匹配 Rust 开发关键词' },
    { re: /dotnet|csharp|c#|msbuild|rider|mstest/, repo: 'self-dsh', group: 'dotnet', reason: '匹配 .NET/C# 关键词' },
    { re: /git-|branch|merge|release|changelog|发布|子模块/, repo: 'self-ops', group: 'git-release', reason: '匹配 Git/发布流程关键词' },
    { re: /material|md3|dracula|css|ui|设计系统|换肤|视觉|frontend/, repo: 'self-dsh', group: 'ui-design', reason: '匹配 UI/设计系统关键词' },
    { re: /obsidian|pdf|markdown|docx|pptx|visual-explainer|文档|排版/, repo: 'self-dsh', group: 'docs-notes', reason: '匹配文档与笔记关键词' },
    { re: /darwin|skillopt|skilllens|evalopt|skillevaluator|hermes-evolve|技能进化/, repo: 'self-dsh', group: 'skill-evolution', reason: '匹配技能进化工具链关键词' },
    { re: /turso|toml|sqlite|database|tdd|refactor|重构|测试|debug|存储选型/, repo: 'self-dsh', group: 'software-dev', reason: '匹配通用软件开发关键词' },
    { re: /dsh|openviking|cordis|plugin|插件|记忆|profile|identity|model|路由|凭据|授权/, repo: 'self-dsh', group: 'dsh-dev', reason: '匹配 DSH/记忆/凭据治理关键词' },
  ]
  for (const r of rules) {
    if (r.re.test(blob)) { repo = r.repo; group = r.group; reason = r.reason; break }
  }
  if (targetRepo && AUTHORITATIVE_REPOS.includes(targetRepo) && targetRepo !== 'project') repo = targetRepo
  if (targetGroup && CONTEXT_GROUPS_16.includes(targetGroup)) group = targetGroup
  return {
    targetRepo: repo,
    targetGroup: group,
    targetPathHint: 'dsh-extensions/skills/' + repo + '/' + String(name || '<skill>'),
    reason,
  }
}

export function resolveSkillsReposRoot({ home = os.homedir(), config = {} } = {}) {
  if (config.skillsReposRoot) return String(config.skillsReposRoot)
  if (process.env.DSH_SKILLS_REPOS_ROOT) return String(process.env.DSH_SKILLS_REPOS_ROOT)
  if (home === '/home/sx') {
    for (const cand of ['/mnt/Storage/projects/MyAI/dsh-extensions/skills', '/mnt/Storage/projects/MyAI-refactor/dsh-extensions/skills']) {
      try { if (fs.statSync(cand).isDirectory()) return cand } catch { /* next */ }
    }
  }
  return path.join(home, 'projects', 'dsh-extensions', 'skills')
}

export function recordApprovalFeedback({ stateDir, action, item, targetRepo = null, targetGroup = null, reason = '' } = {}) {
  if (!stateDir || !item) return null
  const eoDir = path.join(stateDir, 'evalopt')
  ensureDir(eoDir)
  const fbFile = path.join(eoDir, 'approval-feedback.jsonl')
  const entry = {
    at: nowIso(),
    action: action === 'approve' ? 'approve' : 'reject',
    name: item.name || item.id || 'unknown',
    description: item.description || '',
    quality: item.quality ?? null,
    line: item.line || item.engine || null,
    targetRepo: targetRepo || item.targetRepo || null,
    targetGroup: targetGroup || item.targetGroup || null,
    reason: String(reason || '').slice(0, 300),
    preview: String(item.preview || item.body || '').slice(0, 1200),
  }
  fs.appendFileSync(fbFile, JSON.stringify(entry) + '\n')
  // 若已有 approve 与 reject 样本，自动合成成对偏好供 EvalOpt 攒满 >=60 对后解锁 evolve
  try {
    const lines = fs.readFileSync(fbFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
    const approvals = lines.filter((x) => x.action === 'approve')
    const rejections = lines.filter((x) => x.action === 'reject')
    const pairsFile = path.join(eoDir, 'pairs.jsonl')
    const existingIds = new Set()
    if (fs.existsSync(pairsFile)) {
      for (const l of fs.readFileSync(pairsFile, 'utf8').split('\n').filter(Boolean)) {
        try { existingIds.add(JSON.parse(l).id) } catch { /* ignore */ }
      }
    }
    const counterpart = entry.action === 'approve' ? rejections[rejections.length - 1] : approvals[approvals.length - 1]
    if (counterpart) {
      const winner = entry.action === 'approve' ? entry : counterpart
      const loser = entry.action === 'approve' ? counterpart : entry
      const pairId = 'human-' + winner.name + '-vs-' + loser.name
      if (!existingIds.has(pairId)) {
        const pair = {
          id: pairId,
          task: 'Evaluate candidate skill quality, non-duplication, and actionability for DSH',
          output_a: '# ' + winner.name + '\n' + winner.description + '\n\n' + winner.preview,
          output_b: '# ' + loser.name + '\n' + loser.description + '\n\n' + loser.preview,
          preference: 'A',
          source: 'human-approval-10030',
          at: nowIso(),
        }
        fs.appendFileSync(pairsFile, JSON.stringify(pair) + '\n')
      }
    }
  } catch { /* non-fatal */ }
  return entry
}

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
  const skillsReposRoot = resolveSkillsReposRoot({ home, config })
  const stagingDir = path.join(stateDir, 'staging', 'skills')
  const retiredDir = path.join(stateDir, 'retired-skills')
  // 默认 0 自动发布铁律：除非显式配置 >0，否则全部留在 staging 等待 10030 人工审批
  const maxPublishPerRun = Math.max(0, Number(config.maxPublishPerRun ?? config.publishMaxPerNight ?? 0))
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
    const recTarget = recommendSkillTarget({ name, description, body, scope, projectPath, targetRepo: input.targetRepo, targetGroup: input.targetGroup })
    const meta = {
      generatedBy: 'dsh-auto-evolution',
      name,
      requestedName: srcName,
      description,
      scope,
      projectPath,
      targetRepo: recTarget.targetRepo,
      targetGroup: recTarget.targetGroup,
      targetPathHint: recTarget.targetPathHint,
      targetReason: recTarget.reason,
      fallback,
      line: input.line || null,
      engine: input.engine || input.line || 'dsh-auto-evolution',
      source: input.source || null,
      hash,
      quality: q.score,
      qualityNotes: q.notes,
      preview: body.slice(0, 600),
      createdAt: nowIso(),
      runId: input.runId || runId || null,
    }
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
    return { status: 'staged', name, scope, projectPath, targetRepo: recTarget.targetRepo, targetGroup: recTarget.targetGroup, path: skillFile, stageFile: skillFile, description, hash, quality: q.score, qualityNotes: q.notes, fallback }
  }

  function publishStaged(name, { force = false, targetRepo = null, targetGroup = null, projectPath: overrideProject = null, recordFeedback = false } = {}) {
    const rec = staged.items[name]
    if (!rec) return { ok: false, error: 'not staged: ' + name }
    if (!force && rec.quality < minQuality) return { ok: false, error: 'quality ' + rec.quality + ' below min ' + minQuality + ' (use --force to publish)' }
    const effProject = overrideProject ? resolveProject({ projectPath: overrideProject, home }) : rec.projectPath
    const fallbackTarget = recommendSkillTarget({ name: rec.name, description: rec.description, body: rec.preview || '', scope: effProject ? 'project' : rec.scope, projectPath: effProject })
    let effRepo = targetRepo || rec.targetRepo || fallbackTarget.targetRepo
    if (!AUTHORITATIVE_REPOS.includes(effRepo)) effRepo = fallbackTarget.targetRepo
    if (effRepo === 'project' && !effProject) return { ok: false, error: 'project target requested without valid projectPath' }
    const effGroup = targetGroup || rec.targetGroup || fallbackTarget.targetGroup
    const effScope = effRepo === 'project' ? 'project' : 'generic'
    let finalName = rec.name
    let targetDir = ''
    for (let i = 1; i < 40; i++) {
      const candName = i === 1 ? rec.name : (rec.requestedName || rec.name).slice(0, 40) + '-' + i
      const candDir = effRepo === 'project' && effProject
        ? path.join(effProject, '.dsh', 'skills', candName)
        : path.join(skillsReposRoot, effRepo, candName)
      let linkExists = false; try { fs.lstatSync(path.join(runtimeSkillsDir, candName)); linkExists = true } catch { /* none */ }
      if (!registry.skills[candName] && !linkExists && !fs.existsSync(candDir)) { finalName = candName; targetDir = candDir; break }
    }
    if (!targetDir) return { ok: false, error: 'cannot allocate name for ' + name }
    ensureDir(targetDir)
    let content = fs.readFileSync(rec.stageFile, 'utf8')
    if (finalName !== rec.name) content = content.replace(/^name:\s*.*$/m, 'name: ' + finalName)
    const skillFile = path.join(targetDir, 'SKILL.md')
    fs.writeFileSync(skillFile, content)
    const meta = {
      generatedBy: 'dsh-auto-evolution',
      name: finalName,
      requestedName: rec.requestedName || rec.name,
      description: rec.description,
      scope: effScope,
      projectPath: effRepo === 'project' ? effProject : null,
      targetRepo: effRepo,
      targetGroup: effGroup,
      fallback: rec.fallback || null,
      line: rec.line,
      engine: rec.engine || rec.line || 'dsh-auto-evolution',
      source: rec.source,
      hash: rec.hash,
      quality: rec.quality,
      qualityNotes: rec.qualityNotes,
      createdAt: rec.createdAt,
      publishedAt: nowIso(),
    }
    fs.writeFileSync(path.join(targetDir, STAGE_META), JSON.stringify(meta, null, 2))
    ensureDir(runtimeSkillsDir)
    const linkPath = path.join(runtimeSkillsDir, finalName)
    try {
      try { if (fs.lstatSync(linkPath).isSymbolicLink()) fs.unlinkSync(linkPath) } catch { /* none */ }
      fs.symlinkSync(targetDir, linkPath, 'dir')
    } catch (e) { if (e?.code !== 'EEXIST') throw e }
    let copyPath = null
    if (runDir) { copyPath = path.join(runDir, 'skills', finalName, 'SKILL.md'); ensureDir(path.dirname(copyPath)); fs.writeFileSync(copyPath, content) }
    registry.skills[finalName] = {
      name: finalName, scope: effScope, projectPath: effRepo === 'project' ? effProject : null,
      targetRepo: effRepo, targetGroup: effGroup,
      path: skillFile, link: linkPath, line: rec.line, engine: meta.engine, source: rec.source,
      description: rec.description, hash: rec.hash, quality: rec.quality, qualityNotes: rec.qualityNotes,
      generatedBy: 'dsh-auto-evolution', status: 'published', createdAt: rec.createdAt, publishedAt: meta.publishedAt,
      copyPath, fallback: rec.fallback || null,
    }
    registry.hashes[rec.hash] = finalName
    saveRegistry()
    delete staged.items[name]
    if (staged.hashes[rec.hash] === name) delete staged.hashes[rec.hash]
    saveStaged()
    if (recordFeedback) recordApprovalFeedback({ stateDir, action: 'approve', item: { ...rec, body: content }, targetRepo: effRepo, targetGroup: effGroup })
    try { fs.rmSync(rec.stagePath, { recursive: true, force: true }) } catch { /* ignore */ }
    return { status: 'published', ok: true, name: finalName, requestedName: rec.name, scope: effScope, projectPath: meta.projectPath, targetRepo: effRepo, targetGroup: effGroup, path: skillFile, link: linkPath, description: rec.description, quality: rec.quality, line: rec.line, source: rec.source, fallback: rec.fallback || null, copyPath }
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

  function rejectStaged(name, { reason = '', recordFeedback = false } = {}) {
    const rec = staged.items[name]
    if (!rec) return { ok: false, error: 'not staged: ' + name }
    let body = ''
    try { body = fs.readFileSync(rec.stageFile, 'utf8') } catch { /* ignore */ }
    delete staged.items[name]
    for (const [h, n] of Object.entries(staged.hashes)) if (n === name) delete staged.hashes[h]
    saveStaged()
    if (recordFeedback) recordApprovalFeedback({ stateDir, action: 'reject', item: { ...rec, body }, reason })
    try { fs.rmSync(rec.stagePath, { recursive: true, force: true }) } catch { /* ignore */ }
    return { ok: true, name }
  }

  function retireSkill(name) {
    const rec = registry.skills[name]
    if (!rec) return { ok: false, error: 'not a generated published skill: ' + name }
    const skillFile = String(rec.path || '')
    const dir = path.dirname(skillFile)
    if (path.basename(dir) !== name || path.basename(skillFile) !== 'SKILL.md') return { ok: false, error: 'unexpected skill path' }
    const allowed = [skillsReposRoot + path.sep, path.join(home, 'projects') + path.sep, '/mnt/Storage/projects/', '/mnt/Storage/projects-legacy/']
    if (!allowed.some((root) => dir.startsWith(root))) return { ok: false, error: 'skill path outside allowed roots: ' + dir }
    const isFirstClassRepoPath = AUTHORITATIVE_REPOS.some((r) => r !== 'project' && dir.startsWith(path.join(skillsReposRoot, r) + path.sep))
    const isProjectSkillPath = dir.includes(path.sep + '.dsh' + path.sep + 'skills' + path.sep)
    const hasMetaMarker = fs.existsSync(path.join(dir, STAGE_META))
    if (!isFirstClassRepoPath && !isProjectSkillPath && !hasMetaMarker) return { ok: false, error: 'not a managed skill path: ' + dir }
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

  return { writeSkill: stageSkill, stageSkill, publishStaged, promotePending, rejectStaged, retireSkill, listSkills, registry, staged, skillsReposRoot, runtimeSkillsDir, stagingDir, retiredDir, saveRegistry, saveStaged }
}
