# Phase 4 — Auth and Multiuser

Read `VIBE.md`, `.Phases/00-contracts.md` (especially §1, §5, §6), and `ARCHITECTURE.md`. Follow the workflow in contracts §10.

## Goal

Replace `LOCAL_USER_ID` with real authentication, server-side sessions, per-user ownership under `data/<user-uuid>/`, authorization, and CSRF protection.

## In scope

### Accounts (contracts §6)
- `data/<user-uuid>/user.json` as the canonical account record. `_system/users.index.json` is a derived username map, rebuilt at startup and when missing.
- Username rules and case-insensitive uniqueness under the registry lock.
- Argon2id hashing via a maintained library.
- `REGISTRATION_MODE=closed|open` (default `closed`). When closed, `POST /api/auth/register` → `REGISTRATION_CLOSED`.
- CLI: `npm run user:create -- --username <name> [--admin] [--adopt-local-data]`. The password is read from an interactive prompt or stdin, never argv. `--adopt-local-data` behaves as in contracts §6. Test both paths.
- `POST /api/auth/password` (change own password: requires the current password; revokes all other sessions).

### Sessions
- Implementation per contracts §6: hashed token at rest, cookie flags, absolute + idle expiry (`SESSION_ABSOLUTE_TTL`, `SESSION_IDLE_TTL`), rotation on login and privilege change, server-side logout.
- The user record is loaded on every authenticated request. A session for a missing or disabled user is invalid. Role changes take effect immediately, not at next login.
- Expired session cleanup.

### Authorization
- `requireAuth` on every non-public route. Public routes: health, login, register, session status.
- Identity comes only from the session (INV-14). The user-directory segment comes only from `session.userId`.
- Ownership is enforced at the storage/service boundary: service functions take `userId` as a required argument, not a route-level check alone. Cross-user access → `404` (INV-15).
- Generations record their owner. Stream, snapshot, and cancel for another user's generation → `404`.

### CSRF (contracts §5)
Synchronizer token + `X-CSRF-Token` on every state-changing route, including generations. Origin / `Sec-Fetch-Site` check for login and register (INV-16).

### Rate Limiting (Auth Endpoints)
Basic in-memory rate limiting on auth endpoints from day one (full strategy in Phase 12):
- **Login**: 5 attempts per 15 minutes per IP + per username → `429 RATE_LIMITED` with `Retry-After`
- **Register**: 3 attempts per hour per IP → `429 RATE_LIMITED`
- **Password change**: 3 attempts per hour per user → `429 RATE_LIMITED`
- In-memory store (single-process compatible), cleaned up periodically
- INV-29: Auth endpoints are rate-limited

### Client
- Minimal **login, registration (only when open), logout, and change-password screens**.
- Auth state is `unknown | authenticated | unauthenticated`. Nothing auth-dependent renders while it's `unknown`.
- The CSRF token is fetched with the session and attached by one shared fetch wrapper.

## Verification (`verify` extended)
Create an admin via the CLI (stdin password) → log in → full conversation flow → create a second user → confirm isolation → log out → confirm protected routes return `401` → disable a user via a test-only helper → confirm their session is rejected.

## Required tests
Cross-user read/write/delete/generation-observe (all `404`); unauthenticated access to every protected route (enumerate routes from the router so new routes can't be missed); disabled user; absolute and idle expiry; logout invalidation; session rotation on login (fixation); role change takes effect on the next request; CSRF missing/invalid on every state-changing route (enumerated); registration closed/open; username uniqueness under concurrent registration; no `passwordHash` in any response; `--adopt-local-data` and the default (untouched) path; a code check (test or grep in CI) that no route reads identity from the request; **rate limiting**: login attempts exceed limit → `429` with `Retry-After`, register attempts exceed limit → `429`, rate limit resets after window.

## Out of scope
Admin UI and admin routes, password reset via email, email verification, OAuth, rate limiting on non-auth endpoints (generations, uploads, admin — these come in Phase 12).

## Acceptance
All gates pass. `ARCHITECTURE.md` is updated (auth model, session storage, CSRF, rate limiting, INV-15 to INV-17, INV-29). `README.md` documents first-admin creation.

Commit: `feat(phase-4): authentication, sessions, authorization, and multiuser isolation`
Tag: `phase-4`

Deliver the phase report and **STOP**.
