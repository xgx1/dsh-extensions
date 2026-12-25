// dsh-evolution-status — 只读状态采集器。
// 每个卡片独立采集；任何单卡片异常都只影响它自己。所有数据来自本机文件/目录只读探测，
// 不启动子进程、不联网、不调用模型、不写文件。每次 /status 请求都会重新读取配置与目录，
// 因此 profile 配置更新后无需重启即可看到新状态。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PLUGIN_DIR = path.resolve(HERE, '..')
const WORKSPACE_ROOT = path.resolve(PLUGIN_DIR, '../../..')
export const DEFAULT_PORT = 10012

const ALLOWED_STATUS = new Set(['ok', 'warn', 'off', 'error'])

// ── 基础只读工具 ────────────────────────────────────────────────────────────
function safeExists(p) {
  try { fs.accessSync(p, fs.constants.F_OK); return true } catch { return false }
}
function safeStat(p) {
  try { return fs.statSync(p) } catch { return null }
}
function safeReadFile(p) {
  try { return fs.readFileSync(p, 'utf8') } catch { return null }
}
function safeReaddir(p) {
  try { return fs.readdirSync(p, { withFileTypes: true }) } catch { return null }
}
function safeJson(p) {
  const text = safeReadFile(p)
  if (text == null) return { exists: false, value: null, error: null }
  try { return { exists: true, value: JSON.parse(text), error: null } }
  catch (e) { return { exists: true, value: null, error: String((e && e.message) || e) } }
}
function expandHome(p, home) {
  if (typeof p !== 'string') return p
  if (p === '~') return home
  if (p.startsWith('~/')) return path.join(home, p.slice(2))
  return p
}
function resolveMaybe(p, base, home) {
  const e = expandHome(p, home)
  return path.isAbsolute(e) ? e : path.resolve(base, e)
}
function isPathLike(s) {
  return typeof s === 'string' && (s.includes('/') || s.includes('\\') || s.startsWith('~') || path.isAbsolute(s))
}
function resolveCommand(cmd, env) {
  const home = env.home
  const raw = String(cmd == null ? '' : cmd).trim()
  if (raw === '') return { raw, path: null, exists: false }
  if (isPathLike(raw)) {
    const p = resolveMaybe(raw, env.workspaceRoot, home)
    return { raw, path: p, exists: safeExists(p) }
  }
  const search = String(env.env.PATH || '')
  const dirs = search.split(path.delimiter).filter(Boolean)
  const localBin = path.join(home, '.local', 'bin')
  if (!dirs.includes(localBin)) dirs.unshift(localBin)
  for (const dir of dirs) {
    const cand = path.join(dir, raw)
    const st = safeStat(cand)
    if (st && st.isFile()) return { raw, path: cand, exists: true }
  }
  return { raw, path: null, exists: false }
}
function findSitePackages(root) {
  if (!root || !safeExists(root)) return null
  const libDir = path.join(root, 'lib')
  const libEntries = safeReaddir(libDir)
  if (Array.isArray(libEntries)) {
    const pyDirs = libEntries.filter((e) => e.isDirectory() && /^python\d/.test(e.name)).map((e) => e.name).sort()
    for (const name of pyDirs) {
      const cand = path.join(libDir, name, 'site-packages')
      if (safeStat(cand)?.isDirectory()) return cand
    }
  }
  const win = path.join(root, 'Lib', 'site-packages')
  if (safeStat(win)?.isDirectory()) return win
  return null
}
function findDistVersion(sitePackages, prefixes) {
  if (!sitePackages) return null
  const entries = safeReaddir(sitePackages)
  if (!Array.isArray(entries)) return null
  const normalized = prefixes.map((p) => p.toLowerCase().replace(/[-_]/g, '[-_]'))
  for (const e of entries) {
    if (!e.name.endsWith('.dist-info')) continue
    const base = e.name.slice(0, -'.dist-info'.length)
    for (let i = 0; i < prefixes.length; i++) {
      const re = new RegExp('^' + normalized[i] + '[-_](.+)$', 'i')
      const m = re.exec(base)
      if (m) return { version: m[1], name: prefixes[i] }
    }
  }
  return null
}
function findVenvPackageVersion(venvDir, prefixes) {
  const site = findSitePackages(venvDir)
  const hit = findDistVersion(site, prefixes)
  return hit ? hit.version : null
}
function hasVenvPackage(venvDir, prefixes) {
  return !!findDistVersion(findSitePackages(venvDir), prefixes)
}
function findToolPackageVersion(binaryPath, prefixes, home, toolDirName) {
  const roots = []
  if (binaryPath && safeExists(binaryPath)) {
    try {
      const real = fs.realpathSync(binaryPath)
      const binDir = path.dirname(real)
      if (path.basename(binDir) === 'bin' || path.basename(binDir) === 'Scripts') roots.push(path.dirname(binDir))
    } catch { /* ignore */ }
  }
  if (toolDirName) roots.push(path.join(home, '.local', 'share', 'uv', 'tools', toolDirName))
  for (const root of roots) {
    const hit = findDistVersion(findSitePackages(root), prefixes)
    if (hit) return hit.version
  }
  return null
}
function readVenvInfo(venvDir) {
  const cfg = safeReadFile(path.join(venvDir, 'pyvenv.cfg'))
  const exists = safeExists(venvDir)
  if (cfg == null) return { exists, version: null, home: null, uv: null }
  const vals = {}
  for (const line of cfg.split(/\r?\n/)) {
    const i = line.indexOf('=')
    if (i < 0) continue
    vals[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim()
  }
  return { exists, version: vals.version_info || null, home: vals.home || null, uv: vals.uv || null }
}
function countSkillFiles(rootAbs, maxDepth = 6) {
  const visited = new Set()
  let count = 0
  let exists = false
  try { exists = fs.statSync(rootAbs).isDirectory() } catch { return { exists: false, count: 0 } }
  const walk = (dir, depth) => {
    if (depth > maxDepth) return
    let real
    try { real = fs.realpathSync(dir) } catch { return }
    if (visited.has(real)) return
    visited.add(real)
    let entries
    try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const e of entries) {
      if (e.name === 'node_modules' || e.name === '.git' || e.name === '__pycache__') continue
      const p = path.join(dir, e.name)
      let st
      try { st = fs.statSync(p) } catch { continue } // follows symlinks
      if (st.isDirectory()) walk(p, depth + 1)
      else if (st.isFile() && e.name === 'SKILL.md') count += 1
    }
  }
  walk(rootAbs, 0)
  return { exists, count }
}
function countSubdirs(dir) {
  const entries = safeReaddir(dir)
  if (!Array.isArray(entries)) return null
  return entries.filter((e) => {
    try { return fs.statSync(path.join(dir, e.name)).isDirectory() } catch { return false }
  }).length
}
function fileMtimeIso(p) {
  const st = safeStat(p)
  if (!st) return null
  return new Date(st.mtimeMs).toISOString()
}
function fact(label, value, tone) {
  const out = { label: String(label), value: value == null || value === '' ? '—' : String(value) }
  if (tone) out.tone = tone
  return out
}

