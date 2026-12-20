import { expect, test } from '@playwright/test';
import { register } from './helpers.js';

/**
 * Uploads & attachments (Phase 11, contracts §7): the composer accepts
 * files via the picker and via paste, staged chips carry name/size and
 * can be removed, an image survives send → reload as a thumbnail in the
 * transcript, and unsupported types surface a toast (client hint for
 * SVG/HTML names, server sniff for disguised content).
 */

/** Minimal valid 1×1 transparent PNG. */
const PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

const PNG_BUFFER = Buffer.from(PNG_BASE64, 'base64');

test('attach → send → reload → the image thumbnail is still there', async ({ page }) => {
  await register(page);
  await page.goto('/');
  await page.getByRole('button', { name: 'New chat' }).click();

  // Attach via the (hidden) picker input; the chip shows name and size.
  await page.locator('.attach-input').setInputFiles({
    name: 'cat.png',
    mimeType: 'image/png',
    buffer: PNG_BUFFER,
  });
  const chip = page.locator('.staged-chip', { hasText: 'cat.png' });
  await expect(chip).toBeVisible();
  await expect(chip).toContainText('B');

  // Send with the attachment; the thumbnail paints inside the user bubble.
  await page.locator('.composer-input').fill('what do you see?');
  await page.getByRole('button', { name: 'Send' }).click();
  const thumb = page.locator('.message-attachments .attachment-thumb');
  await expect(thumb).toBeVisible();
  // The bytes really load as an image (no broken-image placeholder).
  await expect
    .poll(async () => thumb.evaluate((img) => (img as HTMLImageElement).naturalWidth))
    .toBeGreaterThan(0);

  // Reload: the durable message still references the attachment (the
  // title auto-titled from the sent text, so target the row by content).
  await page.reload();
  await page.locator('.conversation-list button').first().click();
  await expect(page.locator('.message-attachments .attachment-thumb')).toBeVisible();
});

test('pasting an image stages it and sends as a content part', async ({ page }) => {
  await register(page);
  await page.goto('/');
  await page.getByRole('button', { name: 'New chat' }).click();
  await page.locator('.composer-input').click();
  await page.evaluate(async (b64) => {
    // Decode without fetch (CSP forbids data: fetches): atob → bytes → File.
    const bin = atob(b64 as string);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const file = new File([bytes], 'pasted.png', { type: 'image/png' });
    const dt = new DataTransfer();
    dt.items.add(file);
    // Chromium ignores ClipboardEventInit.clipboardData — a plain Event
    // with the property defined carries the files into React's onPaste.
    const event = new Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'clipboardData', { value: dt });
    const target = document.querySelector('.composer-input');
    if (!target) throw new Error('composer not found');
    target.dispatchEvent(event);
  }, PNG_BASE64);

  const chip = page.locator('.staged-chip', { hasText: 'pasted.png' });
  await expect(chip).toBeVisible();

  await page.locator('.composer-input').fill('describe the paste');
  await page.getByRole('button', { name: 'Send' }).click();
  await expect(page.locator('.message-attachments .attachment-thumb').first()).toBeVisible();
});

test('unsupported types surface a toast (client hint and server sniff)', async ({ page }) => {
  await register(page);
  await page.goto('/');
  // An .svg name is refused before any upload (client-side hint).
  await page.locator('.attach-input').setInputFiles({
    name: 'evil.svg',
    mimeType: 'image/svg+xml',
    buffer: Buffer.from('<svg xmlns="x"></svg>', 'utf8'),
  });
  await expect(page.locator('.toast', { hasText: 'SVG and HTML' })).toBeVisible();

  // SVG bytes disguised as .txt pass the client hint; the server sniff
  // rejects them with UNSUPPORTED_MEDIA_TYPE and the toast carries it.
  await page.locator('.attach-input').setInputFiles({
    name: 'disguised.txt',
    mimeType: 'text/plain',
    buffer: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>', 'utf8'),
  });
  await expect(page.locator('.toast', { hasText: 'SVG and HTML' })).toBeVisible();
});

test('staged chips can be removed before sending', async ({ page }) => {
  await register(page);
  await page.goto('/');
  await page.locator('.attach-input').setInputFiles({
    name: 'notes.txt',
    mimeType: 'text/plain',
    buffer: Buffer.from('plain text file body', 'utf8'),
  });
  const chip = page.locator('.staged-chip', { hasText: 'notes.txt' });
  await expect(chip).toBeVisible();
  await chip.getByRole('button', { name: /remove notes.txt/i }).click();
  await expect(page.locator('.staged-chip')).toHaveCount(0);
});
