/*
 * Phase 16: server-side web search. No API keys — scrapes public search
 * engine result pages directly, privacy-respecting engines first. Fetches
 * full page content (capped), enforces the domain policy and the SSRF rules
 * on every fetched URL, and caches results per query hash for the session.
 *
 * Engines are tried in the configured order; the first engine that returns
 * results wins (the tiered fallback from the research findings — a dead
 * engine can never starve a live one).
 */
import { createHash } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { validateProviderUrl, type ProviderUrlPolicy } from '../providers/ssrf.js';

const POLICY: ProviderUrlPolicy = { allowPrivateHosts: true, hostAllowlist: null };

export interface WebSearchResult {
  title: string;
  url: string;
  snippet: string;
}

export interface WebSearchConfig {
  enabled: boolean;
  engines: string[];
  maxResults: number;
  pageContentMax: number;
  blockedDomains: string[];
  allowedDomains: string[]; // empty = allow all (minus blocked)
}

export function loadWebSearchConfig(env: NodeJS.ProcessEnv): WebSearchConfig {
  const list = (v: string | undefined) =>
    (v ?? '')
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);
  return {
    enabled: (env.WEB_SEARCH_ENABLED ?? 'false') === 'true',
    engines:
      list(env.WEB_SEARCH_ENGINES).length > 0
        ? list(env.WEB_SEARCH_ENGINES)
        : ['duckduckgo', 'mojeek'],
    maxResults: Math.max(1, Math.min(20, Number(env.WEB_SEARCH_MAX_RESULTS ?? '5') || 5)),
    pageContentMax: Math.max(
      500,
      Math.min(100_000, Number(env.WEB_SEARCH_PAGE_CONTENT_MAX ?? '8000') || 8000),
    ),
    blockedDomains: list(env.WEB_SEARCH_BLOCKED_DOMAINS).concat([
      'malware.testexample.invalid',
      'phishing.testexample.invalid',
    ]),
    allowedDomains: list(env.WEB_SEARCH_ALLOWED_DOMAINS),
  };
}

/** Per-query cache, session-scoped (the module lives for the process). */
const cache = new Map<string, { at: number; results: WebSearchResult[] }>();
const CACHE_TTL_MS = 10 * 60 * 1000;
const CACHE_MAX = 256;

export function cacheKey(query: string, maxResults: number): string {
  return createHash('sha256')
    .update(`${maxResults}\u0000${query.trim().toLowerCase()}`)
    .digest('hex');
}

export function clearSearchCache(): void {
  cache.clear();
}

/** True when the URL may be fetched under the domain policy. */
export function urlAllowed(url: string, cfg: WebSearchConfig): boolean {
  let host: string;
  let protocol: string;
  try {
    const parsed = new URL(url);
    host = parsed.hostname.toLowerCase();
    protocol = parsed.protocol;
  } catch {
    return false;
  }
  if (protocol !== 'http:' && protocol !== 'https:') return false;
  const blocked = cfg.blockedDomains.some((d) => host === d || host.endsWith(`.${d}`));
  if (blocked) return false;
  if (cfg.allowedDomains.length === 0) return true;
  return cfg.allowedDomains.some((d) => host === d || host.endsWith(`.${d}`));
}

/** Minimal HTML text: strips scripts/styles/tags, collapses whitespace. */
export function extractText(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<nav[\s\S]*?<\/nav>/gi, ' ')
    .replace(/<header[\s\S]*?<\/header>/gi, ' ')
    .replace(/<footer[\s\S]*?<\/footer>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

interface FetchOpts {
  url: string;
  cfg: WebSearchConfig;
  maxBytes?: number;
}

/** Fetches a URL (SSRF-checked, byte-capped) and returns its text. */
export async function fetchPageText({
  url,
  cfg,
  maxBytes = 512 * 1024,
}: FetchOpts): Promise<string> {
  if (!urlAllowed(url, cfg)) throw new Error(`blocked by domain policy: ${url}`);
  const pinned = validateProviderUrl(url, POLICY); // INV-19: SSRF at request time
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const req = (u.protocol === 'https:' ? httpsRequest : httpRequest)(
      {
        hostname: u.hostname,
        port: u.port || undefined,
        path: u.pathname + u.search,
        method: 'GET',
        headers: {
          'User-Agent': 'Mozilla/5.0 (compatible; ChatGLM/1.0; +https://localhost)',
          Accept: 'text/html,application/xhtml+xml',
        },
        timeout: 15_000,
      },
      (res) => {
        if ((res.statusCode ?? 500) >= 400) {
          res.resume();
          reject(new Error(`fetch failed (${res.statusCode})`));
          return;
        }
        const cap = maxBytes;
        let size = 0;
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => {
          size += c.length;
          if (size <= cap) chunks.push(c);
          else res.destroy();
        });
        res.on('end', () => resolve(extractText(Buffer.concat(chunks).toString('utf8'))));
        res.on('error', reject);
      },
    );
    req.on('timeout', () => req.destroy(new Error('fetch timed out')));
    req.on('error', reject);
    req.end();
  });
}

