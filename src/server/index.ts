import { createApp } from './app.js';
import { SettingsStore } from './admin/settings.js';
import { AuditLog } from './admin/audit.js';
import { loadConfig } from './config.js';
import type { ProviderToolSpec } from './providers/types.js';
import { loadWebSearchConfig, webSearch, fetchResultPages } from './search/websearch.js';
import {
  loadKiwixConfig,
  kiwixHealthy,
  listArchives,
  kiwixSearch,
  fetchKiwixArticle,
} from './search/kiwix.js';
import { createLogger } from './logger.js';
import type { Logger } from './logger.js';
import { ProviderRegistry } from './providers/registry.js';
import { GenerationManager } from './generations/manager.js';
import { CheckpointStore } from './generations/checkpoints.js';
import { ConversationStore } from './storage/conversations.js';
import { AttachmentStore } from './attachments/store.js';
import type { AttachmentLimits } from './attachments/store.js';
import { cleanupTempFilesRecursive } from './storage/fsutil.js';
import { UserStore } from './auth/users.js';
import { SessionStore } from './auth/sessions.js';
import { RateLimiter } from './auth/rateLimit.js';
import { resolve } from 'node:path';
import { createServer, type Server } from 'node:http';

const config = loadConfig();
const logger: Logger = createLogger(config.LOG_LEVEL);

const dataRoot = resolve(config.DATA_DIR);
const store = new ConversationStore(dataRoot);

// Phase 11: attachment storage under data/<user>/attachments/.
const attachments = new AttachmentStore(dataRoot);
const attachmentEnvDefaults: AttachmentLimits = {
  maxFileSize: config.ATTACHMENT_MAX_FILE_SIZE,
  maxPerMessage: config.ATTACHMENT_MAX_PER_MESSAGE,
  userQuotaBytes: config.ATTACHMENT_USER_QUOTA,
  inlineTextBytes: config.ATTACHMENT_INLINE_TEXT,
  pendingTtlMs: config.ATTACHMENT_PENDING_TTL,
};

// Phase 9: admin settings (loaded before boot completes) + audit log.
const settings = new SettingsStore(config.DATA_DIR);
await settings.load();
const audit = new AuditLog(config.DATA_DIR);
const checkpoints = new CheckpointStore(dataRoot);
const users = new UserStore(dataRoot);
const sessions = new SessionStore(dataRoot, {
  absoluteTtlMs: config.SESSION_ABSOLUTE_TTL,
  idleTtlMs: config.SESSION_IDLE_TTL,
});

// Phase 5: provider registry from _system/providers.json (bootstrapped from
// LLAMA_BASE_URL when the file doesn't exist yet).
const registry = new ProviderRegistry({ dataRoot, config, logger });

// Phase 16: the web_search tool (server-side only; the browser never sees
// a query). Disabled by default; the model receives the spec only when on.
const webSearchConfig = loadWebSearchConfig(process.env);
const WEB_SEARCH_TOOL: ProviderToolSpec[] = webSearchConfig.enabled
  ? [
      {
        type: 'function',
        function: {
          name: 'web_search',
          description:
            'Search the public web. Returns titles, URLs, and snippets for the top results.',
          parameters: {
            type: 'object',
            properties: {
              query: { type: 'string', description: 'The search query' },
            },
            required: ['query'],
          },
        },
      },
    ]
  : [];

// Phase 17: the search_offline tool (kiwix-serve). Disabled by default; an
// unreachable kiwix-serve disables the tool rather than erroring.
const kiwixConfig = loadKiwixConfig(process.env);
let kiwixArchives: string[] = kiwixConfig.defaultArchives;
if (process.env.KIWIX_ENABLED === 'true') {
  const healthy = await kiwixHealthy(kiwixConfig);
  if (healthy) {
    try {
      kiwixArchives = (await listArchives(kiwixConfig))
        .map((a) => a.id)
        .filter((id) => kiwixConfig.defaultArchives.some((d) => id.startsWith(d)))
        .slice(0, 8);
    } catch {
      /* the defaults stand */
    }
  } else {
    logger.warn('kiwix_base_url_unreachable', { baseUrl: kiwixConfig.baseUrl });
  }
}
const KIWIX_TOOL: ProviderToolSpec[] =
  process.env.KIWIX_ENABLED === 'true' && kiwixArchives.length > 0
    ? [
        {
          type: 'function',
          function: {
            name: 'search_offline',
            description:
              'Search offline knowledge bases (Wikipedia, documentation ZIM archives). ' +
              'Returns article titles and snippets; the article content is fetched for you.',
            parameters: {
              type: 'object',
              properties: { query: { type: 'string', description: 'The search query' } },
              required: ['query'],
            },
          },
        },
      ]
    : [];

