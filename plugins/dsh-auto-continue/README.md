# dsh-auto-continue

Host-side DSH plugin backed by a Rust stdio core (`rust/`): when a root session's turn ends at the output-token ceiling (`turn/end` with `reason.kind === 'max-tokens'`), automatically enqueues a follow-up user message via `agent.followup` so the model continues writing.

## Architecture

- **Rust core (`rust/`, binary `dsh-auto-continue-core`)**: owns 100% of configuration validation (`resolve_config`) and the per-session continuation state machine (`AutoContinueEngine`: `configure`, `on_turn_start`, `on_turn_end`, `on_agent_status`, `on_followup_failed`, `on_session_disposed`, `reset`, `close`) over a bounded (1 MiB) NDJSON stdio protocol.
- **TypeScript boundary (`src/core.ts`, `src/index.ts`)**: thin DSH Cordis integration and hardened stdio NDJSON client (`AutoContinueCoreClient`). Wires `session/event`, `agent/status`, and `session/disposed` to Rust and executes `agent.followup` when Rust returns `action: "followup"`.
- No browser/DOM client half.

## Behavior

- Defers follow-up delivery to `agent/status` -> `'idle'` while the agent is still `'running'` (avoiding reentrant `session.append`, holding `agent.runMaintenance` across the short stdio round-trip so `agent.whenIdle()` follows continuations seamlessly, and skipping continuation if `turn/start` preempts first).
- Ignores non-root sessions (`session.header.origin !== undefined`, including `'subagent'` and `'side'`).
- Tracks consecutive `max-tokens` continuations per session and stops at `maxContinues` to prevent runaway loops.
- Resets a session's consecutive counter on any non-`max-tokens` `turn/end` (`completed`, `aborted`, `error`, etc.), removes it on `session/disposed`, rolls back on `agent.followup` failure, and closes the Rust sidecar on plugin disposal.

## Configuration

```yaml
- id: auto-continue
  name: 'dsh-auto-continue'
  config:
    enabled: true        # boolean, default true
    maxContinues: 5      # integer 0..50, default 5
    prompt: 'Continue'   # non-empty string, default 'Continue'
```

Invalid or unknown configuration keys are rejected by the Rust core and throw at load time.

## Development & Verification

```bash
nub install --prefer-offline
nub run rust:test && nub run rust:clippy
nub run build && nub run typecheck && nub run test
```
