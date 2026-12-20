import { readFile, rm, readdir, mkdir } from 'node:fs/promises';
import { z } from 'zod';
import { DataPaths } from '../storage/paths.js';
import { atomicWrite } from '../storage/fsutil.js';
import type { ConversationStore } from '../storage/conversations.js';
import type { Logger } from '../logger.js';
import { UUID_RE } from '../validation.js';

/**
 * Generation checkpoints (Phase 6): disposable state under
 * `_system/generations/<generation-uuid>.json`. Written atomically on a
 * cadence (GENERATION_CHECKPOINT_MS) and on every state transition — never
 * one write per token. Checkpoints are never read as conversation history;
 * canonical Markdown stays authoritative.
 *
 * Restart policy (INV-21): in-flight generations do not survive a restart.
 * At startup every non-terminal checkpoint is finalized exactly once — the
 * partial output is appended with status=interrupted (idempotently: if the
 * process crashed between the Markdown write and the checkpoint update, the
 * assistant block with that id already exists and the write is skipped).
 */

export const GENERATION_STATES = [
  'pending',
  'streaming',
  'completed',
  'cancelled',
  'failed',
  'timed_out',
  'interrupted',
] as const;

export const checkpointSchema = z.object({
  id: z.string().regex(UUID_RE),
  ownerId: z.string().regex(UUID_RE),
  conversationId: z.string().regex(UUID_RE),
  assistantMessageId: z.string().regex(UUID_RE),
  userMessageId: z.string().regex(UUID_RE).optional(),
  providerId: z.string().min(1).max(64),
  model: z.string().min(1).max(200),
  state: z.enum(GENERATION_STATES),
  content: z.string(),
  reasoning: z.string(),
  lastEventId: z.number().int().min(0),
  createdAt: z.number().int().min(0),
  updatedAt: z.number().int().min(0),
  terminalAt: z.number().int().min(0).optional(),
});

export type GenerationCheckpoint = z.infer<typeof checkpointSchema>;

export type CheckpointOutcome =
  | { kind: 'written'; checkpoint: GenerationCheckpoint }
  | { kind: 'already-present'; checkpoint: GenerationCheckpoint }
  | { kind: 'missing-conversation'; checkpoint: GenerationCheckpoint };

export class CheckpointStore {
  readonly paths: DataPaths;

  constructor(rootDir: string) {
    this.paths = new DataPaths(rootDir);
  }

  private fileFor(id: string): string {
    return this.paths.systemPath('generations', `${id}.json`);
  }

  /** Atomic write (temp + rename); the directory is created on demand. */
  async write(cp: GenerationCheckpoint): Promise<void> {
    await mkdir(this.paths.systemPath('generations'), { recursive: true });
    await atomicWrite(this.fileFor(cp.id), JSON.stringify(cp, null, 2));
  }

  /** Terminal checkpoints are removed: the canonical Markdown is the record. */
  async remove(id: string): Promise<void> {
    await rm(this.fileFor(id), { force: true, maxRetries: 10, retryDelay: 100 });
  }

  async read(id: string): Promise<GenerationCheckpoint | null> {
    let raw: string;
    try {
      raw = await readFile(this.fileFor(id), 'utf8');
    } catch {
      return null;
    }
    const parsed = checkpointSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  }

  async list(): Promise<GenerationCheckpoint[]> {
    const dir = this.paths.systemPath('generations');
    let names: string[];
    try {
      names = await readdir(dir);
    } catch {
      return [];
    }
    const out: GenerationCheckpoint[] = [];
    for (const name of names) {
      if (!name.endsWith('.json')) continue;
      const cp = await this.read(name.slice(0, -'.json'.length));
      if (cp) out.push(cp);
    }
    return out;
  }

  /**
   * Startup finalization (INV-21): every non-terminal checkpoint gets its
   * partial output appended with status=interrupted exactly once, then the
   * checkpoint is removed. Idempotent across crash-restart loops.
   */
  async finalizeInterrupted(
    store: ConversationStore,
    logger: Logger,
  ): Promise<{ finalized: number; skipped: number }> {
    let finalized = 0;
    let skipped = 0;
    for (const cp of await this.list()) {
      const terminal = cp.state !== 'pending' && cp.state !== 'streaming';
      if (terminal) {
        // A checkpoint left in a terminal state by a crash after the
        // canonical write: nothing to append, just clean up.
        await this.remove(cp.id);
        skipped += 1;
        continue;
      }
      const outcome = await this.appendInterrupted(store, cp);
      if (outcome.kind === 'written') finalized += 1;
      else skipped += 1;
      await this.remove(cp.id);
      logger.info('generation_interrupted', {
        generationId: cp.id,
        conversationId: cp.conversationId,
        outcome: outcome.kind,
      });
    }
    return { finalized, skipped };
  }

  /** The exactly-once interrupted write with crash-idempotency. */
  private async appendInterrupted(
    store: ConversationStore,
    cp: GenerationCheckpoint,
  ): Promise<CheckpointOutcome> {
    // Idempotency: if the process crashed between the Markdown write and the
    // checkpoint removal, the assistant block already exists → skip.
    const present = await store.hasAssistantMessage(
      cp.ownerId,
      cp.conversationId,
      cp.assistantMessageId,
    );
    if (present) {
      return { kind: 'already-present', checkpoint: cp };
    }
    const written = await store.appendAssistantMessage(cp.ownerId, cp.conversationId, {
      id: cp.assistantMessageId,
      status: 'interrupted',
      provider: cp.providerId,
      model: cp.model,
      content: cp.content,
      ...(cp.reasoning.length > 0 ? { reasoning: cp.reasoning } : {}),
    });
    if (!written) {
      // The conversation is gone (deleted before the crash): discard, never
      // resurrect.
      return { kind: 'missing-conversation', checkpoint: cp };
    }
    return { kind: 'written', checkpoint: cp };
  }
}
