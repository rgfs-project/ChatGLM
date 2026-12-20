# ChatDS Implementation Plan

## Executive Summary

ChatDS is a self-hosted, multi-user chat application built in incremental phases. Each phase delivers working software and passes all quality gates before the next begins. The architecture prioritizes user ownership of data, provider independence, and security.

**Core phases**: 14 (Foundation → Visual Polish)
**Extension phases**: 5 proposed (Media Viewer, Tool-Use Framework, ZIM/Kiwix, Web Browsing, Auto Compaction)
**Estimated timeline**: 14-20 weeks core + 4-6 weeks extensions
**Team size**: 1-2 developers

---

## Design Direction

See **[docs/DESIGN.md](docs/DESIGN.md)** for the complete design decisions document.

**Philosophy**: Calm, minimal, content-first. The interface disappears, leaving only the conversation. Flat design — zero shadows, zero gradients, zero borders. Hierarchy through spacing, subtle color differences, and typography.

**Key references**: Mistral Le Chat (primary), ChatGPT (radical simplicity), Arena (editorial), Linear (calm productivity).

---

## GUI/UX Design Specification

Based on reference interfaces (ChatGPT, Gemini, Mistral Le Chat, Arena), the following GUI components must be built. See [docs/DESIGN.md](docs/DESIGN.md) for the design system:

### 1. Application Shell & Layout

#### Desktop Layout (Phase 7)
- **Fixed header bar** spanning full width:
  - Application logo/brand mark (left)
  - Sidebar collapse/expand toggle
  - User account menu (right side)
  - Settings/notifications icons

- **Fixed left sidebar** (collapsible, ~280px expanded / ~64px collapsed):
  - "New conversation" button at top (prominent, with plus icon)
  - Navigation section: Conversations list, Search, Settings
  - Conversation list with active state highlighting
  - User profile section at bottom

- **Main content area** (flex-1, independently scrolling):
  - Transcript area (messages)
  - Composer pinned at bottom

- **Critical CSS requirement**: The document/body must never become the scroll container. Use nested flex/grid with `min-height: 0` / `min-width: 0` to ensure the transcript scrolls independently.

### 2. Sidebar Components

#### Conversation List
- Scrollable list of conversation items
- Each item shows:
  - Conversation title (truncated with ellipsis)
  - Relative timestamp (e.g., "2h ago", "Yesterday")
  - Active state indicator (background highlight)
  - Hover state revealing action menu (rename, delete)
- "New conversation" button at top
- Empty state when no conversations exist
- Malformed conversation indicator (warning icon + "Corrupted" label)

#### Navigation Section
- Search conversations (icon + input or modal trigger)
- Settings link
- Admin link (visible only to admin users)

#### User Section (bottom of sidebar)
- User avatar or initial
- Username display
- Logout button
- Theme toggle (light/dark/system)

### 3. Transcript Area (Message Display)

#### Message Bubbles
- **User messages**: Right-aligned, distinct background color (light blue/lavender in light theme, dark grey in dark theme), user avatar, max-width ~70%
- **Assistant messages**: Left-aligned, no bubble background (transparent), assistant avatar/icon, markdown-rendered content, max-width ~85%
- **System messages**: Centered, muted styling, smaller text

#### Message Content
- **Markdown rendering** with:
  - Syntax-highlighted code blocks with horizontal scroll (never page scroll)
  - Copy button on code blocks (appears on hover)
  - Tables with borders and responsive overflow
  - Links with `rel="noopener noreferrer"`, external link icon
  - Blockquotes with left border accent
  - Lists (ordered/unordered) with proper spacing
  - Inline code with monospace font and subtle background

#### Reasoning Display
- Collapsible `<details>` element above assistant response
- Summary text: "Thinking" (animated shimmer) → "Thought for Ns" or "Worked for Ns" (static)
- Grey text with subtle shimmer animation during streaming (CSS-only, respects `prefers-reduced-motion`)
- Reasoning body in distinct visual style (muted, italic or different background)

#### Message Action Buttons
Displayed below each assistant message on hover (desktop) or always visible (mobile):

| Action | Icon | Description |
|--------|------|-------------|
| Copy | Clipboard | Copies raw markdown to clipboard, shows "Copied!" toast |
| Regenerate | Refresh/rotate | Re-runs the generation with same prompt |
| Thumbs up | Thumb up | Positive feedback (optional) |
| Thumbs down | Thumb down | Negative feedback (optional) |
| Share | Share/export | Export conversation or message (optional) |
| More | Three dots | Overflow menu: Edit, Delete, View raw markdown |