const manager = new GenerationManager({
  timeoutMs: config.PROVIDER_TIMEOUT_MS,
  retentionMs: config.GENERATION_RETENTION_MS,
  maxGenerations: config.MAX_GENERATIONS,
  // Phase 12: per-user concurrency + provider response caps.
  maxPerUser: config.GENERATION_MAX_PER_USER,
  maxResponseBytes: config.GENERATION_MAX_RESPONSE_BYTES,
  replayEvents: config.SSE_REPLAY_EVENTS,
  tools: [...WEB_SEARCH_TOOL, ...KIWIX_TOOL],
  executeTool: async (name, argsJson) => {
    if (name === 'search_offline' && process.env.KIWIX_ENABLED === 'true') {
      let q = '';
      try {
        q = String((JSON.parse(argsJson) as { query?: unknown }).query ?? '');
      } catch {
        return null;
      }
      if (q.trim() === '') return null;
      try {
        const { results } = await kiwixSearch(q, kiwixConfig, kiwixArchives);
        const lines = results.map((r) => `- [${r.title}](${r.url}) — ${r.snippet}`);
        const contents = await Promise.all(
          results.slice(0, 3).map(async (r) => {
            try {
              const text = await fetchKiwixArticle(r.url, kiwixConfig);
              return `Content of ${r.url}:\n${text}`;
            } catch {
              return '';
            }
          }),
        );
        return `${lines.join('\n')}\n\n${contents.filter(Boolean).join('\n\n')}`;
      } catch {
        return null;
      }
    }
    if (name !== 'web_search' || !webSearchConfig.enabled) return null;
    let query = '';
    try {
      query = String((JSON.parse(argsJson) as { query?: unknown }).query ?? '');
    } catch {
      return null;
    }
    if (query.trim() === '') return null;
    try {
      const { results } = await webSearch(query, webSearchConfig);
      const pages = await fetchResultPages(results, webSearchConfig);
      const lines = results.map(
        (r) => `- [${r.title}](${r.url})${r.snippet ? ` — ${r.snippet}` : ''}`,
      );
      const pageText = pages.map((p) => `Content of ${p.url}:\n${p.text}`).join('\n\n');
      return `${lines.join('\n')}\n\n${pageText}`;
    } catch {
      return null;
    }
  },
  checkpoint: {
    intervalMs: config.GENERATION_CHECKPOINT_MS,
    write: (cp) => checkpoints.write(cp),
    remove: (id) => checkpoints.remove(id),
  },
  logger,
});

async function boot(): Promise<void> {
  // Startup maintenance: remove leftover temp files, rebuild stale indexes
  // and the derived username map, sweep expired sessions, load providers,
  // finalize interrupted generations (INV-21) — all BEFORE accepting
  // traffic.
  const removed = await cleanupTempFilesRecursive(dataRoot, 4);
  if (removed > 0) logger.info('startup_temp_cleanup', { removed });
  const rebuilt = await store.rebuildAllIndexes();
  const userCount = await users.rebuildIndex();
  const swept = await sessions.sweep();
  await registry.load();
  const interrupted = await checkpoints.finalizeInterrupted(store, logger);
  // Phase 11 (contracts §7): incomplete uploads removed, pending
  // attachments past the TTL garbage-collected, links reconciled from the
  // canonical Markdown (heals a crash between the user-message write and
  // the link update).
  const attachmentStats = await attachments.startupMaintenance({
    limits: settings.attachmentLimits(attachmentEnvDefaults),
    listConversations: async (userId) => store.listFromIndex(userId),
    readConversation: async (userId, conversationId) => {
      const r = await store.readDoc(userId, conversationId);
      if (!r.ok) return null;
      return r.doc.blocks.map((b) => ({
        type: b.type,
        id: b.id,
        attachments: b.type === 'user' ? b.attachments : undefined,
      }));
    },
  });
  const providerIds = registry.listInfos().map((p) => p.id);
  logger.info('server_started_prep', {
    usersIndexed: rebuilt,
    usernames: userCount,
    sessionsSwept: swept,
    providers: providerIds,
    interruptedGenerations: interrupted.finalized,
    interruptedSkipped: interrupted.skipped,
    attachmentIncomplete: attachmentStats.incompleteRemoved,
    attachmentPendingGc: attachmentStats.pendingGc,
    attachmentReconciled: attachmentStats.reconciled,
  });
  // Warm model caches in the background; discovery failures never block boot.
  for (const id of providerIds) void registry.refresh(id).catch(() => {});
}

const app = createApp({
  config,
  logger,
  registry,
  store,
  settings,
  audit,
  attachments,
  attachmentLimits: () => settings.attachmentLimits(attachmentEnvDefaults),
  auth: {
    users,
    sessions,
    // Auth rate limits (INV-29): per process, per contracts §5/GAP-4.
    loginLimiter: new RateLimiter({
      limit: config.AUTH_LOGIN_LIMIT,
      windowMs: config.AUTH_LOGIN_WINDOW_MS,
    }),
    registerLimiter: new RateLimiter({
      limit: config.AUTH_REGISTER_LIMIT,
      windowMs: config.AUTH_REGISTER_WINDOW_MS,
    }),
    passwordLimiter: new RateLimiter({
      limit: config.AUTH_PASSWORD_LIMIT,
      windowMs: config.AUTH_PASSWORD_WINDOW_MS,
    }),
  },
  generations: {
    manager,
    store,
    registry,
    // Overridden by createApp's auth wiring (session identity); the value
    // here only applies to the pre-auth fallback path.
    userId: () => config.LOCAL_USER_ID,
    reservedOutputTokens: config.MAX_OUTPUT_TOKENS,
    logger,
  },
});

// Startup order matters (Phase 6): ALL boot maintenance — index rebuilds,
// session sweep, provider load, and the interrupted-generation scan
// (INV-21) — completes BEFORE the server accepts requests.
try {
  await boot();
} catch (err) {
  logger.error('boot_failed', {
    err: err instanceof Error ? err.message : String(err),
  });
  process.exit(1);
}
// Phase 12: explicit header size cap (Node's default, made intentional —
// oversized request headers are rejected before any route runs).
const server: Server = createServer({ maxHeaderSize: 16 * 1024 }, app).listen(config.PORT, () => {
  logger.info('server_started', { port: config.PORT, env: config.NODE_ENV });
});

// Periodic session sweep (expired sessions are disposable state).
const sessionSweepTimer = setInterval(() => {
  void sessions.sweep().catch(() => {});
}, 15 * 60_000);
sessionSweepTimer.unref?.();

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

export { server, boot };
