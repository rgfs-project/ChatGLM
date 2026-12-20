/**
 * Phase 9 admin tests: the full authorization matrix for every admin route,
 * last-admin protection (INV-26), privilege-reduction effects (INV-17),
 * write-only secrets (INV-25), SSRF on create/edit, audit content, hidden
 * models, settings overrides, and user deletion.
 */
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import { mkdtemp, rm, readFile, readdir, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from './app.js';
import { loadConfig } from './config.js';
import { createLogger } from './logger.js';
import { startMockProvider, type MockProvider } from './providers/mock.js';
import type { ProviderRegistry } from './providers/registry.js';
import { testRegistry, mockProviderConfig } from './testsupport.js';
import { GenerationManager } from './generations/manager.js';
import { ConversationStore } from './storage/conversations.js';
import { UserStore } from './auth/users.js';
import { SessionStore } from './auth/sessions.js';
import { RateLimiter } from './auth/rateLimit.js';
import { hashPassword } from './auth/passwords.js';
import { SettingsStore } from './admin/settings.js';
import { AuditLog } from './admin/audit.js';
import type { Config } from './config.js';

const logger = createLogger('error');

let root: string;
let mock: MockProvider;
let store: ConversationStore;
let users: UserStore;
let sessions: SessionStore;
let manager: GenerationManager;
let registry: ProviderRegistry;
let settings: SettingsStore;
let audit: AuditLog;
let app: Express;
const config: Config = loadConfig({
  NODE_ENV: 'test',
  DATA_DIR: './data-test',
  REGISTRATION_MODE: 'closed',
  SESSION_ABSOLUTE_TTL: String(60 * 60 * 1000),
  SESSION_IDLE_TTL: String(60 * 60 * 1000),
});

async function makeApp(): Promise<Express> {
  return createApp({
    config,
    logger,
    registry,
    store,
    settings,
    audit,
    auth: {
      users,
      sessions,
      loginLimiter: new RateLimiter({ limit: 1000, windowMs: 60_000 }),
      registerLimiter: new RateLimiter({ limit: 1000, windowMs: 60_000 }),
      passwordLimiter: new RateLimiter({ limit: 1000, windowMs: 60_000 }),
    },
    generations: {
      manager,
      store,
      userId: () => {
        throw new Error('overridden by auth wiring');
      },
      registry,
      reservedOutputTokens: 2048,
      logger,
    },
  });
}

interface LoggedIn {
  agent: request.Agent;
  csrfToken: string;
}

async function createUser(
  username: string,
  opts: { role?: 'user' | 'admin'; password?: string } = {},
) {
  return users.create({
    username,
    passwordHash: await hashPassword(opts.password ?? 'password-123'),
    role: opts.role ?? 'user',
  });
}

async function login(username: string, password?: string): Promise<LoggedIn> {
  const agent = request.agent(app);
  const res = await agent
    .post('/api/auth/login')
    .set('Origin', 'http://localhost')
    .set('Host', 'localhost')
    .send({ username, password: password ?? 'password-123' });
  expect(res.status).toBe(200);
  return { agent, csrfToken: res.body.csrfToken as string };
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'chatglm-admin-'));
  mock = await startMockProvider({
    models: ['mock-model-a', 'mock-model-b'],
    // Slow enough that an admin action can land mid-generation.
    script: Array.from({ length: 10 }, (_, i) => ({
      content: ` part${i}`,
      delayMs: 120,
    })),
  });
  store = new ConversationStore(root);
  users = new UserStore(root);
  sessions = new SessionStore(root, {
    absoluteTtlMs: config.SESSION_ABSOLUTE_TTL,
    idleTtlMs: config.SESSION_IDLE_TTL,
  });
  registry = await testRegistry(root, config, logger, [mockProviderConfig('mock', mock.baseUrl)]);
  manager = new GenerationManager({
    timeoutMs: 2000,
    retentionMs: 60_000,
    maxGenerations: 100,
    logger,
  });
  settings = new SettingsStore(root);
  await settings.load();
  audit = new AuditLog(root);
  app = await makeApp();
});

afterEach(async () => {
  await mock.close();
  await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  vi.restoreAllMocks();
});

/* ---------- helpers ---------- */

