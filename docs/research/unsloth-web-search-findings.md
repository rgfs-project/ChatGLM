# Research Findings: Unsloth Studio Web Search Implementation

> **Purpose**: Learn how Unsloth Studio implements web search to inform our own implementation.
> **Source**: [unslothai/unsloth](https://github.com/unslothai/unsloth) — `studio/backend/core/inference/`
> **License note**: Unsloth Studio is AGPL-3.0. This document describes patterns and approaches only — no code is copied. Our implementation will be original.

---

## 1. Overview

Unsloth Studio's web search is a **server-side tool** that the LLM can invoke during tool-calling. Key characteristics:

- **No API keys required** — scrapes public search engine HTML pages directly
- **Privacy-first engine ordering** — privacy-respecting engines tried first
- **Actually fetches pages** — not just snippets; visits URLs to extract full content
- **Context-aware** — caps page text based on the model's context window
- **Domain policies** — allow/block lists enforced server-side

---

## 2. Search Backend: `ddgs` Library

**Library**: [`ddgs`](https://github.com/deedy5/ddgs) (pinned at `9.14.4`)

**What it does**: Scrapes search engine HTML pages rather than using official APIs. No API keys, no quotas, no accounts.

**How it works**:
- Sends HTTP requests to search engine endpoints (e.g., `html.duckduckgo.com/html/`)
- Parses HTML responses to extract results
- Uses `primp` for browser TLS/HTTP2 fingerprint impersonation on some engines

**Engines supported by ddgs** (as observed): `duckduckgo`, `brave`, `wikipedia`, `mojeek`, `startpage`, `grokipedia`, `google`, `yahoo`, `yandex`, `bing`

---

## 3. Tiered Search Engine System

Unsloth defines search engines in tiers — privacy-aware engines first, commercial engines as fallback:

```python
_SEARCH_ENGINE_TIERS = (
    ("wikipedia", "brave", "duckduckgo", "mojeek", "startpage"),  # Tier 1: privacy-aware
    ("grokipedia", "google", "yahoo"),                              # Tier 2: fallback
)
```

**Key insight — worker cap interaction**:
`ddgs` runs `min(len(unique_providers), ceil(max_results/10)+1)` concurrent workers. This means:
- With `max_results=5` → 2 workers → only first 2 engines in tier are queried
- With `max_results=20` → 3 workers → first 3 engines queried
- **Engines listed later may never be contacted** — tier order silently determines which engines are used

**Problem**: If a dead/slow engine occupies an early slot, the entire search can hang for the full tool budget (observed: 600s) and return zero results, discarding results from live engines.

---

## 4. Web Access Policy (`web_access_policy.py`)

A canonical policy module for server-side web tools. Key patterns:

### Domain Normalization
- Lowercase, strip trailing dots
- IDNA encoding for international domains
- Rejects: control characters, backslashes, `/`, `@`, `?`, `#`, schemes, ports
- Rejects non-canonical numeric IP hostnames (e.g., `0x7f.1`)
- Max 253 chars, validates each label against regex

### Policy Structure
```python
{
    "allowedDomains": [],   # Max 100 entries
    "blockedDomains": []    # Max 100 entries
}
```

### URL Validation (`check_url_access`)
Returns `(allowed, reason, canonical_hostname)`:
- Only `http`/`https` schemes allowed
- Rejects URL credentials (`user:pass@host`)
- Rejects encoded hostnames (`%` in netloc)
- Rejects invalid characters (whitespace, control chars, backslashes)
- Checks hostname against allow/block policy

### Domain Matching
- Exact match or subdomain: `hostname == domain or hostname.endswith(f".{domain}")`
- Blocked domains checked first, then allowed list

### Search Query Scoping (`scope_search_query`)
When an allow-list is active, appends `site:` filters to the query:
- Max 8 `site:` filters (most engines stop honoring beyond this)
- Rotates the window by query hash (CRC32) so all allowed domains stay reachable
- Example: `query (site:example.com OR site:other.com)`

### Prompt Injection (`website_policy_prompt`)
Injects policy instructions into the system prompt so the model knows the constraints:
> "Website access limits are enforced by the application. Only search or fetch these domains... Blocked search results are unavailable; do not try to work around these limits."

---

## 5. Image Search (`search_images.py`)

Pattern for handling image results securely:

### Opaque ID + Thumbnail Proxy
- Neither the model nor the browser ever sees the original image URL
- Server generates opaque 12-hex-char IDs
- Server fetches, validates, resizes, and caches thumbnails
- Browser receives a proxy URL with the opaque ID

### Limits
| Parameter | Value |
|-----------|-------|
| Max images per search | 6 |
| Max thumbnail bytes | 3 MB |
| Thumbnail edge | 320 px |
| Max image pixels | 6,000,000 (decompression bomb protection) |
| Allowed formats | JPEG, PNG, GIF, WEBP |
| Fetch timeout | 10 s |
| Max concurrent fetches | 4 |

### Cache Strategy
- Registry TTL: 24 hours, max 2000 entries
- Cache directory persists beyond registry (reopened chats keep pictures)
- Generation-based cache invalidation for race-safe clearing

### SSRF Protection
- Pre-filter: reject `localhost`, `.local`, `.internal` hostnames
- Fetch re-resolves DNS and pins the connection to the validated IP

---

## 6. Web Page Fetching

From docs and issue discussions:

- **Actually visits pages** — "doesn't just scan through website summaries"
- **Context-aware capping** — page text is capped based on the model's context window
- **Text extraction** — converts HTML to readable text before feeding to the model
- **URL fetch as search** — `web_search(url=...)` fetches and returns page text directly

---

## 7. Auto Compaction (Related Finding)

Unsloth Studio has **auto compaction** — when a chat fills its context window:
- Older turns (including earlier web search results) move to a **searchable archive**
- The model can still look them up when needed
- This is a "rolling context window" approach

This is directly relevant to our Phase 19 (Auto Compaction) planning.

---

## 8. Known Issues & Lessons Learned

From GitHub issues #16664, #12638, #5806:

### Issue: DuckDuckGo anti-bot detection
- `ddgs` sends only a random `User-Agent` (often mobile)
- DuckDuckGo returns HTTP 202 (anti-bot page) without proper `Accept` header
- Fix: desktop UA + `Accept: text/html` header required
- `ddgs`'s TLS/HTTP2 fingerprint randomization may increase anomaly score

### Issue: No per-request timeout cap
- Per-request socket timeout bounded only by remaining tool budget
- A single dead engine can consume the entire 600s budget
- **Lesson**: Cap per-engine timeout independently (e.g., 8-10s per engine hop)

### Issue: No partial results
- If any engine in the worker set hangs, all results are discarded
- **Lesson**: Return partial results from live engines even when others fail

### Issue: Silent failures
- When all engines fail, user only sees "No results found."
- No per-engine status (HTTP codes, exceptions) surfaced
- **Lesson**: Surface per-engine diagnostics in logs and optionally in tool results

### Issue: Engine deprecation
- Newer `ddgs` versions disabled Yandex, Google, Bing due to anti-bot measures
- **Lesson**: Don't hard-depend on specific engines; make backends pluggable

---

## 9. Architecture Summary

```
┌─────────────────────────────────────────────────────────────┐
│                        LLM Chat                              │
│  Model decides to call web_search tool                       │
└─────────────────────┬───────────────────────────────────────┘
                      │
                      ▼
┌─────────────────────────────────────────────────────────────┐
│                   Tool Call Layer                            │
│  • Parse tool call from model output                         │
│  • Validate arguments                                        │
│  • Check web access policy                                   │
└─────────────────────┬───────────────────────────────────────┘
                      │
                      ▼
┌─────────────────────────────────────────────────────────────┐
│                   Web Search Tool                            │
│  • Scope query with site: filters (if allow-list active)     │
│  • Resolve engine tiers                                      │
│  • Call ddgs library with engine list                        │
│  • Deduplicate results by canonicalized URL                  │
└─────────────────────┬───────────────────────────────────────┘
                      │
                      ▼
┌─────────────────────────────────────────────────────────────┐
│                   ddgs Library                               │
│  • Tier 1: wikipedia, brave, duckduckgo, mojeek, startpage   │
│  • Tier 2: grokipedia, google, yahoo                         │
│  • Scrapes HTML, parses results                              │
└─────────────────────┬───────────────────────────────────────┘
                      │
                      ▼
┌─────────────────────────────────────────────────────────────┐
│                   Result Processing                          │
│  • Cap text to context budget                                │
│  • Fetch full page content for top results                   │
│  • Return formatted results to model                         │
└─────────────────────────────────────────────────────────────┘
```

---

## 10. Recommendations for Our Implementation

Based on these findings, our Phase 18 (Web Browsing & Search) should:

1. **Pluggable search backends** — Don't hardcode to one library. Support SearXNG (self-hosted), ddgs-style scraping, and API-based providers (Brave, Tavily) as configurable backends.

2. **Per-engine timeout caps** — Independent of overall tool budget. ~8-10s per engine.

3. **Partial results** — Return what we have even if some backends fail.

4. **Domain allow/block policies** — Adopt the pattern from `web_access_policy.py`: normalized domains, subdomain matching, query scoping with `site:` filters.

5. **SSRF protection** — DNS resolution + IP pinning at request time, not just URL string validation. Block private ranges, cloud metadata endpoints.

6. **Context-aware fetching** — Cap fetched page content to fit the model's context budget.

7. **Opaque resource IDs** — For images and fetched content, use server-generated IDs with a proxy, never expose original URLs to the browser.

8. **Observability** — Log per-engine status, surface failures clearly.

9. **Prompt-level policy injection** — Tell the model about access constraints so it doesn't try to work around them.

---

## References

- [Unsloth GitHub Repository](https://github.com/unslothai/unsloth)
- [Issue #16664: web_search returns "No results found"](https://github.com/unslothai/unsloth/issues/16664)
- [Issue #5806: Better Websearch](https://github.com/unslothai/unsloth/issues/5806)
- [Issue #6323: Web Search Privacy](https://github.com/unslothai/unsloth/issues/6323)
- [PR #13032: HTTP/1.1 retry for web search](https://github.com/unslothai/unsloth/pull/13032)
- [ddgs Library](https://github.com/deedy5/ddgs)
- [Unsloth Docs: Chat](https://unsloth.ai/docs/new/studio/chat)
- Source files examined:
  - `studio/backend/core/inference/web_access_policy.py`
  - `studio/backend/core/inference/search_images.py`
  - `studio/backend/core/inference/tools.py` (referenced, not fully read due to size)
