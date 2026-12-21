import type { GenerationSnapshotDTO, GenerationState, ProviderChatMessage } from '@shared/types.js';
import { ErrorCode } from '@shared/errors.js';
import { AppError } from '../errors.js';
import { uuid } from '../util.js';
import { ProviderFailure, type ChatProvider, type ProviderToolSpec } from '../providers/types.js';
import type { GenerationCheckpoint } from './checkpoints.js';

/** SSE event delivered to observers. `seq` is the per-generation monotonic id. */
export interface GenerationEvent {
  seq: number;
  event: 'start' | 'delta' | 'done' | 'resync' | 'tool';
  data: Record<string, unknown>;
}

export interface CheckpointHooks {
  /** Cadence and transition writes (never per token). */
  intervalMs: number;
  write: (cp: GenerationCheckpoint) => Promise<void>;
  /** Called after the canonical write settles for a terminal generation. */
  remove: (generationId: string) => Promise<void>;
}

export interface GenerationManagerOptions {
  timeoutMs: number;
  retentionMs: number;
  maxGenerations: number;
  /** Phase 12: max non-terminal generations per user (RATE_LIMITED beyond). */
  maxPerUser?: number;
  /** Phase 12: provider response cap per generation (content+reasoning
   *  bytes) — a runaway provider is failed, never buffered unbounded. */
  maxResponseBytes?: number;
  /** Ring buffer bound per generation for Last-Event-ID replay (INV-20). */
  replayEvents?: number;
  /** Phase 16: the tool specs offered to the model (omit → no tools). */
  tools?: ProviderToolSpec[];
  /** Phase 16: the tool executor. Returns the tool's textual result, or
   *  null when the tool is unavailable (the loop then just re-streams). */
  executeTool?: (name: string, argsJson: string) => Promise<string | null>;
  /** Phase 6 checkpoint hooks; omit to run without checkpoints. */
  checkpoint?: CheckpointHooks;
  onEvict?: (generationId: string) => void;
  /** Called (fire-and-forget) when a generation must be persisted; provided
   * by the storage-integrated composition (Phase 3+). */
  logger?: { warn: (msg: string, fields?: Record<string, unknown>) => void };
}

export interface TerminalResult {
  state: Extract<GenerationState, 'completed' | 'cancelled' | 'failed' | 'timed_out'>;
  content: string;
  reasoning: string;
  error?: string;
}

export interface StartOptions {
  ownerId?: string;
  conversationId?: string;
  generationId?: string;
  assistantMessageId?: string;
  userMessageId?: string;
  model: string;
  /** Attribution recorded on checkpoints and interrupted writes. */
  providerId?: string;
  /** Provider instance resolved per generation (Phase 5 registry). */
  provider: ChatProvider;
  messages: ProviderChatMessage[];
  /** Exactly-once canonical persistence hook (INV-07). */
  onTerminal?: (result: TerminalResult) => Promise<void>;
}

interface GenerationRecord {
  id: string;
  ownerId?: string;
  assistantMessageId: string;
  userMessageId?: string;
  conversationId?: string;
  model: string;
  providerId?: string;
  provider: ChatProvider;
  state: GenerationState;
  content: string;
  reasoning: string;
  error?: string;
  createdAt: number;
  terminalAt?: number;
  seq: number;
  /** Ring buffer of the last `replayEvents` events (INV-20 replay bound). */
  ring: GenerationEvent[];
  /** Phase 16: tool activity, surfaced in the transcript and persisted as
   * the response's Sources footer (never a canonical-format change). */
  toolCalls: Array<{ name: string; arguments: string; summary: string }>;
  lastCheckpointAt: number;
  abort: AbortController;
  cancelRequested: boolean;
  timedOut: boolean;
  observers: Set<(e: GenerationEvent) => void>;
  /** Deferred resolvers waiting for the real done event (persist ordering). */
  doneWaiters: Array<(e: GenerationEvent | null) => void>;
  onTerminal?: StartOptions['onTerminal'];
}

