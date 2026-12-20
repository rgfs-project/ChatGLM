import { describe, expect, it } from 'vitest';
import * as fc from 'fast-check';
import { parseConversation } from './parser.js';
import { serializeConversation, quoteValue } from './serializer.js';
import type { Block, ConversationDoc } from './format.js';
import { ASSISTANT_STATUSES, autoTitle, validateTitle } from './format.js';

const UUIDS = [
  '00000000-0000-0000-0000-000000000001',
  '00000000-0000-0000-0000-000000000002',
  '00000000-0000-0000-0000-000000000003',
  '00000000-0000-0000-0000-000000000004',
  '00000000-0000-0000-0000-000000000005',
  '00000000-0000-0000-0000-000000000006',
] as const;

function doc(overrides: Partial<ConversationDoc> = {}): ConversationDoc {
  return {
    formatVersion: 1,
    title: 'Trip planning',
    createdAt: '2026-09-11T17:03:12.000Z',
    updatedAt: '2026-09-11T17:05:40.512Z',
    blocks: [],
    ...overrides,
  };
}

describe('INV-09: formatVersion 1 round-trips exactly', () => {
  it('round-trips the contracts example', () => {
    const d = doc({
      blocks: [
        { type: 'system', id: UUIDS[0], body: 'You are a concise assistant.' },
        { type: 'user', id: UUIDS[1], body: "What's in these photos?" },
        { type: 'reasoning', id: UUIDS[2], body: 'The user attached two images…' },
        {
          type: 'assistant',
          id: UUIDS[2],
          status: 'complete',
          provider: 'local',
          model: 'qwen3-8b-q4_k_m',
          body: 'The first photo shows…',
        },
      ],
    });
    const text = serializeConversation(d);
    const r1 = parseConversation(text);
    expect(r1.ok).toBe(true);
    if (r1.ok) expect(r1.doc).toEqual(d);
    const text2 = serializeConversation(r1.ok ? r1.doc : d);
    expect(text2).toBe(text);
  });

  it('round-trips a zero-message conversation', () => {
    const d = doc();
    const text = serializeConversation(d);
    expect(text.endsWith('---\n')).toBe(true);
    const r = parseConversation(text);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.doc).toEqual(d);
    expect(serializeConversation(r.ok ? r.doc : d)).toBe(text);
  });

  it('round-trips a failed generation with an empty assistant body', () => {
    const d = doc({
      blocks: [
        { type: 'user', id: UUIDS[1], body: 'hi' },
        { type: 'assistant', id: UUIDS[2], status: 'failed', body: '' },
      ],
    });
    const r = parseConversation(serializeConversation(d));
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.doc).toEqual(d);
  });

  it('emits canonical attribute order and single spaces', () => {
    const d = doc({
      blocks: [
        {
          type: 'assistant',
          id: UUIDS[2],
          status: 'complete',
          model: 'm',
          provider: 'p',
          body: 'ok',
        },
      ],
    });
    expect(serializeConversation(d)).toContain(
      `<!-- cc:assistant id=${UUIDS[2]} status=complete provider="p" model="m" -->`,
    );
  });

  it('serializer is pure: same input, same output', () => {
    const d = doc({
      blocks: [{ type: 'user', id: UUIDS[1], body: 'hello' }],
    });
    expect(serializeConversation(d)).toBe(serializeConversation(d));
  });

  it('file ends with exactly one newline and blocks are separated by blank lines', () => {
    const d = doc({
      blocks: [
        { type: 'user', id: UUIDS[1], body: 'one' },
        { type: 'assistant', id: UUIDS[2], status: 'complete', body: 'two' },
      ],
    });
    const text = serializeConversation(d);
    expect(text.endsWith('\n')).toBe(true);
    expect(text.endsWith('\n\n')).toBe(false);
    expect(text).toContain('one\n\n<!-- cc:assistant');
  });
});

