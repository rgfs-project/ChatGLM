# ChatDS Plan Gap Analysis

> Generated from multi-skill review (architecture, system-design, frontend-design, testing-strategy, design-system, code-review, accessibility-review).
> Date: 2026-02-12

## Summary

| # | Gap | Skill | Severity | Addressed In |
|---|-----|-------|----------|-------------|
| 1 | No visual regression testing | Testing | 🟡 Major | Phase 7 update |
| 2 | Component state documentation | Design System | 🟡 Major | Phase 7 update |
| 3 | Z-index/breakpoint tokens | Design System | 🟢 Minor | Phase 14 update |
| 4 | Rate limiting delayed to Phase 12 | Code Review | 🔴 Critical | Phase 4 update |
| 5 | Focus management in SPA | Accessibility | 🔴 Critical | Phase 7 update |
| 6 | Streaming + WCAG 2.2.2 pause | Accessibility | 🔴 Critical | Phase 6 update |
| 7 | No load testing strategy | Testing | 🟡 Major | Phase 12 update |
| 8 | Dependency scanning automation | Code Review | 🟡 Major | Phase 1 update |
| 9 | Accent color could read as AI tell | Frontend Design | 🟢 Minor | Phase 14 update |
| 10 | Backup encryption strategy | Code Review | 🟡 Major | Phase 12 update |

---

## Gap 1: Visual Regression Testing

**Problem:** Playwright is introduced in Phase 6 for E2E, but no visual regression (screenshot comparison) strategy exists. UI changes in Phases 7-14 could silently break visual design.

**Fix — Phase 7 (Core UI):**
- Add Playwright screenshot comparison tests
- Capture baseline screenshots for: empty state, conversation with messages, streaming state, sidebar collapsed/expanded, mobile drawer
- Run visual diff on every PR
- Store baselines in `tests/visual-baselines/`

**New test file:** `tests/e2e/visual-regression.spec.ts`

---

## Gap 2: Component State Documentation

**Problem:** Components are described but states (hover, active, disabled, loading, error) are not systematically documented.

**Fix — Phase 7 (Core UI):**
- Create `docs/components/` directory
- Document each component with: variants, states, accessibility notes
- Required components: Button, Input, MessageBubble, Sidebar, Modal, Toast, Dropdown, Avatar
- Each doc follows the design-system skill format

**New files:**
- `docs/components/button.md`
- `docs/components/input.md`
- `docs/components/message-bubble.md`
- `docs/components/sidebar.md`
- `docs/components/modal.md`
- `docs/components/toast.md`
- `docs/components/dropdown.md`

---

## Gap 3: Z-Index and Breakpoint Tokens

**Problem:** Z-index scale and breakpoint tokens are not defined. Overlays, modals, and toasts need predictable stacking.

**Fix — Phase 14 (Visual Polish):**
- Define z-index scale in design tokens:
  ```css
  --z-base: 0;
  --z-dropdown: 100;
  --z-sticky: 200;
  --z-overlay: 300;
  --z-modal: 400;
  --z-popover: 500;
  --z-toast: 600;
  --z-tooltip: 700;
  ```
- Define breakpoint tokens:
  ```css
  --bp-sm: 480px;
  --bp-md: 768px;
  --bp-lg: 1024px;
  --bp-xl: 1440px;
  ```

---

## Gap 4: Rate Limiting Timing (CRITICAL)

**Problem:** Rate limiting is planned for Phase 12 (Security Hardening), but authentication (Phase 4) needs rate limiting on login/register from day one. Delaying to Phase 12 leaves auth endpoints unprotected for 8 phases.

**Fix — Phase 4 (Auth):**
- Add basic rate limiting to auth endpoints in Phase 4:
  - Login: 5 attempts per 15 minutes per IP + per username
  - Register: 3 attempts per hour per IP
  - Password change: 3 attempts per hour per user
- Use in-memory rate limiter (single-process compatible)
- Full rate limiting strategy (generations, uploads, admin) remains in Phase 12
- Add invariant: INV-29: Auth endpoints are rate-limited from Phase 4

**Updated invariant count:** 28 → 29+

---

## Gap 5: Focus Management in SPA (CRITICAL)

**Problem:** Single-page application route changes, modal opens, and sidebar toggles need explicit focus management. Not mentioned in any phase.

**Fix — Phase 7 (Core UI):**
- Add focus management requirements:
  - Route changes: focus moves to main content heading
  - Modal open: focus trapped inside, returned to trigger on close
  - Sidebar toggle: focus moves to first nav item when expanded
  - Conversation switch: focus moves to transcript
  - Generation complete: focus stays put (no theft)
