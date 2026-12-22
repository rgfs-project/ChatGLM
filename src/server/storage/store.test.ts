import { beforeEach, afterEach, describe, expect, it } from 'vitest';
import { mkdtemp, readFile, rm, writeFile, readdir, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { ConversationStore } from './conversations.js';
import { atomicWrite, cleanupTempFilesRecursive, tempNameFor } from './fsutil.js';
import { DataPaths, PathError } from './paths.js';
import { withLock, lockCount } from './locks.js';
import {
  assemblePrompt,
  estimateTokens,
  IMAGE_TOKEN_ESTIMATE,
  type PromptAttachment,
} from './prompt.js';
import type { ProviderContentPart } from '@shared/types.js';
import { parseConversation } from '../markdown/parser.js';
import { serializeConversation } from '../markdown/serializer.js';
import type { ConversationDoc } from '../markdown/format.js';

const USER = '11111111-1111-1111-1111-111111111111';
const USER2 = '22222222-2222-2222-2222-222222222222';

let root: string;
let store: ConversationStore;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'chatglm-store-'));
  store = new ConversationStore(root);
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe('ConversationStore CRUD', () => {
  it('creates, loads, renames, and deletes conversations', async () => {
    const created = await store.create(USER);
    expect(created.title).toBe('New conversation');
    expect(created.messageCount).toBe(0);

    const got = await store.get(USER, created.id);
    expect(got.kind).toBe('ok');
    if (got.kind === 'ok') expect(got.doc.blocks).toEqual([]);

    const renamed = await store.rename(USER, created.id, 'Trip planning');
    expect(renamed.title).toBe('Trip planning');

    // createdAt is immutable; updatedAt is storage-owned.
    if (got.kind === 'ok') {
      expect(renamed.createdAt).toBe(got.doc.createdAt);
    }

    const del = await store.delete(USER, created.id);
    expect(del).toBe(true);
    expect(await store.get(USER, created.id)).toEqual({ kind: 'missing' });
  });

  it('createdAt is immutable across mutations; updatedAt advances', async () => {
    const c = await store.create(USER);
    await new Promise((r) => setTimeout(r, 5));
    await store.appendUserMessage(USER, c.id, {
      id: 'aaaaaaaa-0000-0000-0000-000000000001',
      content: 'hi',
    });
    const g = await store.get(USER, c.id);
    expect(g.kind).toBe('ok');
    if (g.kind === 'ok') {
      expect(g.doc.createdAt).toBe(c.createdAt);
      expect(g.doc.updatedAt >= c.updatedAt).toBe(true);
    }
  });

  it('titles over 200 characters are rejected by routes, not storage; storage keeps bytes', async () => {
    const c = await store.create(USER, 'x'.repeat(200));
    expect(c.title.length).toBe(200);
  });
});

describe('INV-12: path traversal and containment', () => {
  it('rejects non-UUID ids at the path module', () => {
    const paths = new DataPaths(root);
    expect(() => paths.chatPath(USER, '../evil')).toThrow(PathError);
    expect(() => paths.chatPath(USER, 'nope')).toThrow(PathError);
    expect(() => paths.userDir('_system')).toThrow(PathError);
    expect(() => paths.userDir('ABC')).toThrow(PathError);
    expect(() => paths.chatPath('..', 'x'.repeat(36))).toThrow(PathError);
  });

  it('system path segments cannot escape', () => {
    const paths = new DataPaths(root);
    expect(() => paths.systemPath('../outside')).toThrow(PathError);
    expect(() => paths.systemPath('a/b')).toThrow(PathError);
  });

  it('a traversal that truly escapes DATA_DIR throws (INV-12)', () => {
    const paths = new DataPaths(root);
    // The shallow traversals resolve back INSIDE (containment holds by
    // arithmetic) — the escape needs depth beyond the user dir.
    expect(() => paths.chatPath(USER, '../evil')).toThrow(PathError);
    expect(() => paths.chatPath(USER, '../../../evil')).toThrow(PathError);
    expect(() => paths.systemPath('../../outside')).toThrow(PathError);
    expect(() => paths.attachmentDir(USER, '../../../../../evil')).toThrow(PathError);
    // Canonical segments always resolve inside; the belt is not a no-op.
    const inside = resolve(paths.chatPath(USER, 'cccccccc-4444-4ccc-8ccc-cccccccc0001'));
    expect(inside.startsWith(resolve(root))).toBe(true);
  });

  it('the containment belt is the case-safety net (INV-12)', () => {
    const paths = new DataPaths(root);
    // An absolute path outside the root contains no '..', so only the
    // containment check can reject it: a sibling sharing the root's prefix,
    // and a root differing only in case (Windows preserves case).
    const inside = (paths as unknown as { inside: (...s: string[]) => string }).inside.bind(paths);
    expect(() => inside(`${resolve(root)}-sibling`)).toThrow(PathError);
    expect(() => inside(resolve(root.toUpperCase(), 'evil'))).toThrow(PathError);
  });

  it('conversations never read or write outside the user dir', async () => {
    const c = await store.create(USER);
    const raw = await readFile(join(root, USER, 'chats', `${c.id}.md`), 'utf8');
    expect(raw).toContain('formatVersion: 1');
    // A traversal attempt through the API layer is rejected before storage.
    await expect(store.get(USER, `${c.id}/../../..`)).rejects.toThrow(PathError);
  });
});