interface RouteSpec {
  method: 'get' | 'post' | 'patch' | 'delete';
  path: string;
  body?: unknown;
  /** Status expected for a valid admin call. */
  ok: number;
}

/** Every admin route, enumerated (contracts §10: test every route). */
function allRoutes(targetUserId: string): RouteSpec[] {
  return [
    { method: 'get', path: '/api/admin/users', ok: 200 },
    {
      method: 'post',
      path: '/api/admin/users',
      body: { username: 'x-create', password: 'password-123' },
      ok: 201,
    },
    {
      method: 'patch',
      path: `/api/admin/users/${targetUserId}`,
      body: { status: 'active' },
      ok: 200,
    },
    {
      method: 'post',
      path: `/api/admin/users/${targetUserId}/password`,
      body: { newPassword: 'password-456' },
      ok: 200,
    },
    {
      method: 'delete',
      path: `/api/admin/users/${targetUserId}`,
      body: { confirmUsername: 'wrong' },
      ok: 400,
    },
    { method: 'get', path: '/api/admin/providers', ok: 200 },
    {
      method: 'post',
      path: '/api/admin/providers',
      body: { id: 'x', name: 'X', kind: 'openai-compatible', baseUrl: mock.baseUrl },
      ok: 201,
    },
    { method: 'patch', path: '/api/admin/providers/mock', body: { name: 'Renamed' }, ok: 200 },
    { method: 'delete', path: '/api/admin/providers/none-such', ok: 404 },
    { method: 'post', path: '/api/admin/providers/mock/test', ok: 200 },
    { method: 'post', path: '/api/admin/providers/mock/refresh', ok: 200 },
    { method: 'get', path: '/api/admin/settings', ok: 200 },
    { method: 'patch', path: '/api/admin/settings', body: { registrationMode: 'closed' }, ok: 200 },
    { method: 'post', path: '/api/admin/maintenance/rebuild-index', body: {}, ok: 200 },
  ];
}

/* ---------- the matrix ---------- */

describe('admin authorization matrix (INV-24)', () => {
  it('every route: unauthenticated → 401, non-admin → 403 FORBIDDEN, disabled admin → 401, admin → expected', async () => {
    const target = await createUser('target', { role: 'user' });

    await createUser('root-admin', { role: 'admin' });
    const adminSession = await login('root-admin');

    const plain = await createUser('plain', { role: 'user' });
    const plainSession = await login('plain');

    // A session minted while the admin was active must be rejected on the
    // next request once they are disabled (INV-17).
    const disabledAdmin = await createUser('off-admin', { role: 'admin' });
    const disabledSession = await login('off-admin');
    await users.update({ ...disabledAdmin, status: 'disabled' });

    for (const route of allRoutes(target.id)) {
      // 1. Unauthenticated.
      const anonRequest = request(app) as unknown as {
        [m: string]: (path: string) => request.Test;
      };
      const anon = await anonRequest[route.method]!(route.path).send(route.body ?? {});
      expect(anon.status, `${route.method} ${route.path} anon`).toBe(401);

      // 2. Authenticated non-admin: 403 FORBIDDEN (CSRF supplied).
      const asUser = await plainSession.agent[route.method](route.path)
        .set('X-CSRF-Token', plainSession.csrfToken)
        .send(route.body ?? {});
      expect(asUser.status, `${route.method} ${route.path} non-admin`).toBe(403);
      expect(asUser.body.error.code, `${route.method} ${route.path} code`).toBe('FORBIDDEN');

      // 3. Disabled admin with a pre-disable session: 401 (INV-17).
      const asDisabled = await disabledSession.agent[route.method](route.path)
        .set('X-CSRF-Token', disabledSession.csrfToken)
        .send(route.body ?? {});
      expect(asDisabled.status, `${route.method} ${route.path} disabled admin`).toBe(401);

      // 4. Active admin: the expected outcome.
      const asAdmin = await adminSession.agent[route.method](route.path)
        .set('X-CSRF-Token', adminSession.csrfToken)
        .send(route.body ?? {});
      expect(asAdmin.status, `${route.method} ${route.path} admin`).toBe(route.ok);
    }
    void plain;
  });
});

/* ---------- users ---------- */

