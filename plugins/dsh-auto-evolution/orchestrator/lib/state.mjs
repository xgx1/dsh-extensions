// 状态与文件小工具：原子写 JSON、节流落盘、任务条目更新。
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'

export const HOME = os.homedir()
export function nowIso() { return new Date().toISOString() }
export function resolveStateDir() {
  return process.env.DSH_AUTO_EVOLUTION_DIR || process.env.DSH_SKILL_EVO_STATE_DIR || path.join(HOME, '.local', 'state', 'dsh-skill-evolution')
}
export function ensureDir(dir) { fs.mkdirSync(dir, { recursive: true }) }
export function readJson(file, fallback = null) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return fallback }
}
export function writeJsonAtomic(file, value) {
  ensureDir(path.dirname(file))
  const tmp = file + '.' + process.pid + '.tmp'
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2))
  fs.renameSync(tmp, file)
}
export function writeTextAtomic(file, text) {
  ensureDir(path.dirname(file))
  const tmp = file + '.' + process.pid + '.tmp'
  fs.writeFileSync(tmp, text)
  fs.renameSync(tmp, file)
}

// 夜间窗口默认 21:00–06:45（本地时间），并发默认 ≤2（全链路走 auto-bg）。支持跨午夜。
export function parseWindow(config = {}) {
  const start = String(config.nightStart || process.env.DSH_AUTO_EVOLUTION_START || '21:00')
  const end = String(config.nightEnd || process.env.DSH_AUTO_EVOLUTION_END || '06:45')
  const envPar = process.env.DSH_AUTO_EVOLUTION_PARALLEL
  const aiParallel = Math.max(1, Number(config.aiParallel ?? envPar ?? 2))
  const drawingParallel = Math.max(1, Number(config.drawingParallel ?? envPar ?? 2))
  return { start, end, aiParallel, drawingParallel }
}
export function hmToMinutes(hm) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(hm).trim())
  if (!m) return 0
  return Number(m[1]) * 60 + Number(m[2])
}
export function isInWindow(date, win) {
  const mins = date.getHours() * 60 + date.getMinutes()
  const s = hmToMinutes(win.start)
  const e = hmToMinutes(win.end)
  if (s === e) return true
  return s < e ? (mins >= s && mins < e) : (mins >= s || mins < e)
}
export function nextBoundary(date, hm) {
  const [h, m] = String(hm).split(':').map(Number)
  const d = new Date(date.getTime())
  d.setHours(h, m, 0, 0)
  if (d.getTime() <= date.getTime()) d.setDate(d.getDate() + 1)
  return d
}
export function localDateStr(date = new Date()) {
  const p = (n) => String(n).padStart(2, '0')
  return date.getFullYear() + '-' + p(date.getMonth() + 1) + '-' + p(date.getDate())
}

export function newRunId(date = new Date()) {
  const p = (n) => String(n).padStart(2, '0')
  return localDateStr(date) + '-' + p(date.getHours()) + p(date.getMinutes()) + p(date.getSeconds())
}

export function createInitialState({ win, previous = null } = {}) {
  const now = new Date()
  return {
    version: 1,
    updatedAt: nowIso(),
    window: { start: win.start, end: win.end, active: false, phase: 'idle' },
    run: { id: null, date: null, status: 'idle', trigger: null, startedAt: null, endedAt: null, deadlineAt: null, pid: null },
    lines: {
      memory: { status: 'idle', poolSize: win.aiParallel, totals: {}, message: '' },
      drawing: { status: 'idle', poolSize: win.drawingParallel, totals: {}, message: '' },
    },
    tasks: [],
    outputs: [],
    stats: { llmCalls: 0, llmOk: 0, llmFailed: 0, inFlight: 0, maxInFlight: 0, promptTokens: 0, completionTokens: 0 },
    report: { latest: null, reports: [] },
    runHistory: Array.isArray(previous?.runHistory) ? previous.runHistory.slice(-40) : [],
    lastError: null,
  }
}

export class Store {
  constructor(stateDir, data) {
    this.stateDir = stateDir
    this.file = path.join(stateDir, 'state.json')
    this.data = data
    this._timer = null
    this._dirty = false
  }
  static load(stateDir, win) {
    const previous = readJson(path.join(stateDir, 'state.json'), null)
    const data = createInitialState({ win, previous })
    if (previous && previous.report) data.report = previous.report
    return new Store(stateDir, data)
  }
  touch() {
    this.data.updatedAt = nowIso()
    this._dirty = true
    if (this._timer) return
    this._timer = setTimeout(() => { this._timer = null; this.flush() }, 200)
  }
  flush() {
    if (!this._dirty) return
    try { writeJsonAtomic(this.file, this.data); this._dirty = false } catch (e) { /* 保留 dirty，下次再试 */ }
  }
  close() { if (this._timer) { clearTimeout(this._timer); this._timer = null } this.flush() }
  update(fn) { fn(this.data); this.touch() }
}

export function addTask(store, task) {
  const full = { status: 'queued', startedAt: null, finishedAt: null, detail: '', ...task }
  store.data.tasks.push(full)
  store.touch()
  return full
}
export function updateTask(store, id, patch) {
  const t = store.data.tasks.find((x) => x.id === id)
  if (!t) return null
  Object.assign(t, patch)
  store.touch()
  return t
}
export function addOutput(store, output) {
  const item = { at: nowIso(), ...output }
  store.data.outputs.push(item)
  store.touch()
  return item
}
export function summarizeLine(tasks, line) {
  const list = tasks.filter((t) => t.line === line)
  const counts = { queued: 0, running: 0, done: 0, failed: 0, skipped: 0 }
  for (const t of list) if (counts[t.status] !== undefined) counts[t.status] += 1
  return { total: list.length, ...counts }
}