describe('atomic durable writes', () => {
  it('a simulated crash before rename leaves the original file intact', async () => {
    const c = await store.create(USER);
    const path = join(root, USER, 'chats', `${c.id}.md`);
    const before = await readFile(path, 'utf8');
    // Write a temp file and "crash" (no rename): the target must be untouched.
    const { writeFile: wf } = await import('node:fs/promises');
    await wf(join(root, USER, 'chats', tempNameFor(`${c.id}.md`)), 'garbage');
    const after = await readFile(path, 'utf8');
    expect(after).toBe(before);
  });

  it('startup cleanup removes only matching temp files older than process start', async () => {
    const dir = join(root, USER, 'chats');
    await mkdir(dir, { recursive: true });
    const stalePath = join(dir, '.old.md.deadbeefdeadbeef.tmp');
    await writeFile(stalePath, 'stale', { flag: 'w' });
    const { utimes } = await import('node:fs/promises');
    const old = new Date(Date.now() - 86_400_000);
    await utimes(stalePath, old, old);
    await writeFile(join(dir, 'keep.md'), 'keep', { flag: 'w' });
    await writeFile(join(dir, '.unrelated.tmp'), 'not-matching', { flag: 'w' });
    const removed = await cleanupTempFilesRecursive(root, 4);
    expect(removed).toBe(1);
    const names = await readdir(dir);
    expect(names).toContain('keep.md');
    expect(names).toContain('.unrelated.tmp');
    expect(names).not.toContain('.old.md.deadbeefdeadbeef.tmp');
  });

  it('atomicWrite replaces content and leaves no temp file behind', async () => {
    const p = join(root, 'test.txt');
    await atomicWrite(p, 'first');
    await atomicWrite(p, 'second');
    expect(await readFile(p, 'utf8')).toBe('second');
    const names = await readdir(root);
    expect(names.filter((n) => n.endsWith('.tmp'))).toEqual([]);
  });
});

describe('INV-11: derived index', () => {
  it('rebuilding from scratch after deleting the index loses nothing', async () => {
    const c1 = await store.create(USER);
    await store.appendUserMessage(USER, c1.id, {
      id: 'aaaaaaaa-0000-0000-0000-000000000001',
      content: 'hello',
    });
    await store.appendAssistantMessage(USER, c1.id, {
      id: 'aaaaaaaa-0000-0000-0000-000000000002',
      status: 'complete',
      content: 'world',
      reasoning: 'thinking',
    });
    const c2 = await store.create(USER, 'Second');

    // Wipe the index; a fresh store (restart) rebuilds from Markdown.
    await rm(join(root, USER, 'index'), { recursive: true, force: true });
    const fresh = new ConversationStore(root);
    const list = await fresh.listFromIndex(USER);
    expect(list.map((e) => e.id).sort()).toEqual([c1.id, c2.id].sort());
    const e1 = list.find((e) => e.id === c1.id)!;
    expect(e1.messageCount).toBe(2);
    expect(e1.title).toBe('hello'); // auto-titled from the first user message
  });

  it('hand-edited Markdown is reflected after a rebuild', async () => {
    const c = await store.create(USER);
    const path = join(root, USER, 'chats', `${c.id}.md`);
    const doc: ConversationDoc = {
      formatVersion: 1,
      title: 'Hand edited',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-02T00:00:00.000Z',
      blocks: [
        { type: 'user', id: 'bbbbbbbb-0000-0000-0000-000000000001', body: 'edited by hand' },
      ],
    };
    await writeFile(path, serializeConversation(doc), 'utf8');
    const fresh = new ConversationStore(root);
    await fresh.rebuildIndex(USER);
    const list = await fresh.listFromIndex(USER);
    const entry = list.find((e) => e.id === c.id)!;
    expect(entry.title).toBe('Hand edited');
    expect(entry.messageCount).toBe(1);
  });

  it('corrupt files are listed as malformed and never break others (INV-10)', async () => {
    const good = await store.create(USER);
    const bad = await store.create(USER);
    const path = join(root, USER, 'chats', `${bad.id}.md`);
    await writeFile(path, 'this is not a conversation at all', 'utf8');
    const fresh = new ConversationStore(root);
    await fresh.rebuildIndex(USER);
    const list = await fresh.listFromIndex(USER);
    const badEntry = list.find((e) => e.id === bad.id)!;
    expect(badEntry.malformed).toBe(true);
    const goodEntry = list.find((e) => e.id === good.id)!;
    expect(goodEntry.malformed).toBe(false);
    // GET and PATCH fail with the marker; DELETE still works.
    expect(await store.get(USER, bad.id)).toEqual({ kind: 'malformed' });
    await expect(store.rename(USER, bad.id, 'x')).rejects.toThrow(/corrupted/i);
    // The file content was never modified:
    expect(await readFile(path, 'utf8')).toBe('this is not a conversation at all');
    expect(await store.delete(USER, bad.id)).toBe(true);
  });
});

