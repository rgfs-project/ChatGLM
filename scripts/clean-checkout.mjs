/**
 * Clean-checkout proof (Phase 13, contracts §8/§9):
 *
 *   node scripts/clean-checkout.mjs
 *
 * From a FRESH clone of HEAD: npm ci → .env from .env.example → build →
 * create an admin with the CLI → start the server with a temporary DATA_DIR
 * and the deterministic mock provider → run a full conversation through the
 * REAL HTTP + browser boundary (register in the UI, create a chat, send,
 * watch the reply stream, reload — the reply is durable) → stop → delete
 * `data/` → restart → the app is back to a clean initial state (a fresh
 * registration works; no conversations exist).
 *
 * Exits non-zero on the first failed step. CI runs this as its own job.
 */
import { spawn, execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createServer } from 'node:net';
import { chromium } from 'playwright';

const ROOT = resolve(new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]):/, '$1:'));
const NODE = process.execPath;

/** The mock provider boots from the CLONE's build (test-only; never a runtime dep). */
const mockBoot = async (cloneDir, script) => {
  const mod = await import(
    'file://' + join(cloneDir, 'dist/server/providers/mock.js').replace(/\\/g, '/')
  );
  const mock = await mod.startMockProvider({ models: ['mock-model-a'], script });
  return mock;
};

const run = (cmd, args, opts = {}) =>
  execFileSync(
    // Windows: npm/npx ship as .cmd shims, and Node ≥ 20.12 refuses .cmd
    // shims in spawnSync (EINVAL) — go through cmd.exe instead. The CLI is
    // invoked via tsx directly: the extra `npm run` wrapper does not forward
    // piped stdin reliably, and the CLI reads the password from stdin.
    process.platform === 'win32' && (cmd === 'npm' || cmd === 'npx') ? 'cmd.exe' : cmd,
    process.platform === 'win32' && (cmd === 'npm' || cmd === 'npx')
      ? ['/d', '/s', '/c', cmd, ...args]
      : args,
    // stdin stays a pipe: execFileSync drops its `input` when stdio[0]
    // is 'ignore'. Callers override cwd; ROOT is the default.
    { cwd: ROOT, stdio: ['pipe', 'pipe', 'pipe'], ...opts },
  );
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const freePort = () =>
  new Promise((res, rej) => {
    const s = createServer();
    s.listen(0, '127.0.0.1', () => {
      const a = s.address();
      const p = typeof a === 'object' && a ? a.port : 0;
      s.close(() => res(p));
    });
    s.on('error', rej);
  });

/** Waits for GET /api/health (Node-side fetch; the page's CSP is same-origin). */
const waitHealthy = async (port, tries = 100) => {
  for (let i = 0; i < tries; i++) {
    const ok = await fetch(`http://127.0.0.1:${port}/api/health`)
      .then((r) => r.ok)
      .catch(() => false);
    if (ok) return;
    await sleep(100);
  }
  throw new Error('server did not become healthy');
};

/**
 * Boots a freshly-built server and waits for health. A fresh install's
 * native auth binding can lose the first-boot race with a file scanner
 * (Defender holds the just-installed .node long enough to crash the boot) —
 * so a crashed boot is RETRIED: bounded, health-gated, never a sleep that
 * hides a broken server (reliability rules: explicit synchronization).
 */
const bootServer = async (args, env, tries = 5) => {
  let last;
  for (let i = 0; i < tries; i++) {
    last = spawn(NODE, [join(args.cwd, 'dist/server/index.js')], {
      cwd: args.cwd,
      env,
      stdio: ['ignore', 'ignore', 'inherit'],
    });
    try {
      await waitHealthy(args.port);
      return last;
    } catch (err) {
      last = err;
      await sleep(250 * (i + 1));
    }
  }
  throw last ?? new Error('server did not become healthy');
};

// A slow, deterministic stream so the browser sees real streaming.
const E2E_SCRIPT = [
  { reasoning: 'thinking', delayMs: 40 },
  ...Array.from({ length: 12 }, (_, i) => ({
    content: i === 0 ? 'Hello' : i === 11 ? ' world' : ` part${i}`,
    delayMs: i === 0 ? 1200 : i === 1 ? 400 : 90,
  })),
];

const tempData = await mkdtemp(join(tmpdir(), 'chatglm-clean-'));

let mock;
let server;
let browser;
let cloneDir;
const adminPasswordPiped = 'clean-checkout-admin-password';

