# Phase 16 — Web Search

Read `VIBE.md`, `.Phases/00-contracts.md`, `ARCHITECTURE.md`, and `docs/research/unsloth-web-search-findings.md`. Follow the workflow in contracts §10.

## Goal

Server-side web search tool the LLM can invoke during generation. No API keys — scrapes public search engines. Privacy-respecting engines first. Fetches full page content, not just snippets.

## In scope

### Search provider
- Use `ddgs` library (or equivalent) — no API keys, no accounts
- Tiered engine ordering: privacy-respecting engines first (DuckDuckGo, Brave, Mojeek, Startpage), commercial as fallback
- Server-side only — search queries never exposed to the browser
- Results cached per query hash for the session duration

### Page fetching
- Fetch full page content for top results, not just snippets
- Extract readable text (strip boilerplate, nav, ads)
- Cap page text based on model context window
- Respect `robots.txt` and domain block lists

### Tool integration
- Search is a tool the LLM can call during generation
- Tool call and results appear in the transcript as a `tool` block type
- User sees what was searched and what was found
- Search can be disabled per-conversation or globally via admin settings

### Domain policies
- Admin-configurable allow/block lists
- Default: block known malware/phishing domains
- SSRF protection applies to all fetched URLs (existing INV-19)

### Configuration
- `WEB_SEARCH_ENABLED=true|false` (default `false`)
- `WEB_SEARCH_ENGINES=duckduckgo,brave,mojeek` (ordered list)
- `WEB_SEARCH_MAX_RESULTS=5`
- `WEB_SEARCH_PAGE_CONTENT_MAX=8000` (chars per page)

## Out of scope
- Image search
- News search
- Search history persistence
- Custom search engine APIs (SerpAPI, etc.)

## Required tests
- Search returns results from privacy-first engine
- Fallback to secondary engine on failure
- Page content extraction strips boilerplate
- Domain block list enforced
- SSRF protection on fetched URLs
- Search disabled → tool not available to LLM
- Tool call appears in transcript
- Cache hit on repeated query

## Acceptance
All gates pass. `ARCHITECTURE.md` updated with search tool architecture. `README.md` documents configuration.

Commit: `feat(phase-16): server-side web search tool`
Tag: `phase-16`

Deliver the phase report and **STOP**.