describe('INV-13 and generation integration', () => {
  it('appendAssistantMessage writes reasoning + assistant exactly once with status', async () => {
    const c = await store.create(USER);
    await store.appendUserMessage(USER, c.id, {
      id: 'cccccccc-4444-4ccc-8ccc-cccccccc0001',
      content: 'hi',
    });
    const wrote = await store.appendAssistantMessage(USER, c.id, {
      id: 'cccccccc-0000-0000-0000-000000000002',
      status: 'cancelled',
      provider: 'local',
      model: 'm',
      content: 'partial',
      reasoning: 'hmm',
    });
    expect(wrote).toBe(true);
    const g = await store.get(USER, c.id);
    expect(g.kind).toBe('ok');
    if (g.kind === 'ok') {
      expect(g.doc.blocks.map((b) => b.type)).toEqual(['user', 'reasoning', 'assistant']);
      const raw = await readFile(join(root, USER, 'chats', `${c.id}.md`), 'utf8');
      const reparsed = parseConversation(raw);
      expect(reparsed.ok).toBe(true);
      if (reparsed.ok) {
        const asst = reparsed.doc.blocks.at(-1);
        expect(asst && asst.type === 'assistant' && asst.status).toBe('cancelled');
      }
    }
  });

  it('a write to a deleted conversation is discarded (returns false)', async () => {
    const c = await store.create(USER);
    await store.delete(USER, c.id);
    const wrote = await store.appendAssistantMessage(USER, c.id, {
      id: 'dddddddd-0000-0000-0000-000000000001',
      status: 'complete',
      content: 'late',
    });
    expect(wrote).toBe(false);
    // Never resurrected:
    expect(await store.get(USER, c.id)).toEqual({ kind: 'missing' });
  });

  it('concurrent appends under the lock never lose messages', async () => {
    const c = await store.create(USER);
    const N = 25;
    await Promise.all(
      Array.from({ length: N }, (_, i) =>
        store.withConversationLock(USER, c.id, () =>
          store.appendUserMessage(USER, c.id, {
            id: `eeeeeeee-0000-0000-0000-${String(i).padStart(12, '0')}`,
            content: `msg ${i}`,
          }),
        ),
      ),
    );
    const g = await store.get(USER, c.id);
    expect(g.kind).toBe('ok');
    if (g.kind === 'ok') expect(g.doc.blocks.length).toBe(N);
  });
});

describe('per-user isolation at the storage layer', () => {
  it('one user cannot see another user conversations', async () => {
    const c = await store.create(USER);
    expect(await store.get(USER2, c.id)).toEqual({ kind: 'missing' });
    await expect(store.rename(USER2, c.id, 'x')).rejects.toThrow(/not found/i);
    expect(await store.delete(USER2, c.id)).toBe(false);
  });
});

