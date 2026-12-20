/**
 * End-to-end verification against the real build: mock provider + production
 * server on an ephemeral port with a temporary DATA_DIR.
 *
 * Phase 4 flow: create an admin via the CLI (stdin password) → log in → full
 * conversation flow → create a second user → confirm isolation → disable the
 * second user → confirm their session is rejected → restart → persistence →
 * log out → protected routes 401.
 */
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, type Server as NetServer } from 'node:net';
import { get as httpGet, request as httpRequest, type IncomingMessage } from 'node:http';
import { startMockProvider, type MockProvider } from '../src/server/providers/mock.ts';

interface Step {
  name: string;
  ok: boolean;
  detail?: string;
}

interface Resp {
  status: number;
  body: unknown;
  setCookie: string[];
}

interface AuthSession {
  cookie: string;
  csrfToken: string;
}

function run(cmd: string, args: string[], opts: { cwd?: string } = {}): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      shell: true,
      stdio: 'inherit',
      cwd: opts.cwd,
    });
    child.on('exit', (code) =>
      code === 0 ? resolve() : reject(new Error(`\`${cmd} ${args.join(' ')}\` exited ${code}`)),
    );
    child.on('error', reject);
  });
}

/** Runs `npm run <script>` piping `stdin` in (for CLI password prompts). */
function runNpmWithStdin(
  script: string,
  args: string[],
  stdin: string,
  env: NodeJS.ProcessEnv,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn('npm', ['run', script, '--', ...args], {
      shell: true,
      env: { ...process.env, ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let out = '';
    child.stdout?.on('data', (c) => (out += String(c)));
    child.stderr?.on('data', (c) => (out += String(c)));
    child.stdin?.write(stdin);
    child.stdin?.end();
    child.on('exit', (code) =>
      code === 0
        ? resolve(out)
        : reject(new Error(`npm run ${script} exited ${code}: ${out.trim()}`)),
    );
    child.on('error', reject);
  });
}

function request(
  port: number,
  method: string,
  path: string,
  opts: { body?: unknown; headers?: Record<string, string> } = {},
): Promise<Resp> {
  return new Promise((resolve, reject) => {
    const data = opts.body === undefined ? null : JSON.stringify(opts.body);
    const r = httpRequest(
      {
        host: '127.0.0.1',
        port,
        path,
        method,
        headers: {
          ...(data
            ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) }
            : {}),
          ...(opts.headers ?? {}),
        },
      },
      (res: IncomingMessage) => {
        let body = '';
        res.on('data', (c) => (body += c));
        res.on('end', () => {
          let parsed: unknown = null;
          try {
            parsed = body ? JSON.parse(body) : null;
          } catch {
            parsed = body;
          }
          const raw = res.headers['set-cookie'];
          resolve({
            status: res.statusCode ?? 0,
            body: parsed,
            setCookie: Array.isArray(raw) ? raw : raw ? [raw] : [],
          });
        });
      },
    );
    r.on('error', reject);
    if (data) r.write(data);
    r.end();
  });
}

function getJson(port: number, path: string, headers?: Record<string, string>): Promise<Resp> {
  return new Promise((resolve, reject) => {
    const req = httpGet(
      { host: '127.0.0.1', port, path, headers: headers ?? {} },
      (res: IncomingMessage) => {
        let body = '';
        res.on('data', (c) => (body += c));
        res.on('end', () => {
          let parsed: unknown = null;
          try {
            parsed = body ? JSON.parse(body) : null;
          } catch {
            parsed = body;
          }
          const raw = res.headers['set-cookie'];
          resolve({
            status: res.statusCode ?? 0,
            body: parsed,
            setCookie: Array.isArray(raw) ? raw : raw ? [raw] : [],
          });
        });
      },
    );
    req.on('error', reject);
  });
}

