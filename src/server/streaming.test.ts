import { beforeEach, afterEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, type Server as HttpServer } from 'node:http';
import { createApp } from './app.js';
import { loadConfig, type Config } from './config.js';
import { createLogger, type Logger } from './logger.js';
import { startMockProvider, type MockProvider } from './providers/mock.js';
import { GenerationManager, isTerminal } from './generations/manager.js';
import { CheckpointStore, type GenerationCheckpoint } from './generations/checkpoints.js';
import type { ChatProvider, StreamChatOptions } from './providers/types.js';
import { ConversationStore } from './storage/conversations.js';
import { uuid } from './util.js';
import { testRegistry, mockProviderConfig } from './testsupport.js';

const USER = '22222222-2222-2222-2222-222222222222';
const logger: Logger = createLogger('error');

let root: string;
let mock: MockProvider;
let store: ConversationStore;
let manager: GenerationManager;
let checkpoints: CheckpointStore;
let app: Express;
const config: Config = loadConfig({ NODE_ENV: 'test', DATA_DIR: './data-test' });

interface SseEvent {
  id: number;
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
      id: Number(idLine?.slice(3).trim() ?? '0'),
      event: eventLine.slice(6).trim(),
      data: JSON.parse(dataLine.slice(5).trim()) as Record<string, unknown>,
    });
  }
  return events;
}

/** Runs the app on an ephemeral port; returns helpers using real HTTP. */
async function listen(a: Express): Promise<{ port: number; close: () => Promise<void> }> {
  const srv: HttpServer = createServer(a);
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

async function composeApp(
  baseUrl: string,
  m: GenerationManager,
  opts: { replayEvents?: number } = {},
): Promise<Express> {
  const reg = await testRegistry(root, config, logger, [mockProviderConfig('mock', baseUrl)]);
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
    ...(opts.replayEvents !== undefined ? {} : {}),
  });
}

function managerWith(opts: {
  replayEvents?: number;
  intervalMs?: number;
  writes?: GenerationCheckpoint[];
}): GenerationManager {
  return new GenerationManager({
    timeoutMs: 5000,
    retentionMs: 60_000,
    maxGenerations: 100,
    replayEvents: opts.replayEvents ?? 2000,
    checkpoint: {
      intervalMs: opts.intervalMs ?? 50,
      write: async (cp) => {
        opts.writes?.push(cp);
        await checkpoints.write(cp);
      },
      remove: (id) => checkpoints.remove(id),
    },
    logger,
  });
}

async function createConvo(a: Express = app): Promise<string> {
  const res = await request(a).post('/api/conversations').send({});
  expect(res.status).toBe(201);
  return res.body.id as string;
}

async function startGeneration(a: Express = app, content = 'hi'): Promise<string> {
  const conversationId = await createConvo(a);
  const res = await request(a)
    .post('/api/generations')
    .send({ conversationId, providerId: 'mock', model: 'mock-model-a', content });
  expect(res.status).toBe(202);
  return res.body.generationId as string;
}

async function waitForTerminalLocal(
  m: GenerationManager,
  id: string,
  ownerId: string = USER,
  timeoutMs = 5000,
): Promise<void> {
  const t0 = Date.now();
  for (;;) {
    const snap = m.snapshot(id);
    // The done event is emitted after the canonical write settles; wait for
    // it so replay assertions see the full ring.
    if (snap && isTerminal(snap.state) && m.doneEventFor(ownerId, id) !== null) return;
    if (Date.now() - t0 > timeoutMs) throw new Error('generation did not finish in time');
    await new Promise((r) => setTimeout(r, 5));
  }
}

/** Reads the SSE stream until `until(text)` is true, then aborts. */
async function readUntil(
  port: number,
  generationId: string,
  until: (text: string) => boolean,
  lastEventId?: number,
): Promise<{ text: string; events: SseEvent[] }> {
  const ac = new AbortController();
  const res = await fetch(`http://127.0.0.1:${port}/api/generations/${generationId}/stream`, {
    signal: ac.signal,
    headers: lastEventId !== undefined ? { 'Last-Event-ID': String(lastEventId) } : {},
  });
  expect(res.status).toBe(200);
  const reader = res.body!.getReader();
  let text = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    text += new TextDecoder().decode(value);
    if (until(text)) {
      ac.abort();
      break;
    }
  }
  return { text, events: parseSse(text) };
}