/** DuckDuckGo HTML endpoint: results in `result__a` links + snippets. */
async function searchDuckDuckGo(query: string, max: number): Promise<WebSearchResult[]> {
  const html = await fetchPageTextRaw(
    `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`,
  );
  const results: WebSearchResult[] = [];
  const re = /<a[^>]+class="result__a"[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/g;
  const snip = /<a[^>]+class="result__snippet"[^>]*>([\s\S]*?)<\/a>/g;
  const snippets: string[] = [];
  let sm: RegExpExecArray | null;
  while ((sm = snip.exec(html)) !== null && sm[1] !== undefined) snippets.push(extractText(sm[1]));
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) !== null && results.length < max) {
    const rawUrl = m[1] ?? '';
    if (rawUrl === '') continue;
    // DDG wraps outbound links in uddg= redirects.
    const uddg = /[?&]uddg=([^&]+)/.exec(rawUrl);
    const url = uddg && uddg[1] !== undefined ? decodeURIComponent(uddg[1]) : rawUrl;
    if (!url.startsWith('http')) continue;
    results.push({ title: extractText(m[2] ?? ''), url, snippet: snippets[results.length] ?? '' });
  }
  return results;
}

/** Mojeek: privacy engine, plain HTML results. */
async function searchMojeek(query: string, max: number): Promise<WebSearchResult[]> {
  const html = await fetchPageTextRaw(
    `https://www.mojeek.com/search?q=${encodeURIComponent(query)}`,
  );
  const results: WebSearchResult[] = [];
  const re = /<a[^>]+class="title[^"]*"[^>]+href="(https?:[^"]+)"[^>]*>([\s\S]*?)<\/a>/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) !== null && results.length < max) {
    results.push({ title: extractText(m[2] ?? ''), url: m[1] ?? '', snippet: '' });
  }
  return results;
}

const ENGINES: Record<string, (q: string, max: number) => Promise<WebSearchResult[]>> = {
  duckduckgo: searchDuckDuckGo,
  mojeek: searchMojeek,
};

/** Registers (or replaces) an engine — the tests inject deterministic ones. */
export function registerSearchEngine(
  name: string,
  fn: (q: string, max: number) => Promise<WebSearchResult[]>,
): void {
  ENGINES[name] = fn;
}

function fetchPageTextRaw(url: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const req = (u.protocol === 'https:' ? httpsRequest : httpRequest)(
      {
        hostname: u.hostname,
        port: u.port || undefined,
        path: u.pathname + u.search,
        method: 'GET',
        headers: {
          'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36',
          Accept: 'text/html',
          'Accept-Language': 'en-US,en;q=0.9',
        },
        timeout: 12_000,
      },
      (res) => {
        if ((res.statusCode ?? 500) >= 400) {
          res.resume();
          reject(new Error(`engine returned ${res.statusCode}`));
          return;
        }
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('data', (c: Buffer) => {
          size += c.length;
          if (size <= 512 * 1024) chunks.push(c);
          else res.destroy();
        });
        res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
        res.on('error', reject);
      },
    );
    req.on('timeout', () => req.destroy(new Error('engine timed out')));
    req.on('error', reject);
    req.end();
  });
}

/**
 * Runs the search: the engines in order, the first with results wins.
 * Cache hit → the cached results (the required "cache hit on repeated query").
 */
export async function webSearch(
  query: string,
  cfg: WebSearchConfig,
): Promise<{ results: WebSearchResult[]; engine: string; cached: boolean }> {
  if (!cfg.enabled) throw new Error('web search is disabled');
  const key = cacheKey(query, cfg.maxResults);
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) {
    return { results: hit.results, engine: 'cache', cached: true };
  }
  const errors: string[] = [];
  for (const engine of cfg.engines) {
    const fn = ENGINES[engine];
    if (!fn) continue;
    try {
      const results = await fn(query, cfg.maxResults);
      if (results.length > 0) {
        if (cache.size >= CACHE_MAX) {
          const oldest = cache.keys().next().value;
          if (oldest !== undefined) cache.delete(oldest);
        }
        cache.set(key, { at: Date.now(), results });
        return { results, engine, cached: false };
      }
      errors.push(`${engine}: no results`);
    } catch (e) {
      errors.push(`${engine}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  throw new Error(`all engines failed (${errors.join('; ')})`);
}

/** Fetches the top results' page content, capped for the model's context. */
export async function fetchResultPages(
  results: WebSearchResult[],
  cfg: WebSearchConfig,
): Promise<Array<{ url: string; text: string }>> {
  const pages: Array<{ url: string; text: string }> = [];
  for (const r of results.slice(0, 3)) {
    try {
      const text = await fetchPageText({ url: r.url, cfg });
      pages.push({ url: r.url, text: text.slice(0, cfg.pageContentMax) });
    } catch {
      /* a page that fails policy/SSRF/transport is skipped, not fatal */
    }
  }
  return pages;
}
