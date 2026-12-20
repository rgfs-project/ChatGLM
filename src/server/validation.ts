import type { Request } from 'express';
import type { ZodType } from 'zod';
import { ErrorCode } from '@shared/errors.js';
import { AppError } from './errors.js';

/**
 * Request validation helper (contracts §5): strict schemas reject unknown
 * fields; failures become canonical VALIDATION errors (INV-02).
 */
export function parseWith<T>(schema: ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) {
    throw new AppError(ErrorCode.VALIDATION, 'Request validation failed', {
      issues: result.error.issues.map((i) => ({
        path: i.path.join('.'),
        message: i.message,
      })),
    });
  }
  return result.data;
}

export function parseBody<T>(schema: ZodType<T>, req: Request): T {
  return parseWith(schema, req.body ?? {});
}

export function parseQuery<T>(schema: ZodType<T>, req: Request): T {
  return parseWith(schema, req.query ?? {});
}

export function parseParams<T>(schema: ZodType<T>, req: Request): T {
  return parseWith(schema, req.params ?? {});
}

/** The canonical UUID format used for every server-minted id. */
export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
