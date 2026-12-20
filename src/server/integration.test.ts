import { beforeEach, afterEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from './app.js';
import { loadConfig } from './config.js';
import { createLogger } from './logger.js';
import { ProviderRegistry } from './providers/registry.js';
import { testRegistry, mockProviderConfig } from './testsupport.js';
import { startMockProvider, type MockProvider } from './providers/mock.js';
import { GenerationManager } from './generations/manager.js';
import { ConversationStore } from './storage/conversations.js';
import type { Config } from './config.js';
import type { GenerationSnapshotDTO } from '@shared/types.js';

const USER = '11111111-1111-1111-1111-111111111111';
const config: Config = loadConfig({ NODE_ENV: 'test', DATA_DIR: './data-test' });
const logger = createLogger('error');

let root: string;
let mock: MockProvider;
let store: ConversationStore;
let manager: GenerationManager;
let app: Express;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'chatglm-int-'));
  mock = await startMockProvider();
  store = new ConversationStore(root);
  manager = new GenerationManager({
    timeoutMs: 2000,
    retentionMs: 60_000,
    maxGenerations: 100,
    logger,
  });
  app = await composeApp(mock.baseUrl, manager);
});

/** Registry-backed app over the shared data root with one 'mock' provider. */
async function composeApp(
  baseUrl: string,
  m: GenerationManager,
  cfg: Config = config,
  extraProviders: Parameters<typeof testRegistry>[3] = [],
  reservedOutputTokens = 2048,
): Promise<Express> {
  const reg = await testRegistry(root, cfg, logger, [
    mockProviderConfig('mock', baseUrl),
    ...extraProviders,
  ]);
  return createApp({
    config: cfg,
    logger,
    registry: reg,
    store,
    userId: () => USER,
    generations: {
      manager: m,
      store,
      registry: reg,
      userId: () => USER,
      reservedOutputTokens,
      logger,
    },
  });
}

afterEach(async () => {
  await mock.close();
  await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

async function createConversation(title?: string): Promise<string> {
  const res = await request(app)
    .post('/api/conversations')
    .send(title ? { title } : {});
  expect(res.status).toBe(201);
  return res.body.id as string;
}

async function waitForMessages(id: string, count: number, timeoutMs = 5000): Promise<void> {
  const t0 = Date.now();
  for (;;) {
    const res = await request(app).get(`/api/conversations/${id}`);
    if (res.status === 200 && (res.body.messages as unknown[]).length >= count) return;
    if (Date.now() - t0 > timeoutMs) throw new Error('messages did not persist in time');
    await new Promise((r) => setTimeout(r, 5));
  }
}

async function waitForTerminalState(
  idOrManager: string | GenerationManager,
  maybeId?: string,
  timeoutMs = 5000,
): Promise<GenerationSnapshotDTO> {
  const m = typeof idOrManager === 'string' ? manager : idOrManager;
  const id = typeof idOrManager === 'string' ? idOrManager : (maybeId as string);
  const t0 = Date.now();
  for (;;) {
    const snap = m.snapshot(id);
    if (snap && ['completed', 'cancelled', 'failed', 'timed_out'].includes(snap.state)) return snap;
    if (Date.now() - t0 > timeoutMs) throw new Error('generation did not finish in time');
    await new Promise((r) => setTimeout(r, 5));
  }
}

/** Polls (bounded) until the condition returns truthy; resolves with it. */
async function waitFor<T>(fn: () => Promise<T | null | undefined>, timeoutMs = 5000): Promise<T> {
  const t0 = Date.now();
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() - t0 > timeoutMs) throw new Error('condition not met in time');
    await new Promise((r) => setTimeout(r, 5));
  }
}

