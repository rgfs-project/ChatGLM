import { expect, test } from '@playwright/test';
import { longConversationTexts, register, seedConversation } from './helpers.js';

/**
 * Phase 7 E2E: layout and interaction behaviors of the core chat UI —
 * independent transcript scroll in a 200-message conversation, scroll
 * intent during streaming, sidebar collapse, and overlay geometry.
 * Deterministic: seeded files + the scripted mock provider.
 */

const FULL_ANSWER = 'Hello part1 part2 part3 part4 part5 part6 part7 part8 part9 part10 world';

test.use({ viewport: { width: 1280, height: 800 } });

test('a 200-message conversation scrolls inside the transcript; the page never scrolls', async ({
  page,
}) => {
  const user = await register(page);
  await seedConversation(page, user, 'Long chat', longConversationTexts(100));
  await page.goto('/');
  await page.getByRole('button', { name: /long chat/i }).click();

  const transcript = page.locator('.transcript');
  await expect(transcript.locator('.msg')).toHaveCount(200, { timeout: 15_000 });

  // The document fits the viewport exactly: the page itself never scrolls.
  const doc = await page.evaluate(() => {
    const el = document.scrollingElement as HTMLElement;
    return { scrollHeight: el.scrollHeight, clientHeight: el.clientHeight, y: window.scrollY };
  });
  expect(doc.scrollHeight).toBe(doc.clientHeight);
  expect(doc.y).toBe(0);

  // The transcript has its own scrollbar.
  const inner = await transcript.evaluate((el) => ({
    scrollHeight: el.scrollHeight,
    clientHeight: el.clientHeight,
  }));
  expect(inner.scrollHeight).toBeGreaterThan(inner.clientHeight);

  // Scrolling the transcript does not move the page.
  await transcript.evaluate((el) => {
    el.scrollTop = Math.floor(el.scrollHeight / 2);
  });
  await expect.poll(() => transcript.evaluate((el) => el.scrollTop)).toBeGreaterThan(100);
  expect(await page.evaluate(() => window.scrollY)).toBe(0);

  // And the sidebar stays in place while the transcript is mid-scroll.
  const brand = await page.locator('.brand').boundingBox();
  expect(brand?.y).toBeLessThan(100);
});

test('sending pushes the message to the top and the stream is not followed', async ({ page }) => {
  const user = await register(page);
  await seedConversation(page, user, 'Scroll chat', longConversationTexts(20));
  await page.goto('/');
  await page.getByRole('button', { name: /scroll chat/i }).click();

  const transcript = page.locator('.transcript');
  await expect(transcript.locator('.msg')).toHaveCount(40, { timeout: 15_000 });
  // An opened conversation starts at its latest message.
  await expect
    .poll(() => transcript.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight))
    .toBeLessThan(24);

  const composer = page.getByLabel('Message');
  await composer.fill('push me to the top');
  await composer.press('Enter');

  /** Distance from the transcript's top edge to the newest user message. */
  const offset = () =>
    transcript.evaluate((el) => {
      const users = el.querySelectorAll('.msg-user');
      const last = users[users.length - 1]!;
      return Math.round(last.getBoundingClientRect().top - el.getBoundingClientRect().top);
    });
  await expect.poll(offset).toBeLessThan(40);
  expect(await offset()).toBeGreaterThanOrEqual(0);

  const live = page.locator('.live-block');
  await expect(live.locator('.msg-assistant-body')).toContainText('part');
  const held = await transcript.evaluate((el) => el.scrollTop);
  await expect(live.locator('.msg-assistant-body')).toContainText('part5');
  expect(await transcript.evaluate((el) => el.scrollTop)).toBe(held);
  // Only the spacer is below the fold, so there is nothing to jump to.
  await expect(page.getByRole('button', { name: 'Latest' })).toHaveCount(0);

  // Scrolled away, the jump control brings the latest reply back.
  await transcript.evaluate((el) => {
    el.scrollTop = 0;
  });
  await page.getByRole('button', { name: 'Latest' }).click();
  await expect(page.locator('.msg-user').last()).toBeInViewport();

  await expect(page.locator('.transcript .msg-assistant').last()).toContainText('world', {
    timeout: 15_000,
  });
  expect(await page.locator('.transcript .msg-assistant').count()).toBe(21);
  const text = await page.locator('.transcript').innerText();
  expect(text).toContain(FULL_ANSWER);
  expect(text.split('Hello part1').length - 1).toBe(1);
  // The finished reply keeps the view where it was.
  await expect.poll(offset).toBeLessThan(40);
});

