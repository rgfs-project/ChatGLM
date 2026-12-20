# Dropdown

The dropdown in the product is the model selector (`.model-select`): one
button, one menu, grouped by provider. The pattern is documented here as
the reference for any future menu.

## States

- **Closed** — only the trigger button is present; `aria-expanded` is
  false. The current selection is the button's label.
- **Open** — the menu (`role="listbox"`) is absolutely positioned to open
  upward from the trigger, above the composer, at the dropdown z-index
  token. It fits the viewport: the geometry is verified by an E2E test
  that asserts the open menu's box is fully on screen.

## Keyboard navigation

- ArrowDown / Enter / Space on the trigger opens the menu, focused on
  the current selection.
- ArrowUp / ArrowDown move focus through options, wrapping at both ends;
  the focused option gets the `.focused` class and scrolls into view.
- Enter chooses the focused option.
- Escape closes and returns focus to the trigger.
- Pointer down outside the menu closes it without choosing.

Options carry `role="option"` and `aria-selected`. Choosing re-records the
selection in client state; the server re-validates every request against
the live registry (INV-18), so the menu is intent, not authority.

## Group chrome

Provider groups show a quiet group label with the provider's name and, if
true, separate status chips: "Stale" and "Unavailable". Chips are
separate spans, never dot separators; unavailable groups' options remain
listed and focusable but are visually quiet.

## Constraints

- No hover-open. Menus open on click or key only — hover is intent for
  prefetch, never for state.
- No animation on open or close.