/** Reads the whole SSE stream to completion. */
async function readAll(
  port: number,
  generationId: string,
  lastEventId?: number,
): Promise<{ text: string; events: SseEvent[] }> {
  const res = await fetch(`http://127.0.0.1:${port}/api/generations/${generationId}/stream`, {
    headers: lastEventId !== undefined ? { 'Last-Event-ID': String(lastEventId) } : {},
  });
  expect(res.status).toBe(200);
  const text = await res.text();
  return { text, events: parseSse(text) };
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'chatglm-stream-'));
  mock = await startMockProvider({
    script: Array.from({ length: 10 }, (_, i) => ({
      content: i === 0 ? 'Hello' : ` part${i}`,
      delayMs: 40,
    })),
  });
  store = new ConversationStore(root);
  checkpoints = new CheckpointStore(root);
  manager = managerWith({});
  app = await composeApp(mock.baseUrl, manager);
});

afterEach(async () => {
  await mock.close();
  await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe('SSE replay (INV-20)', () => {
  it('a reconnect inside the window replays exactly the missing events', async () => {
    const { port, close } = await listen(app);
    try {
      const id = await startGeneration(app);
      // Observe until part3 arrived, then drop the connection.
      const first = await readUntil(port, id, (t) => t.includes('part3'));
      const lastId = first.events.at(-1)?.id ?? 0;
      expect(lastId).toBeGreaterThan(0);

      await waitForTerminalLocal(manager, id);

      // Reconnect with Last-Event-ID: the missed events replay, then done.
      const second = await readAll(port, id, lastId);
      const ids = second.events.map((e) => e.id);
      // Every replayed id is strictly greater than the client's last id.
      for (const i of ids) expect(i).toBeGreaterThan(lastId);
      expect(ids).toEqual([...new Set(ids)]); // no duplicates
      expect(second.events.at(-1)?.event).toBe('done');
      // No snapshot event on a reconnect inside the window.
      expect(second.events.some((e) => e.event === 'snapshot')).toBe(false);
      expect(second.events.some((e) => e.event === 'resync')).toBe(false);

      // The canonical assistant message was written exactly once.
      const convo = await request(app).get(
        `/api/conversations/${(await request(app).get('/api/conversations')).body.conversations[0].id}`,
      );
      const assistants = convo.body.messages.filter(
        (m: { role: string }) => m.role === 'assistant',
      );
      expect(assistants).toHaveLength(1);
      expect(assistants[0].content).toBe(
        'Hello part1 part2 part3 part4 part5 part6 part7 part8 part9',
      );
    } finally {
      await close();
    }
  });

  it('INV-20: a Last-Event-ID behind the window produces one resync, never a gap', async () => {
    // A tiny ring: only the last 3 events are retained.
    const small = managerWith({ replayEvents: 3 });
    const smallApp = await composeApp(mock.baseUrl, small);
    const { port, close } = await listen(smallApp);
    try {
      const id = await startGeneration(smallApp);
      await waitForTerminalLocal(small, id);

      // The client claims to have event 1 — long evicted from the ring.
      const res = await readAll(port, id, 1);
      expect(res.events[0]?.event).toBe('resync');
      expect(res.events[0]?.data.content).toBe(
        'Hello part1 part2 part3 part4 part5 part6 part7 part8 part9',
      );
      expect(res.events.at(-1)?.event).toBe('done');
      // Exactly one resync, then the terminal event: no silent gap.
      expect(res.events.filter((e) => e.event === 'resync')).toHaveLength(1);
    } finally {
      await close();
    }
  });

  it('an unknown (future) Last-Event-ID produces a resync', async () => {
    const { port, close } = await listen(app);
    try {
      const id = await startGeneration(app);
      const res = await readAll(port, id, 999_999);
      expect(res.events[0]?.event).toBe('resync');
      // The snapshot reconciles by assistantMessageId.
      expect(typeof res.events[0]?.data.assistantMessageId).toBe('string');
    } finally {
      await close();
    }
  });

  it('an observer attaching during the terminal transition still gets done exactly once', async () => {
    const { port, close } = await listen(app);
    try {
      const id = await startGeneration(app);
      await waitForTerminalLocal(manager, id);
      const first = await readAll(port, id);
      expect(first.events.filter((e) => e.event === 'done')).toHaveLength(1);
      // A second observer on the terminal generation: snapshot + done, once.
      const second = await readAll(port, id);
      expect(second.events[0]?.event).toBe('snapshot');
      expect(second.events.filter((e) => e.event === 'done')).toHaveLength(1);
    } finally {
      await close();
    }
  });
});

describe('checkpoints and restart policy (INV-21)', () => {
  it('checkpoints are written on a cadence, never one write per token', async () => {
    const writes: GenerationCheckpoint[] = [];
    const m = managerWith({ intervalMs: 60, writes });
    const chunks = 60;
    const fake: ChatProvider = {
      listModels: async () => ['m'],
      streamChat: async (opts: StreamChatOptions) => {
        for (let i = 0; i < chunks; i++) {
          opts.onChunk({ content: 'x' });
          await new Promise((r) => setTimeout(r, 2));
        }
      },
    };
    const { id } = m.start({
      ownerId: USER,
      model: 'm',
      provider: fake,
      messages: [{ role: 'user', content: 'q' }],
    });
    await waitForTerminalLocal(m, id);
    // Initial + cadence ticks + … — far fewer writes than chunks.
    expect(writes.length).toBeGreaterThanOrEqual(2);
    expect(writes.length).toBeLessThan(chunks / 2);
    // Every checkpoint carries the accumulated content so far.
    const last = writes.at(-1);
    expect((last?.content ?? '').length).toBeGreaterThan(0);
  });

  it('INV-21: restart writes interrupted output exactly once, idempotently', async () => {
    const conversationId = (await store.create(USER)).id;
    await store.appendUserMessage(USER, conversationId, { id: uuid(), content: 'q' });
    const assistantId = uuid();
    const cp: GenerationCheckpoint = {
      id: uuid(),
      ownerId: USER,
      conversationId,
      assistantMessageId: assistantId,
      providerId: 'mock',
      model: 'mock-model-a',
      state: 'streaming',
      content: 'partial answer',
      reasoning: 'partial reasoning',
      lastEventId: 7,
      createdAt: Date.now() - 1000,
      updatedAt: Date.now(),
    };
    await checkpoints.write(cp);

    // Startup scan: writes interrupted, removes the checkpoint.
    const first = await checkpoints.finalizeInterrupted(store, logger);
    expect(first.finalized).toBe(1);
    expect(await checkpoints.list()).toEqual([]);

    const doc = await store.get(USER, conversationId);
    if (doc.kind !== 'ok') throw new Error('conversation missing');
    const assistants = doc.doc.blocks.filter((b) => b.type === 'assistant');
    expect(assistants).toHaveLength(1);
    expect(assistants[0]).toMatchObject({
      id: assistantId,
      status: 'interrupted',
      provider: 'mock',
      model: 'mock-model-a',
    });
    expect(
      doc.doc.blocks.some((b) => b.type === 'reasoning' && b.body === 'partial reasoning'),
    ).toBe(true);

    // Crash between the Markdown write and the checkpoint removal: the
    // checkpoint is still there on the next start. The scan must detect the
    // existing assistant block and skip — exactly once, no duplicate.
    await checkpoints.write(cp);
    const second = await checkpoints.finalizeInterrupted(store, logger);
    expect(second.finalized).toBe(0);
    expect(second.skipped).toBe(1);
    const doc2 = await store.get(USER, conversationId);
    if (doc2.kind !== 'ok') throw new Error('conversation missing');
    expect(doc2.doc.blocks.filter((b) => b.type === 'assistant')).toHaveLength(1);

    // A terminal checkpoint left by a crash after the canonical write is
    // just cleaned up: no further Markdown write.
    await checkpoints.write({ ...cp, id: uuid(), state: 'completed' });
    const third = await checkpoints.finalizeInterrupted(store, logger);
    expect(third.finalized).toBe(0);
    expect(await checkpoints.list()).toEqual([]);
    const doc3 = await store.get(USER, conversationId);
    if (doc3.kind !== 'ok') throw new Error('conversation missing');
    expect(doc3.doc.blocks.filter((b) => b.type === 'assistant')).toHaveLength(1);
  });

  it('the terminal checkpoint is removed after the canonical write settles', async () => {
    const id = await startGeneration(app);
    await waitForTerminalLocal(manager, id);
    // The canonical write happened; no checkpoint remains.
    expect(await checkpoints.list()).toEqual([]);
    const list = await request(app).get('/api/conversations');
    const convoId = list.body.conversations[0].id;
    const convo = await request(app).get(`/api/conversations/${convoId}`);
    const assistants = convo.body.messages.filter((m: { role: string }) => m.role === 'assistant');
    expect(assistants).toHaveLength(1);
  });

  it('a non-terminal checkpoint survives on disk mid-generation', async () => {
    const { port, close } = await listen(app);
    try {
      const id = await startGeneration(app);
      await readUntil(port, id, (t) => t.includes('part3'));
      const cps = await checkpoints.list();
      expect(cps.length).toBeGreaterThanOrEqual(1);
      const cp = cps[0];
      if (!cp) throw new Error('no checkpoint');
      expect(cp).toMatchObject({
        id,
        ownerId: USER,
        state: expect.stringMatching(/^(pending|streaming)$/),
      });
      // The checkpoint records the partial content.
      expect(cp.content).toContain('Hello');
      await waitForTerminalLocal(manager, id);
    } finally {
      await close();
    }
  });
});

describe('lifecycle races (Phase 6)', () => {
  it('a disabled user’s generation is cancelled via cancelAllForUser; others are untouched', async () => {
    const other = '33333333-3333-3333-3333-333333333333';
    const m = new GenerationManager({
      timeoutMs: 30_000,
      retentionMs: 60_000,
      maxGenerations: 10,
      logger,
    });
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const hanging: ChatProvider = {
      listModels: async () => ['m'],
      streamChat: async () => {
        await gate;
      },
    };
    const mine = m.start({
      ownerId: USER,
      model: 'm',
      provider: hanging,
      messages: [{ role: 'user', content: 'q' }],
    });
    const theirs = m.start({
      ownerId: other,
      model: 'm',
      provider: hanging,
      messages: [{ role: 'user', content: 'q' }],
    });

    // Disable-driven cancellation for USER only.
    const cancelled = m.cancelAllForUser(USER);
    expect(cancelled).toEqual([mine.id]);
    expect(m.snapshot(mine.id)?.state).toBe('cancelled');
    expect(m.snapshot(theirs.id)?.state).toBe('streaming');

    // The untouched generation still runs to completion.
    release();
    await waitForTerminalLocal(m, theirs.id, other);
    expect(m.snapshot(theirs.id)?.state).toBe('completed');
  });
});

describe('active generation discovery (Phase 6)', () => {
  it('GET /api/conversations/:id includes activeGenerationId while streaming', async () => {
    const slow = await startMockProvider({
      script: [
        { content: 'a', delayMs: 5 },
        { content: 'b', delayMs: 400 },
      ],
    });
    const slowManager = managerWith({});
    const slowApp = await composeApp(slow.baseUrl, slowManager);
    try {
      const conversationId = await createConvo(slowApp);
      const start = await request(slowApp)
        .post('/api/generations')
        .send({ conversationId, providerId: 'mock', model: 'mock-model-a', content: 'q' });
      expect(start.status).toBe(202);
      const during = await request(slowApp).get(`/api/conversations/${conversationId}`);
      expect(during.body.activeGenerationId).toBe(start.body.generationId);
      await waitForTerminalLocal(slowManager, start.body.generationId);
      const after = await request(slowApp).get(`/api/conversations/${conversationId}`);
      expect(after.body.activeGenerationId).toBeUndefined();
    } finally {
      await slow.close();
    }
  });
});
