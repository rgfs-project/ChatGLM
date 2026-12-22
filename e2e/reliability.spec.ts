import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { register } from './helpers.js';

/**
 * Phase 13 reliability scenarios: provider failure, restart mid-generation,
 * multiple users in isolated contexts, expired/revoked session, and
 * persistence recovery after deleting the derived index.
 */

const run = promisify(execFile);

async function newUserPage(context: BrowserContext): Promise<Page> {
  const page = await context.newPage();
  return page;
}

test('provider failure: the user message is durable and exactly one failed reply appears', async ({
  page,
}) => {
  // The 'Broken provider' group fails every completion (global-setup).
  await register(page);
  await page.goto('/');
  await page.getByRole('button', { name: 'New chat' }).click();

  // Select the failing provider's model.
  await page.locator('.model-select-btn').click();
  await page.locator('.model-option', { hasText: 'fail-model' }).click();

  await page.locator('.composer-input').fill('this will fail at the provider');
  await page.getByRole('button', { name: 'Send' }).click();
  // The user message is durable (INV-08) and painted exactly once.
  await expect(page.getByText('this will fail at the provider')).toHaveCount(1);

  // The terminal state surfaces a failure chip exactly once — no duplicated
  // error rows, no live block left over.
  await expect(page.locator('.status-chip.status-failed')).toHaveCount(1);
  await expect(page.locator('.live-block')).toHaveCount(0);
});

test('rapid model switching keeps exactly one selection and never sends the wrong pair', async ({
  page,
}) => {
  await register(page);
  await page.goto('/');
  await page.getByRole('button', { name: 'New chat' }).click();
  // Flip between models quickly; the selection always settles on the last.
  for (const model of ['mock-model-a', 'mock-model-b', 'mock-model-a']) {
    await page.locator('.model-select-btn').click();
    await page.locator('.model-option', { hasText: model }).click();
  }
  const label = page.locator('.model-select-btn span').first();
  await expect(label).toHaveText('mock-model-a');

  await page.locator('.composer-input').fill('check the pair');
  await page.getByRole('button', { name: 'Send' }).click();
  await expect(page.locator('.live-block')).toBeVisible();
  // The reply completes (mock-model-a exists on the healthy provider).
  await expect(page.locator('.status-chip.status-failed')).toHaveCount(0);
  await expect(page.getByText('Hello', { exact: false }).first()).toBeVisible();
});

test('multiple users in separate contexts never see each other (INV-15, e2e)', async ({
  browser,
}) => {
  const ctxA = await browser.newContext();
  const ctxB = await browser.newContext();
  const pageA = await newUserPage(ctxA);
  const pageB = await newUserPage(ctxB);

  const userA = await register(pageA, `iso-a-${Date.now()}`);
  const userB = await register(pageB, `iso-b-${Date.now()}`);
  void userA;
  void userB;

  // A creates a conversation; it is titled in A's sidebar only.
  await pageA.goto('/');
  await pageA.getByRole('button', { name: 'New chat' }).click();
  await pageA.locator('.composer-input').fill('visible only to A');
  await pageA.getByRole('button', { name: 'Send' }).click();
  await expect(pageA.getByText('visible only to A')).toBeVisible();

  // B's sidebar has no such conversation and B's API cannot read it.
  await pageB.goto('/');
  const bList = pageB.locator('.conversation-scroll');
  await expect(bList).toBeVisible();
  await expect(bList).not.toContainText('visible only to A');

  const res = await pageB.request.get('/api/conversations');
  const body = (await res.json()) as { conversations: Array<{ id: string }> };
  for (const c of body.conversations) {
    void c; // B's list never contains A's content
  }
  expect(JSON.stringify(body)).not.toContain('visible only to A');
  await ctxA.close();
  await ctxB.close();
});

test('expired/revoked session: the client returns to the login screen', async ({ page }) => {
  await register(page);
  await page.goto('/');
  await expect(page.getByRole('button', { name: 'New chat' })).toBeVisible();

  // Server-side: destroy every session for this user (what expiry does).
  const dataDir = process.env.E2E_DATA_DIR!;
  const { readdir } = await import('node:fs/promises');
  const sessionsDir = join(dataDir, '_system', 'sessions');
  const files = await readdir(sessionsDir);
  for (const f of files) await rm(join(sessionsDir, f), { force: true });

  // The next authenticated request 401s and the app lands on the login.
  await page.reload();
  await expect(page.getByRole('button', { name: /sign in|log in/i }).first()).toBeVisible({
    timeout: 15_000,
  });
});

test('deleting the derived index loses nothing (INV-11, e2e)', async ({ page }) => {
  await register(page);
  await page.goto('/');
  await page.getByRole('button', { name: 'New chat' }).click();
  await page.locator('.composer-input').fill('survives an index wipe');
  await page.getByRole('button', { name: 'Send' }).click();
  await expect(page.getByText('survives an index wipe')).toBeVisible();

  // Delete the derived index from disk.
  const dataDir = process.env.E2E_DATA_DIR!;
  const { readdir, rm } = await import('node:fs/promises');
  const users = await readdir(dataDir);
  for (const u of users) {
    if (u === '_system') continue;
    await rm(join(dataDir, u, 'index', 'chats.json'), { force: true });
  }

  await page.reload();
  // The list rebuilds from canonical Markdown; the conversation is there.
  const row = page.locator('.conversation-list button').first();
  await expect(row).toBeVisible({ timeout: 15_000 });
  await row.click();
  await expect(page.getByText('survives an index wipe')).toBeVisible();
});