test('the sidebar collapses and expands; focus lands on the first nav item', async ({ page }) => {
  const user = await register(page);
  await seedConversation(page, user, 'Focus chat', [
    ['user', 'hello'],
    ['assistant', 'hi there'],
  ]);
  await page.goto('/');
  await page.getByRole('button', { name: /focus chat/i }).click();
  await expect(page.locator('.chat-title')).toHaveText('Focus chat');

  // Collapse to the rail: the shell class flips and the row titles hide.
  await page.getByRole('button', { name: 'Collapse sidebar' }).click();
  await expect(page.locator('.app-shell')).toHaveClass(/rail/);
  await expect(page.locator('.convo-title', { hasText: 'Focus chat' })).toBeHidden();
  await expect(page.locator('.brand')).toBeHidden();
  // The conversation stays open in the transcript.
  await expect(page.locator('.chat-title')).toHaveText('Focus chat');

  // Expand: the rows return and focus lands on the first nav item.
  await page.getByRole('button', { name: 'Expand sidebar' }).click();
  await expect(page.locator('.convo-title', { hasText: 'Focus chat' })).toBeVisible();
  await expect(page.locator('[data-focus-nav]')).toBeFocused();
});

test('the model dropdown at the bottom of the screen is never clipped', async ({ page }) => {
  const user = await register(page);
  await seedConversation(page, user, 'Overlay chat', [
    ['user', 'hello'],
    ['assistant', 'hi'],
  ]);
  await page.goto('/');
  await page.getByRole('button', { name: /overlay chat/i }).click();

  const btn = page.getByRole('button', { name: /^Model:/ });
  await btn.click();
  const menu = page.locator('.model-select-menu');
  await expect(menu).toBeVisible();

  // The menu opens upward over the transcript and fits the viewport fully.
  const box = (await menu.boundingBox())!;
  const vp = page.viewportSize()!;
  expect(box.y).toBeGreaterThanOrEqual(0);
  expect(box.y + box.height).toBeLessThanOrEqual(vp.height);

  // Escape closes and returns focus to the trigger.
  await page.keyboard.press('Escape');
  await expect(menu).toBeHidden();
  await expect(btn).toBeFocused();

  // Choosing another model updates the selection.
  await btn.click();
  await page.getByRole('option', { name: 'mock-model-b' }).click();
  await expect(page.getByRole('button', { name: /^Model: mock-model-b$/ })).toBeVisible();
});

test('New Chat opens the home screen and saves nothing until a message is sent', async ({
  page,
}) => {
  await register(page);
  await page.goto('/');
  await page.getByRole('button', { name: 'New Chat' }).click();
  await expect(page.getByRole('heading', { name: 'Where Should We Begin?' })).toBeVisible();
  await expect(page.getByLabel('Message')).toBeFocused();
  const res = await page.request.get('/api/conversations');
  expect(((await res.json()) as { conversations: unknown[] }).conversations).toEqual([]);
});

test('a short chat keeps the sent message in place when the reply finishes', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 660 });
  const user = await register(page);
  await seedConversation(page, user, 'Short chat', [
    ['user', 'hello'],
    ['assistant', 'Hello! How can I help you today?'],
  ]);
  await page.goto('/');
  await page.getByRole('button', { name: /short chat/i }).click();
  await page.getByLabel('Message').fill('write something');
  await page.getByLabel('Message').press('Enter');
  const offset = () =>
    page.locator('.transcript').evaluate((el) => {
      const last = [...el.querySelectorAll('.msg-user')].at(-1)!;
      return Math.round(last.getBoundingClientRect().top - el.getBoundingClientRect().top);
    });
  await expect.poll(offset).toBeLessThan(40);
  await expect(page.locator('.live-block')).toBeVisible();
  await expect(page.locator('.live-block')).toHaveCount(0, { timeout: 15_000 });
  await page.waitForTimeout(500);
  expect(await offset()).toBeLessThan(40);
});
