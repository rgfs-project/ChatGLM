# 00 — Shared Contracts

This file is the authoritative specification that every phase prompt refers to. It describes the **end state** of the system. Each phase implements only the parts it names; do not scaffold later-phase parts early.

Precedence: if this file, `VIBE.md`, and a phase prompt disagree, **stop and report the conflict**. Do not resolve it silently.

Guiding principle: **the workspace belongs to the user; the model/provider is replaceable; Markdown is canonical; generation is server-owned; the browser is not trusted; `data/` is the persistent boundary.**

---

## 1. Storage layout

All persistent state lives under `DATA_DIR` (default `./data`). Everything a user owns lives in one directory named by that user's UUID.

```text
data/
├── .gitkeep
├── <user-uuid>/                         # one directory per user (introduced Phase 3)
│   ├── user.json                        # account record (Phase 4)
│   ├── chats/
│   │   └── <conversation-uuid>.md       # CANONICAL conversation (Phase 3)
│   ├── attachments/
│   │   └── <attachment-uuid>/           # (Phase 11)
│   │       ├── blob                     # raw bytes, never executed or served inline as HTML
│   │       └── meta.json                # canonical attachment metadata
│   └── index/                           # DERIVED, deletable, rebuildable
│       └── chats.json                   # conversation index (Phase 3)
└── _system/                             # process-owned state; never a valid user id
    ├── users.index.json                 # DERIVED username → user-uuid map (Phase 4)
    ├── sessions/<sha256-of-token>.json  # server-side sessions (Phase 4)
    ├── generations/<generation-uuid>.json  # disposable generation state (Phase 6)
    ├── providers.json                   # provider configuration incl. secrets (Phase 5)
    ├── settings.json                    # admin settings (Phase 9)
    └── audit/<yyyy-mm>.jsonl            # append-only admin audit log (Phase 9)
```

Rules:

- **Top-level entries** under `data/` are either a canonical lowercase UUID (a user directory), `_system`, or `.gitkeep`. Anything else is ignored and logged at startup; it is never deleted.
- **Path construction is centralized** in one module. It accepts only validated values (canonical lowercase UUIDs, known filenames). No request-controlled string is ever concatenated into a path. Every resolved path is asserted to remain inside `DATA_DIR` before any filesystem call.
- **The user-directory segment always comes from server-side identity**: `LOCAL_USER_ID` in Phase 3, the authenticated session from Phase 4 onward. Never from headers, query, body, or route params.
- **Canonical vs derived**: `chats/*.md`, `attachments/*/meta.json` + `blob`, `user.json`, `providers.json`, `settings.json`, and `audit/` are canonical. `index/`, `users.index.json` are derived and must be rebuildable from canonical data. `sessions/` and `generations/` are disposable state: losing them logs users out and fails in-flight generations but never loses conversation data.
- **Deleting `data/<user-uuid>/` removes that user's account and all of their content.** Sessions for a missing user are rejected on next use; derived indexes rebuild.
- **Permissions** (POSIX): directories `0700`, files `0600`. `providers.json` contains secrets at rest; this is documented, and backups must be treated as secret.

## 2. Durable writes and locking

- **Atomic write**: write `.<name>.<random>.tmp` in the same directory → `fsync` file → `rename` over target → `fsync` parent directory where supported. Windows: document that directory fsync is unavailable and rename-over-existing semantics differ.
- **Startup cleanup**: remove `*.tmp` files matching the temp naming pattern that are older than the process start. Never remove anything else.
- **Locks** (in-process, keyed): one lock per conversation (`<user>/<conversation>`), one per attachment, one for the user registry (registration/username changes), and a process-wide queue for each derived index. Every canonical mutation, including deletion, holds the relevant lock.
- **Single process only.** Multi-process or multi-host deployment is unsupported and documented as such.

## 3. Conversation Markdown — `formatVersion: 1`

This format is frozen once Phase 3 ships. Every field that any later phase needs is defined **now**, so that later phases never require a version bump.

### 3.1 File shape

Ids are abbreviated with `…` below; real files contain full UUIDs.

