# ChatDS Design Decisions

> This document captures the visual and interaction design direction for ChatDS.
> It synthesizes reference interfaces, technical research, and architectural principles.

---

## 1. Design Philosophy

**Calm, minimal, content-first.** The interface gets out of the way. Nothing competes for attention. The conversation is the hero — everything else is quiet infrastructure.

> "If you want to build an app that is used by everyone you have to keep the UI as simple as possible. Function over form."
> — Analysis of ChatGPT's design system

ChatDS shares this philosophy. Our constraints (self-hosted, privacy-focused, local-first) point to the same conclusion as OpenAI's (billion users, every device): **the interface should disappear, leaving only the conversation.**

---

## 2. Flat Design Principles

### No Depth Cues
- **Zero box-shadows** — nothing floats above anything else
- **Zero gradients** — flat, solid colors only
- **Zero borders** — no `1px solid` lines separating elements
- **Zero 3D effects** — no inset, no emboss, no bevel

Depth and hierarchy are communicated **exclusively** through:
- Spacing (margins, padding)
- Subtle background color differences
- Typography (size, weight, color)

### Color Philosophy
- **One accent color**, used sparingly — links, active states, primary actions
- **Greys do the heavy lifting** — hierarchy through lightness, not lines
- **Surfaces whisper, text speaks** — backgrounds are felt, not seen
- Dark theme: near-black background, barely-lighter surfaces
- Light theme: warm off-white, subtle grey lifts

### Reference Points
| Reference | What We Take |
|-----------|-------------|
| **Mistral Le Chat** | Primary reference — ultra-flat, icon rail, message asymmetry |
| **ChatGPT** | Radical simplicity, system fonts, function over form |
| **Arena (LMArena)** | Editorial serif headings, suggestion rows, approachable sidebar |
| **Linear** | Calm productivity aesthetic, attention to detail |
| **Uber** | Geometric confidence, pill buttons, spot illustrations |

---

## 3. Typography

### Font Stack — System Fonts Only

> "The fastest font is the one already installed on the device."
> — ChatGPT architecture analysis

```
-ui-sans-serif: -apple-system-body, ui-sans-serif, -apple-system,
                "system-ui", "Segoe UI", Helvetica, Arial, sans-serif;
-ui-mono: ui-monospace, "SF Mono", "Cascadia Code",
          "Roboto Mono", monospace;
```

- **No webfonts for UI text** — zero font downloads
- SF Pro on Apple, Segoe UI on Windows, Roboto on Android
- Monospace only for code blocks and inline code
- KaTeX fonts load on-demand only when math appears

### Type Scale
| Use | Size | Weight |
|-----|------|--------|
| Display heading | 32-48px | 600 (semibold) |
| Heading | 20-24px | 600 |
| Body | 15-16px | 400 (regular) |
| Caption / meta | 12-13px | 400 |
| Code | 14px | 400 (mono) |

**Sans-serif only.** No serif display fonts. Technical, timeless, zero fatigue.

---

## 4. Message Design

### Asymmetry Is Intentional

**User messages** are *objects* (you placed them there):
- Right-aligned
- Soft rounded rectangle, barely lighter than background
- No avatar — alignment and color say "this is you"
- No border — background difference is sufficient

**Assistant messages** are *words* (they just appear):
- Left-aligned
- No bubble at all — text sits directly on background
- No avatar — or very subtle one
- Plain text, maximum readability
- The absence of a bubble IS the design

### Meta Information
- "Worked for 5s", "Thought for 12s" — small (12-13px), muted grey
- Positioned above the message it describes
- No icon, no badge, no background — just text

### Message Actions
- Appear on hover (desktop) or always visible (mobile)
- Copy, regenerate, thumbs up/down, more
- Subtle grey, brighten on hover
- 32×32px minimum touch target

### No Virtualization
> "Every message in your conversation stays in the DOM."
> — ChatGPT architecture analysis

- Find-in-page (Ctrl+F) must work
- Virtualization carries complexity and accessibility costs
- Optimize for the broad audience, not edge cases

---

## 5. Layout

### Sidebar — Icon Rail (Locked)

- Ultra-narrow (~48-56px)
- Icons only, no labels
- No background difference, no divider line
- Icons brighten on hover/active
- Expandable on demand (hover or click to reveal labels)
- Collapses to nothing when not needed
- Bottom: user avatar (circle with initial)

### Composer
- Floating at bottom, centered, max-width constrained
- Rounded rectangle, same subtle surface lift as user messages
- No border — background difference is sufficient
- Placeholder whispers: "Send a message..."
- Icons quiet until needed: attach (+), model selector, send
- **The composer is the #1 priority** — every performance decision serves "can you type yet?"

### Transcript
- Independently scrolling (never body scroll)
- Generous vertical gap between messages (~24-32px)
- Max-width constrained for readability (~65-75ch for prose)

---

