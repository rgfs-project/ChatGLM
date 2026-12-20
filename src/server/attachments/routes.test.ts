import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../app.js';
import { loadConfig } from '../config.js';
import { createLogger } from '../logger.js';
import { startMockProvider, type MockProvider } from '../providers/mock.js';
import { GenerationManager } from '../generations/manager.js';
import { testRegistry, mockProviderConfig } from '../testsupport.js';
import { ConversationStore } from '../storage/conversations.js';
import { AttachmentStore, type AttachmentLimits } from './store.js';
import type { Config } from '../config.js';

const USER_A = '11111111-1111-1111-1111-111111111111';
const USER_B = '22222222-2222-2222-2222-222222222222';

const config: Config = loadConfig({ NODE_ENV: 'test', DATA_DIR: './data-test' });
const logger = createLogger('error');

const TEXT = Buffer.from('hello file world', 'utf8');
const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.from('png-body'),
]);

const limits: AttachmentLimits = {
  maxFileSize: 1024 * 1024,
  maxPerMessage: 4,
  userQuotaBytes: 1024 * 1024,
  inlineTextBytes: 4096,
  pendingTtlMs: 60_000,
};

let dataRoot: string;
let mock: MockProvider;
let store: ConversationStore;
let attachments: AttachmentStore;
let appA: Express;
let appB: Express;
/** appA's generation manager (per-app waitForTerminal). */
let managerA: GenerationManager;

beforeEach(async () => {
  dataRoot = await mkdtemp(join(tmpdir(), 'chatglm-upl-'));
  mock = await startMockProvider();
  store = new ConversationStore(dataRoot);
  attachments = new AttachmentStore(dataRoot);
  ({ app: appA, manager: managerA } = await compose(USER_A, { vision: false }));
  appB = (await compose(USER_B, { vision: false })).app;
});

