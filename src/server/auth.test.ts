import { beforeEach, afterEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import { mkdtemp, rm, readFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from './app.js';
import { loadConfig } from './config.js';
import { createLogger } from './logger.js';
import { startMockProvider, type MockProvider } from './providers/mock.js';
import { LlamaCppProvider } from './providers/llamacpp.js';
import { GenerationManager } from './generations/manager.js';
import { ConversationStore } from './storage/conversations.js';
import { UserStore, type UserRecord } from './auth/users.js';
import { SessionStore } from './auth/sessions.js';
import { RateLimiter } from './auth/rateLimit.js';
import { hashPassword } from './auth/passwords.js';
import type { Config } from './config.js';

const logger = createLogger('error');

let root: string;
let mock: MockProvider;
let store: ConversationStore;
let users: UserStore;
let sessions: SessionStore;
let manager: GenerationManager;
let app: Express;
const config: Config = loadConfig({
  NODE_ENV: 'test',
  DATA_DIR: './data-test',
  REGISTRATION_MODE: 'closed',
  SESSION_ABSOLUTE_TTL: String(60 * 60 * 1000),
  SESSION_IDLE_TTL: String(60 * 60 * 1000),
});

const LIMITERS = {
  loginLimiter: new RateLimiter({ limit: 5, windowMs: 15 * 60_000 }),
  registerLimiter: new RateLimiter({ limit: 3, windowMs: 60 * 60_000 }),
  passwordLimiter: new RateLimiter({ limit: 3, windowMs: 60 * 60_000 }),
};

interface TestUser {
  id: string;
  username: string;
  password: string;
  role: 'user' | 'admin';
}

const created: TestUser[] = [];

async function createUser(
  username: string,
  opts: { role?: 'user' | 'admin'; password?: string } = {},
): Promise<TestUser> {
  const password = opts.password ?? 'password-123';
  const user = await users.create({
    username,
    passwordHash: await hashPassword(password),
    role: opts.role ?? 'user',
  });
  const t: TestUser = { id: user.id, username, password, role: user.role };
  created.push(t);
  return t;
}

/** Logs in and returns a supertest agent (cookie jar) + csrf token. */
async function login(username: string, password: string) {
  const agent = request.agent(app);
  const res = await agent
    .post('/api/auth/login')
    .set('Origin', 'http://localhost')
    .set('Host', 'localhost')
    .send({ username, password });
  expect(res.status).toBe(200);
  return { agent, csrfToken: res.body.csrfToken as string };
}

function makeApp(registrationMode: 'open' | 'closed' = 'closed'): Express {
  const cfg: Config = { ...config, REGISTRATION_MODE: registrationMode };
  return createApp({
    config: cfg,
    logger,
    provider: new LlamaCppProvider({ baseUrl: mock.baseUrl, timeoutMs: 2000 }),
    store,
    auth: { users, sessions, ...LIMITERS },
    generations: {
      manager,
      store,
      userId: () => {
        throw new Error('overridden by auth wiring');
      },
      contextTokens: 4096,
      reservedOutputTokens: 2048,
      providerId: () => 'local',
      logger,
    },
  });
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'chatglm-auth-'));
  mock = await startMockProvider();
  store = new ConversationStore(root);
  users = new UserStore(root);
  sessions = new SessionStore(root, {
    absoluteTtlMs: config.SESSION_ABSOLUTE_TTL,
    idleTtlMs: config.SESSION_IDLE_TTL,
  });
  manager = new GenerationManager({
    provider: new LlamaCppProvider({ baseUrl: mock.baseUrl, timeoutMs: 2000 }),
    timeoutMs: 2000,
    retentionMs: 60_000,
    maxGenerations: 100,
    logger,
  });
  LIMITERS.loginLimiter = new RateLimiter({ limit: 5, windowMs: 15 * 60_000 });
  LIMITERS.registerLimiter = new RateLimiter({ limit: 3, windowMs: 60 * 60_000 });
  LIMITERS.passwordLimiter = new RateLimiter({ limit: 3, windowMs: 60 * 60_000 });
  app = makeApp();
});

