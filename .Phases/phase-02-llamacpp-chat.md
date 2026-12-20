# Phase 2 — llama.cpp and Chat

Read `VIBE.md`, `.Phases/00-contracts.md`, and `ARCHITECTURE.md`. Follow the workflow in contracts §10. Inspect the existing implementation before changing anything.

## Goal

Validate a server-owned generation lifecycle and SSE observation against a real OpenAI-compatible llama.cpp server (`llama-server`). Nothing is persisted in this phase.

## In scope

### Provider
- A minimal provider interface covering exactly what generation needs: list models, stream a chat completion, cancel.
- Config: `LLAMA_BASE_URL`, optional `LLAMA_API_KEY`, `PROVIDER_TIMEOUT_MS`, `DEFAULT_CONTEXT_TOKENS`, `MAX_OUTPUT_TOKENS`.
- Server-side proxy only. Credentials and raw provider payloads never reach the browser (INV-04). Provider errors are normalized to `PROVIDER_UNAVAILABLE` / `PROVIDER_ERROR` / `PROVIDER_TIMEOUT` without upstream bodies.
- A model is required for every generation and is validated against the discovered list (`MODEL_NOT_FOUND`).

### Provider probe — verify, do not assume
Create `scripts/probe-provider.ts`, gated on `LLAMA_BASE_URL`. It records what the live server actually does:
- the `/v1/models` response shape and model id format;
- streaming chunk shape, finish reasons, and whether a final usage/timings chunk appears;
- whether and how `reasoning_content` appears (llama.cpp only emits it with certain `--reasoning-format` settings and models);
- context length discovery (e.g. `/props` `n_ctx`, per-model in router mode), and whether a tokenize endpoint exists;
- auth behavior with and without `LLAMA_API_KEY`;
- error responses for unknown models and oversized prompts;
- multi-model/router behavior, if present.

Write the findings to `docs/provider-notes.md`. Anything not observed live is marked **UNVERIFIED** rather than guessed. If no live endpoint is reachable, say so in the phase report.

### Generations (in memory)
- `POST /api/generations` `{ model, messages }` → `202 { generationId, assistantMessageId }`. Both ids are minted here. (In this phase the client supplies the message list. From Phase 3, the server assembles history from storage.)
- `GET /api/generations/:id/stream` → SSE (contracts §5: headers, no compression, heartbeats, event ids).
- `GET /api/generations/:id` → current snapshot (state, content so far, reasoning so far, terminal status).
- `POST /api/generations/:id/cancel`.
- State machine: `pending → streaming → (completed | cancelled | failed | timed_out)`. Exactly one terminal state (INV-05). The transition is a single guarded function; late provider chunks after a terminal state are dropped.
- `reasoning_content` is kept separate from content in state, events, and UI.
- An SSE disconnect never cancels a generation (INV-06). Reconnecting receives the current snapshot, then live events. Replay is not required yet.
- Bounded cleanup: terminal generations are evicted after a TTL, and the number of retained generations is capped.

### Minimal UI
Model selector, composer, streaming output with a separate reasoning area, cancel button, and terminal status display.

## Required tests
Use a deterministic mock provider (an in-process HTTP server that speaks the observed streaming format). Cover: model discovery; successful generation; missing/unknown model; invalid provider response; provider failure; timeout; cancellation; exactly one terminal state under a cancel/complete race; reasoning separation; SSE observation; disconnect while generation continues; reconnect + snapshot; cleanup/eviction; no credential or upstream body in any response.

`verify` is extended to run a generation against the mock provider over real HTTP/SSE.

## Out of scope
Persistence, conversations, users, auth, multiple providers, replay beyond the snapshot, admin.

## Acceptance
- The browser can start a generation and watch it stream. Reloading the page doesn't stop it, and the result can be re-observed.
- `docs/provider-notes.md` exists, with every item either verified or marked UNVERIFIED.
- All gates pass. `ARCHITECTURE.md` is updated (generation state machine, SSE conventions, INV-04 to INV-06).

Commit: `feat(phase-2): llama.cpp provider, server-owned generations, SSE observation`
Tag: `phase-2`

Deliver the phase report and **STOP**.