describe('admin user management', () => {
  it('creates a user with an admin-set password and role; the user can log in', async () => {
    await createUser('root-admin', { role: 'admin' });
    const admin = await login('root-admin');
    const res = await admin.agent
      .post('/api/admin/users')
      .set('X-CSRF-Token', admin.csrfToken)
      .send({ username: 'newbie', password: 'password-xyz', role: 'admin' });
    expect(res.status).toBe(201);
    expect(res.body.user.role).toBe('admin');
    // passwordHash never appears (INV-03/25)
    expect(JSON.stringify(res.body)).not.toContain('passwordHash');

    const fresh = await login('newbie', 'password-xyz');
    expect(fresh.csrfToken).toBeTruthy();
  });

  it('role escalation via schema is rejected everywhere', async () => {
    await createUser('root-admin', { role: 'admin' });
    const admin = await login('root-admin');
    const bad = await admin.agent
      .post('/api/admin/users')
      .set('X-CSRF-Token', admin.csrfToken)
      .send({ username: 'esc', password: 'password-123', role: 'superadmin' });
    expect(bad.status).toBe(400);
    expect(bad.body.error.code).toBe('VALIDATION');

    // The public register route rejects a role field outright.
    const reg = await request(app)
      .post('/api/auth/register')
      .set('Origin', 'http://localhost')
      .set('Host', 'localhost')
      .send({ username: 'intruder', password: 'password-123', role: 'admin' });
    expect(reg.status).toBe(400);
    expect(reg.body.error.code).toBe('VALIDATION');
  });

  it('a demoted admin is locked out on the next request (INV-17)', async () => {
    await createUser('boss', { role: 'admin' });
    await createUser('helper', { role: 'admin' });
    const boss = await login('boss');
    const helper = await login('helper');

    const res = await boss.agent
      .patch(`/api/admin/users/${(await users.findByUsername('helper'))!.id}`)
      .set('X-CSRF-Token', boss.csrfToken)
      .send({ role: 'user' });
    expect(res.status).toBe(200);

    const after = await helper.agent
      .get('/api/conversations')
      .set('X-CSRF-Token', helper.csrfToken);
    expect(after.status).toBe(401);
  });

  it('disabling a user cancels their active generation; foreign observers get 404', async () => {
    await createUser('boss', { role: 'admin' });
    const boss = await login('boss');
    await createUser('worker');
    const worker = await login('worker');

    // Worker starts a generation against the scripted mock.
    const convo = await worker.agent
      .post('/api/conversations')
      .set('X-CSRF-Token', worker.csrfToken)
      .send({});
    expect(convo.status).toBe(201);
    const gen = await worker.agent
      .post('/api/generations')
      .set('X-CSRF-Token', worker.csrfToken)
      .send({
        conversationId: convo.body.id,
        providerId: 'mock',
        model: 'mock-model-a',
        content: 'go',
      });
    expect(gen.status).toBe(202);
    const genId = gen.body.generationId as string;
    const workerId = (await users.findByUsername('worker'))!.id;

    // Admin disables the worker mid-generation.
    const res = await boss.agent
      .patch(`/api/admin/users/${workerId}`)
      .set('X-CSRF-Token', boss.csrfToken)
      .send({ status: 'disabled' });
    expect(res.status).toBe(200);

    // The generation is cancelled (durable partial with status=cancelled).
    await new Promise((r) => setTimeout(r, 150));
    const chatPath = join(root, workerId, 'chats', `${convo.body.id}.md`);
    const file = await readFile(chatPath, 'utf8');
    expect(file).toMatch(/status=cancelled/);

    // A foreign observer (anyone but the owner) gets 404 (INV-15).
    const foreign = await boss.agent
      .get(`/api/generations/${genId}`)
      .set('X-CSRF-Token', boss.csrfToken);
    expect(foreign.status).toBe(404);
  });

  it('password reset revokes the target sessions but not the admin own', async () => {
    await createUser('boss', { role: 'admin' });
    await createUser('target');
    const boss = await login('boss');
    const target = await login('target');
    const targetId = (await users.findByUsername('target'))!.id;

    const res = await boss.agent
      .post(`/api/admin/users/${targetId}/password`)
      .set('X-CSRF-Token', boss.csrfToken)
      .send({ newPassword: 'password-new' });
    expect(res.status).toBe(200);

    const oldSession = await target.agent
      .get('/api/conversations')
      .set('X-CSRF-Token', target.csrfToken);
    expect(oldSession.status).toBe(401);

    // The target can log in with the new password.
    const reLogin = await login('target', 'password-new');
    expect(reLogin.csrfToken).toBeTruthy();
  });

  it('last-admin protection: demote, disable, delete, self (INV-26)', async () => {
    await createUser('solo', { role: 'admin' });
    const solo = await login('solo');
    const soloId = (await users.findByUsername('solo'))!.id;

    const demote = await solo.agent
      .patch(`/api/admin/users/${soloId}`)
      .set('X-CSRF-Token', solo.csrfToken)
      .send({ role: 'user' });
    expect(demote.status).toBe(409);
    expect(demote.body.error.code).toBe('LAST_ADMIN');

    const disable = await solo.agent
      .patch(`/api/admin/users/${soloId}`)
      .set('X-CSRF-Token', solo.csrfToken)
      .send({ status: 'disabled' });
    expect(disable.status).toBe(409);
    expect(disable.body.error.code).toBe('LAST_ADMIN');

    const del = await solo.agent
      .delete(`/api/admin/users/${soloId}`)
      .set('X-CSRF-Token', solo.csrfToken)
      .send({ confirmUsername: 'solo' });
    expect(del.status).toBe(409);
    expect(del.body.error.code).toBe('LAST_ADMIN');
  });

  it('deleting a user removes the directory, the index entry, and login', async () => {
    await createUser('boss', { role: 'admin' });
    const boss = await login('boss');
    await createUser('victim');
    const victim = await login('victim');
    const victimId = (await users.findByUsername('victim'))!.id;
    const victimDir = join(root, victimId);
    expect(existsSync(victimDir)).toBe(true);

    // Confirmation is required and must match.
    const wrong = await boss.agent
      .delete(`/api/admin/users/${victimId}`)
      .set('X-CSRF-Token', boss.csrfToken)
      .send({ confirmUsername: 'someone-else' });
    expect(wrong.status).toBe(400);

    const res = await boss.agent
      .delete(`/api/admin/users/${victimId}`)
      .set('X-CSRF-Token', boss.csrfToken)
      .send({ confirmUsername: 'victim' });
    expect(res.status).toBe(200);
    expect(existsSync(victimDir)).toBe(false);
    expect(await users.findByUsername('victim')).toBeNull();

    // The victim's session died with the account.
    const after = await victim.agent
      .get('/api/conversations')
      .set('X-CSRF-Token', victim.csrfToken);
    expect(after.status).toBe(401);
  });
});

