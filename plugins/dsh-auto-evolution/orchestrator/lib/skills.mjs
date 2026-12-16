// 技能写入：校验 name/description/body，去重（同内容跳过），项目/个人两个落点。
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

export function createSkillWriter({ stateDir, home = os.homedir(), runDir = null } = {}) {
  const registryFile = path.join(stateDir, 'generated-skills.json')
  let registry = readJson(registryFile, null)
  if (!registry || typeof registry !== 'object') registry = { updatedAt: nowIso(), skills: {}, hashes: {} }
  if (!registry.skills) registry.skills = {}
  if (!registry.hashes) registry.hashes = {}
  const runtimeSkillsDir = path.join(home, '.dsh', 'skills')
  const personalDir = path.join(home, 'projects', 'my-skills', '_auto')

  function taken(name) {
    if (registry.skills[name]) return true
    try { fs.lstatSync(path.join(runtimeSkillsDir, name)); return true } catch { return false }
  }

  function saveRegistry() { registry.updatedAt = nowIso(); writeJsonAtomic(registryFile, registry) }

  function writeSkill(input = {}) {
    const srcName = slugifySkillName(input.name)
    if (!srcName || srcName.length < 3) return { status: 'invalid', reason: 'bad skill name' }
    const description = String(input.description || '').replace(/\s+/g, ' ').trim().slice(0, 240)
    if (description.length < 12) return { status: 'invalid', reason: 'description too short' }
    let body = String(input.body || '').trim()
    if (body.length < 40) return { status: 'invalid', reason: 'body too short' }
    if (body.length > 12000) body = body.slice(0, 12000) + '\n…（已截断）'
    const hash = crypto.createHash('sha256').update(srcName + '\n' + description + '\n' + body).digest('hex')
    if (registry.hashes[hash]) return { status: 'duplicate', name: registry.hashes[hash] }
    let scope = input.scope === 'project' ? 'project' : 'generic'
    let projectPath = null
    let fallback = null
    if (scope === 'project') {
      const projName = input.project || input.projectName || input.projectPath
      projectPath = resolveProject({ name: input.project || input.projectName, projectPath: input.projectPath, sourcePeer: input.sourcePeer, home })
      if (!projectPath) { scope = 'generic'; fallback = 'project target unresolved: ' + String(projName || '(none)') }
    }
    let name = srcName
    for (let i = 2; taken(name) && i < 40; i++) name = srcName.slice(0, 44) + '-' + i
    if (taken(name)) return { status: 'duplicate', name, reason: 'name taken' }
    const destDir = scope === 'project' ? path.join(projectPath, '.dsh', 'skills', name) : path.join(personalDir, name)
    ensureDir(destDir)
    const content = '---\nname: ' + name + '\ndescription: ' + JSON.stringify(description) + '\n---\n\n' + body + '\n'
    const skillFile = path.join(destDir, 'SKILL.md')
    fs.writeFileSync(skillFile, content)
    // 运行时软链：模型只认 ~/.dsh/skills/；同名已被占用时上面已改名
    ensureDir(runtimeSkillsDir)
    const linkPath = path.join(runtimeSkillsDir, name)
    try { fs.symlinkSync(destDir, linkPath, 'dir') } catch (e) { if (e?.code !== 'EEXIST') throw e }
    const rel = path.relative(stateDir, skillFile)
    let copyPath = null
    if (runDir) { copyPath = path.join(runDir, 'skills', name, 'SKILL.md'); ensureDir(path.dirname(copyPath)); fs.writeFileSync(copyPath, content) }
    registry.skills[name] = { name, scope, projectPath, path: skillFile, link: linkPath, line: input.line || null, source: input.source || null, description, hash, createdAt: nowIso(), copyPath, fallback }
    registry.hashes[hash] = name
    saveRegistry()
    return { status: 'written', name, scope, path: skillFile, link: linkPath, description, fallback, copyPath }
  }
  return { writeSkill, registry, personalDir, runtimeSkillsDir }
}
