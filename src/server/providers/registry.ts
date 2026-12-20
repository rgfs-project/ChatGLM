import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import { ErrorCode } from '@shared/errors.js';
import type { ModelGroupDTO, ProviderInfoDTO } from '@shared/types.js';
import { AppError } from '../errors.js';
import type { Config } from '../config.js';
import type { Logger } from '../logger.js';
import { DataPaths } from '../storage/paths.js';
import { atomicWrite } from '../storage/fsutil.js';
import { LlamaCppProvider } from './llamacpp.js';
import { ProviderFailure } from './types.js';
import type { ChatProvider } from './types.js';
import { validateProviderUrl, type ProviderUrlPolicy, type Resolver } from './ssrf.js';

/**
 * Provider registry (Phase 5). `_system/providers.json` is canonical and
 * authoritative once it exists; a missing file is bootstrapped from
 * LLAMA_BASE_URL/LLAMA_API_KEY so Phase 2–4 behavior is preserved.
 *
 * Model discovery: per-provider cache with an explicit TTL and
 * stale-while-revalidate. A failed refresh keeps the last good list marked
 * `stale`; only a successful response replaces it. Discovery failures never
 * block startup and never fail the whole registry.
 *
 * INV-18: the (providerId, modelId) pair is validated against the
 * server-side cache; the browser's pair is untrusted.
 * INV-19: every entry passes SSRF validation at load, and every outbound
 * request re-validates and pins (see ssrf.ts).
 */

const idSchema = z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/);

export const providerConfigSchema = z.strictObject({
  id: idSchema,
  name: z.string().min(1).max(100),
  kind: z.literal('openai-compatible'),
  baseUrl: z.string().min(1).max(2048),
  apiKey: z.string().min(1).max(4096).optional(),
  timeoutMs: z.number().int().min(1000).max(600_000).optional(),
  capabilities: z
    .strictObject({ vision: z.boolean().optional(), reasoning: z.boolean().optional() })
    .optional(),
  contextTokens: z.number().int().min(256).max(10_000_000).optional(),
});

const providersFileSchema = z.object({
  providers: z.array(z.unknown()),
});

export type ProviderConfig = z.infer<typeof providerConfigSchema>;

interface ProviderEntry {
  config: ProviderConfig;
  status: 'available' | 'unavailable' | 'disabled';
  /** Config-load rejection reason for disabled entries (logged only). */
  disabledReason?: string;
  provider: LlamaCppProvider | null;
  models: string[];
  lastSuccessAt: number | null;
  /** Served list is from a refresh that failed or passed its TTL. */
  stale: boolean;
  inFlight: Promise<void> | null;
  /** Last discovery attempt (throttles warmup retries for dead providers). */
  lastAttemptAt: number | null;
}

export interface RegistryOptions {
  dataRoot: string;
  config: Config;
  logger: Logger;
  /** Test hook: injectable DNS resolver. */
  resolver?: Resolver;
  /** Test hook: clock. */
  now?: () => number;
}

export class ProviderRegistry {
  private readonly paths: DataPaths;
  private readonly config: Config;
  private readonly logger: Logger;
  private readonly policy: ProviderUrlPolicy;
  private readonly resolver?: Resolver;
  private readonly now: () => number;
  private entries = new Map<string, ProviderEntry>();

  constructor(opts: RegistryOptions) {
    this.paths = new DataPaths(opts.dataRoot);
    this.config = opts.config;
    this.logger = opts.logger;
    this.resolver = opts.resolver;
    this.now = opts.now ?? Date.now;
    const allowlist = this.config.PROVIDER_HOST_ALLOWLIST
      ? this.config.PROVIDER_HOST_ALLOWLIST.split(',')
          .map((h) => h.trim().toLowerCase())
          .filter((h) => h.length > 0)
      : null;
    this.policy = {
      allowPrivateHosts: this.config.ALLOW_PRIVATE_PROVIDER_HOSTS,
      hostAllowlist: allowlist && allowlist.length > 0 ? allowlist : null,
    };
  }

