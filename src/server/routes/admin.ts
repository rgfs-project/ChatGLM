/**
 * Admin routes (Phase 9): users, providers, settings, and maintenance.
 * Mounted behind requireAuth + requireCsrf + requireAdmin — authorization
 * is enforced here on the server; UI hiding is cosmetic only (INV-24).
 *
 * Secrets are write-only (INV-25): provider keys are accepted on write and
 * never returned; user passwords are hashed on write and never stored or
 * logged in any recoverable form. Every mutation writes one audit entry
 * (actor, action, target, outcome) with no payload content.
 */
import { Router, type Request } from 'express';
import { rm } from 'node:fs/promises';
import { z } from 'zod';
import { ErrorCode } from '@shared/errors.js';
import { AppError } from '../errors.js';
import type { Logger } from '../logger.js';
import { parseBody, parseParams } from '../validation.js';
import { nowIso } from '../util.js';
import type { UserStore, UserRecord } from '../auth/users.js';
import type { SessionStore } from '../auth/sessions.js';
import { hashPassword } from '../auth/passwords.js';
import type { ConversationStore } from '../storage/conversations.js';
import type { ProviderRegistry } from '../providers/registry.js';
import { providerConfigSchema } from '../providers/registry.js';
import type { SettingsStore } from '../admin/settings.js';
import { attachmentLimitsSchema } from '../admin/settings.js';
import type { AttachmentLimits } from '../attachments/store.js';
import type { AuditLog } from '../admin/audit.js';
import type { GenerationManager } from '../generations/manager.js';

/** Same password policy as the auth routes (contracts §6). */
const passwordSchema = z.string().min(8).max(1024);

const idParam = z.strictObject({ id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/) });
const userIdParam = z.strictObject({ id: z.string().uuid() });

const createUserSchema = z.strictObject({
  username: z.string().min(3).max(32),
  password: passwordSchema,
  role: z.enum(['user', 'admin']).optional(),
});

const patchUserSchema = z.strictObject({
  role: z.enum(['user', 'admin']).optional(),
  status: z.enum(['active', 'disabled']).optional(),
});

const setPasswordSchema = z.strictObject({ newPassword: passwordSchema });

const deleteUserSchema = z.strictObject({ confirmUsername: z.string().min(1).max(64) });

const providerPatchSchema = z.strictObject({
  name: z.string().min(1).max(100).optional(),
  baseUrl: z.string().min(1).max(2048).optional(),
  timeoutMs: z.number().int().min(1000).max(600_000).optional(),
  capabilities: z
    .strictObject({ vision: z.boolean().optional(), reasoning: z.boolean().optional() })
    .optional(),
  contextTokens: z.number().int().min(256).max(10_000_000).optional(),
  apiKey: z.string().min(1).max(4096).optional(),
  clearApiKey: z.boolean().optional(),
});

const settingsPatchSchema = z.strictObject({
  registrationMode: z.enum(['open', 'closed']).optional(),
  defaultModel: z
    .strictObject({ providerId: z.string().min(1).max(64), modelId: z.string().min(1).max(256) })
    .nullable()
    .optional(),
  hiddenModels: z
    .array(
      z.strictObject({
        providerId: z.string().min(1).max(64),
        modelId: z.string().min(1).max(256),
      }),
    )
    .max(10_000)
    .optional(),
  attachmentLimits: attachmentLimitsSchema.optional(),
});

const rebuildSchema = z.strictObject({ userId: z.string().uuid().optional() });

export interface AdminRouteDeps {
  users: UserStore;
  sessions: SessionStore;
  store: ConversationStore;
  registry: ProviderRegistry;
  settings: SettingsStore;
  /** Phase 11: env defaults for the effective attachment limits. */
  attachmentEnvDefaults?: AttachmentLimits;
  audit: AuditLog;
  manager: GenerationManager;
  logger: Logger;
}

/** Admin user DTO: no passwordHash, ever (INV-03/25). */
export interface AdminUserDTO {
  id: string;
  username: string;
  role: 'user' | 'admin';
  status: 'active' | 'disabled';
  createdAt: string;
  conversationCount: number;
}

