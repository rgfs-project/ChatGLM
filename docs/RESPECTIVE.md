# Build Retrospective — What Actually Happened

> Analysis of build commit history (Dec 19-20, 2026).
> Revised after user feedback: the design changes were user-directed, not AI drift.

---

## The Real Story

The plan captured design decisions at a point in time. During the build, the user's preferences evolved — they wanted Apple-style options, graphite, cream backgrounds, outlines, seams. The build followed the user's real-time direction, not the stale plan.

**The plan wasn't wrong. It was just overtaken by events.**

---

## What the Plan Got Right

- **Architecture**: Markdown-canonical storage, single-process, provider abstraction — these were followed
- **Security model**: SSRF, CSRF, auth — the server-side fixes in commits show these were taken seriously
- **Invariant-driven thinking**: The concept was sound even if not formally tracked

## What Changed

| Plan Said | User Actually Wanted | Result |
|-----------|---------------------|--------|
| Zero borders, flat design | Apple-style, outlines, seams | 15+ style commits exploring the space |
| AI company references | Apple/macOS patterns | Blue accents, notification toasts |
| Icon rail sidebar | Expanded sidebar with labels | Sidebar geometry went through iterations |
| Phase-gated development | Direct to main, iterative | No phase branches or tags |
| Extensions after core | Features as they came up | ZIM, image viewer, command palette built early |

---

## The Technical Mistakes (These Are Real)

These aren't about preferences — they're about engineering gaps:

### 1. No SSR / Server-Rendered Shell

The older apps use `ssr: true` in `react-router.config.ts`. The server loader in `app-layout.tsx` validates the session and pre-loads conversations, models, preferences, and profile into the page via TanStack Query dehydration. The first paint already has the sidebar and composer.

The current build is browser-only. The page arrives empty and fills in. This caused **8+ flicker/boot fix commits**:

```
94b7fcfb  stop reloads and conversation switches from flashing
077aa8a4  stop boot screen impersonating a letter
ad167158  keep silent server on boot screen, not sign-in form
b6eb033c  stop boot wordmark and admin skeletons from flashing
a3fcf350  finish the flicker fix
4e9163f8  cut the send scroll, paint cold admin rows at once
5dfdd90b  a dialog is there or not, never fading in
c8981a6d  paint the app frame before the bundle
```

**Fix**: Either adopt SSR or inject session/chat data into `index.html` at serve time. Both are architectural changes, not patches.

### 2. No Intent Prefetch

The older app has `app/lib/prefetch.ts` — 120ms hover delay, max 2 in-flight, cancels on leave. Hovering a conversation warms the cache so the click lands on data.

The current build has a smaller per-section cache (`useResource.ts` in `a3fcf350`) but no hover-intent prefetch. This causes the blank pane when opening a settings section for the first time.

**Fix**: Port the prefetch pattern — `prefetch(path)` with 120ms delay, max 2 in-flight, called on pointer rest or keyboard focus.

### 3. Dialog Close Animation

The older app's dialogs have zero open/close animation — they're simply there or not. The current build removed the fade-in (`5dfdd90b`) but still fades out on close (`overlays.css:291-300`).

**Fix**: Remove `.modal-backdrop.is-closing` and `.modal.is-closing` transitions. Unmount at once on close.

### 4. Concurrent Initial Load (Already Done)

The older browser-only app loads session, chats, and models concurrently in `Root.tsx`. The current build already does this in `App.tsx:24-27`. ✅

### 5. Pre-paint Theme (Already Done)

Both the older app and the current build set theme before first paint via inline script in `index.html`. ✅

---

## UI Clutter Audit

Ran `ui-clutter-check` skill against the codebase and preview screenshots. Findings:

### Nested Containers
| Location | Issue | Fix |
|----------|-------|-----|
| Settings dialog | Modal → panel → nav + stacked cards (3 levels) | One panel, dividers between sections |
| Chat view | Sidebar card → rows; bubble → nested code block | Assistant messages on background, no bubble |
| `SettingsList.tsx` | `SettingsGroup` → `panel` → rows | Dividers instead of panel container |

### ALL-CAPS Labels
| Location | Issue | Fix |
|----------|-------|-----|
| Settings dialog | Section group headers in ALL-CAPS | Sentence case ("Account" not "ACCOUNT") |