#### Message Status Indicators

| Status | Visual | Description |
|--------|--------|-------------|
| `pending` | Grey dot pulse | Waiting for provider |
| `streaming` | Animated indicator | Tokens arriving |
| `complete` | None (normal) | Finished successfully |
| `cancelled` | Grey badge "Cancelled" | User stopped generation |
| `failed` | Red badge "Failed" + retry button | Provider error |
| `timed_out` | Amber badge "Timed out" | Provider timeout |
| `interrupted` | Grey badge "Interrupted" | Server restart during generation |

### 4. Composer (Message Input)

#### Desktop Composer
- **Position**: Fixed at bottom of transcript area, full width of content area
- **Appearance**: Rounded rectangle input field with subtle border/shadow
- **Placeholder**: "Send a message..." or "Ask anything..."

#### Composer Elements (left to right):
1. **Attach button** (+ icon) — opens file picker, drag-and-drop target
2. **Text input area** — auto-expanding textarea (1-10 lines before scroll)
3. **Model selector** — dropdown showing current `(provider, model)`, grouped by provider
4. **Send button** — paper plane icon, disabled when empty or generating
5. **Stop button** — replaces send during generation (square icon)

#### Composer States
- **Default**: Empty input, send disabled
- **Typing**: Send enabled, character count (if near limit)
- **Generating**: Input disabled, stop button visible, "Generation in progress" hint
- **With attachments**: Chips displayed above input showing pending files with remove buttons
- **Drag-and-drop active**: Dashed border, overlay text "Drop files to attach"

#### Keyboard Shortcuts
- `Enter` — Send message
- `Shift+Enter` — New line
- `Escape` — Cancel generation (when generating)
- `Cmd/Ctrl+K` — Focus composer

### 5. Streaming & Real-time UI

#### Thinking Indicator
Three states during generation:

**State 1: Thinking (before first token)**
- Animated ellipsis or shimmer effect
- Text: "Thinking" with animated dots
- Grey color, subtle pulse or gradient sweep animation
- CSS-only animation, respects `prefers-reduced-motion`

**State 2: Reasoning (if model supports it)**
- Collapsible `<details>` element
- Summary: "Thinking" (animated shimmer across letters using CSS gradient)
- Body: Live reasoning text in muted/italic style
- Auto-collapses when answer begins

**State 3: Duration (after completion)**
- Text: "Worked for 5s" or "Thought for 12s"
- Static grey text, no animation

#### Thinking Animation (CSS-only)
```
- Grey text with soft bright band sweeping left-to-right
- CSS: linear-gradient(grey, primary, grey), background-size: 250%
- background-clip: text, color: transparent
- Animation: background-position right-to-left, 1.4s, linear, infinite
- No box, background, or glow around text
- Reduced motion: Plain grey text, no animation
```

#### Streaming Text
- Tokens appear incrementally without layout shift
- Auto-scroll only when user is "pinned" to bottom (within ~50px threshold)
- "Jump to latest" button appears when scrolled up during streaming
- Scroll position preserved when user manually scrolls

#### Push-Up Behavior
- On send: user message scrolls to top of transcript (smooth, instant under reduced motion)
- Spacer added after last turn: `transcript height - user message - live reply` (min 0)
- As reply grows, spacer shrinks — nothing on screen moves
- Reply taller than viewport continues below fold (no auto-follow)

### 6. Authentication Screens (Phase 4)

#### Login Screen
- Centered card on plain background
- Username/email input
- Password input (with show/hide toggle)
- "Log in" button (full width, primary color)
- "Register" link (only visible when registration is open)
- Error message area (inline, red text)

#### Registration Screen (when enabled)
- Username input (with validation hints: 3-32 chars, lowercase, etc.)
- Password input + confirm password
- Password strength indicator
- "Create account" button
- "Back to login" link

#### Session Expired Modal
- Overlay modal: "Session expired"
- "Log in again" button
- Preserves composer draft in memory

### 7. Admin Dashboard (Phase 9)

#### Admin Layout
- Same shell as user UI, but with admin navigation section
- Tabbed interface: Users | Providers | Models | Settings | Audit

#### Users Tab
- Table: Username, Role, Status, Created, Conversations count, Actions
- "Create user" button (modal with username + temporary password)
- Row actions: Edit role, Reset password, Disable/Enable, Delete (with typed confirmation)

