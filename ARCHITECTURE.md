# ChatGLM Architecture

> The web client (`src/client/`) and its browser tests (`e2e/`) have been removed. Sections and invariant rows that cite them are historical.

> Updated at the end of each phase. Maps every invariant to its enforcement
> location and test coverage. The authoritative specification is
> [.Phases/00-contracts.md](.Phases/00-contracts.md).

## Status

**Current phase**: Phase 10 — Mobile (complete)
**Next phase**: Phase 11 — Uploads

Phase 10 also carried the shell layout correction: the client now matches
the reference layout — expanded labeled sidebar by default (collapse to a
56px icon rail, hide entirely), neutral white canvas with hairline seams,
and a floating white composer card with the solid blue send circle.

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
- Identity: real accounts since Phase 4 — every conversation and index lives
  under `data/<session.userId>/`; `LOCAL_USER_ID` remains only for
  `--adopt-local-data` (INV-14).
- Malformed conversations: never repaired or modified; listed `malformed: true`;
  GET/PATCH → `CONVERSATION_MALFORMED`; DELETE allowed (INV-10).
- Attachments (Phase 11, INV-28): `data/<user-uuid>/attachments/<attachment-uuid>/blob`
  + `meta.json` (written LAST — a directory without `meta.json` is an incomplete
  upload, removed at startup). Ids are server-minted; the uploaded filename is
  display metadata only and never appears in any path. Ownership is enforced by
  path scoping (cross-user → 404, INV-15).
- Prompt assembly (`src/server/storage/prompt.ts`): server-side from canonical
  storage only; system first; reasoning never sent back; empty assistant bodies
  skipped; context budget with conservative ≥1 token/3 bytes estimate; oldest
  non-system whole-message truncation; `CONTEXT_TOO_LARGE` guard. Phase 11:
  text attachments inline as filename-labeled fenced blocks (counted against
  the budget; truncation drops whole messages including attachments); images go
  as OpenAI-style content parts only when the provider has `vision` (a flat
  1024-token estimate per image); missing attachments are skipped with a
  logged warning; images on the newest message of a non-vision model fail with
  `MODEL_CAPABILITY_UNSUPPORTED` before anything is persisted.

## Generation Lifecycle

**Status**: Phase 6 — reconnectable, server-owned, checkpointed.

States: `pending → streaming → (completed | cancelled | failed | timed_out)`

- `src/server/generations/manager.ts` — the guarded `finish()` is the only
  path to a terminal state (INV-05); late provider chunks are dropped. Each
  generation carries a per-generation provider instance (Phase 5 registry).
- **Replay (INV-20)** — every SSE event has a monotonic id; an in-memory
  ring buffer keeps the last `SSE_REPLAY_EVENTS` (default 2000 — roughly
  25–75k tokens of deltas, bounded memory per generation; documented
  trade-off: older reconnects get a resync instead of replay). A reconnect
  with `Last-Event-ID` inside the window replays exactly the missing
  events; behind the window or unknown → one `resync` event with the full
  snapshot (reconciled by `assistantMessageId`); never a silent gap. The
  server guarantees correctness; the client never deduplicates. Terminal
  generations replay/resync then send `done` exactly once.
- **Checkpoints** — `_system/generations/<uuid>.json` (disposable state,
  never conversation history): owner, ids, state, content/reasoning so far,
  last event id, timestamps. Written atomically on a
  `GENERATION_CHECKPOINT_MS` cadence (default 1 s), at start, and never
  per token. Removed after the canonical write settles.
- **Restart policy (INV-21)** — in-flight generations do not survive a
  restart. At startup, BEFORE the server accepts requests, every
  non-terminal checkpoint is finalized exactly once: the partial output is
  appended with `status=interrupted` (idempotent — if the process crashed
  between the Markdown write and the checkpoint removal, the assistant
  block with that id already exists and the write is skipped). A terminal
  checkpoint left by a crash is cleaned up without writing.