export function adminRouter(deps: AdminRouteDeps): Router {
  const router = Router();
  const actor = (req: Request) => ({
    actorId: req.auth!.userId,
    actorUsername: req.auth!.user.username,
  });

  const audit = (
    req: Request,
    action: string,
    targetKind: 'user' | 'provider' | 'settings' | 'maintenance',
    targetId: string | undefined,
    outcome: 'success' | 'failure',
    detail?: AuditEntryDetail,
  ): Promise<void> =>
    deps.audit.log({
      at: nowIso(),
      ...actor(req),
      action,
      targetKind,
      ...(targetId !== undefined ? { targetId } : {}),
      outcome,
      ...(detail !== undefined ? { detail } : {}),
    });

  type AuditEntryDetail = Record<string, string | number | boolean | null>;

  /* ---------------- users ---------------- */

  router.get('/users', async (req, res, next) => {
    try {
      const users = await deps.users.listUsers();
      const out: AdminUserDTO[] = [];
      for (const u of users) {
        const items = await deps.store.listFromIndex(u.id).catch(() => []);
        out.push({
          id: u.id,
          username: u.username,
          role: u.role,
          status: u.status,
          createdAt: u.createdAt,
          conversationCount: items.length,
        });
      }
      out.sort((a, b) => a.username.localeCompare(b.username));
      res.json({ users: out });
    } catch (err) {
      next(err);
    }
  });

  router.post('/users', async (req, res, next) => {
    try {
      const body = parseBody(createUserSchema, req);
      const user = await deps.users.create({
        username: body.username,
        passwordHash: await hashPassword(body.password),
        ...(body.role !== undefined ? { role: body.role } : {}),
      });
      await audit(req, 'user.create', 'user', user.id, 'success', {
        username: user.username,
        role: user.role,
      });
      res.status(201).json({
        user: { id: user.id, username: user.username, role: user.role, status: user.status },
      });
    } catch (err) {
      await auditFailed(req, err, 'user', 'user.create');
      next(err);
    }
  });

  async function auditFailed(
    req: Request,
    err: unknown,
    targetKind: 'user' | 'provider' | 'settings' | 'maintenance',
    action: string,
  ): Promise<void> {
    // Failures are audited with the error code only — no message bodies that
    // could carry payload fragments.
    const code = err instanceof AppError ? err.code : 'INTERNAL';
    await audit(req, action, targetKind, undefined, 'failure', { code });
  }

  router.patch('/users/:id', async (req, res, next) => {
    try {
      const { id } = parseParams(userIdParam, req);
      const body = parseBody(patchUserSchema, req);
      const target = await deps.users.readUser(id);
      if (!target) throw new AppError(ErrorCode.NOT_FOUND, 'User not found');

      const reduces =
        (body.role === 'user' && target.role === 'admin') ||
        (body.status === 'disabled' && target.status === 'active');
      if (reduces && target.role === 'admin' && target.status === 'active') {
        const admins = await deps.users.countActiveAdmins();
        if (admins <= 1) {
          throw new AppError(
            ErrorCode.LAST_ADMIN,
            'This is the last active admin; the change is refused (LAST_ADMIN, INV-26)',
          );
        }
      }

      const next: UserRecord = {
        ...target,
        ...(body.role !== undefined ? { role: body.role } : {}),
        ...(body.status !== undefined ? { status: body.status } : {}),
      };
      await deps.users.update(next);

      // Any reduction revokes sessions and cancels active generations
      // (INV-17); observers of a cancelled generation get 404 from the
      // manager's snapshot path.
      if (reduces) {
        const revoked = await deps.sessions.revokeAllForUser(id);
        const cancelled = deps.manager.cancelAllForUser(id);
        deps.logger.info('admin_user_reduced', { userId: id, revoked, cancelled });
      }
      await audit(req, 'user.update', 'user', id, 'success', {
        role: next.role,
        status: next.status,
      });
      res.json({
        user: {
          id: next.id,
          username: next.username,
          role: next.role,
          status: next.status,
          createdAt: next.createdAt,
        },
      });
    } catch (err) {
      await auditFailed(req, err, 'user', 'user.update');
      next(err);
    }
  });

  router.post('/users/:id/password', async (req, res, next) => {
    try {
      const { id } = parseParams(userIdParam, req);
      const body = parseBody(setPasswordSchema, req);
      const target = await deps.users.readUser(id);
      if (!target) throw new AppError(ErrorCode.NOT_FOUND, 'User not found');
      target.passwordHash = await hashPassword(body.newPassword);
      await deps.users.update(target);
      const revoked = await deps.sessions.revokeAllForUser(id);
      await audit(req, 'user.setPassword', 'user', id, 'success', { revokedSessions: revoked });
      res.json({ ok: true });
    } catch (err) {
      await auditFailed(req, err, 'user', 'user.setPassword');
      next(err);
    }
  });

  router.delete('/users/:id', async (req, res, next) => {
    try {
      const { id } = parseParams(userIdParam, req);
      const body = parseBody(deleteUserSchema, req);
      const target = await deps.users.readUser(id);
      if (!target) throw new AppError(ErrorCode.NOT_FOUND, 'User not found');
      if (body.confirmUsername.toLowerCase() !== target.username) {
        throw new AppError(ErrorCode.VALIDATION, 'Type the exact username to confirm the deletion');
      }
      if (target.role === 'admin' && target.status === 'active') {
        const admins = await deps.users.countActiveAdmins();
        if (admins <= 1) {
          throw new AppError(
            ErrorCode.LAST_ADMIN,
            'This is the last active admin; the deletion is refused (LAST_ADMIN, INV-26)',
          );
        }
      }
      await deps.sessions.revokeAllForUser(id);
      deps.manager.cancelAllForUser(id);
      await rm(deps.users.paths.userDir(id), {
        recursive: true,
        force: true,
        maxRetries: 10,
        retryDelay: 100,
      });
      const index = await deps.users.readIndex();
      delete index[target.username];
      await deps.users.writeIndex(index);
      await audit(req, 'user.delete', 'user', id, 'success', { username: target.username });
      res.json({ ok: true });
    } catch (err) {
      await auditFailed(req, err, 'user', 'user.delete');
      next(err);
    }
  });

  /* ---------------- providers ---------------- */

  router.get('/providers', async (_req, res, next) => {
    try {
      res.json({ providers: deps.registry.adminList() });
    } catch (err) {
      next(err);
    }
  });

  router.post('/providers', async (req, res, next) => {
    try {
      const body = parseBody(providerConfigSchema, req);
      try {
        await deps.registry.upsert(body);
      } catch (err) {
        throw ssrfError(err);
      }
      await audit(req, 'provider.create', 'provider', body.id, 'success', {
        name: body.name,
        hasApiKey: body.apiKey !== undefined,
      });
      res.status(201).json({ ok: true });
    } catch (err) {
      await auditFailed(req, err, 'provider', 'provider.create');
      next(err);
    }
  });

  router.patch('/providers/:id', async (req, res, next) => {
    try {
      const { id } = parseParams(idParam, req);
      const body = parseBody(providerPatchSchema, req);
      if (body.apiKey !== undefined && body.clearApiKey === true) {
        throw new AppError(
          ErrorCode.VALIDATION,
          'Use either apiKey (replace) or clearApiKey, not both',
        );
      }
      const apiKey: { type: 'keep' } | { type: 'replace'; key: string } | { type: 'clear' } =
        body.apiKey !== undefined
          ? { type: 'replace', key: body.apiKey }
          : body.clearApiKey === true
            ? { type: 'clear' }
            : { type: 'keep' };
      try {
        await deps.registry.patchConfig(
          id,
          {
            ...(body.name !== undefined ? { name: body.name } : {}),
            ...(body.baseUrl !== undefined ? { baseUrl: body.baseUrl } : {}),
            ...(body.timeoutMs !== undefined ? { timeoutMs: body.timeoutMs } : {}),
            ...(body.capabilities !== undefined ? { capabilities: body.capabilities } : {}),
            ...(body.contextTokens !== undefined ? { contextTokens: body.contextTokens } : {}),
          },
          apiKey,
        );
      } catch (err) {
        throw ssrfError(err, id);
      }
      await audit(req, 'provider.update', 'provider', id, 'success', {
        ...(body.apiKey !== undefined ? { apiKeyReplaced: true } : {}),
        ...(body.clearApiKey === true ? { apiKeyCleared: true } : {}),
      });
      res.json({ ok: true });
    } catch (err) {
      await auditFailed(req, err, 'provider', 'provider.update');
      next(err);
    }
  });

  router.delete('/providers/:id', async (req, res, next) => {
    try {
      const { id } = parseParams(idParam, req);
      const removed = await deps.registry.remove(id);
      if (!removed) throw new AppError(ErrorCode.NOT_FOUND, 'Provider not found');
      await audit(req, 'provider.delete', 'provider', id, 'success');
      res.json({ ok: true });
    } catch (err) {
      await auditFailed(req, err, 'provider', 'provider.delete');
      next(err);
    }
  });

  router.post('/providers/:id/test', async (req, res, next) => {
    try {
      const { id } = parseParams(idParam, req);
      const result = await deps.registry.testConnection(id);
      await audit(req, 'provider.test', 'provider', id, result.ok ? 'success' : 'failure', {
        ok: result.ok,
      });
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  router.post('/providers/:id/refresh', async (req, res, next) => {
    try {
      const { id } = parseParams(idParam, req);
      await deps.registry.refresh(id);
      await audit(req, 'provider.refresh', 'provider', id, 'success');
      res.json({ ok: true });
    } catch (err) {
      await auditFailed(req, err, 'provider', 'provider.refresh');
      next(err);
    }
  });

  /* ---------------- settings ---------------- */

  router.get('/settings', async (req, res, next) => {
    try {
      const snapshot = deps.settings.snapshot();
      res.json({
        ...snapshot,
        effectiveRegistrationMode: deps.settings.registrationMode(
          process.env.REGISTRATION_MODE === 'open' ? 'open' : 'closed',
        ),
        ...(deps.attachmentEnvDefaults
          ? {
              effectiveAttachmentLimits: deps.settings.attachmentLimits(deps.attachmentEnvDefaults),
            }
          : {}),
      });
    } catch (err) {
      next(err);
    }
  });

  router.patch('/settings', async (req, res, next) => {
    try {
      const body = parseBody(settingsPatchSchema, req);
      const next = await deps.settings.update(body);
      await audit(req, 'settings.update', 'settings', undefined, 'success', {
        ...(body.registrationMode !== undefined ? { registrationMode: body.registrationMode } : {}),
      });
      res.json(next);
    } catch (err) {
      await auditFailed(req, err, 'settings', 'settings.update');
      next(err);
    }
  });

  /* ---------------- maintenance ---------------- */

  router.post('/maintenance/rebuild-index', async (req, res, next) => {
    try {
      const body = parseBody(rebuildSchema, req);
      const targets = body.userId
        ? [await deps.users.readUser(body.userId)].filter((u): u is UserRecord => u !== null)
        : await deps.users.listUsers();
      let conversations = 0;
      for (const u of targets) {
        conversations += await deps.store.rebuildIndexForUser(u.id);
      }
      await audit(req, 'maintenance.rebuildIndex', 'maintenance', body.userId, 'success', {
        users: targets.length,
        conversations,
      });
      res.json({ users: targets.length, conversations });
    } catch (err) {
      await auditFailed(req, err, 'maintenance', 'maintenance.rebuildIndex');
      next(err);
    }
  });

  return router;
}

/** Maps SSRF violations to the canonical endpoint error; never leaks paths. */
function ssrfError(err: unknown, id?: string): AppError {
  const message = err instanceof Error ? err.message : 'Invalid provider endpoint';
  if (/not allowed|ssrf|private|allowlist|loopback|link-local/i.test(message)) {
    return new AppError(ErrorCode.ENDPOINT_NOT_ALLOWED, 'That provider endpoint is not allowed');
  }
  if (id !== undefined && /not found/i.test(message)) {
    return new AppError(ErrorCode.NOT_FOUND, 'Provider not found');
  }
  if (err instanceof AppError) return err;
  return new AppError(ErrorCode.PROVIDER_ERROR, 'The provider configuration was rejected');
}
