import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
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
  await mkdir(`${home}/.local/bin`, { recursive: true })
  const folder = `${home}/Pictures/Omni-H3`
  await mkdir(folder, { recursive: true })
  const path = `${folder}/test image.png`
  const data = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64')
  await writeFile(path, data)
  await writeFile(`${home}/.local/bin/omni-h3`, [
    '#!/bin/sh',
    '[ "$#" = 3 ] && [ "$1" = image ] && [ "$2" = -- ] || exit 2',
    'case "$3" in',
    '  fail) echo busy >&2; exit 1;;',
    '  bad) echo relative.png; exit 0;;',
    '  wait) exec sleep 10;;',
    `  '--猫 $(id); *') echo progress; echo "$HOME/Pictures/Omni-H3/test image.png";;`,
    '  *) exit 3;;',
    'esac',
  ].join('\n'), { mode: 0o700 })
  const registered = []
  const attachment = { attachmentId: 'test', mediaType: 'image/png', bytes: data.length, width: 1, height: 1 }
  apply({
    tools: { register: tool => registered.push(tool) },
    attachments: {
      imageLimits: { maxImageBytes: 1024, maxMessageImageBytes: 1024 },
      saveImage(input) { assert.deepEqual(input, { data, mediaType: 'image/png', name: 'test image.png' }); return attachment },
    },
  })
  assert.deepEqual(registered.map(tool => tool.name), ['omni_generate_image'])
  const [tool] = registered
  const run = (prompt, signal = AbortSignal.timeout(2000)) => tool.execute({ prompt }, { signal })
  const value = await run('--猫 $(id); *')
  const image = { type: 'image', attachment }
  assert.deepEqual(value, { path, image })
  assert.deepEqual(tool.output.render({}, value), [{ type: 'text', text: path }, image])
  await assert.rejects(run('  '), /prompt/)
  await assert.rejects(run('bad'), /PNG/)
  await assert.rejects(run('fail'), /busy/)
  await assert.rejects(run('wait', AbortSignal.timeout(100)), { name: 'TimeoutError' })
})