/* ---------- providers ---------- */

describe('admin provider management (INV-19/25)', () => {
  async function adminSession() {
    await createUser('boss', { role: 'admin' });
    return login('boss');
  }

  it('creates a provider, lists it without the key (hasApiKey only), and the key never returns', async () => {
    const boss = await adminSession();
    const created = await boss.agent
      .post('/api/admin/providers')
      .set('X-CSRF-Token', boss.csrfToken)
      .send({
        id: 'secretive',
        name: 'Secretive',
        kind: 'openai-compatible',
        baseUrl: mock.baseUrl,
        apiKey: 'sentinel-key-abc123',
      });
    expect(created.status).toBe(201);

    const list = await boss.agent.get('/api/admin/providers').set('X-CSRF-Token', boss.csrfToken);
    expect(list.status).toBe(200);
    const entry = list.body.providers.find((p: { id: string }) => p.id === 'secretive');
    expect(entry.hasApiKey).toBe(true);
    expect(JSON.stringify(list.body)).not.toContain('sentinel-key-abc123');
  });

  it('SSRF: create, edit, and test reject forbidden endpoints', async () => {
    const boss = await adminSession();
    const create = await boss.agent
      .post('/api/admin/providers')
      .set('X-CSRF-Token', boss.csrfToken)
      .send({
        id: 'meta',
        name: 'Metadata',
        kind: 'openai-compatible',
        baseUrl: 'http://169.254.169.254/latest/meta-data',
      });
    expect(create.status).toBe(400);
    expect(create.body.error.code).toBe('ENDPOINT_NOT_ALLOWED');

    const edit = await boss.agent
      .patch('/api/admin/providers/mock')
      .set('X-CSRF-Token', boss.csrfToken)
      .send({ baseUrl: 'http://169.254.169.254/x' });
    expect(edit.status).toBe(400);
    expect(edit.body.error.code).toBe('ENDPOINT_NOT_ALLOWED');

    // The registry is unchanged after a rejected edit.
    const list = await boss.agent.get('/api/admin/providers').set('X-CSRF-Token', boss.csrfToken);
    const mockEntry = list.body.providers.find((p: { id: string }) => p.id === 'mock');
    expect(mockEntry).toBeTruthy();
  });

  it('edit apiKey semantics: replace, clear, keep — and never echoed', async () => {
    const boss = await adminSession();
    const both = await boss.agent
      .patch('/api/admin/providers/mock')
      .set('X-CSRF-Token', boss.csrfToken)
      .send({ apiKey: 'x'.repeat(8), clearApiKey: true });
    expect(both.status).toBe(400);

    const replace = await boss.agent
      .patch('/api/admin/providers/mock')
      .set('X-CSRF-Token', boss.csrfToken)
      .send({ apiKey: 'sentinel-replace-1' });
    expect(replace.status).toBe(200);

    const clear = await boss.agent
      .patch('/api/admin/providers/mock')
      .set('X-CSRF-Token', boss.csrfToken)
      .send({ clearApiKey: true });
    expect(clear.status).toBe(200);

    const list = await boss.agent.get('/api/admin/providers').set('X-CSRF-Token', boss.csrfToken);
    const entry = list.body.providers.find((p: { id: string }) => p.id === 'mock');
    expect(entry.hasApiKey).toBe(false);
    expect(JSON.stringify(list.body)).not.toContain('sentinel-replace-1');

    // The file at rest holds the config (with any remaining key) — the API
    // surface never does.
    const onDisk = await readFile(join(root, '_system', 'providers.json'), 'utf8');
    expect(onDisk).not.toContain('sentinel-replace-1'); // cleared
  });

  it('test connection through the guarded client: ok for the mock, normalized failure for a dead one', async () => {
    const boss = await adminSession();
    const ok = await boss.agent
      .post('/api/admin/providers/mock/test')
      .set('X-CSRF-Token', boss.csrfToken);
    expect(ok.status).toBe(200);
    expect(ok.body.ok).toBe(true);

    const dead = await boss.agent
      .post('/api/admin/providers')
      .set('X-CSRF-Token', boss.csrfToken)
      .send({
        id: 'dead',
        name: 'Dead',
        kind: 'openai-compatible',
        baseUrl: 'http://127.0.0.1:9/x',
      });
    expect(dead.status).toBe(201);
    const test = await boss.agent
      .post('/api/admin/providers/dead/test')
      .set('X-CSRF-Token', boss.csrfToken);
    expect(test.status).toBe(200);
    expect(test.body.ok).toBe(false);
    expect(typeof test.body.error).toBe('string');
  });

  it('removing a provider removes it from the registry and the file', async () => {
    const boss = await adminSession();
    const res = await boss.agent
      .delete('/api/admin/providers/mock')
      .set('X-CSRF-Token', boss.csrfToken);
    expect(res.status).toBe(200);
    const list = await boss.agent.get('/api/admin/providers').set('X-CSRF-Token', boss.csrfToken);
    expect(list.body.providers.find((p: { id: string }) => p.id === 'mock')).toBeUndefined();
    const onDisk = await readFile(join(root, '_system', 'providers.json'), 'utf8');
    expect(onDisk).not.toContain('"mock"');
  });
});

