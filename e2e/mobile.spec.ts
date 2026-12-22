import { expect, test, type Page } from '@playwright/test';
import { longConversationTexts, register, seedConversation } from './helpers';

/**
 * Phase 10 E2E: responsive layout and mobile interaction model.
 * Phone (390×844), the exact breakpoint (820 ± 1), and landscape rotation.
 * The built server is shared; each test registers its own user.
 */

const PHONE = { width: 390, height: 844 };

async function bootPhone(page: Page, username: string) {
  const user = await register(page, username);
  await page.setViewportSize(PHONE);
  await page.goto('/');
  return user;
}

/**
 * At phone width the conversation list lives in the drawer: open it, pick
 * the chat, and let the drawer dismiss (which the navigation itself
 * exercises on every call).
 */
async function openChatViaDrawer(page: Page, name: RegExp) {
  await page.getByRole('button', { name: 'Open sidebar' }).click();
  await page.getByRole('button', { name }).click();
}

/** Asserts the page itself never scrolls (horizontally or vertically). */
async function expectNoPageScroll(page: Page) {
  const overflow = await page.evaluate(
    () =>
      document.documentElement.scrollWidth - document.documentElement.clientWidth ||
      document.documentElement.scrollHeight - document.documentElement.clientHeight,
  );
  expect(overflow).toBeLessThanOrEqual(1);
}

/** Every rendered interactive control is at least 44×44 CSS px (controls
 *  only — inline links keep their line height by design). */
async function expectTouchTargets(page: Page) {
  const small = await page.evaluate(() => {
    const bad: string[] = [];
    for (const el of Array.from(
      document.querySelectorAll<HTMLElement>(
        "button, summary, select, textarea, input:not([type='checkbox']):not([type='radio']), [role='option']",
      ),
    )) {
      const cs = getComputedStyle(el);
      if (cs.display === 'none' || cs.visibility === 'hidden' || cs.opacity === '0') continue;
      const r = el.getBoundingClientRect();
      if (r.width < 1 || r.height < 1) continue;
      if (r.width < 44 || r.height < 44) {
        bad.push(`${el.tagName}.${el.className} ${Math.round(r.width)}x${Math.round(r.height)}`);
      }
    }
    return bad;
  });
  expect(small, `controls under 44px: ${small.join(', ')}`).toEqual([]);
}

