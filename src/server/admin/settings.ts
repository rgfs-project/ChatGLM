/**
 * Admin settings (Phase 9): `_system/settings.json` — the admin-owned,
 * runtime-editable settings layer. Nothing here is ever derived from the
 * client; writes are validated, locked, and atomic.
 *
 * - registrationMode: overrides the REGISTRATION_MODE env once set
 *   (the env value is the boot default, the file wins while it exists).
 * - defaultModel: the suggested (providerId, modelId) pair.
 * - hiddenModels: (providerId, modelId) pairs hidden from non-admins;
 *   hidden pairs also fail generation validation for non-admins.
 */
import { z } from 'zod';
import { mkdir, readFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { withLock } from '../storage/locks.js';
import { atomicWrite } from '../storage/fsutil.js';
import { DataPaths } from '../storage/paths.js';
import type { AttachmentLimits } from '../attachments/store.js';

const pairSchema = z.strictObject({
  providerId: z.string().min(1).max(64),
  modelId: z.string().min(1).max(256),
});

/** Attachment limit overrides (Phase 11); each field ≤ its env-bound max. */
export const attachmentLimitsSchema = z.strictObject({
  maxFileSize: z
    .number()
    .int()
    .min(1)
    .max(1024 * 1024 * 1024),
  maxPerMessage: z.number().int().min(1).max(10),
  userQuotaBytes: z
    .number()
    .int()
    .min(1024)
    .max(32 * 1024 * 1024 * 1024),
  inlineTextBytes: z
    .number()
    .int()
    .min(64)
    .max(1024 * 1024),
  pendingTtlMs: z.number().int().min(60_000),
});

export const settingsSchema = z.strictObject({
  registrationMode: z.enum(['open', 'closed']).optional(),
  defaultModel: pairSchema.nullable().optional(),
  hiddenModels: z.array(pairSchema).max(10_000).optional(),
  attachmentLimits: attachmentLimitsSchema.optional(),
});

export type AdminSettings = z.infer<typeof settingsSchema>;

const DEFAULTS: AdminSettings = {};

export class SettingsStore {
  readonly paths: DataPaths;
  private cache: AdminSettings = { ...DEFAULTS };

  constructor(rootDir: string) {
    this.paths = new DataPaths(rootDir);
  }

  private get path(): string {
    return this.paths.systemPath('settings.json');
  }

  /** Loads (or keeps defaults). Content problems never crash the server. */
  async load(): Promise<void> {
    try {
      const raw = await readFile(this.path, 'utf8');
      const parsed = settingsSchema.parse(JSON.parse(raw));
      this.cache = parsed;
    } catch {
      // Missing or invalid: defaults. An invalid file is admin-visible via
      // the next update (which rewrites it canonically).
      this.cache = { ...DEFAULTS };
    }
  }

  snapshot(): AdminSettings {
    return JSON.parse(JSON.stringify(this.cache)) as AdminSettings;
  }

  /** Merges a validated patch under the lock; persists atomically. */
  async update(patch: Partial<AdminSettings>): Promise<AdminSettings> {
    return withLock('admin:settings', async () => {
      const next = settingsSchema.parse({
        ...this.cache,
        ...patch,
      });
      await mkdir(dirname(this.path), { recursive: true });
      await atomicWrite(this.path, JSON.stringify(next, null, 2));
      this.cache = next;
      return this.snapshot();
    });
  }

  /** Effective registration mode: the file overrides the env default. */
  registrationMode(envDefault: 'open' | 'closed'): 'open' | 'closed' {
    return this.cache.registrationMode ?? envDefault;
  }

  /** True when the pair is hidden for non-admins. */
  isHiddenPair(providerId: string, modelId: string): boolean {
    return (this.cache.hiddenModels ?? []).some(
      (p) => p.providerId === providerId && p.modelId === modelId,
    );
  }

  /** Effective attachment limits: the file overrides the env defaults
   *  once set (same layering as registrationMode). */
  attachmentLimits(envDefaults: AttachmentLimits): AttachmentLimits {
    return this.cache.attachmentLimits ?? envDefaults;
  }
}