  /**
   * Loads `_system/providers.json`. Never throws for content problems: an
   * invalid file or entry is logged and disabled/skipped, not fatal.
   */
  async load(): Promise<void> {
    let raw: string | null = null;
    try {
      raw = await readFile(this.paths.systemPath('providers.json'), 'utf8');
    } catch {
      raw = null;
    }
    if (raw === null) {
      await this.bootstrap();
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      this.logger.error('providers_file_invalid', { reason: 'unparseable JSON' });
      this.entries = new Map();
      return;
    }
    const file = providersFileSchema.safeParse(parsed);
    if (!file.success) {
      this.logger.error('providers_file_invalid', { reason: 'schema mismatch' });
      this.entries = new Map();
      return;
    }
    const entries = new Map<string, ProviderEntry>();
    for (const item of file.data.providers) {
      // Per-entry validation: an invalid entry is disabled and logged, it
      // never takes down the rest of the file (contracts Phase 5).
      const cfg = providerConfigSchema.safeParse(item);
      if (!cfg.success) {
        const first = cfg.error.issues[0];
        const reason = first
          ? `${first.path.join('.') || 'entry'}: ${first.message}`
          : 'invalid entry';
        this.logger.error('provider_disabled', { provider: 'unknown', reason });
        continue;
      }
      const entry = this.buildEntry(cfg.data, entries);
      if (entry) entries.set(entry.config.id, entry);
    }
    this.entries = entries;
  }

