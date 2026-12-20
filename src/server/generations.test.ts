import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import { createApp } from './app.js';
import { loadConfig } from './config.js';
import { createLogger } from './logger.js';
import { LlamaCppProvider } from './providers/llamacpp.js';
import { startMockProvider, type MockProvider } from './providers/mock.js';
import type { ChatProvider, StreamChatOptions } from './providers/types.js';
import { GenerationManager } from './generations/manager.js';
import type { Config } from './config.js';

const config: Config = loadConfig({ NODE_ENV: 'test', DATA_DIR: './data-test' });
const logger = createLogger('error');

let mock: MockProvider;
let app: Express;
let manager: GenerationManager;

beforeEach(async () => {
  mock = await startMockProvider();
  const provider = new LlamaCppProvider({
    baseUrl: mock.baseUrl,
    apiKey: 'sk-test-secret-do-not-leak',
    timeoutMs: 2000,
  });
  manager = new GenerationManager({
    provider,
    timeoutMs: 2000,
    retentionMs: 60_000,
    maxGenerations: 100,
  });
  app = createApp({ config, logger, provider, generations: manager });
});

afterEach(async () => {
  await mock.close();
});

afterAll(() => {
  vi.restoreAllMocks();
});

const messages = [{ role: 'user' as const, content: 'Hello there' }];

async function startGeneration(
  model = 'mock-model-a',
): Promise<{ id: string; assistantMessageId: string }> {
  const res = await request(app).post('/api/generations').send({ model, messages });
  expect(res.status).toBe(202);
  expect(res.body.generationId).toMatch(/^[0-9a-f-]{36}$/);
  return { id: res.body.generationId, assistantMessageId: res.body.assistantMessageId };
}

async function waitForTerminal(
  m: GenerationManager,
  id: string,
  timeoutMs = 5000,
): Promise<{ state: string; content: string; reasoning: string }> {
  const t0 = Date.now();
  for (;;) {
    const snap = m.snapshot(id);
    if (snap && ['completed', 'cancelled', 'failed', 'timed_out'].includes(snap.state)) {
      return { state: snap.state, content: snap.content, reasoning: snap.reasoning };
    }
    if (Date.now() - t0 > timeoutMs)
      throw new Error('generation did not reach a terminal state in time');
    await new Promise((r) => setTimeout(r, 5));
  }
}

/** Runs the app on an ephemeral port; returns helpers using real HTTP. */
async function listen(): Promise<{ port: number; close: () => Promise<void> }> {
  const { createServer } = await import('node:http');
  const srv = createServer(app);
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const port = (srv.address() as { port: number }).port;
  return {
    port,
    close: () =>
      new Promise<void>((resolve) => {
        srv.closeAllConnections?.();
        srv.close(() => resolve());
      }),
  };
}

interface SseEvent {
  id: string;
  event: string;
  data: Record<string, unknown>;
}

function parseSse(text: string): SseEvent[] {
  const events: SseEvent[] = [];
  for (const block of text.split('\n\n')) {
    const lines = block.split('\n').filter((l) => l.length > 0 && !l.startsWith(':'));
    const idLine = lines.find((l) => l.startsWith('id:'));
    const eventLine = lines.find((l) => l.startsWith('event:'));
    const dataLine = lines.find((l) => l.startsWith('data:'));
    if (!eventLine || !dataLine) continue;
    events.push({
      id: idLine?.slice(3).trim() ?? '',
      event: eventLine.slice(6).trim(),
      data: JSON.parse(dataLine.slice(5).trim()) as Record<string, unknown>,
    });
  }
  return events;
}

async function readStream(port: number, id: string, signal?: AbortSignal): Promise<string> {
  const res = await fetch(`http://127.0.0.1:${port}/api/generations/${id}/stream`, { signal });
  if (!res.ok) throw new Error(`stream returned ${res.status}`);
  const ct = res.headers.get('content-type');
  expect(ct).toBe('text/event-stream');
  return res.text();
}

describe('model discovery', () => {
  it('lists models from the provider', async () => {
    const res = await request(app).get('/api/models');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ models: ['mock-model-a', 'mock-model-b'] });
  });

  it('returns PROVIDER_UNAVAILABLE when the provider is unreachable', async () => {
    const dead = new LlamaCppProvider({ baseUrl: 'http://127.0.0.1:1', timeoutMs: 500 });
    const deadApp = createApp({
      config,
      logger,
      provider: dead,
      generations: new GenerationManager({
        provider: dead,
        timeoutMs: 500,
        retentionMs: 60000,
        maxGenerations: 10,
      }),
    });
    const res = await request(deadApp).get('/api/models');
    expect(res.status).toBe(502);
    expect(res.body.error.code).toBe('PROVIDER_UNAVAILABLE');
    const gen = await request(deadApp).post('/api/generations').send({ model: 'x', messages });
    expect(gen.status).toBe(502);
    expect(gen.body.error.code).toBe('PROVIDER_UNAVAILABLE');
  });
});

