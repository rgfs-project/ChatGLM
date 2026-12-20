# Message bubble

Messages are laid out in a single-column transcript. The user's words sit
in a right-aligned bubble; the assistant's words sit directly on the
background — the product's voice has no container, yours does.

## Variants

| Variant | Class | Alignment | Container |
| --- | --- | --- | --- |
| User | `msg msg-user` | Right | `.bubble` — surface-2, radius-md |
| Assistant | `msg msg-assistant` | Left, full width | None — content on the background |
| System | `msg msg-system` | Left, full width | None, text-2 ink, smaller |

## States

- **Streaming** — the live reply renders in `.live-block`: the content so
  far, followed by a blinking cursor (`.cursor`). Reasoning, when the
  provider sends it, shows in a `details.reasoning` element marked open and
  shimmering (`.shimmer`) — thinking is visibly in motion while the words
  arrive.
- **Complete** — no cursor, no shimmer. The reasoning `details` collapses
  (a click reopens it). Assistant content is rendered as Markdown.
- **Reasoning** — always visually distinct from the answer: smaller type,
  text-2 ink, and it never mixes into the message body.
- **Error** — a failed or cancelled reply keeps its partial text and shows
  a status chip. The server's human-safe message is shown in the chip's
  tooltip/title; the raw error is never displayed.
- **Status chips** — cancelled, failed, timed out, and interrupted are
  separate chips (`.status-chip .status-<state>`), never words appended to
  the message. Chips use the danger ink family for failures and the
  quiet ink for cancellations; they are the only status paint a message
  carries.

## Content rendering

Assistant Markdown renders through the shared renderer: GitHub-flavored
Markdown, raw HTML disabled and escaped (INV-22), `javascript:`/`data:`
URLs stripped, links open with `rel="noopener noreferrer"`, and fenced code
blocks get a copy button. The rendering pipeline is documented in
`ARCHITECTURE.md`.

## Constraints

- Messages never reflow the page: the transcript scrolls, the shell does
  not.
- No message may introduce motion of its own; only the streaming cursor and
  reasoning shimmer move, and only while content is actively arriving.
