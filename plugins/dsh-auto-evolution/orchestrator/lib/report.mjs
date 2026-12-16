// 每日报表：渲染 Markdown、落盘 reports/<date>.md 与 latest.md，并同步 state.report。
import fs from 'node:fs'
import path from 'node:path'
import { writeTextAtomic, ensureDir, nowIso, localDateStr } from './state.mjs'

function fmt(ts) { if (!ts) return '—'; try { const d = new Date(ts); const p = (n) => String(n).padStart(2, '0'); return localDateStr(d) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds()) } catch { return String(ts) } }
const KIND_LABEL = { skill: '新技能', staged: '待审技能', archive: '记忆归档', toolchain: 'pstool 工具提案', 'dsh-bug': 'DSH/工具链 bug', issue: '其他问题' }

export function nightDate(date = new Date()) {
  const d = new Date(date.getTime())
  if (d.getHours() < 12) d.setDate(d.getDate() - 1)
  return localDateStr(d)
}

export function renderDailyReport(state, { date } = {}) {
  const d = date || state?.run?.date || localDateStr()
  const run = state?.run || {}
  const lines = state?.lines || {}
  const mem = lines.memory || {}
  const draw = lines.drawing || {}
  const mt = mem.totals || {}
  const dt = draw.totals || {}
  const tasks = Array.isArray(state?.tasks) ? state.tasks : []
  const outputs = Array.isArray(state?.outputs) ? state.outputs : []
  const running = tasks.filter((t) => t.status === 'running' || t.status === 'queued')
  const failed = tasks.filter((t) => t.status === 'failed' || t.status === 'skipped')
  const out = []
  out.push('# 自进化日报 · ' + d)
  out.push('')
  out.push('生成时间：' + nowIso() + '　窗口：' + (state?.window?.start || '22:00') + '–' + (state?.window?.end || '05:00'))
  out.push('')
  out.push('## 运行概况')
  out.push('')
  out.push('- 运行 ID：' + (run.id || '—') + '　触发：' + (run.trigger || '—') + '　状态：' + (run.status || '—'))
  out.push('- 开始：' + fmt(run.startedAt) + '　结束：' + fmt(run.endedAt))
  out.push('- 并发：记忆线固定 ' + (mem.poolSize || 10) + ' 路；绘图线固定 ' + (draw.poolSize || 10) + ' 路（AI 调用 ' + (state?.stats?.llmCalls ?? 0) + ' 次，成功 ' + (state?.stats?.llmOk ?? 0) + '，失败 ' + (state?.stats?.llmFailed ?? 0) + '）')
  out.push('')
  out.push('## 一、记忆 → 技能线')
  out.push('')
  out.push('- 状态：' + (mem.status || '—') + '　' + (mem.message || ''))
  out.push('- 读取记忆 ' + (mt.totalFiles ?? 0) + ' 个；新增/更新 ' + (mt.changedFiles ?? 0) + ' 个；归档 ' + (mt.archivedFiles ?? 0) + ' 个（见本轮 memory-archive/index.json）')
  out.push('- 候选 ' + (mt.candidates ?? 0) + ' 个；本轮判定 ' + (mt.processed ?? 0) + ' 个；失败 ' + (mt.failed ?? 0) + ' 个；超上限暂缓 ' + (mt.capped ?? 0) + ' 个')
  const dec = mt.decisions || {}
  out.push('- 判定分布：事件 ' + (dec.event ?? 0) + ' / 规则 ' + (dec.rule ?? 0) + ' / 技能 ' + (dec.skill ?? 0) + ' / 偏好 ' + (dec.preference ?? 0) + ' / 身份 ' + (dec.identity ?? 0) + ' / 其他 ' + (dec.other ?? 0))
  out.push('- 新技能 ' + (mt.skillsCreated ?? 0) + ' 个，待审 ' + (mt.skillsStaged ?? 0) + ' 个（重复跳过 ' + (mt.skillsDuplicate ?? 0) + '，无效 ' + (mt.skillsInvalid ?? 0) + '）；预筛排除 ' + (mt.filteredOut ?? 0) + ' 个')
  out.push('')
  out.push('## 二、今日绘图 → 技能 / 预处理 / PS2(pstool) 工具线')
  out.push('')
  out.push('- 状态：' + (draw.status || '—') + '　' + (draw.message || ''))
  out.push('- 今日绘图产物 ' + (dt.discovered ?? 0) + ' 个；10 个分析视角调用完成 ' + (dt.callsDone ?? 0) + '/10，失败 ' + (dt.callsFailed ?? 0))
  out.push('- 新技能 ' + (dt.skillsCreated ?? 0) + ' 个，待审 ' + (dt.skillsStaged ?? 0) + ' 个；pstool 工具提案 ' + (dt.toolchainIdeas ?? 0) + ' 条；DSH/工具链 bug ' + (dt.dshBugs ?? 0) + ' 条；其他问题 ' + (dt.otherIssues ?? 0) + ' 条')
  out.push('')
  out.push('## 昨天晚上完成的优化')
  out.push('')
  if (outputs.length === 0) out.push('- 本轮没有产出优化项。')
  for (const o of outputs) {
    out.push('- [' + (KIND_LABEL[o.kind] || o.kind) + '] **' + (o.title || '') + '**' + (o.detail ? ' — ' + o.detail : '') + (o.path ? '　`' + o.path + '`' : ''))
  }
  out.push('')
  out.push('## 现在正在进行的优化')
  out.push('')
  if (running.length === 0) out.push('- 无（本轮任务已全部结束或有待下轮）。')
  for (const t of running.slice(0, 30)) out.push('- [' + t.line + '] ' + (t.title || t.id) + '（' + t.status + '，开始 ' + fmt(t.startedAt) + '）')
  if (running.length > 30) out.push('- …其余 ' + (running.length - 30) + ' 项')
  out.push('')
  if (failed.length || state?.lastError) {
    out.push('## 需要关注')
    out.push('')
    if (state?.lastError) out.push('- 最近错误：' + state.lastError)
    for (const t of failed.slice(0, 20)) out.push('- [' + t.line + '] ' + (t.title || t.id) + '：' + (t.error || t.status))
    out.push('')
  }
  return out.join('\n') + '\n'
}

export function writeDailyReport({ stateDir, state, date } = {}) {
  const d = date || state?.run?.date || localDateStr()
  const reportsDir = path.join(stateDir, 'reports')
  ensureDir(reportsDir)
  const md = renderDailyReport(state, { date: d })
  const file = path.join(reportsDir, d + '.md')
  writeTextAtomic(file, md)
  writeTextAtomic(path.join(reportsDir, 'latest.md'), md)
  const skillOutputs = (state?.outputs || []).filter((o) => o.kind === 'skill')
  const latest = { date: d, path: file, generatedAt: nowIso(), summary: { skills: skillOutputs.length, outputs: (state?.outputs || []).length, status: state?.run?.status || null } }
  if (state) {
    if (!state.report) state.report = {}
    state.report.latest = latest
    try {
      state.report.reports = fs.readdirSync(reportsDir).filter((f) => /^\d{4}-\d{2}-\d{2}\.md$/.test(f)).sort().reverse().map((f) => ({ date: f.replace(/\.md$/, ''), path: path.join(reportsDir, f) }))
    } catch { state.report.reports = [] }
  }
  return { file, md, latest }
}