## 6. Components — Off-the-Shelf

> "Don't reinvent the wheel with components."
> — ChatGPT architecture analysis

| Component | Library | Notes |
|-----------|---------|-------|
| Icons | Lucide | Consistent 2px stroke, 16/20/24px sizes |
| Menus/Popovers | Radix UI | Accessible primitives |
| Composer | ProseMirror or contenteditable | Rich text, not plain textarea |
| Code blocks | CodeMirror 6 or highlight.js | Syntax highlighting + copy |
| Math | KaTeX | With hidden MathML for accessibility |
| Markdown | react-markdown + remark-gfm | Raw HTML disabled, sanitized |

**Principle**: Spend engineering on what makes ChatDS different (privacy, local-first, Markdown storage), not on rebuilding dropdowns.

---

## 7. Motion

### Minimal by Default
> "There are barely any animations, dropdowns open instantly."
> — ChatGPT architecture analysis

| Element | Animation | Reduced Motion |
|---------|----------|----------------|
| Thinking text | Subtle shimmer, 1.4s | Static grey |
| Message appear | Fade, 150-200ms | Instant |
| Dropdown open | Instant or 100ms fade | Instant |
| Button hover | Brightness shift, 100ms | Instant |
| Sidebar toggle | Slide, 200ms | Instant |

- All animations respect `prefers-reduced-motion`
- No bounce, no elastic, no attention-seeking motion
- Things fade, they don't jump

---

## 8. Theme System

### Before-Paint Theme Resolution

> Inline script in `<head>` reads localStorage and applies theme before first paint — zero flash.
> — ChatGPT architecture analysis

```javascript
// Runs before first paint, prevents theme flash
(function() {
  var theme = localStorage.getItem('theme');
  if (theme === 'system' || !theme) {
    theme = window.matchMedia('(prefers-color-scheme: dark)').matches
      ? 'dark' : 'light';
  }
  document.documentElement.classList.add(theme);
  document.documentElement.style.colorScheme = theme;
})();
```

### Semantic Tokens
- CSS custom properties for all colors
- Theme swapping = variable value changes, never component re-renders
- `data-theme="dark"` or `data-theme="light"` on `<html>`

---

## 9. Accessibility

### Math Rendered Twice
> KaTeX renders formulas twice: visual version + hidden MathML tree.
> — ChatGPT architecture analysis

- MathML enables screen readers to read formulas aloud
- Enables select-and-copy as real math
- Accessibility is architectural, not a checkbox

### WCAG 2.2 AA Requirements
- Color contrast ≥ 4.5:1 for text, ≥ 3:1 for UI components
- All interactive elements keyboard accessible
- Visible focus indicators
- Touch targets ≥ 44×44px
- Screen reader announcements for streaming (polite live region)
- No information conveyed by color alone

---

## 10. Performance as Design

> "The whole boot sequence is organized around one question: can you type yet?"
> — ChatGPT architecture analysis

Design decisions driven by performance:

| Decision | Rationale |
|----------|-----------|
| System fonts | Zero font download time |
| No virtualization | Simpler, find-in-page works |
| CSS code splitting | Only load styles for visible features |
| Theme before paint | No flash, no layout shift |
| Minimal animations | Less JS, less CPU, faster feel |
| Off-the-shelf components | Battle-tested, accessible, small |

---

## 11. Locked Design Decisions

These decisions are finalized. **AI company references (Le Chat, ChatGPT) win every time.**

| # | Choice | Decision | Reference |
|---|--------|----------|-----------|
| 1 | Sidebar | **Icon rail**, expandable on demand | Le Chat |
| 2 | Headings | **Sans-serif** throughout | ChatGPT, Le Chat |
| 3 | Empty states | **Simple text** — "Where should we begin?" | ChatGPT, Le Chat |
| 4 | Buttons | **Subtle ghost** — all whisper, send brightens when active | Le Chat, ChatGPT |
| 5 | Background | **Pure flat** — no texture, no grid | Le Chat, ChatGPT |

**The pattern**: Le Chat and ChatGPT are the North Star. Arena is interesting but softer — not for a daily-use tool. Uber's consumer aesthetic is explicitly out.

**Why**: Optimize for daily use, not first impression. A marketing site can afford to be striking. A tool you open 50 times a day needs to be invisible.

---

## 12. What This Design Is NOT

- Not sterile — warmth through typography and spacing
- Not empty — whitespace is intentional, not absent
- Not a wireframe — it's a finished, opinionated aesthetic
- Not trendy — it's timeless, focused on function
- Not complex — simplicity is the feature

---

## References

- [Reverse Engineering ChatGPT Web](https://performance.dev/chatgpt) — Technical and design analysis
- Mistral Le Chat — Primary visual reference
- Arena (LMArena) — Editorial minimalism reference
- Linear — Calm productivity aesthetic
- Uber — Geometric flat design reference