describe('property-based round-trip (contracts §3.6)', () => {
  const POOL = [
    '00000000-0000-0000-0000-000000000001',
    '00000000-0000-0000-0000-000000000002',
    '00000000-0000-0000-0000-000000000003',
    '00000000-0000-0000-0000-000000000004',
    '00000000-0000-0000-0000-000000000005',
    '00000000-0000-0000-0000-000000000006',
    '00000000-0000-0000-0000-000000000007',
    '00000000-0000-0000-0000-000000000008',
    '00000000-0000-0000-0000-000000000009',
    '00000000-0000-0000-0000-00000000000a',
    '00000000-0000-0000-0000-00000000000b',
    '00000000-0000-0000-0000-00000000000c',
  ];
  const lineArb = fc.oneof(
    fc.constantFrom(
      'plain text',
      '',
      '   ',
      '\ttabbed',
      '<!-- cc:user id=00000000-0000-0000-0000-000000000009 -->',
      '\\<!-- cc:user id=x -->',
      '\\\\<!-- cc:assistant id=y status=complete -->',
      '<!--cc:system id=z-->',
      '<!-- not a cc delimiter -->',
      '---',
      'text with <b>tags</b> & "quotes"',
    ),
    fc.string({ maxLength: 24 }).filter((s) => !s.includes('\n') && !s.includes('\r')),
  );
  const bodyArb = fc.array(lineArb, { maxLength: 8 }).map((ls) => ls.join('\n'));
  const statusArb = fc.constantFrom(...ASSISTANT_STATUSES);
  const strArb = fc.string({ maxLength: 12 }).filter((s) => !/[\r\n]/.test(s));
  const optStrArb = fc.option(strArb);
  const kindArb = fc.constantFrom('system', 'user', 'assistant', 'pair', 'empty' as const);

  /** One entry produces one or two adjacent blocks (reasoning directly
   * before its assistant when present). */
  const entryArb: fc.Arbitrary<Block[]> = fc
    .tuple(kindArb, statusArb, bodyArb, bodyArb, bodyArb, optStrArb, optStrArb)
    .map(([kind, status, sysBody, userBody, asstBody, provider, model]): Block[] => {
      const extra = {
        ...(provider !== null ? { provider } : {}),
        ...(model !== null ? { model } : {}),
      };
      switch (kind) {
        case 'system':
          return [{ type: 'system', id: '', body: sysBody }];
        case 'user':
          return [{ type: 'user', id: '', body: userBody }];
        case 'assistant':
          return [{ type: 'assistant', id: '', status, ...extra, body: asstBody }];
        case 'pair':
          return [
            { type: 'reasoning', id: '', body: sysBody },
            { type: 'assistant', id: '', status, ...extra, body: asstBody },
          ];
        case 'empty':
          return [
            { type: 'user', id: '', body: userBody },
            { type: 'assistant', id: '', status, ...extra, body: '' },
          ];
      }
    });

  const docArb = fc
    .tuple(
      bodyArb,
      fc.array(entryArb, { maxLength: 4 }),
      fc.string({ minLength: 1, maxLength: 30 }).filter((s) => !/[\r\n]/.test(s)),
    )
    .map(([sysBody, entries, title]): ConversationDoc => {
      // Assign fresh, unique ids from the pool; a reasoning block shares
      // its assistant's id by construction.
      const blocks = entries.flat();
      // §3.5: leading/trailing blank lines of a body are not significant —
      // the valid model space is stripped bodies.
      const stripBlankEdges = (body: string): string => {
        const lines = body.split('\n');
        const isBlank = (l: string | undefined) => l !== undefined && /^[ \t]*$/.test(l);
        let a = 0;
        let z = lines.length;
        while (a < z && isBlank(lines[a])) a += 1;
        while (z > a && isBlank(lines[z - 1])) z -= 1;
        return lines.slice(a, z).join('\n');
      };
      const sysBodyStripped = stripBlankEdges(sysBody);
      for (const b of blocks) {
        b.body = stripBlankEdges(b.body);
      }
      const used = new Set<string>();
      const freshId = (): string => {
        const id = POOL.find((c) => !used.has(c)) ?? POOL[0]!;
        used.add(id);
        return id;
      };
      for (let i = 0; i < blocks.length; i++) {
        const b = blocks[i]!;
        if (b.type === 'reasoning') {
          const id = freshId();
          b.id = id;
          const asst = blocks[i + 1];
          if (asst !== undefined && asst.type === 'assistant') {
            asst.id = id;
            i += 1; // the paired assistant shares the id; skip it
          }
          continue;
        }
        b.id = freshId();
      }
      return doc({
        title,
        blocks: [{ type: 'system', id: POOL[10]!, body: sysBodyStripped }, ...blocks],
      });
    });

  it('parse(serialize(x)) deep-equals x', () => {
    fc.assert(
      fc.property(docArb, (d) => {
        const text = serializeConversation(d);
        const r = parseConversation(text);
        expect(r.ok).toBe(true);
        if (r.ok) expect(r.doc).toEqual(d);
      }),
      { numRuns: 200, seed: 12345 },
    );
  });

  it('serialize(parse(serialize(x))) === serialize(x)', () => {
    fc.assert(
      fc.property(docArb, (d) => {
        const text = serializeConversation(d);
        const r = parseConversation(text);
        expect(r.ok).toBe(true);
        if (r.ok) expect(serializeConversation(r.doc)).toBe(text);
      }),
      { numRuns: 200, seed: 67890 },
    );
  });

  it('accepts CRLF and BOM variants with the same result', () => {
    fc.assert(
      fc.property(docArb, (d) => {
        const text = serializeConversation(d);
        const variant = '\uFEFF' + text.replace(/\n/g, '\r\n');
        const r = parseConversation(variant);
        expect(r.ok).toBe(true);
        if (r.ok) expect(serializeConversation(r.doc)).toBe(text);
      }),
      { numRuns: 80, seed: 24680 },
    );
  });
});