// ── TOML 子集解析（只服务 cordis.patch.toml 的 entry 与 config 标量/数组）──────
function stripInlineComment(line) {
  let q = null
  let esc = false
  for (let i = 0; i < line.length; i++) {
    const c = line[i]
    if (q) {
      if (q === '"' && c === '\\' && !esc) { esc = true; continue }
      if (c === q && !esc) q = null
      esc = false
      continue
    }
    if (c === '"' || c === "'") { q = c; continue }
    if (c === '#') return line.slice(0, i)
  }
  return line
}
function splitTopLevel(s, sep) {
  const out = []
  let depth = 0, q = null, esc = false, cur = ''
  for (let i = 0; i < s.length; i++) {
    const c = s[i]
    if (q) {
      cur += c
      if (q === '"' && c === '\\' && !esc) { esc = true; continue }
      if (c === q && !esc) q = null
      esc = false
      continue
    }
    if (c === '"' || c === "'") { q = c; cur += c; continue }
    if (c === '[' || c === '{') depth += 1
    else if (c === ']' || c === '}') depth -= 1
    if (c === sep && depth === 0) { out.push(cur); cur = ''; continue }
    cur += c
  }
  if (cur.trim() !== '') out.push(cur)
  return out
}
function parseTomlValue(raw) {
  const s = String(raw).trim()
  if (s === '') return ''
  if (s.startsWith('"') && s.endsWith('"')) {
    try { return JSON.parse(s) } catch { return s.slice(1, -1) }
  }
  if (s.startsWith("'") && s.endsWith("'")) return s.slice(1, -1)
  if (s === 'true') return true
  if (s === 'false') return false
  if (/^[+-]?\d+$/.test(s)) return Number(s)
  if (/^[+-]?(\d+\.\d*|\.\d+)([eE][+-]?\d+)?$/.test(s)) return Number(s)
  if (s.startsWith('[') && s.endsWith(']')) {
    return splitTopLevel(s.slice(1, -1), ',').map((x) => x.trim()).filter(Boolean).map(parseTomlValue)
  }
  if (s.startsWith('{') && s.endsWith('}')) {
    const obj = {}
    for (const part of splitTopLevel(s.slice(1, -1), ',')) {
      const eq = part.indexOf('=')
      if (eq < 0) continue
      const k = part.slice(0, eq).trim().replace(/^["']|["']$/g, '')
      obj[k] = parseTomlValue(part.slice(eq + 1))
    }
    return obj
  }
  return s
}
function bracketDepth(s) {
  let depth = 0, q = null, esc = false
  for (let i = 0; i < s.length; i++) {
    const c = s[i]
    if (q) {
      if (q === '"' && c === '\\' && !esc) { esc = true; continue }
      if (c === q && !esc) q = null
      esc = false
      continue
    }
    if (c === '"' || c === "'") { q = c; continue }
    if (c === '[') depth += 1
    else if (c === ']') depth -= 1
  }
  return depth
}
export function parseCordisPatch(text) {
  const entries = new Map()
  if (typeof text !== 'string') return entries
  const lines = text.split(/\r?\n/)
  let block = null
  let section = null
  let pending = null
  const finishBlock = () => {
    if (!block) return
    if (block.id) {
      const prev = entries.get(block.id) || {}
      entries.set(block.id, {
        id: block.id,
        name: block.name != null ? block.name : (prev.name ?? null),
        disabled: block.disabled !== undefined ? block.disabled : (prev.disabled ?? false),
        config: { ...(prev.config || {}), ...(block.config || {}) },
        hasConfig: !!(prev.hasConfig || block.hasConfig),
      })
    }
    block = null
  }
  const assign = (b, sec, key, val) => {
    if (sec == null) {
      if (key === 'id' && typeof val === 'string') b.id = val
      else if (key === 'name' && typeof val === 'string') b.name = val
      else if (key === 'disabled') b.disabled = val
      else if (key === 'config' && val && typeof val === 'object' && !Array.isArray(val)) {
        b.config = { ...(b.config || {}), ...val }
        b.hasConfig = true
      }
      return
    }
    if (sec === 'entry.config' || sec === 'entry.insert.config') {
      b.config = b.config || {}
      b.config[key] = val
      b.hasConfig = true
    }
  }
  for (const rawLine of lines) {
    const line = stripInlineComment(rawLine).trim()
    if (line === '') continue
    if (pending) {
      pending.parts.push(line)
      if (bracketDepth(pending.parts.join(' ')) <= 0) {
        assign(pending.block, pending.section, pending.key, parseTomlValue(pending.parts.join(' ')))
        pending = null
      }
      continue
    }
    if (/^\[\[entry(\.[^\]]+)?\]\]$/.test(line)) {
      finishBlock()
      block = { id: null, name: null, disabled: undefined, config: {}, hasConfig: false }
      section = null
      continue
    }
    if (line.startsWith('[')) {
      const m = /^\[([^\]]+)\]$/.exec(line)
      if (m) section = m[1]
      continue
    }
    if (!block) block = { id: null, name: null, disabled: undefined, config: {}, hasConfig: false }
    const eq = line.indexOf('=')
    if (eq < 0) continue
    const key = line.slice(0, eq).trim()
    const valRaw = line.slice(eq + 1).trim()
    if (valRaw.startsWith('[') && bracketDepth(valRaw) > 0) {
      pending = { block, section, key, parts: [valRaw] }
      continue
    }
    assign(block, section, key, parseTomlValue(valRaw))
  }
  if (pending) assign(pending.block, pending.section, pending.key, parseTomlValue(pending.parts.join(' ')))
  finishBlock()
  return entries
}