- Add `FocusManager` utility module
- Test with keyboard-only navigation

**New invariant:** INV-30: Focus is managed on all route changes and overlay interactions

---

## Gap 6: Streaming + WCAG 2.2.2 Pause (CRITICAL)

**Problem:** Streaming text and the "Thinking" shimmer animation are auto-updating/moving content. WCAG 2.2.2 requires a pause mechanism for content that moves or auto-updates.

**Fix — Phase 6 (Production Streaming):**
- `prefers-reduced-motion: reduce` must fully stop:
  - Thinking shimmer animation → static text
  - Streaming cursor blink → hidden
  - Auto-scroll during streaming → disabled (user controls scroll)
- Add a "pause animations" toggle in settings (respects and overrides OS setting)
- Streaming text itself is not "moving" (it's appended), but the UI must not auto-scroll when reduced motion is on

**Updated Phase 6 acceptance:** Reduced motion fully disables all non-essential animation

---

## Gap 7: Load Testing Strategy

**Problem:** Single-process architecture has limits (SSE connections, concurrent generations). No load testing strategy to find breaking points.

**Fix — Phase 12 (Security Hardening):**
- Add load testing with k6 or Artillery:
  - SSE connection limits (target: 100 concurrent per user, 500 global)
  - Concurrent generation limits
  - Memory usage under load
  - File descriptor limits
- Document breaking points and error behavior
- Add to CI as optional (not blocking) job

**New script:** `npm run test:load`

---

## Gap 8: Dependency Scanning Automation

**Problem:** `npm audit` is manual. No automated dependency update PRs or vulnerability alerting.

**Fix — Phase 1 (Foundation):**
- Add Dependabot configuration (`.github/dependabot.yml`):
  - Weekly npm dependency updates
  - Grouped PRs for dev vs prod dependencies
  - Auto-label for easy filtering
- Add CodeQL analysis to CI
- Add `npm audit --omit=dev` to CI (blocking on critical/high)

**New file:** `.github/dependabot.yml`

---

## Gap 9: Accent Color Selection

**Problem:** Default AI-generated designs cluster around near-black + acid green or vermilion accents. Mistral orange (`#FF6B35`) could read as the "vermilion accent" tell.

**Fix — Phase 14 (Visual Polish):**
- Evaluate accent color candidates against AI-design-tell patterns
- Candidates to evaluate:
  - Muted teal (`#2DD4BF` desaturated)
  - Warm amber (`#F59E0B` desaturated)
  - Soft indigo (`#818CF8` desaturated)
  - Forest green (`#4ADE80` desaturated)
- Test against: colorblind simulation, contrast ratios, "does this look AI-generated?" test
- Document final choice with rationale

---

## Gap 10: Backup Encryption Strategy

**Problem:** `providers.json` contains API keys. Backups documented as "treat as secret" but no encryption strategy.

**Fix — Phase 12 (Security Hardening):**
- Document backup encryption options:
  - `age` (recommended) — simple, modern encryption tool
  - `gpg` — traditional, widely available
  - Full-disk encryption — OS-level
- Provide `scripts/backup.sh` that optionally encrypts:
  ```bash
  # Creates encrypted backup
  tar -czf - data/ | age -r age1... > backup.tar.gz.age
  ```
- Document restore procedure with decryption
- Add to README backup section

**New file:** `scripts/backup.sh`

---

## Updated Invariant Register

| ID | Invariant | Phase | Source Gap |
|----|-----------|-------|-----------|
| INV-29 | Auth endpoints are rate-limited | 4 | Gap 4 |
| INV-30 | Focus is managed on route/overlay changes | 7 | Gap 5 |
| INV-31 | Reduced motion fully stops non-essential animation | 6 | Gap 6 |

**Total invariants:** 28 → 31

---

## Phase Updates Summary

| Phase | Updates |
|-------|---------|
| 1 | Add Dependabot, CodeQL, npm audit in CI (Gap 8) |
| 4 | Add auth rate limiting (Gap 4) |
| 6 | Add reduced-motion full stop for streaming (Gap 6) |
| 7 | Add visual regression, component docs, focus management (Gaps 1, 2, 5) |
| 12 | Add load testing, backup encryption (Gaps 7, 10) |
| 14 | Add z-index/breakpoint tokens, accent color evaluation (Gaps 3, 9) |