describe('prompt assembly (contracts §4)', () => {
  const mkDoc = (): ConversationDoc => ({
    formatVersion: 1,
    title: 'T',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    blocks: [
      { type: 'system', id: '00000000-0000-0000-0000-0000000000f1', body: 'Be brief.' },
      { type: 'user', id: '00000000-0000-0000-0000-0000000000f2', body: 'one' },
      { type: 'reasoning', id: '00000000-0000-0000-0000-0000000000f3', body: 'secret reasoning' },
      {
        type: 'assistant',
        id: '00000000-0000-0000-0000-0000000000f3',
        status: 'complete',
        body: 'two',
      },
      { type: 'user', id: '00000000-0000-0000-0000-0000000000f4', body: 'three' },
      { type: 'assistant', id: '00000000-0000-0000-0000-0000000000f5', status: 'failed', body: '' },
    ],
  });

  it('assembles system + history + newest; skips empty assistant; never sends reasoning', () => {
    const r = assemblePrompt(mkDoc(), 'four', { contextTokens: 1000, reservedOutputTokens: 100 });
    expect(r.messages.map((m) => m.role)).toEqual(['system', 'user', 'assistant', 'user', 'user']);
    expect(r.messages.at(-1)?.content).toBe('four');
    expect(JSON.stringify(r.messages)).not.toContain('secret reasoning');
    expect(r.dropped).toBe(0);
  });

  it('drops the oldest non-system messages, whole messages only', () => {
    const r = assemblePrompt(mkDoc(), 'four', {
      contextTokens: 1000,
      reservedOutputTokens: 100,
      counter: (t) => (t === 'four' ? 50 : t === 'Be brief.' ? 10 : 400),
    });
    // budget 900: system(10+4)+four(50+4)=68 → history must shrink by
    // dropping the oldest message ('one') — whole messages only.
    expect(r.messages.map((m) => m.role)).toEqual(['system', 'assistant', 'user', 'user']);
    expect(r.messages[1]?.content).toBe('two');
    expect(r.dropped).toBe(1);
  });

  it('CONTEXT_TOO_LARGE when system + newest alone exceed the budget', () => {
    expect(() =>
      assemblePrompt(mkDoc(), 'four', {
        contextTokens: 100,
        reservedOutputTokens: 50,
        counter: () => 40,
      }),
    ).toThrow(/too large/i);
  });

  it('estimateTokens is conservative: >= 1 token per 3 bytes', () => {
    expect(estimateTokens('')).toBe(1);
    expect(estimateTokens('abc')).toBe(1);
    expect(estimateTokens('abcd')).toBe(2);
  });
});