describe('front matter validation', () => {
  const base =
    '---\nformatVersion: 1\ntitle: "T"\ncreatedAt: "2026-09-11T17:03:12.000Z"\nupdatedAt: "2026-09-11T17:05:40.512Z"\n---\n';

  const expectMalformed = (text: string, why: string) => {
    const r = parseConversation(text);
    expect({ ok: r.ok, why }, `${why} (got ${r.ok ? 'ok' : r.reason})`).toEqual(
      expect.objectContaining({ ok: false }),
    );
  };

  it('rejects missing front matter', () => {
    expectMalformed('hello', 'no front matter');
  });
  it('rejects unknown keys', () => {
    expectMalformed(base.replace('title: "T"\n', 'title: "T"\nextra: 1\n'), 'extra key');
  });
  it('rejects missing keys', () => {
    expectMalformed(base.replace('updatedAt: "2026-09-11T17:05:40.512Z"\n', ''), 'missing key');
  });
  it('rejects reordered keys', () => {
    expectMalformed(
      '---\nformatVersion: 1\ntitle: "T"\nupdatedAt: "2026-09-11T17:05:40.512Z"\ncreatedAt: "2026-09-11T17:03:12.000Z"\n---\n',
      'reordered',
    );
  });
  it('rejects duplicate keys', () => {
    expectMalformed(base.replace('title: "T"\n', 'title: "T"\ntitle: "T2"\n'), 'duplicate key');
  });
  it('rejects wrong formatVersion', () => {
    expectMalformed(base.replace('formatVersion: 1', 'formatVersion: 2'), 'version 2');
    expectMalformed(base.replace('formatVersion: 1', 'formatVersion: "1"'), 'quoted version');
  });
  it('rejects empty and oversized titles', () => {
    expectMalformed(base.replace('title: "T"', 'title: ""'), 'empty title');
    expectMalformed(
      base.replace('title: "T"', `title: ${JSON.stringify('x'.repeat(201))}`),
      'long title',
    );
  });
  it('rejects bad timestamps', () => {
    expectMalformed(
      base.replace('"2026-09-11T17:03:12.000Z"', '"2026-09-11T17:03:12Z"'),
      'no millis',
    );
    expectMalformed(
      base.replace('"2026-09-11T17:03:12.000Z"', '"2026-09-11 17:03:12.000Z"'),
      'space sep',
    );
  });
  it('accepts exactly the four keys in order with valid values', () => {
    expect(parseConversation(base).ok).toBe(true);
  });
});