- **Races** — cancel vs completion, observer attaching during the terminal
  transition, reconnect vs terminal, and a second generation for the same
  conversation (`409 GENERATION_IN_PROGRESS`, INV-13) are all decided by
  the guarded transition; tests drive them deterministically with gated
  mock streams. A generation with no observers is never abandoned: it
  runs to completion; only terminal generations are evicted after
  `GENERATION_RETENTION_MS`. A disabled user's generation is cancelled
  (`cancelAllForUser`); observers are closed on the next heartbeat.
- `GET /api/conversations/:id` includes `activeGenerationId` while a
  generation is running, so a page reload resumes observation.
- The production server also serves the built client (`dist/client`) with
  an SPA fallback (non-`/api` GETs).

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

**Status**: Phase 4.

- **Accounts** — `data/<user-uuid>/user.json` is the canonical account record
  (username, argon2id `passwordHash`, `role`, `status`, timestamps).
  `_system/users.index.json` is a derived username → id map, rebuilt at
  startup when missing or dirty. Usernames: 3–32 chars of `[a-z0-9_.-]`,
  case-insensitively unique under the registry lock. `REGISTRATION_MODE`
  (`closed` default) gates `POST /api/auth/register` → `REGISTRATION_CLOSED`.
- **CLI** — `npm run user:create -- --username <name> [--admin]
  [--adopt-local-data]` (password via stdin/interactive prompt, never argv);
  `npm run user:status -- --username <name> --status <active|disabled>` for
  lockouts until the admin UI (Phase 9).
- **Sessions** — `src/server/auth/sessions.ts`: random 256-bit tokens, only
  SHA-256 hashes at rest (`data/_system/sessions/`), one file per session;
  survive restart. Cookie `chatglm_session`: `HttpOnly`, `SameSite=Lax`,
  `Path=/`, `Secure` in production. Idle (`SESSION_IDLE_TTL`) + absolute
  (`SESSION_ABSOLUTE_TTL`) expiry; rotation on login; server-side logout;
  expired-session cleanup on access.
- **Identity** — `requireAuth` (`src/server/auth/middleware.ts`) on every
  non-public route (public: health, login, register, session status). The
  user record is reloaded on every authenticated request, so status/role
  changes apply on the very next request (INV-17). The user-directory segment
  comes only from `session.userId`; no route reads identity from the request
  (INV-14).
- **Ownership** — enforced at the service boundary: store/service functions
  take `userId` as a required argument; `GenerationManager` exposes
  `snapshotFor`/`attachFor`/`cancelFor` keyed by owner. Cross-user access →
  `404 NOT_FOUND`, never `403` (INV-15).
- **CSRF** — synchronizer token returned by login/session status, required as
  `X-CSRF-Token` on every non-GET/HEAD/OPTIONS authenticated route (INV-16);
  same-origin check (`Origin` / `Sec-Fetch-Site`) on login and register.
- **Rate limiting** (INV-29) — `src/server/auth/rateLimit.ts` fixed windows:
  login 5 / 15 min / IP + per username; register 3 / h / IP; password change
  3 / h / user. `429 RATE_LIMITED` with `Retry-After`. (Generations, uploads,
  and admin limits arrive in Phase 12.)

### Auth routes

`POST /api/auth/login` · `POST /api/auth/register` ·
`GET /api/auth/session` · `POST /api/auth/logout` ·
`POST /api/auth/password` (change own password: requires current; revokes all
other sessions).

## Provider Architecture

**Status**: Phase 5.

- **Registry** — `src/server/providers/registry.ts`. `_system/providers.json`
  is canonical and authoritative: `{ providers: [{ id, name,
  kind: "openai-compatible", baseUrl, apiKey?, timeoutMs?, capabilities?,
  contextTokens? }] }`. A missing file bootstraps one `local` provider from
  `LLAMA_BASE_URL`/`LLAMA_API_KEY` (Phase 2–4 behavior preserved) and is then
  written; an unparseable file or invalid entry is logged and skipped, never
  fatal. Editing is by hand until the admin UI (Phase 9).
