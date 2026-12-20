#!/usr/bin/env node
/**
 * Phase 12 load test (`npm run test:load`) — non-blocking documentation of
 * the server's behavior at its configured limits. Plain Node (no k6/Artillery
 * binary dependency — see the phase report / SECURITY.md for the deviation).
 *
 * Scenarios:
 *  1. SSE concurrency: 100 concurrent streams for one user (cap), then one
 *     more → RATE_LIMITED; 500 global (6 users × 84), then one more → RATE_LIMITED.
 *  2. Concurrent generations per user (default cap 3) → the 4th → RATE_LIMITED.
 *  3. Memory: server RSS before/after the connection storm.
 *
 * Requires a build (`npm run build`) — the server and the mock provider are
 * loaded from dist/. Exit code is 0 unless an assertion of the documented
 * limits fails; it is a measurement tool, not a CI gate (optional CI job).
 * Run with: npm run build && npm run test:load
 */
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'node:net';
import { get } from 'node:http';
import { pathToFileURL } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

const SSE_PER_USER = Number(process.env.SSE_MAX_PER_USER ?? 100);
const SSE_GLOBAL = Number(process.env.SSE_MAX_GLOBAL ?? 500);
const GEN_PER_USER = Number(process.env.GENERATION_MAX_PER_USER ?? 3);

function freePort() {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.listen(0, '127.0.0.1', () => {
      const port = s.address().port;
      s.close(() => resolve(port));
    });
    s.on('error', reject);
  });
}

function waitHealthy(port, tries = 100) {
  return new Promise((resolve, reject) => {
    const attempt = (n) => {
      get(`http://127.0.0.1:${port}/api/health`, (res) => {
        res.resume();
        if (res.statusCode === 200) resolve();
        else if (n < tries) setTimeout(() => attempt(n + 1), 100);
        else reject(new Error('server not healthy'));
      }).on('error', () => {
        if (n < tries) setTimeout(() => attempt(n + 1), 100);
        else reject(new Error('server not healthy'));
      });
    };
    attempt(0);
  });
}

