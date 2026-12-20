import {
  DATE_RE,
  NEEDS_ESCAPE_RE,
  UUID_RE,
  type AssistantBlock,
  type Block,
  type ConversationDoc,
} from './format.js';

/**
 * Pure serializer for `formatVersion: 1` (contracts §3.6): no clock, no
 * randomness, no I/O. `serialize(parse(serialize(x))) === serialize(x)` for
 * every valid model x.
 */

/** Quotes a value as a JSON string and neutralizes `<`, `>`, `&` so a value
 * can never contain `-->` (contracts §3.4). */
export function quoteValue(value: string): string {
  const json = JSON.stringify(value);
  return json.replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026');
}

/** Escapes delimiter-like content lines by prefixing one backslash (§3.5). */
function escapeBody(body: string): string {
  if (body.length === 0) return body;
  return body
    .split('\n')
    .map((line) => (NEEDS_ESCAPE_RE.test(line) ? `\\${line}` : line))
    .join('\n');
}

function serializeBlock(block: Block): string {
  // Canonical attribute order: id, status, provider, model, attachments.
  let attrs = `id=${block.id}`;
  if (block.type === 'assistant') {
    const a = block as AssistantBlock;
    attrs += ` status=${a.status}`;
    if (a.provider !== undefined) attrs += ` provider=${quoteValue(a.provider)}`;
    if (a.model !== undefined) attrs += ` model=${quoteValue(a.model)}`;
  } else if (block.type === 'user' && block.attachments !== undefined) {
    attrs += ` attachments=${quoteValue(block.attachments.join(','))}`;
  }
  return `<!-- cc:${block.type} ${attrs} -->`;
}

export function serializeConversation(doc: ConversationDoc): string {
  // Explicit validation: the serializer only ever sees valid models.
  if (doc.formatVersion !== 1) throw new Error('serializer requires formatVersion 1');
  if (typeof doc.title !== 'string' || doc.title.length < 1 || doc.title.length > 200) {
    throw new Error('serializer requires a title of 1-200 characters');
  }
  if (!DATE_RE.test(doc.createdAt) || !DATE_RE.test(doc.updatedAt)) {
    throw new Error('serializer requires canonical timestamps');
  }

  const front =
    '---\n' +
    'formatVersion: 1\n' +
    `title: ${quoteValue(doc.title)}\n` +
    `createdAt: ${JSON.stringify(doc.createdAt)}\n` +
    `updatedAt: ${JSON.stringify(doc.updatedAt)}\n` +
    '---\n';

  if (doc.blocks.length === 0) return front;

  const blocks = doc.blocks
    .map((b) => {
      if (
        b.type === 'system' ||
        b.type === 'user' ||
        b.type === 'assistant' ||
        b.type === 'reasoning'
      ) {
        if (!UUID_RE.test(b.id)) throw new Error('serializer requires canonical UUID ids');
      }
      return `${serializeBlock(b)}\n${escapeBody(b.body)}`;
    })
    .join('\n\n');
  return `${front}\n${blocks}\n`;
}
