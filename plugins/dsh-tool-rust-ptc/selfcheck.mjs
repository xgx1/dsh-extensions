// Self-check: one batch drives all five ops against the real crate; fail-fast stops the batch.
// Run with `node selfcheck.mjs` next to index.js.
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
  systemPrompt: { suppressRuntimeContext: () => {}, context: () => {}, section: () => {}, getContextOrder: () => 0 },
  workingDirectory: { ensure: async () => process.cwd() },
  on: () => {},
}

await apply(ctx)
const tool = registered.tool
assert.equal(tool.name, 'run_rust')
const run = async ops => (await tool.execute({ ops }, { agent: {}, signal: undefined })).text

await fs.rm(path.join(CRATE, 'scratch'), { recursive: true, force: true })

// 1. write -> read -> edit -> read -> list inside one call
const batch = await run([
  { op: 'write', path: 'scratch/note.txt', content: 'hello' },
  { op: 'read', path: 'scratch/note.txt' },
  { op: 'edit', path: 'scratch/note.txt', old: 'hello', new: 'world' },
  { op: 'read', path: 'scratch/note.txt' },
  { op: 'list', path: 'scratch' },
])
assert.match(batch, /\[1 write scratch\/note\.txt\]\n5 B/), batch
assert.match(batch, /hello/), batch
assert.match(batch, /1 replacement/), batch
assert.match(batch, /world/), batch
assert.match(batch, /note\.txt/), batch

// 2. a failing op stops the call and later ops never run
const stopped = await run([
  { op: 'write', path: 'scratch/a.txt', content: 'x' },
  { op: 'edit', path: 'scratch/a.txt', old: 'missing', new: 'y' },
  { op: 'write', path: 'scratch/b.txt', content: 'never' },
])
assert.match(stopped, /FAILED/), stopped
assert.match(stopped, /old not found/), stopped
await assert.rejects(fs.access(path.join(CRATE, 'scratch', 'b.txt')))

// 3. run: compile the crate and execute it with the workspace as cwd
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
assert.match(ran, /run exit=0/), ran
assert.match(ran, new RegExp(`cwd=${process.cwd().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`)), ran
assert.match(ran, /readback=ok/), ran

// 4. the crate is where the decision says it is, and the program lives in it
assert.ok((await fs.stat(path.join(CRATE, 'Cargo.toml'))).isFile())
assert.ok((await fs.stat(path.join(CRATE, 'src', 'main.rs'))).isFile())

await fs.rm(path.join(CRATE, 'scratch'), { recursive: true, force: true })
await fs.rm(path.join(process.cwd(), '.scratch', 'rsptc-selfcheck'), { recursive: true, force: true })
console.log('selfcheck ok: 5 ops in one call, fail-fast, run in workspace cwd')
