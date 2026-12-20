import { ErrorCode, type ApiErrorBody } from '@shared/errors.js';

/** HTTP status for every error code (contracts §5 table). */
const HTTP_STATUS: Record<ErrorCode, number> = {
  [ErrorCode.VALIDATION]: 400,
  [ErrorCode.NOT_FOUND]: 404,
  [ErrorCode.PAYLOAD_TOO_LARGE]: 413,
  [ErrorCode.INTERNAL]: 500,
  [ErrorCode.PROVIDER_UNAVAILABLE]: 502,
  [ErrorCode.PROVIDER_ERROR]: 502,
  [ErrorCode.PROVIDER_TIMEOUT]: 504,
  [ErrorCode.MODEL_NOT_FOUND]: 400,
  [ErrorCode.GENERATION_NOT_FOUND]: 404,
  [ErrorCode.CONVERSATION_MALFORMED]: 422,
  [ErrorCode.GENERATION_IN_PROGRESS]: 409,
  [ErrorCode.CONTEXT_TOO_LARGE]: 422,
  [ErrorCode.UNAUTHENTICATED]: 401,
  [ErrorCode.FORBIDDEN]: 403,
  [ErrorCode.CSRF_INVALID]: 403,
  [ErrorCode.CONFLICT]: 409,
  [ErrorCode.REGISTRATION_CLOSED]: 403,
  [ErrorCode.RATE_LIMITED]: 429,
  [ErrorCode.PROVIDER_NOT_FOUND]: 400,
  [ErrorCode.ENDPOINT_NOT_ALLOWED]: 400,
  [ErrorCode.LAST_ADMIN]: 409,
  [ErrorCode.MODEL_HIDDEN]: 403,
  [ErrorCode.UNSUPPORTED_MEDIA_TYPE]: 415,
  [ErrorCode.QUOTA_EXCEEDED]: 413,
  [ErrorCode.ATTACHMENT_LIMIT]: 413,
  [ErrorCode.MODEL_CAPABILITY_UNSUPPORTED]: 422,
};

/**
 * Attaches a Retry-After hint (seconds, set by the error responder) to a
 * RATE_LIMITED error. Shared by auth, generation, upload, and admin rate
 * limiting (Phase 12).
 */
export function withRetryAfter(err: AppError, retryAfterMs: number): AppError {
  return new AppError(err.code, err.message, { ...err.details, retryAfterMs });
}

/**
 * Application error. `message` must be human-readable and safe (no stack
 * traces, paths, upstream bodies, or secrets). `details` is optional and
 * equally safe.
 */
export class AppError extends Error {
  readonly code: ErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(code: ErrorCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'AppError';
    this.code = code;
    this.details = details;
  }

  get status(): number {
    return HTTP_STATUS[this.code];
  }

  toBody(): ApiErrorBody {
    return this.details
      ? { error: { code: this.code, message: this.message, details: this.details } }
      : { error: { code: this.code, message: this.message } };
  }
}

export function notFound(message = 'Not found'): AppError {
  return new AppError(ErrorCode.NOT_FOUND, message);
}

export function internal(message = 'Internal server error'): AppError {
  return new AppError(ErrorCode.INTERNAL, message);
}

export function validation(message: string, details?: Record<string, unknown>): AppError {
  return new AppError(ErrorCode.VALIDATION, message, details);
}

export function badRequest(message: string, details?: Record<string, unknown>): AppError {
  return new AppError(ErrorCode.VALIDATION, message, details);
}
