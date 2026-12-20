# Phase prompts

Prompts for building the app with Vibe Code, one phase at a time.

## Files

| File | Phase | Tag |
|---|---|---|
| `00-contracts.md` | Shared contracts: storage layout, Markdown format, error codes, invariants, workflow | — |
| `phase-01-foundation.md` | Foundation, error contract, validation/DTO conventions, CI | `phase-1` |
| `phase-02-llamacpp-chat.md` | llama.cpp provider, provider probe, in-memory generations, SSE | `phase-2` |
| `phase-03-persistence.md` | Canonical Markdown, index, durable writes, prompt assembly | `phase-3` |
| `phase-04-auth-multiuser.md` | Accounts, sessions, CSRF, isolation, login UI, first-admin CLI | `phase-4` |
| `phase-05-providers-models.md` | Multi-provider, model cache, SSRF | `phase-5` |
| `phase-06-production-streaming.md` | Replay, resync, checkpoints, restart policy, Playwright | `phase-6` |
| `phase-07-core-ui.md` | Desktop chat UI, safe Markdown rendering, scroll intent | `phase-7` |
| `phase-08-state-loading.md` | Concurrent loading, request lifecycle, optimistic updates | `phase-8` |
| `phase-09-admin.md` | Users, providers, models, settings, audit | `phase-9` |
| `phase-10-mobile.md` | Responsive layout and touch interaction | `phase-10` |
| `phase-11-uploads.md` | Attachments: storage, sniffing, quotas, vision models | `phase-11` |
| `phase-12-security-hardening.md` | Security review, rate limits, CSP, backup/restore | `phase-12` |
| `phase-13-testing-reliability.md` | Invariant audit, E2E, clean-checkout proof | `phase-13` |
| `phase-14-visual-polish.md` | Design tokens, themes, accessibility | `phase-14` |
| `phase-15-file-preview.md` | Inline file preview for attachments | `phase-15` |
| `phase-16-web-search.md` | Server-side web search tool | `phase-16` |
| `phase-17-kiwix.md` | Kiwix offline library search | `phase-17` |

## How to use

1. Keep this folder at the repository root as `.Phases/`. The prompts refer to `.Phases/00-contracts.md`. If you keep it elsewhere, update that path.
2. Before Phase 1, make sure `VIBE.md` doesn't contradict `00-contracts.md`. The prompts tell Vibe Code to stop and report if they disagree.
3. For each phase: open a fresh Vibe Code session, switch to plan mode, and paste:

   > Implement `.Phases/phase-NN-name.md`.

   Review the plan, approve it, and let it run. It ends with a phase report and stops.
4. Read the report before starting the next phase, especially "Not verified" and "Deviations".

## Storage layout at a glance

```text
data/
├── <user-uuid>/
│   ├── user.json
│   ├── chats/<conversation-uuid>.md      canonical
│   ├── attachments/<attachment-uuid>/     canonical (blob + meta.json)
│   └── index/chats.json                   derived, deletable
└── _system/                               sessions, generations, providers, settings, audit
```

Deleting `data/<user-uuid>/` removes that user completely.
