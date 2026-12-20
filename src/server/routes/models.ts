import { Router } from 'express';
import type { ModelListDTO } from '@shared/types.js';
import type { ProviderRegistry } from '../providers/registry.js';

/**
 * GET /api/models — models grouped by provider with stale flags. Discovery
 * failures never fail the request: an unavailable provider lists no models.
 */
export function modelsRouter(registry: ProviderRegistry): Router {
  const router = Router();
  router.get('/', async (_req, res, next) => {
    try {
      const groups = await registry.modelGroups();
      const body: ModelListDTO = { groups };
      res.json(body);
    } catch (err) {
      next(err);
    }
  });
  return router;
}
