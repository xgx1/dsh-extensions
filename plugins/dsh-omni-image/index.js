import { promisify } from 'node:util'
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { lstat, readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'

export const name = 'dsh-omni-image'
export const inject = ['tools', 'attachments', 'jobs', 'agents']

const exec = promisify(execFile)

async function generate(ctx, home, prompt, signal) {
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
    if (code === 1 && stderr.trim() === '已有一个生成任务占用显卡，稍后重试。') return null
    if (code !== 0) throw new Error(`omni-h3 (${code ?? killed}): ${stderr.trim() || stdout.trim()}`)
  } finally {
    signal.removeEventListener('abort', stop)
  }
  const path = stdout.trimEnd().split(/[\r\n]/).at(-1)
  if (dirname(path) !== join(home, 'Pictures/Omni-H3') || !path.endsWith('.png')) {
    throw new Error('omni-h3 未返回预期目录下的绝对 PNG 路径')
  }
  const info = await lstat(path)
  const limits = ctx.attachments.imageLimits
  if (!info.isFile() || !info.size || info.size > Math.min(limits.maxImageBytes, limits.maxMessageImageBytes)) {
    throw new Error(`PNG 不是常规文件、为空或超过附件上限：${path}`)
  }
  const data = await readFile(path, { signal })
  const attachment = await ctx.attachments.saveImage({ data, mediaType: 'image/png', name: basename(path) })
  return { path, image: { type: 'image', attachment } }
}

export function apply(ctx) {
  const waiting = new Set()
  let running = false
  async function enqueue(prompt, signal) {
    signal.throwIfAborted()
    if (running) {
      await new Promise((resolve, reject) => {
        const cancel = () => {
          waiting.delete(next)
          reject(signal.reason)
        }
        const next = () => {
          waiting.delete(next)
          signal.removeEventListener('abort', cancel)
          resolve()
        }
        waiting.add(next)
        signal.addEventListener('abort', cancel, { once: true })
      })
    }
    running = true
    try {
      const home = process.env.HOME || homedir()
      for (;;) {
        signal.throwIfAborted()
        const result = await generate(ctx, home, prompt, signal)
        if (result) return result
        // External CLI/video owns the lock. Wait without holding it during generation.
        await exec('flock', [join(home, '.local/share/omni-h3/generate.lock'), 'true'], { signal })
      }
    } finally {
      const next = waiting.values().next().value
      if (next) next()
      else running = false
    }
  }

  ctx.tools.register({
    name: 'omni_generate_image',
    description: '本地生成 PNG。支持连续提交多个任务，所有会话按提交顺序串行生成，默认立即返回各自的 jobId，告知用户已提交并结束本轮，不轮询。完成后原会话自动收到文件卡片和任务通知；收到成功通知后用 read_image 读取返回路径并 inspect 展示，不重复生成。wait:true 同步返回 path 和 image（外层超时设 600000）。',
    parameters: {
      type: 'object', additionalProperties: false, required: ['prompt'],
      properties: { prompt: { type: 'string', description: '画面描述' }, wait: { type: 'boolean' } },
    },
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: {
          jobId: { type: 'string' },
          path: { type: 'string' },
          image: { type: 'object', additionalProperties: true, description: 'Generated image for inspect()' },
        },
      },
      render: (_, value) => value.jobId
        ? [{ type: 'text', text: `已加入队列 ${value.jobId}，完成后自动通知并返回图片` }]
        : [{ type: 'text', text: value.path }, value.image],
    },
    async execute({ prompt, wait = false }, { signal, agent, callId, rootCallId }) {
      if (typeof prompt !== 'string' || !prompt.trim() || prompt.includes('\0')) {
        throw new Error('prompt 必须是非空描述，不能包含 NUL')
      }
      signal.throwIfAborted()
      if (wait) return enqueue(prompt, signal)
      if (!agent) throw new Error('异步生图需要会话，非会话调用请使用 wait:true')
      const { session } = agent
      const turn = ctx.agents.turnBoundaryOf(session).lastTurn
      const jobId = ctx.jobs.start({
        kind: 'omni', label: 'Omni 本地生图', owner: agent.id, toolCall: { callId, rootCallId },
        run() {
          const controller = new AbortController()
          const done = enqueue(prompt, controller.signal).then(({ path }) => {
            controller.signal.throwIfAborted()
            session.append('deliverables/presented', { turn, callId, files: [{ path }] })
            return { status: 'completed', result: path }
          }).catch(error => controller.signal.aborted
            ? { status: 'killed' }
            : { status: 'failed', detail: error.message })
          return { done, cancel: () => controller.abort() }
        },
      })
      return { jobId }
    },
  })
}
