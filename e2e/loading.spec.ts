import { expect, test } from '@playwright/test';
import { register, seedConversation } from './helpers.js';

/**
 * Phase 8 E2E: loading and switching behaviors in a real browser —
 * rapid conversation switching paints only the last target, and a slow
 * cold load never flashes the wrong state (neutral frame, then content).
 */

test.use({ viewport: { width: 1280, height: 800 } });

test('rapid conversation switching paints only the last target', async ({ page }) => {
  const user = await register(page);
  await seedConversation(page, user, 'Alpha chat', [
    ['user', 'alpha question'],
    ['assistant', 'alpha answer'],
  ]);
  await seedConversation(page, user, 'Beta chat', [
    ['user', 'beta question'],
    ['assistant', 'beta answer'],
  ]);
  await seedConversation(page, user, 'Gamma chat', [
    ['user', 'gamma question'],
    ['assistant', 'gamma answer'],
  ]);
  await page.goto('/');

  const alpha = page.getByRole('button', { name: /alpha chat/i });
  const beta = page.getByRole('button', { name: /beta chat/i });
  const gamma = page.getByRole('button', { name: /gamma chat/i });
  await expect(gamma).toBeVisible();

  // Fire the clicks with no waiting between them.
  await alpha.click({ noWaitAfter: true });
  await beta.click({ noWaitAfter: true });
  await gamma.click({ noWaitAfter: true });
  await alpha.click({ noWaitAfter: true });
  await gamma.click();

  // Only the final target's content may be painted.
  await expect(page.getByRole('heading', { name: 'Gamma chat' })).toBeVisible();
  await expect(page.locator('.transcript')).toContainText('gamma answer');
  await expect(page.locator('.transcript')).not.toContainText('alpha answer');
  await expect(page.locator('.transcript')).not.toContainText('beta answer');
});

test('a slow cold load never flashes: neutral frame, quiet pending, then content', async ({
  page,
}) => {
  const user = await register(page);
  await seedConversation(page, user, 'Slow chat', [
    ['user', 'hello over a slow network'],
    ['assistant', 'the answer arrives eventually'],
  ]);

  // Throttle every API call: nothing resolves quickly.
  await page.route('**/api/**', async (route) => {
    await new Promise((r) => setTimeout(r, 600));
    await route.continue();
  });

  await page.goto('/');

  // While everything is in flight: the neutral frame, never the login
  // screen and never a partial shell.
  await expect(page.locator('.app-shell')).toBeVisible();
  await expect(page.getByRole('button', { name: /log in/i })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'New chat' })).toHaveCount(0);

  // And after the slow responses land, the real app paints.
  await expect(page.getByRole('button', { name: /slow chat/i })).toBeVisible({ timeout: 15_000 });
  await expect(page.getByRole('button', { name: 'New chat' })).toBeVisible();
  await page.getByRole('button', { name: /slow chat/i }).click();
  await expect(page.locator('.transcript')).toContainText('hello over a slow network', {
    timeout: 15_000,
  });
});
