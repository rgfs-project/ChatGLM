/**
 * Conversation Markdown model — `formatVersion: 1` (contracts §3).
 * The format is frozen; these types are the in-memory representation the
 * parser produces and the serializer consumes.
 */

export const ASSISTANT_STATUSES = [
  'complete',
  'cancelled',
  'failed',
  'timed_out',
  'interrupted',
] as const;
export type AssistantStatus = (typeof ASSISTANT_STATUSES)[number];

export interface SystemBlock {
  type: 'system';
  id: string;
  body: string;
}

export interface UserBlock {
  type: 'user';
  id: string;
  attachments?: string[];
  body: string;
}

export interface ReasoningBlock {
  type: 'reasoning';
  id: string;
  body: string;
}

export interface AssistantBlock {
  type: 'assistant';
  id: string;
  status: AssistantStatus;
  provider?: string;
  model?: string;
  body: string;
}

export type Block = SystemBlock | UserBlock | ReasoningBlock | AssistantBlock;

export interface ConversationDoc {
  formatVersion: 1;
  title: string;
  createdAt: string;
  updatedAt: string;
  blocks: Block[];
}

export type ParseResult =
  { ok: true; doc: ConversationDoc } | { ok: false; reason: string; line: number };

export class IoError extends Error {
  constructor(
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'IoError';
  }
}

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export const DATE_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

/** A delimiter-like line: `^[ \t]*<!--[ \t]*cc:` (contracts §3.4). */
export const DELIMITER_LIKE_RE = /^[ \t]*<!--[ \t]*cc:/;

/** An escaped delimiter-like content line: one or more leading backslashes. */
export const ESCAPED_DELIMITER_LIKE_RE = /^\\+[ \t]*<!--[ \t]*cc:/;

/**
 * The serializer escapes any line that would parse as an escaped or bare
 * delimiter: `^[\\]*[ \t]*<!--[ \t]*cc:` — zero or more backslashes, then
 * something delimiter-like (contracts §3.5). This round-trips for any
 * number of pre-existing backslashes.
 */
export const NEEDS_ESCAPE_RE = /^[\\]*[ \t]*<!--[ \t]*cc:/;

/**
 * Title rules (contracts §3.3): 1-200 characters, no line breaks.
 * Length is measured in UTF-16 code units.
 */
export function validateTitle(title: unknown): { ok: true; title: string } | { ok: false } {
  if (typeof title !== 'string') return { ok: false };
  if (title.length < 1 || title.length > 200) return { ok: false };
  // eslint-disable-next-line no-control-regex -- line-break detection is the point
  if (/[\r\n\u000b\u000c\u0085\u2028\u2029]/.test(title)) return { ok: false };
  return { ok: true, title };
}

/** Auto-title: first user message truncated to 60 chars at a word boundary. */
export function autoTitle(firstUserMessage: string): string {
  const t = firstUserMessage.replace(/\s+/g, ' ').trim();
  if (t.length <= 60) return t;
  const cut = t.slice(0, 60);
  const lastSpace = cut.lastIndexOf(' ');
  return lastSpace > 0 ? cut.slice(0, lastSpace) : cut;
}
