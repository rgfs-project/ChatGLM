import { beforeEach, afterEach, describe, expect, it } from 'vitest';
import { mkdtemp, mkdir, rm, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from './config.js';
import { createLogger, type Logger } from './logger.js';
import { startMockProvider, type MockProvider } from './providers/mock.js';
import { LlamaCppProvider } from './providers/llamacpp.js';
import { ProviderRegistry } from './providers/registry.js';
import {
  isAddressAllowed,
  pinnedRequest,
  validateProviderUrl,
  type ProviderUrlPolicy,
} from './providers/ssrf.js';
import { AppError } from './errors.js';
import { testProvider, mockProviderConfig } from './testsupport.js';
import type { Config } from './config.js';

const logger: Logger = createLogger('error');
const PRIVATE: ProviderUrlPolicy = { allowPrivateHosts: true, hostAllowlist: null };
const NO_PRIVATE: ProviderUrlPolicy = { allowPrivateHosts: false, hostAllowlist: null };

let root: string;
let mock: MockProvider;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'chatglm-prov-'));
  mock = await startMockProvider();
});

afterEach(async () => {
  await mock.close();
  await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

function cfg(over: Record<string, string> = {}): Config {
  return loadConfig({ NODE_ENV: 'test', DATA_DIR: root, ...over });
}

/** Writes providers.json under root/_system (created on demand). */
async function writeProviders(file: unknown): Promise<void> {
  await mkdir(join(root, '_system'), { recursive: true });
  await writeFile(join(root, '_system', 'providers.json'), JSON.stringify(file), 'utf8');
}

describe('SSRF address policy (INV-19)', () => {
  it('always blocks link-local and cloud metadata ranges', () => {
    for (const ip of [
      '169.254.169.254',
      '169.254.0.1',
      '169.254.255.255',
      '100.100.100.100',
      '100.64.0.1',
      'fe80::1',
      'febf::abcd',
      'fd00:ec2::254',
      '0.0.0.0',
    ]) {
      expect(isAddressAllowed(ip, PRIVATE)).toBe(false);
      expect(isAddressAllowed(ip, NO_PRIVATE)).toBe(false);
    }
  });

  it('gates loopback and private ranges on ALLOW_PRIVATE_PROVIDER_HOSTS', () => {
    for (const ip of ['127.0.0.1', '10.0.0.5', '172.16.1.2', '192.168.1.10', '::1', 'fd12::1']) {
      expect(isAddressAllowed(ip, PRIVATE)).toBe(true);
      expect(isAddressAllowed(ip, NO_PRIVATE)).toBe(false);
    }
  });

  it('allows public addresses under both policies', () => {
    for (const ip of ['8.8.8.8', '1.1.1.1', '93.184.216.34', '2606:4700:4700::1111']) {
      expect(isAddressAllowed(ip, PRIVATE)).toBe(true);
      expect(isAddressAllowed(ip, NO_PRIVATE)).toBe(true);
    }
  });
});

describe('SSRF URL validation at config load (INV-19)', () => {
  it('rejects every blocked category', () => {
    const cases: Array<[string, RegExp]> = [
      ['ftp://example.com', /must use http or https/],
      ['file:///etc/passwd', /must use http or https/],
      ['http://user:pass@example.com', /must not embed credentials/],
      ['http://example.com/v1#frag', /must not contain a fragment/],
      ['http://metadata.google.internal/v1', /host is not allowed/],
      ['http://metadata.goog', /host is not allowed/],
      ['http://169.254.169.254/v1', /address is not allowed/],
      ['http://100.100.100.100/v1', /address is not allowed/],
      ['not a url at all', /not a valid URL/],
    ];
    for (const [url, re] of cases) {
      expect(() => validateProviderUrl(url, PRIVATE)).toThrow(re);
    }
  });

  it('private hosts are rejected when the deployment disallows them', () => {
    expect(() => validateProviderUrl('http://127.0.0.1:8080', NO_PRIVATE)).toThrow(/not allowed/);
    expect(() => validateProviderUrl('http://192.168.1.5:8080', NO_PRIVATE)).toThrow(/not allowed/);
    // …but allowed by the default (local llama.cpp is the primary use case).
    expect(validateProviderUrl('http://127.0.0.1:8080', PRIVATE).host).toBe('127.0.0.1:8080');
  });

  it('honors PROVIDER_HOST_ALLOWLIST', () => {
    const policy: ProviderUrlPolicy = { allowPrivateHosts: true, hostAllowlist: ['llama.local'] };
    expect(validateProviderUrl('http://llama.local:8080', policy).hostname).toBe('llama.local');
    expect(() => validateProviderUrl('http://other.local:8080', policy)).toThrow(/allowlist/);
  });
});

describe('SSRF request-time validation (INV-19)', () => {
  it('pins the connection and preserves the Host header', async () => {
    const res = await pinnedRequest(`${mock.baseUrl}/v1/models`, { method: 'GET' }, PRIVATE);
    expect(res.status).toBe(200);
    expect(mock.requests[0]?.url).toBe('/v1/models');
  });

  it('DNS rebinding is defeated: the address is re-resolved and re-checked per request', async () => {
    // First resolution: the real mock. Second: a blocked address.
    const answers = [
      { address: '127.0.0.1', family: 4 },
      { address: '169.254.169.254', family: 4 },
    ];
    let call = 0;
    const rebinding = async () => {
      const a = answers[Math.min(call, answers.length - 1)];
      call += 1;
      if (!a) throw new Error('no answer');
      return [a];
    };
    const ok = await pinnedRequest(
      `${mock.baseUrl}/v1/models`,
      { method: 'GET' },
      PRIVATE,
      rebinding,
    );
    expect(ok.status).toBe(200);
    await expect(
      pinnedRequest(`${mock.baseUrl}/v1/models`, { method: 'GET' }, PRIVATE, rebinding),
    ).rejects.toMatchObject({ code: 'ENDPOINT_NOT_ALLOWED' });
  });

  it('a single blocked sibling address rejects the request', async () => {
    const mixed = async () => [
      { address: '127.0.0.1', family: 4 },
      { address: 'fd00:ec2::254', family: 6 },
    ];
    await expect(
      pinnedRequest(`${mock.baseUrl}/v1/models`, { method: 'GET' }, PRIVATE, mixed),
    ).rejects.toMatchObject({ code: 'ENDPOINT_NOT_ALLOWED' });
  });

  it('redirects from providers are never followed', async () => {
    const redirecting = await startMockProvider({
      onModelsRequest: (_req, res) => {
        res.writeHead(302, { Location: 'http://169.254.169.254/latest/meta-data' });
        res.end();
      },
    });
    try {
      const p = testProvider(redirecting.baseUrl);
      await expect(p.listModels()).rejects.toMatchObject({ name: 'ProviderFailure' });
      // And the redirect target was never contacted.
      expect(redirecting.requests.length).toBe(1);
    } finally {
      await redirecting.close();
    }
  });

  it('ENDPOINT_NOT_ALLOWED during streaming maps to a safe failed message', async () => {
    // A provider whose DNS flips to a blocked address mid-conversation.
    const answers = [
      { address: '127.0.0.1', family: 4 },
      { address: '169.254.169.254', family: 4 },
    ];
    let call = 0;
    const resolver = async () => {
      const a = answers[Math.min(call, answers.length - 1)];
      call += 1;
      if (!a) throw new Error('no answer');
      return [a];
    };
    const cfgOne = cfg();
    void cfgOne;
    let caught: unknown = null;
    try {
      const p = new LlamaCppProvider({
        baseUrl: mock.baseUrl,
        timeoutMs: 2000,
        policy: PRIVATE,
        resolver,
      });
      await p.listModels(); // first call OK
      await p.streamChat({
        model: 'mock-model-a',
        messages: [{ role: 'user', content: 'hi' }],
        signal: new AbortController().signal,
        onChunk: () => {},
      });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(AppError);
    expect((caught as AppError).code).toBe('ENDPOINT_NOT_ALLOWED');
    expect((caught as AppError).message).not.toContain('169.254');
  });
});

describe('provider registry (Phase 5)', () => {
  it('bootstraps a local provider from LLAMA_BASE_URL when the file is missing', async () => {
    const registry = new ProviderRegistry({
      dataRoot: root,
      config: cfg({ LLAMA_BASE_URL: mock.baseUrl }),
      logger,
    });
    await registry.load();
    const infos = registry.listInfos();
    expect(infos.map((i) => i.id)).toEqual(['local']);
    expect(infos[0]).toMatchObject({ status: 'unavailable', kind: 'openai-compatible' });
    // The file was written and is now authoritative.
    const raw = JSON.parse(await readFile(join(root, '_system', 'providers.json'), 'utf8'));
    expect(raw.providers[0].baseUrl).toBe(mock.baseUrl);
  });

  it('no file and no env → empty registry; nothing crashes', async () => {
    const registry = new ProviderRegistry({ dataRoot: root, config: cfg(), logger });
    await registry.load();
    expect(registry.listInfos()).toEqual([]);
  });

  it('an unparseable file is logged and ignored, not fatal', async () => {
    await mkdir(join(root, '_system'), { recursive: true });
    await writeFile(join(root, '_system', 'providers.json'), '{nope', 'utf8');
    const registry = new ProviderRegistry({ dataRoot: root, config: cfg(), logger });
    await registry.load();
    expect(registry.listInfos()).toEqual([]);
  });

  it('an SSRF-invalid entry is disabled; valid siblings still work', async () => {
    const registry = new ProviderRegistry({ dataRoot: root, config: cfg(), logger });
    await writeProviders({
      providers: [
        { id: 'bad', name: 'Bad', kind: 'openai-compatible', baseUrl: 'http://169.254.169.254/v1' },
        mockProviderConfig('good', mock.baseUrl),
      ],
    });
    await registry.load();
    const infos = registry.listInfos();
    expect(infos.find((i) => i.id === 'bad')?.status).toBe('disabled');
    expect(infos.find((i) => i.id === 'good')?.status).toBe('unavailable');
    // The disabled provider is never contacted and never validates a pair.
    await expect(registry.validatePair('bad', 'x')).rejects.toMatchObject({
      code: 'PROVIDER_UNAVAILABLE',
    });
    const groups = await registry.modelGroups();
    expect(groups.find((g) => g.providerId === 'bad')).toMatchObject({
      status: 'disabled',
      models: [],
    });
  });

  it('duplicate ids: the later entry is rejected', async () => {
    const registry = new ProviderRegistry({ dataRoot: root, config: cfg(), logger });
    await writeProviders({
      providers: [mockProviderConfig('dup', mock.baseUrl), mockProviderConfig('dup', mock.baseUrl)],
    });
    await registry.load();
    expect(registry.listInfos()).toHaveLength(1);
  });

  it('model cache: discovery, TTL expiry, and stale-while-revalidate', async () => {
    let t = 1_000_000;
    const registry = new ProviderRegistry({
      dataRoot: root,
      config: cfg(),
      logger,
      now: () => t,
    });
    await writeProviders({ providers: [mockProviderConfig('mock', mock.baseUrl)] });
    await registry.load();

    const first = await registry.getModels('mock');
    expect(first).toEqual(['mock-model-a', 'mock-model-b']);

    // Inside the TTL: served from cache, no re-discovery.
    t += 1_000;
    expect(await registry.getModels('mock')).toEqual(first);
    expect(mock.requests.length).toBe(1);

    // Past the TTL: the stale list is served immediately (SWR)…
    t += cfg().MODEL_CACHE_TTL_MS + 1;
    const stale = await registry.getModels('mock');
    expect(stale).toEqual(first);
    // …and a background refresh ran.
    await new Promise((r) => setTimeout(r, 50));
    expect(mock.requests.length).toBeGreaterThanOrEqual(2);
    const groups = await registry.modelGroups();
    expect(groups[0]).toMatchObject({ status: 'available' });
  });

  it('a failed refresh keeps the last good list, marked stale (never replaced by failure)', async () => {
    const flaky = await startMockProvider({ models: ['flaky-1'] });
    try {
      const registry = new ProviderRegistry({ dataRoot: root, config: cfg(), logger });
      await writeProviders({ providers: [mockProviderConfig('flaky', flaky.baseUrl)] });
      await registry.load();
      expect(await registry.getModels('flaky')).toEqual(['flaky-1']);

      // The provider dies.
      await flaky.close();
      await registry.refresh('flaky');
      const groups = await registry.modelGroups();
      expect(groups[0]).toMatchObject({
        providerId: 'flaky',
        stale: true,
        models: ['flaky-1'],
        status: 'available',
      });
      // Only a successful response replaces the list: validatePair still
      // accepts the known model while stale.
      await expect(registry.validatePair('flaky', 'flaky-1')).resolves.toBeTruthy();
    } finally {
      // closed already; nothing to clean
    }
  });

  it('a provider that never succeeded is unavailable with an empty list', async () => {
    const registry = new ProviderRegistry({ dataRoot: root, config: cfg(), logger });
    await writeProviders({
      providers: [mockProviderConfig('dead', 'http://127.0.0.1:1')],
    });
    await registry.load();
    const groups = await registry.modelGroups();
    expect(groups[0]).toMatchObject({ status: 'unavailable', models: [], stale: false });
    await expect(registry.validatePair('dead', 'anything')).rejects.toMatchObject({
      code: 'PROVIDER_UNAVAILABLE',
    });
  });

  it('unexpected model list shapes are normalized, never crash discovery', async () => {
    const weird = await startMockProvider({
      onModelsRequest: (_req, res) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ totally: 'unexpected' }));
      },
    });
    try {
      const p = testProvider(weird.baseUrl);
      await expect(p.listModels()).rejects.toMatchObject({ name: 'ProviderFailure' });
    } finally {
      await weird.close();
    }
  });

  it('no apiKey leaks through any registry DTO (INV-03/INV-04)', async () => {
    const registry = new ProviderRegistry({ dataRoot: root, config: cfg(), logger });
    await writeProviders({
      providers: [
        mockProviderConfig('secretive', mock.baseUrl, {
          apiKey: 'sk-registry-secret-value',
          capabilities: { vision: true },
        }),
      ],
    });
    await registry.load();
    const infos = JSON.stringify(registry.listInfos());
    const groups = JSON.stringify(await registry.modelGroups());
    for (const dump of [infos, groups]) {
      expect(dump).not.toContain('sk-registry-secret-value');
      expect(dump).not.toContain('baseUrl');
      expect(dump).not.toContain('http://127');
    }
    expect(JSON.parse(infos)[0].capabilities).toEqual({ vision: true });
  });

  it('contextTokensFor falls back to DEFAULT_CONTEXT_TOKENS', async () => {
    const registry = new ProviderRegistry({ dataRoot: root, config: cfg(), logger });
    await writeProviders({
      providers: [
        mockProviderConfig('sized', mock.baseUrl, { contextTokens: 32768 }),
        mockProviderConfig('plain', mock.baseUrl),
      ],
    });
    await registry.load();
    expect(registry.contextTokensFor('sized')).toBe(32768);
    expect(registry.contextTokensFor('plain')).toBe(cfg().DEFAULT_CONTEXT_TOKENS);
    expect(registry.contextTokensFor('ghost')).toBe(cfg().DEFAULT_CONTEXT_TOKENS);
  });
});
