import { beforeEach, afterEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from './app.js';
import { loadConfig } from './config.js';
import { createLogger } from './logger.js';
import { LlamaCppProvider } from './providers/llamacpp.js';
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
  const provider = new LlamaCppProvider({ baseUrl: mock.baseUrl, timeoutMs: 2000 });
  store = new ConversationStore(root);
  manager = new GenerationManager({
    provider,
    timeoutMs: 2000,
    retentionMs: 60_000,
    maxGenerations: 100,
    logger,
  });
  app = createApp({
    config,
    logger,
    provider,
    store,
    userId: () => USER,
    generations: {
      manager,
      store,
      userId: () => USER,
      contextTokens: 4096,
      reservedOutputTokens: 2048,
      providerId: () => 'local',
      logger,
    },
  });
});

afterEach(async () => {
  await mock.close();
  await rm(root, { recursive: true, force: true });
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
    const res = await request(app)
      .post('/api/generations')
      .send({ conversationId: id, model: 'mock-model-a', content: 'Hello there' });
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
    expect(messages[1].provider).toBe('local');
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
    const provider = new LlamaCppProvider({ baseUrl: failing.baseUrl, timeoutMs: 1000 });
    const m = new GenerationManager({
      provider,
      timeoutMs: 1000,
      retentionMs: 60000,
      maxGenerations: 10,
      logger,
    });
    const failingApp = createApp({
      config,
      logger,
      provider,
      store,
      userId: () => USER,
      generations: {
        manager: m,
        store,
        userId: () => USER,
        contextTokens: 4096,
        reservedOutputTokens: 2048,
        providerId: () => 'local',
        logger,
      },
    });
    const id = await createConversation();
    const res = await request(failingApp)
      .post('/api/generations')
      .send({ conversationId: id, model: 'mock-model-a', content: 'q' });
    expect(res.status).toBe(202);
    const snap = await waitForTerminalState(m, res.body.generationId);
    expect(snap.state).toBe('failed');
    await new Promise((r) => setTimeout(r, 10));
    const convo = await request(app).get(`/api/conversations/${id}`);
    const asst = convo.body.messages.at(-1);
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
    const provider = new LlamaCppProvider({ baseUrl: slow.baseUrl, timeoutMs: 2000 });
    const m = new GenerationManager({
      provider,
      timeoutMs: 2000,
      retentionMs: 60000,
      maxGenerations: 10,
      logger,
    });
    const slowApp = createApp({
      config,
      logger,
      provider,
      store,
      userId: () => USER,
      generations: {
        manager: m,
        store,
        userId: () => USER,
        contextTokens: 4096,
        reservedOutputTokens: 2048,
        providerId: () => 'local',
        logger,
      },
    });
    const id = await createConversation();
    const first = await request(slowApp)
      .post('/api/generations')
      .send({ conversationId: id, model: 'mock-model-a', content: 'one' });
    expect(first.status).toBe(202);
    const second = await request(slowApp)
      .post('/api/generations')
      .send({ conversationId: id, model: 'mock-model-a', content: 'two' });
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
    const smallApp = createApp({
      config: smallConfig,
      logger,
      provider: new LlamaCppProvider({ baseUrl: mock.baseUrl, timeoutMs: 1000 }),
      store,
      userId: () => USER,
      generations: {
        manager,
        store,
        userId: () => USER,
        contextTokens: 1,
        reservedOutputTokens: 1,
        providerId: () => 'local',
        logger,
      },
    });
    const id = await createConversation();
    const res = await request(smallApp)
      .post('/api/generations')
      .send({ conversationId: id, model: 'mock-model-a', content: 'x'.repeat(100) });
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
    const provider = new LlamaCppProvider({ baseUrl: slow.baseUrl, timeoutMs: 2000 });
    const m = new GenerationManager({
      provider,
      timeoutMs: 2000,
      retentionMs: 60000,
      maxGenerations: 10,
      logger,
    });
    const slowApp = createApp({
      config,
      logger,
      provider,
      store,
      userId: () => USER,
      generations: {
        manager: m,
        store,
        userId: () => USER,
        contextTokens: 4096,
        reservedOutputTokens: 2048,
        providerId: () => 'local',
        logger,
      },
    });
    const id = await createConversation();
    const start = await request(slowApp)
      .post('/api/generations')
      .send({ conversationId: id, model: 'mock-model-a', content: 'q' });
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
      .send({ conversationId: id, model: 'nope', content: 'x' });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('MODEL_NOT_FOUND');
    const convo = await request(app).get(`/api/conversations/${id}`);
    expect(convo.body.messages).toHaveLength(0);
  });

  it('restart persistence: a fresh store on the same DATA_DIR sees everything', async () => {
    const id = await createConversation();
    const res = await request(app)
      .post('/api/generations')
      .send({ conversationId: id, model: 'mock-model-a', content: 'persist me' });
    await waitForTerminalState(res.body.generationId);
    await waitForMessages(id, 2);

    // Simulate a restart with a brand-new composition over the same root.
    const provider2 = new LlamaCppProvider({ baseUrl: mock.baseUrl, timeoutMs: 1000 });
    const store2 = new ConversationStore(root);
    const manager2 = new GenerationManager({
      provider: provider2,
      timeoutMs: 1000,
      retentionMs: 60000,
      maxGenerations: 10,
      logger,
    });
    const app2 = createApp({
      config,
      logger,
      provider: provider2,
      store: store2,
      userId: () => USER,
      generations: {
        manager: manager2,
        store: store2,
        userId: () => USER,
        contextTokens: 4096,
        reservedOutputTokens: 2048,
        providerId: () => 'local',
        logger,
      },
    });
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