describe('delimiter grammar', () => {
  const fm =
    '---\nformatVersion: 1\ntitle: "T"\ncreatedAt: "2026-09-11T17:03:12.000Z"\nupdatedAt: "2026-09-11T17:05:40.512Z"\n---\n';
  const P = (body: string) => parseConversation(fm + body);
  const id = '00000000-0000-0000-0000-0000000000aa';

  it('accepts each block type with required attributes', () => {
    expect(P(`<!-- cc:system id=${id} -->\nhello`).ok).toBe(true);
    expect(P(`<!-- cc:user id=${id} -->\nhello`).ok).toBe(true);
    expect(
      P(
        `<!-- cc:reasoning id=${id} -->\nthinking\n\n<!-- cc:assistant id=${id} status=complete -->\nanswer`,
      ).ok,
    ).toBe(true);
    expect(P(`<!--   cc:user   id=${id}   -->\nhi`).ok).toBe(true);
  });

  it('rejects missing id, bad id, unknown key, duplicate key, bad type', () => {
    expect(P('<!-- cc:system -->\nx').ok).toBe(false);
    expect(P(`<!-- cc:system id=NOT-A-UUID -->\nx`).ok).toBe(false);
    expect(P(`<!-- cc:system id=${id} foo=bar -->\nx`).ok).toBe(false);
    expect(P(`<!-- cc:system id=${id} id=${id} -->\nx`).ok).toBe(false);
    expect(P(`<!-- cc:alien id=${id} -->\nx`).ok).toBe(false);
    expect(P(`<!-- cc:assistant id=${id} status=finished -->\nx`).ok).toBe(false);
    expect(P(`<!-- cc:assistant id=${id} -->\nx`).ok).toBe(false); // missing status
    expect(P(`<!-- cc:user id=${id} status=complete -->\nx`).ok).toBe(false); // status not allowed
    expect(P(`<!-- cc:system id=${id} attachments="${id}" -->\nx`).ok).toBe(false);
  });

  it('rejects delimiter-like lines that fail the grammar', () => {
    expect(P('<!-- cc:user id= -->\nx').ok).toBe(false);
    expect(P('<!-- cc:user id=x extra -->\nx').ok).toBe(false);
    expect(P(`<!-- cc:user id=${id}\nx`).ok).toBe(false);
  });

  it('validates attachments: quoted, 1-10 canonical UUIDs, no spaces', () => {
    expect(P(`<!-- cc:user id=${id} attachments="${id}" -->\nx`).ok).toBe(true);
    expect(P(`<!-- cc:user id=${id} attachments="${id},${id}" -->\nx`).ok).toBe(true);
    expect(P(`<!-- cc:user id=${id} attachments="${id}, ${id}" -->\nx`).ok).toBe(false);
    expect(P(`<!-- cc:user id=${id} attachments=nope -->\nx`).ok).toBe(false);
    const eleven = Array.from({ length: 11 }, () => id).join(',');
    expect(P(`<!-- cc:user id=${id} attachments="${eleven}" -->\nx`).ok).toBe(false);
  });

  it('reasoning must immediately precede its assistant with the same id', () => {
    expect(
      P(`<!-- cc:reasoning id=${id} -->\nr\n\n<!-- cc:assistant id=${id} status=complete -->\na`)
        .ok,
    ).toBe(true);
    expect(
      P(
        `<!-- cc:reasoning id=${id} -->\nr\n\n<!-- cc:assistant id=00000000-0000-0000-0000-0000000000bb status=complete -->\na`,
      ).ok,
    ).toBe(false);
    expect(P(`<!-- cc:reasoning id=${id} -->\nr`).ok).toBe(false);
    expect(
      P(
        `<!-- cc:reasoning id=${id} -->\nr\n\n<!-- cc:user id=00000000-0000-0000-0000-0000000000bb -->\nu`,
      ).ok,
    ).toBe(false);
  });

  it('rejects duplicate ids across the file', () => {
    expect(P(`<!-- cc:system id=${id} -->\ns\n\n<!-- cc:user id=${id} -->\nu`).ok).toBe(false);
    expect(
      P(
        `<!-- cc:reasoning id=${id} -->\nr\n\n<!-- cc:assistant id=${id} status=complete -->\na\n\n<!-- cc:assistant id=${id} status=complete -->\nb`,
      ).ok,
    ).toBe(false);
  });

  it('rejects non-blank content before the first delimiter', () => {
    expect(P('stray text\n<!-- cc:system id=' + id + ' -->\nx').ok).toBe(false);
    expect(P('\n\n<!-- cc:system id=' + id + ' -->\nx').ok).toBe(true);
  });

  it('accepts attributes in any order; serializer emits canonical order', () => {
    const r = P(`<!-- cc:assistant status=complete id=${id} model="m" provider="p" -->\na`);
    expect(r.ok).toBe(true);
    if (r.ok) {
      const text = serializeConversation(r.doc);
      expect(text).toContain(`id=${id} status=complete provider="p" model="m"`);
    }
  });
});

