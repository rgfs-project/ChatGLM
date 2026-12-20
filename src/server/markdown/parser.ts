import YAML from 'yaml';
import {
  ASSISTANT_STATUSES,
  DATE_RE,
  DELIMITER_LIKE_RE,
  ESCAPED_DELIMITER_LIKE_RE,
  UUID_RE,
  validateTitle,
  type AssistantStatus,
  type Block,
  type ConversationDoc,
  type ParseResult,
} from './format.js';

/**
 * Parser for `formatVersion: 1` conversation Markdown (contracts §3).
 * Returns a typed result; never throws for content problems. Filesystem
 * failures are a separate error class (IoError in format.ts).
 */

interface ParsedAttrs {
  id?: string;
  status?: string;
  provider?: string;
  model?: string;
  attachments?: string;
  raw: Array<{ key: string; value: string }>;
}

type DelimType = 'system' | 'user' | 'reasoning' | 'assistant';
const ALLOWED_KEYS: Record<DelimType, ReadonlySet<string>> = {
  system: new Set(['id']),
  user: new Set(['id', 'attachments']),
  reasoning: new Set(['id']),
  assistant: new Set(['id', 'status', 'provider', 'model']),
};

function fail(reason: string, line: number): ParseResult {
  return { ok: false, reason, line };
}

/** Parses one delimiter line per the §3.4 grammar. Returns null on no-match. */
function parseDelimiterLine(line: string): { type: DelimType; attrs: ParsedAttrs } | null {
  let rest = line;
  const ws = () => {
    const m = /^[ \t]*/.exec(rest);
    rest = rest.slice(m ? m[0].length : 0);
  };
  ws();
  if (!rest.startsWith('<!--')) return null;
  rest = rest.slice(4);
  ws();
  if (!rest.startsWith('cc:')) return null;
  rest = rest.slice(3);

  // TYPE
  const typeMatch = /^(system|user|reasoning|assistant)(?=[ \t]|$)/.exec(rest);
  if (!typeMatch) return null;
  const type = typeMatch[1] as DelimType;
  rest = rest.slice(typeMatch[0].length);

  const attrs: ParsedAttrs = { raw: [] };
  const seen = new Set<string>();
  for (;;) {
    ws();
    if (rest.startsWith('-->')) {
      rest = rest.slice(3);
      ws();
      if (rest.length !== 0) return null;
      return { type, attrs };
    }
    if (rest.length === 0) return null;
    // One attribute: KEY = VALUE
    const keyMatch = /^(id|status|provider|model|attachments)=/.exec(rest);
    if (!keyMatch) return null;
    const key = keyMatch[1];
    if (key === undefined) return null;
    if (seen.has(key)) return null; // duplicate key
    seen.add(key);
    rest = rest.slice(keyMatch[0].length);

    let value: string;
    if (rest.startsWith('"')) {
      // QUOTED: a JSON string literal.
      // eslint-disable-next-line no-control-regex -- JSON strings exclude control characters
      const q = /^"(?:[^"\\\u0000-\u001f]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*"/.exec(rest);
      const quoted = q?.[0];
      if (quoted === undefined) return null;
      try {
        value = JSON.parse(quoted) as string;
      } catch {
        return null;
      }
      rest = rest.slice(quoted.length);
    } else {
      const b = /^[A-Za-z0-9._-]+/.exec(rest);
      const bare = b?.[0];
      if (bare === undefined) return null;
      value = bare;
      rest = rest.slice(bare.length);
    }
    attrs.raw.push({ key, value });
    if (key === 'id') attrs.id = value;
    else if (key === 'status') attrs.status = value;
    else if (key === 'provider') attrs.provider = value;
    else if (key === 'model') attrs.model = value;
    else if (key === 'attachments') attrs.attachments = value;
    // A bare value must be followed by whitespace, another attr, or `-->` —
    // enforced implicitly: the loop consumes WS then expects `-->` or KEY=.
  }
}

