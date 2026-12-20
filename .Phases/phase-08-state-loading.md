# Phase 8 — State and Loading

Read `VIBE.md`, `.Phases/00-contracts.md`, and `ARCHITECTURE.md`. Follow the workflow in contracts §10.

## Goal

Review and harden the existing client state and loading architecture. Improve it; don't rewrite it without a reason you can state.

## In scope

- **Concurrent cold start**: session, conversation list, and models load in parallel wherever they don't depend on each other (render-as-you-fetch). The session check must not serially gate requests that can safely race; if the others 401, they're discarded when the session resolves as unauthenticated.
- **Auth state**: explicit `unknown` state. No authenticated or unauthenticated UI flashes during load.
- **Stable shell**: the app shell doesn't remount on navigation or auth refresh.
- **Request lifecycle**: one shared mechanism (an established library such as TanStack Query, justified, or one coherent hand-rolled layer) that provides request ownership, abort on supersession, deduplication of identical in-flight requests, and stale-response rejection (INV-23). No per-component variants. No `useRef` run-once flags to defeat Strict Mode.
- **Optimistic updates**: the user message is shown immediately with a client-temporary id and reconciled to the server's `userMessageId` from the `202`. On failure, it's rolled back with an error. There is no second persistent source of truth.
- **Session expiry mid-use**: any 401 moves auth to `unauthenticated` once, preserves the composer draft in memory, and returns to the same conversation after re-login.
- **Error boundaries** at the shell, sidebar, and transcript levels, with retry.
- **Empty states**: no conversations, no models available, all providers unavailable.

## Required tests
Tests must show behavior, not just that requests were made:
- cold concurrent load (assert overlapping request timings with a controllable mock server);
- hard reload;
- slow network;
- reordered responses (an older response resolving last never wins);
- rapid conversation switching and rapid model switching;
- Strict Mode double-mount causes no duplicate mutations;
- optimistic reconcile and rollback;
- session expiry mid-use;
- error boundary recovery;
- empty states.

Add Playwright coverage for rapid switching and slow-network cold load.

## Out of scope
New product features. If a missing server capability blocks correct behavior, document it rather than adding it.

## Acceptance
All gates pass. The phase report includes timing evidence of concurrent loading. `ARCHITECTURE.md` documents the client data layer and INV-23.

Commit: `feat(phase-8): resilient client state, loading, and request lifecycle`
Tag: `phase-8`

Deliver the phase report and **STOP**.
