/*
 * Phase 17: the kiwix offline library. The LLM may call search_offline
 * during generation: queries go to kiwix-serve's search endpoint (no keys,
 * no scraping — a real API), the article content is fetched and injected
 * into context (capped), and results are cached per query hash.
 *
 * kiwix-serve itself is an external dependency (out of scope here): the
 * client only talks to its HTTP API. KIWIX_BASE_URL must be reachable on
 * boot — an unreachable kiwix-serve disables the tool (never an error).
 */
import { createHash } from 'node:crypto';

/** Minimal readable text: strips scripts/tags, collapses whitespace. */
export function extractText(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<nav[\s\S]*?<\/nav>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export interface KiwixResult {
  title: string;
  url: string;
  snippet: string;
  zim: string;
}

export interface KiwixConfig {
  baseUrl: string;
  defaultArchives: string[];
  maxResults: number;
  contentMax: number;
}

export function loadKiwixConfig(env: NodeJS.ProcessEnv): KiwixConfig {
  return {
    baseUrl: (env.KIWIX_BASE_URL ?? 'http://localhost:8080').replace(/\/+$/, ''),
    defaultArchives: (env.KIWIX_DEFAULT_ARCHIVES ?? 'wikipedia_en_all')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
    maxResults: Math.max(1, Math.min(20, Number(env.KIWIX_MAX_RESULTS ?? '5') || 5)),
    contentMax: Math.max(
      500,
      Math.min(100_000, Number(env.KIWIX_PAGE_CONTENT_MAX ?? '8000') || 8000),
    ),
  };
}

/** Catalog: the ZIM archives kiwix-serve serves (OPDS entries, simplified). */
export async function listArchives(
  cfg: KiwixConfig,
): Promise<Array<{ id: string; title: string }>> {
  const res = await fetch(`${cfg.baseUrl}/catalog/v2/entries?count=100`, {
    headers: { Accept: 'application/atom+xml' },
    signal: AbortSignal.timeout(5000),
  });
  if (!res.ok) throw new Error(`catalog returned ${res.status}`);
  const xml = await res.text();
  const entries: Array<{ id: string; title: string }> = [];
  const re = /<entry>([\s\S]*?)<\/entry>/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(xml)) !== null) {
    const id = /<id>([^<]+)<\/id>/.exec(m[1] ?? '')?.[1];
    const title = /<title>([^<]+)<\/title>/.exec(m[1] ?? '')?.[1];
    if (id !== undefined && title !== undefined) entries.push({ id, title });
  }
  return entries;
}

export async function kiwixHealthy(cfg: KiwixConfig): Promise<boolean> {
  try {
    const res = await fetch(`${cfg.baseUrl}/search?format=json&pattern=a`, {
      signal: AbortSignal.timeout(4000),
    });
    return res.ok;
  } catch {
    return false;
  }
}

export function kiwixCacheKey(query: string, max: number): string {
  return createHash('sha256')
    .update(`kiwix\u0000${max}\u0000${query.trim().toLowerCase()}`)
    .digest('hex');
}

interface Entry {
  hits: Array<{ zim?: unknown; title?: unknown; snippet?: unknown; url?: unknown }>;
}

/** kiwix-serve search: `?content=<zim>&pattern=<q>&format=json`. */
export async function searchArchive(
  zim: string,
  query: string,
  cfg: KiwixConfig,
): Promise<KiwixResult[]> {
  const url = `${cfg.baseUrl}/search?content=${encodeURIComponent(zim)}&pattern=${encodeURIComponent(query)}&format=json`;
  const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
  if (!res.ok) throw new Error(`kiwix search returned ${res.status}`);
  const body = (await res.json()) as Entry;
  const out: KiwixResult[] = [];
  for (const h of body.hits ?? []) {
    if (typeof h.title !== 'string' || typeof h.url !== 'string') continue;
    out.push({
      title: h.title,
      url: `${cfg.baseUrl}/content/${zim}/${h.url}`,
      snippet: typeof h.snippet === 'string' ? h.snippet.replace(/<[^>]+>/g, '') : '',
      zim,
    });
  }
  return out.slice(0, cfg.maxResults);
}

/** The article's full content (readable text, capped). */
export async function fetchKiwixArticle(url: string, cfg: KiwixConfig): Promise<string> {
  const res = await fetch(url, { signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw new Error(`article returned ${res.status}`);
  const html = await res.text();
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<nav[\s\S]*?<\/nav>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, cfg.contentMax);
}

const kiwixCache = new Map<string, { at: number; results: KiwixResult[] }>();
const KIWIX_CACHE_TTL_MS = 10 * 60 * 1000;
const KIWIX_CACHE_MAX = 256;

export function clearKiwixCache(): void {
  kiwixCache.clear();
}

/** Searches the enabled archives; the first archive with results wins. */
export async function kiwixSearch(
  query: string,
  cfg: KiwixConfig,
  enabledArchives: string[],
): Promise<{ results: KiwixResult[]; archives: string[]; cached: boolean }> {
  const key = kiwixCacheKey(query, cfg.maxResults);
  const hit = kiwixCache.get(key);
  if (hit && Date.now() - hit.at < KIWIX_CACHE_TTL_MS) {
    return {
      results: hit.results,
      archives: [...new Set(hit.results.map((r) => r.zim))],
      cached: true,
    };
  }
  const errors: string[] = [];
  for (const zim of enabledArchives) {
    try {
      const results = await searchArchive(zim, query, cfg);
      if (results.length > 0) {
        if (kiwixCache.size >= KIWIX_CACHE_MAX) {
          const oldest = kiwixCache.keys().next().value;
          if (oldest !== undefined) kiwixCache.delete(oldest);
        }
        kiwixCache.set(key, { at: Date.now(), results });
        return { results, archives: [zim], cached: false };
      }
    } catch (e) {
      errors.push(`${zim}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  throw new Error(`kiwix returned nothing (${errors.join('; ')})`);
}
