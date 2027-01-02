import { test, expect } from 'bun:test'
import { apply } from './index.mjs'
const model = { provider: 'heretic-local', model: 'qwen3.5-2b-heretic-bf16' }
function fixture() {
  const hooks = {},
    agent = { session: { append: (...args) => (hooks.log = args) } }
  apply({
    on: (event, fn) => (hooks[event] = fn),
    tools: { guard: (fn) => (hooks.guard = fn) },
    systemPrompt: { section: (s) => (hooks.section = s) },
  })
  const step = (step, modelSelection = model, turn = 1) =>
    hooks['agent/pre-step']({ agent, turn, step, modelSelection, messages: [] }, async () => ({
      kind: 'enter',
      messages: [],
    }))
  const call = async (args, text, isError = false, name = 'read') => {
    const exec = { agent, name, arguments: args, parent: {} }
    const denied = hooks.guard(exec)
    await hooks['tools/post-execute'](
      exec,
      { content: [{ type: 'text', text: denied || text }], isError: !!denied || isError },
      async () => ({ kind: 'accept' }),
    )
    return denied
  }
  return { step, call, hooks, agent }
}
test('same inputs and results warn; consecutive identical failures prevent dispatch', async () => {
  const { step, call } = fixture()
  await step(1)
  await call({ a: 1, b: 2 }, 'fail', true)
  await step(2)
  await call({ b: 2, a: 1 }, 'fail', true)
  expect((await step(3)).messages.length).toBe(1)
  await call({ a: 1, b: 2 }, 'fail', true)
  await step(4)
  expect(await call({ a: 1, b: 2 }, 'fail', true)).toBeTruthy()
  await step(1, model, 2)
  expect(await call({ a: 1, b: 2 }, 'fail', true)).toBeUndefined()
})
test('ABAB requires unchanged results; fresh data, waits and other routes pass', async () => {
  const { step, call, hooks } = fixture()
  for (let i = 1; i <= 55; i++) {
    expect((await step(i)).messages).toHaveLength(0)
    expect(await call({ id: i % 2 }, String(i))).toBeUndefined()
  }
  for (let i = 56; i < 60; i++) {
    await step(i)
    await call({ id: i % 2 }, String(i % 2))
  }
  expect((await step(60)).messages[0].content[0].text).toContain('交替')
  for (let i = 61; i < 70; i++) {
    await step(i)
    expect(await call({}, 'running', false, 'job_output')).toBeUndefined()
  }
  expect((await step(70)).messages).toHaveLength(0)
  const other = { ...model, provider: 'cloud' }
  await step(71, other)
  for (let i = 0; i < 6; i++) expect(await call({}, 'error', true)).toBeUndefined()
  expect(hooks.section.text({ modelSelection: other })).toBe('')
  expect(hooks.section.text({ modelSelection: model })).toContain('重复')
})
test('five stalled steps force a new path; unrelated calls remain possible', async () => {
  const { step, call } = fixture()
  for (let i = 1; i <= 5; i++) {
    await step(i)
    await call({ id: i }, 'not found', true)
  }
  expect((await step(6)).messages[0].content[0].text).toContain('重新规划')
  expect(await call({ id: 5 }, 'not found', true)).toBeTruthy()
  expect(await call({ id: 6 }, 'found')).toBeUndefined()
})
test('repeated text or thought closes upstream, retries once and never retries tools', async () => {
  const { hooks, agent, step } = fixture()
  await step(1)
  for (const type of ['text-delta', 'reasoning-delta']) {
    let closed = false
    async function* upstream() {
      try {
        for (const text of ('这是一段重复的推理文字。'.repeat(6) + '\n\n').repeat(5))
          yield { type, index: 0, text }
      } finally {
        closed = true
      }
    }
    const chunks = await Array.fromAsync(hooks['llm/stream'](model, upstream))
    const reason = chunks.at(-1).reason
    expect(reason.kind).toBe('error')
    expect(closed).toBe(true)
    const event = { agent, reason, turn: 1, step: type === 'text-delta' ? 1 : 2, config: model }
    const retry = () => hooks['agent/request-finish'](event, async () => undefined)
    const action = await retry()
    expect(action.kind).toBe('retry')
    await action.beforeResend?.()
    expect(hooks.log[0]).toBe('user/message')
    expect(await retry()).toBeUndefined()
    const other = await Array.fromAsync(hooks['llm/stream']({ ...model, provider: 'cloud' }, upstream))
    expect(other.at(-1).type).toBe(type)
  }
})
test('three exact paragraphs and a non-aligned final delta stop cleanly', async () => {
  const { hooks } = fixture()
  async function* gen() {
    yield { type: 'block-start', index: 0, blockType: 'text' }
    for (const text of '这是重复段落。'.repeat(27)) yield { type: 'text-delta', index: 0, text }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: '这是重复段落。'.repeat(27) } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
  const result = await Array.fromAsync(hooks['llm/stream'](model, gen))
  expect(result.at(-1).reason.kind).toBe('error')
  expect(
    (await Array.fromAsync(hooks['llm/stream']({ ...model, purpose: 'compaction' }, gen))).at(-1).reason.kind,
  ).toBe('stop')
})
test('successful tools with distinct arguments are not blocked even with identical acknowledgements', async () => {
  const { step, call } = fixture()
  for (let i = 1; i < 15; i++) {
    expect((await step(i)).kind).toBe('enter')
    expect(await call({ id: i }, 'ok', false, 'edit')).toBeUndefined()
  }
})
test('nested PTC calls count once; continued refusal to change stops only this turn', async () => {
  const { step, hooks, agent } = fixture()
  for (let i = 1; i <= 8; i++) {
    expect((await step(i)).kind).toBe('enter')
    const root = {
      agent,
      name: 'run_code',
      arguments: { code: 'inspect(await tools.read({file_path: p}))', description: String(i) },
      callId: String(i),
    }
    const leaf = {
      agent,
      name: 'read',
      arguments: { file_path: 'missing' },
      rootCallId: root.callId,
      parent: {},
    }
    expect(hooks.guard(root)).toBeUndefined()
    const blocked = hooks.guard(leaf)
    expect(!!blocked).toBe(i > 3)
    for (const exec of [leaf, root])
      await hooks['tools/post-execute'](
        exec,
        { isError: true, content: [{ type: 'text', text: exec === leaf ? 'not found' : 'wrapper ' + i }] },
        async () => ({ kind: 'accept' }),
      )
  }
  expect((await step(9)).kind).toBe('reject')
  expect((await step(1, model, 2)).kind).toBe('enter')
})
test('unrelated failure follows the existing retry handler; non-repeating stream is unchanged', async () => {
  const { agent, hooks } = fixture()
  const normal = {
    agent,
    config: model,
    turn: 1,
    step: 1,
    reason: { kind: 'error', failure: { code: 'TIMEOUT' } },
  }
  expect(await hooks['agent/request-finish'](normal, async () => 42)).toBe(42)
  const chunks = [
    { type: 'text-delta', text: '合法正常输出', index: 0 },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
  expect(await Array.fromAsync(hooks['llm/stream'](model, () => chunks))).toEqual(chunks)
})

test('incremental replies suppress copied prefixes across turns, but a newer full-text request wins', async () => {
  const { hooks } = fixture()
  const message = (kind, text) => ({
    role: kind === 'model' ? 'assistant' : 'user',
    source: { kind },
    content: [{ type: 'text', text }],
  })
  const old = Array.from({ length: 12 }, (_, i) => `第${i}站：完成路标检查并登记位置。`).join('\n')
  const messages = [
    message('model', old),
    message('user', '你不要重复已经说过的内容，只输出新增内容'),
    message('model', '下一站是西湖。'),
    message('user', '继续'),
    message('notice', '系统提示'),
  ]
  const run = (text, route = model) =>
    Array.fromAsync(
      hooks['llm/stream']({ ...route, messages }, () => [
        ...[...text].map((text) => ({ type: 'text-delta', index: 0, text })),
        { type: 'block-end', index: 0 },
        { type: 'finish', reason: { kind: 'stop' } },
      ]),
    )
  const copy = '好的。\n' + old.replaceAll('\n', '  ')
  const denied = await run(copy)
  expect(denied.at(-1).reason.kind).toBe('error')
  expect(denied.some((c) => c.type === 'text-delta')).toBe(false)
  expect((await run(old.slice(0, 70))).at(-1).reason.kind).toBe('error')
  const fresh = Array.from({ length: 12 }, (_, i) => `新发现${i}：湖边有一条铺满鹅卵石的小路。`).join('\n')
  expect((await run(fresh)).map((c) => c.text).join('')).toBe(fresh)
  expect((await run(old, { ...model, provider: 'other' })).at(-1).reason.kind).toBe('stop')
  messages.push(message('user', '重新给我完整全文'))
  expect((await run(old)).at(-1).reason.kind).toBe('stop')
  messages.push(message('user', '你说的内容又有重复部分，不要这样'))
  expect((await run(old)).at(-1).reason.kind).toBe('error')
})
