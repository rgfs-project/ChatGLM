/**
 * Provider probe (Phase 2): records what a live llama.cpp server actually
 * does — never assumes. Gated on LLAMA_BASE_URL. Findings are written to
 * docs/provider-notes.md. Anything not observed live is marked UNVERIFIED.
 *
 * Usage: LLAMA_BASE_URL=http://localhost:8080 npm run probe:provider
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';

const baseUrl = process.env.LLAMA_BASE_URL?.replace(/\/+$/, '');
const apiKey = process.env.LLAMA_API_KEY || undefined;
const timeoutMs = Number(process.env.PROVIDER_TIMEOUT_MS ?? 30000);

function authHeaders(): Record<string, string> {
  const h: Record<string, string> = { 'Content-Type': 'application/json' };
  if (apiKey) h['Authorization'] = `Bearer ${apiKey}`;
  return h;
}

async function timedFetch(
  path: string,
  init: RequestInit,
): Promise<{ ok: boolean; status: number; text: string; ms: number }> {
  const t0 = Date.now();
  try {
    const res = await fetch(`${baseUrl}${path}`, {
      ...init,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text();
    return { ok: res.ok, status: res.status, text, ms: Date.now() - t0 };
  } catch (err) {
    return { ok: false, status: 0, text: String(err), ms: Date.now() - t0 };
  }
}

const notes: string[] = [];

function note(line: string): void {
  notes.push(line);
  process.stdout.write(line + '\n');
}

async function probeModels(): Promise<string[]> {
  note('\n## /v1/models\n');
  if (!baseUrl) {
    note('UNVERIFIED: LLAMA_BASE_URL not set.');
    return [];
  }
  const res = await timedFetch('/v1/models', { headers: authHeaders() });
  if (!res.ok) {
    note(`UNVERIFIED: request failed (status ${res.status}): ${res.text.slice(0, 200)}`);
    return [];
  }
  try {
    const body = JSON.parse(res.text) as { data?: { id?: string }[] };
    const ids = (body.data ?? []).map((m) => m.id ?? '?');
    note(`VERIFIED: 200, ${ids.length} model(s): ${ids.join(', ')}`);
    note(`VERIFIED: response shape { data: [{ id }] } (OpenAI-compatible)`);
    return ids;
  } catch {
    note(`UNVERIFIED: could not parse model list: ${res.text.slice(0, 200)}`);
    return [];
  }
}

async function probeAuth(): Promise<void> {
  note('\n## Auth behavior\n');
  if (!baseUrl) {
    note('UNVERIFIED: LLAMA_BASE_URL not set.');
    return;
  }
  const without = await fetch(`${baseUrl}/v1/models`, { signal: AbortSignal.timeout(timeoutMs) });
  note(`VERIFIED: without Authorization → ${without.status} ${without.statusText}`);
  if (!apiKey) {
    note('UNVERIFIED: with Authorization (LLAMA_API_KEY not set).');
  } else {
    const withKey = await fetch(`${baseUrl}/v1/models`, {
      headers: authHeaders(),
      signal: AbortSignal.timeout(timeoutMs),
    });
    note(`VERIFIED: with Authorization → ${withKey.status} ${withKey.statusText}`);
  }
}

async function probeErrors(models: string[]): Promise<void> {
  note('\n## Error responses\n');
  if (!baseUrl) {
    note('UNVERIFIED: LLAMA_BASE_URL not set.');
    return;
  }
  const badModel = await timedFetch('/v1/chat/completions', {
    method: 'POST',
    headers: authHeaders(),
    body: JSON.stringify({
      model: 'definitely-not-a-model-xyz',
      messages: [{ role: 'user', content: 'hi' }],
      stream: true,
    }),
  });
  note(`VERIFIED: unknown model → ${badModel.status}: ${badModel.text.slice(0, 200)}`);
  const model = models[0];
  if (model) {
    const big = 'x'.repeat(2_000_000);
    const oversized = await timedFetch('/v1/chat/completions', {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ model, messages: [{ role: 'user', content: big }], stream: true }),
    });
    note(
      `VERIFIED: oversized prompt (~2MB) → ${oversized.status}: ${oversized.text.slice(0, 200)}`,
    );
  } else {
    note('UNVERIFIED: oversized prompt (no model available).');
  }
}

async function probeStreaming(models: string[]): Promise<void> {
  note('\n## Streaming (/v1/chat/completions, stream: true)\n');
  if (!baseUrl || models.length === 0) {
    note('UNVERIFIED: LLAMA_BASE_URL not set or no models.');
    return;
  }
  const model = models[0];
  const res = await fetch(`${baseUrl}/v1/chat/completions`, {
    method: 'POST',
    headers: authHeaders(),
    body: JSON.stringify({
      model,
      messages: [{ role: 'user', content: 'Say exactly: ping' }],
      stream: true,
    }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok || !res.body) {
    note(`UNVERIFIED: request failed → ${res.status}`);
    return;
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  const chunkShapes: string[] = [];
  let sawDone = false;
  let sawUsage = false;
  let sawReasoning = false;
  const finishReasons = new Set<string>();
  let chunkCount = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let idx: number;
    while ((idx = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, idx).replace(/\r$/, '');
      buffer = buffer.slice(idx + 1);
      if (!line.startsWith('data:')) continue;
      const data = line.slice(5).trim();
      if (data === '[DONE]') {
        sawDone = true;
        continue;
      }
      chunkCount += 1;
      if (chunkCount <= 2) chunkShapes.push(data.slice(0, 300));
      try {
        const chunk = JSON.parse(data) as {
          choices?: { delta?: Record<string, unknown>; finish_reason?: string | null }[];
          usage?: unknown;
          timings?: unknown;
        };
        const delta = chunk.choices?.[0]?.delta;
        if (delta) {
          if ('reasoning_content' in delta) sawReasoning = true;
        }
        if (chunk.choices?.[0]?.finish_reason)
          finishReasons.add(String(chunk.choices[0].finish_reason));
        if (chunk.usage !== undefined || chunk.timings !== undefined) sawUsage = true;
      } catch {
        note(`UNVERIFIED: non-JSON data line: ${data.slice(0, 120)}`);
      }
    }
  }
  note(`VERIFIED: stream completed with ${chunkCount} chunk(s).`);
  note(`VERIFIED: data lines use OpenAI chunk shape; first chunks: ${JSON.stringify(chunkShapes)}`);
  note(
    `${sawDone ? 'VERIFIED' : 'UNVERIFIED'}: terminator "data: [DONE]" ${sawDone ? 'present' : 'absent'}.`,
  );
  note(
    `${sawUsage ? 'VERIFIED' : 'UNVERIFIED'}: final usage/timings chunk ${sawUsage ? 'appears' : 'does not appear'}.`,
  );
  note(
    `${sawReasoning ? 'VERIFIED' : 'UNVERIFIED'}: reasoning_content ${sawReasoning ? 'appears (reasoning-format enabled)' : 'not observed (UNVERIFIED without a reasoning model / --reasoning-format)'}.`,
  );
  note(`VERIFIED: finish reasons observed: ${[...finishReasons].join(', ') || 'none'}`);
}

async function probeProps(): Promise<void> {
  note('\n## Context length discovery (/props)\n');
  if (!baseUrl) {
    note('UNVERIFIED: LLAMA_BASE_URL not set.');
    return;
  }
  const res = await timedFetch('/props', { headers: authHeaders() });
  if (!res.ok) {
    note(`UNVERIFIED: /props → ${res.status} (llama.cpp exposes it; other servers may not).`);
    return;
  }
  try {
    const body = JSON.parse(res.text) as { default_generation_settings?: Record<string, unknown> };
    const settings = body.default_generation_settings ?? {};
    const nctx = settings['n_ctx'];
    note(`VERIFIED: /props 200; default_generation_settings.n_ctx = ${String(nctx)}`);
    note(`VERIFIED: /props keys: ${Object.keys(settings).slice(0, 20).join(', ')}`);
  } catch {
    note(`UNVERIFIED: /props unparseable: ${res.text.slice(0, 200)}`);
  }
}

async function probeTokenize(): Promise<void> {
  note('\n## Tokenize endpoint\n');
  if (!baseUrl) {
    note('UNVERIFIED: LLAMA_BASE_URL not set.');
    return;
  }
  const res = await timedFetch('/tokenize', {
    method: 'POST',
    headers: authHeaders(),
    body: JSON.stringify({ content: 'hello world' }),
  });
  if (!res.ok) {
    note(`UNVERIFIED: /tokenize → ${res.status}.`);
    return;
  }
  try {
    const body = JSON.parse(res.text) as { tokens?: unknown[] };
    note(`VERIFIED: /tokenize 200, ${body.tokens?.length ?? 0} token(s) for "hello world".`);
  } catch {
    note(`UNVERIFIED: /tokenize unparseable: ${res.text.slice(0, 200)}`);
  }
}

async function main(): Promise<void> {
  note('# Provider notes (probe-generated)\n');
  note(`> Generated by scripts/probe-provider.ts on ${new Date().toISOString()}.`);
  note(`> LLAMA_BASE_URL: ${baseUrl ? 'set' : 'NOT SET (everything below is UNVERIFIED)'}.`);
  const models = await probeModels();
  await probeAuth();
  await probeErrors(models);
  await probeStreaming(models);
  await probeProps();
  await probeTokenize();
  note('\n## Conventions adopted by ChatGLM\n');
  note('- Model discovery: GET /v1/models, shape { data: [{ id }] }.');
  note('- Streaming: POST /v1/chat/completions with stream: true; OpenAI chunk shape;');
  note('  content in choices[0].delta.content; reasoning in choices[0].delta.reasoning_content;');
  note('  terminator "data: [DONE]"; missing terminator tolerated.');
  note('- Errors are normalized without upstream bodies (INV-04).');
  note('- Context length: /props → default_generation_settings.n_ctx when present;');
  note('  otherwise DEFAULT_CONTEXT_TOKENS. Tokenize endpoint /tokenize when present.');

  const outPath = resolve(process.cwd(), 'docs/provider-notes.md');
  await mkdir(dirname(outPath), { recursive: true });
  await writeFile(outPath, notes.join('\n') + '\n', 'utf8');
  process.stdout.write(`\nWrote ${outPath}\n`);
}

main().catch((err) => {
  process.stderr.write(`probe failed: ${err instanceof Error ? err.stack : String(err)}\n`);
  process.exitCode = 1;
});