describe('conversations API', () => {
  it('lists, creates, gets, renames, deletes', async () => {
    const id = await createConversation('My chat');
    let res = await request(app).get('/api/conversations');
    expect(res.status).toBe(200);
    expect(res.body.conversations).toHaveLength(1);
    expect(res.body.conversations[0].title).toBe('My chat');

    res = await request(app).get(`/api/conversations/${id}`);
    expect(res.status).toBe(200);
    expect(res.body.messages).toEqual([]);

    res = await request(app).patch(`/api/conversations/${id}`).send({ title: 'Renamed' });
    expect(res.status).toBe(200);
    expect(res.body.title).toBe('Renamed');

    res = await request(app).delete(`/api/conversations/${id}`);
    expect(res.status).toBe(204);
    res = await request(app).get(`/api/conversations/${id}`);
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('NOT_FOUND');
  });

  it('rejects unknown fields, oversized titles, and client-supplied timestamps (INV-02)', async () => {
    let res = await request(app)
      .post('/api/conversations')
      .send({ title: 'x', createdAt: '2020-01-01T00:00:00.000Z' });
    expect(res.status).toBe(400);
    res = await request(app)
      .post('/api/conversations')
      .send({ title: 'x'.repeat(201) });
    expect(res.status).toBe(400);
    res = await request(app).post('/api/conversations').send({ title: 'line\nbreak' });
    expect(res.status).toBe(400);
  });

  it('malformed conversations: listed with malformed:true, GET/PATCH 422, DELETE works', async () => {
    const good = await createConversation('Good');
    const bad = await createConversation('Bad');
    await writeFile(join(root, USER, 'chats', `${bad}.md`), 'garbage', 'utf8');
    const fresh = new ConversationStore(root);
    await fresh.rebuildIndex(USER);

    const list = await request(app).get('/api/conversations');
    const badEntry = list.body.conversations.find((c: { id: string }) => c.id === bad);
    expect(badEntry.malformed).toBe(true);

    let res = await request(app).get(`/api/conversations/${bad}`);
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('CONVERSATION_MALFORMED');
    res = await request(app).patch(`/api/conversations/${bad}`).send({ title: 'x' });
    expect(res.status).toBe(422);
    // The other conversation still works.
    res = await request(app).get(`/api/conversations/${good}`);
    expect(res.status).toBe(200);
    // Delete works on malformed.
    res = await request(app).delete(`/api/conversations/${bad}`);
    expect(res.status).toBe(204);
  });

  it('rejects non-UUID route params and traversal attempts (INV-12)', async () => {
    const res = await request(app).get('/api/conversations/..%2F..%2Fetc');
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION');
  });
});

