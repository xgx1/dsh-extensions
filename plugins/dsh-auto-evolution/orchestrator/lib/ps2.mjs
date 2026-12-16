// PS2(pstool) 工具清单：从 pstool --help 生成目录文件，并渲染成每次提示词注入的段落。
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { writeJsonAtomic, readJson, nowIso } from './state.mjs'

export const FALLBACK_TOOLS = [
  { name: 'watermark', summary: '给视频叠加可见水印（文字/图片）；embed 嵌入隐藏水印、detect 检测' },
  { name: 'compress', summary: '无损压缩：视频 → AV1（SVT-AV1/aomenc），图片 → JPEG XL（cjxl）' },
  { name: 'vocal', summary: '本地模型人声分离（demucs）：视频/音频去人声' },
  { name: 'adb', summary: '无线 adb 自动挂载与状态查看' },
  { name: 'image', summary: '批量裁切缩放图片（先缩放再裁到精确尺寸，输出同名 .jpg）' },
  { name: 'read', summary: '读取文本文件的行区间（惰性读取，大文件不占内存）' },
  { name: 'asset', summary: 'AI 资产工作流：方舟出图、混元 3D、云端探活、Blender 分析导出烘焙、UE 交接、十阶段工作流（支持 --workspace）' },
  { name: 'netdisk', summary: '网盘转码编排：扫描 / worker / 守夜 / 状态 / 文件卫生' },
  { name: 'pipeline', summary: '网盘视频流水线：下载 → AV1 压缩 → 完整性校验 → 归档' },
  { name: 'anime', summary: '番剧库检索与推送至手机（play / phone；favorite / schedule 等）' },
  { name: 'body', summary: '人体数据管理（总览 / 睡眠与鼾声 / 体征 / 每日执行 / Turso 存储），全命令支持 --json' },
  { name: 'doc', summary: '文档预览：起一个仅绑定 127.0.0.1 的只读网页服务渲染 markdown' },
]

export function stripAnsi(s) { return String(s || '').replace(/\u001b\[[0-9;]*[A-Za-z]/g, '') }

export function parsePstoolHelp(text) {
  const clean = stripAnsi(text)
  const found = new Map()
  const lines = clean.split(/\r?\n/)
  for (let i = 0; i < lines.length; i++) {
    const m = /^\s{2}([a-z][a-z0-9-]*)\s{2,}(\S.*)$/.exec(lines[i])
    if (!m) continue
    const name = m[1]
    if (name === 'help') continue
    let desc = m[2].trim()
    // clap 的多行描述：后续缩进行补进来，直到空行或下一个命令
    for (let k = i + 1; k < lines.length; k++) {
      if (/^\s{2}[a-z][a-z0-9-]*\s{2,}/.test(lines[k]) || lines[k].trim() === '' || /^\s{0,8}(Usage|Commands|Options|Arguments)/.test(lines[k])) break
      if (/^\s{10,}/.test(lines[k])) desc += ' ' + lines[k].trim()
    }
    found.set(name, desc.replace(/\s+/g, ' ').trim())
  }
  return found
}

export function buildPs2Catalog({ stateDir, write = true } = {}) {
  let tools = []
  let version = ''
  let source = 'fallback'
  let parsed = new Map()
  try {
    const help = execFileSync('pstool', ['--help'], { encoding: 'utf8', timeout: 8000 })
    parsed = parsePstoolHelp(help)
    if (parsed.size > 0) source = 'pstool --help'
  } catch { /* pstool 不可用时用 fallback */ }
  try { version = execFileSync('pstool', ['--version'], { encoding: 'utf8', timeout: 5000 }).trim() } catch { /* ignore */ }
  const fallbackMap = new Map(FALLBACK_TOOLS.map((t) => [t.name, t.summary]))
  const names = Array.from(new Set([...parsed.keys(), ...FALLBACK_TOOLS.map((t) => t.name)]))
  for (const name of names) {
    const raw = parsed.get(name) || ''
    const summary = fallbackMap.get(name) || raw || 'pstool 子命令'
    // 解析出的首行可能过短，则用整理过的说明；否则用解析结果
    tools.push({ name, summary: raw.length > 12 ? raw : summary })
  }
  if (tools.length === 0) tools = FALLBACK_TOOLS.slice()
  const catalog = { generatedAt: nowIso(), version, source, tools }
  if (write && stateDir) { try { writeJsonAtomic(path.join(stateDir, 'ps2-tools.json'), catalog) } catch { /* ignore */ } }
  return catalog
}

export function readPs2Catalog(stateDir) {
  const j = readJson(path.join(stateDir, 'ps2-tools.json'), null)
  if (j && Array.isArray(j.tools) && j.tools.length) return j
  return { generatedAt: null, version: '', source: 'fallback-embedded', tools: FALLBACK_TOOLS.slice() }
}

export function renderPs2Prompt(catalog) {
  const cat = catalog && Array.isArray(catalog.tools) ? catalog : { tools: FALLBACK_TOOLS }
  const list = cat.tools.map((t) => '- `pstool ' + t.name + '` — ' + String(t.summary || '').replace(/\s+/g, ' ').slice(0, 180)).join('\n')
  return [
    '## PS2（pstool）工具清单（每次提示词先读）',
    '本机 pstool 是 Rust 工具集（~/.local/bin/pstool，多数子命令支持 --json）。每次提示词输入时，先阅读下面的 PS2 工具清单；如果可以联网（网络可用）并且能用 PS2 工具快速执行，就优先使用 PS2 工具，而不是临时脚本或重复造轮子。',
    list,
    '用法：`pstool <子命令> --help`。不可用或明显更慢时，再用其他方式。' + (cat.generatedAt ? '（清单生成于 ' + cat.generatedAt + '）' : ''),
  ].join('\n')
}
