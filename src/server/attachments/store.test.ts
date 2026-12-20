import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtemp, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AppError } from '../errors.js';
import { AttachmentStore, type AttachmentLimits } from './store.js';

const USER = '11111111-1111-1111-1111-111111111111';
const OTHER = '22222222-2222-2222-2222-222222222222';

const LIMITS: AttachmentLimits = {
  maxFileSize: 1024,
  maxPerMessage: 4,
  userQuotaBytes: 4096,
  inlineTextBytes: 128,
  pendingTtlMs: 60_000,
};

function streamOf(chunks: Buffer[]): AsyncIterable<Buffer> {
  return (async function* () {
    for (const c of chunks) yield c;
  })();
}

const TEXT = Buffer.from('the quick brown fox jumps over the lazy dog', 'utf8');

let root: string;
let store: AttachmentStore;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'chatglm-att-'));
  store = new AttachmentStore(root);
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe('attachment store (INV-28: ids are server-minted, filenames display-only)', () => {
  it('stores blob + meta.json with meta written last and a sanitized filename', async () => {
    const dto = await store.createFromStream(
      USER,
      '../../etc/passwd\u0000controlled.txt',
      streamOf([TEXT]),
      {},
      LIMITS,
    );
    expect(dto.kind).toBe('text');
    expect(dto.filename).toBe('../../etc/passwdcontrolled.txt');
    expect(dto.size).toBe(TEXT.length);
    const meta = await store.readMeta(USER, dto.id);
    expect(meta?.sha256).toMatch(/^[0-9a-f]{64}$/);
    // INV-28: the attachment directory is the minted uuid, never the name.
    const dir = join(root, USER, 'attachments');
    const entries = await readdir(dir);
    expect(entries).toEqual([dto.id]);
    const inner = await readdir(join(dir, dto.id));
    expect(inner.sort()).toEqual(['blob', 'meta.json']);
  });

  it('another user cannot read, delete, or link it (404 semantics)', async () => {
    const dto = await store.createFromStream(USER, 'a.txt', streamOf([TEXT]), {}, LIMITS);
    expect(await store.readMeta(OTHER, dto.id)).toBeNull();
    await expect(store.deletePending(OTHER, dto.id)).resolves.toBe(false);
    await expect(store.verifyPendingForSend(OTHER, [dto.id], LIMITS)).rejects.toThrowError(
      AppError,
    );
    // Hydration for the wrong owner yields the missing placeholder.
    const hydrated = await store.hydrate(OTHER, [dto.id]);
    expect(hydrated[0]).toMatchObject({ id: dto.id, missing: true });
  });

  it('enforces the size limit mid-stream and leaves no temp file or directory', async () => {
    const chunks = [Buffer.alloc(600, 0x61), Buffer.alloc(600, 0x62)];
    await expect(
      store.createFromStream(USER, 'big.txt', streamOf(chunks), {}, LIMITS),
    ).rejects.toThrowError(/size limit/);
    // Nothing survived: no attachment dir at all.
    const dir = join(root, USER, 'attachments');
    const entries = await readdir(dir);
    expect(entries).toEqual([]);
  });

  it('rejects unsupported content (SVG) without leaving a directory', async () => {
    const svg = Buffer.from('<svg xmlns="x"></svg>', 'utf8');
    await expect(
      store.createFromStream(USER, 'icon.svg', streamOf([svg]), {}, LIMITS),
    ).rejects.toThrowError(/SVG and HTML/);
    const entries = await readdir(join(root, USER, 'attachments'));
    expect(entries).toEqual([]);
  });

  it('enforces the per-user quota (QUOTA_EXCEEDED)', async () => {
    // Quota 1000 bytes: 600 + 300 fit; the next 300 does not.
    const small: AttachmentLimits = { ...LIMITS, userQuotaBytes: 1000 };
    await store.createFromStream(USER, 'a.txt', streamOf([Buffer.alloc(600, 0x78)]), {}, small);
    await store.createFromStream(USER, 'b.txt', streamOf([Buffer.alloc(300, 0x78)]), {}, small);
    await expect(
      store.createFromStream(USER, 'c.txt', streamOf([Buffer.alloc(300, 0x78)]), {}, small),
    ).rejects.toThrowError(/quota/);
    // The rejected upload is gone entirely.
    expect((await readdir(join(root, USER, 'attachments'))).length).toBe(2);
  });

  it('verifyPendingForSend: per-message limit, duplicates, and already-linked', async () => {
    const ids: string[] = [];
    for (let i = 0; i < LIMITS.maxPerMessage + 1; i++) {
      const dto = await store.createFromStream(USER, `f${i}.txt`, streamOf([TEXT]), {}, LIMITS);
      ids.push(dto.id);
    }
    await expect(store.verifyPendingForSend(USER, ids, LIMITS)).rejects.toThrowError(
      /At most 4 attachments/,
    );
    await expect(store.verifyPendingForSend(USER, [ids[0]!, ids[0]!], LIMITS)).rejects.toThrowError(
      /Duplicate/,
    );
    const metas = await store.verifyPendingForSend(USER, [ids[0]!, ids[1]!], LIMITS);
    await store.linkAll(USER, metas, 'conv-1', 'msg-1');
    // Now linked: cannot be reused.
    await expect(store.verifyPendingForSend(USER, [ids[0]!], LIMITS)).rejects.toThrowError(
      /already part of a message/,
    );
  });

  it('DELETE only while pending; linked attachments refuse', async () => {
    const dto = await store.createFromStream(USER, 'a.txt', streamOf([TEXT]), {}, LIMITS);
    await expect(store.deletePending(USER, dto.id)).resolves.toBe(true);
    const dto2 = await store.createFromStream(USER, 'b.txt', streamOf([TEXT]), {}, LIMITS);
    const metas = await store.verifyPendingForSend(USER, [dto2.id], LIMITS);
    await store.linkAll(USER, metas, 'conv-1', 'msg-1');
    await expect(store.deletePending(USER, dto2.id)).rejects.toThrowError(/cannot be deleted/);
  });

  it('startupMaintenance removes incomplete uploads (no meta.json)', async () => {
    const dto = await store.createFromStream(USER, 'a.txt', streamOf([TEXT]), {}, LIMITS);
    // Simulate a crash mid-upload: a directory with only a blob.
    const { mkdir, writeFile } = await import('node:fs/promises');
    const partial = join(root, USER, 'attachments', '33333333-3333-3333-3333-333333333333');
    await mkdir(partial, { recursive: true });
    await writeFile(join(partial, 'blob'), 'half');
    const stats = await store.startupMaintenance({
      limits: LIMITS,
      listConversations: async () => [],
      readConversation: async () => null,
    });
    expect(stats.incompleteRemoved).toBe(1);
    expect(stats.reconciled).toBe(0);
    // The complete attachment is untouched.
    expect(await store.readMeta(USER, dto.id)).not.toBeNull();
    await expect(stat(partial)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('startupMaintenance garbage-collects pending attachments past the TTL', async () => {
    const dto = await store.createFromStream(USER, 'a.txt', streamOf([TEXT]), {}, LIMITS);
    let now = Date.parse(new Date().toISOString());
    const stats = await store.startupMaintenance({
      limits: LIMITS,
      now: () => now,
      listConversations: async () => [],
      readConversation: async () => null,
    });
    expect(stats.pendingGc).toBe(0);
    now += LIMITS.pendingTtlMs + 1;
    const stats2 = await store.startupMaintenance({
      limits: LIMITS,
      now: () => now,
      listConversations: async () => [],
      readConversation: async () => null,
    });
    expect(stats2.pendingGc).toBe(1);
    expect(await store.readMeta(USER, dto.id)).toBeNull();
  });

  it('startupMaintenance reconciles links from the canonical Markdown (crash heal)', async () => {
    // The user message was persisted with an attachments attribute, but the
    // process crashed before linkAll ran.
    const dto = await store.createFromStream(USER, 'a.txt', streamOf([TEXT]), {}, LIMITS);
    const convId = '44444444-4444-4444-4444-444444444444';
    const msgId = '55555555-5555-5555-5555-555555555555';
    const stats = await store.startupMaintenance({
      limits: LIMITS,
      listConversations: async () => [{ id: convId, malformed: false }],
      readConversation: async () => [{ type: 'user', id: msgId, attachments: [dto.id] }],
    });
    expect(stats.reconciled).toBe(1);
    const meta = await store.readMeta(USER, dto.id);
    expect(meta?.conversationId).toBe(convId);
    expect(meta?.messageId).toBe(msgId);
  });

  it('removeConversationAttachments deletes only that conversation’s files', async () => {
    const a = await store.createFromStream(USER, 'a.txt', streamOf([TEXT]), {}, LIMITS);
    const b = await store.createFromStream(USER, 'b.txt', streamOf([TEXT]), {}, LIMITS);
    const metas = await store.verifyPendingForSend(USER, [a.id], LIMITS);
    await store.linkAll(USER, metas, 'conv-keep', 'msg-1');
    const metasB = await store.verifyPendingForSend(USER, [b.id], LIMITS);
    await store.linkAll(USER, metasB, 'conv-drop', 'msg-2');
    expect(await store.removeConversationAttachments(USER, 'conv-drop')).toBe(1);
    expect(await store.readMeta(USER, b.id)).toBeNull();
    expect(await store.readMeta(USER, a.id)).not.toBeNull();
  });

  it('hydrate: missing ids render as placeholders, never errors (contracts §7)', async () => {
    const dto = await store.createFromStream(USER, 'a.txt', streamOf([TEXT]), {}, LIMITS);
    const missing = '99999999-9999-9999-9999-999999999999';
    const hydrated = await store.hydrate(USER, [dto.id, missing]);
    expect(hydrated[0]).toMatchObject({ id: dto.id, filename: 'a.txt', missing: false });
    expect(hydrated[1]).toMatchObject({ id: missing, missing: true });
  });
});
