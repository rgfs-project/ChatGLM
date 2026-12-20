import { expect, test, type Page } from '@playwright/test';

/**
 * Phase 6 E2E: reconnectable streaming in a real browser against the real
 * server. Deterministic: the mock provider streams a fixed script with
 * fixed delays; no test relies on sleep-based race outcomes.
 */

const PASSWORD = 'e2e-password-123';

/** Registers a fresh user (registration is open in the E2E server). */
async function register(page: Page, username: string): Promise<void> {
  await page.goto('/');
  await page.getByRole('button', { name: 'Create an account' }).click();
  await page.getByLabel('Username').fill(username);
  await page.getByLabel('Password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Create account' }).click();
  await expect(page.getByText(username).first()).toBeVisible();
}

/** Sends a message in a fresh conversation and waits for streaming. */
async function sendAndStream(page: Page, content: string): Promise<void> {
  await page.getByRole('button', { name: 'New conversation' }).click();
  await page.getByPlaceholder('Send a message…').fill(content);
  await page.getByRole('button', { name: 'Send message' }).click();
  await expect(page.locator('.live-block')).toBeVisible();
}

/** The final assembled mock answer (12 chunks: Hello, part1..part10, world). */
const FULL_ANSWER = 'Hello part1 part2 part3 part4 part5 part6 part7 part8 part9 part10 world';

test('reload mid-generation resumes the stream with no duplicated or lost text', async ({
  page,
}) => {
  await register(page, `reload-${Date.now()}`);
  await sendAndStream(page, 'Hello there');

  // Wait until some content has streamed, then reload mid-generation.
  await expect(page.locator('.live-block .msg-assistant')).toContainText('part');
  await page.reload();

  // The reloaded page re-opens the conversation (first in the list) and the
  // server-side activeGenerationId makes it resume observation.
  await page.locator('.convo-open').first().click();
  await expect(page.locator('.transcript .msg-assistant')).toContainText('world', {
    timeout: 15_000,
  });
  // Exactly one assistant reply with the full, unduplicated answer.
  const transcript = page.locator('.transcript');
  await expect(transcript).toContainText(FULL_ANSWER);
  expect(await transcript.locator('.msg-assistant').count()).toBe(1);
});

test('a network drop and reconnect resume with no duplicated or lost text', async ({
  page,
  context,
}) => {
  await register(page, `drop-${Date.now()}`);
  await sendAndStream(page, 'Hello there');
  await expect(page.locator('.live-block .msg-assistant')).toContainText('part');

  // Simulate a network drop: the SSE connection dies, the server keeps the
  // generation running (INV-06), and the browser reconnects with
  // Last-Event-ID once the network returns. The server replays or resyncs;
  // the client never deduplicates (INV-20).
  await context.setOffline(true);
  await page.waitForTimeout(400);
  await context.setOffline(false);

  // The reconnected stream catches up and the conversation ends with
  // exactly one assistant reply: no duplicated or lost text.
  await expect(page.locator('.transcript .msg-assistant')).toContainText('world', {
    timeout: 20_000,
  });
  const text = await page.locator('.transcript').innerText();
  expect(text).toContain(FULL_ANSWER);
  expect(text.split('Hello part1').length - 1).toBe(1);
  expect(await page.locator('.transcript .msg-assistant').count()).toBe(1);
});

test('cancel from the UI persists a partial cancelled message exactly once', async ({ page }) => {
  await register(page, `cancel-${Date.now()}`);
  await sendAndStream(page, 'Hello there');
  await expect(page.locator('.live-block .msg-assistant')).toContainText('part');

  await page.getByRole('button', { name: 'Stop generation' }).click();

  // The conversation re-reads with the partial assistant message, status
  // cancelled, written exactly once.
  await expect(page.locator('.transcript .status-cancelled')).toHaveCount(1, {
    timeout: 10_000,
  });
  const assistant = page.locator('.transcript .msg-assistant');
  await expect(assistant).toContainText('part');
  expect(await assistant.count()).toBe(1);
});
