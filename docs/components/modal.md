# Modal

Modals are used exactly twice: renaming and deleting a conversation. They
are portals attached to `document.body`, so no ancestor can clip or
restyle them, and they sit above the page at the modal z-index token.

## States

- **Open** — the dialog is there or it is not. There is no opening
  animation: a modal answers a click, and the response is immediate
  (docs/RESPECTIVE.md, motion rules).
- **Closing** — same, in reverse. Close is instant; focus behavior below
  is the part that must not feel abrupt.

There is no "closing" visual state to document because none exists —
this is intentional, not a gap.

## Focus trap behavior

- Focus enters the dialog; Tab and Shift+Tab cycle inside it (`trapFocus`).
- Focus cannot leave while open — no Tab to the browser chrome, no focus
  on the dimmed page.
- Escape closes.
- Backdrop mouse-down closes (only a direct hit on the backdrop, not the
  dialog).
- On close, focus returns to the element that opened the modal (INV-30).
- The dialog carries `role="dialog"` and `aria-modal="true"`, labeled by
  its title.

## Content rules

- A modal states its business in one short sentence, then offers at most
  two actions: the primary verb (Rename / Delete) and a Cancel escape.
- Delete confirmations name the cost ("This can't be undone") — honest,
  not scary.
- No modal stacks on another modal.
