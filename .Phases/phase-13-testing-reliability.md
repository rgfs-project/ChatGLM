# Phase 13 — Testing and Reliability

Read `VIBE.md`, `.Phases/00-contracts.md` (especially §8), and `ARCHITECTURE.md`. Follow the workflow in contracts §10.

## Goal

Complete the behavioral coverage, close every gap in the invariant register, and prove the app works from a clean install. Tests have been written in every phase; this phase audits and completes them. It isn't where testing starts.

## Invariant audit (do this first)
- For every INV-01 to INV-28 in contracts §8, confirm the `ARCHITECTURE.md` table points to at least one test that **fails when the invariant is broken**. Prove it by temporarily breaking the enforcement (mutation-style) and observing the failure. Record the result for each invariant in the phase report.
- Optionally run a mutation-testing tool (e.g. Stryker) on the parser/serializer, the state machine, and the path module. Report the scores.

## Coverage to confirm or add

**Unit**: Markdown round-trips (example + property-based), delimiter/escaping/front-matter/version rules, timestamp ownership, index build/rebuild, locking, atomic writes, deletion, provider behavior and error normalization, reasoning handling, prompt assembly and truncation, generation state machine, races, attachment sniffing.

**Integration**: auth, authorization, isolation, conversation CRUD, restart, concurrent writes, providers/models, streaming, reconnect/replay/resync, provider failures, missing/corrupt/stale index, malformed conversation handling, attachments lifecycle and reconciliation, admin.

**E2E (Playwright)**: login; create conversation; send; streaming; reload during generation; SSE disconnect/reconnect; provider failure; server restart mid-generation (→ `interrupted`); multiple users in separate browser contexts; rapid navigation and model switching; slow network; empty states; expired session; long conversations and scroll behavior; attachments; persistence recovery after deleting `index/`.

Explicitly assert the **absence** of: duplicate replies, lost replies, duplicated errors, stale overwrites, race corruption, loading cascades, authorization leaks, and persistence loss.

## Clean-checkout proof
A script (and CI job) that, from a fresh clone: `npm ci` → writes `.env` from `.env.example` → `build` → creates an admin with the CLI → `start` → runs a full conversation through the real HTTP + browser boundary against the mock provider, with a temporary `DATA_DIR`. Deleting `data/` (except `.gitkeep`) returns the app to a clean initial state.

The default E2E provider is the deterministic mock. Live-provider E2E is opt-in via `LLAMA_BASE_URL`.

## CI
Runs `format:check`, `lint`, `typecheck`, unit, integration, `build`, `verify`, E2E, and the clean-checkout job.

## Reliability rules
Flaky tests are defects. No retries, no arbitrary sleeps, no inflated timeouts to hide synchronization problems. Use controllable mocks and explicit synchronization. Run the full suite at least 10 times in a row (e.g. `--repeat-each` for Playwright) and report the results.

## Out of scope
New features. Bug fixes needed to pass the tests are in scope and each is listed in the report.

## Acceptance
All tests pass; CI is green; every invariant is proven covered; the clean checkout and full E2E flow succeed; 10 consecutive runs are green. No race, duplication, stale-state, auth-leak, or persistence-loss defect remains without a documented exception.

Commit: `test(phase-13): invariant audit, e2e coverage, clean-checkout proof`
Tag: `phase-13`

Deliver the phase report and **STOP**.