function readSse(port: number, generationId: string, cookie: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const req = httpGet(
      {
        host: '127.0.0.1',
        port,
        path: `/api/generations/${generationId}/stream`,
        headers: { Cookie: cookie },
      },
      (res: IncomingMessage) => {
        let data = '';
        res.on('data', (c) => (data += c));
        res.on('end', () => resolve(data));
        res.on('error', reject);
      },
    );
    req.on('error', reject);
  });
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s: NetServer = createServer();
    s.listen(0, () => {
      const addr = s.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      s.close(() => resolve(port));
    });
    s.on('error', reject);
  });
}

async function waitForHealth(port: number, tries = 50): Promise<void> {
  for (let i = 0; i < tries; i++) {
    try {
      const res = await getJson(port, '/api/health');
      if (res.status === 200) return;
    } catch {
      // not up yet
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('server did not become healthy');
}

function cookieFrom(res: Resp): string {
  const raw = res.setCookie[0];
  if (!raw) throw new Error('no Set-Cookie header in response');
  const pair = raw.split(';')[0];
  if (!pair) throw new Error('malformed Set-Cookie header');
  return pair;
}

function errorBody(body: unknown): { code?: string } {
  if (body && typeof body === 'object' && 'error' in (body as Record<string, unknown>)) {
    const e = (body as { error?: { code?: string } }).error;
    if (e && typeof e === 'object') return { code: e.code };
  }
  return {};
}

async function login(port: number, username: string, password: string): Promise<AuthSession> {
  const res = await request(port, 'POST', '/api/auth/login', { body: { username, password } });
  if (res.status !== 200) {
    throw new Error(
      `login "${username}" expected 200, got ${res.status} ${JSON.stringify(res.body)}`,
    );
  }
  const body = res.body as { csrfToken?: string };
  if (typeof body.csrfToken !== 'string' || body.csrfToken.length === 0) {
    throw new Error('login response missing csrfToken');
  }
  return { cookie: cookieFrom(res), csrfToken: body.csrfToken };
}

function authHeaders(s: AuthSession): Record<string, string> {
  return { Cookie: s.cookie, 'X-CSRF-Token': s.csrfToken };
}

async function startServer(port: number, dataDir: string, mockUrl: string) {
  const child = spawn(process.execPath, ['dist/server/index.js'], {
    env: {
      ...process.env,
      PORT: String(port),
      DATA_DIR: dataDir,
      NODE_ENV: 'production',
      LLAMA_BASE_URL: mockUrl,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  await waitForHealth(port);
  return child;
}

function stopServer(child: ReturnType<typeof spawn>): Promise<string> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('server did not exit')), 5000);
    child.on('exit', (code) => {
      clearTimeout(timer);
      resolve(`exit ${code}`);
    });
    child.kill('SIGTERM');
  });
}

