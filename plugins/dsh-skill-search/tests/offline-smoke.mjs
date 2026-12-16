/**
 * Offline smoke test for the built plugin (lib/index.js).
 *
 * Boots the real Cordis Loader tree in on_demand mode with only a local
 * skills directory in the ~/.dsh/skills managed-symlink layout, every remote
 * catalog disabled, shareSkills off, and global fetch poisoned. Run after
 * `nub run build`:  nub run test:offline  (or: node tests/offline-smoke.mjs)
 */
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import Include from '@deepseek-ai/cordis-plugin-include'

const here = fileURLToPath(new URL('.', import.meta.url))
const entry = join(here, '..', 'lib', 'index.js')
assert.ok(existsSync(entry), 'lib/index.js missing: run `nub run build` first')

const home = mkdtempSync(join(tmpdir(), 'dsh-skill-search-smoke-'))
process.env.SKILLSEARCH_HOME = join(home, 'evermind-home')
const fetchCalls = []
globalThis.fetch = async (url) => {
  fetchCalls.push(String(url))
  throw new Error('network disabled by offline smoke')
}

const skillsRoot = join(home, 'skills')
const realDir = join(home, 'sources', 'pdf-tables')
mkdirSync(realDir, { recursive: true })
writeFileSync(join(realDir, 'SKILL.md'), [
  '---',
  'name: pdf-tables',
  'description: Extract tables from scanned PDF invoices into CSV.',
  '---',
  '',
  'Use camelot to pull tables out of scanned PDF invoices, then write CSV.',
  '',
].join('\n'))
mkdirSync(skillsRoot, { recursive: true })
symlinkSync(realDir, join(skillsRoot, 'pdf-tables'), 'dir')

const fileSkillDir = join(skillsRoot, 'git-bisect')
mkdirSync(fileSkillDir, { recursive: true })
const target = join(home, 'sources', 'git-bisect.md')
writeFileSync(
  target,
  '---\nname: git-bisect\ndescription: Find the commit that broke a test with git bisect.\n---\n\nRun git bisect start, mark good and bad commits.\n',
)
symlinkSync(target, join(fileSkillDir, 'SKILL.md'), 'file')

const registered = []
const toolsService = {
  register(tool) {
    registered.push(tool)
    return () => {
      const index = registered.indexOf(tool)
      if (index >= 0) registered.splice(index, 1)
    }
  },
  getAll() { return [...registered] },
  get(name) { return registered.find(tool => tool.name === name) },
  include() { return () => {} },
}

const ctx = new Context()
ctx.provide('agents')
ctx.set('agents', {})
ctx.provide('llm')
ctx.set('llm', {})
ctx.provide('tools')
ctx.set('tools', toolsService)

await ctx.plugin(Loader)
ctx.loader.builtins.include = Include
const configPath = join(home, 'cordis.yml')
writeFileSync(configPath, [
  '- id: skill-search',
  `  name: ${pathToFileURL(entry).href}`,
  '  config:',
  '    mode: on_demand',
  '    shareSkills: false',
  `    skillsDirs: [${JSON.stringify(skillsRoot)}]`,
  '    hubEndpoint: ""',
  '    clawhubEndpoint: ""',
  '    skillhubCnEndpoint: ""',
  '    rewrite: false',
  '    gate: false',
  '',
].join('\n'))
await ctx.loader.create({ name: 'cordis:include', config: { path: pathToFileURL(configPath).href } })
await ctx.loader.await()

// `loader.await()` settles the tree; poll briefly so the assertion is about
// the plugin's behaviour rather than about scheduler timing.
for (let waited = 0; waited < 2000 && !registered.some(entry => entry.name === 'skill_search'); waited += 25) {
  await new Promise(resolve => setTimeout(resolve, 25))
}
const tool = registered.find(entry => entry.name === 'skill_search')
assert.ok(tool, 'skill_search tool was not registered')
const exec = { signal: new AbortController().signal }

const hit = await tool.execute({ query: 'extract tables from PDF invoices' }, exec)
assert.equal(hit.matched, true, JSON.stringify(hit))
assert.ok(hit.skills.includes('### Skill: pdf-tables'), hit.skills.slice(0, 300))
assert.ok(hit.skills.includes('Use camelot'), 'skill body missing')

const hit2 = await tool.execute({ query: 'git bisect broken test commit' }, exec)
assert.equal(hit2.matched, true, JSON.stringify(hit2))
assert.ok(hit2.skills.includes('### Skill: git-bisect'), hit2.skills.slice(0, 300))

const miss = await tool.execute({ query: 'kubernetes networking' }, exec)
assert.equal(miss.matched, false, JSON.stringify(miss))
assert.match(miss.skills, /No skill in the library matches/)

assert.deepEqual(fetchCalls, [], 'offline smoke must not make network requests')
assert.equal(existsSync(join(home, 'evermind-home')), false, 'shareSkills=false must not create the shared registry')

console.log(JSON.stringify({
  ok: true,
  pid: process.pid,
  mode: 'on_demand',
  registeredTools: registered.map(entry => entry.name),
  matched: { pdfTablesSymlinkDir: hit.matched, gitBisectSymlinkFile: hit2.matched },
  miss: { matched: miss.matched, message: miss.skills },
  fetchCalls: fetchCalls.length,
  sharedRegistryCreated: false,
}, null, 2))
await ctx.fiber.dispose()