  /** Bootstrap `local` from the environment when the file doesn't exist. */
  private async bootstrap(): Promise<void> {
    if (!this.config.LLAMA_BASE_URL) {
      this.entries = new Map();
      return;
    }
    const cfg: ProviderConfig = {
      id: 'local',
      name: 'Local llama.cpp',
      kind: 'openai-compatible',
      baseUrl: this.config.LLAMA_BASE_URL,
      ...(this.config.LLAMA_API_KEY ? { apiKey: this.config.LLAMA_API_KEY } : {}),
      timeoutMs: this.config.PROVIDER_TIMEOUT_MS,
    };
    const entry = this.buildEntry(cfg, new Map());
    const entries = new Map<string, ProviderEntry>();
    if (entry) entries.set(entry.config.id, entry);
    this.entries = entries;
    try {
      await atomicWrite(
        this.paths.systemPath('providers.json'),
        JSON.stringify({ providers: [cfg] }, null, 2),
      );
      this.logger.info('providers_bootstrapped', { provider: 'local' });
    } catch (err) {
      this.logger.warn('providers_bootstrap_write_failed', {
        err: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /** Validates one config into an entry; null when it must be skipped. */
  private buildEntry(
    cfg: ProviderConfig,
    existing: Map<string, ProviderEntry>,
  ): ProviderEntry | null {
    if (existing.has(cfg.id)) {
      this.logger.error('provider_disabled', { provider: cfg.id, reason: 'duplicate id' });
      return null;
    }
    const base: ProviderEntry = {
      config: cfg,
      status: 'unavailable',
      provider: null,
      models: [],
      lastSuccessAt: null,
      stale: false,
      inFlight: null,
      lastAttemptAt: null,
    };
    if (cfg.kind !== 'openai-compatible') {
      this.logger.error('provider_disabled', { provider: cfg.id, reason: 'unsupported kind' });
      return { ...base, status: 'disabled', disabledReason: 'unsupported kind' };
    }
    try {
      // INV-19: config-load validation (string level + policy).
      validateProviderUrl(cfg.baseUrl, this.policy);
    } catch (err) {
      const reason = err instanceof Error ? err.message : 'invalid endpoint';
      this.logger.error('provider_disabled', { provider: cfg.id, reason });
      return { ...base, status: 'disabled', disabledReason: reason };
    }
    base.provider = new LlamaCppProvider({
      baseUrl: cfg.baseUrl,
      apiKey: cfg.apiKey,
      timeoutMs: cfg.timeoutMs ?? this.config.PROVIDER_TIMEOUT_MS,
      policy: this.policy,
      resolver: this.resolver,
    });
    return base;
  }

  /* ---------- Phase 9: admin operations (INV-25: secrets write-only) ---------- */

  /** Admin view of one provider: config minus the secret; hasApiKey only. */
  adminList(): Array<
    ProviderInfoDTO & {
      baseUrl: string;
      hasApiKey: boolean;
      timeoutMs?: number;
      stale: boolean;
      disabledReason?: string;
    }
  > {
    return [...this.entries.values()].map((e) => ({
      ...this.listInfos().find((i) => i.id === e.config.id)!,
      baseUrl: e.config.baseUrl,
      hasApiKey: e.config.apiKey !== undefined,
      ...(e.config.timeoutMs !== undefined ? { timeoutMs: e.config.timeoutMs } : {}),
      stale: e.stale,
      ...(e.disabledReason !== undefined ? { disabledReason: e.disabledReason } : {}),
    }));
  }

  /** Persists the current entries canonically (atomic; contracts §8). */
  private async persist(): Promise<void> {
    const providers = [...this.entries.values()].map((e) => e.config);
    await atomicWrite(
      this.paths.systemPath('providers.json'),
      JSON.stringify({ providers }, null, 2),
    );
  }

  /**
   * Adds or fully replaces one provider. The config must already be schema-
   * valid; SSRF is re-validated HERE and a violation rejects the write
   * (INV-19) — admin edits never produce a silently-disabled entry.
   */
  async upsert(config: ProviderConfig): Promise<void> {
    validateProviderUrl(config.baseUrl, this.policy); // throws on violation
    const entry = this.buildEntry(config, new Map());
    if (entry === null || entry.status === 'disabled' || entry.provider === null) {
      throw new Error('provider could not be constructed');
    }
    this.entries.set(config.id, entry);
    await this.persist();
  }

  /** Edits the non-secret fields; the apiKey patch is applied separately. */
  async patchConfig(
    id: string,
    patch: {
      name?: string;
      baseUrl?: string;
      timeoutMs?: number;
      capabilities?: { vision?: boolean; reasoning?: boolean };
      contextTokens?: number;
    },
    apiKey: { type: 'keep' } | { type: 'replace'; key: string } | { type: 'clear' },
  ): Promise<void> {
    const current = this.entries.get(id);
    if (!current) throw new Error('provider not found');
    const next: ProviderConfig = {
      ...current.config,
      ...(patch.name !== undefined ? { name: patch.name } : {}),
      ...(patch.baseUrl !== undefined ? { baseUrl: patch.baseUrl } : {}),
      ...(patch.timeoutMs !== undefined ? { timeoutMs: patch.timeoutMs } : {}),
      ...(patch.capabilities !== undefined ? { capabilities: patch.capabilities } : {}),
      ...(patch.contextTokens !== undefined ? { contextTokens: patch.contextTokens } : {}),
    };
    if (apiKey.type === 'replace') next.apiKey = apiKey.key;
    if (apiKey.type === 'clear') delete next.apiKey;
    await this.upsert(next); // full SSRF re-validation + persist
  }

  /** Removes a provider entirely. Returns false when the id is unknown. */
  async remove(id: string): Promise<boolean> {
    if (!this.entries.has(id)) return false;
    this.entries.delete(id);
    await this.persist();
    return true;
  }

  /**
   * Connection test through the same guarded client (INV-19: pinned
   * transport, no redirects). Normalized outcome only — never upstream
   * bodies (INV-04).
   */
  async testConnection(
    id: string,
  ): Promise<{ ok: true; models: number } | { ok: false; error: string }> {
    const entry = this.entries.get(id);
    if (!entry || entry.provider === null) return { ok: false, error: 'Provider not found' };
    try {
      const models = await entry.provider.listModels();
      return { ok: true, models: models.length };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Connection failed';
      return { ok: false, error: message };
    }
  }

  listInfos(): ProviderInfoDTO[] {
    return [...this.entries.values()].map((e) => ({
      id: e.config.id,
      name: e.config.name,
      kind: e.config.kind,
      status: e.status,
      capabilities: e.config.capabilities ?? {},
      ...(e.config.contextTokens !== undefined ? { contextTokens: e.config.contextTokens } : {}),
    }));
  }

  /**
   * Warms never-discovered providers once (bounded), throttled by the TTL
   * for retries. Used by GET /api/models and GET /api/providers.
   */
  async warm(opts: { timeoutMs?: number } = {}): Promise<void> {
    const timeoutMs = opts.timeoutMs ?? 2500;
    const warmups: Promise<void>[] = [];
    for (const e of this.entries.values()) {
      if (e.status !== 'disabled' && this.needsWarmup(e)) {
        warmups.push(this.refresh(e.config.id).catch(() => {}));
      }
    }
    if (warmups.length > 0) {
      await Promise.race([
        Promise.allSettled(warmups),
        new Promise((r) => setTimeout(r, timeoutMs)),
      ]);
    }
  }

  /** Model groups for GET /api/models. Never blocks long on discovery. */
  async modelGroups(opts: { warmupMs?: number } = {}): Promise<ModelGroupDTO[]> {
    await this.warm({ timeoutMs: opts.warmupMs ?? 2500 });
    const groups: ModelGroupDTO[] = [];
    for (const e of this.entries.values()) {
      const vision = e.config.capabilities?.vision;
      const visionField = vision === undefined ? {} : { vision };
      if (e.status === 'disabled') {
        groups.push({
          providerId: e.config.id,
          name: e.config.name,
          status: 'disabled',
          stale: false,
          models: [],
          ...visionField,
        });
        continue;
      }
      groups.push({
        providerId: e.config.id,
        name: e.config.name,
        status: e.models.length > 0 ? 'available' : 'unavailable',
        stale: this.isStale(e),
        models: e.models,
        ...visionField,
      });
    }
    return groups;
  }

  /** Phase 11: the provider-level vision capability (absent = not
   *  recorded, treated as no vision). */
  visionFor(providerId: string): boolean {
    return this.entries.get(providerId)?.config.capabilities?.vision === true;
  }

  private isStale(e: ProviderEntry): boolean {
    if (e.lastSuccessAt === null) return false;
    return e.stale || this.now() - e.lastSuccessAt > this.config.MODEL_CACHE_TTL_MS;
  }

  /** First discovery, or a retry after the TTL for never-successful ones. */
  private needsWarmup(e: ProviderEntry): boolean {
    if (e.lastSuccessAt !== null) return false;
    if (e.lastAttemptAt === null) return true;
    return this.now() - e.lastAttemptAt > this.config.MODEL_CACHE_TTL_MS;
  }

  /**
   * Refreshes one provider's model cache (single-flight). A failure keeps the
   * last good list and marks it stale; it never throws.
   */
  async refresh(providerId: string): Promise<void> {
    const e = this.entries.get(providerId);
    if (!e || !e.provider) return;
    if (e.inFlight) return e.inFlight;
    const flight = (async () => {
      e.lastAttemptAt = this.now();
      try {
        const models = await e.provider!.listModels();
        e.models = models;
        e.lastSuccessAt = this.now();
        e.stale = false;
        e.status = 'available';
      } catch {
        if (e.lastSuccessAt !== null) e.stale = true;
        // Never-succeeded providers stay 'unavailable' with an empty list.
      } finally {
        e.inFlight = null;
      }
    })();
    e.inFlight = flight;
    return flight;
  }

  /** Cached models, stale-while-revalidate. */
  async getModels(providerId: string): Promise<string[]> {
    const e = this.entries.get(providerId);
    if (!e || !e.provider) return [];
    if (e.lastSuccessAt === null) {
      await this.refresh(providerId);
      return e.models;
    }
    if (this.isStale(e)) {
      // Serve stale immediately; refresh in the background.
      void this.refresh(providerId).catch(() => {});
    }
    return e.models;
  }

  /**
   * INV-18: validates the (providerId, modelId) pair against the
   * server-side cache, refreshing once on a miss. Returns the provider
   * instance bound to that id.
   */
  async validatePair(providerId: string, modelId: string): Promise<ChatProvider> {
    const e = this.entries.get(providerId);
    if (!e) throw new AppError(ErrorCode.PROVIDER_NOT_FOUND, 'Unknown provider');
    if (e.status === 'disabled' || !e.provider) {
      throw new AppError(ErrorCode.PROVIDER_UNAVAILABLE, 'Provider is disabled');
    }
    let models = e.models;
    if (e.lastSuccessAt === null || this.isStale(e)) {
      await this.refresh(providerId);
      models = e.models;
    }
    if (!models.includes(modelId)) {
      // One refresh on a miss, then the answer is final.
      await this.refresh(providerId);
      if (!e.models.includes(modelId)) {
        // A provider that has never succeeded is unreachable, not
        // "unknown model" — the client cannot know any model id.
        if (e.lastSuccessAt === null) {
          throw new AppError(ErrorCode.PROVIDER_UNAVAILABLE, 'Provider endpoint unreachable');
        }
        throw new AppError(ErrorCode.MODEL_NOT_FOUND, 'Unknown model for this provider');
      }
    }
    return e.provider;
  }

  /** Entries for prompt-assembly context resolution. */
  contextTokensFor(providerId: string): number {
    return this.entries.get(providerId)?.config.contextTokens ?? this.config.DEFAULT_CONTEXT_TOKENS;
  }

  /**
   * Maps a provider failure to the canonical route error. Used where the
   * failure surfaces before a generation starts (INV-04: no upstream bodies).
   */
  static toRouteError(err: unknown): AppError {
    if (err instanceof AppError) return err;
    if (err instanceof ProviderFailure) {
      if (err.kind === 'unavailable') {
        return new AppError(ErrorCode.PROVIDER_UNAVAILABLE, 'Provider endpoint unreachable');
      }
      if (err.kind === 'timeout') {
        return new AppError(ErrorCode.PROVIDER_TIMEOUT, 'Provider request timed out');
      }
      return new AppError(ErrorCode.PROVIDER_ERROR, 'Provider error');
    }
    return new AppError(ErrorCode.INTERNAL, 'Internal server error');
  }
}