- **Model discovery** — per-provider cache with `MODEL_CACHE_TTL_MS`,
  stale-while-revalidate, and single-flight refreshes. A failed refresh keeps
  the last good list marked `stale`; only a successful response replaces it.
  A provider that never succeeded lists as `unavailable` with an empty model
  list. Discovery never blocks startup or fails a request.
- **Pair validation (INV-18)** — the model key is `(providerId, modelId)`,
  ids are opaque. Every generation validates the pair against the server-side
  cache, refreshing once on a miss; the browser's pair is untrusted. Unknown
  provider → `400 PROVIDER_NOT_FOUND`; model unknown to that provider →
  `400 MODEL_NOT_FOUND`; never-succeeded provider → `502
  PROVIDER_UNAVAILABLE`.
- **SSRF (INV-19)** — `src/server/providers/ssrf.ts`. Scheme allowlist
  (http/https), no URL credentials, no fragments, optional
  `PROVIDER_HOST_ALLOWLIST`, `ALLOW_PRIVATE_PROVIDER_HOSTS` (default true:
  local llama.cpp is the primary use case). Link-local (169.254.0.0/16,
  fe80::/10), CGNAT (100.64.0.0/10, incl. Alibaba metadata), GCP IPv6
  metadata (fd00:ec2::254), `0.0.0.0`, and the metadata hostnames are ALWAYS
  blocked. DNS is resolved and every resolved address is checked at request
  time, and the connection is pinned to a checked address (defeats DNS
  rebinding). Redirects are never followed (3xx is a provider error). The
  same validation runs at config load and will run on every admin edit
  (Phase 9).
- **Capabilities** — from config only: discovery-based capability detection
  is UNVERIFIED upstream (docs/provider-notes.md), so `capabilities` in
  `providers.json` is the recorded source.
- **Context budget** — per provider `contextTokens` when configured, else
  `DEFAULT_CONTEXT_TOKENS`.
- **Routes** — `GET /api/providers` (id, name, kind, status, capabilities,
  contextTokens — never `apiKey`, never `baseUrl`); `GET /api/models`
  (groups by provider with `status`/`stale`/models). Both behind
  authentication.
- **Conversations stay provider-independent** — removing a provider from
  config never touches conversation files; old assistant blocks keep their
  `provider`/`model` attributes; new generations simply cannot select the
  removed provider. Switching provider/model mid-conversation is supported
  (each generation records its own pair).

## Client UI (Phase 7)

### Data layer (Phase 8, INV-23)

One hand-rolled request mechanism, `src/client/resource.ts`, serves the
whole client — no per-component fetch variants, no TanStack Query (the
layer is small, fully testable, and shaped exactly to this app's needs:
resource GETs with a cache; mutations stay explicit `api()` calls).

- Request ownership: every request carries a per-path generation number;
  only the newest generation writes the cache or paints. A reordered or
  late response is rejected and its superseded request is aborted.
- Deduplication: identical in-flight GETs join one request (Strict Mode
  double-mount, prefetch racing a real fetch); reference-counted, so a
  shared request dies only when its last owner leaves.
- Cold start races the session check with the model list and the
  conversation list (render-as-you-fetch); 401s from the racing requests
  are discarded, painted data is dropped when auth is lost, and the
  unauthorized funnel moves the app to the login screen exactly once.
- Session expiry mid-use keeps the open conversation id and the composer
  draft in memory; after re-login the user returns to the same
  conversation. Explicit logout clears both and the cache: the next user
  starts clean.
- The user message paints optimistically with a client-temporary id,
  reconciles to the server's `userMessageId` from the 202, and rolls
  back with the draft restored and an error shown on failure.
- `pending` flips true only after 200 ms with nothing to paint, so
  loading states never flash on fast networks (docs/RESPECTIVE.md).
