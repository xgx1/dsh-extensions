#!/usr/bin/env node
// 夜间自进化编排器 CLI：run（22:00–05:00 窗口）/ report / status / catalog。
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { pathToFileURL } from 'node:url'
import { Store, resolveStateDir, readJson, writeJsonAtomic, parseWindow, isInWindow, nextBoundary, localDateStr, nowIso, summarizeLine, ensureDir } from './lib/state.mjs'
import { LlmClient } from './lib/llm.mjs'
import { createSkillWriter } from './lib/skills.mjs'
import { runMemoryLine } from './lib/memory-line.mjs'
import { runDrawingLine } from './lib/drawing-line.mjs'
import { writeDailyReport, nightDate } from './lib/report.mjs'
import { buildPs2Catalog } from './lib/ps2.mjs'

function log(msg) { process.stdout.write('[' + new Date().toISOString() + '] ' + msg + '\n') }

export function parseArgs(argv) {
  const flags = { _: [] }
  for (const a of argv) {
    if (a.startsWith('--')) {
      const eq = a.indexOf('=')
      if (eq > 0) flags[a.slice(2, eq)] = a.slice(eq + 1)
      else flags[a.slice(2)] = true
    } else flags._.push(a)
  }
  return flags
}

function loadConfig(stateDir) {
  const fileCfg = readJson(path.join(stateDir, 'config.json'), {}) || {}
  return {
    home: os.homedir(),
    memoryMaxItems: Number(fileCfg.memoryMaxItems || process.env.DSH_AUTO_EVOLUTION_MAX_MEMORY_ITEMS || 120),
    drawingMaxItems: Number(fileCfg.drawingMaxItems || 50),
    drawingDirs: Array.isArray(fileCfg.drawingDirs) ? fileCfg.drawingDirs : undefined,
    llmTimeoutMs: Number(fileCfg.llmTimeoutMs || process.env.DSH_AUTO_EVOLUTION_LLM_TIMEOUT_MS || 240000),
    forceMaxHours: Number(fileCfg.forceMaxHours || 3),
    ...fileCfg,
  }
}

function pidAlive(pid) { try { process.kill(Number(pid), 0); return true } catch { return false } }

function acquireLock(stateDir) {
  const lockFile = path.join(stateDir, 'run.lock')
  ensureDir(stateDir)
  const old = readJson(lockFile, null)
  if (old?.pid && pidAlive(old.pid) && old.pid !== process.pid) return { ok: false, holder: old, lockFile }
  const lock = { pid: process.pid, startedAt: nowIso() }
  writeJsonAtomic(lockFile, lock)
  return { ok: true, lockFile }
}

function releaseLock(lock) { try { if (lock?.lockFile && fs.existsSync(lock.lockFile)) { const cur = readJson(lock.lockFile, null); if (cur?.pid === process.pid) fs.unlinkSync(lock.lockFile) } } catch { /* ignore */ } }

