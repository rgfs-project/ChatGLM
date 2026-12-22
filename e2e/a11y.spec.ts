import { test, expect, type Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { register } from './helpers.js';

/**
 * Phase 14 accessibility scans (WCAG 2.2 AA): axe on every screen in both
 * themes. Only genuine violations fail; anything the team accepts is listed
 * in the phase report with its rationale.
 */

test.use({ viewport: { width: 1280, height: 800 } });

/** Sets data-theme directly (the same attribute the no-flash boot sets). */
async function setTheme(page: Page, theme: 'light' | 'dark'): Promise<void> {
  await page.evaluate((t) => {
    document.documentElement.setAttribute('data-theme', t);
  }, theme);
}

async function scan(page: Page): Promise<string[]> {
  const results = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
    .analyze();
  return results.violations.map(
    (v) => `${v.id} (${v.impact}): ${v.nodes.length} node(s) — ${v.nodes[0]?.target.join(' ')}`,
  );
}

test.describe('axe scans: every screen, both themes', () => {
  let username: string;

  test.beforeEach(async ({ page }) => {
    username = `axe-${Date.now()}`;
    await register(page, username);
    await page.goto('/');
  });

  const screens: Array<[string, (page: Page) => Promise<void>]> = [
    ['greeting (empty state)', async () => {}],
    [
      'conversation with messages',
      async (page) => {
        await page.getByLabel('Message').fill('Hello');
        await page.getByRole('button', { name: 'Send' }).click();
        await page.waitForSelector('.msg-assistant-body', { timeout: 15000 });
      },
    ],
    [
      'rename dialog (modal open)',
      async (page) => {
        await page.getByLabel('Message').fill('Rename me');
        await page.getByRole('button', { name: 'Send' }).click();
        await page.waitForSelector('.msg-assistant-body', { timeout: 15000 });
        await page.getByRole('button', { name: 'Conversation Actions' }).click();
        await page.getByRole('menuitem', { name: 'Rename' }).click();
        await page.waitForSelector('.modal', { timeout: 10000 });
      },
    ],
    [
      'model selector menu open',
      async (page) => {
        await page.getByLabel('Message').fill('Hi');
        await page.getByRole('button', { name: 'Send' }).click();
        await page.waitForSelector('.msg-assistant-body', { timeout: 15000 });
        await page.locator('.model-select-btn').click();
        await page.waitForSelector('.model-select-menu', { timeout: 10000 });
      },
    ],
    [
      'settings dialog',
      async (page) => {
        await page.getByRole('button', { name: /settings$/i }).click();
        await page.waitForSelector('.settings', { timeout: 10000 });
      },
    ],
    [
      'auth screen (logged out)',
      async (page) => {
        await page.getByRole('button', { name: /settings$/i }).click();
        await page.getByRole('button', { name: 'Log Out' }).click();
        await page.waitForSelector('input', { timeout: 10000 });
      },
    ],
  ];

  for (const [name, act] of screens) {
    for (const theme of ['light', 'dark'] as const) {
      test(`axe: ${name} — ${theme}`, async ({ page }) => {
        await act(page);
        await setTheme(page, theme);
        const violations = await scan(page);
        expect(violations).toEqual([]);
      });
    }
  }
});