describe('generations', () => {
  it('streams a successful generation to completion', async () => {
    const { id } = await startGeneration();
    const done = await waitForTerminal(manager, id);
    expect(done.state).toBe('completed');
    expect(done.content).toBe('Hello world');
    expect(done.reasoning).toBe('thinking about it');
  });

  it('MODEL_NOT_FOUND for an unknown model', async () => {
    const res = await request(app).post('/api/generations').send({ model: 'nope', messages });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('MODEL_NOT_FOUND');
  });

  it('rejects unknown fields (INV-02) and bad shapes', async () => {
    const res = await request(app).post('/api/generations').send({
      model: 'mock-model-a',
      messages,
      surprise: true,
    });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION');
  });

  it('GET snapshot returns the current state; 404 for unknown ids', async () => {
    const { id } = await startGeneration();
    const res = await request(app).get(`/api/generations/${id}`);
    expect(res.status).toBe(200);
    expect(res.body.generationId).toBe(id);
    const missing = await request(app).get('/api/generations/00000000-0000-0000-0000-000000000000');
    expect(missing.status).toBe(404);
    expect(missing.body.error.code).toBe('GENERATION_NOT_FOUND');
  });

  it('cancellation moves the generation to cancelled', async () => {
    const slow = await startMockProvider({
      script: [
        { content: 'a', delayMs: 5 },
        { content: 'b', delayMs: 300 },
        { content: 'c', delayMs: 5 },
      ],
    });
    const slowProvider = new LlamaCppProvider({ baseUrl: slow.baseUrl, timeoutMs: 2000 });
    const slowManager = new GenerationManager({
      provider: slowProvider,
      timeoutMs: 2000,
      retentionMs: 60000,
      maxGenerations: 10,
    });
    const slowApp = createApp({ config, logger, provider: slowProvider, generations: slowManager });
    const res = await request(slowApp)
      .post('/api/generations')
      .send({ model: 'mock-model-a', messages });
    const id = res.body.generationId;
    await new Promise((r) => setTimeout(r, 30)); // first chunk delivered
    const cancel = await request(slowApp).post(`/api/generations/${id}/cancel`);
    expect(cancel.status).toBe(200);
    expect(cancel.body.state).toBe('cancelled');
    const done = await waitForTerminal(slowManager, id);
    expect(done.state).toBe('cancelled');
    await slow.close();
  });

  it('INV-05: exactly one terminal state under a cancel/complete race', async () => {
    // Deterministic fake provider: emit one chunk, then block until we resolve.
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let streamEnd!: () => void;
    const ended = new Promise<void>((r) => (streamEnd = r));
    const fake: ChatProvider = {
      listModels: async () => ['m'],
      streamChat: async (opts: StreamChatOptions) => {
        opts.onChunk({ content: 'partial ' });
        await gate;
        streamEnd();
      },
    };
    const m = new GenerationManager({
      provider: fake,
      timeoutMs: 60_000,
      retentionMs: 60_000,
      maxGenerations: 10,
    });
    const { id } = await m.create('m', messages);
    // Cancel while the provider stream is still open, then let it complete.
    m.cancel(id);
    expect(m.snapshot(id)?.state).toBe('cancelled');
    release();
    await ended;
    // The late completion is dropped; still exactly 'cancelled'.
    expect(m.snapshot(id)?.state).toBe('cancelled');
    // And a second finish attempt on a terminal record is a no-op.
    m.cancel(id);
    expect(m.snapshot(id)?.state).toBe('cancelled');
  });

  it('INV-05: provider failure and invalid chunks map to failed with a safe message', async () => {
    const broken = await startMockProvider({
      onRequest: (_req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write('data: {not json at all\n\n');
        res.end();
      },
    });
    const p = new LlamaCppProvider({ baseUrl: broken.baseUrl, timeoutMs: 2000 });
    const m = new GenerationManager({
      provider: p,
      timeoutMs: 2000,
      retentionMs: 60000,
      maxGenerations: 10,
    });
    const a = createApp({ config, logger, provider: p, generations: m });
    const res = await request(a).post('/api/generations').send({ model: 'mock-model-a', messages });
    const done = await waitForTerminal(m, res.body.generationId);
    expect(done.state).toBe('failed');
    expect(JSON.stringify(done)).not.toMatch(/not json/i);
    await broken.close();
  });

  it('provider HTTP failure maps to failed', async () => {
    const failing = await startMockProvider({
      onRequest: (_req, res) => {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ secret_upstream_detail: 'do-not-leak' }));
      },
    });
    const p = new LlamaCppProvider({ baseUrl: failing.baseUrl, timeoutMs: 2000 });
    const m = new GenerationManager({
      provider: p,
      timeoutMs: 2000,
      retentionMs: 60000,
      maxGenerations: 10,
    });
    const a = createApp({ config, logger, provider: p, generations: m });
    const res = await request(a).post('/api/generations').send({ model: 'mock-model-a', messages });
    const done = await waitForTerminal(m, res.body.generationId);
    expect(done.state).toBe('failed');
    expect(JSON.stringify(done)).not.toContain('do-not-leak');
    await failing.close();
  });

  it('timeout maps to timed_out', async () => {
    const hanging = await startMockProvider({
      onRequest: (_req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write(
          'data: ' +
            JSON.stringify({
              choices: [{ index: 0, delta: { content: 'stuck' }, finish_reason: null }],
            }) +
            '\n\n',
        );
        // never ends
      },
    });
    const p = new LlamaCppProvider({ baseUrl: hanging.baseUrl, timeoutMs: 2000 });
    const m = new GenerationManager({
      provider: p,
      timeoutMs: 80,
      retentionMs: 60000,
      maxGenerations: 10,
    });
    const a = createApp({ config, logger, provider: p, generations: m });
    const res = await request(a).post('/api/generations').send({ model: 'mock-model-a', messages });
    const done = await waitForTerminal(m, res.body.generationId);
    expect(done.state).toBe('timed_out');
    await hanging.close();
  });

  it('INV-04: no credential or upstream body in any response', async () => {
    const res = await request(app).get('/api/models');
    expect(JSON.stringify(res.body)).not.toContain('sk-test-secret-do-not-leak');
    expect(JSON.stringify(res.headers)).not.toContain('sk-test-secret-do-not-leak');
    const { id } = await startGeneration();
    await waitForTerminal(manager, id);
    const snap = await request(app).get(`/api/generations/${id}`);
    expect(JSON.stringify(snap.body)).not.toContain('sk-test-secret-do-not-leak');
    // The provider DID receive the key (proving it exists server-side only).
    const auth = mock.requests.find((r) => r.url === '/v1/chat/completions')?.headers[
      'authorization'
    ];
    expect(auth).toBe('Bearer sk-test-secret-do-not-leak');
  });
});

