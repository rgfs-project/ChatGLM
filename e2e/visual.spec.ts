import { expect, test, type Page } from '@playwright/test';
import { register, seedConversation } from './helpers.js';

/**
 * Phase 7 visual regression: screenshot comparisons against baselines in
 * tests/visual-baselines/. Animations and transitions are frozen before
 * capture so a running shimmer or blinking cursor cannot produce flakes;
 * everything else is the real rendered app.
 */

test.use({ viewport: { width: 1280, height: 800 } });

/** Freezes CSS animation/transition so frames are comparable. */
async function freeze(page: Page): Promise<void> {
  await page.addStyleTag({
    content: [
      '*, *::before, *::after { animation: none !important; transition: none !important; caret-color: transparent !important; }',
      // Infinite animations are inherently phase-dependent (Playwright pauses
      // them where they happen to be), so the streaming decorations render
      // in their static form instead: the cursor keeps its layout slot but
      // never paints; the shimmer falls back to its reduced-motion text.
      '.cursor { visibility: hidden !important; }',
      '.reasoning.shimmer > summary { background: none !important; -webkit-background-clip: initial !important; background-clip: initial !important; color: var(--text-3) !important; }',
    ].join('\n'),
  });
}

test('visual: empty state with no conversations', async ({ page }) => {
  await register(page, 'visual-empty');
  await page.goto('/');
  await expect(page.getByText(/what's on your mind today/i)).toBeVisible();
  await freeze(page);
  await expect(page).toHaveScreenshot('empty-state.png');
});

test('visual: conversation with rendered messages', async ({ page }) => {
  const user = await register(page, 'visual-chat');
  await seedConversation(page, user, 'Markdown chat', [
    ['user', 'Show me a list and some code'],
    [
      'assistant',
      'Here is a list:\n\n- one\n- two\n\nAnd some code:\n\n```ts\nconst x: number = 1;\n```',
    ],
    ['user', 'Nice. What about links?'],
    ['assistant', 'See [the docs](https://example.com) for more. **Bold** and *italic* work too.'],
  ]);
  await page.goto('/');
  await page.getByRole('button', { name: /markdown chat/i }).click();
  await expect(page.locator('.transcript .msg')).toHaveCount(4);
  await expect(page.locator('.transcript pre')).toBeVisible();
  await freeze(page);
  await expect(page).toHaveScreenshot('conversation.png');
});

test('visual: sidebar rail (collapsed to icons)', async ({ page }) => {
  const user = await register(page, 'visual-rail');
  await seedConversation(page, user, 'Rail chat', [
    ['user', 'hello'],
    ['assistant', 'hi'],
  ]);
  await page.goto('/');
  await page.getByRole('button', { name: /rail chat/i }).click();
  await expect(page.locator('.transcript .msg')).toHaveCount(2);
  await page.getByRole('button', { name: 'Collapse sidebar' }).click();
  await expect(page.locator('.app-shell')).toHaveClass(/rail/);
  // The 200ms slide (DESIGN.md §7) must settle before capture.
  await page.waitForTimeout(320);
  await freeze(page);
  await expect(page).toHaveScreenshot('sidebar-rail.png');
});

test('visual: sidebar expanded (default)', async ({ page }) => {
  const user = await register(page, 'visual-expanded');
  await seedConversation(page, user, 'Expanded chat', [
    ['user', 'hello'],
    ['assistant', 'hi'],
  ]);
  await page.goto('/');
  await page.getByRole('button', { name: /expanded chat/i }).click();
  await expect(page.locator('.transcript .msg')).toHaveCount(2);
  await expect(page.locator('.app-shell')).toHaveClass(/expanded/);
  await freeze(page);
  await expect(page).toHaveScreenshot('sidebar-expanded.png');
});

test('visual: streaming state with reasoning and cursor', async ({ page }) => {
  const user = await register(page, 'visual-stream');
  await seedConversation(page, user, 'Stream chat', [['user', 'what is streaming?']]);
  await page.goto('/');
  await page.getByRole('button', { name: /stream chat/i }).click();
  await expect(page.locator('.transcript .msg')).toHaveCount(1);

  const composer = page.getByLabel('Message');
  await composer.fill('go');
  await composer.press('Enter');

  const live = page.locator('.live-block');
  await expect(live).toBeVisible();
  // The mock holds on "Hello" for 2.5 s: the captured frame is deterministic.
  await expect(live.locator('.msg-assistant-body')).toContainText('Hello');
  await freeze(page);
  await expect(page).toHaveScreenshot('streaming.png');

  // Let the generation finish so the test leaves no server-side work behind.
  await expect(page.locator('.transcript .msg-assistant').last()).toContainText('world', {
    timeout: 15_000,
  });
});