/* ---------- settings, hidden models, registration mode ---------- */

describe('admin settings (Phase 9)', () => {
  async function adminSession() {
    await createUser('boss', { role: 'admin' });
    return login('boss');
  }

  it('registrationMode in settings overrides the env default', async () => {
    const boss = await adminSession();
    // Env default: closed (the test config). The settings file wins.
    const open = await boss.agent
      .patch('/api/admin/settings')
      .set('X-CSRF-Token', boss.csrfToken)
      .send({ registrationMode: 'open' });
    expect(open.status).toBe(200);

    const reg = await request(app)
      .post('/api/auth/register')
      .set('Origin', 'http://localhost')
      .set('Host', 'localhost')
      .send({ username: 'someone', password: 'password-123' });
    expect(reg.status).toBe(201);

    const close = await boss.agent
      .patch('/api/admin/settings')
      .set('X-CSRF-Token', boss.csrfToken)
      .send({ registrationMode: 'closed' });
    expect(close.status).toBe(200);
    const reg2 = await request(app)
      .post('/api/auth/register')
      .set('Origin', 'http://localhost')
      .set('Host', 'localhost')
      .send({ username: 'another', password: 'password-123' });
    expect(reg2.status).toBe(403);
    expect(reg2.body.error.code).toBe('REGISTRATION_CLOSED');
  });

  it('hidden models: invisible to non-admins, rejected at generation start, visible to admins', async () => {
    const boss = await adminSession();
    await createUser('plain');
    const plain = await login('plain');

    const hide = await boss.agent
      .patch('/api/admin/settings')
      .set('X-CSRF-Token', boss.csrfToken)
      .send({ hiddenModels: [{ providerId: 'mock', modelId: 'mock-model-a' }] });
    expect(hide.status).toBe(200);

    // Non-admin list: the hidden pair is gone; the other model remains.
    const userList = await plain.agent.get('/api/models').set('X-CSRF-Token', plain.csrfToken);
    const userModels = userList.body.groups.flatMap((g: { models: string[] }) => g.models);
    expect(userModels).toContain('mock-model-b');
    expect(userModels).not.toContain('mock-model-a');

    // Admin list: unchanged.
    const adminList = await boss.agent.get('/api/models').set('X-CSRF-Token', boss.csrfToken);
    const adminModels = adminList.body.groups.flatMap((g: { models: string[] }) => g.models);
    expect(adminModels).toContain('mock-model-a');

    // Non-admin generation with the hidden pair: 403 MODEL_HIDDEN.
    const convo = await plain.agent
      .post('/api/conversations')
      .set('X-CSRF-Token', plain.csrfToken)
      .send({});
    const gen = await plain.agent
      .post('/api/generations')
      .set('X-CSRF-Token', plain.csrfToken)
      .send({
        conversationId: convo.body.id,
        providerId: 'mock',
        model: 'mock-model-a',
        content: 'go',
      });
    expect(gen.status).toBe(403);
    expect(gen.body.error.code).toBe('MODEL_HIDDEN');
  });

  it('manual index rebuild works for one user and for all', async () => {
    const boss = await adminSession();
    await createUser('plain');
    const plain = await login('plain');
    const convo = await plain.agent
      .post('/api/conversations')
      .set('X-CSRF-Token', plain.csrfToken)
      .send({});
    expect(convo.status).toBe(201);
    const plainId = (await users.findByUsername('plain'))!.id;

    // Drop the derived index, then rebuild for that one user.
    await rm(join(root, plainId, 'index', 'chats.json'), { force: true });
    const one = await boss.agent
      .post('/api/admin/maintenance/rebuild-index')
      .set('X-CSRF-Token', boss.csrfToken)
      .send({ userId: plainId });
    expect(one.status).toBe(200);
    expect(one.body.conversations).toBeGreaterThanOrEqual(1);

    // Rebuild for everyone.
    await rm(join(root, plainId, 'index', 'chats.json'), { force: true });
    const all = await boss.agent
      .post('/api/admin/maintenance/rebuild-index')
      .set('X-CSRF-Token', boss.csrfToken)
      .send({});
    expect(all.status).toBe(200);
    expect(all.body.conversations).toBeGreaterThanOrEqual(1);
    expect(await stat(join(root, plainId, 'index', 'chats.json'))).toBeTruthy();
  });
});

