/**
 * Canonical error contract (contracts §5).
 * Each phase adds only the codes it uses.
 */
export const ErrorCode = {
  VALIDATION: 'VALIDATION',
  NOT_FOUND: 'NOT_FOUND',
  PAYLOAD_TOO_LARGE: 'PAYLOAD_TOO_LARGE',
  INTERNAL: 'INTERNAL',
  PROVIDER_UNAVAILABLE: 'PROVIDER_UNAVAILABLE',
  PROVIDER_ERROR: 'PROVIDER_ERROR',
  PROVIDER_TIMEOUT: 'PROVIDER_TIMEOUT',
  MODEL_NOT_FOUND: 'MODEL_NOT_FOUND',
  GENERATION_NOT_FOUND: 'GENERATION_NOT_FOUND',
  CONVERSATION_MALFORMED: 'CONVERSATION_MALFORMED',
  GENERATION_IN_PROGRESS: 'GENERATION_IN_PROGRESS',
  CONTEXT_TOO_LARGE: 'CONTEXT_TOO_LARGE',
  UNAUTHENTICATED: 'UNAUTHENTICATED',
  FORBIDDEN: 'FORBIDDEN',
  CSRF_INVALID: 'CSRF_INVALID',
  CONFLICT: 'CONFLICT',
  REGISTRATION_CLOSED: 'REGISTRATION_CLOSED',
  RATE_LIMITED: 'RATE_LIMITED',
  PROVIDER_NOT_FOUND: 'PROVIDER_NOT_FOUND',
  ENDPOINT_NOT_ALLOWED: 'ENDPOINT_NOT_ALLOWED',
  // Phase 9: admin
  LAST_ADMIN: 'LAST_ADMIN',
  MODEL_HIDDEN: 'MODEL_HIDDEN',
} as const;

export type ErrorCode = (typeof ErrorCode)[keyof typeof ErrorCode];

/** Canonical error body: { error: { code, message, details? } } */
export interface ApiErrorBody {
  error: {
    code: ErrorCode;
    message: string;
    details?: Record<string, unknown>;
  };
}
