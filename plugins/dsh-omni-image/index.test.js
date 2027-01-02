import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { apply } from './index.js'

test('omni_generate_image: CLI arguments, last line, attachment and failures', async t => {
  const home = await mkdtemp('/tmp/omni-test-')
  const old = process.env.HOME
  process.env.HOME = home
  assert.equal(process.env.HOME, home)
  t.after(async () => {
    process.env.HOME = old
    await rm(home, { recursive: true })
  })
  await mkdir(`${home}/.local/share/omni-h3`, { recursive: true })
  await mkdir(`${home}/.local/bin`, { recursive: true })
  const folder = `${home}/Pictures/Omni-H3`
  await mkdir(folder, { recursive: true })
  const path = `${folder}/test image.png`
  const data = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64')
  await writeFile(path, data)
  await writeFile(`${home}/.local/bin/omni-h3`, [
    '#!/bin/sh',
    '[ "$#" = 3 ] && [ "$1" = image ] && [ "$2" = -- ] || exit 2',
    'echo "$3" >> "$HOME/order"',
    'case "$3" in',
    '  locked) if mkdir "$HOME/first" 2>/dev/null; then echo "已有一个生成任务占用显卡，稍后重试。" >&2; exit 1; fi; echo "$HOME/Pictures/Omni-H3/test image.png";;',
    '  slow) sleep 0.15; echo "$HOME/Pictures/Omni-H3/test image.png";;',
    '  fail) echo busy >&2; exit 1;;',
    '  bad) echo relative.png; exit 0;;',
    '  wait) exec sleep 10;;',
    `  '--猫 $(id); *') echo progress; echo "$HOME/Pictures/Omni-H3/test image.png";;`,
    '  *) exit 3;;',
    'esac',
  ].join('\n'), { mode: 0o700 })
  const registered = []
  const attachment = { attachmentId: 'test', mediaType: 'image/png', bytes: data.length, width: 1, height: 1 }
  let spec, hooks
  const events = []
  const agent = { id: 'owner', session: { append: (...args) => events.push(args) } }
  apply({
    agents: { turnBoundaryOf: () => ({ lastTurn: 3 }) },
    jobs: { start(value) { spec = value; hooks = spec.run(); return 'omni-1' } },
    tools: { register: tool => registered.push(tool) },
    attachments: {
      imageLimits: { maxImageBytes: 1024, maxMessageImageBytes: 1024 },
      saveImage(input) { assert.deepEqual(input, { data, mediaType: 'image/png', name: 'test image.png' }); return attachment },
    },
  })
  assert.deepEqual(registered.map(tool => tool.name), ['omni_generate_image'])
  const [tool] = registered
  const run = (prompt, signal = AbortSignal.timeout(2000)) => tool.execute({ prompt, wait: true }, { signal })
  const value = await run('--猫 $(id); *')
  const image = { type: 'image', attachment }
  assert.deepEqual(value, { path, image })
  assert.deepEqual(tool.output.render({}, value), [{ type: 'text', text: path }, image])
  await assert.rejects(run('  '), /prompt/)
  await assert.rejects(run('bad'), /PNG/)
  await assert.rejects(run('fail'), /busy/)
  await assert.rejects(run('wait', AbortSignal.timeout(100)), { name: 'TimeoutError' })
  const start = prompt => tool.execute({ prompt }, { agent, callId: 'sub', rootCallId: 'root', signal: AbortSignal.timeout(2000) })
  const ticket = await start('--猫 $(id); *')
  assert.deepEqual(ticket, { jobId: 'omni-1' })
  assert.match(tool.output.render({}, ticket)[0].text, /omni-1/)
  assert.equal(spec.owner, agent.id)
  assert.deepEqual(spec.toolCall, { callId: 'sub', rootCallId: 'root' })
  assert.deepEqual(await hooks.done, { status: 'completed', result: path })
  assert.deepEqual(events, [['deliverables/presented', { turn: 3, callId: 'sub', files: [{ path }] }]])
  await start('fail')
  assert.match((await hooks.done).detail, /busy/)
  await start('wait')
  hooks.cancel()
  assert.equal((await hooks.done).status, 'killed')
  await assert.rejects(start('  '), /prompt/)
  assert.equal(events.length, 1)

  await writeFile(`${home}/order`, '')
  await start('slow')
  const first = hooks
  await start('wait')
  const skipped = hooks
  await start('fail')
  const failed = hooks
  const last = run('locked')
  skipped.cancel()
  assert.equal((await skipped.done).status, 'killed')
  assert.equal((await first.done).status, 'completed')
  assert.equal((await failed.done).status, 'failed')
  assert.equal((await last).path, path)
  assert.equal(await readFile(`${home}/order`, 'utf8'), 'slow\nfail\nlocked\nlocked\n')
})
