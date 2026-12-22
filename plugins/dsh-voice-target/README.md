# dsh-voice-target

Loopback-only bridge between the DeepSeek Harness web UI and local voice-input
tools. The bundle registers two exact HTTP routes and reports the main-view
session from the browser half; no prompt content is logged or rendered.

## Routes

- `GET /plugins/dsh-voice-target/target` — return the most recent reported target, or `null`.
- `POST /plugins/dsh-voice-target/target` — browser half reports `{ sessionId, title, focused }`; `sessionId: null` clears it.
- `POST /plugins/dsh-voice-target/send` — queue `{ sessionId, requestId, text }` as a user prompt via `sessionController.prompt` with `mode: "queue"`. An explicit `sessionId` is authoritative even if the browser has since switched sessions; without it the current reported target is used.

All routes reject non-loopback peers, forwarded/proxied requests, cross-origin browser requests, wrong methods, and oversize or malformed bodies. Prompt bodies are not logged. Retries with the same `requestId` are passed through to DSH, which owns durable deduplication.

## Browser reporting

The browser half watches the current main-view session, sends on session changes, visibility/focus changes, and a 15-second heartbeat, with one report in flight at a time and a 1-second re-check after each report. A hidden page reports `focused: false`; the voice side treats reports older than 20 seconds as absent.