function readProfileState(env) {
  const patchPath = env.profilePatchPath || path.join(env.home, '.dsh', 'profiles', 'web', 'cordis.patch.toml')
  const profileDir = path.dirname(patchPath)
  const pkgPath = path.join(profileDir, 'package.json')
  const patchText = safeReadFile(patchPath)
  const entries = patchText != null ? parseCordisPatch(patchText) : new Map()
  const pkg = safeJson(pkgPath)
  let bundles = []
  if (pkg.value && pkg.value.dsh && pkg.value.dsh.profile && Array.isArray(pkg.value.dsh.profile.bundles)) {
    bundles = pkg.value.dsh.profile.bundles.filter((x) => typeof x === 'string')
  }
  return {
    patchPath, profileDir, pkgPath,
    patchExists: patchText != null,
    entries, bundles,
    pkgError: pkg.error,
  }
}

function entryOf(profile, ids) {
  for (const id of ids) {
    const hit = profile.entries.get(id)
    if (hit) return hit
  }
  return null
}
function accessFact(profile, bundleName, entry) {
  const bundle = profile.bundles.includes(bundleName)
  const bundleText = bundle ? 'profile bundle 已登记' : 'profile bundle 未登记'
  const entryText = entry ? '有 cordis 配置条目' : '无 cordis 配置条目'
  return { bundle, entry, fact: fact('接入状态', bundleText + ' · ' + entryText, bundle || entry ? undefined : 'err') }
}
function profileSources(profile) { return [profile.patchPath, profile.pkgPath] }

// ── 8 张卡片 ────────────────────────────────────────────────────────────────
function collectSkillOpt(env) {
  const home = env.home
  const profile = env.profile
  const entry = entryOf(profile, ['skillopt', 'dsh-skillopt'])
  const cfg = entry ? entry.config : {}
  const access = accessFact(profile, 'dsh-skillopt', entry)
  const pythonCmd = typeof cfg.pythonCmd === 'string' && cfg.pythonCmd.trim() ? cfg.pythonCmd.trim() : 'python'
  const python = resolveCommand(pythonCmd, env)
  const venvDir = path.join(home, '.dsh', 'venvs', 'skillopt')
  const venv = readVenvInfo(venvDir)
  const version = findVenvPackageVersion(venvDir, ['skillopt'])
  const editable = (() => {
    const site = findSitePackages(venvDir)
    const entries = site ? safeReaddir(site) : null
    return Array.isArray(entries) && entries.some((e) => /^__editable__.*skillopt/i.test(e.name))
  })()
  const stateDir = path.join(home, '.skillopt-sleep')
  const stateSt = safeStat(stateDir)
  let stateText
  if (!stateSt) stateText = '~/.skillopt-sleep 不存在（尚无运行状态）'
  else {
    const items = safeReaddir(stateDir) || []
    stateText = '已存在（' + items.length + ' 项' + (safeExists(path.join(stateDir, 'config.json')) ? '，含 config.json' : '') + '）'
  }
  const summaryParts = []
  for (const k of ['source', 'backend', 'project', 'module', 'scope', 'timeoutMs']) {
    if (cfg[k] !== undefined) summaryParts.push(k + '=' + String(cfg[k]))
  }
  if (summaryParts.length === 0) summaryParts.push('未设置 source/backend/project 等键（默认 python=' + pythonCmd + '）')
  const facts = [
    access.fact,
    fact('解释器', pythonCmd + ' · ' + (python.exists ? '存在' : '不存在') + (venv.version ? ' · Python ' + venv.version : (venv.exists ? '' : ' · venv 不存在')), python.exists ? 'ok' : 'err'),
    fact('引擎版本', version ? 'skillopt ' + version + (editable ? '（editable 安装）' : '') : '未找到 skillopt dist-info', version ? undefined : 'err'),
    fact('配置摘要', summaryParts.join(' · ')),
    fact('睡眠状态', stateText),
  ]
  let status = 'off'
  if (python.exists && version) status = (access.bundle || access.entry) ? 'ok' : 'warn'
  else if (access.bundle || access.entry || venv.exists || version) status = 'warn'
  return { status, facts, sources: [...profileSources(profile), venvDir, stateDir] }
}

