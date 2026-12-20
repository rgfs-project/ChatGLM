/**
 * Structured JSON-lines logger with secret redaction.
 * Fields whose names look like secrets, tokens, cookies, or passwords are
 * redacted before anything is written, at every level (contracts §9).
 */
const REDACT_KEY =
  /(secret|token|cookie|password|passwd|authorization|api[-_]?key|credential|session)/i;
const REDACTED = '[REDACTED]';

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 } as const;
export type LogLevel = keyof typeof LEVELS;

function redact(value: unknown, depth = 0): unknown {
  if (depth > 6) return '[DEPTH]';
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((v) => redact(v, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    out[k] = REDACT_KEY.test(k) ? REDACTED : redact(v, depth + 1);
  }
  return out;
}

export interface Logger {
  debug(msg: string, fields?: Record<string, unknown>): void;
  info(msg: string, fields?: Record<string, unknown>): void;
  warn(msg: string, fields?: Record<string, unknown>): void;
  error(msg: string, fields?: Record<string, unknown>): void;
  child(context: Record<string, unknown>): Logger;
}

export function createLogger(level: LogLevel = 'info', base: Record<string, unknown> = {}): Logger {
  const threshold = LEVELS[level];
  const write = (lvl: LogLevel, msg: string, fields?: Record<string, unknown>) => {
    if (LEVELS[lvl] < threshold) return;
    const line = JSON.stringify({
      t: new Date().toISOString(),
      lvl,
      msg,
      ...((redact({ ...base, ...fields }) as Record<string, unknown>) ?? {}),
    });
    process.stdout.write(line + '\n');
  };
  const mk = (ctx: Record<string, unknown>): Logger => ({
    debug: (m, f) => write('debug', m, { ...ctx, ...f }),
    info: (m, f) => write('info', m, { ...ctx, ...f }),
    warn: (m, f) => write('warn', m, { ...ctx, ...f }),
    error: (m, f) => write('error', m, { ...ctx, ...f }),
    child: (c) => mk({ ...ctx, ...c }),
  });
  return mk({});
}
