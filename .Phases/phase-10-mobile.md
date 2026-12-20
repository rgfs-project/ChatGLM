# Phase 10 — Mobile

Read `VIBE.md`, `.Phases/00-contracts.md`, and `ARCHITECTURE.md`. Follow the workflow in contracts §10.

## Goal

Make the interface responsive by design, not by shrinking the desktop layout.

## In scope

- **Sidebar**: below the breakpoint, a modal drawer with a backdrop, focus trap, Escape and backdrop dismissal, focus restored to the trigger, and background `inert`.
- **Composer**: stays reachable with the on-screen keyboard open. The transcript isn't hidden behind the keyboard. The page never becomes the scroll container. Prefer CSS (`dvh`/`svh`, `interactive-widget=resizes-content` in the viewport meta) over JS measurement. Use `visualViewport` only where CSS can't express it, and document why.
- **Viewport**: viewport meta, `env(safe-area-inset-*)`, dynamic viewport units.
- **Model selector and overlays**: usable at narrow widths (a bottom sheet or full-width popover), viewport-safe, never clipped.
- **Touch**: hit targets ≥ 44×44 CSS px; no hover-only functionality; no accidental swipe-to-dismiss.
- **Scrolling**: momentum scrolling in the transcript; no nested scroll traps; `overscroll-behavior` contained where a nested scroller exists.
- **Scroll intent is unchanged**: keyboard open/close and viewport resizes never count as the user scrolling away from the bottom.
- **Wide content**: code blocks and tables scroll inside themselves. The page has no horizontal scroll at any width.

## Checks (Playwright device emulation + component tests)
At a phone width (390×844), a tablet/intermediate width (820×1180 and the exact breakpoint ±1 px), and a wide desktop (1440×900):
drawer focus trap and restoration; composer visible with a simulated keyboard (a reduced visual viewport); orientation change; overlays at the viewport edges; no horizontal page scroll with wide code blocks; streaming while scrolled up keeps position; touch target sizes (automated check on interactive elements).

## Out of scope
Native packaging, offline/PWA, push notifications, final visual polish, uploads UI (Phase 11 handles its own responsive behavior).

## Acceptance
All gates pass, and the layout behaves intentionally at all three sizes. The phase report includes screenshots from the Playwright runs at each size.

Commit: `feat(phase-10): responsive layout and mobile interaction model`
Tag: `phase-10`

Deliver the phase report and **STOP**.
