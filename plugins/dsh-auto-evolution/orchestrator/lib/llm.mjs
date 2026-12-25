// 本机 auto-router（OpenAI 兼容）客户端 + 固定并发池。
// 模型输出要求 JSON；这里做容错提取（去 code fence、取平衡括号片段）。

export function extractJson(text) {
  if (typeof text !== 'string') throw new Error('model output is not text')
  let s = text.trim()
  const fence = /```(?:json)?\s*([\s\S]*?)```/i.exec(s)
  if (fence) s = fence[1].trim()
  try { return JSON.parse(s) } catch { /* fall through */ }
  const start = s.search(/[\[{]/)
  if (start < 0) throw new Error('no JSON found in model output')
  const open = s[start] === '{' ? '{' : '['
  const close = open === '{' ? '}' : ']'
  let depth = 0, inStr = false, esc = false
  let end = -1
  for (let i = start; i < s.length; i++) {
    const ch = s[i]
    if (inStr) {
      if (esc) esc = false
      else if (ch === '\\') esc = true
      else if (ch === '"') inStr = false
      continue
    }
    if (ch === '"') { inStr = true; continue }
    if (ch === open) depth += 1
    else if (ch === close) { depth -= 1; if (depth === 0) { end = i; break } }
  }
  if (end > start) {
    const cand = s.slice(start, end + 1)
    try { return JSON.parse(cand) } catch { /* fall through */ }
  }
  const last = s.lastIndexOf(close)
  if (last > start) {
    try { return JSON.parse(s.slice(start, last + 1)) } catch { /* fall through */ }
  }
  throw new Error('invalid JSON in model output')
}

export class LlmClient {
  constructor({ store, stats, endpoint, model, apiKey, timeoutMs = 240000, maxTokens = 6000 } = {}) {
    this.store = store
    this.stats = stats || store?.data?.stats || { llmCalls: 0, llmOk: 0, llmFailed: 0, inFlight: 0, maxInFlight: 0, promptTokens: 0, completionTokens: 0 }
    this.endpoint = String(endpoint || process.env.DSH_AUTO_EVOLUTION_ENDPOINT || 'http://127.0.0.1:10003/v1').replace(/\/+$/, '')
    this.model = model || process.env.DSH_AUTO_EVOLUTION_MODEL || 'auto-bg'
    this.apiKey = apiKey || process.env.DSH_AUTO_EVOLUTION_API_KEY || ''
    this.timeoutMs = timeoutMs
    this.maxTokens = maxTokens
  }
  _touch() { try { this.store?.touch?.() } catch { /* ignore */ } }
  async chat(messages, opts = {}) {
    const maxTokens = opts.maxTokens || this.maxTokens
    const timeoutMs = opts.timeoutMs || this.timeoutMs
    this.stats.inFlight += 1
    this.stats.llmCalls += 1
    if (this.stats.inFlight > this.stats.maxInFlight) this.stats.maxInFlight = this.stats.inFlight
    this._touch()
    try {
      let lastErr = null
      for (let attempt = 0; attempt < 2; attempt++) {
        if (opts.signal?.aborted) throw new Error('aborted')
        const timeoutSignal = AbortSignal.timeout(timeoutMs)
        const signal = opts.signal ? AbortSignal.any([opts.signal, timeoutSignal]) : timeoutSignal
        try {
          const headers = { 'Content-Type': 'application/json' }
          if (this.apiKey) headers.Authorization = 'Bearer ' + this.apiKey
          const body = { model: this.model, messages, max_tokens: maxTokens }
          if (opts.temperature !== undefined) body.temperature = opts.temperature
          const res = await fetch(this.endpoint + '/chat/completions', { method: 'POST', headers, body: JSON.stringify(body), signal })
          const text = await res.text()
          if (!res.ok) {
            lastErr = new Error('router HTTP ' + res.status + ': ' + text.slice(0, 240))
            if (attempt === 0 && (res.status === 429 || res.status >= 500)) { await sleep(1500); continue }
            throw lastErr
          }
          let data
          try { data = JSON.parse(text) } catch { throw new Error('router returned non-JSON: ' + text.slice(0, 160)) }
          const msg = data?.choices?.[0]?.message || {}
          const content = typeof msg.content === 'string' ? msg.content : ''
          const usage = data?.usage || {}
          this.stats.promptTokens += Number(usage.prompt_tokens || 0)
          this.stats.completionTokens += Number(usage.completion_tokens || 0)
          if (!content.trim()) {
            const fr = data?.choices?.[0]?.finish_reason || 'unknown'
            throw new Error('model returned empty content (finish_reason=' + fr + ', model=' + (data?.model || this.model) + ')')
          }
          this.stats.llmOk += 1
          return { content, model: data?.model || this.model, usage, raw: data }
        } catch (e) {
          if (e && (e.name === 'AbortError' || /aborted/i.test(String(e.message)))) { lastErr = new Error('llm call aborted/timeout: ' + (e.message || e)); break }
          lastErr = e
          if (attempt === 0 && /fetch failed|ECONNREFUSED|ECONNRESET|socket/i.test(String(e?.message || e))) { await sleep(1500); continue }
          break
        }
      }
      this.stats.llmFailed += 1
      throw lastErr || new Error('llm call failed')
    } catch (e) {
      if (this.stats.llmFailed === 0 || !/llm call failed$/.test(String(e?.message))) {
        // 只有在上面未计数时才补记失败（保持简单：成功才 +ok，失败计数在抛出前已 +failed）
      }
      throw e
    } finally {
      this.stats.inFlight = Math.max(0, this.stats.inFlight - 1)
      this._touch()
    }
  }
  async chatJson(messages, opts = {}) {
    const r = await this.chat(messages, opts)
    const json = extractJson(r.content)
    return { json, model: r.model, usage: r.usage, content: r.content }
  }
}

function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)) }

// 固定 concurrency 个 worker，从共享下标取任务。signal 中止后不再领取新任务。
export async function runPool({ items, concurrency, worker, signal }) {
  const results = new Array(items.length)
  let next = 0
  const runners = Array.from({ length: Math.max(1, concurrency) }, async (_, workerIndex) => {
    while (true) {
      if (signal?.aborted) return
      const i = next
      next += 1
      if (i >= items.length) return
      try { results[i] = { ok: true, value: await worker(items[i], i, workerIndex) } }
      catch (e) { results[i] = { ok: false, error: e?.message || String(e) } }
    }
  })
  await Promise.all(runners)
  return results
}
