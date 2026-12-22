import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from './app.js';
import { loadConfig } from './config.js';
import { createLogger } from './logger.js';
import { startMockProvider, type MockProvider } from './providers/mock.js';
import type { ChatProvider, StreamChatOptions } from './providers/types.js';
import { GenerationManager, type GenerationEvent } from './generations/manager.js';
import { testProvider, testRegistry, mockProviderConfig } from './testsupport.js';
import { ConversationStore } from './storage/conversations.js';
import type { Config } from './config.js';

const config: Config = loadConfig({ NODE_ENV: 'test', DATA_DIR: './data-test' });
const logger = createLogger('error');
const USER = '11111111-1111-1111-1111-111111111111';

let dataRoot: string;
let mock: MockProvider;
let app: Express;
let manager: GenerationManager;
let store: ConversationStore;

beforeEach(async () => {
  dataRoot = await mkdtemp(join(tmpdir(), 'chatglm-gen-'));
  mock = await startMockProvider();
  store = new ConversationStore(dataRoot);
  app = await composeApp(mock.baseUrl, manager, {
    apiKey: 'sk-test-secret-do-not-leak',
  });
});

afterEach(async () => {
  await mock.close();
  await rm(dataRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

/** Builds a real registry (providers.json in dataRoot) + app for a baseUrl. */
async function composeApp(
  baseUrl: string,
  m: GenerationManager,
  opts: { apiKey?: string; timeoutMs?: number } = {},
): Promise<Express> {
  manager = m;
  const reg = await testRegistry(dataRoot, config, logger, [
    mockProviderConfig('mock', baseUrl, {
      ...(opts.apiKey ? { apiKey: opts.apiKey } : {}),
      timeoutMs: opts.timeoutMs ?? 2000,
    }),
  ]);
  return createApp({
    config,
    logger,
    registry: reg,
    store,
    userId: () => USER,
    generations: {
      manager: m,
      store,
      registry: reg,
      userId: () => USER,
      reservedOutputTokens: 2048,
      logger,
    },
  });
}

async function createConvo(a: Express = app): Promise<string> {
  const res = await request(a).post('/api/conversations').send({});
  expect(res.status).toBe(201);
  return res.body.id as string;
}

async function startGeneration(
  model = 'mock-model-a',
  a: Express = app,
  content = 'Hello there',
): Promise<{ id: string; assistantMessageId: string }> {
  const conversationId = await createConvo(a);
  const res = await request(a)
    .post('/api/generations')
    .send({ conversationId, providerId: 'mock', model, content });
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
async function listen(a: Express): Promise<{ port: number; close: () => Promise<void> }> {
  const { createServer } = await import('node:http');
  const srv = createServer(a);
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
  expect(res.headers.get('content-type')).toBe('text/event-stream');
  return res.text();
}

describe('model discovery', () => {
  it('lists models grouped by provider', async () => {
    const res = await request(app).get('/api/models');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      groups: [
        {
          providerId: 'mock',
          name: 'mock',
          status: 'available',
          stale: false,
          models: ['mock-model-a', 'mock-model-b'],
        },
      ],
    });
  });

  it('an unreachable provider lists as unavailable and generations are PROVIDER_UNAVAILABLE', async () => {
    const deadManager = new GenerationManager({
      timeoutMs: 500,
      retentionMs: 60000,
      maxGenerations: 10,
    });
    const deadApp = await composeApp('http://127.0.0.1:1', deadManager);
    const res = await request(deadApp).get('/api/models');
    expect(res.status).toBe(200);
    expect(res.body.groups[0]).toMatchObject({
      providerId: 'mock',
      status: 'unavailable',
      models: [],
    });
    const conversationId = await createConvo(deadApp);
    const gen = await request(deadApp)
      .post('/api/generations')
      .send({ conversationId, providerId: 'mock', model: 'x', content: 'hi' });
    expect(gen.status).toBe(502);
    expect(gen.body.error.code).toBe('PROVIDER_UNAVAILABLE');
  });

  it('GET /api/providers never exposes the api key (INV-03/INV-04)', async () => {
    const res = await request(app).get('/api/providers');
    expect(res.status).toBe(200);
    const body = JSON.stringify(res.body);
    expect(body).not.toContain('sk-test-secret-do-not-leak');
    expect(body).not.toContain('baseUrl');
    expect(res.body.providers[0]).toMatchObject({
      id: 'mock',
      kind: 'openai-compatible',
      status: 'available',
    });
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
    const conversationId = await createConvo();
    const res = await request(app)
      .post('/api/generations')
      .send({ conversationId, providerId: 'mock', model: 'nope', content: 'hi' });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('MODEL_NOT_FOUND');
  });

  it('rejects unknown fields (INV-02) and bad shapes', async () => {
    const res = await request(app).post('/api/generations').send({
      conversationId: USER,
      providerId: 'mock',
      model: 'mock-model-a',
      content: 'hi',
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
    const slowManager = new GenerationManager({
      timeoutMs: 2000,
      retentionMs: 60000,
      maxGenerations: 10,
      logger,
    });
    const slowApp = await composeApp(slow.baseUrl, slowManager);
    const conversationId = await createConvo(slowApp);
    const res = await request(slowApp)
      .post('/api/generations')
      .send({ conversationId, providerId: 'mock', model: 'mock-model-a', content: 'x' });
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
      timeoutMs: 60_000,
      retentionMs: 60_000,
      maxGenerations: 10,
    });
    const { id } = await m.start({
      model: 'm',
      provider: fake,
      messages: [{ role: 'user', content: 'hi' }],
    });
    // Cancel while the provider stream is still open, then let it complete.
    m.cancel(id);
    expect(m.snapshot(id)?.state).toBe('cancelled');
    release();
    await ended;
    // The late completion is dropped; still exactly 'cancelled'.
    expect(m.snapshot(id)?.state).toBe('cancelled');
    m.cancel(id);
    expect(m.snapshot(id)?.state).toBe('cancelled');
  });

  it('INV-05: a late stream observer is not told done before the persist settles', async () => {
    // finish() marks the state terminal synchronously, but the done EVENT is
    // emitted only after the canonical persist settles (onTerminal). The SSE
    // route waits on doneOnce for late observers — this pins that wait to
    // the real ordering: done arrives strictly after the persist resolves,
    // never during the window where the durable row is still being written.
    let releasePersist!: () => void;
    const persistGate = new Promise<void>((r) => (releasePersist = r));
    let persistSettled = false;
    const fake: ChatProvider = {
      listModels: async () => ['m'],
      streamChat: async () => {
        throw new Error('boom');
      },
    };
    const m = new GenerationManager({
      timeoutMs: 60_000,
      retentionMs: 60_000,
      maxGenerations: 10,
    });
    const { id } = await m.start({
      ownerId: USER,
      model: 'm',
      provider: fake,
      messages: [{ role: 'user', content: 'hi' }],
      onTerminal: async () => {
        await persistGate;
        persistSettled = true;
      },
    });
    // Terminal state is marked; the real done event does not exist yet.
    expect(m.snapshot(id)?.state).toBe('failed');
    expect(m.doneEventFor(USER, id)).toBeNull();

    // A late observer's wait stays pending while the persist is in flight...
    let resolved: GenerationEvent | null | undefined;
    const wait = m.doneOnce(USER, id).then((e) => {
      resolved = e;
      return e;
    });
    await new Promise((r) => setTimeout(r, 50));
    expect(resolved).toBeUndefined();
    expect(persistSettled).toBe(false);

    // ...and resolves with the real done only once the persist settles.
    releasePersist();
    const evt = await wait;
    expect(persistSettled).toBe(true);
    expect(evt?.event).toBe('done');
    expect(evt?.data.state).toBe('failed');
  });

  it('INV-05: hasActiveGeneration is false once the generation is terminal', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const fake: ChatProvider = {
      listModels: async () => ['m'],
      streamChat: async (opts: StreamChatOptions) => {
        opts.onChunk({ content: 'partial ' });
        await gate;
        throw new Error('boom');
      },
    };
    const m = new GenerationManager({
      timeoutMs: 60_000,
      retentionMs: 60_000,
      maxGenerations: 10,
    });
    const conversationId = 'cccccccc-0000-0000-0000-00000000000c';
    const { id } = await m.start({
      ownerId: USER,
      conversationId,
      model: 'm',
      provider: fake,
      messages: [{ role: 'user', content: 'hi' }],
    });
    // Streaming: the conversation is locked (INV-13's 409 leans on this).
    expect(m.hasActiveGeneration(conversationId)).toBe(true);
    release();
    const done = await waitForTerminal(m, id);
    expect(done.state).toBe('failed');
    // Terminal: the route lock is gone — a second send may start.
    expect(m.hasActiveGeneration(conversationId)).toBe(false);
  });

  it('INV-05: provider failure and invalid chunks map to failed with a safe message', async () => {
    const broken = await startMockProvider({
      onRequest: (_req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write('data: {not json at all\n\n');
        res.end();
      },
    });
    const m = new GenerationManager({
      timeoutMs: 2000,
      retentionMs: 60000,
      maxGenerations: 10,
      logger,
    });
    const a = await composeApp(broken.baseUrl, m);
    const conversationId = await createConvo(a);
    const res = await request(a)
      .post('/api/generations')
      .send({ conversationId, providerId: 'mock', model: 'mock-model-a', content: 'x' });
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
    const m = new GenerationManager({
      timeoutMs: 2000,
      retentionMs: 60000,
      maxGenerations: 10,
      logger,
    });
    const a = await composeApp(failing.baseUrl, m);
    const conversationId = await createConvo(a);
    const res = await request(a)
      .post('/api/generations')
      .send({ conversationId, providerId: 'mock', model: 'mock-model-a', content: 'x' });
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
    const m = new GenerationManager({
      timeoutMs: 80,
      retentionMs: 60000,
      maxGenerations: 10,
      logger,
    });
    const a = await composeApp(hanging.baseUrl, m);
    const conversationId = await createConvo(a);
    const res = await request(a)
      .post('/api/generations')
      .send({ conversationId, providerId: 'mock', model: 'mock-model-a', content: 'x' });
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
    const { port, close } = await listen(app);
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
      // The first snapshot may already hold the start of the reply.
      const content = [events[0]!, ...events.filter((e) => e.event === 'delta')]
        .filter((e) => typeof e.data.content === 'string')
        .map((e) => e.data.content as string)
        .join('');
      expect(content).toBe('Hello world');
      expect(events.at(-1)?.data.state).toBe('completed');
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
    const m = new GenerationManager({
      timeoutMs: 2000,
      retentionMs: 60000,
      maxGenerations: 10,
      logger,
    });
    const a = await composeApp(slow.baseUrl, m);
    const { port, close } = await listen(a);
    try {
      const conversationId = await createConvo(a);
      const start = await request(a)
        .post('/api/generations')
        .send({ conversationId, providerId: 'mock', model: 'mock-model-a', content: 'x' });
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
      await close();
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
    const m = new GenerationManager({
      timeoutMs: 2000,
      retentionMs: 60000,
      maxGenerations: 10,
      logger,
    });
    const a = await composeApp(slow.baseUrl, m);
    const { port, close } = await listen(a);
    try {
      const conversationId = await createConvo(a);
      const start = await request(a)
        .post('/api/generations')
        .send({ conversationId, providerId: 'mock', model: 'mock-model-a', content: 'x' });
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
      expect(snapshotContent.length).toBeGreaterThan(0);
      const deltas = events
        .filter((e) => e.event === 'delta')
        .map((e) => (typeof e.data.content === 'string' ? e.data.content : ''))
        .join('');
      expect(events.at(-1)?.event).toBe('done');
      expect(events.at(-1)?.data.state).toBe('completed');
      // Snapshot + live deltas reconstruct the full content exactly.
      expect(snapshotContent + deltas).toBe('early mid late');
    } finally {
      await close();
      await slow.close();
    }
  });

  it('streams for an already-terminal generation end with done', async () => {
    const { port, close } = await listen(app);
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
      timeoutMs: 2000,
      retentionMs: 40,
      maxGenerations: 100,
      logger,
    });
    const { id } = await m.start({
      model: 'mock-model-a',
      provider: testProvider(mock.baseUrl),
      messages: [{ role: 'user', content: 'hi' }],
    });
    await waitForTerminal(m, id, 5000);
    expect(m.snapshot(id)).not.toBeNull();
    await new Promise((r) => setTimeout(r, 60));
    m.sweep();
    expect(m.snapshot(id)).toBeNull();
  });

  it('the number of retained generations is capped (oldest terminal first)', async () => {
    const m = new GenerationManager({
      timeoutMs: 2000,
      retentionMs: 60_000,
      maxGenerations: 2,
      logger,
    });
    const first = await m.start({
      model: 'mock-model-a',
      provider: testProvider(mock.baseUrl),
      messages: [{ role: 'user', content: 'hi' }],
    });
    await waitForTerminal(m, first.id, 5000);
    await m.start({
      model: 'mock-model-a',
      provider: testProvider(mock.baseUrl),
      messages: [{ role: 'user', content: 'hi' }],
    });
    await m.start({
      model: 'mock-model-a',
      provider: testProvider(mock.baseUrl),
      messages: [{ role: 'user', content: 'hi' }],
    });
    expect(m.size).toBe(2);
    expect(m.snapshot(first.id)).toBeNull();
  });
});
