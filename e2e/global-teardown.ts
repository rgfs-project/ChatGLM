import { rm } from 'node:fs/promises';
import { STATE_KEY, type E2EState } from './global-setup.js';

export default async function globalTeardown(): Promise<void> {
  const state = (globalThis as Record<string, unknown>)[STATE_KEY] as E2EState | undefined;
  if (!state) return;
  await new Promise<void>((resolve) => {
    state.server.once('exit', () => resolve());
    state.server.kill('SIGTERM');
    const timer = setTimeout(() => resolve(), 3000);
    timer.unref?.();
  });
  await state.mock.close();
  await state.failingMock.close();
  await rm(state.dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}