- Error boundaries at the shell, sidebar, and transcript levels contain
  a crash to one region and offer a retry that remounts it.

### Rendering pipeline

Assistant Markdown renders through one shared component,
`src/client/Markdown.tsx`: `react-markdown` + `remark-gfm`, raw HTML
disabled — inline HTML is escaped and shown as text (INV-22) — with a URL
transform that strips `javascript:` and `data:` schemes and adds
`rel="noopener noreferrer"` to links. Fenced code blocks get a copy
button. The pipeline is pure: same text in, same DOM out; the transcript
never runs provider output as anything but text.

The app shell paints before the bundle: `index.html` carries a static
neutral frame (same structure as React's unknown-auth frame), and an
inline theme script applies the stored theme before first paint.

### Live generation view

While a generation streams, the transcript paints the live block from
SSE events. The block owns the reply until the durable copy arrives: the
server's `assistantMessageId` (from the generation POST and from snapshot
events on reconnect) links the two, so the persisted row stays hidden
while streaming, and the live block retires the moment the reloaded
conversation paints the durable copy — text is never duplicated and the
handover has no flash. Reconnects are the browser's job (Last-Event-ID
replay/resync, INV-20); the client never deduplicates.

Scroll is intent-driven (`src/client/scrollIntent.ts`): auto-follow only
while pinned to the bottom, one consumed programmatic-scroll event, a
jump-to-latest affordance when the user reads up, and no auto-follow
under reduced motion (INV-31).

### Focus management

`src/client/focus.ts` (FocusManager) is the single focus policy
(INV-30): conversation switches focus the transcript container, sidebar
expansion focuses the first nav row, modals trap Tab and restore focus to
their trigger on close, and generation completion never steals focus.
Overlay geometry is verified: the E2E suite asserts the model dropdown
opens fully inside the viewport at the bottom of the screen.

## Admin (Phase 9)

### Model
One admin router at `/api/admin` behind requireAuth → requireCsrf →
requireAdmin. The role is resolved from the fresh user record on every
request (INV-24); client-side hiding is cosmetic. Admins manage users
(create with initial password, role/status changes with session revocation
and generation cancellation on reduction, password reset, delete with
type-the-username confirmation), providers (add/edit/remove with full SSRF
re-validation and in-process registry reload, write-only keys INV-25,
guarded connection test), settings (registrationMode overriding the env,
default model, hidden models), and maintenance (per-user or global
conversation index rebuild).

Hidden (providerId, modelId) pairs are filtered from non-admin model
lists and rejected at generation start with MODEL_HIDDEN; admins always
see and can use everything. The admin-set default model is served on
GET /api/models for everyone.

### Audit log
`_system/audit/<yyyy-mm>.jsonl`, one JSON object per line:
actorId, actorUsername, action, targetKind, targetId, outcome
(success|failure), at. Failures record the error code only. Never
secrets, passwords, or message content. Every admin mutation writes
exactly one entry.

## Attachments (Phase 11)

**Status**: Phase 11.

- **Sniffing (INV-27)** — `src/server/attachments/sniff.ts` decides kind and
  media type from the bytes: PNG/JPEG/GIF/WebP magic bytes, or strict UTF-8
  validation for text. SVG and HTML are always rejected; a client claiming an
  image type that the bytes do not prove fails `UNSUPPORTED_MEDIA_TYPE`. The
  client `Content-Type` and extension are hints only (text flavor selection).
- **Upload** — `POST /api/attachments`, multipart, single file, CSRF-protected,
  with its own body limit (the file-size cap, one byte past it as a hard stop;
  the store enforces the real cap mid-stream — the first byte over the limit
  aborts, and nothing survives). SHA-256 is computed while streaming; the blob
  is atomically renamed into place and `meta.json` is written last. A per-user
  quota lock makes concurrent uploads account atomically (`QUOTA_EXCEEDED`).
