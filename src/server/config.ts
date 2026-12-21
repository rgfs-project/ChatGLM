import { z } from 'zod';

/**
 * Server configuration. Validated once at boot; fails fast with a clear message.
 * Nothing here is ever exposed through an API response (INV-03).
 */
const ConfigSchema = z.object({
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  DATA_DIR: z.string().min(1).default('./data'),
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).default('info'),
  // Phase 2: LLM provider (llama.cpp, OpenAI-compatible)
  LLAMA_BASE_URL: z.string().url().optional(),
  LLAMA_API_KEY: z.string().optional(),
  PROVIDER_TIMEOUT_MS: z.coerce.number().int().min(1000).default(120000),
  DEFAULT_CONTEXT_TOKENS: z.coerce.number().int().min(256).default(4096),
  MAX_OUTPUT_TOKENS: z.coerce.number().int().min(1).default(2048),
  // Phase 2: in-memory generation lifecycle bounds
  GENERATION_RETENTION_MS: z.coerce.number().int().min(1000).default(3600000),
  MAX_GENERATIONS: z.coerce.number().int().min(1).default(200),
  // Phase 6: production streaming
  GENERATION_CHECKPOINT_MS: z.coerce.number().int().min(100).default(1000),
  SSE_REPLAY_EVENTS: z.coerce.number().int().min(10).max(100_000).default(2000),
  // Phase 3: temporary single-user identity (replaced by sessions in Phase 4)
  LOCAL_USER_ID: z
    .string()
    .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
    .default('00000000-0000-0000-0000-000000000000'),
  // Phase 4: authentication
  REGISTRATION_MODE: z.enum(['closed', 'open']).default('closed'),
  // Phase 4: auth rate limits (per IP). Overridable so test servers can
  // run many users; production keeps the coded defaults.
  AUTH_REGISTER_LIMIT: z.coerce.number().int().min(1).default(3),
  AUTH_REGISTER_WINDOW_MS: z.coerce.number().int().min(1000).default(3600000),
  AUTH_LOGIN_LIMIT: z.coerce.number().int().min(1).default(5),
  AUTH_LOGIN_WINDOW_MS: z.coerce.number().int().min(1000).default(900000),
  AUTH_PASSWORD_LIMIT: z.coerce.number().int().min(1).default(3),
  AUTH_PASSWORD_WINDOW_MS: z.coerce.number().int().min(1000).default(3600000),
  SESSION_ABSOLUTE_TTL: z.coerce.number().int().min(60000).default(604800000),
  SESSION_IDLE_TTL: z.coerce.number().int().min(60000).default(86400000),
  // Phase 16: server-side web search (off by default).
  WEB_SEARCH_ENABLED: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
  WEB_SEARCH_ENGINES: z.string().default('duckduckgo,mojeek'),
  WEB_SEARCH_MAX_RESULTS: z.coerce.number().int().min(1).max(20).default(5),
  WEB_SEARCH_PAGE_CONTENT_MAX: z.coerce.number().int().min(500).max(100000).default(8000),
  WEB_SEARCH_BLOCKED_DOMAINS: z.string().default(''),
  WEB_SEARCH_ALLOWED_DOMAINS: z.string().default(''),
  // Phase 17: the kiwix offline library (off by default; kiwix-serve is an
  // external dependency).
  KIWIX_ENABLED: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
  KIWIX_BASE_URL: z.string().url().default('http://localhost:8080'),
  KIWIX_DEFAULT_ARCHIVES: z.string().default('wikipedia_en_all'),
  KIWIX_MAX_RESULTS: z.coerce.number().int().min(1).max(20).default(5),
  KIWIX_PAGE_CONTENT_MAX: z.coerce.number().int().min(500).max(100000).default(8000),
  // Phase 5: multi-provider model discovery + SSRF policy
  MODEL_CACHE_TTL_MS: z.coerce.number().int().min(1000).default(300000),
  ALLOW_PRIVATE_PROVIDER_HOSTS: z
    .enum(['true', 'false'])
    .default('true')
    .transform((v) => v === 'true'),
  PROVIDER_HOST_ALLOWLIST: z.string().optional(),
  // Phase 11: attachment limits (env defaults; the admin settings file
  // overrides these once set — same layering as registrationMode).
  ATTACHMENT_MAX_FILE_SIZE: z.coerce
    .number()
    .int()
    .min(1)
    .max(1024 * 1024 * 1024)
    .default(20 * 1024 * 1024),
  ATTACHMENT_MAX_PER_MESSAGE: z.coerce.number().int().min(1).max(10).default(4),
  ATTACHMENT_USER_QUOTA: z.coerce
    .number()
    .int()
    .min(1024)
    .max(1024 * 1024 * 1024 * 32)
    .default(100 * 1024 * 1024),
  ATTACHMENT_INLINE_TEXT: z.coerce
    .number()
    .int()
    .min(64)
    .max(1024 * 1024)
    .default(20 * 1024),
  ATTACHMENT_PENDING_TTL: z.coerce
    .number()
    .int()
    .min(1000)
    .default(24 * 3600 * 1000),
  // Phase 12: hardening limits (per process, not distributed).
  GENERATION_START_LIMIT: z.coerce.number().int().min(1).default(30),
  GENERATION_START_WINDOW_MS: z.coerce.number().int().min(1000).default(300_000),
  GENERATION_MAX_PER_USER: z.coerce.number().int().min(1).default(3),
  UPLOAD_LIMIT: z.coerce.number().int().min(1).default(30),
  UPLOAD_WINDOW_MS: z.coerce.number().int().min(1000).default(300_000),
  ADMIN_MUTATION_LIMIT: z.coerce.number().int().min(1).default(120),
  ADMIN_MUTATION_WINDOW_MS: z.coerce.number().int().min(1000).default(300_000),
  SSE_MAX_PER_USER: z.coerce.number().int().min(1).default(100),
  SSE_MAX_GLOBAL: z.coerce.number().int().min(1).default(500),
  GENERATION_MAX_RESPONSE_BYTES: z.coerce
    .number()
    .int()
    .min(1024)
    .default(1024 * 1024),
  PROVIDER_READ_CAP_BYTES: z.coerce
    .number()
    .int()
    .min(1024)
    .default(2 * 1024 * 1024),
  ATTACHMENT_MAX_PIXELS: z.coerce.number().int().min(1).default(32_000_000),
  ATTACHMENT_MAX_SIDE: z.coerce.number().int().min(1).default(8192),
});

export type Config = z.infer<typeof ConfigSchema> & {
  isProduction: boolean;
  isTest: boolean;
};

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = ConfigSchema.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((i) => `${i.path.join('.') || 'env'}: ${i.message}`)
      .join('; ');
    throw new Error(`Invalid configuration: ${issues}`);
  }
  const c = parsed.data;
  return {
    ...c,
    isProduction: c.NODE_ENV === 'production',
    isTest: c.NODE_ENV === 'test',
  };
}
