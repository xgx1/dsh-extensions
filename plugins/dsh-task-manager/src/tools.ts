/**
 * dsh-task-manager — model-facing task tools, driven by the Rust core.
 *
 * Definitions and role filtering (`global` | `project` | `exec` | `general`)
 * come from the Rust core at mount time via `tool.specs`; executing a tool is
 * one `tool.call` round trip with `callerSessionId` and `role`.
 */
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { CoreCaller } from './core.ts'

export type ToolRole = 'global' | 'project' | 'exec' | 'general'

/** Tool execution context slice: the calling agent session id. */
export interface ToolExec {
  agent?: { id: string }
  signal?: AbortSignal
}

/** Structural slice of the host tools registry this module registers into. */
export interface ToolsRegistrar {
  register(definition: unknown): () => void
}

/** One tool definition served by the core. */
export interface ToolSpec {
  name: string
  description: string
  parameters: Record<string, unknown>
  outputSchema: Record<string, unknown>
}

interface ToolOutput {
  data: Record<string, unknown>
}

/** Adapt standard JSON Schema (from Rust) or DSH Author Schema into DSH ValueSchemaSpec. */
export function toAuthorValueSchema(raw: unknown): Record<string, unknown> {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return { type: 'json' }
  const obj = raw as Record<string, unknown>
  if (Array.isArray(obj['oneOf'])) {
    return { ...obj, oneOf: obj['oneOf'].map((branch) => toAuthorValueSchema(branch)) }
  }
  if (obj['type'] === 'array') {
    const out: Record<string, unknown> = { ...obj }
    if (obj['items'] !== undefined) out['items'] = toAuthorValueSchema(obj['items'])
    return out
  }
  if (obj['type'] === 'object') {
    const req = new Set(Array.isArray(obj['required']) ? obj['required'].filter((x): x is string => typeof x === 'string') : [])
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(obj)) {
      if (k === 'required' || k === 'properties') continue
      out[k] = v
    }
    if (typeof out['additionalProperties'] !== 'boolean') out['additionalProperties'] = true
    if (obj['properties'] !== null && typeof obj['properties'] === 'object' && !Array.isArray(obj['properties'])) {
      const props: Record<string, unknown> = {}
      for (const [k, v] of Object.entries(obj['properties'] as Record<string, unknown>)) {
        const converted = toAuthorValueSchema(v)
        if (req.has(k)) converted['required'] = true
        props[k] = converted
      }
      out['properties'] = props
    }
    return out
  }
  return { ...obj }
}

/** Adapt standard JSON Schema object or existing DSH parameter map into DSH ParameterSchemaSpec. */
export function toAuthorParamMap(raw: Record<string, unknown>): Record<string, unknown> {
  if (raw['type'] === 'object' && raw['properties'] !== null && typeof raw['properties'] === 'object' && !Array.isArray(raw['properties'])) {
    const req = new Set(Array.isArray(raw['required']) ? raw['required'].filter((x): x is string => typeof x === 'string') : [])
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(raw['properties'] as Record<string, unknown>)) {
      const converted = toAuthorValueSchema(v)
      if (req.has(k)) converted['required'] = true
      out[k] = converted
    }
    return out
  }
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(raw)) {
    out[k] = toAuthorValueSchema(v)
  }
  return out
}

/** Register the role-filtered task tools into the session tools registry and return their names. */
export async function registerTaskTools(
  registrar: ToolsRegistrar,
  core: CoreCaller,
  effect: (factory: () => () => void, label?: string) => void,
  role?: ToolRole,
): Promise<string[]> {
  const specs = await core.call<ToolSpec[]>('tool.specs', role === undefined ? {} : { role })
  const registered: string[] = []
  for (const spec of specs) {
    const definition = defineTool({
      name: spec.name,
      description: spec.description,
      parameters: toAuthorParamMap(spec.parameters) as never,
      output: {
        schema: toAuthorValueSchema(spec.outputSchema) as never,
        render: (_args: unknown, value: unknown) => [
          { type: 'text' as const, text: String((value as { text?: unknown } | undefined)?.text ?? '') },
        ],
      },
      execute: async (args: unknown, exec: unknown): Promise<Record<string, unknown>> => {
        const caller = (exec as ToolExec | undefined)?.agent?.id
        const out = await core.call<ToolOutput>('tool.call', {
          name: spec.name,
          args: args ?? {},
          ...(caller === undefined ? {} : { callerSessionId: caller }),
          ...(role === undefined ? {} : { role }),
        })
        if (spec.name !== 'task_question' || (out.data.question as { blocking?: boolean })?.blocking !== true) return out.data
        // Each RPC is bounded; the human wait is not. The shared DB also receives replies from other hosts.
        const { taskId, questionId } = out.data
        const signal = (exec as ToolExec | undefined)?.signal
        for (;;) {
          await new Promise(resolve => setTimeout(resolve, 1000))
          signal?.throwIfAborted()
          const reply = await core.call<Record<string, unknown> | null>('task.question_answer', { taskId, questionId })
          if (reply) return { taskId, questionId, ...reply }
        }
      },
    } as never)
    effect(() => registrar.register(definition), `task-manager: ${spec.name} tool`)
    registered.push(spec.name)
  }
  return registered
}
