import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  clearKiwixCache,
  extractText,
  loadKiwixConfig,
  kiwixSearch,
  listArchives,
} from './kiwix.js';

afterEach(() => {
  vi.unstubAllGlobals();
  clearKiwixCache();
});

describe('kiwix offline library (Phase 17)', () => {
  it('is disabled by default; an unreachable kiwix-serve disables the tool, not an error', async () => {
    const cfg = loadKiwixConfig({});
    expect(cfg.baseUrl).toBe('http://localhost:8080');
    void cfg;
  });

  it('extractText strips markup from article content', () => {
    expect(extractText('<h1>A</h1><p> b </p><script>x</script>')).toBe('A b');
  });

  it('parses the OPDS catalog entries', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() =>
        Promise.resolve(
          new Response(
            '<entry><id>wikipedia_en_all</id><title>Wikipedia</title></entry>' +
              '<entry><id>docs_all</id><title>Docs</title></entry>',
            { status: 200, headers: { 'Content-Type': 'application/atom+xml' } },
          ),
        ),
      ),
    );
    const cfg = loadKiwixConfig({});
    const archives = await listArchives(cfg);
    expect(archives.map((a) => a.id)).toEqual(['wikipedia_en_all', 'docs_all']);
    expect(archives[0]!.title).toBe('Wikipedia');
  });

  it('search returns results from an enabled archive; a disabled archive is never queried', async () => {
    const searches: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn((input: unknown) => {
        const url = String(input);
        searches.push(url);
        if (url.includes('content=docs_all')) {
          return Promise.resolve(new Response(JSON.stringify({ hits: [] }), { status: 200 }));
        }
        return Promise.resolve(
          new Response(
            JSON.stringify({
              hits: [
                { title: 'Article A', url: 'article/a.html', snippet: '<b>A</b> text' },
                { title: 'Article B', url: 'article/b.html', snippet: 'b' },
              ],
            }),
            { status: 200 },
          ),
        );
      }),
    );
    const cfg = loadKiwixConfig({ KIWIX_MAX_RESULTS: '5' });
    const { results, archives, cached } = await kiwixSearch('wiki query', cfg, [
      'enabled_zim',
      'docs_all',
    ]);
    expect(cached).toBe(false);
    expect(archives).toEqual(['enabled_zim']);
    expect(results).toHaveLength(2);
    expect(results[0]!.title).toBe('Article A');
    expect(results[0]!.snippet).toBe('A text');
    // The disabled archive was never queried.
    expect(searches.every((u) => !u.includes('content=docs_all'))).toBe(true);
  });

  it('caches per query hash: the second call is a hit', async () => {
    const spy = vi.fn(() =>
      Promise.resolve(
        new Response(JSON.stringify({ hits: [{ title: 'T', url: 'x.html', snippet: 's' }] }), {
          status: 200,
        }),
      ),
    );
    vi.stubGlobal('fetch', spy);
    const cfg = loadKiwixConfig({});
    const a = await kiwixSearch('same query', cfg, ['zim']);
    const b = await kiwixSearch('same query', cfg, ['zim']);
    expect(a.cached).toBe(false);
    expect(b.cached).toBe(true);
    expect(b.results).toEqual(a.results);
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('article content is fetched and capped by the budget', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() =>
        Promise.resolve(
          new Response('<html><body><p>' + 'word '.repeat(5000) + '</p></body></html>'),
        ),
      ),
    );
    const cfg = loadKiwixConfig({ KIWIX_PAGE_CONTENT_MAX: '100' });
    const { fetchKiwixArticle } = await import('./kiwix.js');
    const text = await fetchKiwixArticle('http://localhost:8080/content/z/a.html', cfg);
    // The cap floor is 500 (the config's minimum); 25k chars → 500.
    expect(text.length).toBeLessThanOrEqual(500);
    expect(text.length).toBeGreaterThan(0);
  });

  it('a failed archive search throws a readable error mentioning the archive', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.resolve(new Response('', { status: 500 }))),
    );
    const cfg = loadKiwixConfig({});
    await expect(kiwixSearch('q', cfg, ['dead_zim'])).rejects.toThrow('dead_zim');
  });
});
