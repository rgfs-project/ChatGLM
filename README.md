# ChatGLM

A self-hosted, multi-user chat application with canonical Markdown storage, multi-provider LLM support, and a privacy-first architecture.

Built from the plan in [ChatDS-Plan](https://github.com/rgfs-project/ChatDS-Plan) (mirrored here: [PLAN.md](PLAN.md), [.Phases/](.Phases/)). The authoritative specification is [.Phases/00-contracts.md](.Phases/00-contracts.md).

## Key Principles

- **Markdown is canonical** — Conversations are structured Markdown files you can read, edit, and back up
- **Server-owned generation** — The server manages the LLM lifecycle; the browser is a thin client
- **Local-first** — Single-process, single-host deployment; all state under one `data/` directory you control
- **Multi-user** — Isolated per-user data directories with authentication and authorization
- **Provider-agnostic** — llama.cpp, OpenAI-compatible endpoints, and more

## Tech Stack

- **Frontend**: React 19 + TypeScript + Vite
- **Backend**: Node 22 + Express 5 + TypeScript
- **Storage**: Filesystem (Markdown + JSON)
- **Streaming**: Server-Sent Events (SSE)
- **Testing**: Vitest, Supertest, Playwright

## Getting Started

Prerequisites: Node.js 22+, npm 10+.

```bash
npm ci
cp .env.example .env
npm run dev
```

- `npm run dev` — client + server with hot reload
- `npm test` — unit + integration tests
- `npm run build && npm start` — production build and run
- `npm run verify` — build + real-server smoke verification (incl. SSE replay)
- `npm run test:e2e` — build + Playwright browser tests (streaming resume, UI layout/scroll/focus behaviors, visual regression against `tests/visual-baselines/`)
- `npm run typecheck` / `npm run lint` / `npm run format:check` — quality gates

## First Admin & Users

Registration is closed by default (`REGISTRATION_MODE=closed`). Create the first
admin from the command line — the password is read from stdin, never from
argv:

```bash
npm run user:create -- --username admin --admin < password.txt
# or interactively:
npm run user:create -- --username admin --admin
```

Then log in at the app. More users:

```bash
npm run user:create -- --username alice                # regular user
npm run user:create -- --username bob --adopt-local-data  # adopt legacy LOCAL_USER_ID data
npm run user:status -- --username alice --status disabled  # lockout until the admin UI exists
```

To allow open self-registration, set `REGISTRATION_MODE=open` in `.env` (the
default is `closed`; each new registrant gets their own empty data directory).

## Providers

Providers are configured in `data/_system/providers.json` (created
automatically on first boot from `LLAMA_BASE_URL`/`LLAMA_API_KEY`; edit the
file and restart):

```json
{
  "providers": [
    {
      "id": "local",
      "name": "Local llama.cpp",
      "kind": "openai-compatible",
      "baseUrl": "http://127.0.0.1:8080",
      "apiKey": "optional",
      "timeoutMs": 120000,
      "capabilities": { "vision": false, "reasoning": true },
      "contextTokens": 8192
    }
  ]
}
```

**This file contains secrets (`apiKey`) at rest.** Treat `data/` and any
backups as secret; provider keys are never exposed through the API (the
server lists only id/name/kind/status/capabilities). Model discovery is
cached per provider (TTL with stale-while-revalidate); a provider that cannot
be reached lists as unavailable, never blocks startup. Provider endpoints
are SSRF-validated at config load and at every request; link-local and cloud
metadata addresses are always blocked (see `ALLOW_PRIVATE_PROVIDER_HOSTS`
and `PROVIDER_HOST_ALLOWLIST` in `.env.example`).

## Data Storage

All persistent state lives under `data/`. Back up the entire directory; `index/` and `users.index.json` are derived and rebuildable. Single-process deployment only: no multi-host coordination is supported.

```
data/
├── <user-uuid>/
│   ├── user.json                    # Account record
│   ├── chats/<conversation-uuid>.md # Canonical conversations
│   ├── attachments/<uuid>/          # File attachments
│   └── index/chats.json             # Derived index (rebuildable)
└── _system/
    ├── users.index.json             # Derived username → UUID map
    ├── sessions/                    # Server-side sessions
    ├── generations/                 # Disposable generation checkpoints
    ├── providers.json               # Provider configuration (contains secrets)
    ├── settings.json                # Admin settings
    └── audit/                       # Admin audit log
```

## Documentation

- [PLAN.md](PLAN.md) — Implementation strategy and phase overview
- [docs/DESIGN.md](docs/DESIGN.md) — Design decisions and visual direction
- [ARCHITECTURE.md](ARCHITECTURE.md) — Architecture and invariant register
- [VIBE.md](VIBE.md) — Guidance for AI-assisted development
- [.Phases/00-contracts.md](.Phases/00-contracts.md) — Authoritative system specification

## Skills to load during development

Every session (human- or AI-driven) should apply these checks at the listed stages:

| When | Skill | What it catches |
|------|-------|-----------------|
| Before UI work | `design-critique` | Nested containers, ALL-CAPS, dot separators, too many colors |
| Before UI work | `frontend-design` | AI-generated design tells, typography defaults |
| Before UI work | `accessibility-review` | WCAG violations, contrast, focus management |
| Before coding | `architecture` | ADRs, trade-off documentation |
| Before coding | `system-design` | Requirements, scaling, component boundaries |
| Before coding | `testing-strategy` | Test pyramid, coverage gaps |
| During coding | `code-review` | Security, performance, correctness |
| Before ship | `deploy-checklist` | Pre-deployment verification |

## Security

Argon2id password hashing, session tokens hashed at rest, CSRF protection on all state-changing routes, SSRF protection for provider endpoints, content sniffing for uploads, strict CSP headers, rate limiting. See [Phase 12](.Phases/phase-12-security-hardening.md).

## License

MIT
