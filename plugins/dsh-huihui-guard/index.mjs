import { createHash } from 'node:crypto'
import { createUserMessage } from '@deepseek-ai/dsh-llm'

export const name = 'huihui-loop-guard'
export const inject = ['systemPrompt', 'tools', 'llm']
const local = (route) => route?.provider === 'heretic-local' && route.model === 'qwen3.5-2b-heretic-bf16'
const code = 'HUIHUI_REPEATED_OUTPUT'
const prompt =
  '不要重复已完成的操作。连续两次没有新信息就换方法；失败先判断原因，不要原样重试。证据足够时直接回答，无法完成就说明缺口。用户指定的必含词须原样出现，不能仅用近义词替代。用户要求只输出新增内容时，从上次结束的位置继续，不要回顾、复述或重写前文。'
const notice = (text) =>
  createUserMessage({
    source: { kind: 'repeat-tool-reminder', form: 'notice', summary: '本地模型防循环' },
    content: [{ type: 'text', text }],
  })
const waits = /^(job_output|terminal_read|ego_wait(?:_.*)?|ego_verify)$/

function key(value) {
  const json = JSON.stringify(value, (_, v) =>
    v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(
          Object.keys(v)
            .sort()
            .map((k) => [k, v[k]]),
        )
      : v,
  )
  return createHash('sha256').update(json).digest('hex')
}

// Require three consecutive copies, not just a repeated heading or a short list marker.
function repeating(text) {
  const end = text.length,
    tail = text.slice(-24)
  for (let n = 48; n <= Math.min(2048, end / 3); n++) {
    if (!text.endsWith(tail, end - n)) continue
    const last = text.slice(-n)
    if (last.trim().length >= 40 && text.endsWith(last, end - n) && text.endsWith(last, end - 2 * n))
      return true
  }
  return false
}

const visible = (m) =>
  m.content
    .filter((c) => c.type === 'text')
    .map((c) => c.text)
    .join('\n')
function previousText(messages = []) {
  let count = 0
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]
    if (m.role !== 'user' || m.source?.kind !== 'user') continue
    const text = visible(m).trim()
    if (++count > 5) return ''
    if (/^(继续|接着写|接着来|然后呢|再来|下一段|续写)[。！!？?]*$/.test(text)) continue
    if (/(?:输出|给我|发我|重发|展示)(?:完整|全文|原文)/.test(text)) return ''
    const incremental =
      /(?:只|仅)(?:输出|给我|写|说|返回|展示|显示)?(?:新增|增量|新内容)|(?:不要|别|禁止|不再|不用)(?:再)?(?:重复|复述|重述|回顾)|(?:又|仍然|还是).{0,6}重复.{0,12}(?:不要|别)/
    if (!incremental.test(text)) return ''
    return messages
      .filter((x) => x.role === 'assistant' && x.source?.kind === 'model')
      .slice(-5)
      .map((x) => visible(x).replace(/\s/g, ''))
      .join('\n')
  }
  return ''
}

// Hold one window so a copied opening never reaches the stream consumer.
async function* incremental(stream, history, stop) {
  let pending
  for await (const chunk of stream) {
    if (chunk.type !== 'text-delta') {
      if (pending) {
        const tail = pending.text.replace(/\s/g, '')
        if (tail.length >= 48 && history.includes(tail)) {
          yield stop
          return
        }
        yield pending
      }
      pending = undefined
      yield chunk
      continue
    }
    const text = (pending?.text ?? '') + chunk.text
    pending = { ...chunk, text }
    const plain = text.replace(/\s/g, '')
    if (plain.length < 96 && text.length < 512) continue
    for (let i = 0; i + 96 <= plain.length; i += 24) {
      let matches = 0
      for (let j = i; j < i + 96; j += 24) if (history.includes(plain.slice(j, j + 24))) matches++
      if (matches >= 3) {
        yield stop
        return
      }
    }
    yield pending
    pending = undefined
  }
  if (pending) yield pending
}

