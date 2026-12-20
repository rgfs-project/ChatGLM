import re

p = 'src/server/generations.test.ts'
s = open(p, encoding='utf-8').read()

# 1) imports: add store
old_imp = """import { GenerationManager } from './generations/manager.js';
import type { Config } from './config.js';"""
new_imp = """import { GenerationManager } from './generations/manager.js';
import { ConversationStore } from './storage/conversations.js';
import type { Config } from './config.js';"""
assert s.count(old_imp) == 1
s = s.replace(old_imp, new_imp)

# 2) test globals: add store + root
old_vars = """let mock: MockProvider;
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
});"""
new_vars = """let mock: MockProvider;
let app: Express;
let manager: GenerationManager;
let store: ConversationStore;
let dataRoot: string;

beforeEach(async () => {
  dataRoot = await mkdtemp(join(tmpdir(), 'chatglm-gen-'));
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
  store = new ConversationStore(dataRoot);
  const userId = () => '11111111-1111-1111-1111-111111111111';
  app = createApp({
    config,
    logger,
    provider,
    store,
    userId,
    generations: { manager, store, userId, contextTokens: 4096, reservedOutputTokens: 2048, providerId: () => 'local', logger },
  });
});

afterEach(async () => {
  await mock.close();
  await rm(dataRoot, { recursive: true, force: true });
});"""
assert s.count(old_vars) == 1
s = s.replace(old_vars, new_vars)

# 3) imports for mkdtemp/rm/tmpdir/join
old_fs = """import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';"""
new_fs = """import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';"""
assert s.count(old_fs) == 1
s = s.replace(old_fs, new_fs)

# 4) startGeneration: create a conversation and post the new shape
old_start = """const messages = [{ role: 'user' as const, content: 'Hello there' }];

async function startGeneration(model = 'mock-model-a'): Promise<{ id: string; assistantMessageId: string }> {
  const res = await request(app).post('/api/generations').send({ model, messages });
  expect(res.status).toBe(202);
  expect(res.body.generationId).toMatch(/^[0-9a-f-]{36}$/);
  return { id: res.body.generationId, assistantMessageId: res.body.assistantMessageId };
}"""
new_start = """async function startGeneration(model = 'mock-model-a'): Promise<{ id: string; assistantMessageId: string }> {
  const convo = await request(app).post('/api/conversations').send({});
  expect(convo.status).toBe(201);
  const res = await request(app)
    .post('/api/generations')
    .send({ conversationId: convo.body.id, model, content: 'Hello there' });
  expect(res.status).toBe(202);
  expect(res.body.generationId).toMatch(/^[0-9a-f-]{36}$/);
  return { id: res.body.generationId, assistantMessageId: res.body.assistantMessageId };
}"""
assert s.count(old_start) == 1
s = s.replace(old_start, new_start)

# 5) MODEL_NOT_FOUND test body
old_mnf = """  it('MODEL_NOT_FOUND for an unknown model', async () => {
    const res = await request(app).post('/api/generations').send({ model: 'nope', messages });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('MODEL_NOT_FOUND');
  });"""
new_mnf = """  it('MODEL_NOT_FOUND for an unknown model', async () => {
    const res = await startGeneration('nope').catch((e: unknown) => e);
    expect(res).toBeInstanceOf(Error);
    const convo = await request(app).post('/api/conversations').send({});
    const r = await request(app)
      .post('/api/generations')
      .send({ conversationId: convo.body.id, model: 'nope', content: 'hi' });
    expect(r.status).toBe(400);
    expect(r.body.error.code).toBe('MODEL_NOT_FOUND');
  });"""
assert s.count(old_mnf) == 1
s = s.replace(old_mnf, new_mnf)

# 6) unknown-fields test body
old_uf = """  it('rejects unknown fields (INV-02) and bad shapes', async () => {
    const res = await request(app).post('/api/generations').send({
      model: 'mock-model-a',
      messages,
      surprise: true,
    });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION');
  });"""
new_uf = """  it('rejects unknown fields (INV-02) and bad shapes', async () => {
    const res = await request(app).post('/api/generations').send({
      conversationId: '11111111-1111-1111-1111-111111111111',
      model: 'mock-model-a',
      content: 'hi',
      surprise: true,
    });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION');
  });"""
assert s.count(old_uf) == 1
s = s.replace(old_uf, new_uf)

# 7) cancel test: posts old shape
old_cancel = """    const res = await request(slowApp).post('/api/generations').send({ model: 'mock-model-a', messages });"""
new_cancel = """    const cRes = await request(slowApp).post('/api/conversations').send({});
    const res = await request(slowApp)
      .post('/api/generations')
      .send({ conversationId: cRes.body.id, model: 'mock-model-a', content: 'Hello there' });"""
assert s.count(old_cancel) == 1
s = s.replace(old_cancel, new_cancel)