const TERMINAL: ReadonlySet<GenerationState> = new Set([
  'completed',
  'cancelled',
  'failed',
  'timed_out',
]);

export function isTerminal(state: GenerationState): boolean {
  return TERMINAL.has(state);
}

/**
 * In-memory, server-owned generation lifecycle.
 * pending → streaming → exactly one terminal state (INV-05). The guarded
 * transition function is the only way to a terminal state; late provider
 * chunks after a terminal state are dropped. At most one non-terminal
 * generation per conversation (INV-13).
 */
export class GenerationManager {
  private readonly generations = new Map<string, GenerationRecord>();
  private readonly activeByConversation = new Map<string, string>();
  private readonly opts: GenerationManagerOptions;

  constructor(opts: GenerationManagerOptions) {
    this.opts = opts;
    if (this.opts.retentionMs > 0) {
      const timer = setInterval(() => this.sweep(), Math.min(this.opts.retentionMs, 60_000));
      timer.unref?.();
    }
  }

  /**
   * Model validation moved to the provider registry (Phase 5, INV-18): the
   * (providerId, modelId) pair is checked against the server-side cache
   * before a generation starts.
   */

  /** True while a non-terminal generation exists for the conversation. */
  hasActiveGeneration(conversationId: string): boolean {
    const id = this.activeByConversation.get(conversationId);
    if (!id) return false;
    const gen = this.generations.get(id);
    return gen !== undefined && !isTerminal(gen.state);
  }

  /** Phase 12: how many non-terminal generations the user has running. */
  activeCountFor(ownerId: string): number {
    let n = 0;
    for (const gen of this.generations.values()) {
      if (gen.ownerId === ownerId && !isTerminal(gen.state)) n += 1;
    }
    return n;
  }

  /**
   * Registers and runs a generation. Registration is synchronous, so callers
   * holding the conversation lock get INV-13 for free.
   */
  start(opts: StartOptions): { id: string; assistantMessageId: string } {
    if (opts.conversationId && this.hasActiveGeneration(opts.conversationId)) {
      throw new AppError(
        ErrorCode.GENERATION_IN_PROGRESS,
        'A generation is already in progress for this conversation',
      );
    }
    // Phase 12: per-user concurrency cap (registration is synchronous, so
    // the check inside start keeps the cap exact under the conversation lock).
    if (
      opts.ownerId !== undefined &&
      this.opts.maxPerUser !== undefined &&
      this.activeCountFor(opts.ownerId) >= this.opts.maxPerUser
    ) {
      throw new AppError(
        ErrorCode.RATE_LIMITED,
        'Too many concurrent generations for this account',
      );
    }
    const gen: GenerationRecord = {
      id: opts.generationId ?? uuid(),
      ownerId: opts.ownerId,
      assistantMessageId: opts.assistantMessageId ?? uuid(),
      userMessageId: opts.userMessageId,
      conversationId: opts.conversationId,
      model: opts.model,
      providerId: opts.providerId,
      provider: opts.provider,
      state: 'pending',
      content: '',
      reasoning: '',
      createdAt: Date.now(),
      seq: 0,
      toolCalls: [],
      ring: [],
      lastCheckpointAt: Date.now(),
      abort: new AbortController(),
      cancelRequested: false,
      timedOut: false,
      observers: new Set(),
      doneWaiters: [],
      onTerminal: opts.onTerminal,
    };
    this.generations.set(gen.id, gen);
    if (gen.conversationId) this.activeByConversation.set(gen.conversationId, gen.id);
    this.emit(gen, 'start', {
      generationId: gen.id,
      assistantMessageId: gen.assistantMessageId,
      ...(gen.userMessageId ? { userMessageId: gen.userMessageId } : {}),
      model: gen.model,
      state: gen.state,
    });
    this.enforceCap();
    // Initial checkpoint (state pending): a crash before the first cadence
    // tick is still restart-recoverable (INV-21).
    void this.writeCheckpoint(gen).catch((err: unknown) => {
      this.opts.logger?.warn('checkpoint_write_failed', {
        generationId: gen.id,
        err: err instanceof Error ? err.message : String(err),
      });
    });
    // Fire-and-forget; all failures land in the state machine.
    void this.run(gen, opts.messages);
    return { id: gen.id, assistantMessageId: gen.assistantMessageId };
  }
  snapshot(id: string): GenerationSnapshotDTO | null {
    const gen = this.generations.get(id);
    if (!gen) return null;
    const dto: GenerationSnapshotDTO = {
      generationId: gen.id,
      assistantMessageId: gen.assistantMessageId,
      model: gen.model,
      state: gen.state,
      content: gen.content,
      reasoning: gen.reasoning,
    };
    if (gen.error !== undefined) dto.error = gen.error;
    return dto;
  }