describe('generation flow (contracts §4)', () => {
  it('INV-08: user message is durable before 202; INV-07: assistant written once', async () => {
    const id = await createConversation();
    const res = await request(app).post('/api/generations').send({
      conversationId: id,
      providerId: 'mock',
      model: 'mock-model-a',
      content: 'Hello there',
    });
    expect(res.status).toBe(202);
    const { generationId, userMessageId, assistantMessageId } = res.body;
    expect(userMessageId).toMatch(/^[0-9a-f-]{36}$/);
    expect(assistantMessageId).toMatch(/^[0-9a-f-]{36}$/);

    // The user message is already durable at this point.
    const raw = await readFile(join(root, USER, 'chats', `${id}.md`), 'utf8');
    expect(raw).toContain('Hello there');

    const snap = await waitForTerminalState(generationId);
    expect(snap.state).toBe('completed');
    expect(snap.content).toBe('Hello world');
    await waitForMessages(id, 2);

    // Exactly one assistant block, with reasoning and attribution.
    const convo = await request(app).get(`/api/conversations/${id}`);
    const messages = convo.body.messages;
    expect(messages).toHaveLength(2);
    expect(messages[0].role).toBe('user');
    expect(messages[0].content).toBe('Hello there');
    expect(messages[1].role).toBe('assistant');
    expect(messages[1].content).toBe('Hello world');
    expect(messages[1].reasoning).toBe('thinking about it');
    expect(messages[1].status).toBe('complete');
    expect(messages[1].provider).toBe('mock');
    expect(messages[1].model).toBe('mock-model-a');

    // Auto-title from the first user message.
    const list = await request(app).get('/api/conversations');
    expect(list.body.conversations.find((c: { id: string }) => c.id === id).title).toBe(
      'Hello there',
    );
  });

  it('a failed generation persists an empty assistant block with status=failed', async () => {
    const failing = await startMockProvider({
      onRequest: (_req, res) => {
        res.writeHead(500);
        res.end(JSON.stringify({ error: 'boom' }));
      },
    });
    const m = new GenerationManager({
      timeoutMs: 1000,
      retentionMs: 60000,
      maxGenerations: 10,
      logger,
    });
    const failingApp = await composeApp(failing.baseUrl, m);
    const id = await createConversation();
    const res = await request(failingApp)
      .post('/api/generations')
      .send({ conversationId: id, providerId: 'mock', model: 'mock-model-a', content: 'q' });
    expect(res.status).toBe(202);
    const snap = await waitForTerminalState(m, res.body.generationId);
    expect(snap.state).toBe('failed');
    // The terminal write is async: poll (bounded) until the assistant
    // block is durable — never a fixed sleep masking the race.
    const asst = await waitFor(async () => {
      const c = await request(app).get(`/api/conversations/${id}`);
      const last = c.body.messages.at(-1);
      return last && last.role === 'assistant' ? last : null;
    });
    expect(asst.role).toBe('assistant');
    expect(asst.status).toBe('failed');
    expect(asst.content).toBe('');
    await failing.close();
  });

  it('INV-13: a second generation while one is active returns 409', async () => {
    const slow = await startMockProvider({
      script: [
        { content: 'a', delayMs: 5 },
        { content: 'b', delayMs: 500 },
      ],
    });
    const m = new GenerationManager({
      timeoutMs: 2000,
      retentionMs: 60000,
      maxGenerations: 10,
      logger,
    });
    const slowApp = await composeApp(slow.baseUrl, m);
    const id = await createConversation();
    const first = await request(slowApp)
      .post('/api/generations')
      .send({ conversationId: id, providerId: 'mock', model: 'mock-model-a', content: 'one' });
    expect(first.status).toBe(202);
    const second = await request(slowApp)
      .post('/api/generations')
      .send({ conversationId: id, providerId: 'mock', model: 'mock-model-a', content: 'two' });
    expect(second.status).toBe(409);
    expect(second.body.error.code).toBe('GENERATION_IN_PROGRESS');
    // The rejected request persisted nothing.
    const convo = await request(slowApp).get(`/api/conversations/${id}`);
    expect(convo.body.messages.filter((mm: { role: string }) => mm.role === 'user')).toHaveLength(
      1,
    );
    await waitForTerminalState(m, first.body.generationId);
    await slow.close();
  });

  it('CONTEXT_TOO_LARGE when the newest message alone cannot fit', async () => {
    const smallConfig = { ...config, DEFAULT_CONTEXT_TOKENS: 1 } as Config;
    const smallApp = await composeApp(mock.baseUrl, manager, smallConfig, [], 1);
    const id = await createConversation();
    const res = await request(smallApp)
      .post('/api/generations')
      .send({
        conversationId: id,
        providerId: 'mock',
        model: 'mock-model-a',
        content: 'x'.repeat(100),
      });
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('CONTEXT_TOO_LARGE');
    // Nothing was persisted (no user message, no generation).
    const convo = await request(smallApp).get(`/api/conversations/${id}`);
    expect(convo.body.messages).toHaveLength(0);
  });

  it('deleting a conversation mid-generation discards the assistant write', async () => {
    const slow = await startMockProvider({
      script: [
        { content: 'a', delayMs: 5 },
        { content: 'b', delayMs: 400 },
      ],
    });
    const m = new GenerationManager({
      timeoutMs: 2000,
      retentionMs: 60000,
      maxGenerations: 10,
      logger,
    });
    const slowApp = await composeApp(slow.baseUrl, m);
    const id = await createConversation();
    const start = await request(slowApp)
      .post('/api/generations')
      .send({ conversationId: id, providerId: 'mock', model: 'mock-model-a', content: 'q' });
    expect(start.status).toBe(202);
    await new Promise((r) => setTimeout(r, 20));
    const del = await request(slowApp).delete(`/api/conversations/${id}`);
    expect(del.status).toBe(204);
    const snap = await waitForTerminalState(m, start.body.generationId);
    expect(snap.state).toBe('completed');
    // The conversation is gone; the write was discarded, not resurrected.
    const after = await request(slowApp).get(`/api/conversations/${id}`);
    expect(after.status).toBe(404);
    // And the conversation can be re-created with the same id space safely.
    const list = await request(slowApp).get('/api/conversations');
    expect(list.body.conversations).toHaveLength(0);
    await slow.close();
  });

  it('MODEL_NOT_FOUND rejects before anything is persisted', async () => {
    const id = await createConversation();
    const res = await request(app)
      .post('/api/generations')
      .send({ conversationId: id, providerId: 'mock', model: 'nope', content: 'x' });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('MODEL_NOT_FOUND');
    const convo = await request(app).get(`/api/conversations/${id}`);
    expect(convo.body.messages).toHaveLength(0);
  });

  it('restart persistence: a fresh store on the same DATA_DIR sees everything', async () => {
    const id = await createConversation();
    const res = await request(app).post('/api/generations').send({
      conversationId: id,
      providerId: 'mock',
      model: 'mock-model-a',
      content: 'persist me',
    });
    await waitForTerminalState(res.body.generationId);
    await waitForMessages(id, 2);

    // Simulate a restart with a brand-new composition over the same root.
    const manager2 = new GenerationManager({
      timeoutMs: 1000,
      retentionMs: 60000,
      maxGenerations: 10,
      logger,
    });
    const app2 = await composeApp(mock.baseUrl, manager2);
    const list = await request(app2).get('/api/conversations');
    expect(list.body.conversations).toHaveLength(1);
    const convo = await request(app2).get(`/api/conversations/${id}`);
    expect(convo.body.messages).toHaveLength(2);
    expect(convo.body.messages[1].content).toBe('Hello world');
  });
});