function attrsToBlock(
  type: DelimType,
  attrs: ParsedAttrs,
  line: number,
): { ok: true; block: Block } | ParseResult {
  const allowed = ALLOWED_KEYS[type];
  for (const { key } of attrs.raw) {
    if (!allowed.has(key)) return fail(`attribute "${key}" not allowed on cc:${type}`, line);
  }
  const id = attrs.id;
  if (id === undefined || !UUID_RE.test(id)) return fail('missing or invalid id', line);

  switch (type) {
    case 'system':
      return { ok: true, block: { type: 'system', id, body: '' } };
    case 'user': {
      let attachments: string[] | undefined;
      if (attrs.attachments !== undefined) {
        if (!/^[0-9a-f-]{36}(,[0-9a-f-]{36})*$/.test(attrs.attachments)) {
          return fail('invalid attachments list', line);
        }
        const parts = attrs.attachments.split(',');
        if (parts.length < 1 || parts.length > 10)
          return fail('attachments must list 1-10 ids', line);
        for (const p of parts) {
          if (!UUID_RE.test(p)) return fail('invalid attachment id', line);
        }
        attachments = parts;
      }
      return {
        ok: true,
        block: { type: 'user', id, ...(attachments ? { attachments } : {}), body: '' },
      };
    }
    case 'reasoning':
      return { ok: true, block: { type: 'reasoning', id, body: '' } };
    case 'assistant': {
      if (attrs.status === undefined) return fail('cc:assistant requires status', line);
      if (!(ASSISTANT_STATUSES as readonly string[]).includes(attrs.status)) {
        return fail('invalid status', line);
      }
      const block: Block = {
        type: 'assistant',
        id,
        status: attrs.status as AssistantStatus,
        body: '',
      };
      if (attrs.provider !== undefined) {
        (block as { provider?: string }).provider = attrs.provider;
      }
      if (attrs.model !== undefined) {
        (block as { model?: string }).model = attrs.model;
      }
      return { ok: true, block };
    }
  }
}