#### Providers Tab
- List of configured providers
- Each card shows: Name, URL, Status (connected/error), Models count
- "Add provider" button
- Edit/Delete actions
- API key field (write-only, shows "••••••••" if set)

#### Models Tab
- Grouped by provider
- Toggle visibility per model
- "Refresh discovery" button per provider

#### Settings Tab
- Registration mode toggle (open/closed)
- Default model selector
- Attachment limits (size, count, quota)

#### Audit Log Tab
- Reverse-chronological list of admin actions
- Filter by action type, user, date range
- Entry: timestamp, actor, action, target, outcome

### 8. Mobile Layout (Phase 10)

#### Breakpoint: < 768px

#### Mobile Sidebar
- Hidden by default, slides in as modal drawer from left
- Backdrop overlay (semi-transparent black)
- Focus trap within drawer
- Close on: Escape, backdrop click, navigation selection
- Focus restored to trigger on close

#### Mobile Composer
- Stays visible above on-screen keyboard
- Uses `dvh`/`svh` units and `interactive-widget=resizes-content`
- Safe area insets respected (`env(safe-area-inset-bottom)`)
- Attach button and send button remain accessible

#### Mobile Message Display
- Full-width message bubbles (less horizontal padding)
- Code blocks scroll horizontally within themselves
- Images max-width: 100%

#### Touch Targets
- All interactive elements minimum 44×44 CSS pixels
- No hover-only functionality (all hover states have focus/active equivalents)

### 9. Visual Design System (Phase 14)

#### Color Tokens
- **Light theme**: White backgrounds, dark text, subtle grey borders
- **Dark theme**: Dark grey/black backgrounds, light text, subtle borders
- **Accent color**: Primary brand color for buttons, links, active states
- **Semantic colors**: Success (green), Warning (amber), Error (red), Info (blue)

#### Typography
- **Font stack**: System UI fonts (`-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto...`)
- **Monospace**: `ui-monospace, "SF Mono", "Cascadia Code", "Roboto Mono", monospace`
- **Scale**: 12px (caption), 14px (body small), 16px (body), 18px (heading small), 24px (heading)
- **Line length**: ~65-75ch for prose readability

#### Spacing
- Consistent scale: 4px, 8px, 12px, 16px, 24px, 32px, 48px
- Used for padding, margins, gaps

#### Motion
- Subtle transitions (150-200ms ease) for: hover states, dropdown opens, modal appearances
- All animations respect `prefers-reduced-motion`
- No layout-shifting animations

#### Icons
- Lucide icon library throughout
- Consistent sizes: 16px (inline), 20px (buttons), 24px (navigation)
- Stroke width: 2px

### 10. Accessibility Requirements (WCAG 2.2 AA)

#### Keyboard Navigation
- All interactive elements focusable and activatable via keyboard
- Visible focus indicators (outline or ring)
- Logical tab order
- Skip links for main content

#### Screen Readers
- Semantic HTML (nav, main, article, etc.)
- ARIA labels for icon-only buttons
- Live region for streaming announcements ("Assistant is responding", "Response complete")
- Alt text for images

#### Visual
- Color contrast ≥ 4.5:1 for text, ≥ 3:1 for UI components
- No information conveyed by color alone
- Text resizable up to 200% without loss of functionality

### 11. Empty & Error States

#### Empty States
- **No conversations**: Illustration + "Start your first conversation" + New button
- **No models available**: "No models configured" + link to settings (admin) or contact admin
- **No search results**: "No conversations match your search"
- **New conversation**: Centered welcome "Where should we begin?" with suggestion chips

#### Error States
- **Network error**: Inline banner with retry button
- **Generation failed**: Message bubble with error status + retry button
- **Malformed conversation**: Warning banner + "Delete conversation" option only

#### Loading States
- Skeleton screens for conversation list, messages (no layout shift)
- Spinner for button actions
- Progress bar for file uploads

### 12. Responsive Behavior Summary

| Element | Desktop (>1024px) | Tablet (768-1024px) | Mobile (<768px) |
|---------|------------------|---------------------|-----------------|
| Sidebar | Fixed, 280px | Collapsible, 64px icon-only | Hidden, drawer overlay |
| Message max-width | 70% (user), 85% (assistant) | 80%/90% | 90%/95% |
| Composer | Full width, centered | Full width | Full width, safe-area aware |
| Action buttons | On hover | Always visible | Always visible, larger |
| Model selector | Dropdown | Dropdown | Bottom sheet |

### 13. Animation & Motion Summary

