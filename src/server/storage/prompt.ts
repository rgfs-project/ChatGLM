import type { ProviderChatMessage, ProviderContentPart } from '@shared/types.js';
import { ErrorCode } from '@shared/errors.js';
import { AppError } from '../errors.js';
import type { ConversationDoc } from '../markdown/format.js';

/**
 * Server-side prompt assembly (contracts §4): built from canonical storage
 * only; the client sends only the new user message. Reasoning blocks are
 * never sent back to the model; empty assistant bodies are skipped.
 *
 * Phase 11 (contracts §7): attachments are expanded here — text inlined as
 * fenced blocks labeled with the filename (counted against the budget),
 * images as OpenAI-style content parts when the model has vision. Missing
 * attachments are skipped (never malformed); history images on a non-vision
 * model are skipped with a warning (documented decision); images on the
 * newest message of a non-vision model fail with MODEL_CAPABILITY_UNSUPPORTED.
 */

/** Conservative token estimate: ≥ 1 token per 3 bytes (documented floor). */
export function estimateTokens(text: string): number {
  const bytes = Buffer.byteLength(text, 'utf8');
  return Math.max(1, Math.ceil(bytes / 3));
}

const PER_MESSAGE_OVERHEAD = 4;

/**
 * Documented estimate: a raster image is charged as a flat 1024 tokens
 * against the context budget (no vision tokenizer is available for the
 * OpenAI-compatible llama.cpp surface; the constant errs on the safe side).
 */
export const IMAGE_TOKEN_ESTIMATE = 1024;

/** One attachment preloaded by the caller (all IO happens there). */
export interface PromptAttachment {
  id: string;
  filename: string;
  kind: 'image' | 'text';
  /** Text: already-read, possibly truncated content. */
  text?: string;
  /** Text: fence language tag (file extension, defaulting to 'txt'). */
  ext?: string;
  /** Text: true when inlined content was cut at the inline limit. */
  truncated?: boolean;
  /** Image: data URL. */
  imageDataUrl?: string;
  /** Gone from storage: skipped with a warning (contracts §7). */
  missing?: boolean;
}

export interface PromptOptions {
  contextTokens: number;
  reservedOutputTokens: number;
  /** Token counter override (tests); defaults to the conservative estimate. */
  counter?: (text: string) => number;
  /** Phase 11: the selected model's vision capability. */
  vision?: boolean;
  /** Phase 11: preloaded attachments by id (history + new). */
  attachments?: Map<string, PromptAttachment>;
  /** Phase 11: ids attached to the NEW user message. */
  newUserAttachmentIds?: string[];
  /** Phase 11: skip hook — the caller logs missing/no-vision skips. */
  onAttachmentSkipped?: (attachmentId: string, reason: 'missing' | 'no-vision') => void;
}

export interface AssembleResult {
  messages: ProviderChatMessage[];
  /** Number of oldest non-system messages dropped to fit the budget. */
  dropped: number;
}

/** Longest backtick run inside the content; the fence is always longer. */
function fenceFor(content: string): string {
  let longest = 0;
  let run = 0;
  for (const ch of content) {
    if (ch === '`') {
      run += 1;
      if (run > longest) longest = run;
    } else {
      run = 0;
    }
  }
  return '`'.repeat(Math.max(3, longest + 1));
}

/** Text inline: fenced block labeled with the filename; a visible
 *  truncation marker when the content was cut (never in storage). */
function inlineTextAttachment(a: PromptAttachment): string {
  const body = a.text ?? '';
  const fence = fenceFor(body);
  const lang = a.ext ?? 'txt';
  const marker = a.truncated
    ? `\n[... truncated — showing the first ${body.length} characters]`
    : '';
  return `[Attached file: ${a.filename}]\n${fence}${lang}\n${body}${marker}\n${fence}`;
}

interface ExpandContext {
  vision: boolean;
  attachments?: Map<string, PromptAttachment>;
  onSkip?: PromptOptions['onAttachmentSkipped'];
  /** True for the newest user message: images must be supported. */
  isLatest: boolean;
}

