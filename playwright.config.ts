import { defineConfig } from '@playwright/test';

/**
 * E2E (Phase 6): the built server + a deterministic mock provider on an
 * ephemeral port with a temporary DATA_DIR (see e2e/global-setup.ts).
 * One worker: the tests share a single server.
 */
export default defineConfig({
  testDir: './e2e',
  globalSetup: './e2e/global-setup.ts',
  globalTeardown: './e2e/global-teardown.ts',
  workers: 1,
  fullyParallel: false,
  retries: 0,
  timeout: 30_000,
  expect: { timeout: 10_000 },
  /** Visual baselines live here (Phase 7 plan); run --update-snapshots to capture. */
  snapshotDir: './tests/visual-baselines',
  use: {
    baseURL: process.env.E2E_BASE_URL ?? 'http://127.0.0.1:3999',
  },
});