| Element | Animation | Reduced Motion |
|---------|----------|----------------|
| Thinking text | Shimmer sweep, 1.4s infinite | Static grey |
| Message appear | Fade + slide up, 200ms | Instant |
| Sidebar toggle | Slide, 200ms ease | Instant |
| Dropdown open | Fade + scale, 150ms | Instant |
| Toast notification | Slide in from bottom, 200ms | Instant |
| Button hover | Background darken, 100ms | Instant |
| Streaming cursor | Blink, 1s infinite | Hidden |

---

## Phase Overview

### Phase 1: Foundation (Week 1)
**Goal**: Project setup, tooling, CI, and basic conventions

**Deliverables**:
- React 19 + Vite + TypeScript frontend
- Node 22 + Express 5 + TypeScript backend
- Shared types with `@shared/*` alias
- Canonical error contract and request validation
- Structured logging with redaction
- CI pipeline (format, lint, typecheck, test, build, verify)
- Health endpoint: `GET /api/health`
- Basic page shell with health status display

**Quality gates**: All scripts work, CI passes, `npm audit` clean

**Invariants**: INV-01, INV-02, INV-03

---

### Phase 2: LLM Integration (Week 2)
**Goal**: Connect to llama.cpp and stream responses

**Deliverables**:
- Provider interface (list models, stream chat, cancel)
- Provider probe script (`scripts/probe-provider.ts`)
- In-memory generation state machine
- SSE streaming endpoint
- Model selector dropdown (grouped by provider)
- Basic composer with send button
- Streaming output area with thinking indicator
- Deterministic mock provider for testing

**Quality gates**: Browser can stream a generation, reload doesn't stop it

**Invariants**: INV-04, INV-05, INV-06

---

### Phase 3: Persistence (Week 3-4)
**Goal**: Canonical Markdown conversation storage

**Deliverables**:
- Markdown parser/serializer (`formatVersion: 1`)
- Atomic durable writes with fsync
- Per-conversation locking
- Derived conversation index (rebuildable)
- Conversation CRUD API
- Server-side prompt assembly with context budgeting
- Conversation list in sidebar
- Conversation management UI (create, rename, delete)
- Property-based round-trip tests

**Quality gates**: Restart preserves conversations, index rebuild works, malformed files isolated

**Invariants**: INV-07 through INV-14

---

### Phase 4: Authentication (Week 5)
**Goal**: Multi-user support with secure sessions

**Deliverables**:
- User accounts (`user.json` per user)
- Argon2id password hashing
- Server-side sessions (SHA-256 hashed tokens)
- CSRF protection (synchronizer token)
- Authorization (cross-user → 404)
- Login screen (centered card, username/password)
- Registration screen (when enabled)
- Logout functionality
- Session expired modal
- User profile section in sidebar
- First-admin CLI: `npm run user:create`

**Quality gates**: Cross-user isolation verified, CSRF on all state-changing routes

**Invariants**: INV-15, INV-16, INV-17

---

### Phase 5: Multi-Provider (Week 6)
**Goal**: Support multiple LLM providers

**Deliverables**:
- Provider configuration (`_system/providers.json`)
- Model discovery with caching (TTL, stale-while-revalidate)
- SSRF protection (DNS rebinding, redirect blocking, private IP filtering)
- Provider-agnostic conversations
- Model selector grouped by provider with stale/unavailable states
- Provider status indicators in UI

**Quality gates**: Provider failover works, SSRF blocks all attack vectors

**Invariants**: INV-18, INV-19

---

### Phase 6: Production Streaming (Week 7)
**Goal**: Reconnectable, production-grade streaming

**Deliverables**:
- Generation checkpoints (`_system/generations/`)
- SSE replay with ring buffer (last 2000 events)
- `Last-Event-ID` support with resync fallback
- Restart policy (interrupted generations finalized)
- Reconnection handling in UI (automatic retry, status indicator)
- "Jump to latest" button for scrolled-up users
- Playwright E2E tests

**Quality gates**: Disconnect/reconnect without data loss, restart recovery works

**Invariants**: INV-20, INV-21

---

### Phase 7: Core UI (Week 8)
**Goal**: Polished desktop chat interface