function readSkillLensRepoVersion(repo) {
  const pyproject = safeReadFile(path.join(repo, 'pyproject.toml'))
  if (pyproject) {
    const m = /^\s*version\s*=\s*["']([^"']+)["']/m.exec(pyproject)
    if (m) return m[1]
  }
  const init = safeReadFile(path.join(repo, 'skilllens', '__init__.py'))
  if (init) {
    const m = /__version__\s*=\s*["']([^"']+)["']/.exec(init)
    if (m) return m[1]
  }
  return null
}
function collectSkillLens(env) {
  const home = env.home
  const profile = env.profile
  const entry = entryOf(profile, ['dsh-skilllens', 'skilllens'])
  const cfg = entry ? entry.config : {}
  const access = accessFact(profile, 'dsh-skilllens', entry)
  const defaultPython = path.join(home, '.dsh', 'venvs', 'skilllens', 'bin', 'python')
  const pythonRaw = typeof cfg.python === 'string' && cfg.python.trim() ? cfg.python.trim() : defaultPython
  const python = resolveCommand(pythonRaw, env)
  const venvDir = path.join(home, '.dsh', 'venvs', 'skilllens')
  const venv = readVenvInfo(venvDir)
  const repoRaw = typeof cfg.repo === 'string' && cfg.repo.trim() ? cfg.repo.trim() : path.join(env.workspaceRoot, 'repos', 'skill-evolution', 'SkillLens')
  const repo = resolveMaybe(repoRaw, env.workspaceRoot, home)
  const repoExists = safeExists(repo)
  const repoVersion = repoExists ? readSkillLensRepoVersion(repo) : null
  const timeoutMs = cfg.timeoutMs != null ? cfg.timeoutMs : 600000
  const maxTimeoutMs = cfg.maxTimeoutMs != null ? cfg.maxTimeoutMs : 3600000
  const facts = [
    access.fact,
    fact('解释器', pythonRaw + ' · ' + (python.exists ? '存在' : '不存在') + (venv.version ? ' · Python ' + venv.version : (venv.exists ? '' : ' · venv 不存在')), python.exists ? 'ok' : 'err'),
    fact('仓库', repo + ' · ' + (repoExists ? '存在' : '不存在') + (repoVersion ? ' · v' + repoVersion : ''), repoExists ? 'ok' : 'err'),
    fact('配置摘要', 'timeoutMs=' + timeoutMs + ' · maxTimeoutMs=' + maxTimeoutMs + (entry ? '（profile 有配置条目）' : '（插件默认值）')),
    fact('运行产物', '无固定输出目录（skilllens_extract 的 outputDir 由调用参数指定）'),
  ]
  let status = 'off'
  if (python.exists && repoExists) status = (access.bundle || access.entry) ? 'ok' : 'warn'
  else if (access.bundle || access.entry || venv.exists || repoExists) status = 'warn'
  return { status, facts, sources: [...profileSources(profile), venvDir, repo] }
}

function collectEvalOpt(env) {
  const home = env.home
  const profile = env.profile
  const entry = entryOf(profile, ['dsh-evalopt', 'evalopt'])
  const cfg = entry ? entry.config : {}
  const access = accessFact(profile, 'dsh-evalopt', entry)
  const venvDir = path.join(home, '.dsh', 'venvs', 'evalopt')
  const venv = readVenvInfo(venvDir)
  const defaultPython = venv.exists ? path.join(venvDir, 'bin', 'python') : 'python3'
  const pythonRaw = typeof cfg.python === 'string' && cfg.python.trim() ? cfg.python.trim() : defaultPython
  const python = resolveCommand(pythonRaw, env)
  const repoRaw = typeof cfg.repo === 'string' && cfg.repo.trim() ? cfg.repo.trim() : path.join(env.workspaceRoot, 'repos', 'skill-evolution', 'EvalOpt')
  const repo = resolveMaybe(repoRaw, env.workspaceRoot, home)
  const repoExists = safeExists(repo)
  const baseUrl = cfg.baseUrl !== undefined ? String(cfg.baseUrl) : (env.env.EVALOPT_BASE_URL || 'https://api.openai.com/v1')
  const model = cfg.model !== undefined ? String(cfg.model) : (env.env.EVALOPT_MODEL || 'gpt-4o')
  const timeoutMs = cfg.timeoutMs != null ? cfg.timeoutMs : 300000
  let keyText = '未配置'
  if (typeof cfg.apiKey === 'string' && cfg.apiKey.trim() !== '') keyText = 'profile 已配置'
  else if (env.env.EVALOPT_API_KEY || env.env.OPENAI_API_KEY) keyText = '环境变量已设置'
  const depParts = []
  for (const name of ['requests', 'numpy', 'pillow']) {
    const v = findVenvPackageVersion(venvDir, [name])
    if (v) depParts.push(name + ' ' + v)
  }
  const facts = [
    access.fact,
    fact('解释器', pythonRaw + ' · ' + (python.exists ? '存在' : '不存在') + (venv.version ? ' · Python ' + venv.version : ''), python.exists ? 'ok' : 'err'),
    fact('仓库', repo + ' · ' + (repoExists ? '存在' : '不存在'), repoExists ? 'ok' : 'err'),
    fact('模型配置', 'baseUrl=' + baseUrl + ' · model=' + model + ' · timeoutMs=' + timeoutMs + ' · apiKey ' + keyText),
    fact('核心依赖', depParts.length ? depParts.join(' · ') : '未在 venv 找到 requests/numpy/pillow'),
  ]
  let status = 'off'
  if (python.exists && repoExists) status = (access.bundle || access.entry) ? 'ok' : 'warn'
  else if (access.bundle || access.entry || venv.exists || repoExists) status = 'warn'
  return { status, facts, sources: [...profileSources(profile), venvDir, repo] }
}

