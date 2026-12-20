import type { GenerationSnapshotDTO, GenerationState, ProviderChatMessage } from '@shared/types.js';
import { ErrorCode } from '@shared/errors.js';
import { AppError } from '../errors.js';
import { uuid } from '../util.js';
import { ProviderFailure, type ChatProvider } from '../providers/types.js';

/** SSE event delivered to observers. `seq` is the per-generation monotonic id. */
export interface GenerationEvent {
  seq: number;
  event: 'start' | 'delta' | 'done';
  data: Record<string, unknown>;
}

export interface GenerationManagerOptions {
  provider: ChatProvider;
  timeoutMs: number;
  retentionMs: number;
  maxGenerations: number;
  onEvict?: (generationId: string) => void;
}

interface GenerationRecord {
  id: string;
  assistantMessageId: string;
  model: string;
  state: GenerationState;
  content: string;
  reasoning: string;
  error?: string;
  createdAt: number;
  terminalAt?: number;
  seq: number;
  abort: AbortController;
  cancelRequested: boolean;
  timedOut: boolean;
  observers: Set<(e: GenerationEvent) => void>;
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
 * In-memory, server-owned generation lifecycle (Phase 2).
 * pending → streaming → exactly one terminal state (INV-05). The guarded
 * transition function is the only way to a terminal state; late provider
 * chunks after a terminal state are dropped.
 */
export class GenerationManager {
  private readonly generations = new Map<string, GenerationRecord>();
  private readonly opts: GenerationManagerOptions;

  constructor(opts: GenerationManagerOptions) {
    this.opts = opts;
    if (this.opts.retentionMs > 0) {
      const timer = setInterval(() => this.sweep(), Math.min(this.opts.retentionMs, 60_000));
      timer.unref?.();
    }
  }

  async create(
    model: string,
    messages: ProviderChatMessage[],
  ): Promise<{ id: string; assistantMessageId: string }> {
    if (typeof model !== 'string' || model.length === 0) {
      throw new AppError(ErrorCode.VALIDATION, 'A model is required for every generation');
    }
    let models: string[];
    try {
      models = await this.opts.provider.listModels();
    } catch (err) {
      if (err instanceof ProviderFailure) throw this.toProviderError(err);
      throw err;
    }
    if (!models.includes(model)) {
      throw new AppError(ErrorCode.MODEL_NOT_FOUND, 'Unknown model');
    }

    const gen: GenerationRecord = {
      id: uuid(),
      assistantMessageId: uuid(),
      model,
      state: 'pending',
      content: '',
      reasoning: '',
      createdAt: Date.now(),
      seq: 0,
      abort: new AbortController(),
      cancelRequested: false,
      timedOut: false,
      observers: new Set(),
    };
    this.generations.set(gen.id, gen);
    this.emit(gen, 'start', {
      generationId: gen.id,
      assistantMessageId: gen.assistantMessageId,
      model,
      state: gen.state,
    });
    this.enforceCap();
    // Fire-and-forget; all failures land in the state machine.
    void this.run(gen, messages);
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
        this.opts.onEvict?.(id);
        evicted++;
      }
    }
    return evicted;
  }

  get size(): number {
    return this.generations.size;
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

    const finishAll = () => {
      clearTimeout(timer);
    };

    try {
      // pending → streaming (guarded; a cancel before start wins).
      if (this.transitionStreaming(gen)) {
        await this.opts.provider.streamChat({
          model: gen.model,
          messages,
          signal: gen.abort.signal,
          onChunk: (chunk) => {
            // INV-05: late chunks after a terminal state are dropped.
            if (isTerminal(gen.state)) return;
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
          },
        });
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
      } else {
        this.finish(gen, 'failed', 'Generation failed');
      }
    } finally {
      finishAll();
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
   * state is ever reached; every later call is dropped.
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
    this.emit(gen, 'done', {
      state: gen.state,
      ...(gen.error !== undefined ? { error: gen.error } : {}),
    });
    return true;
  }

  private emit(
    gen: GenerationRecord,
    event: GenerationEvent['event'],
    data: Record<string, unknown>,
  ): void {
    gen.seq += 1;
    const e: GenerationEvent = { seq: gen.seq, event, data };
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

  private toProviderError(err: ProviderFailure): AppError {
    if (err.kind === 'unavailable') {
      return new AppError(ErrorCode.PROVIDER_UNAVAILABLE, 'Provider endpoint unreachable');
    }
    if (err.kind === 'timeout') {
      return new AppError(ErrorCode.PROVIDER_TIMEOUT, 'Provider request timed out');
    }
    return new AppError(ErrorCode.PROVIDER_ERROR, 'Provider error');
  }
}
