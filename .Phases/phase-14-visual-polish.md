# Phase 14 — Visual Polish

Read `VIBE.md`, `.Phases/00-contracts.md`, and `ARCHITECTURE.md`. Follow the workflow in contracts §10.

## Goal

Refine presentation and accessibility now that function, architecture, security, and tests are stable. This is not an architecture phase.

## In scope

- **Design tokens**: monochrome visual language (color, spacing, radius, shadow, and motion tokens), a light and a dark theme following `prefers-color-scheme`, with no theme flash on load (theme resolved before first paint).
- **Z-index scale**: `--z-base: 0`, `--z-dropdown: 100`, `--z-sticky: 200`, `--z-overlay: 300`, `--z-modal: 400`, `--z-popover: 500`, `--z-toast: 600`, `--z-tooltip: 700`.
- **Breakpoint tokens**: `--bp-sm: 480px`, `--bp-md: 768px`, `--bp-lg: 1024px`, `--bp-xl: 1440px`.
- **Accent color evaluation**: Test candidates against AI-design-tell patterns (acid green, vermilion). Evaluate muted teal, warm amber, soft indigo, forest green. Test with colorblind simulation and contrast ratios. Document final choice with rationale.
- **Typography**: type scale, weights, readable line lengths (~65–75ch for prose), line heights, and a monospace stack for code.
- **Spacing and icons**: a consistent spacing scale and consistent Lucide sizes and stroke widths.
- **Motion**: subtle transitions only where they aid understanding; everything respects `prefers-reduced-motion`.
- **States**: refined empty, loading (skeletons that don't cause layout shift), and error states.
- **Accessibility (WCAG 2.2 AA)**: landmarks, labels, visible focus on every interactive element, keyboard navigation through every flow, and contrast ≥ 4.5:1 for text and ≥ 3:1 for UI in both themes.
- **Streaming announcements**: one polite live region that announces "Assistant is responding" and the final "Response complete/cancelled/failed", never every token. It never steals focus and never changes scroll pinning.
- **Responsive polish** of the Phase 10 layouts and Phase 11 attachment UI.

## Boundary
Do not change the persistence format, API contracts, generation state machine, authorization model, storage, provider architecture, or the client/server boundary. No new features. If visual work exposes a functional defect, report it rather than redesigning.

Do not change behavioral tests to fit a visual change. A behavioral test failure is a defect to investigate. Selector-only updates are allowed when accessible roles/names are unchanged; list them in the report.

## Checks
Full Phase 13 suite; automated accessibility scans (axe via Playwright) on every screen in both themes; keyboard-only walkthrough of login → chat → attachments → admin; screen-reader review of streaming (document the tool used); contrast checks; reduced-motion checks; layout-shift measurement (CLS) on cold load and during streaming; responsive checks at the Phase 10 sizes.

## Acceptance
All gates pass. Unresolved accessibility findings are listed explicitly, with no blocking issue hidden behind polish.

Commit: `style(phase-14): visual language, typography, accessibility, focus states`
Tag: `phase-14`

Deliver the phase report and **STOP**.