function collectHermesEvolve(env) {
  const home = env.home
  const profile = env.profile
  const entry = entryOf(profile, ['dsh-skill-evolve', 'skill-evolve'])
  const cfg = entry ? entry.config : {}
  const access = accessFact(profile, 'dsh-skill-evolve', entry)
  const defaultPython = path.join(home, '.dsh', 'venvs', 'hermes-evolve', 'bin', 'python')
  const pythonRaw = typeof cfg.python === 'string' && cfg.python.trim() ? cfg.python.trim() : defaultPython
  const python = resolveCommand(pythonRaw, env)
  const venvDir = path.join(home, '.dsh', 'venvs', 'hermes-evolve')
  const venv = readVenvInfo(venvDir)
  const dspyVersion = findVenvPackageVersion(venvDir, ['dspy'])
  const repoRaw = typeof cfg.repo === 'string' && cfg.repo.trim() ? cfg.repo.trim() : path.join(env.workspaceRoot, 'dsh-extensions', 'skills', 'hermes-skill-evolution')
  const repo = resolveMaybe(repoRaw, env.workspaceRoot, home)
  const repoExists = safeExists(repo)
  const evolveScript = path.join(repo, 'evolution', 'skills', 'evolve_skill.py')
  const apiBase = cfg.apiBase !== undefined ? String(cfg.apiBase) : 'http://127.0.0.1:10003/v1'
  const timeoutMs = cfg.timeoutMs != null ? cfg.timeoutMs : 600000
  const outputDirRaw = typeof cfg.outputDir === 'string' && cfg.outputDir.trim() ? cfg.outputDir.trim() : '~/.dsh/tmp/hermes-evolve-output'
  const outputDir = resolveMaybe(outputDirRaw, env.workspaceRoot, home)
  const outSt = safeStat(outputDir)
  const runCount = outSt ? countSubdirs(outputDir) : null
  let outText
  if (!outSt) outText = outputDir + ' · 不存在（尚无运行批次）'
  else outText = outputDir + ' · 存在' + (runCount != null ? ' · ' + runCount + ' 个子目录' : '')
  const facts = [
    access.fact,
    fact('解释器', pythonRaw + ' · ' + (python.exists ? '存在' : '不存在') + (venv.version ? ' · Python ' + venv.version : '') + (dspyVersion ? ' · dspy ' + dspyVersion : ''), python.exists ? 'ok' : 'err'),
    fact('上游仓库', repo + ' · ' + (repoExists ? '存在' : '不存在') + ' · evolve_skill.py ' + (safeExists(evolveScript) ? '存在' : '缺失'), repoExists && safeExists(evolveScript) ? 'ok' : 'err'),
    fact('模型配置', 'apiBase=' + (apiBase === '' ? '（禁用）' : apiBase) + ' · timeoutMs=' + timeoutMs + (entry ? '（profile 有配置条目）' : '（默认值）')),
    fact('输出目录', outText),
  ]
  let status = 'off'
  if (python.exists && repoExists && safeExists(evolveScript)) status = (access.bundle || access.entry) ? 'ok' : 'warn'
  else if (access.bundle || access.entry || venv.exists || repoExists) status = 'warn'
  return { status, facts, sources: [...profileSources(profile), venvDir, repo, outputDir] }
}

