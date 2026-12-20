# Sidebar

The sidebar is the navigation rail: brand, new chat, the conversation
list, and the account area. It is a grid column of the app shell, never an
overlay, so it can never cover content or be covered by it.

## States

- **Expanded (default)** — full width (`--sidebar-w`): titles and message
  counts visible. This is the resting state, per the reference layout.
- **Rail** — narrow icon rail (`--sidebar-rail`, 56px): the brand, row
  titles, meta counts, and action buttons hide; the expand control and
  new-chat glyph remain, and the foot is the avatar alone. Collapsing
  never unmounts conversations — the active chat stays open in the
  transcript. Mode changes slide over 200ms (instant under reduced
  motion).
- **Hidden** — the sidebar collapses to nothing; a "Show sidebar" control
  appears at the start of the chat header to bring it back.
- **Hover** — a conversation row steps its background to surface-2. The
  rename and delete icon buttons appear on row hover; they are always in
  the DOM and focusable (keyboard users never need hover).
- **Active** — the open conversation row is marked `aria-current="true"`
  and tinted; state is never carried by color alone.
- **Drawer (below 820px)** — the sidebar becomes a modal drawer with a
  backdrop: focus is trapped inside, the chat pane is `inert`, Escape and
  the backdrop dismiss it, and focus returns to the menu trigger. The
  drawer always renders the expanded (labeled) content regardless of the
  desktop mode.

## Structure

- **Head** — brand text and the mode controls (collapse to rail, hide)
  as labeled icon buttons; the rail shows the single expand control.
- **New chat** — a labeled primary affordance at the top of the body.
- **Conversation list** — a scrollable `nav` (labeled "Conversations");
  rows show title and message count, no dot separators, sentence case.
  Corrupted conversations show "Corrupted" as their title with no meta.
- **Foot** — the user chip (opens change password; in the rail it expands
  the sidebar instead), log out, and the admin chip when applicable.

## Focus behavior

- Expanding the sidebar moves focus to the first conversation row
  (`[data-focus-nav]`) so keyboard users land where the content is.
- Collapse and expand announce through their labels, which swap with
  state ("Collapse sidebar" / "Expand sidebar").
- Pointer-down intent prefetches a conversation after 120 ms of hover,
  so opening feels instant without firing a request per pixel.

## Constraints

- The sidebar's scroll is independent: a long list never scrolls the
  transcript, and vice versa.
- No badges, dot separators, or ALL-CAPS eyebrows appear anywhere in the
  rail.