/** Builds one user message's content: string when no images, parts
 *  otherwise. Emits nothing extra for attachment-less messages. */
function expandUserContent(
  body: string,
  ids: string[] | undefined,
  ctx: ExpandContext,
): string | ProviderContentPart[] {
  if (ids === undefined || ids.length === 0) return body;
  const textPieces: string[] = body.length > 0 ? [body] : [];
  const imageParts: ProviderContentPart[] = [];
  let skippedNoVision = 0;
  for (const id of ids) {
    const a = ctx.attachments?.get(id);
    // Missing (or not preloaded — same treatment): skip, never malformed.
    if (a === undefined || a.missing === true) {
      ctx.onSkip?.(id, 'missing');
      continue;
    }
    if (a.kind === 'text') {
      textPieces.push(inlineTextAttachment(a));
      continue;
    }
    if (!ctx.vision) {
      if (ctx.isLatest) {
        // Defense in depth: the generation route gates this before any
        // persistence (the authoritative check).
        throw new AppError(
          ErrorCode.MODEL_CAPABILITY_UNSUPPORTED,
          'This model cannot accept image attachments',
        );
      }
      // Documented decision: history images on a non-vision model are
      // skipped with a warning instead of failing the whole request.
      ctx.onSkip?.(id, 'no-vision');
      skippedNoVision += 1;
      continue;
    }
    if (a.imageDataUrl !== undefined) {
      imageParts.push({ type: 'image_url', image_url: { url: a.imageDataUrl } });
    } else {
      ctx.onSkip?.(id, 'missing');
    }
  }
  const text = textPieces.join('\n\n');
  if (imageParts.length === 0) {
    return skippedNoVision > 0 && text.length === 0 ? '' : text;
  }
  return [{ type: 'text', text }, ...imageParts];
}

/** Token cost of one message (text by count, images by the estimate). */
function messageCost(m: ProviderChatMessage, count: (text: string) => number): number {
  if (typeof m.content === 'string') return count(m.content) + PER_MESSAGE_OVERHEAD;
  let total = PER_MESSAGE_OVERHEAD;
  for (const part of m.content) {
    total += part.type === 'text' ? count(part.text) : IMAGE_TOKEN_ESTIMATE;
  }
  return total;
}

export function assemblePrompt(
  doc: ConversationDoc,
  newUserContent: string,
  opts: PromptOptions,
): AssembleResult {
  const count = opts.counter ?? estimateTokens;
  const budget = opts.contextTokens - opts.reservedOutputTokens;
  const vision = opts.vision ?? false;
  const ctx: ExpandContext = {
    vision,
    attachments: opts.attachments,
    onSkip: opts.onAttachmentSkipped,
    isLatest: false,
  };

  const systemMessages: ProviderChatMessage[] = doc.blocks
    .filter((b) => b.type === 'system')
    .map((b) => ({ role: 'system' as const, content: b.body }));

  const history: ProviderChatMessage[] = [];
  for (const b of doc.blocks) {
    if (b.type === 'user') {
      history.push({
        role: 'user',
        content: expandUserContent(b.body, b.attachments, ctx),
      });
    } else if (b.type === 'assistant' && b.body.length > 0) {
      history.push({ role: 'assistant', content: b.body });
    }
    // reasoning is never sent back; empty assistant bodies are skipped.
  }
  const newest: ProviderChatMessage = {
    role: 'user',
    content: expandUserContent(newUserContent, opts.newUserAttachmentIds, {
      ...ctx,
      isLatest: true,
    }),
  };

  const systemCost = systemMessages.reduce(
    (sum, m) => sum + count(m.content as string) + PER_MESSAGE_OVERHEAD,
    0,
  );
  const newestCost = messageCost(newest, count);
  if (systemCost + newestCost > budget) {
    throw new AppError(ErrorCode.CONTEXT_TOO_LARGE, 'The conversation is too large for this model');
  }

  // Drop the oldest non-system messages, whole messages only (attachments
  // included), until it fits.
  let start = 0;
  const totalCost = () =>
    systemCost +
    history.slice(start).reduce((sum, m) => sum + messageCost(m, count), 0) +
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