async function* monitor(options, next) {
  if (!local(options) || options.purpose != null) return yield* next()
  const stop = {
    type: 'finish',
    reason: { kind: 'error', failure: { code, message: '本地模型连续重复输出，已停止本次生成。' } },
  }
  let text = '',
    block,
    type,
    checked = 0
  const history = previousText(options.messages)
  for await (const chunk of history ? incremental(next(), history, stop) : next()) {
    if (chunk.type === 'text-delta' || chunk.type === 'reasoning-delta') {
      if (block !== chunk.index || type !== chunk.type) {
        block = chunk.index
        type = chunk.type
        text = ''
        checked = 0
      }
      text = (text + chunk.text).slice(-6144)
      checked += chunk.text.length
      if (checked >= 16) {
        checked = 0
        if (repeating(text)) {
          yield stop
          return
        }
      }
    }
    if (chunk.type === 'block-end' && chunk.index === block && checked && repeating(text)) {
      yield stop
      return
    }
    yield chunk
  }
}

export function apply(ctx) {
  const states = new WeakMap(),
    retries = new WeakMap(),
    denied = new WeakSet()
  ctx.systemPrompt.section({
    name,
    order: 650,
    text: ({ modelSelection }) => (local(modelSelection) ? prompt : ''),
  })
  ctx.on('llm/stream', monitor, { prepend: true })
  ctx.on(
    'agent/request-finish',
    async ({ agent, config, reason, turn, step }, next) => {
      if (!local(config) || reason.kind !== 'error' || reason.failure.code !== code) return next()
      const id = `${turn}:${step}`
      if (retries.get(agent) === id) return undefined
      retries.set(agent, id)
      return {
        kind: 'retry',
        beforeResend: async () => {
          agent.session.append(
            'user/message',
            {
              turn,
              step,
              message: notice(
                '上次生成出现复读。遵守用户最新指令；要求增量时，跳过前文，只写新增部分，没有新增就简短说明。不要重复已经执行的工具。',
              ),
            },
            { surfaceOp: 'append' },
          )
        },
      }
    },
    { prepend: true },
  )

  ctx.on('agent/pre-step', async ({ agent, modelSelection, messages, turn }, next) => {
    if (!local(modelSelection)) {
      states.delete(agent)
      return next()
    }
    let s = states.get(agent)
    if (!s || s.turn !== turn || messages.some((m) => m.source.kind === 'user')) {
      s = { turn, recent: [], stalled: 0, touched: false, progress: false }
      states.set(agent, s)
    }
    if (s.touched) s.stalled = s.progress ? 0 : s.stalled + 1
    s.progress = s.touched = false
    if (s.stalled >= 8 && s.blocked) return { kind: 'reject' }
    s.blocked = false
    const decision = await next()
    const hint =
      s.stalled >= 5 ? '连续五步没有新信息。必须重新规划：改用新方法，或根据已有证据收尾并说明缺口。' : s.hint
    s.hint = undefined
    if (!hint || decision.kind !== 'enter') return decision
    return { ...decision, messages: [...decision.messages, notice(hint)] }
  })

  ctx.tools.guard((exec) => {
    const s = states.get(exec.agent)
    if (!s) return
    if (exec.parent) s.nested = exec.rootCallId
    const id = key([exec.name, exec.arguments])
    const last = s.recent.at(-1)
    const failed =
      last?.id === id &&
      last.error &&
      s.recent.length >= 3 &&
      s.recent.slice(-3).every((x) => x.signature === last.signature)
    if (failed || (s.stalled >= 5 && s.recent.some((x) => x.id === id))) {
      denied.add(exec)
      s.touched = s.blocked = true
      return '已阻止重复调用。请更换方法或报告目前无法解决的原因。'
    }
  })

  ctx.on('tools/post-execute', async (exec, result, next) => {
    const s = states.get(exec.agent)
    const decision = await next()
    if (!s || denied.has(exec)) return decision
    // PTC wraps the real calls in run_code; count its result only for standalone code.
    if (!exec.parent && exec.name === 'run_code' && s.nested === exec.callId) return decision
    s.touched = true
    if (!result.isError && waits.test(exec.name)) {
      s.progress = true
      s.recent.length = 0
      return decision
    }
    const id = key([exec.name, exec.arguments])
    const output = key([!!result.isError, result.content])
    const signature = id + output,
      r = s.recent
    if (!result.isError && !r.some((x) => x.signature === signature)) s.progress = true
    if (r.at(-1)?.signature === signature) s.hint = '相同工具、参数和结果已连续出现两次，请改用其他方法。'
    else if (r.at(-2)?.signature === signature && r.at(-3)?.signature === r.at(-1)?.signature)
      s.hint = '检测到交替重复的 A/B 调用，停止这两条路径，换方法或收尾。'
    r.push({ id, signature, error: result.isError })
    if (r.length > 8) r.shift()
    return decision
  })
}
