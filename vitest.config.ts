import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    alias: {
      '@shared': fileURLToPath(new URL('./src/shared', import.meta.url)),
    },
  },
  test: {
    environment: 'node',
    include: ['src/**/*.test.{ts,tsx}'],
    reporters: ['default'],
    // 22 parallel jsdom workers overload the box and push waitFor past its
    // timeout (load contention, not a race). A bounded pool keeps the suite
    // deterministic; the jsdom files carry their own @vitest-environment
    // docblocks.
    maxWorkers: 4,
  },
});
