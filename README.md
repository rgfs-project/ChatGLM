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

## Web Search (Phase 16)

Set `WEB_SEARCH_ENABLED=true` to give the LLM a server-side `web_search`
tool. Engines are tried in order (`WEB_SEARCH_ENGINES`, default
`duckduckgo,mojeek` — privacy-respecting first); page content is fetched
capped (`WEB_SEARCH_PAGE_CONTENT_MAX`, default 8000 chars); results are
cached per query hash. Domain policies: `WEB_SEARCH_BLOCKED_DOMAINS`,
`WEB_SEARCH_ALLOWED_DOMAINS`.

## Kiwix Offline Library (Phase 17)

Set `KIWIX_ENABLED=true` to give the LLM a `search_offline` tool against a
`kiwix-serve` instance (`KIWIX_BASE_URL`, default `http://localhost:8080`).
`KIWIX_DEFAULT_ARCHIVES` (comma-separated ZIM ids, default
`wikipedia_en_all`) selects the searched archives; `KIWIX_MAX_RESULTS`
caps the hits. An unreachable kiwix-serve disables the tool (never an
error). The tool call and its results appear in the transcript.

## Data Storage

All persistent state lives under `data/`. Back up the entire directory — that includes uploaded attachments (`data/<user-uuid>/attachments/`), which are part of a user's data and have no other copy; `index/` and `users.index.json` are derived and rebuildable. Single-process deployment only: no multi-host coordination is supported.

Use `scripts/backup.sh` (optionally encrypted with `age` via `AGE_RECIPIENT`) and `scripts/restore.sh` to restore into a fresh `DATA_DIR`; the full procedure — what to include, consistency requirements (stop the server first), and that archives contain secrets — is documented in [SECURITY.md](SECURITY.md). A backup → restore round trip is covered by automated tests.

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

## Attachments

Users can attach images (PNG, JPEG, WebP, GIF) and text files (plain text,
Markdown, CSV, JSON, common source-code extensions) to messages. Types are
determined by content sniffing — SVG and HTML are rejected, and the uploaded
filename is display metadata only. Images reach the model only when its
provider is marked `capabilities.vision` in `_system/providers.json`;
text attachments are inlined into the prompt.

Default limits (env-overridable; admins can also set them under Settings):

| Env var | Default | Meaning |
|---|---|---|
| `ATTACHMENT_MAX_FILE_SIZE` | 20 MB | Max size per file, enforced mid-upload |
| `ATTACHMENT_MAX_PER_MESSAGE` | 4 (max 10) | Max attachments per message |
| `ATTACHMENT_USER_QUOTA` | 100 MB | Max total attachment bytes per user |
| `ATTACHMENT_INLINE_TEXT` | 20 KB | Max inlined text per attachment (truncated with a visible marker) |
| `ATTACHMENT_PENDING_TTL` | 24 h | Unreferenced uploads are garbage-collected after this |

Virus scanning is out of scope: deployed instances should run their own
scanner over `data/` if uploads are accepted from untrusted users.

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
