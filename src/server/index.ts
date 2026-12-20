import { createApp } from './app.js';
import { loadConfig } from './config.js';
import { createLogger } from './logger.js';
import type { Logger } from './logger.js';
import { LlamaCppProvider } from './providers/llamacpp.js';
import { ProviderFailure, type ChatProvider } from './providers/types.js';
import { GenerationManager } from './generations/manager.js';
import { ConversationStore } from './storage/conversations.js';
import { cleanupTempFilesRecursive } from './storage/fsutil.js';
import { resolve } from 'node:path';
import type { Server } from 'node:http';

const config = loadConfig();
const logger: Logger = createLogger(config.LOG_LEVEL);

let provider: ChatProvider | null = null;
if (config.LLAMA_BASE_URL) {
  provider = new LlamaCppProvider({
    baseUrl: config.LLAMA_BASE_URL,
    apiKey: config.LLAMA_API_KEY,
    timeoutMs: config.PROVIDER_TIMEOUT_MS,
  });
}

const manager = new GenerationManager({
  provider: provider ?? {
    // Without a configured provider, model discovery is empty and every
    // generation fails fast with PROVIDER_UNAVAILABLE.
    listModels: async () => [],
    streamChat: async () => {
      throw new ProviderFailure('unavailable', 'Provider endpoint unreachable');
    },
  },
  timeoutMs: config.PROVIDER_TIMEOUT_MS,
  retentionMs: config.GENERATION_RETENTION_MS,
  maxGenerations: config.MAX_GENERATIONS,
  logger,
});

const dataRoot = resolve(config.DATA_DIR);
const store = new ConversationStore(dataRoot);
const localUserId = config.LOCAL_USER_ID; // INV-14: server-side config only

async function boot(): Promise<void> {
  // Startup maintenance: remove leftover temp files, rebuild stale indexes.
  const removed = await cleanupTempFilesRecursive(dataRoot, 4);
  if (removed > 0) logger.info('startup_temp_cleanup', { removed });
  const rebuilt = await store.rebuildAllIndexes();
  logger.info('server_started_prep', { usersIndexed: rebuilt });
}

const app = createApp({
  config,
  logger,
  provider,
  store,
  userId: () => localUserId,
  generations: {
    manager,
    store,
    userId: () => localUserId,
    contextTokens: config.DEFAULT_CONTEXT_TOKENS,
    reservedOutputTokens: config.MAX_OUTPUT_TOKENS,
    providerId: () => 'local',
    logger,
  },
});

const server: Server = app.listen(config.PORT, () => {
  logger.info('server_started', { port: config.PORT, env: config.NODE_ENV });
});

void boot().catch((err: unknown) => {
  logger.error('boot_maintenance_failed', {
    err: err instanceof Error ? err.message : String(err),
  });
});

function shutdown(signal: string) {
  logger.info('server_stopping', { signal });
  server.close(() => {
    logger.info('server_stopped');
    process.exit(0);
  });
  // Safety net: exit even if a connection lingers.
  setTimeout(() => process.exit(0), 5000).unref();
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

export { server };