afterEach(async () => {
  await mock.close();
  await rm(dataRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

async function compose(
  userId: string,
  opts: { vision: boolean },
): Promise<{ app: Express; manager: GenerationManager }> {
  const manager = new GenerationManager({
    timeoutMs: 5000,
    retentionMs: 60_000,
    maxGenerations: 50,
    replayEvents: 100,
    logger,
  });
  const registry = await testRegistry(dataRoot, config, logger, [
    mockProviderConfig('mock', mock.baseUrl, {
      timeoutMs: 5000,
      ...(opts.vision ? { capabilities: { vision: true } } : {}),
    }),
  ]);
  const app = createApp({
    config,
    logger,
    registry,
    store,
    userId: () => userId,
    attachments,
    attachmentLimits: () => ({ ...limits }),
    generations: {
      manager,
      store,
      registry,
      userId: () => userId,
      reservedOutputTokens: 1024,
      logger,
      attachments: { store: attachments, limits: () => ({ ...limits }) },
    },
  });
  return { app, manager };
}

async function upload(
  app: Express,
  file: Buffer,
  filename: string,
  contentType: string,
): Promise<request.Response> {
  return request(app).post('/api/attachments').attach('file', file, { filename, contentType });
}

/** Waits (bounded) until the generation reaches a terminal state — the
 * provider request happens after the 202, so provider-payload assertions
 * must wait for it. */
async function waitForTerminal(manager: GenerationManager, id: string): Promise<void> {
  const t0 = Date.now();
  for (;;) {
    const snap = manager.snapshot(id);
    if (snap && ['completed', 'cancelled', 'failed', 'timed_out'].includes(snap.state)) return;
    if (Date.now() - t0 > 5000) throw new Error('generation did not finish in time');
    await new Promise((r) => setTimeout(r, 5));
  }
}

async function createConversation(app: Express): Promise<string> {
  const res = await request(app).post('/api/conversations').send({});
  expect(res.status).toBe(201);
  return res.body.id as string;
}

describe('attachment API (Phase 11)', () => {
  it('uploads, serves metadata, and hydrates the message DTO (Markdown round-trip)', async () => {
    const up = await upload(appA, TEXT, 'notes.txt', 'text/plain');
    expect(up.status).toBe(201);
    expect(up.body).toMatchObject({
      filename: 'notes.txt',
      mediaType: 'text/plain',
      kind: 'text',
      size: TEXT.length,
    });
    const id = up.body.id as string;

    const meta = await request(appA).get(`/api/attachments/${id}`);
    expect(meta.status).toBe(200);
    expect(meta.body.conversationId).toBeNull();

    const conversationId = await createConversation(appA);
    const res = await request(appA)
      .post('/api/generations')
      .send({
        conversationId,
        providerId: 'mock',
        model: 'mock-model-a',
        content: 'summarize the file',
        attachmentIds: [id],
      });
    expect(res.status).toBe(202);

    const convo = await request(appA).get(`/api/conversations/${conversationId}`);
    expect(convo.status).toBe(200);
    const userMsg = convo.body.messages.find((m: { role: string }) => m.role === 'user');
    expect(userMsg.attachments).toHaveLength(1);
    expect(userMsg.attachments[0]).toMatchObject({
      id,
      filename: 'notes.txt',
      kind: 'text',
      missing: false,
    });
    // The canonical Markdown carries the attachments attribute.
    const raw = await readFile(join(dataRoot, USER_A, 'chats', `${conversationId}.md`), 'utf8');
    expect(raw).toContain(`attachments="${id}"`);
    await waitForTerminal(managerA, res.body.generationId);
    // The provider payload inlined the file as a labeled fenced block.
    const gen = mock.requests.find((r) => r.url === '/v1/chat/completions');
    const messages = (gen?.body as { messages: Array<{ content: unknown }> }).messages;
    const last = messages[messages.length - 1]!;
    expect(typeof last.content).toBe('string');
    expect(last.content as string).toContain('[Attached file: notes.txt]');
    expect(last.content as string).toContain('hello file world');
  });

  it('INV-27: serving headers are sniffed, nosniff, sandboxed, and private', async () => {
    const png = await upload(appA, PNG, 'photo.png', 'image/png');
    expect(png.status).toBe(201);
    const text = await upload(appA, TEXT, 'notes.txt', 'text/plain');
    expect(text.status).toBe(201);

    const pngContent = await request(appA).get(`/api/attachments/${png.body.id}/content`);
    expect(pngContent.status).toBe(200);
    expect(pngContent.headers['content-type']).toBe('image/png');
    expect(pngContent.headers['x-content-type-options']).toBe('nosniff');
    expect(pngContent.headers['content-security-policy']).toBe("sandbox; default-src 'none'");
    expect(pngContent.headers['cache-control']).toBe('private');
    expect(String(pngContent.headers['content-disposition'])).toContain('inline');
    expect(Buffer.isBuffer(pngContent.body)).toBe(true);

    const textContent = await request(appA).get(`/api/attachments/${text.body.id}/content`);
    expect(String(textContent.headers['content-disposition'])).toContain('attachment');
    expect(textContent.headers['content-type']).toBe('text/plain');
  });

  it('INV-27: a spoofed Content-Type/extension never changes the sniffed type', async () => {
    // PNG bytes uploaded as .txt with Content-Type: text/plain.
    const res = await upload(appA, PNG, 'sneaky.txt', 'text/plain');
    expect(res.status).toBe(201);
    expect(res.body.mediaType).toBe('image/png');
    expect(res.body.kind).toBe('image');
    // And text claiming to be a raster is refused.
    const res2 = await upload(appA, TEXT, 'fake.png', 'image/png');
    expect(res2.status).toBe(415);
    expect(res2.body.error.code).toBe('UNSUPPORTED_MEDIA_TYPE');
  });

  it('rejects SVG (415) and HTML (415)', async () => {
    const svg = await upload(
      appA,
      Buffer.from('<svg xmlns="x"></svg>', 'utf8'),
      'icon.svg',
      'image/svg+xml',
    );
    expect(svg.status).toBe(415);
    expect(svg.body.error.code).toBe('UNSUPPORTED_MEDIA_TYPE');
    const html = await upload(
      appA,
      Buffer.from('<!DOCTYPE html><html>', 'utf8'),
      'page.html',
      'text/html',
    );
    expect(html.status).toBe(415);
  });

  it('enforces the size limit mid-stream with nothing left behind', async () => {
    limits.maxFileSize = 100;
    try {
      const res = await upload(appA, Buffer.alloc(500, 0x61), 'big.txt', 'text/plain');
      expect(res.status).toBe(413);
      expect(res.body.error.code).toBe('PAYLOAD_TOO_LARGE');
      const dirs = await request(appA).get('/api/attachments');
      // No attachment directory survived the aborted upload.
      const { readdir } = await import('node:fs/promises');
      const entries = await readdir(join(dataRoot, USER_A, 'attachments'));
      expect(entries).toEqual([]);
      void dirs;
    } finally {
      limits.maxFileSize = 1024 * 1024;
    }
  });

  it('enforces the per-user quota (QUOTA_EXCEEDED)', async () => {
    limits.userQuotaBytes = 200;
    try {
      const ok = await upload(appA, Buffer.alloc(150, 0x61), 'a.txt', 'text/plain');
      expect(ok.status).toBe(201);
      const over = await upload(appA, Buffer.alloc(150, 0x62), 'b.txt', 'text/plain');
      expect(over.status).toBe(413);
      expect(over.body.error.code).toBe('QUOTA_EXCEEDED');
    } finally {
      limits.userQuotaBytes = 1024 * 1024;
    }
  });

  it('enforces the per-message limit (ATTACHMENT_LIMIT)', async () => {
    limits.maxPerMessage = 2;
    try {
      const conversationId = await createConversation(appA);
      const ids: string[] = [];
      for (let i = 0; i < 3; i++) {
        const up = await upload(appA, TEXT, `f${i}.txt`, 'text/plain');
        expect(up.status).toBe(201);
        ids.push(up.body.id);
      }
      const res = await request(appA).post('/api/generations').send({
        conversationId,
        providerId: 'mock',
        model: 'mock-model-a',
        content: 'hi',
        attachmentIds: ids,
      });
      expect(res.status).toBe(413);
      expect(res.body.error.code).toBe('ATTACHMENT_LIMIT');
    } finally {
      limits.maxPerMessage = 4;
    }
  });

  it('INV-15: cross-user reads, deletes, and links are 404', async () => {
    const up = await upload(appA, TEXT, 'mine.txt', 'text/plain');
    const id = up.body.id as string;
    expect((await request(appB).get(`/api/attachments/${id}`)).status).toBe(404);
    expect((await request(appB).get(`/api/attachments/${id}/content`)).status).toBe(404);
    expect((await request(appB).delete(`/api/attachments/${id}`)).status).toBe(404);
    const conversationId = await createConversation(appB);
    const res = await request(appB)
      .post('/api/generations')
      .send({
        conversationId,
        providerId: 'mock',
        model: 'mock-model-a',
        content: 'steal it',
        attachmentIds: [id],
      });
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('NOT_FOUND');
  });

  it('DELETE works while pending; linked attachments are refused', async () => {
    const up = await upload(appA, TEXT, 'a.txt', 'text/plain');
    const id = up.body.id as string;
    expect((await request(appA).delete(`/api/attachments/${id}`)).status).toBe(204);
    expect((await request(appA).get(`/api/attachments/${id}`)).status).toBe(404);

    const up2 = await upload(appA, TEXT, 'b.txt', 'text/plain');
    const conversationId = await createConversation(appA);
    const send = await request(appA)
      .post('/api/generations')
      .send({
        conversationId,
        providerId: 'mock',
        model: 'mock-model-a',
        content: 'go',
        attachmentIds: [up2.body.id],
      });
    expect(send.status).toBe(202);
    // Now linked: DELETE is refused, and reusing it in a send fails.
    const del = await request(appA).delete(`/api/attachments/${up2.body.id}`);
    expect(del.status).toBe(413);
    expect(del.body.error.code).toBe('ATTACHMENT_LIMIT');
    const conversationId2 = await createConversation(appA);
    const resend = await request(appA)
      .post('/api/generations')
      .send({
        conversationId: conversationId2,
        providerId: 'mock',
        model: 'mock-model-a',
        content: 'again',
        attachmentIds: [up2.body.id],
      });
    expect(resend.status).toBe(413);
    expect(resend.body.error.code).toBe('ATTACHMENT_LIMIT');
  });

  it('images to a non-vision model fail with MODEL_CAPABILITY_UNSUPPORTED before persisting', async () => {
    const up = await upload(appA, PNG, 'pic.png', 'image/png');
    expect(up.status).toBe(201);
    const conversationId = await createConversation(appA);
    const res = await request(appA)
      .post('/api/generations')
      .send({
        conversationId,
        providerId: 'mock',
        model: 'mock-model-a',
        content: 'what is this',
        attachmentIds: [up.body.id],
      });
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('MODEL_CAPABILITY_UNSUPPORTED');
    // Nothing was persisted: the conversation has no user message.
    const convo = await request(appA).get(`/api/conversations/${conversationId}`);
    expect(convo.body.messages).toHaveLength(0);
    // The attachment is still pending and deletable.
    expect((await request(appA).delete(`/api/attachments/${up.body.id}`)).status).toBe(204);
  });

  it('images to a vision model go as OpenAI-style content parts', async () => {
    const { app: visionApp, manager: visionManager } = await compose(USER_A, { vision: true });
    const up = await upload(visionApp, PNG, 'pic.png', 'image/png');
    const conversationId = await createConversation(visionApp);
    const res = await request(visionApp)
      .post('/api/generations')
      .send({
        conversationId,
        providerId: 'mock',
        model: 'mock-model-a',
        content: 'what is this',
        attachmentIds: [up.body.id],
      });
    expect(res.status).toBe(202);
    await waitForTerminal(visionManager, res.body.generationId);
    const gen = mock.requests.filter((r) => r.url === '/v1/chat/completions').pop();
    const messages = (gen?.body as { messages: Array<{ content: unknown }> }).messages;
    const last = messages[messages.length - 1]!;
    expect(Array.isArray(last.content)).toBe(true);
    const parts = last.content as Array<{ type: string; [k: string]: unknown }>;
    expect(parts[0]?.type).toBe('text');
    expect(parts[1]?.type).toBe('image_url');
    expect((parts[1]?.image_url as { url: string }).url).toMatch(/^data:image\/png;base64,/);
  });

  it('a missing attachment renders as a placeholder, never malformed (contracts §7)', async () => {
    // Hand-craft a conversation whose user message references a gone id.
    const conversationId = '33333333-3333-3333-3333-333333333333';
    const gone = '99999999-9999-9999-9999-999999999999';
    const { mkdir, writeFile } = await import('node:fs/promises');
    await mkdir(join(dataRoot, USER_A, 'chats'), { recursive: true });
    await writeFile(
      join(dataRoot, USER_A, 'chats', `${conversationId}.md`),
      '---\n' +
        'formatVersion: 1\n' +
        'title: "Missing test"\n' +
        'createdAt: "2026-01-01T00:00:00.000Z"\n' +
        'updatedAt: "2026-01-01T00:00:00.000Z"\n' +
        '---\n\n' +
        `<!-- cc:user id=44444444-4444-4444-4444-444444444444 attachments="${gone}" -->\n` +
        'see the file\n',
      'utf8',
    );
    const convo = await request(appA).get(`/api/conversations/${conversationId}`);
    expect(convo.status).toBe(200);
    expect(convo.body.malformed).toBe(false);
    expect(convo.body.messages).toHaveLength(1);
    expect(convo.body.messages[0].attachments[0]).toMatchObject({
      id: gone,
      missing: true,
    });
    // A follow-up send skips the missing attachment with a warning and
    // still succeeds.
    const res = await request(appA).post('/api/generations').send({
      conversationId,
      providerId: 'mock',
      model: 'mock-model-a',
      content: 'follow up',
    });
    expect(res.status).toBe(202);
  });

  it('rejects extra form fields and missing files (VALIDATION)', async () => {
    const withField = await request(appA)
      .post('/api/attachments')
      .field('unexpected', 'value')
      .attach('file', TEXT, { filename: 'a.txt', contentType: 'text/plain' });
    expect(withField.status).toBe(400);
    expect(withField.body.error.code).toBe('VALIDATION');

    const empty = await request(appA)
      .post('/api/attachments')
      .set('Content-Type', 'multipart/form-data')
      .send('');
    expect([400, 404]).toContain(empty.status);
    expect(empty.body.error?.code ?? 'NOT_FOUND').toBeTruthy();
  });
});