async function main() {
  const { startMockProvider } = await import(
    pathToFileURL(join(root, 'dist/server/providers/mock.js')).href
  );
  const mock = await startMockProvider({
    models: ['mock-model-a'],
    // Long, slow stream: keeps generations (and their observers) alive while
    // the connection storm builds.
    script: [
      { reasoning: 'thinking', delayMs: 20 },
      ...Array.from({ length: 400 }, (_, i) => ({ content: ` part${i}`, delayMs: 60 })),
    ],
  });

  const dataDir = await mkdtemp(join(tmpdir(), 'chatglm-load-'));
  const port = await freePort();
  const server = spawn(process.execPath, [join(root, 'dist/server/index.js')], {
    env: {
      ...process.env,
      PORT: String(port),
      DATA_DIR: dataDir,
      NODE_ENV: 'test',
      REGISTRATION_MODE: 'open',
      AUTH_REGISTER_LIMIT: '100000',
      AUTH_LOGIN_LIMIT: '100000',
      AUTH_PASSWORD_LIMIT: '100000',
      GENERATION_CHECKPOINT_MS: '2000',
      // The scenario sizes; env can override the documented defaults.
      SSE_MAX_PER_USER: String(SSE_PER_USER),
      SSE_MAX_GLOBAL: String(SSE_GLOBAL),
      GENERATION_MAX_PER_USER: String(GEN_PER_USER),
      LLAMA_BASE_URL: mock.baseUrl,
    },
    stdio: ['ignore', 'ignore', 'inherit'],
  });

  const base = `http://127.0.0.1:${port}`;
  let failed = false;
  const results = [];

  const record = (name, outcome) => {
    results.push({ name, outcome });
    console.log(
      `  ${outcome.ok ? 'ok' : 'FAIL'}  ${name}${outcome.note ? ` — ${outcome.note}` : ''}`,
    );
    if (!outcome.ok) failed = true;
  };

  try {
    await waitHealthy(port);

    const register = async (username) => {
      const res = await fetch(`${base}/api/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username, password: 'load-test-password-123' }),
      });
      if (!res.ok) throw new Error(`register failed: ${res.status}`);
      const cookie = res.headers.get('set-cookie').split(';')[0];
      const body = await res.json();
      return { cookie, csrf: body.csrfToken, userId: body.user.id };
    };

    const createConversation = async (user) => {
      const res = await fetch(`${base}/api/conversations`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-CSRF-Token': user.csrf,
          Cookie: user.cookie,
        },
        body: '{}',
      });
      const body = await res.json();
      return body.id;
    };

    const startGeneration = async (user, conversationId) => {
      const res = await fetch(`${base}/api/generations`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-CSRF-Token': user.csrf,
          Cookie: user.cookie,
        },
        body: JSON.stringify({
          conversationId,
          providerId: 'local',
          model: 'mock-model-a',
          content: 'load test message',
        }),
      });
      return { status: res.status, body: await res.json().catch(() => null) };
    };

    /** Opens an SSE connection and returns a handle with a close(). */
    const openStream = async (user, generationId) => {
      const res = await fetch(`${base}/api/generations/${generationId}/stream`, {
        headers: { Cookie: user.cookie, 'Last-Event-ID': '0' },
      });
      if (!res.ok) return { status: res.status, body: await res.json().catch(() => null) };
      // Hold the connection: consume (and discard) the stream until aborted.
      const controller = new AbortController();
      const done = (async () => {
        try {
          for await (const chunk of res.body) void chunk;
        } catch {
          // aborted
        }
      })();
      return {
        status: res.status,
        close: () => {
          controller.abort();
          return done;
        },
      };
    };

    console.log('ChatGLM load test (non-blocking measurement; documented in SECURITY.md)');
    const rssBefore = process.memoryUsage().rss;

    // ---- scenario 1a: per-user SSE cap ----
    const alice = await register(`load-a-${Date.now()}`);
    const aliceConvo = await createConversation(alice);
    const gen = await startGeneration(alice, aliceConvo);
    if (gen.status !== 202)
      throw new Error(`generation start failed: ${gen.status} ${JSON.stringify(gen.body)}`);
    const generationId = gen.body.generationId;

    const connections = [];
    let perUserCapped = false;
    for (let i = 0; i < SSE_PER_USER + 10; i++) {
      const res = await openStream(alice, generationId);
      if (res.status === 429) {
        perUserCapped = true;
        record(`per-user stream cap: refused at connection ${i + 1} (cap ${SSE_PER_USER})`, {
          ok: i === SSE_PER_USER,
          note: `cap enforced at ${i + 1}`,
        });
        break;
      }
      if (res.status !== 200) {
        record(`stream open ${i}`, { ok: false, note: `status ${res.status}` });
        break;
      }
      connections.push(res);
    }
    if (!perUserCapped)
      record(`per-user stream cap (cap ${SSE_PER_USER})`, { ok: false, note: 'never capped' });
    else
      record(`held ${connections.length} concurrent streams for one user`, {
        ok: true,
        note: `${connections.length} open`,
      });

    // ---- scenario 1b: global cap ----
    const others = [];
    let globalCapped = false;
    let globalOpen = connections.length;
    outer: for (let u = 0; u < 10; u++) {
      const user = await register(`load-b${u}-${Date.now()}`);
      const convo = await createConversation(user);
      const g = await startGeneration(user, convo);
      if (g.status !== 202) break;
      others.push({ user, generationId: g.body.generationId });
      for (let i = 0; i < SSE_PER_USER; i++) {
        if (globalOpen >= SSE_GLOBAL + 20) break outer;
        const res = await openStream(user, g.body.generationId);
        if (res.status === 429) {
          globalCapped = true;
          record(`global stream cap: refused at connection ${globalOpen + 1} (cap ${SSE_GLOBAL})`, {
            ok: globalOpen >= SSE_GLOBAL,
            note: `cap enforced at ${globalOpen + 1}`,
          });
          break outer;
        }
        if (res.status !== 200) {
          record(`global stream open ${globalOpen}`, { ok: false, note: `status ${res.status}` });
          break outer;
        }
        connections.push(res);
        globalOpen += 1;
      }
    }
    if (!globalCapped)
      record(`global stream cap (cap ${SSE_GLOBAL})`, {
        ok: false,
        note: `opened ${globalOpen} without a cap`,
      });

    // ---- scenario 2: concurrent generations per user ----
    const bob = await register(`load-c-${Date.now()}`);
    const convos = [];
    for (let i = 0; i < GEN_PER_USER + 2; i++) convos.push(await createConversation(bob));
    const genResults = [];
    for (const c of convos) genResults.push(await startGeneration(bob, c));
    const capped = genResults.filter((r) => r.status === 429).length;
    const opened = genResults.filter((r) => r.status === 202).length;
    record(`concurrent generation cap per user (cap ${GEN_PER_USER})`, {
      ok: opened === GEN_PER_USER && capped >= 1,
      note: `${opened} started, ${capped} RATE_LIMITED`,
    });

    // ---- teardown: close everything, cancel remaining generations ----
    for (const c of connections) await c.close?.();
    for (const { user, generationId: gid } of others) {
      await fetch(`${base}/api/generations/${gid}/cancel`, {
        method: 'POST',
        headers: { 'X-CSRF-Token': user.csrf, Cookie: user.cookie },
      }).catch(() => {});
    }
    await fetch(`${base}/api/generations/${generationId}/cancel`, {
      method: 'POST',
      headers: { 'X-CSRF-Token': alice.csrf, Cookie: alice.cookie },
    }).catch(() => {});

    const rssAfter = process.memoryUsage().rss;
    console.log(
      `  memory: harness RSS ${(rssBefore / 1e6).toFixed(0)} MB → ${(rssAfter / 1e6).toFixed(0)} MB ` +
        `(the server process reports its own RSS at exit)`,
    );

    console.log(
      failed
        ? 'load test: LIMITS NOT AS DOCUMENTED (see FAIL lines)'
        : 'load test: all documented limits hold',
    );
  } finally {
    server.kill('SIGTERM');
    await mock.close();
    await rm(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }).catch(
      () => {},
    );
  }
  process.exit(failed ? 1 : 0);
}

main().catch((err) => {
  console.error('load test failed:', err);
  process.exit(1);
});