async function main(): Promise<number> {
  const steps: Step[] = [];
  const step = async (name: string, fn: () => Promise<string | undefined | void>) => {
    try {
      const detail = (await fn()) as string | undefined;
      steps.push({ name, ok: true, detail });
      process.stdout.write(`ok   ${name}${detail ? ` — ${detail}` : ''}\n`);
    } catch (err) {
      steps.push({ name, ok: false, detail: err instanceof Error ? err.message : String(err) });
      process.stdout.write(`FAIL ${name} — ${err instanceof Error ? err.message : err}\n`);
    }
  };

  await step('build', () => run('npm', ['run', 'build']));

  const dataDir = await mkdtemp(join(tmpdir(), 'chatglm-verify-'));
  const port = await freePort();
  const cliEnv = { DATA_DIR: dataDir };
  let child: ReturnType<typeof spawn> | null = null;
  const mockRef: { current: MockProvider | null } = { current: null };

  await step('start mock provider', async () => {
    mockRef.current = await startMockProvider({
      // The trailing slow chunk lets verify disconnect mid-stream and
      // reconnect with Last-Event-ID.
      script: [
        { reasoning: 'thinking about it', delayMs: 2 },
        { content: 'Hello', delayMs: 2 },
        { content: ' world', delayMs: 1200 },
      ],
    });
    return mockRef.current.baseUrl;
  });

  await step('start server', async () => {
    child = await startServer(port, dataDir, mockRef.current?.baseUrl ?? '');
  });

  await step('health shape', async () => {
    const res = await getJson(port, '/api/health');
    const body = res.body as { status?: string; version?: string };
    if (res.status !== 200 || body?.status !== 'ok' || typeof body?.version !== 'string') {
      throw new Error(`unexpected health body: ${JSON.stringify(res.body)}`);
    }
    return `v${body.version}`;
  });

  await step('unknown route → canonical 404', async () => {
    const res = await getJson(port, '/api/nope');
    const e = errorBody(res.body);
    if (res.status !== 404 || e.code !== 'NOT_FOUND') {
      throw new Error(`expected canonical 404, got ${res.status} ${JSON.stringify(res.body)}`);
    }
  });

  await step('unauthenticated protected route → 401', async () => {
    const res = await getJson(port, '/api/models');
    const e = errorBody(res.body);
    if (res.status !== 401 || e.code !== 'UNAUTHENTICATED') {
      throw new Error(
        `expected 401 UNAUTHENTICATED, got ${res.status} ${JSON.stringify(res.body)}`,
      );
    }
  });

  await step('registration closed → REGISTRATION_CLOSED', async () => {
    const res = await request(port, 'POST', '/api/auth/register', {
      body: { username: 'walkin', password: 'password123' },
    });
    const e = errorBody(res.body);
    if (res.status !== 403 || e.code !== 'REGISTRATION_CLOSED') {
      throw new Error(
        `expected 403 REGISTRATION_CLOSED, got ${res.status} ${JSON.stringify(res.body)}`,
      );
    }
  });

  await step('create admin via CLI (stdin password)', async () => {
    const out = await runNpmWithStdin(
      'user:create',
      ['--username', 'admin', '--admin'],
      'correct horse battery\n',
      cliEnv,
    );
    if (!out.includes('Created admin "admin"')) {
      throw new Error(`unexpected CLI output: ${out.trim()}`);
    }
    return 'admin created';
  });

  let admin: AuthSession = { cookie: '', csrfToken: '' };
  await step('admin login → session cookie + CSRF token', async () => {
    admin = await login(port, 'admin', 'correct horse battery');
    return 'session issued';
  });

  let conversationId = '';
  await step('conversation create + generation over real HTTP/SSE', async () => {
    const convo = await request(port, 'POST', '/api/conversations', {
      headers: authHeaders(admin),
      body: {},
    });
    if (
      convo.status !== 201 ||
      !convo.body ||
      typeof (convo.body as { id?: string }).id !== 'string'
    ) {
      throw new Error(`expected 201 conversation, got ${convo.status}`);
    }
    conversationId = String((convo.body as { id: string }).id);
    const start = await request(port, 'POST', '/api/generations', {
      headers: authHeaders(admin),
      body: { conversationId, providerId: 'local', model: 'mock-model-a', content: 'Hello there' },
    });
    if (start.status !== 202 || !start.body) {
      throw new Error(`expected 202 + generationId, got ${start.status}`);
    }
    const text = await readSse(
      port,
      String((start.body as { generationId: string }).generationId),
      admin.cookie,
    );
    const doneBlocks = text.split('\n\n').filter((b) => b.includes('event: done'));
    const doneBlock = doneBlocks[0];
    if (!doneBlock) throw new Error('no done event in stream');
    const done = JSON.parse(doneBlock.split('data: ')[1] ?? '{}') as { state?: string };
    if (done.state !== 'completed') throw new Error(`expected completed, got ${done.state}`);
    const content = text
      .split('\n\n')
      .filter((b) => b.includes('event: delta'))
      .map((b) => (JSON.parse(b.split('data: ')[1] ?? '{}') as { content?: string }).content ?? '')
      .join('');
    if (content !== 'Hello world') throw new Error(`unexpected stream content: ${content}`);
    return `"${content}" streamed to completion`;
  });

  await step('conversation persisted with the assistant reply', async () => {
    const res = await getJson(port, `/api/conversations/${conversationId}`, {
      Cookie: admin.cookie,
    });
    const body = res.body as { messages?: Array<{ role: string; content: string }> };
    const messages = body?.messages ?? [];
    if (messages.length !== 2 || messages[1]?.content !== 'Hello world') {
      throw new Error(`expected persisted user+assistant pair, got ${JSON.stringify(messages)}`);
    }
    return 'user + assistant messages on disk';
  });

  await step(
    'disconnect → reconnect with Last-Event-ID → one assistant write (INV-20/07)',
    async () => {
      const convo = await request(port, 'POST', '/api/conversations', {
        headers: authHeaders(admin),
        body: {},
      });
      const id2 = String((convo.body as { id: string }).id);
      const start = await request(port, 'POST', '/api/generations', {
        headers: authHeaders(admin),
        body: {
          conversationId: id2,
          providerId: 'local',
          model: 'mock-model-a',
          content: 'Replay me',
        },
      });
      if (start.status !== 202) throw new Error(`expected 202, got ${start.status}`);
      const gid = String((start.body as { generationId: string }).generationId);

      // Read partially, then drop the connection mid-stream.
      const ac = new AbortController();
      const res = await fetch(`http://127.0.0.1:${port}/api/generations/${gid}/stream`, {
        headers: { Cookie: admin.cookie },
        signal: ac.signal,
      });
      const reader = res.body!.getReader();
      let partial = '';
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        partial += new TextDecoder().decode(value);
        if (partial.includes('Hello')) {
          ac.abort();
          break;
        }
      }
      const blocks = partial.split('\n\n').filter((b) => b.includes('id: '));
      const lastBlock = blocks.at(-1) ?? '';
      const lastId = Number(/id: (\d+)/.exec(lastBlock)?.[1] ?? '0');
      if (!Number.isFinite(lastId) || lastId <= 0) throw new Error('no event id captured');

      // The generation runs to completion server-side (INV-06).
      for (let i = 0; i < 100; i++) {
        const snap = await getJson(port, `/api/generations/${gid}`, { Cookie: admin.cookie });
        const st = (snap.body as { state?: string }).state;
        if (st === 'completed') break;
        await new Promise((r) => setTimeout(r, 50));
      }

      // Reconnect with Last-Event-ID: replay, no snapshot, then done.
      const res2 = await fetch(`http://127.0.0.1:${port}/api/generations/${gid}/stream`, {
        headers: { Cookie: admin.cookie, 'Last-Event-ID': String(lastId) },
      });
      const text2 = await res2.text();
      if (!text2.includes('event: done')) throw new Error('reconnect stream had no done event');
      if (text2.includes('event: snapshot')) throw new Error('reconnect sent a snapshot');
      if (text2.includes('event: resync')) throw new Error('reconnect sent a resync');

      // Exactly one canonical assistant write, full content.
      const after = await getJson(port, `/api/conversations/${id2}`, { Cookie: admin.cookie });
      const messages =
        (after.body as { messages?: Array<{ role: string; content: string }> }).messages ?? [];
      const assistants = messages.filter((m) => m.role === 'assistant');
      if (assistants.length !== 1 || assistants[0]?.content !== 'Hello world') {
        throw new Error(
          `expected exactly one assistant "Hello world", got ${JSON.stringify(assistants)}`,
        );
      }
      return `replayed after id ${lastId}, one assistant write`;
    },
  );

  await step('create second user via CLI', async () => {
    const out = await runNpmWithStdin(
      'user:create',
      ['--username', 'mallory'],
      'hunter2 hunter2\n',
      cliEnv,
    );
    if (!out.includes('Created user "mallory"')) {
      throw new Error(`unexpected CLI output: ${out.trim()}`);
    }
    return 'mallory created';
  });

  let mallory: AuthSession = { cookie: '', csrfToken: '' };
  await step('second user login', async () => {
    mallory = await login(port, 'mallory', 'hunter2 hunter2');
  });

  await step('cross-user isolation: 404, not 403 (INV-15)', async () => {
    const read = await getJson(port, `/api/conversations/${conversationId}`, {
      Cookie: mallory.cookie,
    });
    const e = errorBody(read.body);
    if (read.status !== 404 || e.code !== 'NOT_FOUND') {
      throw new Error(`expected 404 NOT_FOUND, got ${read.status} ${JSON.stringify(read.body)}`);
    }
    const write = await request(port, 'POST', '/api/generations', {
      headers: authHeaders(mallory),
      body: { conversationId, providerId: 'local', model: 'mock-model-a', content: 'let me in' },
    });
    if (write.status !== 404) {
      throw new Error(`expected 404 on foreign generation, got ${write.status}`);
    }
    const mine = await getJson(port, `/api/conversations/${conversationId}`, {
      Cookie: admin.cookie,
    });
    if (mine.status !== 200)
      throw new Error(`admin lost access to own conversation: ${mine.status}`);
    return 'foreign read and generation both 404';
  });

  await step('disable user via CLI → session rejected immediately', async () => {
    const out = await runNpmWithStdin(
      'user:status',
      ['--username', 'mallory', '--status', 'disabled'],
      '',
      cliEnv,
    );
    if (!out.includes('now disabled')) throw new Error(`unexpected CLI output: ${out.trim()}`);
    const res = await getJson(port, '/api/models', { Cookie: mallory.cookie });
    if (res.status !== 401) {
      throw new Error(`expected 401 for disabled user, got ${res.status}`);
    }
    return 'disabled user session rejected on next request';
  });

  await step('clean shutdown', async () => {
    if (!child) throw new Error('server never started');
    await stopServer(child);
  });

  await step('restart: sessions + conversation persist', async () => {
    child = await startServer(port, dataDir, mockRef.current?.baseUrl ?? '');
    const res = await getJson(port, `/api/conversations/${conversationId}`, {
      Cookie: admin.cookie,
    });
    const body = res.body as { messages?: unknown[] };
    if (res.status !== 200 || body?.messages?.length !== 2) {
      throw new Error(`expected persisted conversation after restart, got ${res.status}`);
    }
    return 'conversation + admin session survived restart';
  });

  await step('delete conversation', async () => {
    const res = await request(port, 'DELETE', `/api/conversations/${conversationId}`, {
      headers: authHeaders(admin),
    });
    if (res.status !== 204) throw new Error(`expected 204, got ${res.status}`);
    const after = await getJson(port, `/api/conversations/${conversationId}`, {
      Cookie: admin.cookie,
    });
    if (after.status !== 404) throw new Error(`expected 404 after delete, got ${after.status}`);
  });

  await step('logout → server-side session invalid', async () => {
    const out = await request(port, 'POST', '/api/auth/logout', { headers: authHeaders(admin) });
    if (out.status !== 200) throw new Error(`logout expected 200, got ${out.status}`);
    const after = await getJson(port, '/api/models', { Cookie: admin.cookie });
    if (after.status !== 401) {
      throw new Error(`expected 401 with the old cookie, got ${after.status}`);
    }
    return 'old session cookie is dead server-side';
  });

  await step('final clean shutdown', async () => {
    if (!child) throw new Error('server never started');
    await stopServer(child);
  });

  await mockRef.current?.close();
  await rm(dataDir, { recursive: true, force: true });
  const failed = steps.filter((s) => !s.ok);
  process.stdout.write(
    failed.length === 0
      ? 'verify: all steps passed\n'
      : `verify: ${failed.length} step(s) failed\n`,
  );
  return failed.length === 0 ? 0 : 1;
}

process.exitCode = await main();
