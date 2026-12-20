# Phase 11 — Uploads and Attachments

Read `VIBE.md`, `.Phases/00-contracts.md` (especially §1, §4, §7), `ARCHITECTURE.md`, and `docs/provider-notes.md`. Follow the workflow in contracts §10.

This phase comes **before** security hardening and the testing phase on purpose, so that Phases 12 and 13 cover uploads like everything else.

## Goal

Let users attach images and text files to messages. Store them under `data/<user-uuid>/attachments/`, link them from the canonical Markdown through the `attachments` attribute that already exists in `formatVersion: 1`, and send them to models that support them.

## In scope

### Storage (contracts §1, §7)
- `data/<user-uuid>/attachments/<attachment-uuid>/blob` + `meta.json`. The attachment id is minted by the server. The filename is display-only and never used in any path (INV-28).
- Upload streams to a temp file in the attachment directory, with size enforced **while streaming** (abort on the first byte over the limit), then SHA-256 is computed and an atomic rename is done. `meta.json` is written last, so a directory with no `meta.json` is an incomplete upload and gets cleaned up at startup.
- Per-attachment lock.
- **No format change.** The existing `attachments="uuid,uuid"` attribute on `cc:user` blocks is the link.

### Accepted types
- `image`: PNG, JPEG, WebP, GIF. **SVG is rejected.**
- `text`: plain text, Markdown, CSV, JSON, and common source-code extensions. Must be valid UTF-8.
- The media type is determined by **content sniffing** (magic bytes / UTF-8 validation). The client `Content-Type` and extension are hints only. A mismatch or unknown type → `UNSUPPORTED_MEDIA_TYPE`.
- PDF and Office documents are out of scope (text extraction is a separate feature).

### Limits (admin settings from Phase 9, env defaults)
Max file size, max attachments per message (≤ 10, matching the format), max total bytes per user (`QUOTA_EXCEEDED`), max inlined text per attachment (the rest is truncated with a visible marker in the prompt, not in storage), and `ATTACHMENT_PENDING_TTL`.

### API
- `POST /api/attachments` (multipart, single file, CSRF-protected, separate body limit from JSON) → `201 { id, filename, mediaType, kind, size }`.
- `GET /api/attachments/:id` → metadata DTO. `GET /api/attachments/:id/content` → bytes.
- `DELETE /api/attachments/:id` → only while pending (not linked).
- Serving bytes: `Content-Type` = sniffed type, `X-Content-Type-Options: nosniff`, `Content-Disposition: attachment` for text (inline allowed only for the four raster image types), `Content-Security-Policy: sandbox; default-src 'none'`, and `Cache-Control: private`. Bytes are never served as HTML (INV-27).
- Ownership is enforced at the service boundary; cross-user → `404`.

### Linking and lifecycle (contracts §7)
- `POST /api/generations` accepts `attachmentIds`. Under the conversation lock, the server verifies each id is owned by the user and **pending**, writes the user message with the `attachments` attribute, then marks each attachment linked (`conversationId`, `messageId`). If the process crashes between those steps, a startup reconciliation links the attachments referenced in Markdown and leaves the rest pending.
- Pending attachments past the TTL are garbage-collected.
- Conversation delete: Markdown first, then its linked attachments. User delete (Phase 9) removes everything with the directory.
- Missing attachment referenced by a message → UI placeholder; prompt assembly skips it with a warning. Never `CONVERSATION_MALFORMED`.

### Prompt assembly (contracts §4, §7)
- Text attachments are inlined as fenced blocks labeled with the filename and counted against the context budget.
- Images go as OpenAI-style image content parts, only if the provider/model has `vision`. The format llama.cpp accepts must be **verified with the probe** and recorded in `docs/provider-notes.md` (a multimodal model needs its projector loaded). If the model lacks vision → `MODEL_CAPABILITY_UNSUPPORTED` before anything is persisted.
- Images in older messages count against the budget with a documented estimate. Truncation drops whole messages including their attachments.

### UI
Attach button, drag-and-drop, and paste-image. Chips with name/size/progress/remove before sending. Thumbnails for images and a file chip for text in the transcript. A "missing attachment" placeholder. Errors for type, size, and quota. The model selector flags models without vision when images are attached. Works at the Phase 10 breakpoints.

## Required tests
Magic-byte sniffing including a spoofed extension/Content-Type; SVG and HTML rejected; invalid UTF-8 rejected; size limit enforced mid-stream (no oversized temp file left behind); quota; per-message limit; filename with traversal/unicode/control characters stored safely; cross-user fetch/link/delete → `404`; linking someone else's or an already-linked attachment; crash between Markdown write and link → reconciliation; pending GC; conversation delete removes attachments after Markdown; missing-attachment rendering and prompt skip; vision capability rejection; text inlining + budget truncation; response headers on content download; the Markdown round-trip still holds with attachments.

Playwright: attach → send → reload → thumbnail visible; paste image; rejection message for an unsupported type.

## Out of scope
PDF/Office text extraction, RAG over attachments, sharing attachments across users, virus scanning (document it as a deployment consideration).

## Acceptance
All gates pass. `ARCHITECTURE.md` is updated (attachment storage, lifecycle, serving policy, INV-27/28). `README.md` documents the limits and that attachments are part of `data/` backups.

Commit: `feat(phase-11): attachments with sniffed types, quotas, and model capability checks`
Tag: `phase-11`

Deliver the phase report and **STOP**.