  /** Cancels a non-terminal generation. No-op (false) if already terminal. */
  cancel(id: string): GenerationSnapshotDTO | null {
    const gen = this.generations.get(id);
    if (!gen) return null;
    if (!isTerminal(gen.state)) {
      gen.cancelRequested = true;
      gen.abort.abort();
      this.finish(gen, 'cancelled');
    }
    return this.snapshot(id);
  }

  /** Subscribes an observer. Returns an unsubscribe function. */
  attach(id: string, observer: (e: GenerationEvent) => void): (() => void) | null {
    const gen = this.generations.get(id);
    if (!gen) return null;
    gen.observers.add(observer);
    return () => {
      gen.observers.delete(observer);
    };
  }

  /**
   * Owner-scoped access (INV-15): a generation belonging to another user is
   * indistinguishable from a missing one (null → 404 at the route).
   */
  snapshotFor(ownerId: string, id: string): GenerationSnapshotDTO | null {
    const gen = this.generations.get(id);
    if (!gen || gen.ownerId !== ownerId) return null;
    return this.snapshot(id);
  }

  cancelFor(ownerId: string, id: string): GenerationSnapshotDTO | null {
    const gen = this.generations.get(id);
    if (!gen || gen.ownerId !== ownerId) return null;
    return this.cancel(id);
  }

  attachFor(
    ownerId: string,
    id: string,
    observer: (e: GenerationEvent) => void,
  ): (() => void) | null {
    const gen = this.generations.get(id);
    if (!gen || gen.ownerId !== ownerId) return null;
    return this.attach(id, observer);
  }

  /**
   * Replay decision for a reconnecting observer (INV-20): the events after
   * `lastEventId`, or `resync: true` when the client is beyond the replay
   * window / the id is unknown — never a silent gap. Null → not found.
   */
  replayFor(
    ownerId: string,
    id: string,
    lastEventId: number,
  ): { events: GenerationEvent[]; resync: boolean } | null {
    const gen = this.generations.get(id);
    if (!gen || gen.ownerId !== ownerId) return null;
    // An id ahead of the stream is unknown → full resync.
    if (lastEventId > gen.seq) return { events: [], resync: true };
    const oldest = gen.ring.length > 0 ? gen.ring[0]!.seq : gen.seq + 1;
    // The client is behind the retained window → resync.
    if (lastEventId < oldest - 1) return { events: [], resync: true };
    return { events: gen.ring.filter((e) => e.seq > lastEventId), resync: false };
  }

  /** The `done` event from the ring, for terminal replays. */
  doneEventFor(ownerId: string, id: string): GenerationEvent | null {
    const gen = this.generations.get(id);
    if (!gen || gen.ownerId !== ownerId || !isTerminal(gen.state)) return null;
    for (let i = gen.ring.length - 1; i >= 0; i--) {
      const e = gen.ring[i];
      if (e && e.event === 'done') return e;
    }
    return null;
  }