describe('SSE observation', () => {
  it('streams snapshot, deltas, and done with monotonic ids and correct headers', async () => {
    const { port, close } = await listen();
    try {
      const { id } = await startGeneration();
      const text = await readStream(port, id);
      const events = parseSse(text);
      const kinds = events.map((e) => e.event);
      expect(kinds[0]).toBe('snapshot');
      expect(kinds).toContain('delta');
      expect(kinds[kinds.length - 1]).toBe('done');
      const seqs = events.map((e) => Number(e.id));
      for (let i = 1; i < seqs.length; i++) {
        const prev = seqs[i - 1];
        const curr = seqs[i];
        if (prev === undefined || curr === undefined) throw new Error('missing seq');
        expect(curr).toBeGreaterThan(prev);
      }
      const content = events
        .filter((e) => e.event === 'delta' && typeof e.data.content === 'string')
        .map((e) => e.data.content as string)
        .join('');
      expect(content).toBe('Hello world');
      expect(events.at(-1)?.data.state).toBe('completed');
      // headers
      const probe = await fetch(`http://127.0.0.1:${port}/api/generations/${id}/stream`);
      expect(probe.headers.get('content-type')).toBe('text/event-stream');
      expect(probe.headers.get('cache-control')).toBe('no-cache');
      expect(probe.headers.get('x-accel-buffering')).toBe('no');
      await probe.text();
    } finally {
      await close();
    }
  });

  it('INV-06: an SSE disconnect never cancels a generation', async () => {
    const slow = await startMockProvider({
      script: [
        { content: 'one ', delayMs: 5 },
        { content: 'two ', delayMs: 400 },
        { content: 'three', delayMs: 5 },
      ],
    });
    const p = new LlamaCppProvider({ baseUrl: slow.baseUrl, timeoutMs: 2000 });
    const m = new GenerationManager({
      provider: p,
      timeoutMs: 2000,
      retentionMs: 60000,
      maxGenerations: 10,
    });
    const a = createApp({ config, logger, provider: p, generations: m });
    const { createServer } = await import('node:http');
    const srv = createServer(a);
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    const port = (srv.address() as { port: number }).port;
    try {
      const start = await request(a)
        .post('/api/generations')
        .send({ model: 'mock-model-a', messages });
      const id = start.body.generationId;
      const ac = new AbortController();
      const streamPromise = fetch(`http://127.0.0.1:${port}/api/generations/${id}/stream`, {
        signal: ac.signal,
      }).then((res) => res.text());
      await new Promise((r) => setTimeout(r, 40)); // let a delta or two arrive
      ac.abort();
      await streamPromise.catch(() => 'aborted as expected');
      // The generation must run to completion despite the disconnect.
      const done = await waitForTerminal(m, id);
      expect(done.state).toBe('completed');
      expect(done.content).toBe('one two three');
    } finally {
      srv.closeAllConnections?.();
      await new Promise<void>((r) => srv.close(() => r()));
      await slow.close();
    }
  });

  it('reconnect receives the current snapshot, then live events', async () => {
    const slow = await startMockProvider({
      script: [
        { content: 'early ', delayMs: 5 },
        { content: 'mid ', delayMs: 600 },
        { content: 'late', delayMs: 5 },
      ],
    });
    const p = new LlamaCppProvider({ baseUrl: slow.baseUrl, timeoutMs: 2000 });
    const m = new GenerationManager({
      provider: p,
      timeoutMs: 2000,
      retentionMs: 60000,
      maxGenerations: 10,
    });
    const a = createApp({ config, logger, provider: p, generations: m });
    const { createServer } = await import('node:http');
    const srv = createServer(a);
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    const port = (srv.address() as { port: number }).port;
    try {
      const start = await request(a)
        .post('/api/generations')
        .send({ model: 'mock-model-a', messages });
      const id = start.body.generationId;
      await new Promise((r) => setTimeout(r, 40)); // 'early ' delivered
      const text = await fetch(`http://127.0.0.1:${port}/api/generations/${id}/stream`).then(
        (res) => res.text(),
      );
      const events = parseSse(text);
      const snapshotEvent = events[0];
      if (!snapshotEvent) throw new Error('no snapshot event');
      expect(snapshotEvent.event).toBe('snapshot');
      const snapshotContent = snapshotEvent.data.content as string;
      // Whatever had streamed before the reconnect must be in the snapshot…
      expect(snapshotContent.length).toBeGreaterThan(0);
      const deltas = events
        .filter((e) => e.event === 'delta')
        .map((e) => (typeof e.data.content === 'string' ? e.data.content : ''))
        .join('');
      expect(events.at(-1)?.event).toBe('done');
      expect(events.at(-1)?.data.state).toBe('completed');
      // …and snapshot + live deltas must reconstruct the full content exactly.
      const full = snapshotContent + deltas;
      expect(full).toBe('early mid late');
    } finally {
      srv.closeAllConnections?.();
      await new Promise<void>((r) => srv.close(() => r()));
      await slow.close();
    }
  });

  it('streams for an already-terminal generation end with done', async () => {
    const { port, close } = await listen();
    try {
      const { id } = await startGeneration();
      await waitForTerminal(manager, id);
      const text = await readStream(port, id);
      const events = parseSse(text);
      const first = events[0];
      if (!first) throw new Error('no snapshot event');
      expect(first.event).toBe('snapshot');
      expect(events.at(-1)?.event).toBe('done');
      expect(events.at(-1)?.data.state).toBe('completed');
    } finally {
      await close();
    }
  });
});

describe('cleanup and eviction', () => {
  it('terminal generations are evicted after the retention window', async () => {
    const m = new GenerationManager({
      provider: new LlamaCppProvider({ baseUrl: mock.baseUrl, timeoutMs: 2000 }),
      timeoutMs: 2000,
      retentionMs: 40,
      maxGenerations: 100,
    });
    const { id } = await m.create('mock-model-a', messages);
    await waitForTerminal(m, id, 5000);
    expect(m.snapshot(id)).not.toBeNull();
    await new Promise((r) => setTimeout(r, 60));
    m.sweep();
    expect(m.snapshot(id)).toBeNull();
  });

  it('the number of retained generations is capped (oldest terminal first)', async () => {
    const m = new GenerationManager({
      provider: new LlamaCppProvider({ baseUrl: mock.baseUrl, timeoutMs: 2000 }),
      timeoutMs: 2000,
      retentionMs: 60_000,
      maxGenerations: 2,
    });
    const first = await m.create('mock-model-a', messages);
    await waitForTerminal(m, first.id, 5000);
    await m.create('mock-model-a', messages);
    await m.create('mock-model-a', messages);
    expect(m.size).toBe(2);
    expect(m.snapshot(first.id)).toBeNull();
  });
});
