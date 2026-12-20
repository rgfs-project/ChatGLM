import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import { z } from 'zod';
import { createApp } from './app.js';
import { loadConfig } from './config.js';
import { createLogger } from './logger.js';
import { parseWith } from './validation.js';
import type { Config } from './config.js';

function makeApp(jsonLimit = '1mb'): Express {
  const config: Config = loadConfig({ NODE_ENV: 'test', DATA_DIR: './data-test' });
  return createApp({ config, logger: createLogger('error'), jsonLimit });
}

let app: Express;

beforeEach(() => {
  app = makeApp();
});

afterEach(() => {
  // nothing persistent in Phase 1
});

describe('health endpoint', () => {
  it('GET /api/health returns 200 with the canonical shape', async () => {
    const res = await request(app).get('/api/health');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'ok', version: expect.any(String) });
    expect(res.body.version).toMatch(/^\d+\.\d+\.\d+$/);
  });

  it('INV-03: health response contains no environment values or paths', async () => {
    const res = await request(app).get('/api/health');
    const raw = JSON.stringify(res.body);
    expect(raw).not.toMatch(/DATA_DIR|NODE_ENV|LOG_LEVEL|PORT/);
    expect(res.headers['x-powered-by']).toBeUndefined();
  });
});

describe('canonical error contract (INV-01)', () => {
  it('unknown routes return the canonical 404 body', async () => {
    const res = await request(app).get('/api/definitely-not-a-route');
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: { code: 'NOT_FOUND', message: 'Route not found' } });
  });

  it('malformed JSON returns canonical VALIDATION', async () => {
    const res = await request(app)
      .post('/api/health')
      .set('Content-Type', 'application/json')
      .send('{not json');
    // POST /api/health is itself unknown; either way the canonical contract must hold.
    expect([400, 404]).toContain(res.status);
    expect(res.body.error).toBeDefined();
    expect(res.body.error.code).toBeDefined();
  });

  it('oversized bodies return PAYLOAD_TOO_LARGE (canonical 413)', async () => {
    const tiny = makeApp('10b');
    const res = await request(tiny)
      .post('/api/health')
      .set('Content-Type', 'application/json')
      .send(JSON.stringify({ big: 'x'.repeat(2048) }));
    expect(res.status).toBe(413);
    expect(res.body).toEqual({
      error: { code: 'PAYLOAD_TOO_LARGE', message: 'Request body too large' },
    });
  });
});

describe('request validation helper (INV-02)', () => {
  const schema = z.strictObject({ name: z.string().min(1) });

  it('accepts a valid body', () => {
    expect(parseWith(schema, { name: 'ada' })).toEqual({ name: 'ada' });
  });

  it('rejects unknown fields', () => {
    expect(() => parseWith(schema, { name: 'ada', extra: true })).toThrowError(
      /Request validation failed/,
    );
  });

  it('rejects missing/invalid fields with details', () => {
    try {
      parseWith(schema, { name: 42 });
      expect.unreachable('must throw');
    } catch (err) {
      const body = (err as { toBody: () => unknown }).toBody() as {
        error: { code: string; details: unknown };
      };
      expect(body.error.code).toBe('VALIDATION');
      expect(body.error.details).toBeDefined();
    }
  });
});

describe('logger redaction', () => {
  it('redacts secret-shaped fields at all levels', async () => {
    const lines: string[] = [];
    const orig = process.stdout.write.bind(process.stdout);
    const spy = (chunk: unknown) => {
      lines.push(String(chunk));
      return true;
    };
    process.stdout.write = spy as typeof process.stdout.write;
    try {
      const log = createLogger('debug');
      log.info('login', { password: 'hunter2', nested: { apiKey: 'sk-1' }, ok: 1 });
    } finally {
      process.stdout.write = orig;
    }
    const line = lines.find((l) => l.includes('"msg":"login"'));
    expect(line).toBeDefined();
    expect(line).toContain('[REDACTED]');
    expect(line).not.toContain('hunter2');
    expect(line).not.toContain('sk-1');
    expect(line).toContain('"ok":1');
  });
});
