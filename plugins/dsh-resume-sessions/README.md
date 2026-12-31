# dsh-resume-sessions

Host-side profile-bundle overlay: a session whose turn was still open when the
Harness stopped is cold-resumed once after the next boot and handed one
follow-up message, so the model continues the interrupted work instead of the
log simply ending with an `interrupted` closer.

Zero `deepseek-harness` source changes and zero runtime npm dependencies: all
non-DSH business logic (config validation, turn-event policy, sweep selection,
goal/writer-held classification, and SQLite `resume-sessions.db` persistence) runs in
the bundled Rust core (`rust/`, crate `dsh-resume-sessions-core`) over a
bounded line-delimited JSON stdio protocol. TypeScript (`src/index.ts` and
`src/core.ts`) keeps only the thin DSH Cordis service boundary and sidecar
process management.

## Architecture

- **Rust core (`rust/`)**:
  - `src/config.rs`: strict plain-object config validation (`enabled`, `delayMs`, `prompt`, `dbPath`), rejecting unknown keys and out-of-range values.
  - `src/policy.rs`: `interrupted_by_shutdown`, `goal_blocks_resume`, `live_agent_needs_resume`, `is_writer_held_error`, `decide_session_event`, and `partition_resumes_with_agents`.
  - `src/store.rs`: bundled `rusqlite` SQLite store keeping 100% schema compatibility with `active(session_id TEXT PRIMARY KEY) STRICT` in `<DSH_HOME>/resume-sessions.db` (WAL mode, `busy_timeout = 5s`, `PRAGMA synchronous = NORMAL`, `0700` parent dir on Unix, `PRAGMA wal_checkpoint(TRUNCATE)` on EOF/`close`).
  - `src/lib.rs` & `src/main.rs`: bounded 1 MiB NDJSON stdin reader, persistent stdio server (`dsh-resume-sessions-core <db path>`), and one-shot `--resolve-config` validator. Startup and fatal I/O errors write strictly to `stderr`.
- **TypeScript DSH boundary (`src/`)**:
  - `src/core.ts`: hardened stdio NDJSON client (`ResumeCoreClient`) with single `stdin.once('error')` per child, child-identity guards, request timeouts, `CARGO_TARGET_DIR`/`.exe` resolution, drain-before-close, and `SIGTERM` -> `SIGKILL` escalation.
  - `src/index.ts`: Cordis `apply(ctx, config)` + DSH service hooks (`session/event`, `appReady`, `loader`, `sessionPersistence`, `sessionController`, `agents`, `goals`, `workspaceRegistry`, `dshHomePath`) with strict ordered teardown (`cancel` -> `abort` -> `await started` -> `disposeEvents` -> `core.close()`).

## What it does

- `turn/start` -> track root, side, rewind and subagent sessions in
  `<DSH_HOME>/resume-sessions.db`. Neither legacy `resume.db` nor task-manager
  state is imported. Children resume via `subagents.prompt` on their original tree.
- `turn/end` -> the row leaves, except for a host stop: `aborted` with reason
  `disposed` (that is what the loop appends when the process is torn down
  mid-turn), or `parent` for interrupted subagents. A completion, a failure, and a human cancel all drop the row.
- Once the launcher reports successful startup (`appReady`, or Loader
  settlement without it), the sweep reads the set and resumes it **serially**,
  spaced by `delayMs`. Each attempt is one delivery: the resumed turn re-keeps
  its row while it runs.

## Safety boundaries

Each is a hard skip and is logged at `warn`/`info`; none of them can fail the
boot:

| Skip | Why |
| --- | --- |
| stored header absent | the session no longer exists |
| broken, cyclic or archived subagent ancestry | never prompt an orphan independently |
| archived session | the user archived the conversation |
| goal paused or blocked | a paused/blocked goal is a deliberate hold (`complete` is not: work that kept running after a finished goal is still work) |
| live agent whose turn is running | it is already working, so a second delivery would only queue behind it; row is preserved (merely being *loaded* is not a skip: a startup seed sits idle and opens no turn, so skipping it would park the conversation) |
| `session/writer-held` / `SessionAlreadyOwnedError` | another writer owns it; skipped with a warning and row is preserved |
| any thrown error in one conversation | contained per conversation |

## Configuration

```yaml
- id: resume-sessions
  name: 'dsh-resume-sessions'
  config:
    enabled: true   # false: keep tracking, resume nothing
    delayMs: 2000   # 0..60000, spacing between two resumed conversations
    # prompt: '...' # optional custom follow-up prompt text
    # dbPath: '...' # optional custom SQLite path (defaults to <DSH_HOME>/resume-sessions.db)
```

Default is **on** (`enabled: true`). Turning it off is a product decision the
deployment owns, not a bug: with `false` the plugin still tracks turn
boundaries and simply never sweeps.

## Build & Test

```bash
nub run build        # tsdown + cargo build --release
nub run rust:test    # cargo test
nub run rust:clippy  # cargo clippy --all-targets -- -D warnings
nub run typecheck    # tsc --noEmit
nub run test         # vitest run (against compiled Rust binary)
```

## Known Limits and Deferred Work

- The sweep resumes only what was mid-turn at shutdown. A session that was
  idle but had queued inbox work is not resumed; the queue lives in memory.
- The follow-up is one message per session, not a re-run of the interrupted
  tool call: the model is told the turn is closed and to re-check any
  half-finished external state.
- No UI. The resumed turn shows up as an ordinary turn in the conversation.
- `delayMs` spaces the sweep, it does not rate-limit model calls beyond that.
