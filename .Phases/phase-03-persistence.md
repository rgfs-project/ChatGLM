# Phase 3 — Persistent Conversations

Read `VIBE.md`, `.Phases/00-contracts.md` (especially §1–§4), and `ARCHITECTURE.md`. Follow the workflow in contracts §10.

This phase is large. Split it into separate commits: (a) parser/serializer, (b) durable storage and locking, (c) index, (d) generation integration + UI. The final commit carries the message below.

## Goal

Canonical Markdown conversation persistence in `data/<user-uuid>/chats/`, a rebuildable derived index, atomic durable writes, per-conversation locking, strict parsing, an explicit corruption story, and server-side prompt assembly.

## In scope

### Temporary identity
- `LOCAL_USER_ID` (default: a fixed UUID written in `.env.example`) is validated at boot as a canonical lowercase UUID. It is the only source of the user-directory segment until Phase 4 (INV-14). It is never read from headers, query, body, or params.

### Format — `formatVersion: 1` exactly as specified in contracts §3
- Implement the parser and pure serializer to spec: front matter, delimiter grammar, all four block types and every attribute (including `reasoning`, `status`, `provider`, `model`, and `attachments`, even though attachments ship in Phase 11), escaping, whitespace, CRLF/BOM, zero-message files, and the malformed-vs-I/O result types.
- Do not add, remove, or reinterpret anything in the spec. If the spec seems wrong or ambiguous, stop and report.
- Property-based round-trip tests (e.g. fast-check) covering random bodies that include delimiter-like lines, backslashes, blank lines, and CRLF.

### Storage (contracts §1–§2)
- Central path module; traversal and path manipulation rejected before any filesystem access (INV-12).
- Atomic durable writes; startup temp-file cleanup; Windows caveat documented.
- Per-conversation lock on every mutation, including delete.
- Directory/file permissions per contracts §1.

### Conversations API
- `GET /api/conversations` (from the index), `POST /api/conversations`, `GET /api/conversations/:id`, `PATCH /api/conversations/:id` (title only), `DELETE /api/conversations/:id`.
- `createdAt` is immutable. `updatedAt` is storage-owned. Client-supplied values for either are rejected by the schema.
- Title rules per contracts §3.3.
- Malformed conversations stay listed with `malformed: true`. GET and PATCH return `CONVERSATION_MALFORMED`. DELETE works (INV-10).

### Index — `data/<user-uuid>/index/chats.json` (derived)
- Entries: `id`, `title`, `createdAt`, `updatedAt`, `messageCount`, `malformed`.
- Process-wide write queue, atomic replacement, dirty marker, startup rebuild when missing, unparseable, or dirty. Manual rebuild via an internal function and a `npm run index:rebuild` script (the admin route comes in Phase 9).
- The index is never the source of truth (INV-11). Hand-edits to Markdown are reflected after a rebuild or restart.

### Generation integration (contracts §4)
- `POST /api/generations` now takes `{ conversationId, model, content }`. The server:
  1. takes the conversation lock;
  2. rejects with `GENERATION_IN_PROGRESS` if the conversation has a non-terminal generation (INV-13);
  3. appends the user message (server-minted `id`) and makes it durable (INV-08);
  4. releases the lock and returns `202 { generationId, userMessageId, assistantMessageId }`.
- Prompt assembly from canonical storage only, per contracts §4, including context-budget truncation and `CONTEXT_TOO_LARGE`. Use the context-length and tokenize findings from `docs/provider-notes.md`.
- At the terminal state, the reasoning block (if any) and the assistant block with the correct `status`, `provider`, and `model` are appended exactly once (INV-07). Generation state is never a second message store.

### Deletion
Delete the Markdown under the lock, then remove the index entry. After DELETE returns, the index never lists the conversation. A generation still running for a deleted conversation finishes, and its write is discarded and logged, not resurrected.

### UI
Conversation list, create, open, rename, delete, and send in the existing minimal UI. No layout work (Phase 7).

## Verification (`verify` extended)
Create a conversation → send → generate (mock) → restart with the same `DATA_DIR` → confirm persistence → delete the index → restart → confirm rebuild → hand-edit a Markdown file → confirm it's reflected → corrupt one file → confirm `CONVERSATION_MALFORMED` for it while another conversation still works → delete → confirm it's gone.

## Required tests
Parser/serializer round-trip (example-based + property-based); every delimiter acceptance/rejection rule; escaping; version and front-matter schema (unknown, missing, reordered keys); timestamp ownership; `reasoning`/`assistant` adjacency rule; index generation and rebuild; atomic write (a simulated crash before rename leaves the old file intact); locking (concurrent appends don't lose messages); `GENERATION_IN_PROGRESS`; deletion ordering; malformed isolation; restart persistence; prompt assembly and truncation; path traversal attempts.

## Out of scope
Auth, multiple users, admin, uploads (the `attachments` attribute is parsed and validated only), multi-process storage.

## Acceptance
All gates pass. `README.md` documents the single-process limitation and the backup expectation (back up all of `data/`; `index/` is optional). `ARCHITECTURE.md` is updated with INV-07 to INV-14.

Commit: `feat(phase-3): canonical markdown persistence, derived index, atomic durable writes`
Tag: `phase-3`

Deliver the phase report and **STOP**.