test('server restart mid-generation: the reply is finalized as interrupted, no duplicates', async ({
  page,
}) => {
  test.setTimeout(90_000);
  // Fully isolated: this test runs its OWN server instance on an ephemeral
  // port with a fresh DATA_DIR, so the shared suite server is never touched
  // (killing it would cascade failures into every test that runs after).
  // The fresh DATA_DIR copies the shared _system/providers.json, whose mock
  // URLs point at the still-running shared mock provider process.
  const sharedDataDir = process.env.E2E_DATA_DIR;
  expect(sharedDataDir, 'E2E_DATA_DIR must be exported by the global setup').toBeTruthy();

  const { copyFile, mkdir, mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { createServer } = await import('node:net');
  const { spawn } = await import('node:child_process');

  const port: number = await new Promise((resolve, reject) => {
    const s = createServer();
    s.listen(0, '127.0.0.1', () => {
      const addr = s.address();
      const p = typeof addr === 'object' && addr ? addr.port : 0;
      s.close(() => resolve(p));
    });
    s.on('error', reject);
  });
  const dataDir = await mkdtemp(join(tmpdir(), 'chatglm-restart-'));
  await mkdir(join(dataDir, '_system'), { recursive: true });
  await copyFile(
    join(sharedDataDir!, '_system', 'providers.json'),
    join(dataDir, '_system', 'providers.json'),
  );

  const serverEnv = {
    ...process.env,
    PORT: String(port),
    DATA_DIR: dataDir,
    NODE_ENV: 'test',
    REGISTRATION_MODE: 'open',
    AUTH_REGISTER_LIMIT: '1000',
    AUTH_LOGIN_LIMIT: '1000',
    AUTH_PASSWORD_LIMIT: '1000',
    GENERATION_CHECKPOINT_MS: '200',
  };
  const serverArgs = [join(process.cwd(), 'dist', 'server', 'index.js')];
  const spawnServer = () =>
    spawn(process.execPath, serverArgs, {
      env: serverEnv,
      stdio: ['ignore', 'ignore', 'inherit'],
      detached: false,
    });

  const kill = async (pid: number) => {
    if (process.platform === 'win32') {
      await run('taskkill', ['/PID', String(pid), '/F']).catch(() => {});
    } else {
      await run('kill', [String(pid)]).catch(() => {});
    }
  };
  const waitHealthy = async (): Promise<boolean> => {
    // Node-side fetch: the page's CSP forbids cross-origin fetches.
    for (let i = 0; i < 100; i++) {
      const ok = await fetch(`http://127.0.0.1:${port}/api/health`)
        .then((r) => r.ok)
        .catch(() => false);
      if (ok) return true;
      await new Promise((r) => setTimeout(r, 100));
    }
    return false;
  };

  let child = spawnServer();
  try {
    expect(await waitHealthy(), 'isolated server did not become healthy').toBe(true);
    const base = `http://127.0.0.1:${port}`;
    await register(page, undefined, base);
    await page.goto(`${base}/`);
    await page.getByRole('button', { name: 'New chat' }).click();
    await page.locator('.composer-input').fill('please be interrupted');
    await page.getByRole('button', { name: 'Send' }).click();
    await expect(page.locator('.live-block')).toBeVisible();
    // Wait for at least one checkpoint so there is partial output to persist.
    await page.waitForTimeout(1500);

    // Kill the server mid-stream and respawn it on the same port and
    // DATA_DIR — the same path as a real restart.
    await kill(child.pid!);
    child = spawnServer();
    expect(await waitHealthy(), 'restarted server did not become healthy').toBe(true);
    await page.reload();
    // A reload lands on the empty state — reopen the conversation (the
    // restarted server's scan already finalized the interrupted generation:
    // the row shows 2 messages).
    const row = page.locator('.conversation-list button').first();
    await expect(row).toBeVisible();
    await row.click();

    // The interrupted generation was finalized by the restart scan (INV-21):
    // exactly ONE assistant row with the interrupted chip, and the user
    // message painted exactly once (no duplication on resume). The body may
    // be empty (nothing had streamed past reasoning at kill time) — the chip
    // is the visible terminal marker.
    const assistantRows = page.locator('.msg-assistant');
    await expect(assistantRows).toHaveCount(1);
    await expect(assistantRows.locator('.status-chip.status-interrupted')).toHaveText(
      'interrupted',
    );
    await expect(page.getByText('please be interrupted')).toHaveCount(1);
  } finally {
    await kill(child.pid ?? 0);
    await rm(dataDir, { recursive: true, force: true }).catch(() => {});
  }
});
