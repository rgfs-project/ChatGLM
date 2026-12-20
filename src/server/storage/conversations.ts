import { mkdir, readdir, readFile, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { ErrorCode } from '@shared/errors.js';
import { AppError } from '../errors.js';
import { uuid, nowIso } from '../util.js';
import {
  type Block,
  type ConversationDoc,
  type AssistantStatus,
  autoTitle,
} from '../markdown/format.js';
import { parseConversation } from '../markdown/parser.js';
import { serializeConversation } from '../markdown/serializer.js';
import { DataPaths } from './paths.js';
import { atomicWrite } from './fsutil.js';
import { attachmentLockKey, conversationLockKey, indexQueueKey, withLock } from './locks.js';

/** Malformed conversation marker (contracts §3.7). */
export interface ConversationListItem {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  messageCount: number;
  malformed: boolean;
}

export interface LoadedConversation {
  doc: ConversationDoc;
}

export interface AppendUserMessage {
  id: string;
  content: string;
  attachments?: string[];
}

export interface AppendAssistantMessage {
  id: string;
  status: AssistantStatus;
  provider?: string;
  model?: string;
  content: string;
  reasoning?: string;
}

type IndexEntry = ConversationListItem;

const DEFAULT_TITLE = 'New conversation';

/**
 * Canonical Markdown conversation storage under `data/<user>/chats/`
 * with a derived, rebuildable index (contracts §1–§4).
 */
export class ConversationStore {
  readonly paths: DataPaths;
  private readonly dirtyIndex = new Set<string>();

  constructor(rootDir: string) {
    this.paths = new DataPaths(rootDir);
  }

  // ---------- locks ----------

  withConversationLock<T>(
    userId: string,
    conversationId: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    return withLock(conversationLockKey(userId, conversationId), fn);
  }

  // ---------- canonical reads ----------

  async readDoc(
    userId: string,
    conversationId: string,
  ): Promise<
    | { ok: true; doc: ConversationDoc }
    | { ok: false; malformed: true }
    | { ok: false; missing: true }
  > {
    const path = this.paths.chatPath(userId, conversationId);
    let raw: string;
    try {
      raw = await readFile(path, 'utf8');
    } catch (err) {
      if ((err as { code?: string }).code === 'ENOENT') return { ok: false, missing: true };
      throw err;
    }
    const result = parseConversation(raw);
    if (result.ok) return { ok: true, doc: result.doc };
    return { ok: false, malformed: true };
  }

  async writeDoc(userId: string, conversationId: string, doc: ConversationDoc): Promise<void> {
    const path = this.paths.chatPath(userId, conversationId);
    await mkdir(dirname(path), { recursive: true });
    await atomicWrite(path, serializeConversation(doc));
  }

  // ---------- CRUD ----------

  async create(userId: string, title?: string): Promise<ConversationListItem> {
    const id = uuid();
    const now = nowIso();
    const doc: ConversationDoc = {
      formatVersion: 1,
      title: title ?? DEFAULT_TITLE,
      createdAt: now,
      updatedAt: now,
      blocks: [],
    };
    await this.withConversationLock(userId, id, async () => {
      await this.writeDoc(userId, id, doc);
    });
    await this.markIndexDirtyAndRefresh(userId, id, doc);
    return {
      id,
      title: doc.title,
      createdAt: doc.createdAt,
      updatedAt: doc.updatedAt,
      messageCount: 0,
      malformed: false,
    };
  }

  /** GET: load with messages, or the malformed marker. */
  async get(
    userId: string,
    conversationId: string,
  ): Promise<{ kind: 'ok'; doc: ConversationDoc } | { kind: 'malformed' } | { kind: 'missing' }> {
    const r = await this.readDoc(userId, conversationId);
    if (r.ok) return { kind: 'ok', doc: r.doc };
    if ('malformed' in r && r.malformed) return { kind: 'malformed' };
    return { kind: 'missing' };
  }

  /** PATCH (title only). Malformed → error, never modified (INV-10). */
  async rename(userId: string, conversationId: string, title: string): Promise<ConversationDoc> {
    return this.withConversationLock(userId, conversationId, async () => {
      const r = await this.readDoc(userId, conversationId);
      if (!r.ok) {
        if ('malformed' in r && r.malformed) {
          throw new AppError(
            ErrorCode.CONVERSATION_MALFORMED,
            'This conversation file is corrupted',
          );
        }
        throw new AppError(ErrorCode.NOT_FOUND, 'Conversation not found');
      }
      const doc = r.doc;
      doc.title = title;
      doc.updatedAt = nowIso();
      await this.writeDoc(userId, conversationId, doc);
      await this.markIndexDirtyAndRefresh(userId, conversationId, doc);
      return doc;
    });
  }

  /** DELETE: the Markdown goes first, then the index entry (INV-10 allows
   * deleting malformed conversations). */
  async delete(userId: string, conversationId: string): Promise<boolean> {
    return this.withConversationLock(userId, conversationId, async () => {
      const path = this.paths.chatPath(userId, conversationId);
      let existed = true;
      try {
        const { stat } = await import('node:fs/promises');
        await stat(path);
      } catch {
        existed = false;
      }
      if (existed) {
        await rm(path, { force: true });
      }
      await this.removeFromIndex(userId, conversationId);
      return existed;
    });
  }

  // ---------- generation integration ----------

  /**
   * Appends the user message and makes it durable (INV-08). Called under the
   * conversation lock.
   */
  async appendUserMessage(
    userId: string,
    conversationId: string,
    msg: AppendUserMessage,
  ): Promise<ConversationDoc> {
    const block: Block = {
      type: 'user',
      id: msg.id,
      ...(msg.attachments && msg.attachments.length > 0 ? { attachments: msg.attachments } : {}),
      body: msg.content,
    };
    return this.appendBlocks(userId, conversationId, [block]);
  }

  /**
   * Crash-idempotency probe (INV-21): does this conversation already contain
   * an assistant block with this id? Used by the startup scan to skip a
   * duplicated interrupted write.
   */
  async hasAssistantMessage(
    userId: string,
    conversationId: string,
    assistantMessageId: string,
  ): Promise<boolean> {
    const r = await this.readDoc(userId, conversationId);
    if (!r.ok) return false;
    return r.doc.blocks.some((b) => b.type === 'assistant' && b.id === assistantMessageId);
  }

  /**
   * Appends the reasoning block (if any) and the assistant block with the
   * matching status exactly once (INV-07). Returns false when the
   * conversation no longer exists (deleted mid-generation): the write is
   * discarded, not resurrected.
   */
  async appendAssistantMessage(
    userId: string,
    conversationId: string,
    msg: AppendAssistantMessage,
  ): Promise<boolean> {
    return this.withConversationLock(userId, conversationId, async () => {
      const r = await this.readDoc(userId, conversationId);
      if (!r.ok) return false;
      const doc = r.doc;
      const blocks: Block[] = [];
      if (msg.reasoning !== undefined && msg.reasoning.length > 0) {
        blocks.push({ type: 'reasoning', id: msg.id, body: msg.reasoning });
      }
      blocks.push({
        type: 'assistant',
        id: msg.id,
        status: msg.status,
        ...(msg.provider !== undefined ? { provider: msg.provider } : {}),
        ...(msg.model !== undefined ? { model: msg.model } : {}),
        body: msg.content,
      });
      for (const b of blocks) doc.blocks.push(b);
      doc.updatedAt = nowIso();
      // Title origin (contracts §3.3): after the first completed assistant
      // reply the title becomes the first user message, unless renamed.
      if (msg.status === 'complete' && doc.title === DEFAULT_TITLE) {
        const firstUser = doc.blocks.find((b) => b.type === 'user');
        if (firstUser && firstUser.body.trim().length > 0) {
          doc.title = autoTitle(firstUser.body);
        }
      }
      await this.writeDoc(userId, conversationId, doc);
      await this.markIndexDirtyAndRefresh(userId, conversationId, doc);
      return true;
    });
  }

  private async appendBlocks(
    userId: string,
    conversationId: string,
    blocks: Block[],
  ): Promise<ConversationDoc> {
    const r = await this.readDoc(userId, conversationId);
    if (!r.ok) {
      if ('malformed' in r && r.malformed) {
        throw new AppError(ErrorCode.CONVERSATION_MALFORMED, 'This conversation file is corrupted');
      }
      throw new AppError(ErrorCode.NOT_FOUND, 'Conversation not found');
    }
    const doc = r.doc;
    for (const b of blocks) doc.blocks.push(b);
    doc.updatedAt = nowIso();
    await this.writeDoc(userId, conversationId, doc);
    await this.markIndexDirtyAndRefresh(userId, conversationId, doc);
    return doc;
  }

  // ---------- derived index ----------

  async listFromIndex(userId: string): Promise<ConversationListItem[]> {
    await this.rebuildIndexIfStale(userId);
    const entries = await this.readIndex(userId);
    return entries;
  }

  async markIndexDirtyAndRefresh(
    userId: string,
    conversationId: string,
    doc: ConversationDoc,
  ): Promise<void> {
    this.dirtyIndex.add(userId);
    await withLock(indexQueueKey(userId), async () => {
      const entries = await this.readIndex(userId);
      const idx = entries.findIndex((e) => e.id === conversationId);
      const entry: IndexEntry = {
        id: conversationId,
        title: doc.title,
        createdAt: doc.createdAt,
        updatedAt: doc.updatedAt,
        messageCount: countMessages(doc),
        malformed: false,
      };
      if (idx >= 0) entries[idx] = entry;
      else entries.push(entry);
      entries.sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0));
      await this.writeIndex(userId, entries);
      this.dirtyIndex.delete(userId);
    });
  }

  async removeFromIndex(userId: string, conversationId: string): Promise<void> {
    await withLock(indexQueueKey(userId), async () => {
      const entries = await this.readIndex(userId);
      const next = entries.filter((e) => e.id !== conversationId);
      await this.writeIndex(userId, next);
    });
  }

  async readIndex(userId: string): Promise<IndexEntry[]> {
    const path = this.paths.userIndexPath(userId);
    try {
      const raw = await readFile(path, 'utf8');
      const parsed = JSON.parse(raw) as { entries?: IndexEntry[] };
      if (!parsed || !Array.isArray(parsed.entries)) return [];
      return parsed.entries.filter(isIndexEntry);
    } catch {
      return [];
    }
  }

  async writeIndex(userId: string, entries: IndexEntry[]): Promise<void> {
    const path = this.paths.userIndexPath(userId);
    await atomicWrite(path, JSON.stringify({ entries }, null, 2));
  }

  /** Rebuilds from canonical Markdown when missing, unparseable, or dirty.
   *  Runs under the index lock: a rebuild racing a concurrent refresh
   *  produced two atomic writes to the same index file, and on Windows the
   *  losing rename surfaces as a transient EPERM → 500 (found in Phase 10
   *  e2e; the lock serializes every writer to one user's index). */
  async rebuildIndexIfStale(userId: string): Promise<void> {
    await withLock(indexQueueKey(userId), async () => {
      const path = this.paths.userIndexPath(userId);
      let stale = this.dirtyIndex.has(userId);
      if (!stale) {
        try {
          const raw = await readFile(path, 'utf8');
          const parsed = JSON.parse(raw) as { entries?: unknown };
          if (!parsed || !Array.isArray(parsed.entries)) stale = true;
        } catch {
          stale = true;
        }
      }
      if (!stale) return;
      await this.rebuildIndex(userId);
      this.dirtyIndex.delete(userId);
    });
  }

  /** Locked per-user rebuild (admin maintenance): same serialization as
   *  every other index writer. */
  async rebuildIndexForUser(userId: string): Promise<number> {
    return withLock(indexQueueKey(userId), () => this.rebuildIndex(userId));
  }

  /** Rebuilds the index for one user from the canonical Markdown files. */
  async rebuildIndex(userId: string): Promise<number> {
    const chatsDir = this.paths.chatsDir(userId);
    let names: string[];
    try {
      names = await readdir(chatsDir);
    } catch {
      await this.writeIndex(userId, []);
      return 0;
    }
    const entries: IndexEntry[] = [];
    for (const name of names) {
      if (!name.endsWith('.md')) continue;
      const id = name.slice(0, -3);
      try {
        this.paths.chatPath(userId, id); // validates UUID shape
      } catch {
        continue; // non-UUID file names are ignored, never deleted
      }
      let raw: string;
      try {
        raw = await readFile(join(chatsDir, name), 'utf8');
      } catch (err) {
        if ((err as { code?: string }).code === 'ENOENT') continue; // deleted mid-rebuild
        throw err;
      }
      const result = parseConversation(raw);
      if (result.ok) {
        entries.push({
          id,
          title: result.doc.title,
          createdAt: result.doc.createdAt,
          updatedAt: result.doc.updatedAt,
          messageCount: countMessages(result.doc),
          malformed: false,
        });
      } else {
        entries.push({
          id,
          title: DEFAULT_TITLE,
          createdAt: nowIso(),
          updatedAt: nowIso(),
          messageCount: 0,
          malformed: true,
        });
      }
    }
    entries.sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0));
    await this.writeIndex(userId, entries);
    return entries.length;
  }

  /** Rebuilds every user's index (admin/maintenance + startup). */
  async rebuildAllIndexes(): Promise<number> {
    let total = 0;
    let names: string[];
    try {
      names = await readdir(this.paths.root);
    } catch {
      return 0;
    }
    for (const name of names) {
      if (!this.paths.isUserDirName(name)) continue;
      total += await this.rebuildIndex(name);
    }
    return total;
  }

  isIndexDirty(userId: string): boolean {
    return this.dirtyIndex.has(userId);
  }
}

function countMessages(doc: ConversationDoc): number {
  // A message is a system, user, or assistant block; reasoning belongs to
  // its assistant message.
  return doc.blocks.filter(
    (b) => b.type === 'system' || b.type === 'user' || b.type === 'assistant',
  ).length;
}

function isIndexEntry(e: unknown): e is IndexEntry {
  if (!e || typeof e !== 'object') return false;
  const o = e as Record<string, unknown>;
  return (
    typeof o.id === 'string' &&
    typeof o.title === 'string' &&
    typeof o.createdAt === 'string' &&
    typeof o.updatedAt === 'string' &&
    typeof o.messageCount === 'number' &&
    typeof o.malformed === 'boolean'
  );
}
// Re-export for callers that need it (upload phase uses attachment locks).
export { attachmentLockKey };
