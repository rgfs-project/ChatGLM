# Phase 12 — Security Hardening

Read `VIBE.md`, `.Phases/00-contracts.md`, and `ARCHITECTURE.md`. Follow the workflow in contracts §10.

## Goal

A concrete security review and hardening pass across everything built in Phases 1–11, including uploads. Every claim must be backed by code and a test. If you find an architectural flaw, fix the architecture, not the symptom.

## Review and harden

- **Auth/sessions**: fixation, rotation on login and privilege change, cookie flags per environment, expiry enforcement, token-hash-at-rest, password change and admin reset revocation.
- **Authorization**: confirm ownership checks live at the service/storage boundary for conversations, generations, attachments, and admin operations. Add a test that calls service functions directly with a mismatched `userId`.
- **CSRF**: every state-changing route, enumerated from the router, including multipart upload.
- **Validation**: every route has a strict schema; unknown fields rejected; no route accepts arbitrary object shapes (enumerated test).
- **DTOs**: no internal record reaches a response; grep/lint rule against spreading internal records into `res.json`.
- **SSRF**: re-verify provider validation after admin editability (Phase 9) and connection testing, including DNS rebinding and redirects.
- **Model validation**: still authoritative, including hidden models and capability checks.
- **Filesystem**: review every path constructor (chats, index, attachments, sessions, generations, audit) for traversal and request-controlled components (INV-12, INV-28).
- **Uploads**: sniffing, SVG/HTML rejection, serving headers, sandbox CSP, quota, decompression-bomb-style oversized image dimensions (reject above a pixel limit).
- **Rate limiting**: login/register (per IP + per username), generation start, uploads, and admin mutations → `RATE_LIMITED` with `Retry-After`. Document that limits are per process.
- **Resource limits**: JSON and multipart body sizes, header size, max concurrent SSE connections per user and globally, max concurrent generations per user, and provider response size caps.
- **Headers/CSP**: Helmet or equivalent; strict CSP (`default-src 'self'`, no `unsafe-inline` scripts in production, `object-src 'none'`, `frame-ancestors 'none'`), `Referrer-Policy`, `Permissions-Policy`. Development may relax only what Vite HMR needs, in a clearly separated config. Production is never weakened for tests.
- **Error leakage**: no stack traces, upstream bodies, filesystem paths, or secrets in any error, for any code path (fuzz a sample of routes with malformed input).
- **Logs**: default-level logs contain no secrets, tokens, cookies, passwords, message content, or attachment content. Test with sentinel values.
- **Dependencies**: `npm audit --omit=dev`, evaluated against the production tree. Unfixed findings are documented, never suppressed just to get a clean exit code.
- **Backup/restore**: document that `data/` is the complete persistent state; what to back up (everything except `index/` and optionally `_system/sessions/` and `_system/generations/`); that backups contain secrets (`providers.json`) and user content; consistency requirements (stop the server or snapshot the filesystem); and a tested restore procedure (restore into a fresh `DATA_DIR`, start, verify).
- **Backup encryption**: Provide `scripts/backup.sh` with optional `age` encryption. Document encryption options (age, gpg, full-disk). Encrypted backup creation and restore procedure.
- **Load testing**: Add k6 or Artillery load tests (`npm run test:load`). Test SSE connection limits (100 concurrent/user, 500 global), concurrent generation limits, memory under load, file descriptor limits. Document breaking points. Optional (non-blocking) CI job.

## Exceptions
Every unresolved finding is recorded in `SECURITY.md` with: affected requirement, reason unresolved, risk, compensating control, and remediation plan.

## Required tests
Session fixation; privilege-change rotation; CSRF on all state-changing routes; unknown-field rejection on all routes; DTO leakage; SSRF (including rebinding and redirect); model validation; traversal across all path constructors; upload attacks (spoofed type, SVG, polyglot, oversized dimensions); rate limiting; request/connection/concurrency limits; security headers and CSP on HTML, API, and attachment responses; error leakage; log leakage; secret exposure with sentinels; a backup → restore round trip.

## Out of scope
New features. Distributed rate limiting.

## Acceptance
The security review section in `ARCHITECTURE.md` (or `SECURITY.md`) is complete; all exceptions are documented; all hardening tests pass.

Commit: `chore(phase-12): security hardening, rate limits, csp, dependency audit`
Tag: `phase-12`

Deliver the phase report and **STOP**.