describe('index rebuild script target', () => {
  it('rebuildAllIndexes restores a deleted index', async () => {
    const id = await createConversation('Rebuild me');
    await rm(join(root, USER, 'index'), { recursive: true, force: true });
    const fresh = new ConversationStore(root);
    const count = await fresh.rebuildAllIndexes();
    expect(count).toBe(1);
    const list = await request(app).get('/api/conversations');
    expect(list.body.conversations.map((c: { id: string }) => c.id)).toContain(id);
  });
});

describe('multi-provider (Phase 5)', () => {
  it('lists two providers with grouped models; no secrets in any DTO (INV-03/04)', async () => {
    const alpha = await startMockProvider({ models: ['alpha-1'] });
    const beta = await startMockProvider({ models: ['beta-1', 'beta-2'] });
    try {
      const m = new GenerationManager({
        timeoutMs: 2000,
        retentionMs: 60000,
        maxGenerations: 10,
        logger,
      });
      const reg = await testRegistry(root, config, logger, [
        mockProviderConfig('alpha', alpha.baseUrl, { apiKey: 'sk-alpha-secret' }),
        mockProviderConfig('beta', beta.baseUrl),
      ]);
      const twoApp = createApp({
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

      const models = await request(twoApp).get('/api/models');
      expect(models.status).toBe(200);
      const groups = models.body.groups as Array<{
        providerId: string;
        status: string;
        stale: boolean;
        models: string[];
      }>;
      expect(groups.map((g) => g.providerId)).toEqual(['alpha', 'beta']);
      const alphaGroup = groups.find((g) => g.providerId === 'alpha');
      const betaGroup = groups.find((g) => g.providerId === 'beta');
      if (!alphaGroup || !betaGroup) throw new Error('missing group');
      expect(alphaGroup).toMatchObject({ status: 'available', stale: false });
      expect(alphaGroup.models).toEqual(['alpha-1']);
      expect(betaGroup.models).toEqual(['beta-1', 'beta-2']);

      const providers = await request(twoApp).get('/api/providers');
      expect(providers.status).toBe(200);
      const body = JSON.stringify(providers.body);
      expect(body).not.toContain('sk-alpha-secret');
      expect(body).not.toContain('baseUrl');
      expect(body).not.toContain('http://127');
      expect(providers.body.providers).toHaveLength(2);
    } finally {
      await alpha.close();
      await beta.close();
    }
  });

  it('INV-18: a pair valid on A but sent against B is MODEL_NOT_FOUND; unknown provider is PROVIDER_NOT_FOUND', async () => {
    const alpha = await startMockProvider({ models: ['alpha-1'] });
    const beta = await startMockProvider({ models: ['beta-1'] });
    try {
      const m = new GenerationManager({
        timeoutMs: 2000,
        retentionMs: 60000,
        maxGenerations: 10,
        logger,
      });
      const reg = await testRegistry(root, config, logger, [
        mockProviderConfig('alpha', alpha.baseUrl),
        mockProviderConfig('beta', beta.baseUrl),
      ]);
      const twoApp = createApp({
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

      const id = await createConversation();
      // 'alpha-1' is a real model — but not on beta.
      const wrongProvider = await request(twoApp)
        .post('/api/generations')
        .send({ conversationId: id, providerId: 'beta', model: 'alpha-1', content: 'hi' });
      expect(wrongProvider.status).toBe(400);
      expect(wrongProvider.body.error.code).toBe('MODEL_NOT_FOUND');

      const unknownProvider = await request(twoApp)
        .post('/api/generations')
        .send({ conversationId: id, providerId: 'ghost', model: 'alpha-1', content: 'hi' });
      expect(unknownProvider.status).toBe(400);
      expect(unknownProvider.body.error.code).toBe('PROVIDER_NOT_FOUND');

      // Neither failed attempt persisted a user message.
      const convo = await request(twoApp).get(`/api/conversations/${id}`);
      expect(convo.body.messages).toHaveLength(0);
    } finally {
      await alpha.close();
      await beta.close();
    }
  });

  it('provider A → B continuity in one conversation; attribution follows the pair', async () => {
    const alpha = await startMockProvider({ models: ['alpha-1'] });
    const beta = await startMockProvider({ models: ['beta-1'] });
    try {
      const m = new GenerationManager({
        timeoutMs: 2000,
        retentionMs: 60000,
        maxGenerations: 10,
        logger,
      });
      const reg = await testRegistry(root, config, logger, [
        mockProviderConfig('alpha', alpha.baseUrl),
        mockProviderConfig('beta', beta.baseUrl),
      ]);
      const twoApp = createApp({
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

      const id = await createConversation();
      const first = await request(twoApp)
        .post('/api/generations')
        .send({ conversationId: id, providerId: 'alpha', model: 'alpha-1', content: 'one' });
      expect(first.status).toBe(202);
      await waitForTerminalState(m, first.body.generationId);
      await waitForMessages(id, 2);

      const second = await request(twoApp)
        .post('/api/generations')
        .send({ conversationId: id, providerId: 'beta', model: 'beta-1', content: 'two' });
      expect(second.status).toBe(202);
      await waitForTerminalState(m, second.body.generationId);
      await waitForMessages(id, 4);

      const convo = await request(twoApp).get(`/api/conversations/${id}`);
      const messages = convo.body.messages;
      expect(messages).toHaveLength(4);
      expect(messages[1]).toMatchObject({ role: 'assistant', provider: 'alpha', model: 'alpha-1' });
      expect(messages[3]).toMatchObject({ role: 'assistant', provider: 'beta', model: 'beta-1' });
      // Both assistant bodies came from the shared mock script.
      expect(messages[1].content).toBe('Hello world');
      expect(messages[3].content).toBe('Hello world');
    } finally {
      await alpha.close();
      await beta.close();
    }
  });

  it('removing a provider from config never touches conversations', async () => {
    const id = await createConversation();
    const gen = await request(app)
      .post('/api/generations')
      .send({ conversationId: id, providerId: 'mock', model: 'mock-model-a', content: 'keep' });
    expect(gen.status).toBe(202);
    await waitForTerminalState(gen.body.generationId);
    await waitForMessages(id, 2);

    // Rewrite providers.json without the provider, then a fresh composition.
    await writeFile(
      join(root, '_system', 'providers.json'),
      JSON.stringify({ providers: [] }, null, 2),
      'utf8',
    );
    const m2 = new GenerationManager({
      timeoutMs: 2000,
      retentionMs: 60000,
      maxGenerations: 10,
      logger,
    });
    const reg2 = new ProviderRegistry({ dataRoot: root, config, logger });
    await reg2.load();
    const emptiedApp = createApp({
      config,
      logger,
      registry: reg2,
      store,
      userId: () => USER,
      generations: {
        manager: m2,
        store,
        registry: reg2,
        userId: () => USER,
        reservedOutputTokens: 2048,
        logger,
      },
    });

    // The conversation is intact with its historical attribution.
    const convo = await request(emptiedApp).get(`/api/conversations/${id}`);
    expect(convo.status).toBe(200);
    expect(convo.body.messages[1]).toMatchObject({
      provider: 'mock',
      model: 'mock-model-a',
      content: 'Hello world',
    });
    // New generations can no longer select the removed provider.
    const refused = await request(emptiedApp)
      .post('/api/generations')
      .send({ conversationId: id, providerId: 'mock', model: 'mock-model-a', content: 'x' });
    expect(refused.status).toBe(400);
    expect(refused.body.error.code).toBe('PROVIDER_NOT_FOUND');
    const models = await request(emptiedApp).get('/api/models');
    expect(models.body.groups).toEqual([]);
  });
});