### Dot Separators
| Location | Issue | Fix |
|----------|-------|-----|
| `ModelSelector.tsx:48` | `metaParts.join(' · ')` — "128K tokens · No vision" | Separate labeled lines or chips |
| `ModelSelector.tsx:89-91` | `' · stale'`, `' · unavailable'` appended to name | Separate status indicator |

### Too Many Colours
| Metric | Count | Target |
|--------|-------|--------|
| Unique hex values in `tokens.css` | 35 | ~15 |
| CSS custom properties | 115 | ~40 |
| Blue shades | 4 | 2 |
| Red shades | 5 | 3 |

**Fix**: 3 shades per color family: super-light, regular, super-dark. No in-between values.

### Bonus Findings
- **Stale comment**: `tokens.css` says "warm orange" but accent is `#0a84ff` (blue)
- **Shadows present**: `--shadow-pop` and `--shadow-modal` despite "flat design" direction
- **No excessive subheaders**: Heading hierarchy is clean ✅

### Screenshot Evidence

**Screenshot 1 — Settings dialog**: Reasonably clean. Section headers in sentence case (good). Some nesting: modal → rail + content panel → user rows.

**Screenshot 2 — Chat view (CRITICAL COLOR CLASH)**:

| Region | Color |
|--------|-------|
| Sidebar | Bright green |
| Title bar | Brown/olive |
| Chat area | Dark red/maroon |
| Composer | Blue |
| User bubble | Dark red (same as chat area, no contrast) |

Four completely unrelated background colors on one screen. Likely a theme token bug or hardcoded values outside the token system.

**Fix**: Every background must derive from `--bg`, `--surface-1`, or `--surface-2`. No component introduces its own hue.

### UI Element Map

```
┌──────────────┬──────────────────────────────────┐
│              │  Title Bar                       │
│  Sidebar     ├──────────────────────────────────┤
│              │                                  │
│              │  Chat Area (scrollable)          │
│              │                                  │
│              ├──────────────────────────────────┤
│              │  Composer (fixed bottom)         │
└──────────────┴──────────────────────────────────┘
```

| Region | Elements |
|--------|----------|
| **Sidebar** | App title + toggle, New chat, Search, "Chats" header, conversation rows (hover `···` menu), user avatar + name |
| **Title Bar** | Conversation title (left), actions menu `···` (right) |
| **Chat Area** | Assistant messages (left, no bubble), user messages (right, bubble), code blocks, reasoning |
| **Composer** | `+` attach, text input, model selector + chevron, send button (circle, up-arrow) |

All four regions use the same 3-tier surface system. No exceptions.

---

## Findings from Prior Analysis Session

### Root Cause: Server Rendering vs Browser-Only

The older apps didn't flicker because the **server rendered them**. The page arrived as a finished screen — session checked, chats loaded, models loaded, open chat loaded — all before the first paint.

The current build renders only in the browser. The page arrives empty and fills in. Moving to SSR is a bigger rebuild, not a quick fix.

### Missing Pattern 1: Intent Prefetch

The older app started loading after the pointer rested on an item for **120ms**. Max 2 in-flight, cancels if pointer leaves. A click landed on data that was already there.

The current build doesn't have this. It's the fix for the first-open blink in settings.

### Missing Pattern 2: Dialogs With No Animation

The older app's dialogs simply appeared and disappeared. The current build dropped the fade-in but **still fades on close**.

### Action Prompt (Ready to Execute)

```
Port two no-flicker patterns from the older app:

1. Intent prefetch: add exported prefetch(path) to src/lib/useResource.ts
   that fills its cache (skip if cached, max 2 in flight). In SettingsDialog's
   section rail, call after 120ms pointer rest or keyboard focus (cancel on
   leave). Also prefetch /api/admin/settings, /api/models, /api/admin/providers,
   /api/admin/users once when dialog opens for admin. First open should paint
   rows, not skeleton.

2. Dialog without animation: remove .modal-backdrop.is-closing and
   .modal.is-closing transitions in overlays.css. In Modal.tsx, unmount at
   once on close (usePresence duration 0 for Modal only). Leave palette and
   media viewer alone.

Change nothing else. Add client tests for both. Run npm test and
npm run typecheck. Report and STOP.
```

---

## Design Consistency Requirements

The build AI must define ALL design tokens BEFORE writing any UI code.

### Pre-Build Checklist