**Deliverables**:
- Fixed header bar with logo, sidebar toggle, user menu
- Fixed left sidebar (collapsible, 280px/64px)
- Conversation list with active states, timestamps, hover actions
- Independently scrolling transcript area
- Message bubbles (user right-aligned, assistant left-aligned)
- Safe Markdown rendering (no raw HTML, sanitized)
- Code blocks with copy button and horizontal scroll
- Reasoning display (collapsible, "Thinking" → "Thought for Ns")
- Message action buttons (copy, regenerate, thumbs up/down, more)
- Message status indicators (cancelled, failed, timed_out, interrupted)
- Scroll intent (auto-scroll only when pinned to bottom)
- Push-up scroll behavior on send
- Empty conversation state with welcome message
- Conversation header with editable title

**Quality gates**: XSS payloads render inert, scroll behavior correct

**Invariants**: INV-22

---

### Phase 8: State & Loading (Week 9)
**Goal**: Resilient client state management

**Deliverables**:
- Concurrent cold start (parallel requests)
- Request lifecycle (abort, deduplication, stale rejection)
- Optimistic updates with rollback (user message appears immediately)
- Session expiry handling (preserve draft, return to conversation)
- Error boundaries at shell, sidebar, transcript levels
- Skeleton loading states (no layout shift)
- Empty states (no conversations, no models, no search results)
- Toast notifications for actions (copy, errors)

**Quality gates**: No race conditions, optimistic updates reconcile correctly

**Invariants**: INV-23

---

### Phase 9: Admin Dashboard (Week 10)
**Goal**: Administrative management

**Deliverables**:
- Admin navigation section in sidebar (visible to admins only)
- Tabbed admin interface: Users | Providers | Models | Settings | Audit
- Users tab: table with create, edit role, reset password, disable/delete
- Providers tab: cards with add/edit/delete, API key write-only field
- Models tab: grouped by provider, visibility toggles, refresh button
- Settings tab: registration mode, default model, attachment limits
- Audit log tab: filterable list of admin actions
- Confirmation modals for destructive actions
- Last-admin protection

**Quality gates**: All admin routes enforce authorization, secrets never exposed

**Invariants**: INV-24, INV-25, INV-26

---

### Phase 10: Mobile (Week 11)
**Goal**: Responsive mobile experience

**Deliverables**:
- Modal drawer sidebar (< 768px breakpoint)
- Backdrop overlay with focus trap
- Touch-friendly composer (keyboard-aware, `dvh`/`svh` units)
- Bottom sheet for model selector on mobile
- Safe area insets (`env(safe-area-inset-*)`)
- Touch targets ≥ 44×44px
- Full-width message bubbles on mobile
- No horizontal scroll at any width
- Momentum scrolling in transcript

**Quality gates**: Works at 390×844, 820×1180, 1440×900

**Invariants**: None new

---

### Phase 11: Uploads (Week 12)
**Goal**: File attachments

**Deliverables**:
- Attachment storage (`attachments/<uuid>/`)
- Content sniffing (magic bytes, UTF-8 validation)
- Image support (PNG, JPEG, WebP, GIF; SVG rejected)
- Text file inlining in prompts
- Quotas and limits
- Vision model capability checks
- Attach button in composer (+ icon)
- Drag-and-drop zone with visual feedback
- Paste image support
- Attachment chips above composer (with remove buttons)
- Image thumbnails in messages (clickable to expand)
- File chips for text attachments
- "Missing attachment" placeholder
- Upload progress bar

**Quality gates**: Spoofed types rejected, quotas enforced, vision models work

**Invariants**: INV-27, INV-28

---

### Phase 12: Security Hardening (Week 13)
**Goal**: Security review and hardening

**Deliverables**:
- Rate limiting (login, register, generation, uploads)
- Security headers (CSP, HSTS, etc.)
- Resource limits (body size, concurrent connections)
- Dependency audit
- Backup/restore documentation
- Security test suite

**Quality gates**: All security tests pass, no high-severity findings

**Invariants**: All previous invariants re-verified

---

### Phase 13: Testing & Reliability (Week 14)
**Goal**: Complete test coverage and reliability proof

**Deliverables**:
- Invariant audit (mutation testing)
- Complete E2E coverage (login, chat, streaming, attachments, admin)
- Clean-checkout proof script
- 10x consecutive test runs (flakiness check)
- CI with all quality gates
- Visual regression tests (Playwright screenshots)

**Quality gates**: 10/10 test runs pass, all invariants proven

**Invariants**: All 28 invariants audited

---

### Phase 14: Visual Polish (Week 15)
**Goal**: Design refinement and accessibility

