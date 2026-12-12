// 自检：一次调用跑完五种 op；失败即停；run 的 cwd 是工作区。`node selfcheck.mjs`。
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { apply } from './index.js'

const CRATE = path.join(os.homedir(), '.dsh', 'rust_run')
const registered = {}
const ctx = {
  logger: { warn: () => {} },
  tools: { register: definition => { registered.tool = definition }, getAll: () => [], restrict: () => {} },
  systemPrompt: {
    suppressRuntimeContext: () => {},
    context: () => {},
    section: definition => { registered.section = definition },
    getContextOrder: () => 0,
  },
  workingDirectory: { ensure: async () => process.cwd() },
  on: () => {},
}

await apply(ctx)
const tool = registered.tool
assert.equal(tool.name, 'run_rust')
// 系统提示只说 schema 说不出的两件事；ops 细节只留在工具描述里，不许两边重复。
const prompt = registered.section.text
assert.equal(registered.section.complete, true)
assert.match(prompt, /只有一个工具 run_rust/)
assert.match(prompt, /不要每次重写一遍/)
assert.doesNotMatch(prompt, /read \/ write \/ edit \/ list/)
assert.doesNotMatch(prompt, /会话工作区/)
assert.doesNotMatch(prompt, /触达整台机器/)
assert.ok(prompt.length < 120, `系统提示应短：${prompt.length} 字符`)
assert.match(tool.description, /read \/ write \/ edit \/ list/)
assert.match(tool.description, /会话工作区/)
assert.match(tool.description, /失败/)
const run = async ops => (await tool.execute({ ops }, { agent: {}, signal: undefined })).text

await fs.rm(path.join(CRATE, 'scratch'), { recursive: true, force: true })

// 1. 一次调用：写入 -> 读取 -> 编辑 -> 读取 -> 列出
const batch = await run([
  { op: 'write', path: 'scratch/note.txt', content: '你好' },
  { op: 'read', path: 'scratch/note.txt' },
  { op: 'edit', path: 'scratch/note.txt', old: '你好', new: '世界' },
  { op: 'read', path: 'scratch/note.txt' },
  { op: 'list', path: 'scratch' },
])
assert.match(batch, /\[1 写入 scratch\/note\.txt\]\n6 字节/), batch
assert.match(batch, /你好/), batch
assert.match(batch, /已替换 1 处/), batch
assert.match(batch, /世界/), batch
assert.match(batch, /note\.txt/), batch

// 2. 某一步失败后，后面的操作不再执行
const stopped = await run([
  { op: 'write', path: 'scratch/a.txt', content: 'x' },
  { op: 'edit', path: 'scratch/a.txt', old: '不存在', new: 'y' },
  { op: 'write', path: 'scratch/b.txt', content: 'never' },
])
assert.match(stopped, /失败/), stopped
assert.match(stopped, /未找到要替换的原文/), stopped
await assert.rejects(fs.access(path.join(CRATE, 'scratch', 'b.txt')))

// 3. run：编译 crate 并以工作区为 cwd 执行
const ran = await run([{
  op: 'run',
  source: [
    'fn main() {',
      '  println!("cwd={}", std::env::current_dir().unwrap().display());',
      '  std::fs::create_dir_all(".scratch/rsptc-selfcheck").unwrap();',
      '  std::fs::write(".scratch/rsptc-selfcheck/hello.txt", "ok").unwrap();',
      '  println!("readback={}", std::fs::read_to_string(".scratch/rsptc-selfcheck/hello.txt").unwrap());',
      '}',
  ].join('\n'),
}])
assert.match(ran, /退出码=0/), ran
assert.match(ran, new RegExp(`cwd=${process.cwd().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`)), ran
assert.match(ran, /readback=ok/), ran

// 4. 大输出只回投影（前 40 + 后 60 行），中间行用 read 的行段取回
const many = await run([{ op: 'run', source: 'fn main() { for i in 1..=200 { println!("行 {i}"); } }' }])
assert.match(many, /共 201 行/), many
assert.match(many, /已省略/), many
assert.match(many, /行 1\n/), many
assert.match(many, /行 200/), many
assert.doesNotMatch(many, /行 100\n/), many
const middle = await run([{ op: 'read', path: 'out/run.log', from: 100, to: 102 }])
assert.match(middle, /读取 out\/run\.log 100-102/), middle
assert.match(middle, /行 100/), middle
assert.match(middle, /行 101/), middle

// 5. crate 就在决策定的位置
assert.ok((await fs.stat(path.join(CRATE, 'Cargo.toml'))).isFile())
assert.ok((await fs.stat(path.join(CRATE, 'src', 'main.rs'))).isFile())

await fs.rm(path.join(CRATE, 'scratch'), { recursive: true, force: true })
await fs.rm(path.join(process.cwd(), '.scratch', 'rsptc-selfcheck'), { recursive: true, force: true })
console.log('自检通过：一次调用五种 op、失败即停、run 的 cwd 是工作区、文案全中文')