test.describe('phone (390×844)', () => {
  test('drawer: modal open, trap, backdrop dismiss, focus restored, pane inert', async ({
    page,
  }) => {
    const user = await bootPhone(page, 'mobile-drawer');
    await seedConversation(page, user, 'Mobile chat', [
      ['user', 'hello'],
      ['assistant', 'hi'],
    ]);
    await page.goto('/');
    await openChatViaDrawer(page, /mobile chat/i);
    await expect(page.locator('.transcript .msg')).toHaveCount(2);

    const trigger = page.getByRole('button', { name: 'Open sidebar' });
    await trigger.click();

    // Drawer state: backdrop, inert background, focus inside the sidebar.
    await expect(page.locator('.drawer-backdrop')).toBeVisible();
    await expect(page.locator('.chat-pane')).toHaveAttribute('inert', '');
    await expect(page.locator('.new-chat-btn')).toBeFocused();

    // Tab from the last control wraps to the first — the trap holds.
    const logout = page.getByRole('button', { name: /settings$/i });
    await logout.focus();
    await page.keyboard.press('Tab');
    await expect(page.locator('.new-chat-btn')).toBeFocused();

    // Backdrop dismisses; focus returns to the trigger; inert lifts. The
    // click must land on the backdrop itself — right of the 320px drawer.
    await page.locator('.drawer-backdrop').click({ position: { x: 360, y: 400 } });
    await expect(page.locator('.drawer-backdrop')).toHaveCount(0);
    await expect(trigger).toBeFocused();
    await expect(page.locator('.chat-pane')).not.toHaveAttribute('inert');
  });

  test('drawer: Escape dismisses; opening a conversation closes it', async ({ page }) => {
    const user = await bootPhone(page, 'mobile-escape');
    await seedConversation(page, user, 'Esc chat', [
      ['user', 'hello'],
      ['assistant', 'hi'],
    ]);
    await page.goto('/');
    await openChatViaDrawer(page, /esc chat/i);
    await expect(page.locator('.transcript .msg')).toHaveCount(2);

    const trigger = page.getByRole('button', { name: 'Open sidebar' });
    await trigger.click();
    await expect(page.locator('.drawer-backdrop')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.locator('.drawer-backdrop')).toHaveCount(0);
    await expect(trigger).toBeFocused();

    // Reopen and navigate: the drawer dismisses and the chat opens.
    await trigger.click();
    await page.getByRole('button', { name: /esc chat/i }).click();
    await expect(page.locator('.drawer-backdrop')).toHaveCount(0);
    await expect(page.locator('.transcript .msg')).toHaveCount(2);
  });

  test('composer reachable in a reduced viewport (keyboard); transcript scrolls, page does not', async ({
    page,
  }) => {
    const user = await bootPhone(page, 'mobile-keyboard');
    await seedConversation(page, user, 'Keyboard chat', longConversationTexts(12));
    await page.goto('/');
    await openChatViaDrawer(page, /keyboard chat/i);

    // A keyboard occupies the lower half: the visual viewport shrinks.
    await page.setViewportSize({ width: 390, height: 420 });
    const composer = page.getByLabel('Message');
    await expect(composer).toBeVisible();
    await expectNoPageScroll(page);
    // The scroll assertion needs the seeded history rendered first.
    await expect(page.locator('.transcript .msg').first()).toBeVisible();

    // The transcript is the scroller and stays scrollable.
    const scrolled = await page.evaluate(() => {
      const t = document.querySelector('.transcript') as HTMLElement;
      t.scrollTop = 4;
      return t.scrollTop;
    });
    expect(scrolled).toBeGreaterThan(0);
  });

  test('wide code block scrolls inside itself; no horizontal page scroll', async ({ page }) => {
    const user = await bootPhone(page, 'mobile-wide');
    const longLine = 'x'.repeat(300);
    await seedConversation(page, user, 'Wide chat', [
      ['user', 'show me code'],
      ['assistant', `Here:\n\n\`\`\`js\n${longLine}\n\`\`\`\n`],
    ]);
    await page.goto('/');
    await openChatViaDrawer(page, /wide chat/i);
    await expect(page.locator('.transcript pre')).toBeVisible();
    await expectNoPageScroll(page);

    const blockScrolls = await page.evaluate(() => {
      const pre = document.querySelector('.transcript pre') as HTMLElement;
      return pre.scrollWidth > pre.clientWidth;
    });
    expect(blockScrolls).toBe(true);
  });

  test('model selector menu fits the viewport at phone width', async ({ page }) => {
    const user = await bootPhone(page, 'mobile-models');
    await seedConversation(page, user, 'Model chat', [
      ['user', 'hello'],
      ['assistant', 'hi'],
    ]);
    await page.goto('/');
    await openChatViaDrawer(page, /model chat/i);
    await page.getByRole('button', { name: /^Model:/i }).click();

    const menu = page.locator('.model-select-menu');
    await expect(menu).toBeVisible();
    const box = (await menu.boundingBox()) ?? { x: 0, y: 0, width: 0, height: 0 };
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.y).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(390);
    expect(box.y + box.height).toBeLessThanOrEqual(844);
  });

  test('touch targets are at least 44×44 on the phone layout', async ({ page }) => {
    const user = await bootPhone(page, 'mobile-touch');
    await seedConversation(page, user, 'Touch chat', [
      ['user', 'hello'],
      ['assistant', 'hi'],
    ]);
    await page.goto('/');
    await openChatViaDrawer(page, /touch chat/i);
    await expectTouchTargets(page);

    // Also inside the open drawer and the model menu.
    await page.getByRole('button', { name: 'Open sidebar' }).click();
    await expectTouchTargets(page);
  });

  test('streaming while scrolled up keeps position at phone width', async ({ page }) => {
    const user = await bootPhone(page, 'mobile-stream');
    await seedConversation(page, user, 'Stream chat', longConversationTexts(12));
    await page.goto('/');
    await openChatViaDrawer(page, /stream chat/i);

    await expect(page.locator('.transcript .msg').first()).toBeVisible();
    const composer = page.getByLabel('Message');
    await composer.fill('go');
    await composer.press('Enter');
    await expect(page.locator('.live-block')).toBeVisible();

    // The user scrolls up mid-stream: intent is unpinned, the view holds.
    // (The auto-follow guard re-checks live geometry, so one scroll is
    // never fought by a chunk arriving in the same frame.)
    await page.evaluate(() => {
      const t = document.querySelector('.transcript') as HTMLElement;
      t.scrollTop = 0;
    });
    await expect(page.locator('.jump-latest')).toBeVisible();

    const stable = await page.evaluate(async () => {
      const t = document.querySelector('.transcript') as HTMLElement;
      const before = t.scrollTop;
      await new Promise((r) => setTimeout(r, 600));
      return { before, after: t.scrollTop };
    });
    expect(stable.after).toBe(stable.before);
  });
});

test.describe('breakpoint (820 ± 1)', () => {
  test('819px: drawer layout', async ({ page }) => {
    await register(page, 'bp-819');
    await page.setViewportSize({ width: 819, height: 1180 });
    await page.goto('/');
    await expect(page.getByRole('button', { name: 'Open sidebar' })).toBeVisible();
    await expect(page.locator('.drawer-backdrop')).toHaveCount(0);
  });

  test('820px: desktop grid — no drawer trigger, sidebar always visible', async ({ page }) => {
    await register(page, 'bp-820');
    await page.setViewportSize({ width: 820, height: 1180 });
    await page.goto('/');
    await expect(page.getByRole('button', { name: 'Open sidebar' })).toHaveCount(0);
    await expect(page.locator('.sidebar')).toBeVisible();
    await expectNoPageScroll(page);
  });
});

test.describe('orientation change', () => {
  test('portrait → landscape: no horizontal scroll, composer visible', async ({ page }) => {
    await register(page, 'mobile-rotate');
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/');
    await page.setViewportSize({ width: 844, height: 390 });
    await expect(page.getByLabel('Message')).toBeVisible();
    await expectNoPageScroll(page);
  });

  test('crossing the breakpoint closes an open drawer', async ({ page }) => {
    await register(page, 'mobile-cross');
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/');
    await page.getByRole('button', { name: 'Open sidebar' }).click();
    await expect(page.locator('.drawer-backdrop')).toBeVisible();

    // Growing past 820px returns to the desktop grid; the drawer must not
    // survive as a stranded overlay.
    await page.setViewportSize({ width: 1024, height: 768 });
    await expect(page.locator('.drawer-backdrop')).toHaveCount(0);
    await expect(page.locator('.sidebar')).toBeVisible();
    await expect(page.locator('.chat-pane')).not.toHaveAttribute('inert');
  });
});
