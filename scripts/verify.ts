/**
 * Phase 1 verification: build, start the real server on an ephemeral port with
 * a temporary DATA_DIR, check health 200 + shape, unknown route → canonical
 * 404, then clean shutdown.
 */
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, type Server as NetServer } from 'node:net';
import { get as httpGet, type IncomingMessage } from 'node:http';

interface Step {
  name: string;
  ok: boolean;
  detail?: string;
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

function getJson(port: number, path: string): Promise<{ status: number; body: unknown }> {
  return new Promise((resolve, reject) => {
    const req = httpGet(`http://127.0.0.1:${port}${path}`, (res: IncomingMessage) => {
      let data = '';
      res.on('data', (c) => (data += c));
      res.on('end', () => {
        let body: unknown;
        try {
          body = JSON.parse(data);
        } catch {
          body = data;
        }
        resolve({ status: res.statusCode ?? 0, body });
      });
    });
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
  let child: ReturnType<typeof spawn> | null = null;

  await step('start server', () => {
    child = spawn(process.execPath, ['dist/server/index.js'], {
      env: { ...process.env, PORT: String(port), DATA_DIR: dataDir, NODE_ENV: 'production' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return waitForHealth(port);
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
    const body = res.body as { error?: { code?: string } };
    if (res.status !== 404 || body?.error?.code !== 'NOT_FOUND') {
      throw new Error(`expected canonical 404, got ${res.status} ${JSON.stringify(res.body)}`);
    }
  });

  await step('clean shutdown', () => {
    const c = child;
    if (!c) throw new Error('server never started');
    return new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('server did not exit')), 5000);
      c.on('exit', (code) => {
        clearTimeout(timer);
        resolve(`exit ${code}`);
      });
      c.kill('SIGTERM');
    });
  });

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
