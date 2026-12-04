/**
 * dsh-task-manager — model-facing task tools, driven by the Rust core.
 *
 * The 14 definitions (name/description/parameters/output schema/role) come from
 * the Rust core at mount time (including the required top-level `text` output
 * field), so the model sees exactly what the Rust dispatcher validates and
 * returns. Executing a tool is one `tool.call` round trip; the core owns
 * ADR-0003 management/exec partitioning, identity checks, final-review clamping
 * and delivery.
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

/** One executed call: canonical schema-valid data (including `text`) + rendered text. */
interface ToolOutput {
  data: Record<string, unknown>;
  text: string;
}

/**
 * Register the 14 task tools into the caller-scoped tools registry.
 * @param registrar - the session's tools registry (`ctx.tools`).
 * @param core - the host service or a private client; one `call` round trip each.
 * @param effect - cordis effect scope for the disposers.
 * @returns when every definition is registered.
 */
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
        schema: spec.outputSchema as never,
        render: (_args: unknown, value: unknown) => [{ type: 'text' as const, text: (value as { text: string }).text }],
      },
      execute: async (args: unknown, exec: unknown): Promise<Record<string, unknown>> => {
        const caller = (exec as ToolExec | undefined)?.agent?.id;
        const out = await core.call<ToolOutput>('tool.call', {
          name: spec.name,
          args: args ?? {},
          ...(caller === undefined ? {} : { callerSessionId: caller }),
        });
        return out.data;
      },
    } as never);
    effect(() => registrar.register(definition), `task-manager: ${spec.name} tool`);
  }
}
