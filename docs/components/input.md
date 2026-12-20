# Input

Text inputs are native elements with wrapping `<label>` elements — the
label is programmatically bound by containment, so clicking it focuses the
field.

## Variants

| Variant | Element | Where |
| --- | --- | --- |
| Message composer | `textarea.composer-input` | The chat composer |
| Auth fields | `input` inside `label` | Login, register, change password |
| Rename field | `input` inside the rename modal | Conversation rename |

The composer is a `textarea` that autosubmits on Enter; Shift+Enter inserts
a newline. It is the only control that can send a message.

## States

- **Default** — surface-1 background, 1 px border seam, radius-md, 44 px
  tall (composer), `Message` placeholder in text-3.
- **Focus** — `:focus-visible` shows a 2 px accent outline drawn inside the
  border (`outline-offset: -1px`), so layout never shifts.
- **Disabled** — surface-2 background, text-3 ink. The composer disables
  while a generation is active in this conversation or when the
  conversation is malformed. A caption under it ("Generating — the composer
  is locked") says why — a disabled control always explains itself.
- **Error** — fields never turn red on their own. Errors appear once, as an
  inline `role="alert"` line under the form (auth screens), in danger ink.
  The field itself keeps its default appearance: the error is a message,
  not a decoration.

## Behavior notes

- The composer never grows past `max-height: 200px`; longer drafts scroll
  inside the field.
- Disabled is also communicated by context (the Stop button has replaced
  Send), so the state is legible without color alone.
