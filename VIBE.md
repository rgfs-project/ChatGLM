# VIBE.md

This file provides guidance to Vibe Code when working on this repository.

## Project Overview

ChatGLM is a self-hosted, multi-user chat application with canonical Markdown storage. The authoritative specification is in `.Phases/00-contracts.md`.

**Guiding principle**: The workspace belongs to the user; the model/provider is replaceable; Markdown is canonical; generation is server-owned; the browser is not trusted; `data/` is the persistent boundary.

## Critical Rules

1. **Read `.Phases/00-contracts.md` first** — It is the authoritative spec. If this file, `VIBE.md`, and a phase prompt disagree, **stop and report the conflict**. Do not resolve silently.

2. **Follow the phase workflow** (contracts §10):
   - Start a fresh session for each phase
   - Work on a branch named `phase-N`
   - Start in plan mode: read docs, inspect repo, produce a plan, wait for approval
   - Implement in small commits
   - Run all quality gates: `format:check`, `lint`, `typecheck`, `test`, `build`, `verify` (and `e2e` from Phase 6)
   - Update `ARCHITECTURE.md` and `README.md`
   - Create the `phase-N` tag only after all gates pass
   - Never push. Never merge.
   - Finish with the phase report, then STOP

3. **Invariant-driven development** — Every invariant (INV-01 through INV-31) must be enforced in code and covered by at least one test. Tests name the invariant id in their title.

4. **Work autonomously** — Do not stop to ask the user questions during implementation. When facing a decision not covered by the spec:
   - Pick the option most consistent with the project's guiding principles (user ownership, privacy-first, flat design, AI company references)
   - Document the choice and rationale in the phase report under "Deviations"
   - If truly blocked by a spec conflict, report it and stop — but for routine decisions, just pick and continue
   - Default to the simpler, more conservative option when uncertain

## Tech Stack

- Node 22, TypeScript strict, ESM
- React 19 + Vite frontend
- Express 5 backend
- `@shared/*` alias for shared code
- Vitest + Supertest + Playwright

## Storage Layout

All persistent state lives under `DATA_DIR` (default `./data`). See contracts §1 for the complete layout.

Key points:
- One directory per user: `data/<user-uuid>/`
- Canonical conversations: `chats/<conversation-uuid>.md`
- Derived index: `index/chats.json` (deletable, rebuildable)
- System state: `_system/` (sessions, providers, settings, audit)

## Conversation Format

Conversations use `formatVersion: 1` Markdown with:
- YAML front matter (exactly 4 keys: `formatVersion`, `title`, `createdAt`, `updatedAt`)
- HTML comment delimiters for messages: `<!-- cc:user id=... -->`
- Four block types: `system`, `user`, `reasoning`, `assistant`

See contracts §3 for the complete specification. The format is frozen once Phase 3 ships.

## API Conventions

- JSON only (except SSE and attachment upload/download)
- Strict request schema validation (Zod), unknown fields rejected
- Explicit response DTOs; internal records never spread into responses
- Canonical error contract: `{ "error": { "code": "...", "message": "...", "details": {} } }`
- Cross-user access returns 404 (never 403)

See contracts §5 for details.

## Testing

- Unit tests: Vitest
- HTTP tests: Supertest
- E2E tests: Playwright (from Phase 6)
- Property-based tests: fast-check (for parser/serializer)

Every invariant must have a test that fails when broken. Run the full suite 10x to check for flakiness.

## Code Style

- TypeScript strict mode
- ESLint 9 flat config
- Prettier 3
- No `useRef` "run once" flags to defeat React Strict Mode
- No retries or sleeps to mask races in tests
- Structured logs, never include secrets at default level

## Common Commands

```bash
npm run dev           # Start dev server (client + server)
npm run build         # Build for production
npm test              # Run tests
npm run typecheck     # TypeScript check
npm run lint          # ESLint
npm run format        # Prettier format
npm run verify        # Full verification (build + smoke test)
```

## Phase-Specific Notes

Each phase has its own prompt in `.Phases/`. Read the phase prompt, the contracts, and `ARCHITECTURE.md` before starting work.

### Current Phase: None (repository initialized)

Start with Phase 1: `.Phases/phase-01-foundation.md`
