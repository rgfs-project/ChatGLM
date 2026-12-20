# SECURITY.md

Security posture, hardening decisions, and documented exceptions for
ChatGLM. Every claim here is backed by code and a test
(`src/server/security.test.ts` unless noted). Completed in Phase 12.

## Scope and model

- Single-process, single-host deployment. All state under `DATA_DIR`.
- Threat model: a malicious or compromised browser client; unauthenticated
  internet traffic against the API; hostile uploads; hostile content in
  provider responses and conversation files. NOT in scope: a compromised
  host OS, other processes on the host, physical access.

## Review results (Phase 12)

| Area | Result | Evidence |
|---|---|---|
| Session fixation | Hardened: login always mints a fresh token; a forged cookie is never adopted | `security.test.ts > session fixation` |
| Cookie flags | `HttpOnly; SameSite=Lax; Path=/`; `Secure` in production | `security.test.ts > cookie flags`, `auth/sessions.ts sessionCookie` |
| Token at rest | Sessions stored hashed (SHA-256 of the token); the token exists only in the cookie | `auth/sessions.ts` (INV-14) |
| Rotation on privilege change / disable / password reset | All sessions revoked; sessions swept on expiry | `routes/admin.ts` (INV-17), `security.test.ts > privilege change` |
| Password change | Requires the current password; revokes other devices | `auth.test.ts`, `auth/routes.ts` |
| Authorization boundary | Ownership enforced in stores/paths (path scoping under `data/<userId>/`); cross-user is 404 (INV-15) | `store.test.ts`, `attachments/store.test.ts`, `security.test.ts > DTO leakage` |
| CSRF (INV-16) | Every state-changing route enumerated and tested, including the multipart upload; pre-session routes (login/register) are same-origin protected instead | `security.test.ts > CSRF coverage (enumerated)` |
| Validation (INV-02) | Strict schemas (`z.strictObject`), unknown fields rejected on every route; enumerated test | `security.test.ts > schema validation` |
| DTO leakage (INV-03/04/25) | No hashes, secrets, paths, or upstream payloads in any response; providers expose `hasApiKey` only | `security.test.ts > DTO leakage` |
| SSRF (INV-19) | Provider URLs validated at load, on every admin edit, and pinned at request time (DNS resolution checked, connection pinned to the resolved IP, redirects never followed); re-verified after Phase 9 editability | `providers/*` tests, `integration.test.ts` |
| Model validation (INV-18) | Pairs validated against the server cache; hidden models rejected per user; vision capability gates images | `generations.test.ts`, `attachments/routes.test.ts` |
| Path traversal (INV-12/28) | Every path constructor (chats, index, user, attachments, sessions, generations, audit) built via `DataPaths.inside()` from canonical UUIDs only; enumerated traversal test | `security.test.ts > path traversal` |
| Upload attacks (INV-27/28) | Content sniffed (magic bytes / strict UTF-8); SVG/HTML rejected; spoofed names/types never trusted; sandboxed serving; per-file size (mid-stream), quota, per-message count, and PIXEL-DIMENSION limits (decompression bombs rejected before decode: > 8192 px/side or > 32 MP) | `attachments/*.test.ts`, `security.test.ts > upload attacks` |
| Rate limiting (INV-29 + Phase 12) | login (per IP **and** per username), register (per IP), password change, generation start (per user), uploads (per user), admin mutations (per admin) → `RATE_LIMITED` + `Retry-After`. **Per process** (documented limitation; not distributed) | `auth.test.ts`, `security.test.ts > rate limiting` |
| Concurrent resource caps | Max non-terminal generations per user (default 3); max SSE streams per user (100) and globally (500) with exact acquire/release on every close path; provider response size caps (models list 2 MB, per-generation content 1 MB); JSON 1 MB body limit; multipart limited by the file-size cap; request header size capped at 16 KB at the HTTP server | `security.test.ts`, `generations/manager.ts`, `generations/sseLimiter.ts` |
| Security headers | Strict CSP (`default-src 'self'`, `script-src 'self'`, `object-src 'none'`, `frame-ancestors 'none'`, `base-uri 'self'`, `form-action 'self'`), `Referrer-Policy: no-referrer`, `Permissions-Policy`, `X-Content-Type-Options`, `X-Frame-Options: DENY`, COOP — on HTML, API, and attachment responses. Dev relaxes only Vite HMR needs (`src/server/security/headers.ts`, clearly separated; production is never weakened for tests) | `security.test.ts > security headers` |
| Error leakage | Canonical error contract on every path; fuzzed with malformed params/bodies/JSON — no stacks, paths, upstream bodies, or secrets | `security.test.ts > error leakage`, `app.test.ts` |
| Log hygiene | No secrets, tokens, cookies, passwords, message or attachment content at default level (sentinel-tested: password, message content, provider API key) | `security.test.ts > log hygiene` |
| Dependencies | `npm audit --omit=dev` at Phase 12 close: **0 vulnerabilities** in the production tree. Re-run before each release. | this file, CI |