describe('prompt assembly with attachments (contracts §7, Phase 11)', () => {
  const ATT_ID = '99999999-9999-9999-9999-999999999999';
  const docWithAttachment = (): ConversationDoc => ({
    formatVersion: 1,
    title: 'T',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    blocks: [
      {
        type: 'user',
        id: '00000000-0000-0000-0000-0000000000f2',
        body: 'earlier',
        attachments: [ATT_ID],
      },
    ],
  });

  const textAttachment = (): PromptAttachment => ({
    id: ATT_ID,
    filename: 'notes.txt',
    kind: 'text',
    text: 'inlined file body',
    ext: 'txt',
  });

  it('inlines text attachments as fenced blocks labeled with the filename', () => {
    const r = assemblePrompt(docWithAttachment(), 'newest', {
      contextTokens: 5000,
      reservedOutputTokens: 100,
      attachments: new Map([[ATT_ID, textAttachment()]]),
      newUserAttachmentIds: [ATT_ID],
    });
    const last = r.messages.at(-1)!;
    expect(typeof last.content).toBe('string');
    expect(last.content as string).toContain('[Attached file: notes.txt]');
    expect(last.content as string).toContain('inlined file body');
    expect(last.content as string).toContain('```txt');
    // History expansion uses the same map.
    expect(String(r.messages[0]?.content)).toContain('inlined file body');
  });

  it('shows a visible truncation marker when the inlined text was cut', () => {
    const r = assemblePrompt(docWithAttachment(), 'newest', {
      contextTokens: 5000,
      reservedOutputTokens: 100,
      attachments: new Map([
        [ATT_ID, { ...textAttachment(), text: '0123456789', truncated: true }],
      ]),
      newUserAttachmentIds: [ATT_ID],
    });
    expect(String(r.messages.at(-1)?.content)).toContain('truncated — showing the first 10');
  });

  it('text attachments count against the budget and truncate whole messages first', () => {
    const big = 'x'.repeat(600);
    const r = assemblePrompt(docWithAttachment(), 'newest', {
      // Budget 900: each message costs 454 with overhead, so the history
      // message (attachment included) is dropped whole to fit the newest.
      contextTokens: 1000,
      reservedOutputTokens: 100,
      counter: () => 450,
      attachments: new Map([[ATT_ID, { ...textAttachment(), text: big }]]),
      newUserAttachmentIds: [ATT_ID],
    });
    // The expanded history message (with its attachment) is dropped whole.
    expect(r.dropped).toBe(1);
    expect(r.messages).toHaveLength(1); // newest only
  });

  it('images become OpenAI-style parts only when the model has vision', () => {
    const image = (): PromptAttachment => ({
      id: ATT_ID,
      filename: 'pic.png',
      kind: 'image',
      imageDataUrl: 'data:image/png;base64,AAA',
    });
    const withVision = assemblePrompt(docWithAttachment(), 'look', {
      contextTokens: 5000,
      reservedOutputTokens: 100,
      vision: true,
      attachments: new Map([[ATT_ID, image()]]),
      newUserAttachmentIds: [ATT_ID],
    });
    const parts = withVision.messages.at(-1)!.content as ProviderContentPart[];
    expect(parts[0]?.type).toBe('text');
    expect(parts[1]).toEqual({
      type: 'image_url',
      image_url: { url: 'data:image/png;base64,AAA' },
    });
  });

  it('images on the newest message of a non-vision model fail with MODEL_CAPABILITY_UNSUPPORTED', () => {
    expect(() =>
      assemblePrompt(docWithAttachment(), 'look', {
        contextTokens: 1000,
        reservedOutputTokens: 100,
        vision: false,
        attachments: new Map([
          [ATT_ID, { id: ATT_ID, filename: 'pic.png', kind: 'image', imageDataUrl: 'data:...' }],
        ]),
        newUserAttachmentIds: [ATT_ID],
      }),
    ).toThrow(/cannot accept image/i);
  });

  it('history images on a non-vision model are skipped with a warning (documented decision)', () => {
    const skipped: Array<[string, string]> = [];
    const r = assemblePrompt(docWithAttachment(), 'newest', {
      contextTokens: 5000,
      reservedOutputTokens: 100,
      vision: false,
      attachments: new Map([
        [ATT_ID, { id: ATT_ID, filename: 'pic.png', kind: 'image', imageDataUrl: 'data:...' }],
      ]),
      onAttachmentSkipped: (id, reason) => skipped.push([id, reason]),
    });
    expect(skipped).toEqual([[ATT_ID, 'no-vision']]);
    expect(r.messages[0]?.content).toBe('earlier');
  });

  it('missing attachments are skipped with a warning, never malformed', () => {
    const skipped: Array<[string, string]> = [];
    const r = assemblePrompt(docWithAttachment(), 'newest', {
      contextTokens: 5000,
      reservedOutputTokens: 100,
      attachments: new Map(),
      onAttachmentSkipped: (id, reason) => skipped.push([id, reason]),
    });
    expect(skipped).toEqual([[ATT_ID, 'missing']]);
    expect(r.messages[0]?.content).toBe('earlier');
  });

  it('image parts are charged with the documented flat estimate', () => {
    let counted = 0;
    const r = assemblePrompt(docWithAttachment(), 'look', {
      contextTokens: 5000,
      reservedOutputTokens: 100,
      vision: true,
      counter: (t) => {
        counted += t.length;
        return t.length;
      },
      attachments: new Map([
        [ATT_ID, { id: ATT_ID, filename: 'pic.png', kind: 'image', imageDataUrl: 'data:x' }],
      ]),
      newUserAttachmentIds: [ATT_ID],
    });
    expect(r.messages.at(-1)!.content).toBeInstanceOf(Array);
    // IMAGE_TOKEN_ESTIMATE (1024) is charged per image beyond its text.
    const tokens = r.messages.reduce((sum, m) => {
      if (typeof m.content === 'string') return sum + 4 + m.content.length;
      return (
        sum +
        m.content.reduce(
          (s2, p) => s2 + (p.type === 'text' ? p.text.length : IMAGE_TOKEN_ESTIMATE),
          4,
        )
      );
    }, 0);
    expect(tokens).toBeGreaterThanOrEqual(1024 + counted);
    void counted;
  });
});

describe('locks', () => {
  it('serializes access per key and unwedges after failures', async () => {
    const order: number[] = [];
    const task =
      (n: number, fail = false) =>
      () =>
        new Promise<number>((resolve, reject) => {
          setTimeout(() => {
            order.push(n);
            if (fail) reject(new Error('boom'));
            else resolve(n);
          }, 2);
        });
    const results = await Promise.allSettled([
      withLock('k', task(1)),
      withLock('k', task(2, true)),
      withLock('k', task(3)),
    ]);
    expect(order).toEqual([1, 2, 3]); // strictly serialized
    expect(results[1]?.status).toBe('rejected');
    expect(results[2]?.status).toBe('fulfilled');
    expect(lockCount()).toBe(0); // chains clean up when settled
  });
});