- **Serving (INV-27)** — `GET /api/attachments/:id/content` streams the bytes
  with the sniffed `Content-Type`, `X-Content-Type-Options: nosniff`,
  `Content-Security-Policy: sandbox; default-src 'none'`, `Cache-Control:
  private`, and `Content-Disposition: inline` only for the four raster types
  (`attachment` otherwise — bytes are never served as HTML).
- **Lifecycle (contracts §7)** — upload → **pending** → **linked** when a user
  message referencing it is persisted (`attachments="uuid,uuid"` on the
  `cc:user` block; no format change). Linking happens after the durable write;
  a crash in between is healed by the startup reconciliation, which walks the
  canonical Markdown and links every referenced pending attachment. Pending
  attachments past `ATTACHMENT_PENDING_TTL` are garbage-collected. DELETE works
  only while pending; conversation delete removes Markdown first, then its
  linked attachments (an orphan is safe and GC-able, a dangling reference is
  not). A message referencing a missing attachment is **not** malformed: the
  UI shows a placeholder and prompt assembly skips it with a logged warning.
- **Limits** — env defaults (`ATTACHMENT_MAX_FILE_SIZE` 20 MB,
  `ATTACHMENT_MAX_PER_MESSAGE` 4 (≤ 10 by the format),
  `ATTACHMENT_USER_QUOTA` 100 MB, `ATTACHMENT_INLINE_TEXT` 20 KB,
  `ATTACHMENT_PENDING_TTL` 24 h) with admin overrides in `_system/settings.json`
  (`attachmentLimits`, same env-default/file-wins layering as
  `registrationMode`).

## Security (Phase 12)

**Status**: Hardened. Full review with per-area evidence in `SECURITY.md`;
every claim is backed by a test in `src/server/security.test.ts`.

- **Headers** (`src/server/security/headers.ts`): strict CSP
  (`default-src 'self'`, `script-src 'self'` — never `unsafe-inline` scripts,
  `object-src 'none'`, `frame-ancestors 'none'`), `Referrer-Policy`,
  `Permissions-Policy`, `nosniff`, `X-Frame-Options`, COOP on every response.
  Development relaxes only Vite HMR needs in a clearly separated branch.
- **Rate limiting** (INV-29 + Phase 12, per process): login (per IP + per
  username), register (per IP), password change, generation start (per user),
  uploads (per user), admin mutations (per admin) — `RATE_LIMITED` with
  `Retry-After`.
- **Resource caps**: concurrent generations per user (manager `maxPerUser`),
  SSE streams per user (100) and global (500) (`generations/sseLimiter.ts`,
  exact release on every close path), provider response size caps (model
  list 2 MB, generation content 1 MB), JSON 1 MB, multipart by the
  file-size cap, request headers 16 KB (`createServer maxHeaderSize`).
- **Upload hardening**: pixel-dimension limits (decompression bombs rejected
  before decode) in `attachments/sniff.ts` on top of the Phase 11 sniffing.
- **Backup/restore**: `scripts/backup.sh` (tar, optional `age` encryption) +
  `scripts/restore.sh`; restore round trip tested; derived state excluded
  and rebuilt (INV-11). See SECURITY.md.
