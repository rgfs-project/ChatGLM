# Button

Every pressable surface in ChatGLM is a native `<button>`. Buttons carry
either text, an icon, or both — never a bare div.

## Variants

| Variant | Class | Where |
| --- | --- | --- |
| Primary | `btn primary` | Log in, Create account, modal confirm actions |
| Danger | `btn danger` | Delete actions (malformed note, delete modal) |
| New chat | `new-chat-btn` | Sidebar: starts a conversation |
| Conversation row | `convo-open` | Sidebar: opens a conversation |
| Icon | `icon-btn` | Rename, delete, sidebar toggle, log out |
| Icon (danger) | `icon-btn danger` | Delete icons — danger ink on hover |
| Send | `send-btn` | Composer: sends the message |
| Stop | `stop-btn` | Composer: replaces Send while a generation runs |
| Jump to latest | `jump-latest` | Transcript: scrolls to the live bottom |
| Model | `model-select-btn` | Composer: opens the model dropdown |
| User chip | `user-chip` | Sidebar foot: opens change password |

Primary is the single accent-filled control for its context. Danger uses the
danger ink family, never a filled red block. Icon buttons are 32–36 px
squares with a full-radius outline.

## States

- **Default** — surface-1 background, border seam (`--border`), text-1 ink.
- **Hover** — background steps to surface-2; the seam stays, no shadow.
- **Active** — background steps one step further; pressed feedback is a
  color step, not motion.
- **Focus** — `:focus-visible` gets a 2 px accent outline. Keyboard users
  always see where they are; pointer users never see halos.
- **Disabled** — text-3 ink on surface-2, `disabled` attribute set, no
  pointer feedback. The Send button is disabled whenever the composer is
  empty or the conversation cannot accept messages (malformed).
- **Busy** — there is no spinner. While a generation runs, Send is replaced
  by Stop, which is the honest busy state for this context.

## Motion

None. Press feedback is color, not scale or translate.

## Keyboard

Space and Enter activate, as native buttons. Every icon button has an
`aria-label`; visible text is sentence case.
