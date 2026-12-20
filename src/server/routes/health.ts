import { Router } from 'express';
import { APP_VERSION } from '@shared/version.js';
import type { HealthDTO } from '@shared/types.js';

export function healthRouter(_config: unknown): Router {
  const router = Router();
  router.get('/health', (_req, res) => {
    // Explicit DTO; no environment values, paths, or dependency versions (INV-03).
    const body: HealthDTO = { status: 'ok', version: APP_VERSION };
    res.json(body);
  });
  return router;
}