**Deliverables**:
- Design tokens (color, spacing, typography, motion)
- Light and dark themes with `prefers-color-scheme`
- No theme flash on load (resolved before first paint)
- WCAG 2.2 AA compliance (contrast, keyboard, screen readers)
- Streaming announcements via live region
- Reduced motion support throughout
- Layout shift prevention (CLS optimization)
- Refined empty, loading, and error states
- Consistent Lucide icon sizes and stroke widths
- Typography scale and readable line lengths (~65-75ch)
- Subtle transitions respecting `prefers-reduced-motion`

**Quality gates**: Axe scans pass, keyboard navigation works, contrast ratios met

**Invariants**: None new

---

## Dependency Graph

```
Phase 1 (Foundation)
    ↓
Phase 2 (LLM Integration)
    ↓
Phase 3 (Persistence) ─────────┐
    ↓                          │
Phase 4 (Auth)                 │
    ↓                          │
Phase 5 (Multi-Provider) ──────┤
    ↓                          │
Phase 6 (Production Streaming) │
    ↓                          │
Phase 7 (Core UI) ─────────────┤
    ↓                          │
Phase 8 (State & Loading) ─────┤
    ↓                          │
Phase 9 (Admin) ───────────────┤
    ↓                          │
Phase 10 (Mobile) ─────────────┤
    ↓                          │
Phase 11 (Uploads) ────────────┘
    ↓
Phase 12 (Security)
    ↓
Phase 13 (Testing)
    ↓
Phase 14 (Polish)
```

**Critical path**: Phases 1-6 must be sequential. Phases 7-11 can overlap slightly (UI work can start once the API is stable).

---

## Risk Management

### High-Risk Areas

1. **Markdown parser/serializer** (Phase 3)
   - Risk: Round-trip failures, edge cases
   - Mitigation: Property-based testing, extensive examples

2. **SSRF protection** (Phase 5)
   - Risk: DNS rebinding, bypass techniques
   - Mitigation: Request-time validation, connection pinning, comprehensive tests

3. **Streaming races** (Phase 6)
   - Risk: Duplicate messages, lost events
   - Mitigation: Single guarded state transition, deterministic tests

4. **Cross-user isolation** (Phase 4)
   - Risk: Authorization bypass
   - Mitigation: Service-layer enforcement, enumerated route tests

5. **Scroll behavior** (Phase 7)
   - Risk: Layout shifts, incorrect auto-scroll
   - Mitigation: Explicit scroll origin tracking, extensive Playwright tests

### Mitigation Strategies

- **Incremental delivery**: Each phase produces working software
- **Invariant-driven**: 28 invariants ensure correctness
- **Test-first**: Tests written alongside code, not after
- **Quality gates**: No phase advances until all gates pass

---

## Success Metrics

### Phase Completion Criteria

Each phase is complete when:
- [ ] All deliverables implemented
- [ ] All quality gates pass
- [ ] All invariants covered by tests
- [ ] Documentation updated (README, ARCHITECTURE)
- [ ] Phase report delivered
- [ ] Git tag created

### Project Completion Criteria

The project is complete when:
- [ ] All 14 phases complete
- [ ] All 28 invariants proven by tests
- [ ] 10 consecutive full test suite runs pass
- [ ] Clean-checkout proof succeeds
- [ ] Security audit passes
- [ ] WCAG 2.2 AA compliance verified
- [ ] Production deployment documented

---

## Getting Started

### Prerequisites

- Node.js 22+
- npm 10+
- Git
- (Optional) llama.cpp server for live testing

### Initial Setup

```bash
# Clone the repository
git clone https://github.com/rgfs-project/ChatDS-Plan.git
cd ChatDS-Plan

# Read the contracts
cat .Phases/00-contracts.md

# Start Phase 1
# Open a fresh Vibe Code session and paste:
# "Implement .Phases/phase-01-foundation.md"
```

### Development Workflow

For each phase:

1. **Fresh session**: Start a new Vibe Code session
2. **Branch**: Create `phase-N` branch
3. **Plan mode**: Read docs, inspect repo, produce plan, wait for approval
4. **Implement**: Small commits, follow the phase prompt
5. **Verify**: Run all quality gates
6. **Document**: Update ARCHITECTURE.md and README.md
7. **Tag**: Create `phase-N` tag after gates pass
8. **Report**: Deliver phase report and STOP

---

## Resources

- **Contracts**: `.Phases/00-contracts.md` — Authoritative specification
- **Phase prompts**: `.Phases/phase-*.md` — Detailed instructions per phase
- **UI instructions**: `.Phases/instructions.md` — Additional UI behaviors
- **Vibe guidance**: `VIBE.md` — AI assistant context

---

## License

[Add your license here]
