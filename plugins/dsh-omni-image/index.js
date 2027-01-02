import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { lstat, readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'

export const name = 'dsh-omni-image'
export const inject = ['tools', 'attachments']

async function generate(prompt, signal) {
  if (typeof prompt !== 'string' || !prompt.trim() || prompt.includes('\0')) {
    throw new Error('prompt 必须是非空描述，不能包含 NUL')
  }
  signal.throwIfAborted()
  const home = process.env.HOME || homedir()
  const child = spawn(join(home, '.local/bin/omni-h3'), ['image', '--', prompt], {
    detached: true, stdio: ['ignore', 'pipe', 'pipe'],
  })
  let stdout = '', stderr = ''
  child.stdout.setEncoding('utf8').on('data', chunk => { stdout = (stdout + chunk).slice(-8192) })
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr = (stderr + chunk).slice(-2048) })
  // SIGINT lets the launcher cancel the resident request before releasing its lock.
  const stop = () => {
    if (!child.pid) return
    try { process.kill(-child.pid, 'SIGINT') } catch (error) {
      if (error.code !== 'ESRCH') child.kill('SIGKILL')
    }
  }
  signal.addEventListener('abort', stop, { once: true })
  try {
    const [code, killed] = await once(child, 'close')
    signal.throwIfAborted()
    if (code !== 0) throw new Error(`omni-h3 (${code ?? killed}): ${stderr.trim() || stdout.trim()}`)
  } finally {
    signal.removeEventListener('abort', stop)
  }
  const path = stdout.trimEnd().split(/[\r\n]/).at(-1)
  if (dirname(path) !== join(home, 'Pictures/Omni-H3') || !path.endsWith('.png')) {
    throw new Error('omni-h3 未返回预期目录下的绝对 PNG 路径')
  }
  return path
}

export function apply(ctx) {
  ctx.tools.register({
    name: 'omni_generate_image',
    description: '本地生成一张 PNG 图片，耗时可能数分钟，调用时将外层 run_code 的 timeoutMs 设为 600000。返回 path 和 image；用 inspect(result.path, result.image) 展示。',
    parameters: {
      type: 'object', additionalProperties: false, required: ['prompt'],
      properties: { prompt: { type: 'string', description: '画面描述' } },
    },
    output: {
      schema: {
        type: 'object', required: ['path', 'image'], additionalProperties: false,
        properties: {
          path: { type: 'string' },
          image: { type: 'object', additionalProperties: true, description: 'Generated image for inspect()' },
        },
      },
      render: (_, value) => [{ type: 'text', text: value.path }, value.image],
    },
    async execute({ prompt }, { signal }) {
      const path = await generate(prompt, signal)
      const info = await lstat(path)
      const limits = ctx.attachments.imageLimits
      if (!info.isFile() || !info.size || info.size > Math.min(limits.maxImageBytes, limits.maxMessageImageBytes)) {
        throw new Error(`PNG 不是常规文件、为空或超过附件上限：${path}`)
      }
      const data = await readFile(path, { signal })
      const attachment = await ctx.attachments.saveImage({ data, mediaType: 'image/png', name: basename(path) })
      return { path, image: { type: 'image', attachment } }
    },
  })
}
