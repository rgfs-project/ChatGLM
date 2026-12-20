# Phase 17 — Kiwix Offline Library

Read `VIBE.md`, `.Phases/00-contracts.md`, and `ARCHITECTURE.md`. Follow the workflow in contracts §10.

## Goal

Offline knowledge base search via `kiwix-serve`. The LLM can search Wikipedia, documentation, and other ZIM archives without internet access. Results are grounded — the model answers from what it read, with sources cited in the transcript.

## In scope

### Kiwix connection
- Connect to a `kiwix-serve` instance via `KIWIX_BASE_URL` (default `http://localhost:8080`)
- Health check on boot — if unreachable, tool is disabled (not an error)
- List available ZIM archives from the server

### Search tool
- LLM-callable search tool, same pattern as web search (Phase 16)
- Query goes to kiwix-serve's search endpoint
- Returns article titles, snippets, and URLs
- Full article content fetched and injected into context
- Results cached per query hash

### Grounding
- When the LLM uses kiwix results, sources are cited in the response
- Tool call and results appear as `tool` block in the transcript
- User sees which archive was searched and what articles were found
- "Grounded in: Wikipedia (3 articles)" indicator on the response

### Archive management (admin)
- Admin UI shows connected kiwix-serve instance status
- List of available archives with enable/disable toggles
- Per-archive enable/disable controls which archives the LLM can search

### Configuration
- `KIWIX_BASE_URL=http://localhost:8080`
- `KIWIX_ENABLED=true|false` (default `false`)
- `KIWIX_DEFAULT_ARCHIVES=wikipedia_en_all` (comma-separated)
- `KIWIX_MAX_RESULTS=5`

## Out of scope
- Running kiwix-serve itself (external dependency)
- Downloading ZIM files
- Custom archive creation
- Full-text search across multiple archives simultaneously

## Required tests
- Kiwix unreachable → tool disabled, no error
- Search returns results from enabled archive
- Disabled archive not searched
- Article content fetched and injected
- Source citation appears in transcript
- Admin can toggle archives
- Cache hit on repeated query

## Acceptance
All gates pass. `ARCHITECTURE.md` updated with kiwix integration. `README.md` documents setup.

Commit: `feat(phase-17): kiwix offline library search`
Tag: `phase-17`

Deliver the phase report and **STOP**.
