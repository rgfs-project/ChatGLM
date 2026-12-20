# ChatGLM Architecture

> Updated at the end of each phase. Maps every invariant to its enforcement
> location and test coverage. The authoritative specification is
> [.Phases/00-contracts.md](.Phases/00-contracts.md).

## Status

**Current phase**: Phase 3 — Persistent Conversations (complete)
**Next phase**: Phase 4 — Auth and Multiuser

## System Overview

ChatGLM is a self-hosted, multi-user chat application with:

- **Canonical Markdown storage** — Conversations are human-readable Markdown files
- **Server-owned generation** — The server manages the LLM lifecycle, not the browser
- **Multi-provider support** — llama.cpp and OpenAI-compatible endpoints
- **Single-process deployment** — No distributed coordination; `data/` is the persistent boundary

## Repository Layout

```
src/
├── client/          # React 19 + Vite frontend (thin client)
├── server/          # Node 22 + Express 5 backend
└── shared/          # Types and contracts shared by both (@shared/*)
scripts/             # verify, CLI tools
data/                # Persistent state (gitignored except .gitkeep)
.Phases/             # Phase prompts and the authoritative contracts
docs/                # Design docs and component documentation
```

## HTTP Conventions

- JSON only (SSE and attachment bytes are the exceptions)
- Strict request validation (Zod `strictObject`); unknown fields rejected (INV-02)
- Explicit response DTOs; internal records never spread into responses (INV-03)
- Canonical error contract: `{ "error": { "code", "message", "details?" } }` (INV-01)
- Cross-user access → `404`, never `403`
- Express 5 native async error handling; no wrapper libraries

### Error middleware

Every failure lands in one error handler (`src/server/app.ts`): `AppError` → its
mapped status; body-parser 413 → `PAYLOAD_TOO_LARGE`; malformed JSON →
`VALIDATION`; anything else is logged (with internals) server-side and returned
as `INTERNAL` with no internals exposed.

## Logging

Structured JSON lines (`src/server/logger.ts`) with level control via
`LOG_LEVEL`. Fields whose names look like secrets, tokens, cookies, or
passwords are redacted before output, at every level.

## Configuration

`src/server/config.ts` validates the environment once at boot and fails fast:
`PORT`, `DATA_DIR`, `NODE_ENV`, `LOG_LEVEL`. `.env.example` documents every
variable with safe defaults.

## Storage Layout

**Status**: Phase 3.

- Canonical conversations: `data/<user-uuid>/chats/<conversation-uuid>.md`
  (`formatVersion: 1`; parser `src/server/markdown/parser.ts`, pure serializer
  `src/server/markdown/serializer.ts`).
- Derived index: `data/<user-uuid>/index/chats.json` — entries
  `{id, title, createdAt, updatedAt, messageCount, malformed}`; process-wide
  write queue; atomic replacement; rebuilt at startup when missing, unparseable,
  or dirty; manual rebuild via `npm run index:rebuild` (INV-11).
- Central path module (`src/server/storage/paths.ts`): only validated canonical
  UUIDs; every resolved path asserted inside DATA_DIR (INV-12).
- Atomic durable writes (`src/server/storage/fsutil.ts`): temp file → fsync →
  rename → dir-fsync where supported (documented Windows limitation); startup
  cleanup of stale temp files only.
- Locks (`src/server/storage/locks.ts`): per-conversation, per-attachment,
  registry, and per-user index queues; every canonical mutation holds the
  conversation lock.
- Identity: `LOCAL_USER_ID` (validated at boot) until Phase 4 (INV-14).
- Malformed conversations: never repaired or modified; listed `malformed: true`;
  GET/PATCH → `CONVERSATION_MALFORMED`; DELETE allowed (INV-10).
- Prompt assembly (`src/server/storage/prompt.ts`): server-side from canonical
  storage only; system first; reasoning never sent back; empty assistant bodies
  skipped; context budget with conservative ≥1 token/3 bytes estimate; oldest
  non-system whole-message truncation; `CONTEXT_TOO_LARGE` guard.

## Generation Lifecycle

**Status**: Phase 2 (in-memory). Phase 6 adds checkpoints, replay, and restart policy.

States: `pending → streaming → (completed | cancelled | failed | timed_out)`

- `src/server/generations/manager.ts` — `GenerationManager`. The guarded
  `finish()` is the only path to a terminal state; late provider chunks after
  a terminal state are dropped (INV-05).
- Creation validates the model against the provider's discovered list
  (`MODEL_NOT_FOUND`); failures before the 202 are normalized
  (`PROVIDER_UNAVAILABLE` / `PROVIDER_ERROR` / `PROVIDER_TIMEOUT`).
- Observers attach to a generation; an SSE disconnect only unsubscribes (INV-06).
  A reconnect receives the current snapshot, then live events.
- Bounded cleanup: terminal generations evicted after `GENERATION_RETENTION_MS`;
  at most `MAX_GENERATIONS` retained (oldest terminal evicted first).
