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
import { get as httpGet, request as httpRequest, type IncomingMessage } from 'node:http';
import { startMockProvider, type MockProvider } from '../src/server/providers/mock.ts';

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

function postJson(
  port: number,
  path: string,
  payload: unknown,
): Promise<{ status: number; body: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(payload);
    const r = httpRequest(
      {
        host: '127.0.0.1',
        port,
        path,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(data),
        },
      },
      (res: IncomingMessage) => {
        let body = '';
        res.on('data', (c) => (body += c));
        res.on('end', () => {
          let parsed: Record<string, unknown> = {};
          try {
            parsed = JSON.parse(body) as Record<string, unknown>;
          } catch {
            parsed = {};
          }
          resolve({ status: res.statusCode ?? 0, body: parsed });
        });
      },
    );
    r.on('error', reject);
    r.write(data);
    r.end();
  });
}

function requestWithMethod(
  port: number,
  method: string,
  path: string,
): Promise<{ status: number; body: unknown }> {
  return new Promise((resolve, reject) => {
    const r = httpRequest({ host: '127.0.0.1', port, path, method }, (res: IncomingMessage) => {
      let body = '';
      res.on('data', (c) => (body += c));
      res.on('end', () => {
        let parsed: unknown = null;
        try {
          parsed = body ? JSON.parse(body) : null;
        } catch {
          parsed = body;
        }
        resolve({ status: res.statusCode ?? 0, body: parsed });
      });
    });
    r.on('error', reject);
    r.end();
  });
}

function readSse(port: number, generationId: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const req = httpGet(
      `http://127.0.0.1:${port}/api/generations/${generationId}/stream`,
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
  const mockRef: { current: MockProvider | null } = { current: null };

  await step('start mock provider', async () => {
    mockRef.current = await startMockProvider();
    return mockRef.current.baseUrl;
  });

  await step('start server', () => {
    child = spawn(process.execPath, ['dist/server/index.js'], {
      env: {
        ...process.env,
        PORT: String(port),
        DATA_DIR: dataDir,
        NODE_ENV: 'production',
        LLAMA_BASE_URL: mockRef.current?.baseUrl ?? '',
      },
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

  await step('model discovery via provider', async () => {
    const res = await getJson(port, '/api/models');
    const body = res.body as { models?: string[] };
    if (res.status !== 200 || !Array.isArray(body?.models) || body.models.length === 0) {
      throw new Error(`expected models, got ${JSON.stringify(res.body)}`);
    }
    return body.models.join(', ');
  });

  let conversationId = '';
  await step('conversation create + generation over real HTTP/SSE', async () => {
    const convo = await postJson(port, '/api/conversations', {});
    if (convo.status !== 201 || !convo.body?.id) {
      throw new Error(`expected 201 conversation, got ${convo.status}`);
    }
    conversationId = String(convo.body.id);
    const start = await postJson(port, '/api/generations', {
      conversationId,
      model: 'mock-model-a',
      content: 'Hello there',
    });
    if (start.status !== 202 || !start.body?.generationId) {
      throw new Error(`expected 202 + generationId, got ${start.status}`);
    }
    const text = await readSse(port, String(start.body.generationId));
    const doneBlocks = text.split('\n\n').filter((b) => b.includes('event: done'));
    if (doneBlocks.length === 0) {
      throw new Error('no done event in stream');
    }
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
    const res = await getJson(port, `/api/conversations/${conversationId}`);
    const body = res.body as { messages?: Array<{ role: string; content: string }> };
    const messages = body?.messages ?? [];
    if (messages.length !== 2 || messages[1]?.content !== 'Hello world') {
      throw new Error(`expected persisted user+assistant pair, got ${JSON.stringify(messages)}`);
    }
    return 'user + assistant messages on disk';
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

  await step('restart: persistence from canonical Markdown', async () => {
    child = spawn(process.execPath, ['dist/server/index.js'], {
      env: {
        ...process.env,
        PORT: String(port),
        DATA_DIR: dataDir,
        NODE_ENV: 'production',
        LLAMA_BASE_URL: mockRef.current?.baseUrl ?? '',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    await waitForHealth(port);
    const res = await getJson(port, `/api/conversations/${conversationId}`);
    const body = res.body as { messages?: unknown[] };
    if (res.status !== 200 || body?.messages?.length !== 2) {
      throw new Error(`expected persisted conversation after restart, got ${res.status}`);
    }
    return 'conversation survived restart';
  });

  await step('delete conversation', async () => {
    const res = await requestWithMethod(port, 'DELETE', `/api/conversations/${conversationId}`);
    if (res.status !== 204) throw new Error(`expected 204, got ${res.status}`);
    const after = await getJson(port, `/api/conversations/${conversationId}`);
    if (after.status !== 404) throw new Error(`expected 404 after delete, got ${after.status}`);
  });

  await step('final clean shutdown', () => {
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
