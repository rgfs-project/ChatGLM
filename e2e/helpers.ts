import { randomUUID } from 'node:crypto';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { expect, type Page } from '@playwright/test';

/**
 * Phase 7 E2E helpers: register over the API (cookies land in the browser
 * context's shared jar) and seed conversations by writing the canonical
 * Markdown file directly — the store re-reads from disk, so seeded content
 * appears without any server-side seeding hooks.
 */

const PASSWORD = 'e2e-password-123';

export interface Registered {
  userId: string;
  csrfToken: string;
}

/**
 * Registers a user over the API and returns session context. Pass a fixed
 * username for screenshot tests: the name is painted in the sidebar, so it
 * must be deterministic for visual comparisons. `base` targets a server
 * other than the shared suite server (restart-isolation test).
 */
export async function register(page: Page, username?: string, base = ''): Promise<Registered> {
  const res = await page.request.post(`${base}/api/auth/register`, {
    data: {
      username: username ?? `ui-${Date.now()}-${Math.floor(Math.random() * 1_000_000)}`,
      password: PASSWORD,
    },
  });
  expect(res.ok()).toBeTruthy();
  const body = (await res.json()) as { user: { id: string }; csrfToken: string };
  return { userId: body.user.id, csrfToken: body.csrfToken };
}

/** One canonical message block (`formatVersion: 1`, contracts §3.6). */
function messageBlock(role: 'user' | 'assistant', text: string): string {
  if (role === 'user') return `<!-- cc:user id=${randomUUID()} -->\n${text}`;
  return `<!-- cc:assistant id=${randomUUID()} status=complete provider="mock" model="mock-model-a" -->\n${text}`;
}

/** Builds a canonical conversation file body from (role, text) pairs. */
export function conversationFile(
  title: string,
  texts: ReadonlyArray<readonly ['user' | 'assistant', string]>,
): string {
  const now = '2026-01-01T00:00:00.000Z';
  const front =
    '---\n' +
    'formatVersion: 1\n' +
    `title: ${JSON.stringify(title)}\n` +
    `createdAt: ${JSON.stringify(now)}\n` +
    `updatedAt: ${JSON.stringify(now)}\n` +
    '---\n';
  if (texts.length === 0) return `${front}\n`;
  const blocks = texts.map(([role, text]) => messageBlock(role, text)).join('\n\n');
  return `${front}\n${blocks}\n`;
}

/**
 * Creates a conversation over the API, then replaces its file with the
 * given messages. The store derives its index by scanning files, so the
 * seeded conversation is listed on the next request.
 */
export async function seedConversation(
  page: Page,
  user: Registered,
  title: string,
  texts: ReadonlyArray<readonly ['user' | 'assistant', string]>,
): Promise<string> {
  const res = await page.request.post('/api/conversations', {
    headers: { 'X-CSRF-Token': user.csrfToken },
    data: {},
  });
  if (!res.ok()) {
    const body = (await res.text()).slice(0, 300);
    throw new Error(`seed POST /api/conversations failed: ${res.status()} ${body}`);
  }
  const { id } = (await res.json()) as { id: string };
  const dataDir = process.env.E2E_DATA_DIR;
  expect(dataDir, 'E2E_DATA_DIR must be exported by the global setup').toBeTruthy();
  const userDir = join(dataDir!, user.userId);
  const file = join(userDir, 'chats', `${id}.md`);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, conversationFile(title, texts), 'utf8');
  // The conversation list is served from a derived per-user index; drop it so
  // the server rebuilds from the canonical files (INV-11: rebuildable).
  await rm(join(userDir, 'index', 'chats.json'), { force: true });
  return id;
}

/** N user/assistant pairs, e.g. 100 pairs = 200 messages. */
export function longConversationTexts(
  pairs: number,
): Array<readonly ['user' | 'assistant', string]> {
  const texts: Array<readonly ['user' | 'assistant', string]> = [];
  for (let i = 0; i < pairs; i++) {
    texts.push(['user', `Question ${i}: how does the transcript handle long histories?`]);
    texts.push([
      'assistant',
      `Answer ${i}. The transcript scrolls on its own; the page never moves. ` +
        'The quick brown fox jumps over the lazy dog, and the layout keeps ' +
        'the header, the sidebar, and the composer in place regardless of history length.',
    ]);
  }
  return texts;
}