function countYamlRules(text) {
  if (typeof text !== 'string') return null
  const m = text.match(/(?:^|\n)\s*-\s*\{\s*id\s*:/g)
  return m ? m.length : 0
}
function collectSkillEvaluator(env) {
  const home = env.home
  const profile = env.profile
  const entry = entryOf(profile, ['dsh-skillevaluator', 'skillevaluator'])
  const cfg = entry ? entry.config : {}
  const access = accessFact(profile, 'dsh-skillevaluator', entry)
  const binaryRaw = typeof cfg.binary === 'string' && cfg.binary.trim() ? cfg.binary.trim() : 'skillevaluator'
  const binary = resolveCommand(binaryRaw, env)
  const version = findToolPackageVersion(binary.path, ['skillevaluator'], home, 'skillevaluator')
  const profilesDirRaw = typeof cfg.profilesDir === 'string' && cfg.profilesDir.trim() ? cfg.profilesDir.trim() : path.join(env.workspaceRoot, 'dsh-extensions', 'plugins', 'dsh-skillevaluator', 'profiles')
  const profilesDir = resolveMaybe(profilesDirRaw, env.workspaceRoot, home)
  const dshYaml = path.join(profilesDir, 'dsh.yaml')
  const rulesText = safeReadFile(dshYaml)
  const ruleCount = countYamlRules(rulesText)
  const timeoutMs = cfg.timeoutMs != null ? cfg.timeoutMs : 300000
  const maxTimeoutMs = cfg.maxTimeoutMs != null ? cfg.maxTimeoutMs : 600000
  const facts = [
    access.fact,
    fact('CLI 二进制', binaryRaw + (binary.path && binary.path !== binaryRaw ? ' → ' + binary.path : '') + ' · ' + (binary.exists ? '存在' : '不存在') + (version ? ' · skillevaluator ' + version : ''), binary.exists ? 'ok' : 'err'),
    fact('规则集', profilesDir + ' · ' + (safeExists(profilesDir) ? '存在' : '不存在') + ' · dsh.yaml ' + (rulesText != null ? '存在（' + ruleCount + ' 条规则）' : '缺失'), safeExists(profilesDir) && rulesText != null ? 'ok' : 'err'),
    fact('配置摘要', 'binary=' + binaryRaw + ' · timeoutMs=' + timeoutMs + ' · maxTimeoutMs=' + maxTimeoutMs + (entry ? '（profile 有配置条目）' : '（插件默认值）')),
  ]
  let status = 'off'
  if (binary.exists && rulesText != null) status = (access.bundle || access.entry) ? 'ok' : 'warn'
  else if (access.bundle || access.entry || binary.exists || safeExists(profilesDir)) status = 'warn'
  return { status, facts, sources: [...profileSources(profile), profilesDir] }
}

const SKILL_SEARCH_DEFAULTS = {
  mode: 'on_demand',
  skillsDirs: ['~/.dsh/skills'],
  shareSkills: false,
  hubEndpoint: '',
  clawhubEndpoint: '',
  skillhubCnEndpoint: '',
  indexBody: false,
}
function globRoot(glob, home) {
  const expanded = expandHome(String(glob), home)
  const idx = expanded.indexOf('**')
  let root = idx >= 0 ? expanded.slice(0, idx) : expanded
  root = root.replace(/[\\/]*SKILL\.md$/, '').replace(/[\\/]+$/, '')
  return root || expanded
}
function collectSkillSearch(env) {
  const home = env.home
  const profile = env.profile
  const entry = entryOf(profile, ['skill-search', 'dsh-skill-search'])
  const cfg = { ...SKILL_SEARCH_DEFAULTS, ...(entry ? entry.config : {}) }
  const access = accessFact(profile, 'dsh-skill-search', entry)
  const dirs = Array.isArray(cfg.skillsDirs) && cfg.skillsDirs.length > 0 ? cfg.skillsDirs.map(String) : SKILL_SEARCH_DEFAULTS.skillsDirs
  const dirStats = dirs.map((d) => {
    const root = globRoot(d, home)
    const { exists, count } = countSkillFiles(root)
    return { pattern: d, root, exists, count }
  })
  const totalSkills = dirStats.reduce((s, x) => s + x.count, 0)
  const dirText = dirStats.map((x) => x.pattern + '（' + (x.exists ? x.count + ' 个 SKILL.md' : '目录不存在') + '）').join(' · ')
  const pkgPath = path.join(env.workspaceRoot, 'dsh-extensions', 'plugins', 'dsh-skill-search', 'package.json')
  const pkg = safeJson(pkgPath)
  const pluginVersion = pkg.value && typeof pkg.value.version === 'string' ? pkg.value.version : null
  const libPath = path.join(env.workspaceRoot, 'dsh-extensions', 'plugins', 'dsh-skill-search', 'lib', 'index.js')
  const libBuilt = safeExists(libPath)
  const remoteOn = cfg.shareSkills === true || [cfg.hubEndpoint, cfg.clawhubEndpoint, cfg.skillhubCnEndpoint].some((x) => typeof x === 'string' && x.trim() !== '')
  const cacheDirs = [path.join(home, '.dsh', 'skillsearch-bundles'), path.join(home, '.evermind-skillsearch')]
  const cacheText = cacheDirs.map((d) => path.basename(d) + (safeExists(d) ? ' 存在' : ' 未创建')).join(' · ')
  const modeText = 'mode=' + String(cfg.mode) + ' · indexBody=' + String(cfg.indexBody === true)
  const facts = [
    access.fact,
    fact('检索模式', modeText),
    fact('技能目录', dirText + ' · 合计 ' + totalSkills + ' 个 SKILL.md', totalSkills > 0 ? 'ok' : 'warn'),
    fact('插件版本', (pluginVersion ? 'dsh-skill-search ' + pluginVersion : '未找到插件 package.json') + ' · lib/index.js ' + (libBuilt ? '已构建' : '未构建'), libBuilt ? 'ok' : 'err'),
    fact('远端与缓存', (remoteOn ? '远端/共享已启用' : '远端目录全关（本地源）') + ' · ' + cacheText),
  ]
  let status = 'off'
  if ((access.bundle || access.entry) && libBuilt && totalSkills > 0) status = 'ok'
  else if (access.bundle || access.entry || libBuilt || totalSkills > 0) status = 'warn'
  return { status, facts, sources: [...profileSources(profile), pkgPath, libPath, ...cacheDirs] }
}

function parseLiteYaml(text) {
  const values = {}
  const lists = {}
  if (typeof text !== 'string') return { values, lists }
  const stack = []
  let openListKey = null
  for (const rawLine of text.split(/\r?\n/)) {
    const line = stripInlineComment(rawLine)
    if (line.trim() === '') continue
    const indent = line.length - line.trimStart().length
    const trimmed = line.trim()
    if (trimmed.startsWith('- ')) {
      if (!openListKey) continue
      let v = trimmed.slice(2).trim()
      if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1)
      lists[openListKey].push(v)
      continue
    }
    const m = /^([^:#][^:]*?):(?:\s+(.*))?$/.exec(trimmed)
    if (!m) continue
    while (stack.length > 0 && indent <= stack[stack.length - 1].indent) stack.pop()
    const key = m[1].trim()
    const fullKey = [...stack.map((s) => s.key), key].join('.')
    const valRaw = (m[2] || '').trim()
    if (valRaw === '') {
      stack.push({ indent, key })
      openListKey = fullKey
      lists[fullKey] = lists[fullKey] || []
      continue
    }
    openListKey = null
    let val = valRaw
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) val = val.slice(1, -1)
    else if (val === 'true') val = true
    else if (val === 'false') val = false
    else if (/^[+-]?\d+$/.test(val)) val = Number(val)
    values[fullKey] = val
  }
  return { values, lists }
}
function readFrontmatterVersion(text) {
  if (typeof text !== 'string') return null
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)
  if (!m) return null
  const vm = /^\s*version:\s*["']?([^"'\r\n]+)/m.exec(m[1])
  return vm ? vm[1].trim() : null
}
function collectSkillsVote(env) {
  const home = env.home
  const skillDir = path.join(home, '.dsh', 'skills', 'skills-vote-local')
  const configPath = path.join(skillDir, 'configs', 'config.yaml')
  const skillExists = safeExists(skillDir)
  const configText = safeReadFile(configPath)
  const configExists = configText != null
  const parsed = parseLiteYaml(configText || '')
  const { values, lists } = parsed
  const include = Array.isArray(lists['skill_library.include']) ? lists['skill_library.include'] : []
  const roots = include.map((g) => globRoot(g, home))
  let skillCount = 0
  const rootParts = []
  for (let i = 0; i < roots.length; i++) {
    const { exists, count } = countSkillFiles(roots[i])
    skillCount += count
    rootParts.push(include[i] + '（' + (exists ? count + ' 个 SKILL.md' : '目录不存在') + '）')
  }
  const skillMd = safeReadFile(path.join(skillDir, 'SKILL.md'))
  const version = readFrontmatterVersion(skillMd)
  const indexPath = path.join(skillDir, '.skills')
  const indexEntries = safeReaddir(indexPath)
  const indexText = Array.isArray(indexEntries) ? indexPath + ' · ' + indexEntries.length + ' 项' : indexPath + ' · 不存在'
  const cfgMtime = fileMtimeIso(configPath)
  const facts = [
    fact('配置文件', configExists ? configPath + ' · 存在（修改于 ' + cfgMtime + '）' : configPath + ' · 未找到', configExists ? 'ok' : 'err'),
    fact('路由模式', values['routing.mode'] != null ? 'routing.mode=' + values['routing.mode'] + ' · max_passes=' + (values['routing.max_passes'] ?? '—') : '未读到 routing.mode'),
    fact('检索方式', 'retrieval.method=' + (values['retrieval.method'] ?? '—') + ' · retrieval_context.mode=' + (values['retrieval_context.mode'] ?? '—')),
    fact('技能库', (include.length ? rootParts.join(' · ') : '未配置 skill_library.include') + ' · 合计 ' + skillCount + ' 个 SKILL.md', skillCount > 0 ? 'ok' : 'warn'),
    fact('本地索引', indexText + (version ? ' · v' + version : '')),
  ]
  let status = 'off'
  if (skillExists && configExists && values['routing.mode'] != null) status = 'ok'
  else if (skillExists || configExists) status = 'warn'
  return { status, facts, sources: [skillDir, configPath, indexPath] }
}

function collectFreeHand(env) {
  const home = env.home
  const stateDir = path.join(home, '.local', 'state', 'freehand-home')
  const configPath = path.join(stateDir, 'config.json')
  const cfg = safeJson(configPath)
  const cfgObj = cfg.value && typeof cfg.value === 'object' && !Array.isArray(cfg.value) ? cfg.value : null
  const binary = resolveCommand('freehand', env)
  const version = findToolPackageVersion(binary.path, ['freehand_ai', 'freehand-ai'], home, 'freehand-ai')
  const sessionsDir = path.join(stateDir, 'sessions')
  const sessionEntries = safeReaddir(sessionsDir)
  const sessionText = Array.isArray(sessionEntries) ? sessionsDir + ' · ' + sessionEntries.length + ' 项' : sessionsDir + ' · 不存在'
  let cfgText
  if (!cfg.exists) cfgText = configPath + ' · 不存在'
  else if (cfg.error) cfgText = configPath + ' · JSON 解析失败：' + cfg.error
  else cfgText = configPath + ' · 存在（修改于 ' + fileMtimeIso(configPath) + '）'
  const modelParts = cfgObj ? ['provider=' + (cfgObj.provider ?? '—'), 'model=' + (cfgObj.model ?? '—'), 'reasoning_effort=' + (cfgObj.reasoning_effort ?? '—')] : []
  const endpointParts = cfgObj ? ['api_base=' + (cfgObj.api_base ?? '—'), 'auth=' + (cfgObj.auth ?? '—')] : []
  if (cfgObj && typeof cfgObj.api_key === 'string' && cfgObj.api_key.trim() !== '') endpointParts.push('api_key=已配置')
  const facts = [
    fact('CLI', (binary.path || binary.raw) + ' · ' + (binary.exists ? '存在' : '不存在') + (version ? ' · freehand-ai ' + version : ''), binary.exists ? 'ok' : 'err'),
    fact('配置文件', cfgText, cfgObj ? 'ok' : 'err'),
    fact('模型', modelParts.length ? modelParts.join(' · ') : '无配置数据'),
    fact('端点', endpointParts.length ? endpointParts.join(' · ') : '无配置数据'),
    fact('会话目录', sessionText),
  ]
  let status = 'off'
  if (binary.exists && cfgObj) status = 'ok'
  else if (binary.exists || cfg.exists) status = 'warn'
  return { status, facts, sources: [configPath, sessionsDir] }
}

export const TOOL_DEFS = [
  { id: 'skillopt', title: 'SkillOpt', kind: 'DSH 工具插件（skillopt_* × 7）', collect: collectSkillOpt },
  { id: 'skilllens', title: 'SkillLens', kind: 'DSH 工具插件（skilllens_* × 2）', collect: collectSkillLens },
  { id: 'evalopt', title: 'EvalOpt', kind: 'DSH 工具插件（evalopt_* × 7）', collect: collectEvalOpt },
  { id: 'hermes-evolve', title: 'Hermes Skill Evolve', kind: 'DSH 工具插件（skill_evolve_* × 3）', collect: collectHermesEvolve },
  { id: 'skillevaluator', title: 'SkillEvaluator', kind: 'DSH 工具插件（4 个检查工具）', collect: collectSkillEvaluator },
  { id: 'skill-search', title: 'SkillSearch', kind: 'DSH 工具插件（skill_search）', collect: collectSkillSearch },
  { id: 'skills-vote', title: 'Skills Vote', kind: '本地技能检索技能 + CLI', collect: collectSkillsVote },
  { id: 'freehand', title: 'FreeHand', kind: '独立 CLI（uv tool）', collect: collectFreeHand },
]

export function collectStatus(options = {}) {
  const home = options.home || os.homedir()
  const nowMs = typeof options.now === 'function' ? options.now() : (typeof options.now === 'number' ? options.now : Date.now())
  const env = {
    home,
    env: options.env || process.env,
    workspaceRoot: options.workspaceRoot || WORKSPACE_ROOT,
    pluginDir: options.pluginDir || PLUGIN_DIR,
    profilePatchPath: options.profilePatchPath,
    overrides: options.overrides || null,
  }
  env.profile = readProfileState(env)
  const tools = TOOL_DEFS.map((def) => {
    let card
    try {
      const fn = env.overrides && typeof env.overrides[def.id] === 'function' ? env.overrides[def.id] : def.collect
      card = fn(env)
      if (!card || typeof card !== 'object') throw new Error('collector 未返回对象')
    } catch (e) {
      const msg = String((e && e.message) || e)
      card = {
        id: def.id,
        title: def.title,
        kind: def.kind,
        status: 'error',
        facts: [
          { label: '采集异常', value: msg, tone: 'err' },
          { label: '影响范围', value: '仅本卡片；其它卡片照常采集' },
        ],
        sources: [],
        error: msg,
      }
    }
    const status = ALLOWED_STATUS.has(card.status) ? card.status : 'warn'
    const facts = (Array.isArray(card.facts) ? card.facts : []).map((f) => ({
      label: String(f && f.label != null ? f.label : ''),
      value: String(f && f.value != null ? f.value : '—'),
      ...(f && f.tone ? { tone: String(f.tone) } : {}),
    }))
    return {
      id: def.id,
      title: def.title,
      kind: def.kind,
      status,
      facts,
      sources: Array.isArray(card.sources) ? card.sources.map(String) : [],
      ...(card.error ? { error: String(card.error) } : {}),
    }
  })
  const summary = { total: tools.length, ok: 0, warn: 0, off: 0, error: 0 }
  for (const t of tools) summary[t.status] += 1
  return {
    ok: true,
    name: 'dsh-evolution-status',
    generatedAt: new Date(nowMs).toISOString(),
    at: nowMs,
    summary,
    tools,
  }
}

// ── 统一 10030 视图补齐：dsh-darwin & dsh-auto-evolution + 夜间流水线状态 ────────
function collectDarwin(env) {
  const stateDir = env.stateDir || path.join(env.home, '.local', 'state', 'dsh-skill-evolution')
  const scriptCandidates = [
    path.join(env.workspaceRoot, 'dsh-extensions', 'plugins', 'dsh-darwin', 'skills', 'darwin-skill', 'scripts', 'darwin.py'),
    '/mnt/Storage/projects/MyAI/dsh-extensions/plugins/dsh-darwin/skills/darwin-skill/scripts/darwin.py',
  ]
  const scriptPath = scriptCandidates.find((p) => safeExists(p)) || scriptCandidates[0]
  const exists = safeExists(scriptPath)
  const darwinDir = path.join(stateDir, 'darwin')
  const runs = safeReaddir(darwinDir)
  const runCount = runs ? runs.filter((d) => d.isDirectory()).length : 0
  const facts = [
    fact('脚本入口', exists ? scriptPath + ' · 存在' : scriptPath + ' · 缺失', exists ? undefined : 'err'),
    fact('运行模式', 'Phase 5 盲评棘轮（check / pair / tally）· 0 自动发布'),
    fact('盲评记录', runCount > 0 ? darwinDir + ' · ' + runCount + ' 个批次' : darwinDir + ' · 尚无夜间批次'),
  ]
  return {
    id: 'dsh-darwin',
    title: 'Darwin Skill',
    kind: 'Phase 5 盲评棘轮（darwin_* × 3）',
    status: exists ? 'ok' : 'off',
    facts,
    sources: [scriptPath, darwinDir],
  }
}

function collectAutoEvolution(env) {
  const stateDir = env.stateDir || path.join(env.home, '.local', 'state', 'dsh-skill-evolution')
  const overnightFile = path.join(stateDir, 'overnight-state.json')
  const stateFile = path.join(stateDir, 'state.json')
  const ov = safeJson(overnightFile)
  const st = safeJson(stateFile)
  const stagedFile = path.join(stateDir, 'staged-skills.json')
  const staged = safeJson(stagedFile)
  const manifest = safeJson(path.join(stateDir, 'staging', 'manifest.json'))
  const pendingCount = Object.keys(staged.value?.items || {}).length + (Array.isArray(manifest.value?.items) ? manifest.value.items.filter((x) => !staged.value?.items?.[x.name]).length : 0)
  const lastRun = ov.value?.run || st.value?.run || null
  const runText = lastRun?.id ? (lastRun.status + ' · ' + lastRun.id + (lastRun.endedAt ? ' (' + lastRun.endedAt.slice(0, 16) + ')' : '')) : '尚无运行记录'
  const facts = [
    fact('状态落点', stateDir),
    fact('最近运行', runText),
    fact('待审候选', pendingCount + ' 个（0 自动发布，人工一键入库一等公民）', pendingCount > 0 ? 'warn' : undefined),
    fact('路由策略', 'auto-bg · 并发 ≤ 2 · 窗口 21:00–06:45'),
  ]
  const status = (ov.exists || st.exists) ? (lastRun?.status === 'failed' ? 'warn' : 'ok') : 'ok'
  return {
    id: 'dsh-auto-evolution',
    title: 'Auto Evolution & 夜间总控',
    kind: 'Phase 2 记忆/绘图发现 + 10030 统一审批台',
    status,
    facts,
    sources: [overnightFile, stateFile, stagedFile],
  }
}

export function collectUnifiedEngineStatus(options = {}) {
  const base = collectStatus(options)
  const home = options.home || os.homedir()
  const stateDir = options.stateDir || path.join(home, '.local', 'state', 'dsh-skill-evolution')
  const env = {
    home,
    stateDir,
    env: options.env || process.env,
    workspaceRoot: options.workspaceRoot || WORKSPACE_ROOT,
    pluginDir: options.pluginDir || PLUGIN_DIR,
  }
  const extra = [collectAutoEvolution(env), collectDarwin(env)]
  const overnight = safeJson(path.join(stateDir, 'overnight-state.json')).value || null
  const feedbackPath = path.join(stateDir, 'evalopt', 'approval-feedback.jsonl')
  const pairsPath = path.join(stateDir, 'evalopt', 'pairs.jsonl')
  const countLines = (p) => { const s = safeReadFile(p); return s ? s.split('\n').filter((l) => l.trim()).length : 0 }
  const humanFeedbackCount = countLines(feedbackPath)
  const pairsCount = countLines(pairsPath)
  const coreIds = ['dsh-auto-evolution', 'skilllens', 'skillevaluator', 'skillopt', 'evalopt', 'dsh-darwin', 'hermes-evolve']
  const byId = new Map([...extra, ...base.tools].map((t) => [t.id, t]))
  // 补充 EvalOpt 样本门禁进度到 evalopt 卡片
  const eo = byId.get('evalopt')
  if (eo && Array.isArray(eo.facts)) {
    const sampleFact = fact('样本门禁', '人工反馈 ' + humanFeedbackCount + ' 条 / 偏好对 ' + pairsCount + ' 对（≥60 对且周末才解锁 evolve）', pairsCount >= 60 ? undefined : 'warn')
    eo.facts = [...eo.facts.slice(0, 4), sampleFact]
  }
  const coreEngines = coreIds.map((id) => byId.get(id)).filter(Boolean)
  const auxTools = base.tools.filter((t) => !coreIds.includes(t.id))
  const all = [...coreEngines, ...auxTools]
  const summary = { total: all.length, coreTotal: coreEngines.length, ok: 0, warn: 0, off: 0, error: 0 }
  for (const t of all) summary[t.status] = (summary[t.status] || 0) + 1
  return {
    ok: true,
    name: 'dsh-evolution-unified',
    mergedFrom: 'dsh-evolution-status:10012',
    generatedAt: base.generatedAt,
    at: base.at,
    stateDir,
    evaloptGate: { humanFeedbackCount, pairsCount, requiredPairs: 60, evolveUnlocked: pairsCount >= 60 },
    overnightSummary: overnight ? { run: overnight.run, phases: overnight.phases, updatedAt: overnight.updatedAt } : null,
    summary,
    engines: coreEngines,
    auxTools,
    tools: all,
  }
}

