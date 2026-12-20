# Phase 5 — Providers and Models

Read `VIBE.md`, `.Phases/00-contracts.md`, `ARCHITECTURE.md`, and `docs/provider-notes.md`. Follow the workflow in contracts §10.

## Goal

A stable provider abstraction, multiple providers/endpoints, authoritative model discovery and validation, SSRF protection, and provider-independent conversations.

## In scope

### Configuration — `_system/providers.json`
- Entries: `{ id, name, kind: "openai-compatible", baseUrl, apiKey?, timeoutMs, capabilities: { vision?: boolean, reasoning?: boolean }, contextTokens? }`.
- If the file is missing at startup, bootstrap one `local` provider from `LLAMA_BASE_URL`/`LLAMA_API_KEY` so Phase 2–4 behavior is preserved. After that, the file is authoritative. (Admin editing arrives in Phase 9. For now, edit the file and restart.)
- The file is validated at load. An invalid entry is disabled and logged; it doesn't crash startup.

### Provider abstraction
- Refine the Phase 2 interface based on what generation actually needs. No speculative methods.
- Normalized errors per contracts §5.
- Capabilities: from provider discovery where `docs/provider-notes.md` shows it's reliable, otherwise from config. Record which source was used.

### Models
- The model key is `(providerId, modelId)`. Model ids are opaque strings; never parse them.
- Discovery cache per provider with an explicit TTL, stale-while-revalidate, and a manual refresh function.
- Failure policy: a failed refresh keeps the last good list, marked `stale: true`. Only a successful response replaces it. A provider that has never succeeded shows as `unavailable` with an empty list. Discovery failures never block startup.
- Every generation validates the pair against the server-side cache, refreshing once on a miss. The browser's pair is untrusted (INV-18).
- `GET /api/providers` (non-sensitive DTO: id, name, status, capabilities) and `GET /api/models` (grouped by provider, with `stale` flags).

### SSRF (INV-19)
- Scheme allow-list (`http`, `https`); no URL credentials; no fragments.
- Explicit host policy: `ALLOW_PRIVATE_PROVIDER_HOSTS` (default `true`, since local llama.cpp is the primary use case) and `PROVIDER_HOST_ALLOWLIST` (optional). Link-local and cloud metadata ranges (`169.254.0.0/16`, `fd00:ec2::254`, etc.) are always blocked.
- Resolve DNS and check every resolved address at **request time**, pinning the connection to the checked address (to defeat DNS rebinding). Validating the URL string alone is not enough.
- Redirects from providers are not followed.
- The same validation runs on config load, on every future edit (Phase 9), and on every outbound request.

### Conversations
- They stay provider/model independent. The assistant block's `provider`/`model` attributes (already in `formatVersion: 1`) are filled in. No format change is needed or allowed.
- Removing a provider from config never touches conversations. Old messages keep their attribute values, and new generations just can't select it.
- UI: the model selector groups by provider, shows stale/unavailable states, and lets you switch provider/model mid-conversation.

## Required tests
A second provider implementation (mock) to prove the abstraction; provider listing; model listing; valid generation; unknown provider; unknown model; a pair that is valid on provider A but sent against B; provider A → B continuity in one conversation; unreachable provider at startup; refresh failure keeps the stale list; unexpected model list shapes; SSRF (every blocked category, DNS rebinding via a test resolver, redirect refusal, URL credentials); provider removal leaves conversations intact; no `apiKey` in any response.

## Out of scope
Admin UI and admin provider routes (Phase 9), non-OpenAI-compatible provider kinds.

## Acceptance
All gates pass. `ARCHITECTURE.md` is updated (provider model, cache policy, SSRF policy, INV-18/19). `README.md` explains `providers.json` and that it holds secrets.

Commit: `feat(phase-5): multi-provider model discovery and validation`
Tag: `phase-5`

Deliver the phase report and **STOP**.
