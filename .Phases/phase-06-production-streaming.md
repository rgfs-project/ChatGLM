# Phase 6 — Production Streaming

Read `VIBE.md`, `.Phases/00-contracts.md` (especially §4), and `ARCHITECTURE.md`. Follow the workflow in contracts §10.

## Goal

Rework the Phase 2 generation lifecycle into a production-grade, reconnectable, server-owned lifecycle with bounded replay, a defined restart policy, and Playwright-backed browser verification.

## In scope

### Generation state
- In memory, with a **checkpoint** at `_system/generations/<generation-uuid>.json`: owner, conversation, ids, state, content/reasoning so far, last event id, timestamps.
- Checkpoints are written atomically at `GENERATION_CHECKPOINT_MS` (default 1000 ms) and on every state transition. Never one write per token.
- Generation state is disposable and is never read as conversation history. Canonical Markdown stays authoritative.

### Replay
- Every SSE event has a monotonically increasing id per generation.
- An in-memory ring buffer of the last `SSE_REPLAY_EVENTS` events (default 2000; document the choice).
- `Last-Event-ID` inside the window → replay the missing events, then continue live.
- `Last-Event-ID` older than the window (or unknown) → send one `resync` event containing the full snapshot, then continue live. Never leave a silent gap (INV-20).
- For a terminal generation: replay/resync and then the terminal event, and close the stream.
- The server guarantees correct replay. The client never deduplicates to compensate for it.

### Lifecycle and races
- Cancellation, provider interruption, and timeout each map to one terminal state through the single guarded transition function.
- Abandoned cleanup: a generation with no observers is **not** abandoned; it runs to completion. Only terminal generations are evicted, after `GENERATION_RETENTION_MS`.
- Deterministic handling of: observer attaching during the terminal transition; cancel vs completion; reconnect vs terminal; a second generation request for the same conversation (`GENERATION_IN_PROGRESS`, INV-13); a disabled user's generation (it is cancelled and observers get `404`).
- The canonical write happens exactly once, including partial output on cancel/timeout/failure (INV-07).

### Restart policy
- In-flight generations do not survive a restart.
- At startup, before accepting requests: for every non-terminal checkpoint, append the partial assistant output (and reasoning) with `status=interrupted` exactly once, then mark the checkpoint terminal (INV-21).
- Idempotency: if the process crashes between the Markdown write and the checkpoint update, a startup scan must detect that an assistant block with that id already exists and skip the write.

### Client
- Reconnects with `Last-Event-ID`, handles `resync`, and reconciles by `assistantMessageId`.
- Reloading the page resumes observation of the active generation in the open conversation, discovered from the server (e.g. `GET /api/conversations/:id` includes `activeGenerationId`).
- **Reduced motion (WCAG 2.2.2)**: When `prefers-reduced-motion: reduce` is active:
  - Thinking shimmer animation → static grey text
  - Streaming cursor blink → hidden
  - Auto-scroll during streaming → disabled (user controls scroll position)
  - INV-31: Reduced motion fully stops non-essential animation

### Playwright (introduced here)
Add Playwright with a deterministic mock provider, a temporary `DATA_DIR`, and a `test:e2e` script. Add it to CI. Required E2E tests: reload mid-generation resumes the stream; network drop and reconnect resume with no duplicated or lost text; cancel from the UI.

## Required tests (unit/integration)
Replay within the window; `Last-Event-ID` too old → resync; unknown id → resync; disconnect/reconnect; cancel; provider interruption; timeout; every race listed above (driven deterministically with controllable mock streams, not sleeps); two concurrent generation requests for one conversation; exactly-once canonical write, including a crash-between-writes simulation; restart with non-terminal checkpoints → `interrupted` written once; checkpoint cadence (no per-token writes).

## Out of scope
Multi-process/distributed generation coordination.

## Acceptance
All gates, including `test:e2e`, pass. `verify` demonstrates disconnect → reconnect with `Last-Event-ID` → no duplicate canonical assistant write. `ARCHITECTURE.md` documents the replay bound, resync event, checkpoint cadence, restart policy, and INV-20/21.

Commit: `feat(phase-6): reconnectable production streaming and generation lifecycle`
Tag: `phase-6`

Deliver the phase report and **STOP**.
