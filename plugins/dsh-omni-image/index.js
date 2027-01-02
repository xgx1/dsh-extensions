import { promisify } from 'node:util'
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { statSync } from 'node:fs'
import { lstat, readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join } from 'node:path'

export const name = 'dsh-omni-image'
export const inject = ['tools', 'attachments', 'jobs', 'agents']

const exec = promisify(execFile)

async function generate(ctx, home, prompt, args, signal) {
  const child = spawn(join(home, '.local/bin/omni-h3'), ['image', ...args, '--', prompt], {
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
  async function enqueue(prompt, args, signal) {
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
        const result = await generate(ctx, home, prompt, args, signal)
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
    description: '本地生成 PNG。支持连续提交多个任务，所有会话按提交顺序串行生成，默认立即返回各自的 jobId，告知用户已提交并结束本轮，不轮询。完成后原会话自动收到文件卡片和任务通知；收到成功通知后用 read_image 读取返回路径并 inspect 展示，不重复生成。wait:true 同步返回 path 和 image（外层超时设 600000）。需要人物一致性时必须用 characters，先确认每人一张用户提供的正侧背拼图，缺失就停止并请用户提供，禁止代生成或降级为普通 ref。场景中用对应角色名，切勿输出三视图。',
    parameters: {
      type: 'object', additionalProperties: false, required: ['prompt'],
      properties: {
        prompt: { type: 'string', description: '画面描述' },
        mode: { type: 'string', enum: ['normal', 'consistency'], description: '普通模式或人物一致性；提供 characters 时默认 consistency' },
        characters: { type: 'array', minItems: 1, description: '每个角色一张用户提供、从左至右正侧背的三视图拼图；按数组顺序编号。',
          items: { type: 'object', required: ['name', 'sheet'], additionalProperties: false, properties: {
            name: { type: 'string', description: '场景中使用的唯一角色名' },
            sheet: { type: 'string', description: '该角色三视图拼图绝对路径，不能用普通单视角图片代替' },
          } },
        },
        width: { type: 'integer', description: '和 height 同传，32 的倍数，256–2048，总像素不超过 1048576；省略自动选画幅' },
        height: { type: 'integer' },
        seed: { type: 'integer', minimum: 0, maximum: 2147483647, description: '省略时随机，实际值存于 PNG 同名 JSON' },
        ref: {
          description: '参考图绝对路径（字符串或字符串数组，按顺序），仅普通编辑，不用于人物一致性',
          oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }],
        },
        wait: { type: 'boolean' },
      },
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
    async execute({ prompt, ref, characters, mode = characters === undefined ? 'normal' : 'consistency', width, height, seed, wait = false }, { signal, agent, callId, rootCallId }) {
      if (typeof prompt !== 'string' || !prompt.trim() || prompt.includes('\0')) {
        throw new Error('prompt 必须是非空描述，不能包含 NUL')
      }
      const refs = Array.isArray(ref) ? ref : ref === undefined ? [] : [ref]
      if (refs.some(item => typeof item !== 'string' || !item.trim() || item.includes('\0') || !isAbsolute(item))) {
        throw new Error('ref 必须是图片绝对路径字符串或字符串数组')
      }
      const args = refs.flatMap(item => ['--ref', item])
      if (mode === 'consistency') {
        if (ref !== undefined || !Array.isArray(characters) || !characters.length) {
          throw new Error('一致性模式必须为每个角色提供一张正侧背三视图，不能使用 ref')
        }
        const names = new Set(), files = new Set()
        for (const character of characters) {
          const { name, sheet } = character ?? {}
          if (typeof name !== 'string' || !name.trim() || /[\x00-\x1f]/.test(name) || name.startsWith('-') ||
              typeof sheet !== 'string' || !isAbsolute(sheet) || sheet.includes('\0')) {
            throw new Error('三视图需要角色名和拼图绝对路径')
          }
          const info = statSync(sheet, { throwIfNoEntry: false })
          if (!info?.isFile() || !info.size) throw new Error(`缺少有效三视图：${sheet}`)
          const file = `${info.dev}:${info.ino}`
          if (names.has(name.trim()) || files.has(file)) throw new Error('角色名或三视图文件重复')
          names.add(name.trim())
          files.add(file)
          args.push('--character', name.trim(), sheet)
        }
      } else if (mode !== 'normal' || characters !== undefined) {
        throw new Error('人物三视图只能用于 consistency 模式')
      }
      if (width !== undefined || height !== undefined) {
        if (![width, height].every(n => Number.isInteger(n) && n >= 256 && n <= 2048 && n % 32 === 0) || width * height > 1048576) {
          throw new Error('尺寸须成对提供，256–2048 的 32 倍数，总像素不超过 1048576')
        }
        args.push('--size', String(width), String(height))
      }
      if (seed !== undefined) {
        if (!Number.isInteger(seed) || seed < 0 || seed > 2147483647) throw new Error('seed 必须为 0–2147483647 的整数')
        args.push('--seed', String(seed))
      }
      signal.throwIfAborted()
      if (wait) return enqueue(prompt, args, signal)
      if (!agent) throw new Error('异步生图需要会话，非会话调用请使用 wait:true')
      const { session } = agent
      const turn = ctx.agents.turnBoundaryOf(session).lastTurn
      const jobId = ctx.jobs.start({
        kind: 'omni', label: 'Omni 本地生图', owner: agent.id, toolCall: { callId, rootCallId },
        run() {
          const controller = new AbortController()
          const done = enqueue(prompt, args, controller.signal).then(({ path }) => {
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