- Provider: `src/server/providers/llamacpp.ts` — OpenAI-compatible endpoints
  `/v1/models` and `/v1/chat/completions` (SSE). Credentials and upstream
  bodies never leave the server (INV-04).

### SSE conventions (contracts §5)

`text/event-stream`, `Cache-Control: no-cache`, `X-Accel-Buffering: no`,
never compressed, `: ping` heartbeat every 15 s, per-generation monotonic
event ids. Events: `snapshot`, `delta` (`content`/`reasoning` separate),
`done` (`state`, `error?`).

## Authentication & Authorization

**Status**: N/A until Phase 4.

## Provider Architecture

**Status**: N/A until Phase 2 (single provider), Phase 5 (multi-provider).

## Security

**Status**: Basic hardening present (no `x-powered-by`, JSON body limits,
error-leak prevention). Full security pass in Phase 12.

## Invariant Register

Each invariant is enforced in code and covered by at least one test. Tests
name the invariant id in their title.

| ID | Invariant | Phase | Enforcement | Test File(s) |
|----|-----------|-------|-------------|--------------|
| INV-01 | Canonical error contract; unhandled → INTERNAL | 1 | `src/server/app.ts` error middleware | `src/server/app.test.ts` |
| INV-02 | Request schema validation; unknown fields rejected | 1 | `src/server/validation.ts` | `src/server/app.test.ts` |
| INV-03 | Explicit DTOs; no secrets in responses | 1 | `src/server/routes/health.ts` (explicit DTO) | `src/server/app.test.ts` |
| INV-04 | Provider credentials never reach browser | 2 | `src/server/providers/llamacpp.ts` (normalized errors, no upstream bodies) | `src/server/generations.test.ts` |
| INV-05 | Generation reaches exactly one terminal state | 2 | `src/server/generations/manager.ts` guarded `finish()` | `src/server/generations.test.ts` |
| INV-06 | SSE disconnect never cancels generation | 2 | `src/server/generations/routes.ts` (disconnect unsubscribes only) | `src/server/generations.test.ts` |
| INV-07 | Assistant message written exactly once | 3 | `generations/manager.ts` finish() → `appendAssistantMessage` (done emitted after the write settles) | `src/server/integration.test.ts` |
| INV-08 | User message durable before 202 | 3 | `generations/routes.ts` (durable append under the conversation lock) | `src/server/integration.test.ts` |
| INV-09 | formatVersion: 1 round-trips exactly | 3 | `markdown/parser.ts` + `markdown/serializer.ts` | `src/server/markdown/markdown.test.ts` |
| INV-10 | Malformed conversations never modified | 3 | `storage/conversations.ts` (typed malformed result; delete-only) | `src/server/storage/store.test.ts` |
| INV-11 | Index is derived: deleting it loses nothing | 3 | `storage/conversations.ts` (rebuild from canonical Markdown) | `src/server/storage/store.test.ts` |
| INV-12 | No request-controlled paths; all inside DATA_DIR | 3 | `storage/paths.ts` (validated UUIDs; containment asserts) | `src/server/storage/store.test.ts` |
| INV-13 | At most one non-terminal generation per conversation | 3 | `generations/manager.ts` (activeByConversation) + route lock | `src/server/integration.test.ts` |
| INV-14 | Identity from server-side state only | 3 | `config.ts` LOCAL_USER_ID (server-side config only) | `src/server/storage/store.test.ts` |
| INV-15 | Cross-user access → 404 | 4 | Pending | Pending |
| INV-16 | CSRF token on state-changing routes | 4 | Pending | Pending |
| INV-17 | Privilege reduction revokes sessions | 4 | Pending | Pending |
| INV-18 | Only validated (providerId, modelId) sent to provider | 5 | Pending | Pending |
| INV-19 | SSRF validation on every provider request | 5 | Pending | Pending |
| INV-20 | SSE replay never silently skips; resync on gap | 6 | Pending | Pending |
| INV-21 | Restart finalizes non-terminal generations | 6 | Pending | Pending |
| INV-22 | Rendered Markdown never executes script/HTML | 7 | Pending | Pending |
| INV-23 | Stale response never overwrites newer state | 8 | Pending | Pending |
| INV-24 | Admin auth enforced server-side | 9 | Pending | Pending |
| INV-25 | Secrets are write-only | 9 | Pending | Pending |
| INV-26 | Always at least one active admin | 9 | Pending | Pending |
| INV-27 | Attachment bytes never served as executable | 11 | Pending | Pending |
| INV-28 | Attachment paths never derive from filename | 11 | Pending | Pending |
| INV-29 | Auth endpoints are rate-limited | 4 | Pending | Pending |
| INV-30 | Focus is managed on route/overlay changes | 7 | Pending | Pending |
| INV-31 | Reduced motion fully stops non-essential animation | 6 | Pending | Pending |
| INV-32 | No one-or-two-frame flash states on load | 14 | Pending | Pending |

## Phase Reports

Phase reports are delivered at the end of each phase per contracts §10 and
stored in the git history (commit messages and tags).

**Status**: Phase 1 complete.
