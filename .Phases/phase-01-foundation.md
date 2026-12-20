# Phase 1 — Foundation

Read `VIBE.md` and `.Phases/00-contracts.md`. Follow the workflow in contracts §10: plan mode first, then implement. Inspect the repository before making changes.

## Goal

Establish the React/TypeScript/Vite frontend, Node/Express/TypeScript backend, shared types, validated configuration, the canonical error contract, strict request validation and response DTO conventions, logging, CI, verification tooling, and the development workflow.

## In scope

### Stack
- React 19 + TypeScript + Vite frontend; Node 22 + Express 5 + TypeScript backend; clear client/server separation.
- `shared/` for types used by both sides; `@shared/*` alias working in Vite, the server build, and Vitest.
- TypeScript strict mode, ESLint 9 flat config, Prettier 3.
- Node 22 via `.nvmrc` and `engines`.

### Configuration
- One config module that validates the environment once at boot and fails fast with a clear message: `PORT`, `DATA_DIR`, `NODE_ENV`, `LOG_LEVEL`.
- `.env.example` lists every supported variable with safe defaults and comments.

### HTTP conventions (contracts §5)
- JSON body size limit.
- Canonical error contract, shared `ErrorCode` enum (Phase 1 codes only: `VALIDATION`, `NOT_FOUND`, `PAYLOAD_TOO_LARGE`, `INTERNAL`), `AppError`, and error middleware with explicit mappings. Unhandled errors become `INTERNAL` without exposing internals.
- **Request validation helper** (Zod or equivalent) that rejects unknown fields, and the **response DTO convention**, established now even though there are few routes, so that later phases follow them rather than retrofitting.
- Express 5 native async error handling; no wrapper libraries.

### Endpoint and UI
- `GET /api/health` → `{ status: "ok", version }`. Public. Exposes no environment values, paths, or dependency versions.
- Frontend page that calls health and shows loading / error / result states.
- Vite dev proxy for `/api`.

### Logging
- Structured logger with levels; a redaction list for headers/fields named like secrets, tokens, cookies, and passwords, even though none exist yet.

### Tooling
- Scripts: `dev`, `dev:client`, `dev:server`, `build`, `preview`, `start`, `test`, `test:watch`, `typecheck`, `lint`, `format`, `format:check`, `verify`.
- Vitest + Supertest with meaningful tests (error mapping, unknown-field rejection, health shape, 404 shape, oversized body → `PAYLOAD_TOO_LARGE`).
- `verify` script: builds, starts the real server on an ephemeral port with a temporary `DATA_DIR`, then checks health 200 + body shape, unknown route → canonical 404, and clean shutdown.
- **CI workflow** running `format:check`, `lint`, `typecheck`, `test`, `build`, `verify` on every push.
- **Dependabot** (`.github/dependabot.yml`): weekly npm dependency updates, grouped PRs for dev vs prod dependencies.
- **CodeQL** analysis in CI for security vulnerability detection.
- **`npm audit --omit=dev`** in CI, blocking on critical/high severity findings.

### Repository hygiene
- `.gitignore` excludes `.env`, `node_modules`, build output, and everything in `data/` except `data/.gitkeep`.
- `README.md`: prerequisites, install, run, test, build, layout, architecture intent.
- `ARCHITECTURE.md`: in-scope invariants filled in; later sections present and marked "N/A until Phase N"; the invariant table from contracts §8 with INV-01 to INV-03 mapped to tests and the rest marked pending.

## Out of scope

Authentication, users, conversations, persistence, Markdown storage, llama.cpp, providers, models, streaming, admin, uploads, memory, RAG, agents, MCP. `data/` exists as a boundary, but nothing writes to it. Do not create scaffolding or storage abstractions for later phases.

## Acceptance

- `npm ci` from a clean checkout succeeds; every script listed above works.
- The browser shows the health result through the dev proxy.
- All quality gates and `verify` pass; CI config is present and passes locally where it can be exercised.
- `npm audit` has been run; findings are fixed or reported.
- No secrets committed.

Commit: `feat(phase-1): project foundation, health endpoint, verification toolchain`
Tag: `phase-1`

Deliver the phase report (contracts §10) and **STOP**.