  /**
   * Resolves with the generation's REAL done event once it exists. The done
   * event is emitted only after the canonical persist settles (finish), so
   * awaiting this keeps a late stream observer ordered behind the durable
   * write. Resolves null when the generation is unknown (or evicted while
   * waiting) — callers decide the fallback.
   */
  doneOnce(ownerId: string, id: string): Promise<GenerationEvent | null> {
    const existing = this.doneEventFor(ownerId, id);
    if (existing) return Promise.resolve(existing);
    const gen = this.generations.get(id);
    if (!gen || gen.ownerId !== ownerId) return Promise.resolve(null);
    return new Promise((resolve) => {
      gen.doneWaiters.push(resolve);
    });
  }

  /** The latest emitted event id (for synthesizing a well-ordered done). */
  seqFor(ownerId: string, id: string): number | null {
    const gen = this.generations.get(id);
    if (!gen || gen.ownerId !== ownerId) return null;
    return gen.seq;
  }

  /** Active (non-terminal) generation id for a conversation, or null. */
  activeFor(ownerId: string, conversationId: string): string | null {
    const id = this.activeByConversation.get(conversationId);
    if (!id) return null;
    const gen = this.generations.get(id);
    if (!gen || gen.ownerId !== ownerId || isTerminal(gen.state)) return null;
    return gen.id;
  }

  /**
   * Cancels every non-terminal generation owned by a user (e.g. the user was
   * disabled or deleted mid-generation). Returns the cancelled ids.
   */
  cancelAllForUser(ownerId: string): string[] {
    const cancelled: string[] = [];
    for (const gen of this.generations.values()) {
      if (gen.ownerId === ownerId && !isTerminal(gen.state)) {
        gen.cancelRequested = true;
        gen.abort.abort();
        this.finish(gen, 'cancelled');
        cancelled.push(gen.id);
      }
    }
    return cancelled;
  }

  /** Evicts terminal generations past the retention window; enforces the cap. */
  sweep(): number {
    const now = Date.now();
    let evicted = 0;
    for (const [id, gen] of this.generations) {
      if (
        isTerminal(gen.state) &&
        gen.terminalAt !== undefined &&
        now - gen.terminalAt >= this.opts.retentionMs
      ) {
        this.generations.delete(id);
        this.releaseConversation(gen);
        for (const w of gen.doneWaiters.splice(0)) w(null);
        this.opts.onEvict?.(id);
        evicted++;
      }
    }
    return evicted;
  }

  get size(): number {
    return this.generations.size;
  }

  private releaseConversation(gen: GenerationRecord): void {
    if (gen.conversationId && this.activeByConversation.get(gen.conversationId) === gen.id) {
      this.activeByConversation.delete(gen.conversationId);
    }
  }

  private enforceCap(): void {
    // Evict oldest terminal generations first when over the cap.
    if (this.generations.size <= this.opts.maxGenerations) return;
    const terminals = [...this.generations.values()]
      .filter((g) => isTerminal(g.state))
      .sort((a, b) => (a.terminalAt ?? 0) - (b.terminalAt ?? 0));
    while (this.generations.size > this.opts.maxGenerations && terminals.length > 0) {
      const victim = terminals.shift();
      if (!victim) break;
      this.generations.delete(victim.id);
      this.releaseConversation(victim);
      this.opts.onEvict?.(victim.id);
    }
  }

