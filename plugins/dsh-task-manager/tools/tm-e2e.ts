/**
 * dsh-task-manager v0.8.0 live HTTP smoke test against a running DSH web instance.
 * Usage: node --experimental-strip-types tools/tm-e2e.ts [baseUrl]
 */
import { readFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'

const BASE = process.argv[2] ?? process.env['DSH_E2E_BASE'] ?? 'http://127.0.0.1:3081'
const TOKEN_FILE = process.env['DSH_E2E_TOKEN_FILE'] ?? join(homedir(), '.dsh-dev', '.web-token')

class Failed extends Error {}
const step = (text: string): void => { console.log(`  ✓ ${text}`) }

async function readToken(): Promise<string> {
  const env = process.env['DSH_WEB_TOKEN']
  if (env !== undefined && env !== '') return env
  try { return (await readFile(TOKEN_FILE, 'utf8')).trim() } catch {
    throw new Failed(`找不到 token：设 DSH_WEB_TOKEN 或放到 ${TOKEN_FILE}`)
  }
}

async function login(token: string): Promise<string> {
  const res = await fetch(`${BASE}/?token=${encodeURIComponent(token)}`, { redirect: 'manual' })
  const pair = (res.headers.get('set-cookie') ?? '').split(';')[0]?.trim() ?? ''
  if (pair === '') throw new Failed(`登录失败（${res.status}）`)
  return pair
}

async function call(cookie: string, method: string, path: string, body?: unknown, expectedStatus = 200): Promise<unknown> {
  const res = await fetch(`${BASE}/plugins/dsh-task-manager/${path}`, {
    method,
    headers: { cookie, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  const text = await res.text()
  let parsed: unknown = text
  try { parsed = JSON.parse(text) } catch {}
  if (res.status !== expectedStatus) throw new Failed(`${method} /${path} -> ${res.status} (want ${expectedStatus}): ${text.slice(0, 300)}`)
  return parsed
}

async function main(): Promise<void> {
  const cookie = await login(await readToken())
  step(`登录 ${BASE}`)

  const ctx = await call(cookie, 'GET', 'context') as { defaultDirectory?: string }
  if (!ctx.defaultDirectory) throw new Failed('context 缺少 defaultDirectory')
  step(`GET /context -> ${ctx.defaultDirectory}`)

  const created = await call(cookie, 'POST', 'tasks', {
    title: `e2e-${Date.now()}`,
    content: 'v0.8 端到端冒烟任务（自动清理）',
    project: tmpdir(),
    runMode: 'cwd',
  }, 201) as { id?: string; status?: string }
  const id = created.id ?? ''
  if (!id || created.status !== 'queued') throw new Failed(`POST /tasks 异常: ${JSON.stringify(created)}`)
  step(`POST /tasks -> ${id}`)

  let deleted = false
  try {
    const state = await call(cookie, 'GET', 'state') as { tasks?: Array<{ id: string }> }
    if (!(state.tasks ?? []).some((t) => t.id === id)) throw new Failed('GET /state 未找到新建任务')
    step('GET /state 命中任务')

    const done = await call(cookie, 'POST', 'status', { taskId: id, action: 'done' }) as { ok?: boolean; task?: { status?: string; acknowledged?: boolean } }
    if (!done.ok || done.task?.status !== 'done' || !done.task?.acknowledged) throw new Failed(`POST /status(done) 异常: ${JSON.stringify(done)}`)
    step('POST /status(done) 生效')

    const sdBefore = await call(cookie, 'GET', 'sidebar-done') as { shown: string[]; unread: string[] }
    await call(cookie, 'PUT', 'sidebar-done', { shown: [...sdBefore.shown, 'e2e-smoke-sid'], unread: [...sdBefore.unread, 'e2e-smoke-sid'] })
    const sdAfter = await call(cookie, 'GET', 'sidebar-done') as { shown: string[]; unread: string[] }
    if (!sdAfter.shown.includes('e2e-smoke-sid')) throw new Failed('PUT /sidebar-done 未持久化')
    await call(cookie, 'PUT', 'sidebar-done', sdBefore)
    step('GET/PUT /sidebar-done 持久化并恢复')

    await call(cookie, 'POST', 'reconcile', {})
    step('POST /reconcile 通过')

    const removed = await call(cookie, 'POST', 'status', { taskId: id, action: 'delete' }) as { ok?: boolean; deletedId?: string }
    deleted = true
    if (!removed.ok || removed.deletedId !== id) throw new Failed(`delete 异常: ${JSON.stringify(removed)}`)
    step('POST /status(delete) 清理完毕')
  } finally {
    if (!deleted) await call(cookie, 'POST', 'status', { taskId: id, action: 'delete' }).catch(() => undefined)
  }
  console.log('PASS v0.8.0 端到端路由冒烟全部通过')
}

main().catch((error: unknown) => {
  console.error('FAIL ' + (error instanceof Error ? error.message : String(error)))
  process.exitCode = 1
})