- **Load testing**: `npm run test:load` (plain Node; scenarios, results, and
  breaking points documented in SECURITY.md).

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
| INV-15 | Cross-user access → 404 | 4 | `auth/middleware.ts` + userId at the service boundary; `generations/manager.ts` snapshotFor/attachFor/cancelFor | `src/server/auth.test.ts` |
| INV-16 | CSRF token on state-changing routes | 4 | `auth/middleware.ts` requireCsrf (global on mutations) + requireSameOrigin (login/register) | `src/server/auth.test.ts` |
| INV-17 | Privilege reduction revokes sessions | 4 | `auth/routes.ts` password change → `sessions.revokeAllForUser`; middleware reloads the user record per request | `src/server/auth.test.ts` |
| INV-18 | Only validated (providerId, modelId) sent to provider | 5 | `providers/registry.ts` validatePair (cache-checked, one refresh on miss) in `generations/routes.ts` | `src/server/providers.test.ts`, `src/server/integration.test.ts` |
| INV-19 | SSRF validation on every provider request | 5 | `providers/ssrf.ts` (config load + request-time DNS resolve, per-address checks, pinned connection, no redirects) | `src/server/providers.test.ts` |
| INV-20 | SSE replay never silently skips; resync on gap | 6 | `generations/manager.ts` ring buffer + `generations/routes.ts` Last-Event-ID replay/resync | `src/server/streaming.test.ts`, `e2e/streaming.spec.ts` |
| INV-21 | Restart finalizes non-terminal generations | 6 | `generations/checkpoints.ts` finalizeInterrupted (idempotent via hasAssistantMessage) in `index.ts` boot | `src/server/streaming.test.ts` |
| INV-31 | Reduced motion fully stops non-essential animation | 6 | `client/styles.css` prefers-reduced-motion block + auto-scroll guard in `App.tsx` | E2E visual check (Phase 14 formal audit) |
| INV-22 | Rendered Markdown never executes script/HTML | 7 | `client/Markdown.tsx` (react-markdown + remark-gfm, raw HTML disabled and escaped; URL transform strips `javascript:`/`data:`; links carry `noopener noreferrer`) | `src/client/markdown.test.tsx` |
| INV-23 | Stale response never overwrites newer state | 8 | `client/resource.ts` (per-path generations; superseded requests aborted and rejected) | `src/client/state-loading.test.tsx` |
| INV-24 | Admin auth enforced server-side | 9 | `auth/middleware.ts` requireAdmin (fresh user record per request) mounted before the admin router | `src/server/admin.test.ts` |
| INV-25 | Secrets are write-only | 9 | `routes/admin.ts` (apiKey replace/clear/keep, never returned), `providers/registry.ts` adminList (hasApiKey only) | `src/server/admin.test.ts` |
| INV-26 | Always at least one active admin | 9 | `routes/admin.ts` last-admin guard on demote/disable/delete (countActiveAdmins) | `src/server/admin.test.ts` |
| INV-27 | Attachment bytes never served as executable; media type sniffed, not trusted | 11 | `attachments/sniff.ts` (magic bytes / strict UTF-8; SVG+HTML rejected) + `attachments/routes.ts` serving headers (nosniff, `CSP: sandbox; default-src 'none'`, inline only for the four raster types) | `src/server/attachments/sniff.test.ts`, `src/server/attachments/routes.test.ts` |
| INV-28 | Attachment storage paths never derive from the uploaded filename | 11 | `attachments/store.ts` (server-minted uuid dirs via `storage/paths.ts` with canonical-uuid assertion; filename sanitized, display-only in `meta.json`) | `src/server/attachments/store.test.ts` |
| INV-29 | Auth endpoints are rate-limited | 4 | `auth/rateLimit.ts` fixed windows wired in `auth/routes.ts` | `src/server/auth.test.ts` |
| INV-30 | Focus is managed on route/overlay changes | 7 | `client/focus.ts` (FocusManager: focusMain/focusTranscript/focusFirstNav/trapFocus) wired in `client/App.tsx` and `client/Modal.tsx` | `src/client/focus.test.tsx`, `e2e/ui.spec.ts` |
| INV-32 | No one-or-two-frame flash states on load | 14 | Pending | Pending |
| INV-33 | The mobile sidebar is a modal drawer | 10 | `client/App.tsx` (matchMedia mirror of the 820px breakpoint; trapFocus on open, chat pane `inert`, Escape + backdrop dismissal, focus restored to the menu trigger) + responsive block in `client/styles.css` | `src/client/mobile.test.tsx`, `e2e/mobile.spec.ts` |
| INV-34 | Viewport changes never flip scroll intent | 10 | `client/scrollIntent.ts` viewportResize (pinned re-anchors to the new bottom; geometry alone never unpins) + the contentGrew guard (a scrollTop lower than the last observed one honors the user's position — auto-follow never yanks the view) | `src/client/scrollIntent.test.ts`, `e2e/mobile.spec.ts`, `e2e/ui.spec.ts` |
| INV-35 | The page never scrolls; wide content scrolls inside itself | 10 | `client/styles.css` (html/body `overflow-x: clip`, `.transcript`/`.conversation-list`/code blocks `overscroll-behavior: contain` + momentum scrolling) | `e2e/mobile.spec.ts` (no-page-scroll checks at 390/820/844/1440-class widths) |
| INV-36 | Touch targets are at least 44×44 CSS px below the breakpoint | 10 | Responsive block in `client/styles.css` (controls-only rule; checkbox/radio labels carry the hit area) | `e2e/mobile.spec.ts` (automated control-size check) |
| INV-37 | One writer at a time per user index | 10 | `server/storage/conversations.ts` (rebuildIndexIfStale/rebuildIndexForUser under the index lock; mid-rebuild ENOENT skips) + `server/storage/fsutil.ts` (Windows rename retry) — found from intermittent 500s in e2e | `src/server/storage/store.test.ts`, full e2e suite |

## Testing & Reliability (Phase 13)

### Invariant mutation audit

Every invariant in the register was mutation-checked: the enforcement was
surgically broken, the mapped test files were run, and the mutation was
recorded as *caught* when the tests failed (`.Phases/audit-inv.py`,
`.Phases/phase-13-audit.json`). **26/30 caught.** The four survivors carry
documented exceptions, none a coverage gap:

- **INV-10** — equivalent mutant: the mutation adds a duplicate
  `updatedAt` bump to `rename()`; the store already sets it (contracts line 95).
- **INV-12** — redundant layer: `relPath` returns `'..'` for every
  non-descendant target, so the `'..'`-check alone rejects all outside paths;
  the containment belt is unreachable defense-in-depth (kept).
- **INV-23** — redundant layer: the superseded-write guard is backed by the
  abort-on-supersede transport, which rejects the stale response first.
- **INV-27** — redundant layer: the magic-byte/strict-UTF-8 sniff rejects SVG
  regardless of the mime map.

Coverage added from the survivors: INV-05 (active-generation gate), INV-12
(deep traversal + containment belt probe), INV-23 (stale same-path reload
never overwrites), INV-30 (sidebar expand focuses the first nav row).

### Synthetic-done ordering (INV-07)

`finish()` marks the generation terminal synchronously while the durable
append settles asynchronously. A late SSE connect reads the snapshot +
synthetic done **after** the row persists: `GenerationRecord.doneWaiters` +
`doneOnce(ownerId, id)` resolve with the real done (null on evict),
`emitDone` releases the waiters after the ring push, and the route's terminal
fast-path awaits `Promise.race([doneOnce, 5s timer])`.

### Durable writes under Defender (INV-08, INV-37)

`atomicWrite`'s flat rename retry lost a 6×15 ms race with Defender's
first-scan hold — the temp file was left behind and the user message was lost.
The retry now grows to ~4 s (`RENAME_BACKOFF_MS`) and removes the temp file on
a definitive failure.

### Clean-checkout proof

`scripts/clean-checkout.mjs` (CI job `clean-checkout`): from a fresh clone —
`npm ci` → `.env` from `.env.example` → `build` → admin via the CLI →
server on the mock provider → register → login → conversation → streamed reply
→ reload → reply durable → `data/` wiped → restart → fresh registration,
zero conversations. Boot retries absorb Defender's first scan of fresh native
bindings.

### Flaky-test policy

Flaky tests are defects: no retries, no sleeps, no inflated timeouts. The full
e2e suite ran 10 consecutive times, all green.

## Phase Reports

Phase reports are delivered at the end of each phase per contracts §10 and
stored in the git history (commit messages and tags).

**Status**: Phases 1–9 complete.
