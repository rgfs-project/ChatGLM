# New web UI: plan

Sources: the ChatDS-Plan spec (`.Phases/`, `docs/DESIGN.md`, its retrospective) and the server as it exists in this repository.

## 1. Decisions where the sources disagree

| Topic | Older text | This plan follows |
|---|---|---|
| Look | `DESIGN.md`: no borders, no shadows, icon rail | The retrospective (later, user-directed): Apple-like, graphite and cream, one blue accent; flat (tonal fills, no borders, regular weights, per mockup review), labelled sidebar that can collapse to a rail |
| Scrolling | Phase 7: auto-follow while pinned | `.Phases/instructions.md`: on send, push the user message to the top and do not follow the stream |
| Composer | `DESIGN.md`: ProseMirror or contenteditable | A `textarea`. No phase needs rich text |
| Theme script | Inline in `<head>` | External blocking file. The production CSP is `script-src 'self'`, which blocks inline scripts |
| Workflow | Contracts §10: `phase-N` branches and tags | One working branch, one commit per milestone |

The no-flash rules (static frame, 200 ms loading delay, INV-32) come from this repository's copy of the retrospective. The uploaded copy does not have them. They are kept.

## 2. Screens

- **Sign in / create account.** A closed registration shows the server's `REGISTRATION_CLOSED` error.
- **Chat.** Sidebar (new chat, conversation list, account), title bar (rename, delete), transcript, composer (attach, text, model, send or stop).
- **Account dialog.** Password, theme (system, light, dark), log out.
- **Admin dialog.** Users, providers, models, settings, maintenance.

UI text is minimal: short labels, title case for headings and buttons, no helper text, no dot separators. The empty chat reads "Where Should We Begin?".

## 3. Stack and structure

React 19, Vite, TypeScript, `react-markdown` with `remark-gfm`, `lucide-react`. Plain CSS with tokens. A syntax highlighter is loaded only when a code block appears. No state library and no component kit.

```text
src/client/
  main.tsx  App.tsx
  styles/    tokens.css  base.css  one file per feature
  lib/       api  resource  sse  scroll  focus  prefetch
  ui/        Button  Input  Modal  Menu  Toast  Sheet
  shell/     Sidebar  TitleBar  ErrorBoundary
  auth/      chat/  composer/  attachments/  account/  admin/
public/theme.js
```

No file should grow like the old 54 kB `App.tsx`.

**As built:** the client behaviour (state, streaming, uploads, auth, `api.ts`, `resource.ts`, `focus.ts`, `Markdown.tsx`) and its tests were restored from the commit before the UI was removed. Styles, tokens and the shell's views were rewritten to the approved mockup, and `scrollIntent.ts` was replaced by the push-up behaviour in `chatView.ts`. Visual baselines and `e2e/visual.spec.ts` were not restored (they were Windows captures of the old design).

## 4. Tokens (written before any component)

- Colour: three shades per family (grey, blue, red). Surfaces are `--bg`, `--surface-1`, `--surface-2`. Light is cream, dark is graphite.
- Type: system fonts, 13, 15, 17, 24 px. Prose width 70ch.
- Space: 4, 8, 16, 24, 32, 48, 64.
- Radius: 6, 10, full. Icons: 16, 20, 24. Controls: 36 px, 44 px on touch.
- Z-index and breakpoints as in Phase 14. Drawer below 820 px, as before.
- Outlines and focus rings meet 3:1. Text meets 4.5:1. Both themes.

## 5. Behaviour rules

**First paint.** `index.html` holds a static copy of the shell, with a test that it matches React's. Auth starts as `unknown` and shows only that frame. Session, conversations and models load together. Loading states appear after 200 ms. Network errors on the session check retry; only 401 shows sign in. A 401 mid-use keeps the draft.

**Sending.** The message appears at once and is reconciled with the server id, or rolled back. A spacer (transcript height minus user message and live reply, never negative) keeps the message at the top. "Jump to latest" covers long replies.

**Streaming.** SSE with `Last-Event-ID`; handle `resync`; reload resumes through `activeGenerationId`. Stop calls cancel. Leaving the page never cancels.

**Reasoning.** Collapsed. The summary shimmers "Thinking" until the first answer token, then reads "Thought for Ns". After a reload it reads "Thought", because the duration is not stored.

**Accessibility.** One polite announcer for start and end of a reply. Managed focus. Reduced motion stops the shimmer and smooth scroll.

**Mobile.** Drawer with focus trap, `dvh` and safe areas, 44 px targets, no page scroll, model picker as a bottom sheet.

**Attachments.** Button, drop and paste; progress and remove; image thumbnails and viewer; collapsible text preview; missing-file placeholder; models without vision are flagged.

**Prefetch.** After 120 ms of hover or focus, at most two in flight. Dialogs open and close without animation.

## 6. Milestones

Each ends with format, lint, typecheck, tests, build and `verify` passing.

| # | Delivers | Check |
|---|---|---|
| 0 | Fix the three failures already on the branch (lint, format, INV-12 test) | CI green |
| 1 | Toolchain, tokens, theme, static shell, primitives, Playwright and CI job | Frame test, CSP has no violations |
| 2 | Auth, session states, account dialog | Cold load, expiry |
| 3 | Sidebar, conversations, safe Markdown, malformed state | XSS payloads, 200-message scroll |
| 4 | Composer, model picker, streaming, reasoning, push-up scroll | Spacer maths, label switch, resume after reload |
| 5 | Mobile | 390, 820 and 1440 px |
| 6 | Attachments and preview | Upload, reload, rejected types |
| 7 | Admin | Admin flows, no secrets shown |
| 8 | Polish and proof: axe in both themes, frame sampler, restored `clean-checkout`, docs | All gates |

## 7. What the server cannot support yet

These are left out of the UI. Each needs server work first.

- **Tool activity (Phases 16, 17).** A live `tool` SSE event and a sources footer exist. There is no stored `tool` block, and adding one conflicts with the frozen four-block format (contracts §3). The UI shows tool activity live and keeps the footer after reload.
- **Search controls.** No API for a per-conversation or admin search switch, domain lists, or Kiwix archive toggles.
- **Message actions.** No regenerate, edit or rating routes. The UI offers copy only.
- **Math.** `DESIGN.md` mentions KaTeX but no phase asks for it. Deferred.