  private async run(gen: GenerationRecord, messages: ProviderChatMessage[]): Promise<void> {
    const timer = setTimeout(() => {
      if (!isTerminal(gen.state)) {
        gen.timedOut = true;
        gen.abort.abort();
      }
    }, this.opts.timeoutMs);

    try {
      // pending → streaming (guarded; a cancel before start wins).
      if (this.transitionStreaming(gen)) {
        // Phase 16: the tool loop. The model may call web_search; the
        // manager executes it, surfaces the activity, and re-streams.
        const working = [...messages];
        for (let round = 0; round < 3; round += 1) {
          const calls: Array<{ id: string; name: string; arguments: string }> = [];
          await gen.provider.streamChat({
            model: gen.model,
            messages: working,
            signal: gen.abort.signal,
            tools: this.opts.tools,
            onChunk: (chunk) => {
              if (chunk.toolCall !== undefined) {
                calls.push(chunk.toolCall);
                return;
              }
              // INV-05: late chunks after a terminal state are dropped.
              if (isTerminal(gen.state)) return;
              // Phase 12: provider response cap — a runaway provider is
              // failed (never buffered without bound).
              const cap = this.opts.maxResponseBytes;
              if (
                cap !== undefined &&
                Buffer.byteLength(gen.content + gen.reasoning, 'utf8') >= cap
              ) {
                gen.abort.abort();
                throw new ProviderFailure('error', 'Provider response exceeded the size cap');
              }
              const data: Record<string, unknown> = {};
              if (chunk.content !== undefined && chunk.content.length > 0) {
                gen.content += chunk.content;
                data.content = chunk.content;
              }
              if (chunk.reasoning !== undefined && chunk.reasoning.length > 0) {
                gen.reasoning += chunk.reasoning;
                data.reasoning = chunk.reasoning;
              }
              if (Object.keys(data).length > 0) this.emit(gen, 'delta', data);
              // Checkpoint cadence: at most one write per interval — never
              // one write per token (Phase 6).
              this.maybeCheckpoint(gen);
            },
          });
          if (calls.length === 0) break; // a plain answer: done streaming
          for (const call of calls) {
            const summary = await this.opts.executeTool?.(call.name, call.arguments);
            const detail = summary ?? `tool ${call.name} unavailable`;
            gen.toolCalls.push({ name: call.name, arguments: call.arguments, summary: detail });
            this.emit(gen, 'tool', { name: call.name, arguments: call.arguments, summary: detail });
            working.push({
              role: 'assistant',
              content: '',
              toolCallId: call.id,
            });
            working.push({
              role: 'tool',
              content: detail,
              toolCallId: call.id,
            });
          }
        }
        // The loop ended with content (or the round budget ran out): a
        // grounded answer carries the sources footer (the persisted record
        // of what the model read — no canonical-format change).
        if (gen.toolCalls.length > 0 && gen.content.length > 0) {
          const sources = gen.toolCalls
            .flatMap((t) => t.summary.split('\n'))
            .filter((l) => l.startsWith('- ['))
            .join('\n');
          if (sources !== '') {
            const footer = `\n\nSources:\n${sources}`;
            gen.content += footer;
            this.emit(gen, 'delta', { content: footer });
          }
        }
      }
      // Stream ended without error → completed (unless cancelled meanwhile).
      this.finish(gen, 'completed');
    } catch (err) {
      if (gen.cancelRequested) {
        this.finish(gen, 'cancelled');
      } else if (gen.timedOut) {
        this.finish(gen, 'timed_out');
      } else if (err instanceof ProviderFailure) {
        this.finish(gen, 'failed', this.safeProviderMessage(err));
      } else if (err instanceof AppError) {
        // Our own safe messages (e.g. SSRF ENDPOINT_NOT_ALLOWED at request
        // time); no internals are exposed.
        this.finish(gen, 'failed', err.message);
      } else {
        this.finish(gen, 'failed', 'Generation failed');
      }
    } finally {
      clearTimeout(timer);
    }
  }

  /** Guarded pending → streaming. Returns false if a terminal state beat us. */
  private transitionStreaming(gen: GenerationRecord): boolean {
    if (gen.state !== 'pending') return false;
    gen.state = 'streaming';
    return true;
  }

