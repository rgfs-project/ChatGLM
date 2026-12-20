import { Router } from 'express';
import type { ModelListDTO } from '@shared/types.js';
import { ErrorCode } from '@shared/errors.js';
import { AppError } from '../errors.js';
import type { ChatProvider } from '../providers/types.js';
import { ProviderFailure } from '../providers/types.js';

export function modelsRouter(provider: ChatProvider | null): Router {
  const router = Router();
  router.get('/', (_req, res, next) => {
    if (!provider) {
      const body: ModelListDTO = { models: [] };
      res.json(body);
      return;
    }
    provider
      .listModels()
      .then((models) => {
        const body: ModelListDTO = { models };
        res.json(body);
      })
      .catch((err: unknown) => {
        if (err instanceof ProviderFailure && err.kind === 'unavailable') {
          next(new AppError(ErrorCode.PROVIDER_UNAVAILABLE, 'Provider endpoint unreachable'));
          return;
        }
        if (err instanceof ProviderFailure) {
          next(new AppError(ErrorCode.PROVIDER_ERROR, 'Provider error'));
          return;
        }
        next(err);
      });
  });
  return router;
}