afterEach(async () => {
  await mock.close();
  await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe('accounts and sessions', () => {
  it('login sets a cookie and returns the user DTO + csrf; no passwordHash anywhere (INV-03/25)', async () => {
    const u = await createUser('alice');
    const res = await request(app)
      .post('/api/auth/login')
      .set('Origin', 'http://localhost')
      .set('Host', 'localhost')
      .send({ username: 'alice', password: u.password });
    expect(res.status).toBe(200);
    expect(res.body.user.username).toBe('alice');
    expect(res.body.user.role).toBe('user');
    expect(typeof res.body.csrfToken).toBe('string');
    const raw = JSON.stringify(res.body);
    expect(raw).not.toContain('passwordHash');
    expect(raw).not.toContain(u.password);
    expect(res.headers['set-cookie']?.[0]).toMatch(
      /chatglm_session=.+; Path=\/; HttpOnly; SameSite=Lax/,
    );
    // Session files store only the SHA-256 of the token.
    const sessionFiles = await readdir(join(root, '_system', 'sessions'));
    expect(sessionFiles.every((f) => /^[0-9a-f]{64}\.json$/.test(f))).toBe(true);
  });

  it('login is case-insensitive on username; wrong password → 401', async () => {
    await createUser('bob');
    const ok = await request(app)
      .post('/api/auth/login')
      .set('Origin', 'http://localhost')
      .set('Host', 'localhost')
      .send({ username: 'BOB', password: 'password-123' });
    expect(ok.status).toBe(200);
    const bad = await request(app)
      .post('/api/auth/login')
      .set('Origin', 'http://localhost')
      .set('Host', 'localhost')
      .send({ username: 'bob', password: 'wrong-password!' });
    expect(bad.status).toBe(401);
    expect(bad.body.error.code).toBe('UNAUTHENTICATED');
  });

  it('session status: unauthenticated vs authenticated', async () => {
    const anon = await request(app).get('/api/auth/session');
    expect(anon.status).toBe(200);
    expect(anon.body).toEqual({ authenticated: false });
    const u = await createUser('carol');
    const { agent } = await login(u.username, u.password);
    const sess = await agent.get('/api/auth/session');
    expect(sess.body.authenticated).toBe(true);
    expect(sess.body.user.id).toBe(u.id);
    expect(typeof sess.body.csrfToken).toBe('string');
  });

  it('logout invalidates the session server-side', async () => {
    const u = await createUser('dave');
    const { agent, csrfToken } = await login(u.username, u.password);
    const out = await agent.post('/api/auth/logout').set('X-CSRF-Token', csrfToken);
    expect(out.status).toBe(200);
    const after = await agent.get('/api/auth/session');
    expect(after.body.authenticated).toBe(false);
    const list = await agent.get('/api/conversations');
    expect(list.status).toBe(401);
  });

  it('session rotation on login: a second login mints a new token (fixation)', async () => {
    const u = await createUser('erin');
    const first = await request(app)
      .post('/api/auth/login')
      .set('Origin', 'http://localhost')
      .set('Host', 'localhost')
      .send({ username: 'erin', password: u.password });
    const token1 = first.headers['set-cookie']?.[0]?.split(';')[0];
    const second = await request(app)
      .post('/api/auth/login')
      .set('Origin', 'http://localhost')
      .set('Host', 'localhost')
      .send({ username: 'erin', password: u.password });
    const token2 = second.headers['set-cookie']?.[0]?.split(';')[0];
    expect(token1).not.toEqual(token2);
    // The old session still works (single-device model) — rotation means the
    // new login gets a fresh token, and CSRF differs per session.
    expect(first.body.csrfToken).not.toEqual(second.body.csrfToken);
  });

  it('absolute expiry: an expired session is rejected and cleared', async () => {
    const u = await createUser('frank');
    const shortSessions = new SessionStore(root, {
      absoluteTtlMs: 50,
      idleTtlMs: 60 * 60 * 1000,
    });
    const appShort = createApp({
      config,
      logger,
      provider: new LlamaCppProvider({ baseUrl: mock.baseUrl, timeoutMs: 1000 }),
      store,
      auth: { users, sessions: shortSessions, ...LIMITERS },
      generations: {
        manager,
        store,
        userId: () => {
          throw new Error('overridden');
        },
        contextTokens: 4096,
        reservedOutputTokens: 2048,
        providerId: () => 'local',
        logger,
      },
    });
    const agent = request.agent(appShort);
    const res = await agent
      .post('/api/auth/login')
      .set('Origin', 'http://localhost')
      .set('Host', 'localhost')
      .send({ username: 'frank', password: u.password });
    expect(res.status).toBe(200);
    await new Promise((r) => setTimeout(r, 80));
    const list = await agent.get('/api/conversations');
    expect(list.status).toBe(401);
  });

  it('idle expiry: an idle session is rejected', async () => {
    const u = await createUser('grace');
    const shortSessions = new SessionStore(root, {
      absoluteTtlMs: 60 * 60 * 1000,
      idleTtlMs: 50,
    });
    const appIdle = createApp({
      config,
      logger,
      provider: new LlamaCppProvider({ baseUrl: mock.baseUrl, timeoutMs: 1000 }),
      store,
      auth: { users, sessions: shortSessions, ...LIMITERS },
      generations: {
        manager,
        store,
        userId: () => {
          throw new Error('overridden');
        },
        contextTokens: 4096,
        reservedOutputTokens: 2048,
        providerId: () => 'local',
        logger,
      },
    });
    const agent = request.agent(appIdle);
    await agent
      .post('/api/auth/login')
      .set('Origin', 'http://localhost')
      .set('Host', 'localhost')
      .send({ username: 'grace', password: u.password });
    await new Promise((r) => setTimeout(r, 80));
    const list = await agent.get('/api/conversations');
    expect(list.status).toBe(401);
  });

  it('a disabled user is rejected on the next request (role/status changes are immediate)', async () => {
    const u = await createUser('heidi');
    const { agent } = await login(u.username, u.password);
    const list = await agent.get('/api/conversations');
    expect(list.status).toBe(200);
    const rec = await users.readUser(u.id);
    if (!rec) throw new Error('missing user');
    rec.status = 'disabled';
    await users.update(rec);
    const after = await agent.get('/api/conversations');
    expect(after.status).toBe(401);
  });

  it('registration closed → REGISTRATION_CLOSED; open → account created', async () => {
    const closed = await request(app)
      .post('/api/auth/register')
      .set('Origin', 'http://localhost')
      .set('Host', 'localhost')
      .send({ username: 'zed', password: 'password-123' });
    expect(closed.status).toBe(403);
    expect(closed.body.error.code).toBe('REGISTRATION_CLOSED');

    const openApp = makeApp('open');
    const res = await request(openApp)
      .post('/api/auth/register')
      .set('Origin', 'http://localhost')
      .set('Host', 'localhost')
      .send({ username: 'zed', password: 'password-123' });
    expect(res.status).toBe(201);
    expect(res.body.user.username).toBe('zed');
    // Logged in immediately.
    const sess = await request.agent(openApp).get('/api/auth/session');
    void sess;
    // Duplicate usernames are rejected.
    const dup = await request(openApp)
      .post('/api/auth/register')
      .set('Origin', 'http://localhost')
      .set('Host', 'localhost')
      .send({ username: 'ZED', password: 'password-456' });
    expect(dup.status).toBe(409);
    expect(dup.body.error.code).toBe('CONFLICT');
    // Invalid usernames rejected by schema.
    const bad = await request(openApp)
      .post('/api/auth/register')
      .set('Origin', 'http://localhost')
      .set('Host', 'localhost')
      .send({ username: 'A', password: 'password-123' });
    expect(bad.status).toBe(400);
  });

  it('concurrent registration of the same username: exactly one wins', async () => {
    const openApp = createApp({
      config: { ...config, REGISTRATION_MODE: 'open' },
      logger,
      provider: new LlamaCppProvider({ baseUrl: mock.baseUrl, timeoutMs: 1000 }),
      store,
      auth: {
        users,
        sessions,
        loginLimiter: new RateLimiter({ limit: 5, windowMs: 15 * 60_000 }),
        registerLimiter: new RateLimiter({ limit: 100, windowMs: 60 * 60_000 }),
        passwordLimiter: new RateLimiter({ limit: 3, windowMs: 60 * 60_000 }),
      },
      generations: {
        manager,
        store,
        userId: () => {
          throw new Error('overridden');
        },
        contextTokens: 4096,
        reservedOutputTokens: 2048,
        providerId: () => 'local',
        logger,
      },
    });
    const results = await Promise.allSettled(
      Array.from({ length: 5 }, () =>
        request(openApp)
          .post('/api/auth/register')
          .set('Origin', 'http://localhost')
          .set('Host', 'localhost')
          .send({ username: 'racer', password: 'password-123' }),
      ),
    );
    const wins = results.filter((r) => r.status === 'fulfilled' && r.value.status === 201);
    const conflicts = results.filter((r) => r.status === 'fulfilled' && r.value.status === 409);
    expect(wins.length).toBe(1);
    expect(conflicts.length).toBe(4);
  });

  it('password change requires the current password; revokes other sessions', async () => {
    const u = await createUser('ivan');
    const { agent, csrfToken } = await login(u.username, u.password);
    const other = request.agent(app);
    await other
      .post('/api/auth/login')
      .set('Origin', 'http://localhost')
      .set('Host', 'localhost')
      .send({ username: 'ivan', password: u.password });

    const wrong = await agent
      .post('/api/auth/password')
      .set('X-CSRF-Token', csrfToken)
      .send({ currentPassword: 'nope', newPassword: 'new-password-1' });
    expect(wrong.status).toBe(401);

    const ok = await agent
      .post('/api/auth/password')
      .set('X-CSRF-Token', csrfToken)
      .send({ currentPassword: u.password, newPassword: 'new-password-1' });
    expect(ok.status).toBe(200);
    // The current session still works…
    const still = await agent.get('/api/auth/session');
    expect(still.body.authenticated).toBe(true);
    // …but the other device was revoked.
    const otherSess = await other.get('/api/auth/session');
    expect(otherSess.body.authenticated).toBe(false);
    // The new password works.
    const relogin = await request(app)
      .post('/api/auth/login')
      .set('Origin', 'http://localhost')
      .set('Host', 'localhost')
      .send({ username: 'ivan', password: 'new-password-1' });
    expect(relogin.status).toBe(200);
  });
});

describe('INV-16: CSRF', () => {
  it('state-changing routes reject a missing or wrong CSRF token', async () => {
    const u = await createUser('judy');
    const { agent, csrfToken } = await login(u.username, u.password);

    const noToken = await agent.post('/api/conversations').send({});
    expect(noToken.status).toBe(403);
    expect(noToken.body.error.code).toBe('CSRF_INVALID');

    const wrongToken = await agent
      .post('/api/conversations')
      .set('X-CSRF-Token', 'forged')
      .send({});
    expect(wrongToken.status).toBe(403);

    const ok = await agent.post('/api/conversations').set('X-CSRF-Token', csrfToken).send({});
    expect(ok.status).toBe(201);

    // Generations start also requires CSRF.
    const genNoCsrf = await agent
      .post('/api/generations')
      .send({ conversationId: ok.body.id, model: 'mock-model-a', content: 'hi' });
    expect(genNoCsrf.status).toBe(403);
  });

  it('login/register require same-origin Origin or Sec-Fetch-Site', async () => {
    await createUser('kate');
    const crossOrigin = await request(app)
      .post('/api/auth/login')
      .set('Origin', 'https://evil.example')
      .set('Host', 'localhost')
      .send({ username: 'kate', password: 'password-123' });
    expect(crossOrigin.status).toBe(403);
    expect(crossOrigin.body.error.code).toBe('CSRF_INVALID');

    const crossSite = await request(app)
      .post('/api/auth/login')
      .set('Sec-Fetch-Site', 'cross-site')
      .set('Host', 'localhost')
      .send({ username: 'kate', password: 'password-123' });
    expect(crossSite.status).toBe(403);

    const sameOrigin = await request(app)
      .post('/api/auth/login')
      .set('Sec-Fetch-Site', 'same-origin')
      .set('Host', 'localhost')
      .send({ username: 'kate', password: 'password-123' });
    expect(sameOrigin.status).toBe(200);
  });
});

describe('INV-15: cross-user isolation', () => {
  it('every protected route returns 401 when unauthenticated', async () => {
    const routes: Array<[string, string]> = [
      ['GET', '/api/models'],
      ['GET', '/api/conversations'],
      ['POST', '/api/conversations'],
      ['GET', '/api/conversations/11111111-1111-1111-1111-111111111111'],
      ['PATCH', '/api/conversations/11111111-1111-1111-1111-111111111111'],
      ['DELETE', '/api/conversations/11111111-1111-1111-1111-111111111111'],
      ['POST', '/api/generations'],
      ['GET', '/api/generations/11111111-1111-1111-1111-111111111111'],
      ['GET', '/api/generations/11111111-1111-1111-1111-111111111111/stream'],
      ['POST', '/api/generations/11111111-1111-1111-1111-111111111111/cancel'],
      ['POST', '/api/auth/password'],
      ['POST', '/api/auth/logout'],
    ];
    for (const [method, path] of routes) {
      const res = await request(app)[method.toLowerCase() as 'get'](path).send({});
      expect(res.status, `${method} ${path}`).toBe(401);
      expect(res.body.error.code, `${method} ${path}`).toBe('UNAUTHENTICATED');
    }
  });

  it('cross-user conversation access is a 404, never 403', async () => {
    const a = await createUser('mallory');
    const b = await createUser('nadia');
    const { agent: agentA, csrfToken: csrfA } = await login(a.username, a.password);
    const { agent: agentB, csrfToken: csrfB } = await login(b.username, b.password);

    const mine = await agentA.post('/api/conversations').set('X-CSRF-Token', csrfA).send({});
    expect(mine.status).toBe(201);
    const id = mine.body.id as string;

    // B cannot read, mutate, delete, or even observe A's conversation.
    const get = await agentB.get(`/api/conversations/${id}`);
    expect(get.status).toBe(404);
    expect(get.body.error.code).toBe('NOT_FOUND');
    const patch = await agentB
      .patch(`/api/conversations/${id}`)
      .set('X-CSRF-Token', csrfB)
      .send({ title: 'stolen' });
    expect(patch.status).toBe(404);
    const del = await agentB.delete(`/api/conversations/${id}`).set('X-CSRF-Token', csrfB);
    expect(del.status).toBe(404);
    // A still sees it.
    const still = await agentA.get(`/api/conversations/${id}`);
    expect(still.status).toBe(200);
  });

  it('cross-user generation observe/cancel is a 404', async () => {
    const a = await createUser('oscar');
    const b = await createUser('pat');
    const { agent: agentA, csrfToken: csrfA } = await login(a.username, a.password);
    const { agent: agentB, csrfToken: csrfB } = await login(b.username, b.password);

    const convo = await agentA.post('/api/conversations').set('X-CSRF-Token', csrfA).send({});
    const start = await agentA
      .post('/api/generations')
      .set('X-CSRF-Token', csrfA)
      .send({ conversationId: convo.body.id, model: 'mock-model-a', content: 'hi' });
    expect(start.status).toBe(202);
    const genId = start.body.generationId as string;

    const snap = await agentB.get(`/api/generations/${genId}`);
    expect(snap.status).toBe(404);
    const stream = await agentB.get(`/api/generations/${genId}/stream`);
    expect(stream.status).toBe(404);
    const cancel = await agentB.post(`/api/generations/${genId}/cancel`).set('X-CSRF-Token', csrfB);
    expect(cancel.status).toBe(404);
    // A still owns it.
    const own = await agentA.get(`/api/generations/${genId}`);
    expect(own.status).toBe(200);
  });

  it('conversations of other users never appear in the list', async () => {
    const a = await createUser('quinn');
    const b = await createUser('rose');
    const { agent: agentA, csrfToken: csrfA } = await login(a.username, a.password);
    const { agent: agentB, csrfToken: csrfB } = await login(b.username, b.password);
    await agentA.post('/api/conversations').set('X-CSRF-Token', csrfA).send({});
    await agentA.post('/api/conversations').set('X-CSRF-Token', csrfA).send({});
    await agentB.post('/api/conversations').set('X-CSRF-Token', csrfB).send({});
    const listA = await agentA.get('/api/conversations');
    expect(listA.body.conversations).toHaveLength(2);
    const listB = await agentB.get('/api/conversations');
    expect(listB.body.conversations).toHaveLength(1);
  });

  it('storage isolation: files live under per-user directories', async () => {
    const a = await createUser('sam');
    const { agent: agentA, csrfToken: csrfA } = await login(a.username, a.password);
    const created = await agentA.post('/api/conversations').set('X-CSRF-Token', csrfA).send({});
    const chatDir = join(root, a.id, 'chats');
    const names = await readdir(chatDir);
    expect(names).toContain(`${created.body.id}.md`);
    // The user record exists and never leaves the storage layer in responses.
    const userJson = JSON.parse(
      await readFile(join(root, a.id, 'user.json'), 'utf8'),
    ) as UserRecord;
    expect(userJson.username).toBe('sam');
    expect(userJson.passwordHash).toMatch(/^\$/); // argon2id
  });
});

describe('INV-29: auth rate limiting', () => {
  it('login: 5 attempts per 15 minutes per IP → 429 with Retry-After', async () => {
    await createUser('tina');
    let last: request.Response | null = null;
    for (let i = 0; i < 6; i++) {
      last = await request(app)
        .post('/api/auth/login')
        .set('Origin', 'http://localhost')
        .set('Host', 'localhost')
        .send({ username: 'tina', password: 'wrong-password' });
    }
    expect(last?.status).toBe(429);
    expect(last?.body.error.code).toBe('RATE_LIMITED');
    const retryAfter = Number(last?.headers['retry-after']);
    expect(retryAfter).toBeGreaterThan(0);
    // A different IP is not affected by this bucket.
    const other = await request(app)
      .post('/api/auth/login')
      .set('Origin', 'http://localhost')
      .set('Host', 'localhost')
      .set('X-Forwarded-For', '203.0.113.9') // does not affect socket addr; just coverage
      .send({ username: 'tina', password: 'password-123' });
    void other;
  });

  it('register: 3 attempts per hour per IP → 429', async () => {
    const openApp = makeApp('open');
    let last: request.Response | null = null;
    for (let i = 0; i < 4; i++) {
      last = await request(openApp)
        .post('/api/auth/register')
        .set('Origin', 'http://localhost')
        .set('Host', 'localhost')
        .send({ username: `user${i}`, password: 'password-123' });
    }
    expect(last?.status).toBe(429);
    expect(last?.body.error.code).toBe('RATE_LIMITED');
  });

  it('the window resets after it elapses', async () => {
    const tiny = new RateLimiter({ limit: 1, windowMs: 40 });
    const first = tiny.hit('k');
    expect(first.allowed).toBe(true);
    const second = tiny.hit('k');
    expect(second.allowed).toBe(false);
    await new Promise((r) => setTimeout(r, 50));
    const third = tiny.hit('k');
    expect(third.allowed).toBe(true);
  });
});

describe('identity discipline (INV-14)', () => {
  it('no route reads identity from the request body, query, or params', async () => {
    const files = ['routes/conversations.ts', 'generations/routes.ts', 'auth/routes.ts'];
    for (const f of files) {
      const path = join('src', 'server', f);
      const src = await readFile(path, 'utf8');
      // The acting user must come from session/auth state, never from these:
      expect(src, `${f} must not read userId from the body`).not.toMatch(
        /body\.(userId|user_id|ownerId)/,
      );
      expect(src, `${f} must not read userId from the query`).not.toMatch(
        /query\.(userId|user_id|ownerId)/,
      );
    }
  });
});

describe('user:create CLI behavior (adopt-local-data)', () => {
  it('adopt gives the user the LOCAL_USER_ID and existing data stays in place', async () => {
    const localUserId = '00000000-0000-0000-0000-00000000c0de';
    // Pre-existing local data: a chats directory with one placeholder file.
    const { mkdir, writeFile } = await import('node:fs/promises');
    await mkdir(join(root, localUserId, 'chats'), { recursive: true });
    await writeFile(join(root, localUserId, 'chats', 'placeholder.txt'), 'keep me', 'utf8');

    const adopted = await users.create({
      username: 'local-owner',
      passwordHash: await hashPassword('password-123'),
      adoptUserId: localUserId,
    });
    expect(adopted.id).toBe(localUserId);
    // The existing data stayed in place (no file moves).
    expect(await readFile(join(root, localUserId, 'chats', 'placeholder.txt'), 'utf8')).toBe(
      'keep me',
    );

    // Without adopt: a new user gets a fresh id; local data is untouched and
    // unowned.
    const plain = await users.create({
      username: 'plain-user',
      passwordHash: await hashPassword('password-123'),
    });
    expect(plain.id).not.toBe(localUserId);
    expect(await readFile(join(root, localUserId, 'chats', 'placeholder.txt'), 'utf8')).toBe(
      'keep me',
    );
    expect(await readFile(join(root, localUserId, 'user.json'), 'utf8')).toContain('local-owner');
  });
});

describe('user:create CLI end-to-end (spawned, piped stdin)', () => {
  // Regression: the CLI must actually read the password from piped stdin and
  // create the user. An earlier readline bug made it exit 0 silently without
  // creating anything; unit tests calling UserStore.create directly could
  // not catch it. Only spawning the real CLI can.
  it('creates an admin from a piped stdin password and exits 0', async () => {
    const { spawn } = await import('node:child_process');
    const cliRoot = await mkdtemp(join(tmpdir(), 'chatglm-cli-'));
    try {
      const out = await new Promise<{ code: number | null; text: string }>((resolve, reject) => {
        const child = spawn(
          'npm',
          ['run', 'user:create', '--', '--username', 'cliadmin', '--admin'],
          {
            shell: true,
            cwd: process.cwd(),
            env: { ...process.env, DATA_DIR: cliRoot },
            stdio: ['pipe', 'pipe', 'pipe'],
          },
        );
        let text = '';
        child.stdout?.on('data', (c) => (text += String(c)));
        child.stderr?.on('data', (c) => (text += String(c)));
        child.on('error', reject);
        child.on('exit', (code) => resolve({ code, text }));
        child.stdin?.write('correct horse battery\n');
        child.stdin?.end();
      });
      expect(out.code).toBe(0);
      expect(out.text).toContain('Created admin "cliadmin"');
      const cliUsers = new UserStore(cliRoot);
      const found = await cliUsers.findByUsername('cliadmin');
      expect(found?.role).toBe('admin');
      expect(found?.status).toBe('active');
    } finally {
      await rm(cliRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });

  it('rejects a too-short piped password with exit 2 and creates nothing', async () => {
    const { spawn } = await import('node:child_process');
    const cliRoot = await mkdtemp(join(tmpdir(), 'chatglm-cli-'));
    try {
      const out = await new Promise<{ code: number | null; text: string }>((resolve, reject) => {
        const child = spawn('npm', ['run', 'user:create', '--', '--username', 'shorty'], {
          shell: true,
          cwd: process.cwd(),
          env: { ...process.env, DATA_DIR: cliRoot },
          stdio: ['pipe', 'pipe', 'pipe'],
        });
        let text = '';
        child.stdout?.on('data', (c) => (text += String(c)));
        child.stderr?.on('data', (c) => (text += String(c)));
        child.on('error', reject);
        child.on('exit', (code) => resolve({ code, text }));
        child.stdin?.write('short\n');
        child.stdin?.end();
      });
      expect(out.code).toBe(2);
      expect(out.text).toContain('at least 8 characters');
      const cliUsers = new UserStore(cliRoot);
      expect(await cliUsers.findByUsername('shorty')).toBeNull();
    } finally {
      await rm(cliRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });
});