```text
---
formatVersion: 1
title: "Trip planning"
createdAt: "2026-09-11T17:03:12.000Z"
updatedAt: "2026-09-11T17:05:40.512Z"
---

<!-- cc:system id=6f1c… -->
You are a concise assistant.

<!-- cc:user id=0b7e… attachments="a1f2…,c93d…" -->
What's in these photos?

<!-- cc:reasoning id=9d44… -->
The user attached two images…

<!-- cc:assistant id=9d44… status=complete provider="local" model="qwen3-8b-q4_k_m" -->
The first photo shows…
```

### 3.2 Encoding and line endings

- UTF-8. A leading BOM is accepted and dropped. The serializer never emits a BOM.
- The parser accepts LF and CRLF (and mixed), normalizing CRLF → LF. A lone CR is content. The serializer emits LF only.

### 3.3 Front matter

- Delimited by lines that are exactly `---`. It must be the first thing in the file.
- Parsed with a YAML 1.2 **core-schema** parser, then validated explicitly.
- Exactly four keys, in exactly this order: `formatVersion`, `title`, `createdAt`, `updatedAt`. Missing, extra, duplicate, or reordered keys → malformed.
- `formatVersion` must be the integer `1`. Any other value → malformed. There is no implicit migration.
- `title`: string, 1–200 characters, no line breaks. The serializer emits it as a double-quoted, JSON-escaped string.
- `createdAt` / `updatedAt`: strings in `YYYY-MM-DDTHH:mm:ss.sssZ` (UTC). The serializer emits them quoted.
- `createdAt` is immutable after creation. `updatedAt` is owned by storage and set on every canonical mutation. Client-supplied values are ignored.
- **Title origin**: new conversations are titled `"New conversation"`. After the first completed assistant reply, the title becomes the first user message truncated to 60 characters at a word boundary. Rename through the API sets it explicitly and disables auto-titling for that conversation. (No LLM-generated titles in v1.)

### 3.4 Delimiter grammar

A **delimiter-like line** is any line matching `^[ \t]*<!--[ \t]*cc:`. Every such line must match the full grammar below; otherwise the whole conversation is malformed.

```text
delimiter := WS* "<!--" WS* "cc:" TYPE ( WS+ ATTR )* WS* "-->" WS*
TYPE      := "system" | "user" | "reasoning" | "assistant"
ATTR      := KEY "=" VALUE
KEY       := "id" | "status" | "provider" | "model" | "attachments"
VALUE     := BARE | QUOTED
BARE      := [A-Za-z0-9._-]+
QUOTED    := a JSON string literal (double quotes, JSON escapes)
WS        := " " | "\t"
```

Attribute rules. Anything else (unknown key, duplicate key, key not allowed for the type, invalid value) → malformed.

| Type | `id` | `status` | `provider` | `model` | `attachments` |
|---|---|---|---|---|---|
| `system` | required | — | — | — | — |
| `user` | required | — | — | — | optional |
| `reasoning` | required (= the assistant id it belongs to) | — | — | — | — |
| `assistant` | required | required | optional | optional | — |

