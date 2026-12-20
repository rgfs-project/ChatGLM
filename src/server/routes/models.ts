import { Router, type Request } from 'express';
import type { ModelListDTO } from '@shared/types.js';
import type { ProviderRegistry } from '../providers/registry.js';

export interface ModelsRouterOptions {
  /** Phase 9: hidden pairs are invisible to non-admins. */
  isHidden?: (providerId: string, modelId: string) => boolean;
  isAdmin?: (req: Request) => boolean;
  /** Phase 9: the admin-set default model, if any. */
  defaultModel?: () => { providerId: string; modelId: string } | null | undefined;
}

/**
 * GET /api/models — models grouped by provider with stale flags. Discovery
 * failures never fail the request: an unavailable provider lists no models.
 * Hidden pairs (Phase 9) are filtered out for non-admins server-side.
 */
export function modelsRouter(registry: ProviderRegistry, opts: ModelsRouterOptions = {}): Router {
  const router = Router();
  router.get('/', async (req, res, next) => {
    try {
      let groups = await registry.modelGroups();
      if (opts.isHidden && !opts.isAdmin?.(req)) {
        const isHidden = opts.isHidden;
        groups = groups
          .map((g) => ({
            ...g,
            models: g.models.filter((m) => !isHidden(g.providerId, m)),
          }))
          .filter((g) => g.models.length > 0);
      }
      const body: ModelListDTO = {
        groups,
        ...(opts.defaultModel ? { defaultModel: opts.defaultModel() ?? null } : {}),
      };
      res.json(body);
    } catch (err) {
      next(err);
    }
  });
  return router;
}