## Exceptions

| Requirement | Reason unresolved | Risk | Compensating control | Remediation plan |
|---|---|---|---|---|
| Rate limits are per process | Single-process architecture (contracts §0/§2); no shared store exists | A distributed deployment could multiply effective limits | Single-process deployment is the supported mode; limits still bound a single abused account per instance | Revisit only if a multi-host deployment is ever designed |
| Multimodal image part format unverified against a real llama.cpp vision build | No projector-loaded llama-server was available during development | Vision requests may need a different payload shape for some builds | Non-vision providers reject images server-side; the format is documented in `docs/provider-notes.md` for verification at deployment | Verify with a real multimodal model and record the result in `docs/provider-notes.md` |
| Virus scanning of uploads is out of scope (contracts Phase 11) | Not in the phase scope | Malware could be stored (NOT executed: sandboxed CSP, `nosniff`, no HTML serving) | Deployment guidance: run a scanner over `data/` | Optional ClamAV hook as a future feature |
| PNG/GIF/WebP/JPEG dimension parsing trusts header fields | Full decode-based validation would require an image library | A malformed header could lie about dimensions (only affects the limit check, and the bytes are never decoded server-side) | Limits bound even a lying header's worst case (file size is capped mid-stream); browsers decode client-side with their own guards | None planned |

## Backup & restore

`data/` is the complete persistent state. Everything under it is backed up
EXCEPT derived/disposable files (rebuilt or not worth restoring):

- **Back up**: everything under `data/` — users (argon2id hashes),
  conversations (canonical Markdown), attachments, `_system/providers.json`
  (⚠ contains secrets), `_system/settings.json`, `_system/audit/`.
- **Excluded (derived)**: `<user>/index/`, `<user>/users.index.json`,
  `_system/users.index.json`, `_system/sessions/` (log everyone out on
  restore), `_system/generations/` (checkpoints; disposable).
- **Secrets and content**: the archive contains provider API keys and all
  user content — treat it as highly sensitive.
- **Consistency**: stop the server (or snapshot the filesystem atomically)
  before taking the archive; a live-copy can split a concurrent rename.
- **Tooling**: `scripts/backup.sh` (tar + optional `age` encryption via
  `AGE_RECIPIENT`), `scripts/restore.sh` (decrypt + unpack into a FRESH
  `DATA_DIR`). GPG users: encrypt the produced `.tar.gz` yourself
  (`gpg -c`); full-disk encryption is a valid alternative for at-rest
  protection but does not protect backups in transit.
- **Tested restore procedure** (also automated in
  `security.test.ts > backup → restore round trip`):
  1. `scripts/restore.sh <archive> /fresh/dir`
  2. `DATA_DIR=/fresh/dir npm start`
  3. Verify: log in (sessions were not backed up — log in again), the
     conversation list is rebuilt from Markdown (INV-11), attachments serve.

## Load testing

`npm run test:load` (`scripts/load-test.mjs`, plain Node — deviation: no
k6/Artillery binary dependency; the scenarios and measurements are
equivalent). Non-blocking, not a CI gate. Measured at Phase 12 close
(defaults: 100 SSE/user, 500 global, 3 concurrent generations/user):

- 100 concurrent SSE streams for one user hold; connection 101 → `RATE_LIMITED` with `Retry-After`.
- Global cap holds at 500 across users; 501 → `RATE_LIMITED`.
- The 4th concurrent generation for a user → `RATE_LIMITED`.
- Per-connection memory stays flat (ring buffers are bounded; checkpoints
  are cadence-limited); the connection storm releases every slot on close.
- Breaking points are intentionally the documented caps: beyond them the
  server sheds load with `RATE_LIMITED` instead of degrading.