- `id`: canonical lowercase UUID, unique within the file (a `reasoning` block shares its assistant's id).
- `status`: `complete` | `cancelled` | `failed` | `timed_out` | `interrupted`.
- `provider`, `model`: opaque strings. Always emitted `QUOTED`.
- `attachments`: `QUOTED`, a comma-separated list of 1–10 canonical UUIDs, no spaces.
- A `reasoning` block must be **immediately** followed by the `assistant` block with the same `id`. At most one reasoning block per assistant.
- The parser accepts attributes in any order. The serializer emits canonical order `id, status, provider, model, attachments`, single spaces, no leading/trailing whitespace: `<!-- cc:assistant id=… status=complete -->`.
- The serializer **must** escape `<`, `>`, and `&` in quoted values as `\u003c`, `\u003e`, `\u0026`, so a value can never contain `-->`.

### 3.5 Message bodies and escaping

- A body is every line after its delimiter up to the next delimiter or end of file.
- Leading and trailing blank lines of a body are not significant. The parser strips them, and the serializer emits `delimiter\n` + body + `\n\n` between messages, with the file ending in exactly one `\n`. All other body bytes (internal blank lines, trailing spaces, tabs) are preserved exactly.
- **Escaping.** If a content line matches `^\\*[ \t]*<!--[ \t]*cc:` (optional backslashes, then something delimiter-like), the serializer prefixes it with one `\`. When parsing, a line matching `^\\+[ \t]*<!--[ \t]*cc:` has exactly one leading `\` removed and is treated as content. This round-trips for any number of pre-existing backslashes.
- Text before the first delimiter (other than blank lines) → malformed.
- A file with valid front matter and no delimiters is a valid zero-message conversation.

### 3.6 Round-trip guarantee

`serialize(parse(serialize(x))) === serialize(x)` for every valid model `x`. `parse(serialize(x))` deep-equals `x`. The serializer is pure (no clock, no randomness, no I/O).

### 3.7 Malformed vs I/O failure

The parser returns a typed result: `ok` | `malformed` (with a reason and line number) | never throws for content problems. Filesystem errors (ENOENT, EACCES, EIO…) are a separate error class. Malformed files are **never** repaired, normalized, truncated, rewritten, or deleted by the application. They stay listed (from the index, with `malformed: true`) and loading one returns `CONVERSATION_MALFORMED`. Mutating one also returns `CONVERSATION_MALFORMED`. Deleting one is allowed.

## 4. Conversation and generation rules

- **One active generation per conversation.** Starting a generation while one is non-terminal returns `409 GENERATION_IN_PROGRESS`, and the new user message is not persisted.
- The **user message is persisted before** `POST /api/generations` returns `202`.
- The **assistant message (and its reasoning block, if any) is written exactly once**, when the generation reaches a terminal state, with the matching `status`. A `failed` generation with no output writes an assistant block with an empty body and `status=failed`.
- **Prompt assembly** (server-side, from canonical storage only; the client sends only the new user message):
  1. All `system` messages, in file order.
  2. `user` and `assistant` bodies in order. Reasoning blocks are **never** sent back to the model. Assistant messages with an empty body are skipped.
  3. Attachments (Phase 11) are expanded per §7.
  4. **Context budget** = the model's context length (from the provider if discoverable, verified in the Phase 2 probe; otherwise `DEFAULT_CONTEXT_TOKENS`) minus the reserved output tokens. Token counts use the provider's tokenize endpoint when available, otherwise a documented conservative estimate (≥ 1 token per 3 bytes).
  5. If the budget is exceeded, drop the oldest non-system messages, whole messages only, until it fits. The newest user message is never dropped. If system messages + the newest user message alone exceed the budget → `422 CONTEXT_TOO_LARGE` before calling the provider.
- Conversations are provider/model independent. `provider`/`model` on an assistant block is informational only.

## 5. API conventions

- JSON only (except SSE and attachment upload/download). Every route has a strict request schema (Zod or equivalent) that **rejects unknown fields**. Every response is built from an explicit DTO; internal records are never spread into responses. This applies from Phase 1 onward.
- **Error contract**:

  ```json
  { "error": { "code": "NOT_FOUND", "message": "Human-readable, safe", "details": {} } }
  ```

  `details` is optional and never contains stack traces, paths, upstream bodies, or secrets.
- **Error codes** (target set; each phase adds only the codes it uses):

  | Code | HTTP | Introduced |
  |---|---|---|
  | `VALIDATION` | 400 | 1 |
  | `NOT_FOUND` | 404 | 1 |
  | `PAYLOAD_TOO_LARGE` | 413 | 1 |
  | `INTERNAL` | 500 | 1 |
  | `PROVIDER_UNAVAILABLE` | 502 | 2 |
  | `PROVIDER_ERROR` | 502 | 2 |
  | `PROVIDER_TIMEOUT` | 504 | 2 |
  | `MODEL_NOT_FOUND` | 400 | 2 |
  | `GENERATION_NOT_FOUND` | 404 | 2 |
  | `CONVERSATION_MALFORMED` | 422 | 3 |
  | `GENERATION_IN_PROGRESS` | 409 | 3 |
  | `CONTEXT_TOO_LARGE` | 422 | 3 |
  | `UNAUTHENTICATED` | 401 | 4 |
  | `FORBIDDEN` | 403 | 4 |
  | `CSRF_INVALID` | 403 | 4 |
  | `CONFLICT` | 409 | 4 |
  | `REGISTRATION_CLOSED` | 403 | 4 |
  | `PROVIDER_NOT_FOUND` | 400 | 5 |
  | `ENDPOINT_NOT_ALLOWED` | 400 | 5 |
  | `LAST_ADMIN` | 409 | 9 |
  | `UNSUPPORTED_MEDIA_TYPE` | 415 | 11 |
  | `QUOTA_EXCEEDED` | 413 | 11 |
  | `MODEL_CAPABILITY_UNSUPPORTED` | 422 | 11 |
  | `RATE_LIMITED` | 429 | 12 |

- **Cross-user access** to any resource returns `404 NOT_FOUND`, never `403`, so ownership is not revealed.
- **CSRF** (Phase 4+): synchronizer token bound to the session, returned by `GET /api/auth/session`, required as `X-CSRF-Token` on every non-GET/HEAD/OPTIONS request. Login and registration (no session yet) require a same-origin `Origin` header or `Sec-Fetch-Site: same-origin`. SSE endpoints are GET and read-only.
- **SSE**: `Content-Type: text/event-stream`, `Cache-Control: no-cache`, `X-Accel-Buffering: no`. Never compressed. A heartbeat comment (`: ping`) at least every 15 s. Every event has a monotonically increasing `id`.

## 6. Identity, accounts, sessions

- User ids are UUIDs minted server-side. Usernames: 3–32 chars, `[a-z0-9_.-]`, case-insensitive unique (enforced under the registry lock).
- `user.json`: `{ id, username, role: "user"|"admin", status: "active"|"disabled", passwordHash, createdAt, updatedAt }`. `passwordHash` never leaves the storage layer.
- Password hashing: Argon2id via a maintained library. No custom crypto.
- **Registration**: `REGISTRATION_MODE=closed|open`, default `closed`. The **first admin** is created with `npm run user:create -- --username <name> --admin`, which reads the password from an interactive prompt or stdin, **never argv**.
- **Phase 3 data**: `user:create --adopt-local-data` gives the new user `LOCAL_USER_ID` as its id, so the existing `data/<LOCAL_USER_ID>/` becomes theirs with no file moves. Without that flag, existing local data is left untouched and unowned. Nothing is ever adopted automatically on login.
- Sessions: random 256-bit token in an `HttpOnly`, `SameSite=Lax` cookie (`Secure` in production). Only the SHA-256 of the token is stored (`_system/sessions/<hash>.json`). Absolute and idle expiry are configurable. The token rotates on login and on any privilege change. All of a user's sessions are revoked when they are disabled, demoted, have their password changed, or are deleted.

## 7. Attachments (Phase 11)

- `meta.json`: `{ id, ownerId, conversationId|null, messageId|null, filename, mediaType, kind: "image"|"text", size, sha256, createdAt }`. The original filename is display metadata only and is never used in a path.
- Lifecycle: upload → **pending** (`messageId: null`) → **linked** when a user message referencing it is persisted. Pending attachments older than `ATTACHMENT_PENDING_TTL` are garbage-collected. Linked attachments are deleted after their conversation's Markdown is deleted (Markdown first; an orphan is safe and GC-able, a dangling reference is not).
- A message referencing a missing attachment is **not** malformed. The UI shows a "missing attachment" placeholder and prompt assembly skips it with a logged warning.
- Prompt expansion: `text` attachments are inlined as fenced blocks labeled with the filename and count against the context budget. `image` attachments are sent as image content parts **only** if the selected model has the `vision` capability; otherwise the request fails with `MODEL_CAPABILITY_UNSUPPORTED` before generation starts.

## 8. Invariant register

Each invariant must be enforced in code and covered by at least one test that fails when it is broken. `ARCHITECTURE.md` keeps a table mapping every invariant id → phase introduced → enforcement location → test file(s). Tests name the invariant id in their title (e.g. `it("INV-07: assistant message written exactly once", …)`).

| ID | Invariant | Phase |
|---|---|---|
| INV-01 | Every API error uses the canonical error contract; unhandled errors become `INTERNAL` with no internals exposed | 1 |
| INV-02 | Every request body is schema-validated and unknown fields are rejected | 1 |
| INV-03 | Responses are explicit DTOs; no secrets, hashes, paths, or upstream bodies in any response | 1 |
| INV-04 | Provider credentials and raw provider payloads never reach the browser | 2 |
| INV-05 | A generation reaches exactly one terminal state | 2 |
| INV-06 | Closing an SSE connection never cancels a generation | 2 |
| INV-07 | The assistant message is written to canonical storage exactly once per generation | 3 |
| INV-08 | The user message is durable before `202` is returned | 3 |
| INV-09 | `formatVersion: 1` round-trips exactly (§3.6) | 3 |
| INV-10 | Malformed conversations are never modified by the application and never break other conversations | 3 |
| INV-11 | The index is derived: deleting it and restarting loses nothing | 3 |
| INV-12 | No filesystem path contains request-controlled input; all paths stay inside `DATA_DIR` | 3 |
| INV-13 | At most one non-terminal generation per conversation | 3 |
| INV-14 | Identity comes only from server-side state (config in Phase 3, session thereafter) | 3 |
| INV-15 | A user can never read, modify, delete, or observe another user's resources (404) | 4 |
| INV-16 | Every state-changing route requires a valid CSRF token or same-origin check | 4 |
| INV-17 | Reducing a user's privileges or disabling them revokes all their sessions | 4 |
| INV-18 | Only server-validated `(providerId, modelId)` pairs are ever sent to a provider | 5 |
| INV-19 | Every provider endpoint passes SSRF validation on every create/edit and at request time | 5 |
| INV-20 | SSE replay never silently skips events; a too-old `Last-Event-ID` triggers a full resync | 6 |
| INV-21 | After a restart, no generation remains non-terminal, and partial output is persisted once | 6 |
| INV-22 | Rendered Markdown never executes script or raw HTML | 7 |
| INV-23 | A stale response never overwrites newer client state | 8 |
| INV-24 | Admin authorization is enforced server-side on every admin route | 9 |
| INV-25 | Secrets are write-only: no API response ever contains a configured secret | 9 |
| INV-26 | There is always at least one active admin | 9 |
| INV-27 | Attachment bytes are never served as executable content; media type is sniffed, not trusted | 11 |
| INV-28 | Attachment storage paths never derive from the uploaded filename | 11 |

## 9. Engineering conventions

- Node 22, TypeScript strict, ESM. React 19 + Vite frontend; Express 5 backend. `@shared/*` alias for code shared between client and server.
- Vitest for unit/integration tests, Supertest for HTTP, Playwright for E2E (introduced in Phase 6).
- CI (GitHub Actions or equivalent) exists from Phase 1 and runs every quality gate on every push.
- No `useRef` "run once" flags to defeat React Strict Mode. No retries or sleeps to mask races in tests.
- Logs are structured, and never include secrets, tokens, cookies, passwords, or message content at default level.
- New dependencies require a one-line justification in the phase report.

## 10. How every phase is run with Vibe Code

1. Start a **fresh session** for each phase. Work on a branch named `phase-N`.
2. Start in **plan mode**: read `VIBE.md`, this file, `ARCHITECTURE.md`, and the phase prompt; inspect the repository; produce a plan. Present the plan briefly, then proceed — do not wait for approval unless the plan reveals a spec conflict.
3. **Work autonomously.** Do not stop to ask the user questions during implementation. When facing a decision not covered by the spec, pick the option most consistent with the guiding principle (§0) and the design direction (`docs/DESIGN.md`). Document the choice in the phase report under "Deviations." Default to the simpler, more conservative option when uncertain. Only stop for genuine spec conflicts (this file vs. VIBE.md vs. phase prompt disagree).
4. Implement in small commits where the phase is large. The final commit uses the message given in the phase.
5. Run every quality gate: `format:check`, `lint`, `typecheck`, `test`, `build`, `verify` (and `e2e` from Phase 6).
6. Update `ARCHITECTURE.md` (including the invariant table) and `README.md` as the phase requires.
7. Create the `phase-N` tag **only after all gates pass**. Never push. Never merge.
8. Finish with this report, then **STOP**:

```markdown
## Phase N report
- **Implemented:** …
- **Quality gates:** each gate and its result
- **Invariants added/covered:** INV-xx → test file
- **Not verified (and why):** …
- **Deviations from the prompt or contracts:** … (or "none")
- **New dependencies (with justification):** …
- **Open questions / risks for the next phase:** …
```