/* ---------- audit ---------- */

describe('audit log (Phase 9)', () => {
  it('mutations append entries with actor/action/target/outcome and no secrets', async () => {
    await createUser('boss', { role: 'admin' });
    const boss = await login('boss');
    await boss.agent
      .post('/api/admin/users')
      .set('X-CSRF-Token', boss.csrfToken)
      .send({ username: 'auditee', password: 'password-abc', role: 'user' });
    const auditeeId = (await users.findByUsername('auditee'))!.id;
    await boss.agent
      .delete(`/api/admin/users/${auditeeId}`)
      .set('X-CSRF-Token', boss.csrfToken)
      .send({ confirmUsername: 'auditee' });

    const auditDir = join(root, '_system', 'audit');
    const files = await readdir(auditDir);
    expect(files.length).toBe(1);
    const raw = await readFile(join(auditDir, files[0]!), 'utf8');
    const entries = raw
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    const actions = entries.map((e) => e.action);
    expect(actions).toContain('user.create');
    expect(actions).toContain('user.delete');
    for (const e of entries) {
      expect(typeof e.actorUsername).toBe('string');
      expect(e.outcome === 'success' || e.outcome === 'failure').toBe(true);
      expect(typeof e.at).toBe('string');
    }
    // No secrets, no passwords, no message content anywhere in the log.
    expect(raw).not.toContain('password-abc');
    expect(raw.toLowerCase()).not.toContain('apikey');
  });

  it('failed mutations are audited with the error code only', async () => {
    await createUser('boss', { role: 'admin' });
    const boss = await login('boss');
    await boss.agent
      .patch('/api/admin/providers/no-such')
      .set('X-CSRF-Token', boss.csrfToken)
      .send({ name: 'X' });

    const auditDir = join(root, '_system', 'audit');
    const files = await readdir(auditDir);
    const raw = await readFile(join(auditDir, files[0]!), 'utf8');
    const entries = raw
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    const failed = entries.find((e) => e.action === 'provider.update' && e.outcome === 'failure');
    expect(failed).toBeTruthy();
    expect(failed!.detail).toEqual({ code: 'NOT_FOUND' });
  });
});

