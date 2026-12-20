import { createApp } from './app.js';
import { loadConfig } from './config.js';
import { createLogger } from './logger.js';
import type { Logger } from './logger.js';
import { LlamaCppProvider } from './providers/llamacpp.js';
import { ProviderFailure, type ChatProvider } from './providers/types.js';
import { GenerationManager } from './generations/manager.js';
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

const generations = new GenerationManager({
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
});

const app = createApp({ config, logger, provider, generations });

const server: Server = app.listen(config.PORT, () => {
  logger.info('server_started', { port: config.PORT, env: config.NODE_ENV });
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