| Token Category | Requirement |
|----------------|-------------|
| **Colors** | 3 shades per family: super-light, regular, super-dark |
| **Button sizes** | Define ALL sizes upfront (sm, md, lg) |
| **Text sizes** | Define the full type scale (xs through xl) |
| **Spacing** | Define the spacing scale (all steps) |
| **Border radius** | Max 3 values (sm, md, full) |
| **Icon sizes** | Define icon dimensions (sm, md, lg) |
| **Control heights** | Consistent interactive element heights |

### Rules

1. **No hardcoded values** — every color, size, spacing value is a CSS custom property
2. **No new tokens mid-build** — add to the token file first, then use
3. **Consistent element sizing** — same type = same height; same class = same size
4. **One accent color** — links, focus rings, primary actions only
5. **3 shades per color: super-light, regular, super-dark** — no in-between values
6. **All scales chosen beforehand** — spacing, type, sizing, radius. No intermediate values mid-build
7. **Don't overexplain in UI text** — the user is an expert. No tooltips, helper text, onboarding hints
8. **Simplicity over complexity** — fewer buttons, fewer options, fewer panels
9. **Minimal words in UI** — icons over labels. Single words over phrases. "Delete" not "Delete conversation"

### Enforcement

The AI must show the token file before writing components. If it doesn't exist, the AI stops and creates it first.

---

## First Paint and Loading — No-Flash Rules

### Static App Frame
- `index.html` contains a static app frame (rail, title bar, empty main) matching the React shell's markup
- A test renders the shell and compares it to `index.html` — they cannot drift
- No centred wordmark or boot screen

### CSS Loading
- All CSS needed by the frame is linked in `index.html`'s `<head>`, after the inline theme script
- Never import app CSS only from `main.tsx`

### Theme Before Paint
- Inline theme script sets `data-theme`, `color-scheme`, and html background before any stylesheet loads

### Auth Unknown State
- While auth is "unknown", render the neutral frame only
- Never render sign-in form or signed-in UI until session resolves
- Network errors and 5xx on session check retry behind the frame
- Only a 401 shows sign-in

### Loading States
- Every loading state (skeletons, "Loading…" notes, placeholder rows) gated by `useDelayedFlag(…, 200)`
- Data arriving within 200ms paints with no loading frame

### Data Caching
- `useResource` keeps last good data per path, starts from it on remount, refetches in background
- Admin GET paths prefetched when settings dialog opens

### Dialog Animation
- Dialogs already open on page load render with no enter animation
- Only user-initiated opens animate

### Motion Preservation
- Keep smooth scroll on send as specified
- A motion fix may not remove specified motion

### INV-32: No Flash States
No screen state lasts one or two frames on cold load, reload, conversation switch, settings section switch, or opening settings. Enforced by a Playwright frame sampler that fails on any DOM state visible for fewer than 3 consecutive frames.

---

## Required Skills for Build AI

The build AI must load and apply these skills during planning, before writing code:

| When | Skill | What It Catches |
|------|-------|-----------------|
| Before UI work | `ui-clutter-check` | Nested containers, ALL-CAPS, dot separators, too many colors |
| Before UI work | `frontend-design` | AI-generated design tells, typography defaults |
| Before UI work | `accessibility-review` | WCAG violations, contrast, focus management |
| Before coding | `architecture` | ADR for tech choices, trade-off documentation |
| Before coding | `system-design` | Requirements, scaling, component boundaries |
| Before coding | `testing-strategy` | Test pyramid, coverage gaps |
| During coding | `code-review` | Security, performance, correctness |
| Before ship | `deploy-checklist` | Pre-deployment verification |
| After issues | `debug` | Structured debugging, root cause |
| After issues | `tech-debt` | Prioritized remediation |

**Enforcement**: Add this table to the build repo's README.md or guidance file so every session reads it first.

---

## What the Next Session Should Do

### Immediate:
1. Port intent prefetch — 120ms hover, max 2 in-flight
2. Remove dialog close animation — unmount at once

### Architectural:
3. SSR or data injection — if reloads should show the finished screen

### Process:
4. Accept that the plan evolves — update it when direction changes
5. Design tokens live with the code, not in a separate repo

---

## Lessons

| Lesson | Detail |
|--------|--------|
| Plans are snapshots | Preferences evolve during building. Update the plan. |
| SSR prevents flicker | Browser-only apps always have some load-in. |
| Prefetch is cheap UX | 120ms hover eliminates perceived latency. |
| Dialogs don't need animation | "There or not" is faster and cleaner. |
| Separate plan/build repos create drift | The plan becomes stale immediately. |