export function parseConversation(rawInput: string): ParseResult {
  let text = rawInput.startsWith('\uFEFF') ? rawInput.slice(1) : rawInput;
  text = text.replace(/\r\n/g, '\n');
  const lines = text.split('\n');

  // ---- Front matter (contracts §3.3) ----
  if (lines[0] !== '---') return fail('file must begin with a --- front-matter delimiter', 1);
  let closeIdx = -1;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i] === '---') {
      closeIdx = i;
      break;
    }
    if (lines[i]?.trimEnd() === '---')
      return fail('front-matter delimiter must be exactly ---', i + 1);
  }
  if (closeIdx === -1) return fail('unterminated front matter', 1);

  let front: unknown;
  try {
    front = YAML.parse(lines.slice(1, closeIdx).join('\n'), { uniqueKeys: true });
  } catch (err) {
    return fail(
      `front matter is not valid YAML: ${err instanceof Error ? err.message.split('\n')[0] : 'error'}`,
      1,
    );
  }
  if (front === null || typeof front !== 'object' || Array.isArray(front)) {
    return fail('front matter must be a mapping', 1);
  }
  const keys = Object.keys(front as Record<string, unknown>);
  const expected = ['formatVersion', 'title', 'createdAt', 'updatedAt'];
  if (keys.length !== expected.length || keys.some((k, i) => k !== expected[i])) {
    return fail(`front matter keys must be exactly [${expected.join(', ')}] in order`, 1);
  }
  const fm = front as Record<string, unknown>;
  if (fm.formatVersion !== 1 || typeof fm.formatVersion !== 'number') {
    return fail('formatVersion must be the integer 1', 1);
  }
  const titleCheck = validateTitle(fm.title);
  if (!titleCheck.ok)
    return fail('title must be a string of 1-200 characters without line breaks', 1);
  if (typeof fm.createdAt !== 'string' || !DATE_RE.test(fm.createdAt)) {
    return fail('createdAt must be YYYY-MM-DDTHH:mm:ss.sssZ', 1);
  }
  if (typeof fm.updatedAt !== 'string' || !DATE_RE.test(fm.updatedAt)) {
    return fail('updatedAt must be YYYY-MM-DDTHH:mm:ss.sssZ', 1);
  }

  const doc: ConversationDoc = {
    formatVersion: 1,
    title: titleCheck.title,
    createdAt: fm.createdAt,
    updatedAt: fm.updatedAt,
    blocks: [],
  };

  // ---- Body (contracts §3.5) ----
  const usedIds = new Set<string>();
  let i = closeIdx + 1;
  let current: Block | null = null;
  let sawFirstDelimiter = false;
  const bodyLines: string[] = [];

  const finishBlock = (): void => {
    if (!current) return;
    // Strip leading/trailing blank lines; preserve everything else.
    let start = 0;
    let end = bodyLines.length;
    while (start < end && /^[ \t]*$/.test(bodyLines[start] ?? '')) start++;
    while (end > start && /^[ \t]*$/.test(bodyLines[end - 1] ?? '')) end--;
    current.body = bodyLines.slice(start, end).join('\n');
    doc.blocks.push(current);
  };

  for (; i < lines.length; i++) {
    const line = lines[i];
    if (line === undefined) break;
    const lineNo = i + 1;

    if (ESCAPED_DELIMITER_LIKE_RE.test(line)) {
      // Escaped content line: remove exactly one leading backslash.
      bodyLines.push(line.replace(/^\\/, ''));
      continue;
    }

    const delim = DELIMITER_LIKE_RE.test(line) ? parseDelimiterLine(line) : null;
    if (DELIMITER_LIKE_RE.test(line) && !delim) {
      return fail('delimiter-like line does not match the cc: grammar', lineNo);
    }

    if (delim) {
      // Structural checks.
      if (!sawFirstDelimiter) {
        // Text before the first delimiter must be blank only.
        for (let j = closeIdx + 1; j < i; j++) {
          if (!/^[ \t]*$/.test(lines[j] ?? '')) {
            return fail('non-blank content before the first delimiter', j + 1);
          }
        }
        sawFirstDelimiter = true;
      } else {
        finishBlock();
      }

      // reasoning/assistant adjacency (checked when the next block arrives).
      const prev = doc.blocks.at(-1);
      if (prev?.type === 'reasoning') {
        // A reasoning block must be immediately followed by an assistant
        // block with the same id.
        if (delim.type !== 'assistant' || delim.attrs.id !== prev.id) {
          return fail(
            'cc:reasoning must be immediately followed by cc:assistant with the same id',
            lineNo - 1,
          );
        }
      }
      if (delim.type !== 'reasoning') {
        // system/user/assistant ids are unique across the file; a reasoning
        // block immediately before shares its assistant's id and is allowed.
        if (delim.attrs.id !== undefined && usedIds.has(delim.attrs.id)) {
          return fail('duplicate id within conversation', lineNo);
        }
        if (delim.attrs.id !== undefined) usedIds.add(delim.attrs.id);
      }

      const attrResult = attrsToBlock(delim.type, delim.attrs, lineNo);
      if (!attrResult.ok) return attrResult;
      if (!('block' in attrResult)) return fail('invalid delimiter', lineNo);
      current = attrResult.block;
      bodyLines.length = 0;
      continue;
    }

    // Content line.
    if (!sawFirstDelimiter) {
      if (!line.match(/^[ \t]*$/)) {
        return fail('non-blank content before the first delimiter', lineNo);
      }
      continue; // blank lines before the first delimiter are ignored
    }
    bodyLines.push(line);
  }

  if (!sawFirstDelimiter) {
    // Only blank lines after front matter → valid zero-message conversation.
    return { ok: true, doc };
  }

  if (current?.type === 'reasoning') {
    return fail(
      'cc:reasoning must be immediately followed by cc:assistant with the same id',
      lines.length,
    );
  }
  finishBlock();
  return { ok: true, doc };
}
