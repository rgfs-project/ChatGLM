import { Router } from 'express';
import type { ProviderListDTO } from '@shared/types.js';
import type { ProviderRegistry } from '../providers/registry.js';

/**
 * GET /api/providers — non-sensitive provider list (INV-03/INV-04: never
 * apiKey, never baseUrl). Discovery warms never-contacted providers once
 * (bounded) so the status reflects reality. Admin editing arrives in Phase 9.
 */
export function providersRouter(registry: ProviderRegistry): Router {
  const router = Router();
  router.get('/', async (_req, res, next) => {
    try {
      await registry.warm();
      const body: ProviderListDTO = { providers: registry.listInfos() };
      res.json(body);
    } catch (err) {
      next(err);
    }
  });
  return router;
}