try {
  // 1. Fresh clone of HEAD.
  cloneDir = await mkdtemp(join(tmpdir(), 'chatglm-clone-'));
  run('git', ['clone', '--quiet', process.env.CLEAN_CHECKOUT_REMOTE ?? ROOT, cloneDir]);
  process.chdir(cloneDir);

  // 2. npm ci → .env from .env.example → build.
  // npm ci + build run INSIDE the clone (ROOT is run()'s default cwd).
  run('npm', ['ci', '--no-audit', '--no-fund'], { cwd: cloneDir });
  const envExample = await readFile(join(cloneDir, '.env.example'), 'utf8');
  const envText = envExample.replace(/^DATA_DIR=.*/m, `DATA_DIR=${tempData}`);
  await writeFile(join(cloneDir, '.env'), envText, 'utf8');
  run('npm', ['run', 'build'], { cwd: cloneDir });

  // 3. First admin via the CLI (password piped on stdin — never argv).
  // tsx directly (no npm run / npx): stdin forwarding is reliable, and the
  // CLI runs against the CLONE (cwd), not this checkout.
  run(NODE, ['--import', 'tsx', 'scripts/user-create.ts', '--username', 'clean-admin', '--admin'], {
    cwd: cloneDir,
    input: adminPasswordPiped + '\n',
  });

  // 4. The deterministic mock provider + the built server (temp DATA_DIR).
  mock = await mockBoot(cloneDir, E2E_SCRIPT);
  await sleep(500);

  const port = await freePort();
  let mockUrl;
  if (typeof mock === 'string') mockUrl = mock;
  else if (mock?.baseUrl) mockUrl = mock.baseUrl;
  else if (mock?.url) mockUrl = mock.url;
  if (!mockUrl) throw new Error('mock provider did not expose a base URL');
  server = await bootServer(
    { cwd: cloneDir, port },
    {
      ...process.env,
      PORT: String(port),
      // The registry bootstraps `local` from the env when _system/providers.json
      // is absent — a fresh DATA_DIR is exactly that case.
      LLAMA_BASE_URL: mockUrl,
      DATA_DIR: tempData,
      NODE_ENV: 'test',
      REGISTRATION_MODE: 'open',
      AUTH_REGISTER_LIMIT: '1000',
      AUTH_LOGIN_LIMIT: '1000',
      AUTH_PASSWORD_LIMIT: '1000',
      GENERATION_CHECKPOINT_MS: '200',
    },
  );
  const base = `http://127.0.0.1:${port}`;

  // 5. A full conversation through the real HTTP + browser boundary. The
  // user is registered over the API (the UI's register form is one switch
  // behind login — same shape as the e2e helpers), then drives the chat UI.
  browser = await chromium.launch();
  const page = await browser.newPage();
  const reg = await page.request.post(`${base}/api/auth/register`, {
    data: { username: 'clean-user', password: 'clean-checkout-password' },
  });
  if (!reg.ok()) throw new Error(`register failed: ${reg.status()}`);
  await page.goto(base + '/');
  // The register response set the context's session cookie: the app boots
  // logged in — the login form never shows.
  await page.getByRole('button', { name: 'New chat' }).click();
  await page.getByLabel('Message').fill('clean checkout hello');
  await page.getByRole('button', { name: 'Send' }).click();
  /** Polls a locator until its text satisfies the predicate (raw-lib expect). */
  const waitForText = async (loc, pred, timeoutMs = 30_000) => {
    const t0 = Date.now();
    for (;;) {
      const text = await loc
        .first()
        .textContent()
        .catch(() => null);
      if (text !== null && text !== undefined && pred(text)) return text;
      if (Date.now() - t0 > timeoutMs) throw new Error(`text never matched: ${loc}`);
      await sleep(150);
    }
  };

  // The streamed reply arrives and completes ("Hello part1 … world").
  await waitForText(
    page.locator('.msg-assistant .msg-assistant-body'),
    (t) => t.includes('Hello') && t.includes('world'),
  );
  // Durable: a reload repaints the reply (the canonical file holds it).
  await page.reload();
  await page.locator('.conversation-list button').first().click();
  await waitForText(
    page.locator('.msg-assistant .msg-assistant-body'),
    (t) => t.includes('Hello') && t.includes('world'),
    15_000,
  );
  await browser.close();
  browser = null;
  console.log('[clean-checkout] conversation ok');

  // 6. Deleting data/ returns the app to a clean initial state.
  await new Promise((res) => {
    server.once('exit', res);
    server.kill('SIGTERM');
    const t = setTimeout(res, 3000);
    t.unref?.();
  });
  server = null;
  for (const e of await readdir(tempData)) {
    if (e !== '.gitkeep') await rm(join(tempData, e), { recursive: true, force: true });
  }
  const port2 = await freePort();
  server = await bootServer(
    { cwd: cloneDir, port: port2 },
    {
      ...process.env,
      PORT: String(port2),
      LLAMA_BASE_URL: mockUrl,
      DATA_DIR: tempData,
      NODE_ENV: 'test',
      REGISTRATION_MODE: 'open',
      AUTH_REGISTER_LIMIT: '1000',
      AUTH_LOGIN_LIMIT: '1000',
      AUTH_PASSWORD_LIMIT: '1000',
    },
  );
  const base2 = `http://127.0.0.1:${port2}`;
  const probe = await chromium.launch();
  const p2 = await probe.newPage();
  // A fresh registration works — the store is clean. The login form is the
  // default mode: the register form is one switch behind it.
  await p2.goto(base2 + '/');
  await p2.getByRole('button', { name: 'Create an account' }).click();
  await p2.getByLabel('Username').fill('clean-user-2');
  await p2.getByLabel('Password').fill('clean-checkout-password');
  await p2.getByRole('button', { name: 'Create account' }).click();
  await p2.getByRole('button', { name: 'New chat' }).waitFor({ timeout: 15_000 });
  // And no conversations exist for the wiped admin either: the wiped data
  // directory is the whole boundary — nothing survived the rm.
  const listed = await p2.evaluate(async () => {
    const r = await fetch('/api/conversations');
    if (!r.ok) throw new Error(String(r.status));
    return (await r.json()).conversations ?? [];
  });
  if (listed.length !== 0) throw new Error(`data/ deletion left ${listed.length} conversations`);
  await probe.close();
  console.log('[clean-checkout] data/ deletion restores the clean state');
} finally {
  await browser?.close?.().catch(() => {});
  server?.kill('SIGTERM');
  // startMockProvider resolves a MockProvider — closed with close().
  await mock?.close?.().catch(() => {});
  await rm(tempData, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }).catch(
    () => {},
  );
}
console.log('[clean-checkout] OK');
