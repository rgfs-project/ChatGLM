import type { ProviderChatMessage } from '@shared/types.js';
import { ErrorCode } from '@shared/errors.js';
import { AppError } from '../errors.js';
import type { ConversationDoc } from '../markdown/format.js';

/**
 * Server-side prompt assembly (contracts §4): built from canonical storage
 * only; the client sends only the new user message. Reasoning blocks are
 * never sent back to the model; empty assistant bodies are skipped.
 */

/** Conservative token estimate: ≥ 1 token per 3 bytes (documented floor). */
export function estimateTokens(text: string): number {
  const bytes = Buffer.byteLength(text, 'utf8');
  return Math.max(1, Math.ceil(bytes / 3));
}

const PER_MESSAGE_OVERHEAD = 4;

export interface PromptOptions {
  contextTokens: number;
  reservedOutputTokens: number;
  /** Token counter override (tests); defaults to the conservative estimate. */
  counter?: (text: string) => number;
}

export interface AssembleResult {
  messages: ProviderChatMessage[];
  /** Number of oldest non-system messages dropped to fit the budget. */
  dropped: number;
}

export function assemblePrompt(
  doc: ConversationDoc,
  newUserContent: string,
  opts: PromptOptions,
): AssembleResult {
  const count = opts.counter ?? estimateTokens;
  const budget = opts.contextTokens - opts.reservedOutputTokens;

  const systemMessages: ProviderChatMessage[] = doc.blocks
    .filter((b) => b.type === 'system')
    .map((b) => ({ role: 'system' as const, content: b.body }));

  const history: ProviderChatMessage[] = [];
  for (const b of doc.blocks) {
    if (b.type === 'user') history.push({ role: 'user', content: b.body });
    else if (b.type === 'assistant' && b.body.length > 0) {
      history.push({ role: 'assistant', content: b.body });
    }
    // reasoning is never sent back; empty assistant bodies are skipped.
  }
  const newest: ProviderChatMessage = { role: 'user', content: newUserContent };

  const systemCost = systemMessages.reduce(
    (sum, m) => sum + count(m.content) + PER_MESSAGE_OVERHEAD,
    0,
  );
  const newestCost = count(newest.content) + PER_MESSAGE_OVERHEAD;
  if (systemCost + newestCost > budget) {
    throw new AppError(ErrorCode.CONTEXT_TOO_LARGE, 'The conversation is too large for this model');
  }

  // Drop the oldest non-system messages, whole messages only, until it fits.
  let start = 0;
  const totalCost = () =>
    systemCost +
    history.slice(start).reduce((sum, m) => sum + count(m.content) + PER_MESSAGE_OVERHEAD, 0) +
    newestCost;
  while (totalCost() > budget && start < history.length) {
    start += 1;
  }
  // The newest user message is never dropped (guarded above).
  return {
    messages: [...systemMessages, ...history.slice(start), newest],
    dropped: start,
  };
}
