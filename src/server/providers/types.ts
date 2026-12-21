import type { ProviderChatMessage } from '@shared/types.js';

/**
 * Minimal provider interface covering exactly what generation needs
 * (Phase 2): list models, stream a chat completion, cancel.
 * No speculative methods (Phase 5 refines).
 */
export interface StreamChunk {
  /** Answer text delta. */
  content?: string;
  /** Reasoning text delta, kept separate from content end to end. */
  reasoning?: string;
  /** A complete tool call (Phase 16): emitted once, after accumulation. */
  toolCall?: { id: string; name: string; arguments: string };
}

export interface ProviderToolSpec {
  type: 'function';
  function: { name: string; description: string; parameters: Record<string, unknown> };
}

export interface StreamChatOptions {
  model: string;
  messages: ProviderChatMessage[];
  signal: AbortSignal;
  onChunk: (chunk: StreamChunk) => void;
  /** Phase 16: the tools the model may call; omit → no tools in the payload. */
  tools?: ProviderToolSpec[];
}

export interface ChatProvider {
  /** Discovered model ids. Throws normalized provider errors. */
  listModels(signal?: AbortSignal): Promise<string[]>;

  /** Streams a completion to onChunk. Resolves when the stream ends.
   * Rejects with normalized provider errors. `signal` aborts the request
   * (cancellation) and also fires on timeout. */
  streamChat(opts: StreamChatOptions): Promise<void>;
}

/** Normalized provider failure with a code and a safe message (INV-04). */
export class ProviderFailure extends Error {
  readonly kind: 'unavailable' | 'error' | 'timeout';

  constructor(kind: ProviderFailure['kind'], message: string) {
    super(message);
    this.name = 'ProviderFailure';
    this.kind = kind;
  }
}
