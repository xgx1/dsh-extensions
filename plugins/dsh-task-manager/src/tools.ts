/**
 * dsh-task-manager — model-facing task tools, driven by the Rust core.
 *
 * The 14 definitions (name/description/parameters/output schema) come from the
 * core at mount time, so the model sees exactly what the Rust dispatcher
 * validates. Executing a tool is one `tool.call` round trip; the core decides
 * identity checks, final-review clamping and delivery.
 *
 * ADR-0004: this module is the ONLY place that registers task tools, and it is
 * mounted by the `dsh-task-manager/tools` preset row — never by the host bundle.
 */
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { CoreCaller } from './core.ts'

/** Tool execution context slice: the calling agent's session id. */
export interface ToolExec {
  agent?: { id: string };
}

/** Structural slice of the host tools registry this module registers into. */
export interface ToolsRegistrar {
  register(definition: unknown): () => void;
}

/** One tool definition served by the core. */
interface ToolSpec {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  outputSchema: Record<string, unknown>;
  role: 'management' | 'exec';
}

/** One executed call: validated canonical data + the model-facing text. */
interface ToolOutput {
  data: Record<string, unknown>;
  text: string;
}

/** Management tools a captain/execution session must never hold (ADR-0003). */
export const MANAGEMENT_TOOL_NAMES = [
  'task_assign',
  'task_create',
  'task_set_status',
  'task_list',
  'task_nudge',
  'task_console_state',
  'task_dispatch_project',
  'task_project_sources',
  'task_question',
  'task_next_step',
  'task_start_execution',
] as const;

/** The per-child toolFilter expressing the captain face (denies every management tool). */
export const CAPTAIN_TOOL_FILTER = Object.freeze({
  deny: Object.freeze([...MANAGEMENT_TOOL_NAMES]),
});

/**
 * Register the 14 task tools into the caller-scoped tools registry.
 * @param registrar - the session's tools registry (`ctx.tools`).
 * @param core - the host service or a private client; one `call` round trip each.
 * @param effect - cordis effect scope for the disposers.
 * @returns when every definition is registered.
 */
/** Ensure top-level output.schema declares the required model-facing `text` string. */
function withTextOutputSchema(schema: Record<string, unknown>): Record<string, unknown> {
  const props = (schema['properties'] ?? {}) as Record<string, unknown>;
  if (Object.hasOwn(props, 'text')) return schema;
  return {
    ...schema,
    properties: {
      ...props,
      text: { type: 'string', required: true },
    },
  };
}

export async function registerTaskTools(
  registrar: ToolsRegistrar,
  core: CoreCaller,
  effect: (factory: () => () => void, label?: string) => void,
): Promise<void> {
  const specs = await core.call<ToolSpec[]>('tool.specs', {});
  for (const spec of specs) {
    const definition = defineTool({
      name: spec.name,
      description: spec.description,
      parameters: spec.parameters as never,
      output: {
        schema: withTextOutputSchema(spec.outputSchema) as never,
        render: (_args: unknown, value: unknown) => [{ type: 'text' as const, text: (value as { text: string }).text }],
      },
      execute: async (args: unknown, exec: unknown): Promise<Record<string, unknown>> => {
        const caller = (exec as ToolExec | undefined)?.agent?.id;
        const out = await core.call<ToolOutput>('tool.call', {
          name: spec.name,
          args: args ?? {},
          ...(caller === undefined ? {} : { callerSessionId: caller }),
        });
        return { ...out.data, text: out.text };
      },
    } as never);
    effect(() => registrar.register(definition), `task-manager: ${spec.name} tool`);
  }
}
