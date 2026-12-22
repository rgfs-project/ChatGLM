import { spawn, type ChildProcess } from 'node:child_process';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { networkInterfaces } from 'node:os';
import { join } from 'node:path';
import { createServer, type Server as NetServer } from 'node:net';
import { get } from 'node:http';
import { startMockProvider, type MockProvider } from '../src/server/providers/mock.js';

/**
 * E2E global setup: deterministic mock provider + the built server on an
 * ephemeral port with a temp DATA_DIR and open registration (each test
 * registers its own user). State is stashed on globalThis for the teardown.
 */

export const STATE_KEY = '__chatglm_e2e_state__';

export interface E2EState {
  server: ChildProcess;
  mock: MockProvider;
  /** Phase 13: a provider that always fails completions (provider-failure e2e). */
  failingMock: MockProvider;
  dataDir: string;
  baseUrl: string;
}

/**
 * Slow, deterministic stream: 12 chunks. The first chunk holds for 2.5 s so
 * the visual-regression screenshot can capture a mid-stream frame (reasoning
 * open, cursor, "Hello") with deterministic content; the second holds for
 * 800 ms so the cancel test has a wide, deterministic window after "part1";
 * the rest step ~120 ms.
 */
const E2E_SCRIPT = [
  { reasoning: 'thinking', delayMs: 40 },
  ...Array.from({ length: 12 }, (_, i) => ({
    content: i === 0 ? 'Hello' : i === 11 ? ' world' : ` part${i}`,
    delayMs: i === 0 ? 2500 : i === 1 ? 800 : 120,
  })),
];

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

function waitForHealth(hostPort: string, tries = 100): Promise<void> {
  return new Promise((resolve, reject) => {
    const attempt = (n: number) => {
      get(`http://${hostPort}/api/health`, (res) => {
        res.resume();
        if (res.statusCode === 200) resolve();
        else if (n < tries) setTimeout(() => attempt(n + 1), 100);
        else reject(new Error('server did not become healthy'));
      }).on('error', () => {
        if (n < tries) setTimeout(() => attempt(n + 1), 100);
        else reject(new Error('server did not become healthy'));
      });
    };
    attempt(0);
  });
}

/**
 * The browser must reach the server on a NON-loopback address: Chrome's
 * offline emulation (network drop tests) does not affect loopback
 * connections.
 */
function lanAddress(): string | null {
  for (const addrs of Object.values(networkInterfaces())) {
    for (const a of addrs ?? []) {
      if (a.family === 'IPv4' && !a.internal) return a.address;
    }
  }
  return null;
}

export default async function globalSetup(): Promise<void> {
  const dataDir = await mkdtemp(join(tmpdir(), 'chatglm-e2e-'));
  const mock = await startMockProvider({
    models: ['mock-model-a', 'mock-model-b'],
    script: E2E_SCRIPT,
  });
  // Phase 13: a deterministic always-failing provider (registered as
  // 'broken' in providers.json below).
  const failingMock = await startMockProvider({
    models: ['fail-model'],
    onRequest: (_req, res) => {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'provider exploded' } }));
    },
  });
  // Pre-write providers.json so the Phase 11 e2e provider is vision-capable
  // (the registry bootstraps only when the file is missing). The mock
  // accepts any OpenAI-shaped image content parts and ignores them.
  await mkdir(join(dataDir, '_system'), { recursive: true });
  await writeFile(
    join(dataDir, '_system', 'providers.json'),
    JSON.stringify(
      {
        providers: [
          {
            id: 'local',
            name: 'Local llama.cpp',
            kind: 'openai-compatible',
            baseUrl: mock.baseUrl,
            capabilities: { vision: true },
          },
          {
            id: 'broken',
            name: 'Broken provider',
            kind: 'openai-compatible',
            baseUrl: failingMock.baseUrl,
          },
        ],
      },
      null,
      2,
    ),
    'utf8',
  );
  const port = await freePort();
  const server = spawn(process.execPath, ['dist/server/index.js'], {
    env: {
      ...process.env,
      PORT: String(port),
      DATA_DIR: dataDir,
      // test, not production: the E2E server is reached over plain http on a
      // LAN address, where Chrome rejects Secure cookies (localhost would
      // accept them, but the network-drop tests need a non-loopback host).
      NODE_ENV: 'test',
      REGISTRATION_MODE: 'open',
      // Each test registers its own user; the coded production limits
      // would rate-limit the suite after three.
      AUTH_REGISTER_LIMIT: '1000',
      AUTH_LOGIN_LIMIT: '1000',
      AUTH_PASSWORD_LIMIT: '1000',
      LLAMA_BASE_URL: mock.baseUrl,
      GENERATION_CHECKPOINT_MS: '200',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  server.stdout?.on('data', () => {});
  server.stderr?.on('data', (c: Buffer) => process.stderr.write(`[e2e-server] ${c}`));
  await waitForHealth(`127.0.0.1:${port}`);

  const lan = lanAddress();
  let baseUrl = `http://127.0.0.1:${port}`;
  if (lan) {
    // Verify the LAN route works before using it (firewalls may block).
    try {
      await waitForHealth(`${lan}:${port}`, 10);
      baseUrl = `http://${lan}:${port}`;
    } catch {
      baseUrl = `http://127.0.0.1:${port}`;
    }
  }

  const state: E2EState = {
    server,
    mock,
    failingMock,
    dataDir,
    baseUrl,
  };
  // Visible to the workers (env) and the teardown (globalThis).
  process.env.E2E_BASE_URL = state.baseUrl;
  process.env.E2E_DATA_DIR = state.dataDir;
  (globalThis as Record<string, unknown>)[STATE_KEY] = state;
}
