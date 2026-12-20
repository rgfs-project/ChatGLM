# Phase 9 — Admin Dashboard

Read `VIBE.md`, `.Phases/00-contracts.md`, and `ARCHITECTURE.md`. Follow the workflow in contracts §10.

## Goal

Authorized administrative management of users, providers, models, and settings, with authorization enforced on the server.

## In scope

### Users
- List and view (DTO: id, username, role, status, createdAt, conversation count). Never `passwordHash`.
- **Create a user** (needed because registration defaults to closed), with an admin-set initial password.
- **Set a new password** for a user. Revokes all their sessions.
- Change role and status. Any reduction (admin → user, active → disabled) revokes all their sessions and cancels their active generations (INV-17).
- Last-admin protection: you can't demote, disable, or delete the last active admin, including yourself (`LAST_ADMIN`, INV-26).
- Delete a user: removes `data/<user-uuid>/` entirely after revoking sessions and cancelling generations. Requires typing the username to confirm.

### Providers (`_system/providers.json`)
- List and view non-sensitive config (`hasApiKey: boolean`, never the key). Add, edit, remove.
- Secrets are **write-only** (INV-25): the edit DTO accepts `apiKey` (replace), `clearApiKey: true`, or neither (keep). The key is never returned.
- Every create/edit re-runs the full SSRF validation (INV-19), with a "test connection" action that uses the same guarded client.
- Writes are atomic, and the provider registry reloads in-process without a restart.

### Models and settings (`_system/settings.json`)
- Model visibility (hide specific `(providerId, modelId)` pairs from users; hidden pairs fail validation for non-admins); manual discovery refresh.
- Settings: `registrationMode` (overrides env once set) and default model. Attachment limit settings are added in Phase 11, not here.
- Manual conversation index rebuild for a given user or all users.

### Authorization and audit
- An admin router with a single server-side `requireAdmin` that resolves the role from the fresh user record, not the client (INV-24). UI hiding is cosmetic only.
- Audit log in `_system/audit/<yyyy-mm>.jsonl`: actor, action, target, timestamp, outcome. Never secret values, passwords, or message content.

### UI
An admin section in the existing shell: users, providers, models, settings, and maintenance (index rebuild). Destructive actions need confirmation.

## Required tests
For **every** admin route (enumerated from the router): unauthenticated → 401, non-admin → 403 `FORBIDDEN`, disabled admin → 401, admin → success.
Also: role escalation attempts (a user sending `role` anywhere is rejected by schema); a demoted admin is locked out on the next request; disabling cancels an active generation and its observers get `404`; last-admin protection (demote, disable, delete, self); SSRF on create/edit/test; audit entries written and free of secrets; user deletion removes the directory and the user can't log in.
**Secret exposure check**: set known sentinel secrets, call every admin and user route, and assert no response body, header, or log line contains them.

## Out of scope
Billing, analytics, bulk operations.

## Acceptance
All gates pass. `ARCHITECTURE.md` is updated (admin model, audit format, INV-24 to INV-26).

Commit: `feat(phase-9): admin dashboard with server-enforced authorization`
Tag: `phase-9`

Deliver the phase report and **STOP**.
