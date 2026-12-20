# Toast

Toasts are the notification surface for background outcomes: renamed,
deleted, and errors that are not tied to a field on screen.

## Variants

| Variant | Class | Icon | Ink |
| --- | --- | --- | --- |
| Info | `.toast.info` | Info | text-1, surface-1 |
| Success | `.toast.success` | Check | success ink |
| Error | `.toast.error` | AlertTriangle | danger ink |

Icons are decorative (`aria-hidden`); the message text carries the
meaning.

## States

Toasts have exactly two states: present and absent. There is no entering,
visible, or exiting animation — a toast appears when something happened
and disappears when it is dismissed or expired (docs/RESPECTIVE.md).

- **Appears** — stacked in the toast region, newest last.
- **Expires** — after 5 seconds, automatically, so informational
  outcomes never linger over the UI.
- **Dismissed** — the X icon button removes it immediately.

## Accessibility

- The region is `role="status"` with `aria-live="polite"`: announcements
  wait for the current speech, they never interrupt.
- The dismiss control is a labeled icon button.
- Errors are also visible inline wherever they have a field to belong to;
  a toast is never the only record of a failure.

## Constraints

- One toast per event. Outcomes are not repeated.
- Toasts never carry actions (no undo, no retry buttons) — retry belongs
  in the flow that failed.