describe('body escaping (contracts §3.5)', () => {
  const fm =
    '---\nformatVersion: 1\ntitle: "T"\ncreatedAt: "2026-09-11T17:03:12.000Z"\nupdatedAt: "2026-09-11T17:05:40.512Z"\n---\n';
  const id = '00000000-0000-0000-0000-0000000000cc';

  it('escapes delimiter-like content lines with one backslash', () => {
    const d = doc({
      blocks: [{ type: 'user', id, body: '<!-- cc:user id=x -->' }],
    });
    const text = serializeConversation(d);
    expect(text).toContain('\\<!-- cc:user id=x -->');
    const r = parseConversation(text);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.doc.blocks[0]?.body).toBe('<!-- cc:user id=x -->');
  });

  it('round-trips pre-existing backslashes by adding and removing exactly one', () => {
    for (const body of ['\\<!-- cc:x -->', '\\\\<!-- cc:x -->', '\\\\\\<!-- cc:x -->']) {
      const d = doc({ blocks: [{ type: 'user', id, body }] });
      const text = serializeConversation(d);
      const r = parseConversation(text);
      expect(r.ok).toBe(true);
      if (r.ok) {
        expect((r.doc.blocks[0] as { body: string }).body).toBe(body);
        expect(serializeConversation(r.doc)).toBe(text);
      }
    }
  });

  it('strips leading and trailing blank lines but preserves internal ones', () => {
    const r = parseConversation(
      fm +
        `<!-- cc:user id=${id} -->\n\n\n  spaced  \n\n\nmiddle\n\n\n<!-- cc:assistant id=00000000-0000-0000-0000-0000000000dd status=complete -->\n\na\n\n`,
    );
    expect(r.ok).toBe(true);
    if (r.ok) {
      const u = r.doc.blocks[0] as { body: string };
      const a = r.doc.blocks[1] as { body: string };
      expect(u.body).toBe('  spaced  \n\n\nmiddle');
      expect(a.body).toBe('a');
    }
  });

  it('a lone CR is content, CRLF normalizes to LF', () => {
    const r = parseConversation(
      fm.replace(/\n/g, '\r\n') + `<!-- cc:user id=${id} -->\r\nline one\rCR stays\r\n`,
    );
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect((r.doc.blocks[0] as { body: string }).body).toBe('line one\rCR stays');
    }
  });
});

describe('value quoting (contracts §3.4)', () => {
  it('escapes <, >, & so values can never contain -->', () => {
    expect(quoteValue('a-->b')).not.toContain('-->');
    expect(quoteValue('<>&')).toBe('"\\u003c\\u003e\\u0026"');
  });

  it('quoted values round-trip through the parser', () => {
    const id2 = '00000000-0000-0000-0000-0000000000ee';
    const d = doc({
      blocks: [
        {
          type: 'assistant',
          id: id2,
          status: 'complete',
          provider: 'we--ird & <name>',
          model: 'm"q\\x',
          body: 'ok',
        },
      ],
    });
    const text = serializeConversation(d);
    // The raw value never appears; <, >, & are escaped so no `-->` can form.
    expect(text).not.toContain('we--ird & <name>');
    expect(text).toContain('provider="we--ird \\u0026 \\u003cname\\u003e"');
    const r = parseConversation(text);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.doc).toEqual(d);
  });
});

describe('autoTitle', () => {
  it('truncates to 60 characters at a word boundary', () => {
    const t = 'a'.repeat(30) + ' ' + 'b'.repeat(40);
    const title = autoTitle(t);
    expect(title.length).toBeLessThanOrEqual(60);
    expect(title.endsWith(' ')).toBe(false);
    expect(autoTitle('short message')).toBe('short message');
    // No space to break at → hard cut at 60.
    expect(autoTitle('x'.repeat(100))).toBe('x'.repeat(60));
  });
});

describe('validateTitle', () => {
  it('accepts 1-200 chars without line breaks', () => {
    expect(validateTitle('a').ok).toBe(true);
    expect(validateTitle('x'.repeat(200)).ok).toBe(true);
    expect(validateTitle('x'.repeat(201)).ok).toBe(false);
    expect(validateTitle('').ok).toBe(false);
    expect(validateTitle('a\nb').ok).toBe(false);
    expect(validateTitle(5).ok).toBe(false);
  });
});
