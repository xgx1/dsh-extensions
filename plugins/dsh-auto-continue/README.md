# dsh-auto-continue

Host-side DSH plugin: when a root session's turn ends at the output-token ceiling (`turn/end` with `reason.kind === 'max-tokens'`), automatically enqueues a follow-up user message via `agent.followup` so the model continues writing.

## Behavior

- Listens to `session/event`, `agent/status`, and `session/disposed` inside a single `ctx.effect` (deferring follow-up delivery to `agent/status` -> `'idle'` while the agent is still in its running phase, avoiding reentrant `session.append` and skipping continuation if another turn starts first).
- Ignores non-root sessions (`session.header.origin !== undefined`, including `'subagent'` and `'side'`).
- Tracks consecutive `max-tokens` continuations per session and stops at `maxContinues` to prevent runaway loops.
- Resets a session's consecutive counter on any non-`max-tokens` `turn/end` (`completed`, `aborted`, `error`, etc.), removes it on `session/disposed`, and clears all state on plugin disposal.
- No browser/DOM client half.

## Configuration

```yaml
- id: auto-continue
  name: 'dsh-auto-continue'
  config:
    enabled: true        # boolean, default true
    maxContinues: 5      # integer 0..50, default 5
    prompt: 'Continue'   # non-empty string, default 'Continue'
```

Invalid or unknown configuration keys throw at load time.

## Development & Verification

```bash
nub install --prefer-offline
nub run typecheck && nub run build && nub run test
```