export async function runNightly(flags = {}) {
  const stateDir = resolveStateDir()
  ensureDir(stateDir)
  const config = loadConfig(stateDir)
  const win = parseWindow(config)
  const now = flags.now ? new Date(String(flags.now)) : new Date()
  const active = isInWindow(now, win)
  if (!active && !flags.force) {
    log('outside nightly window ' + win.start + '–' + win.end + ' (now ' + now.toString() + '); use --force to run manually.')
    return { ok: true, skipped: 'outside_window' }
  }
  const lock = acquireLock(stateDir)
  if (!lock.ok) { log('another run is active (pid ' + lock.holder?.pid + ' since ' + lock.holder?.startedAt + '); exit.'); return { ok: true, skipped: 'already_running', holder: lock.holder } }
  const store = Store.load(stateDir, win)
  const runId = flags['run-id'] || (localDateStr(now) + '-' + String(now.getHours()).padStart(2, '0') + String(now.getMinutes()).padStart(2, '0') + String(now.getSeconds()).padStart(2, '0') + '-p' + process.pid)
  const date = typeof flags.date === 'string' ? flags.date : nightDate(now)
  const runDir = path.join(stateDir, 'runs', runId)
  ensureDir(runDir)
  let deadline = active ? nextBoundary(now, win.end) : new Date(now.getTime() + config.forceMaxHours * 3600 * 1000)
  const controller = new AbortController()
  let abortReason = null
  let deadlineTimer = null
  const onAbort = (reason) => { if (!abortReason) abortReason = reason; try { controller.abort() } catch { /* ignore */ } }
  const remain = deadline.getTime() - Date.now()
  if (remain > 0 && remain < 24 * 3600 * 1000) deadlineTimer = setTimeout(() => { log('deadline reached (' + deadline.toString() + '), aborting remaining work'); onAbort('deadline') }, remain + 50)
  deadlineTimer?.unref?.()
  const onSignal = () => onAbort('signal'); process.once('SIGINT', onSignal); process.once('SIGTERM', onSignal)
  const startedAt = nowIso()
  store.update((s) => {
    s.window = { start: win.start, end: win.end, active, phase: 'running' }
    s.run = { id: runId, date, status: 'running', trigger: flags.force ? 'manual-force' : 'timer', startedAt, endedAt: null, deadlineAt: deadline.toISOString(), pid: process.pid, runDir }
    s.lastError = null
  })
  store.flush()
  try {
    buildPs2Catalog({ stateDir, write: true })
    const writer = createSkillWriter({ stateDir, home: config.home, runDir })
    const llm = new LlmClient({ store, stats: store.data.stats, timeoutMs: config.llmTimeoutMs })
    // 记录进入时的并发上限（任一线自身固定 10；两条线各自独立池）
    log('run ' + runId + ' started; window ' + win.start + '–' + win.end + '; deadline ' + deadline.toISOString())
    const selected = (typeof flags.lines === 'string' ? flags.lines.split(',').map((x) => x.trim()).filter(Boolean) : ['memory', 'drawing'])
    const lineCfg = { ...config, skillWriter: writer }
    const jobs = []
    if (selected.includes('memory')) jobs.push(runMemoryLine({ store, llm, config: lineCfg, stateDir, runDir, signal: controller.signal, log }))
    else store.update((s) => { s.lines.memory.status = 'skipped'; s.lines.memory.message = '本次未启用' })
    if (selected.includes('drawing')) jobs.push(runDrawingLine({ store, llm, config: lineCfg, stateDir, runDir, signal: controller.signal, log, now }))
    else store.update((s) => { s.lines.drawing.status = 'skipped'; s.lines.drawing.message = '本次未启用' })
    const settled = await Promise.allSettled(jobs)
    for (const r of settled) if (r.status === 'rejected') log('line rejected: ' + (r.reason?.message || r.reason))
    store.update((s) => {
      s.run.status = abortReason === 'signal' ? 'interrupted' : 'completed'
      s.run.endedAt = nowIso()
      s.window = { start: win.start, end: win.end, active: isInWindow(new Date(), win), phase: abortReason ? 'idle' : 'idle' }
      for (const line of ['memory', 'drawing']) {
        const status = s.lines[line].status
        if (status === 'running') { s.lines[line].status = 'failed'; s.lines[line].message = s.lines[line].message || 'unexpected state' }
      }
      s.stats.memoryTasks = summarizeLine(s.tasks, 'memory')
      s.stats.drawingTasks = summarizeLine(s.tasks, 'drawing')
    })
    const rep = writeDailyReport({ stateDir, state: store.data, date })
    const outCounts = {}
    for (const o of store.data.outputs) outCounts[o.kind] = (outCounts[o.kind] || 0) + 1
    const summary = { runId, date, report: rep.file, outputs: outCounts, stats: { ...store.data.stats } }
    store.update((s) => {
      s.runHistory.push({ id: runId, date, status: s.run.status, trigger: s.run.trigger, startedAt, endedAt: s.run.endedAt, outputs: outCounts, lines: { memory: s.lines.memory.status, drawing: s.lines.drawing.status } })
      s.runHistory = s.runHistory.slice(-40)
    })
    store.flush()
    try { writeJsonAtomic(path.join(runDir, 'run.json'), store.data) } catch { /* ignore */ }
    log('run ' + runId + ' ' + store.data.run.status + '; report: ' + rep.file)
    return { ok: true, ...summary }
  } catch (e) {
    store.update((s) => { s.run.status = 'failed'; s.run.endedAt = nowIso(); s.lastError = String(e?.stack || e?.message || e) })
    try { writeDailyReport({ stateDir, state: store.data, date }) } catch { /* ignore */ }
    store.flush()
    log('run failed: ' + String(e?.message || e))
    return { ok: false, error: String(e?.message || e) }
  } finally {
    if (deadlineTimer) clearTimeout(deadlineTimer)
    process.removeListener('SIGINT', onSignal); process.removeListener('SIGTERM', onSignal)
    store.close(); releaseLock(lock)
  }
}

export function reportCommand(flags = {}) {
  const stateDir = resolveStateDir()
  const state = readJson(path.join(stateDir, 'state.json'), null) || { version: 1, run: {}, lines: {}, tasks: [], outputs: [], stats: {}, report: {} }
  const date = typeof flags.date === 'string' ? flags.date : (state?.run?.date || nightDate(new Date()))
  const rep = writeDailyReport({ stateDir, state, date })
  writeJsonAtomic(path.join(stateDir, 'state.json'), state)
  log('report written: ' + rep.file)
  return { ok: true, report: rep.file }
}

export function statusCommand() {
  const stateDir = resolveStateDir()
  const state = readJson(path.join(stateDir, 'state.json'), null)
  const win = parseWindow(loadConfig(stateDir))
  const out = { ok: true, stateDir, window: { ...win, active: isInWindow(new Date(), win) }, run: state?.run || null, lines: state?.lines || null, outputs: state?.outputs?.length || 0, tasks: state?.tasks ? summarizeAll(state.tasks) : {} }
  process.stdout.write(JSON.stringify(out, null, 2) + '\n')
  return out
}
function summarizeAll(tasks) { const c = {}; for (const t of tasks) c[t.status] = (c[t.status] || 0) + 1; return c }

async function main() {
  const flags = parseArgs(process.argv.slice(2))
  const cmd = flags._[0] || 'run'
  let res
  if (cmd === 'run') res = await runNightly(flags)
  else if (cmd === 'report') res = reportCommand(flags)
  else if (cmd === 'status') res = statusCommand()
  else if (cmd === 'catalog') { const c = buildPs2Catalog({ stateDir: resolveStateDir(), write: true }); log('ps2 catalog: ' + c.tools.length + ' tools (' + c.source + ')'); res = { ok: true, tools: c.tools.length, source: c.source } }
  else { process.stderr.write('unknown command: ' + cmd + ' (use run|report|status|catalog)\n'); process.exitCode = 2; return }
  if (cmd !== 'status') process.stdout.write(JSON.stringify(res) + '\n')
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => { process.stderr.write(String(e?.stack || e) + '\n'); process.exitCode = 1 })
}
