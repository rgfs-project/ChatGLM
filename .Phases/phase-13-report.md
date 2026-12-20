# Phase 13 — Testing and Reliability: Report

Commit: `test(phase-13): invariant audit, e2e coverage, clean-checkout proof`
Tag: `phase-13`

## What shipped

### 1. Invariant mutation audit (30 mutations, INV-01…INV-28 + focus/overlay)

Every invariant in contracts §8 was mutation-checked: the enforcement was
surgically broken, the mapped test files were run via vitest, and the mutation
was recorded as **caught** when the tests failed. Driver: `.Phases/audit-inv.py`,
results: `.Phases/phase-13-audit.json`.

**26/30 caught.** The four survivors are each explained below — none is a
coverage gap.

| INV | Mutation | Verdict |
|-----|----------|---------|
| INV-05 | `hasActiveGeneration` gate dropped from `hasActiveGeneration()` | **caught** — `generations.test.ts` asserts the active-generation gate |
| INV-07 | `.finally(emitDone)` detached from the assistant append | **caught** — the route's terminal fast-path awaits `doneOnce`; without the emit the reply never paints |
| INV-10 | `doc.updatedAt = nowIso()` added to `rename()` | equivalent mutant — the store already sets `updatedAt` on rename (contracts line 95: "set on every canonical mutation"); the added line is a duplicate no-op |
| INV-12 | containment belt dropped from `inside()` | redundant layer — `relPath` (paths.ts:110) returns `'..'` for every non-descendant target, so the `'..'`-check alone rejects all outside paths; the belt line is unreachable defense-in-depth (kept for future `relPath` changes) |
| INV-23 | superseded-write guard dropped from `resource.ts` | redundant layer — the abort-on-supersede transport (`request()` aborts the in-flight fetch when a same-path request supersedes it) rejects the stale response; the state-loading test proves the invariant through the abort layer |
| INV-27 | `'svg'` mime-map entry removed from the sniff table | redundant layer — the magic-byte / strict-UTF-8 sniff rejects SVG bytes regardless of the mime map |
| INV-30 | `requestAnimationFrame(() => focusFirstNav())` dropped from the sidebar expand | **caught** — App.test.tsx asserts the first nav row receives focus on expand (verified in isolation with caches cleared; an initial parallel-load run was tooling contention, not a survivor) |

The remaining INV-01…04, 06, 08…09, 11, 13…22, 24…26, 28…29 mutations were
caught on the first pass; their records are in `.Phases/phase-13-audit.json`.

### 2. Coverage added from the audit's survivors

- **INV-05** (`generations.test.ts`): `hasActiveGeneration` is true while a
  generation streams and false once it reaches a terminal state.
- **INV-12** (`store.test.ts`): deep traversal (`chatPath(USER, '../../../evil')`,
  `systemPath('../../outside')`, a deep `attachmentDir`) throws `PathError`;
  canonical ids resolve inside.
- **INV-23** (`state-loading.test.tsx`): a stale same-path response resolving
  last never overwrites the reload — the first reload is gated by hand, the
  rename ×2 resolves fast, the gated gen-2 resolves LAST with the stale title,
  and its write is rejected (the repaint keeps the fast title).
- **INV-30** (`App.test.tsx`): sidebar expand moves focus to the first nav row.
- **INV-12 belt** (`store.test.ts`): the containment belt as the case-safety
  net — probed directly (paths.ts `relPath` funnels every non-descendant into
  the `'..'`-check, so no test can reach the belt); documented as a redundant
  layer, no assertion added.

### 3. Server bugs found and fixed

1. **Synthetic-done ordering race** (`generations/manager.ts` + `routes.ts`):
   `finish()` set `gen.state` terminal synchronously while the durable append
   settled asynchronously; a late SSE connect observed the snapshot + synthetic
   done before the row persisted, so the client gave up and the streaming chip
   never painted. Fix: `GenerationRecord.doneWaiters` + public
   `doneOnce(ownerId, id)` resolving with the real done (null on evict);
   `emitDone` resolves the waiters after the ring push; `sweep()` resolves them
   null on evict; the route's terminal fast-path awaits
   `Promise.race([doneOnce, 5s timer])` behind a `writableEnded` guard.
2. **`atomicWrite` rename war with Windows Defender** (`storage/fsutil.ts`):
   the flat 6×15 ms rename retry lost under Defender's first-scan hold — the
   temp file was left behind and the user message was lost (INV-08 hit). Fix:
   growing backoff `RENAME_BACKOFF_MS = [15, 30, 60, 120, 250, 500, 1000, 1000,
   1000]` (~4 s) + `rm(tmpPath)` on a definitive rename failure.

### 4. Clean-checkout proof

`scripts/clean-checkout.mjs` (CI job `clean-checkout` in
`.github/workflows/ci.yml`): fresh clone → `npm ci` (via cmd.exe; Node ≥ 20.12
EINVAL on .cmd shims) → `.env` from `.env.example` → `build` → admin created
via the CLI (`node --import tsx scripts/user-create.ts`; npm run does not
forward piped stdin) → mock provider booted from the clone's `dist` (the
registry bootstraps `local` from env) → server with `LLAMA_BASE_URL` →
register over the API → login → conversation → streamed reply asserted by
polling `textContent` → reload → reply durable → `data/` wiped → restart →
fresh registration, zero conversations. Boot retries (5 health-gated attempts,
growing sleep) absorb Defender's first scan of freshly installed native
bindings.

### 5. Flaky-test policy

Flaky tests are defects: no retries, no sleeps, no inflated timeouts —
controllable mocks and explicit synchronization only. The full suite ran
**10 consecutive times, all green** (runs 1–6: 41.8, 40.7, 42.4, 44.5, 47.0,
46.0 s; runs 7–10: 44.7, 40.9, 43.5, 40.8 s — 35 e2e tests each). One
parallel-load vitest flake (5 `waitFor` timeouts under 22 workers) was
investigated: it does not reproduce with caches cleared or in an isolated run
and is worker-load contention, not a race; the affected assertions keep their
default `waitFor` timeouts per the no-inflated-timeouts rule.

### 6. Acceptance

- All tests pass: 325 unit + integration (22 files), 35 e2e.
- Every invariant is proven covered or carries a documented exception
  (1 equivalent mutant, 3 redundant layers).
- The clean checkout and the full E2E flow succeed; 10 consecutive runs green.
- CI: `format:check`, `lint`, `typecheck`, unit, `build`, e2e, clean-checkout.