  /**
   * The single guarded terminal transition (INV-05): exactly one terminal
   * state is ever reached; every later call is dropped. The `done` event is
   * emitted after the canonical persistence hook settles, so observers never
   * see `done` before the conversation file holds the assistant message. The
   * checkpoint is removed after the canonical write settles: if the process
   * crashes in between, the startup scan finds a non-terminal checkpoint and
   * skips the write because the assistant block already exists (INV-21).
   */
  private finish(
    gen: GenerationRecord,
    state: Extract<GenerationState, 'completed' | 'cancelled' | 'failed' | 'timed_out'>,
    error?: string,
  ): boolean {
    if (isTerminal(gen.state)) return false;
    gen.state = state;
    gen.terminalAt = Date.now();
    if (error !== undefined && state === 'failed') gen.error = error;
    this.releaseConversation(gen);
    const doneData: Record<string, unknown> = {
      state: gen.state,
      ...(gen.error !== undefined ? { error: gen.error } : {}),
    };
    const emitDone = () => {
      this.emit(gen, 'done', doneData);
      const evt = gen.ring.find((e) => e.event === 'done') ?? null;
      for (const w of gen.doneWaiters.splice(0)) w(evt);
    };
    if (gen.onTerminal) {
      const result: TerminalResult = {
        state,
        content: gen.content,
        reasoning: gen.reasoning,
        ...(gen.error !== undefined ? { error: gen.error } : {}),
      };
      void gen
        .onTerminal(result)
        .then(() => this.removeCheckpoint(gen))
        .catch((err: unknown) => {
          this.opts.logger?.warn('terminal_persist_failed', {
            generationId: gen.id,
            err: err instanceof Error ? err.message : String(err),
          });
        })
        .finally(emitDone);
    } else {
      void this.removeCheckpoint(gen)
        .catch(() => {})
        .finally(emitDone);
    }
    return true;
  }

  /** Cadence-gated checkpoint write (never per token). */
  private maybeCheckpoint(gen: GenerationRecord): void {
    const cp = this.opts.checkpoint;
    if (!cp) return;
    const now = Date.now();
    if (now - gen.lastCheckpointAt < cp.intervalMs) return;
    gen.lastCheckpointAt = now;
    void this.writeCheckpoint(gen).catch((err: unknown) => {
      this.opts.logger?.warn('checkpoint_write_failed', {
        generationId: gen.id,
        err: err instanceof Error ? err.message : String(err),
      });
    });
  }

  private checkpointOf(gen: GenerationRecord): GenerationCheckpoint {
    return {
      id: gen.id,
      ownerId: gen.ownerId ?? '00000000-0000-0000-0000-000000000000',
      conversationId: gen.conversationId ?? '00000000-0000-0000-0000-000000000000',
      assistantMessageId: gen.assistantMessageId,
      ...(gen.userMessageId !== undefined ? { userMessageId: gen.userMessageId } : {}),
      providerId: gen.providerId ?? 'unknown',
      model: gen.model,
      state: gen.state,
      content: gen.content,
      reasoning: gen.reasoning,
      lastEventId: gen.seq,
      createdAt: gen.createdAt,
      updatedAt: Date.now(),
    };
  }

  private async writeCheckpoint(gen: GenerationRecord): Promise<void> {
    const cp = this.opts.checkpoint;
    if (!cp) return;
    await cp.write(this.checkpointOf(gen));
  }

  private async removeCheckpoint(gen: GenerationRecord): Promise<void> {
    const cp = this.opts.checkpoint;
    if (!cp) return;
    await cp.remove(gen.id);
  }

  private emit(
    gen: GenerationRecord,
    event: GenerationEvent['event'],
    data: Record<string, unknown>,
  ): void {
    gen.seq += 1;
    const e: GenerationEvent = { seq: gen.seq, event, data };
    // Bounded replay history (INV-20): keep the last `replayEvents` events.
    gen.ring.push(e);
    const bound = this.opts.replayEvents ?? 2000;
    if (gen.ring.length > bound) gen.ring.splice(0, gen.ring.length - bound);
    for (const obs of gen.observers) {
      try {
        obs(e);
      } catch {
        // Observers must never break the generation loop.
      }
    }
  }

  private safeProviderMessage(err: ProviderFailure): string {
    if (err.kind === 'unavailable') return 'Provider endpoint unreachable';
    if (err.kind === 'timeout') return 'Provider request timed out';
    return 'Provider error';
  }
}