# 8) INV-05 broken-chunk test: posts old shape on local app a
old_broken = """    const a = createApp({ config, logger, provider: p, generations: m });
    const res = await request(a).post('/api/generations').send({ model: 'mock-model-a', messages });"""
new_broken = """    const a = createApp({ config, logger, provider: p, generations: m, store, userId: () => '11111111-1111-1111-1111-111111111111' });
    const cRes = await request(a).post('/api/conversations').send({});
    const res = await request(a)
      .post('/api/generations')
      .send({ conversationId: cRes.body.id, model: 'mock-model-a', content: 'Hello there' });"""
assert s.count(old_broken) == 1
s = s.replace(old_broken, new_broken)

# 9) HTTP-failure test
old_fail = """    const m = new GenerationManager({ provider: p, timeoutMs: 2000, retentionMs: 60000, maxGenerations: 10 });
    const a = createApp({ config, logger, provider: p, generations: m });
    const res = await request(a).post('/api/generations').send({ model: 'mock-model-a', messages });"""
new_fail = """    const m = new GenerationManager({ provider: p, timeoutMs: 2000, retentionMs: 60000, maxGenerations: 10 });
    const a = createApp({ config, logger, provider: p, generations: m, store, userId: () => '11111111-1111-1111-1111-111111111111' });
    const cRes = await request(a).post('/api/conversations').send({});
    const res = await request(a)
      .post('/api/generations')
      .send({ conversationId: cRes.body.id, model: 'mock-model-a', content: 'Hello there' });"""
assert s.count(old_fail) == 1
s = s.replace(old_fail, new_fail)

# 10) timeout test
old_to = """    const m = new GenerationManager({ provider: p, timeoutMs: 80, retentionMs: 60000, maxGenerations: 10 });
    const a = createApp({ config, logger, provider: p, generations: m });
    const res = await request(a).post('/api/generations').send({ model: 'mock-model-a', messages });"""
new_to = """    const m = new GenerationManager({ provider: p, timeoutMs: 80, retentionMs: 60000, maxGenerations: 10 });
    const a = createApp({ config, logger, provider: p, generations: m, store, userId: () => '11111111-1111-1111-1111-111111111111' });
    const cRes = await request(a).post('/api/conversations').send({});
    const res = await request(a)
      .post('/api/generations')
      .send({ conversationId: cRes.body.id, model: 'mock-model-a', content: 'Hello there' });"""
assert s.count(old_to) == 1
s = s.replace(old_to, new_to)

# 11) INV-06 disconnect test: slow app + start
old_inv6a = """    const m = new GenerationManager({ provider: p, timeoutMs: 2000, retentionMs: 60000, maxGenerations: 10 });
    const a = createApp({ config, logger, provider: p, generations: m });"""
new_inv6a = """    const m = new GenerationManager({ provider: p, timeoutMs: 2000, retentionMs: 60000, maxGenerations: 10 });
    const a = createApp({ config, logger, provider: p, generations: m, store, userId: () => '11111111-1111-1111-1111-111111111111' });"""
assert s.count(old_inv6a) == 1
s = s.replace(old_inv6a, new_inv6a)

old_inv6b = """      const start = await request(a).post('/api/generations').send({ model: 'mock-model-a', messages });"""
new_inv6b = """      const cRes = await request(a).post('/api/conversations').send({});
      const start = await request(a)
        .post('/api/generations')
        .send({ conversationId: cRes.body.id, model: 'mock-model-a', content: 'Hello there' });"""
assert s.count(old_inv6b) == 1
s = s.replace(old_inv6b, new_inv6b)

# 12) reconnect test
old_rec1 = """    const m = new GenerationManager({ provider: p, timeoutMs: 2000, retentionMs: 60000, maxGenerations: 10 });
    const a = createApp({ config, logger, provider: p, generations: m });"""
new_rec1 = """    const m = new GenerationManager({ provider: p, timeoutMs: 2000, retentionMs: 60000, maxGenerations: 10 });
    const a = createApp({ config, logger, provider: p, generations: m, store, userId: () => '11111111-1111-1111-1111-111111111111' });"""
assert s.count(old_rec1) == 1, s.count(old_rec1)
s = s.replace(old_rec1, new_rec1)

old_rec2 = """      const start = await request(a).post('/api/generations').send({ model: 'mock-model-a', messages });"""
new_rec2 = """      const cRes = await request(a).post('/api/conversations').send({});
      const start = await request(a)
        .post('/api/generations')
        .send({ conversationId: cRes.body.id, model: 'mock-model-a', content: 'Hello there' });"""
assert s.count(old_rec2) == 1
s = s.replace(old_rec2, new_rec2)

# 13) eviction tests use manager.create with StartOptions — keep (create still exists)
# 14) waitForTerminal(manager, id) — unchanged

open(p, 'w', encoding='utf-8', newline='').write(s)
print('patched generations.test.ts')