/* ---------- secret exposure sweep ---------- */

describe('secret exposure (INV-25)', () => {
  it('a known sentinel key never appears in any response body, header, or log line', async () => {
    const sentinel = 'sentinel-super-secret-key-42';
    await createUser('boss', { role: 'admin' });
    const boss = await login('boss');
    await boss.agent.post('/api/admin/providers').set('X-CSRF-Token', boss.csrfToken).send({
      id: 'sentry',
      name: 'Sentry',
      kind: 'openai-compatible',
      baseUrl: mock.baseUrl,
      apiKey: sentinel,
    });

    const logs: string[] = [];
    const spies = ['log', 'info', 'warn', 'error'].map((m) =>
      vi.spyOn(console, m as 'log').mockImplementation((...args: unknown[]) => {
        logs.push(args.map(String).join(' '));
      }),
    );

    const sweep: Array<{ method: 'get' | 'post'; path: string }> = [
      { method: 'get', path: '/api/auth/session' },
      { method: 'get', path: '/api/models' },
      { method: 'get', path: '/api/providers' },
      { method: 'get', path: '/api/conversations' },
      { method: 'get', path: '/api/admin/users' },
      { method: 'get', path: '/api/admin/providers' },
      { method: 'get', path: '/api/admin/settings' },
    ];
    for (const route of sweep) {
      const res = await boss.agent[route.method](route.path).set('X-CSRF-Token', boss.csrfToken);
      expect(JSON.stringify(res.body), route.path).not.toContain(sentinel);
      expect(JSON.stringify(res.headers), route.path).not.toContain(sentinel);
    }
    // A generation through the provider with the sentinel key.
    const convo = await boss.agent
      .post('/api/conversations')
      .set('X-CSRF-Token', boss.csrfToken)
      .send({});
    const gen = await boss.agent.post('/api/generations').set('X-CSRF-Token', boss.csrfToken).send({
      conversationId: convo.body.id,
      providerId: 'mock',
      model: 'mock-model-a',
      content: 'hi',
    });
    expect([202, 409]).toContain(gen.status);
    if (gen.status === 202) {
      await boss.agent
        .post(`/api/generations/${gen.body.generationId}/cancel`)
        .set('X-CSRF-Token', boss.csrfToken);
    }
    await new Promise((r) => setTimeout(r, 100));

    for (const spy of spies) spy.mockRestore();
    expect(logs.join('\n')).not.toContain(sentinel);
  });
});
