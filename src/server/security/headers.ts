import type { Request, Response, NextFunction } from 'express';

/**
 * Security headers (Phase 12): strict CSP and the standard hardening set on
 * every response — HTML, API, and attachments alike.
 *
 * Production is never weakened for tests: `isProduction` is the only switch.
 * Development may relax ONLY what the Vite dev server/HMR needs (inline dev
 * scripts, `unsafe-eval` for react-refresh, the HMR websocket) — in a clearly
 * separated branch below.
 */

export interface SecurityHeaderPolicy {
  isProduction: boolean;
}

export function buildSecurityHeaders(policy: SecurityHeaderPolicy): Record<string, string> {
  const csp = policy.isProduction
    ? [
        "default-src 'self'",
        "script-src 'self'",
        // React writes style attributes; script inline stays forbidden.
        "style-src 'self' 'unsafe-inline'",
        "img-src 'self' data:",
        "font-src 'self'",
        "connect-src 'self'",
        "object-src 'none'",
        "frame-ancestors 'none'",
        "base-uri 'self'",
        "form-action 'self'",
      ].join('; ')
    : [
        // Dev only: Vite serves the page and injects HMR (ws://) + eval-based
        // react-refresh. Nothing here weakens the production policy above.
        "default-src 'self'",
        "script-src 'self' 'unsafe-inline' 'unsafe-eval'",
        "style-src 'self' 'unsafe-inline'",
        "img-src 'self' data:",
        "font-src 'self'",
        "connect-src 'self' ws: wss:",
        "object-src 'none'",
        "frame-ancestors 'none'",
        "base-uri 'self'",
        "form-action 'self'",
      ].join('; ');

  return {
    'Content-Security-Policy': csp,
    'Referrer-Policy': 'no-referrer',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
    'X-Content-Type-Options': 'nosniff',
    // Legacy browsers ignore frame-ancestors; keep the classic guard too.
    'X-Frame-Options': 'DENY',
    'Cross-Origin-Opener-Policy': 'same-origin',
  };
}

/** Express middleware: sets the headers on every response. */
export function securityHeaders(policy: SecurityHeaderPolicy) {
  const headers = buildSecurityHeaders(policy);
  return (_req: Request, res: Response, next: NextFunction): void => {
    for (const [name, value] of Object.entries(headers)) {
      res.setHeader(name, value);
    }
    next();
  };
}
