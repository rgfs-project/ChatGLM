import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  clearSearchCache,
  extractText,
  loadWebSearchConfig,
  registerSearchEngine,
  urlAllowed,
  webSearch,
} from './websearch.js';

afterEach(() => {
  vi.unstubAllGlobals();
  clearSearchCache();
});

const enabled = (env: Record<string, string>) =>
  loadWebSearchConfig({ WEB_SEARCH_ENABLED: 'true', ...env });

describe('web search (Phase 16)', () => {
  it('is disabled by default; the disabled module throws instead of searching', async () => {
    const cfg = loadWebSearchConfig({});
    expect(cfg.enabled).toBe(false);
    await expect(webSearch('anything', cfg)).rejects.toThrow('disabled');
  });

  it('extractText strips tags/scripts and collapses whitespace', () => {
    const html =
      '<html><head><script>var x = "<b>evil</b>";</script></head><body><h1>T</h1><p>  a   b </p></body></html>';
    const text = extractText(html);
    expect(text).toBe('T a b');
    expect(text).not.toContain('<');
  });

  it('the domain policy blocks blocked hosts and honors the allowlist', () => {
    const cfg = enabled({ WEB_SEARCH_BLOCKED_DOMAINS: 'evil.example' });
    expect(urlAllowed('https://ok.example/page', cfg)).toBe(true);
    expect(urlAllowed('https://evil.example/x', cfg)).toBe(false);
    expect(urlAllowed('https://sub.evil.example/y', cfg)).toBe(false);
    expect(urlAllowed('ftp://ok.example', cfg)).toBe(false);
    const allow = enabled({ WEB_SEARCH_ALLOWED_DOMAINS: 'a.example' });
    expect(urlAllowed('https://a.example/z', allow)).toBe(true);
    expect(urlAllowed('https://b.example/z', allow)).toBe(false);
  });

  it('returns results from the privacy-first engine; a dead engine never starves it', async () => {
    registerSearchEngine('dead', async () => {
      throw new Error('dead engine');
    });
    registerSearchEngine('privacy-first', async (q) => [
      { title: `Result for ${q}`, url: 'https://pp.example/x', snippet: 'privacy first' },
    ]);
    registerSearchEngine('commercial', async () => [
      { title: 'c', url: 'https://c.example', snippet: '' },
    ]);
    const cfg = enabled({
      WEB_SEARCH_ENGINES: 'dead,privacy-first,commercial',
      WEB_SEARCH_MAX_RESULTS: '3',
    });
    const first = await webSearch('hello world', cfg);
    expect(first.engine).toBe('privacy-first');
    expect(first.cached).toBe(false);
    expect(first.results[0]!.title).toContain('hello world');
  });

  it('caches per query hash: the second call is a cache hit', async () => {
    const spy = vi.fn(async () => [{ title: 'A', url: 'https://a.example', snippet: '' }]);
    registerSearchEngine('cached-engine', spy);
    const cfg = enabled({ WEB_SEARCH_ENGINES: 'cached-engine' });
    const a = await webSearch('one query', cfg);
    const b = await webSearch('one query', cfg);
    expect(a.cached).toBe(false);
    expect(b.cached).toBe(true);
    expect(b.results).toEqual(a.results);
    expect(spy).toHaveBeenCalledTimes(1);
    // A different query is a different key: the engine runs again.
    const c = await webSearch('another query', cfg);
    expect(c.cached).toBe(false);
    expect(spy).toHaveBeenCalledTimes(2);
  });

  it('page fetches never touch a blocked domain (policy before transport)', async () => {
    const { fetchPageText } = await import('./websearch.js');
    const cfg = enabled({ WEB_SEARCH_BLOCKED_DOMAINS: 'blocked.example' });
    await expect(fetchPageText({ url: 'https://blocked.example/big', cfg })).rejects.toThrow(
      'blocked by domain policy',
    );
  });
});
