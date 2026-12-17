// ─── Neon Arcade · Structured security logger ─────────────────────────────────
// Emits single-line JSON suitable for a log shipper. Sensitive values are
// redacted and raw IPs are replaced with a short hash.

import { createHash } from 'node:crypto';

export type SecurityLogLevel = 'info' | 'warn' | 'error';

const SENSITIVE_KEY = /pass(word)?|token|secret|cookie|authorization|api[-_]?key|credential|email/i;

function hashValue(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 12);
}

function sanitize(fields: Record<string, unknown>): Record<string, unknown> {
  const output: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined) continue;
    if (key === 'ip') {
      if (typeof value === 'string' && value !== 'unknown') output.ipHash = hashValue(value);
      continue;
    }
    if (SENSITIVE_KEY.test(key)) {
      output[key] = '[redacted]';
      continue;
    }
    if (typeof value === 'string') {
      output[key] = value.length > 300 ? `${value.slice(0, 300)}…` : value;
    } else if (typeof value === 'number' || typeof value === 'boolean' || value === null) {
      output[key] = value;
    } else {
      output[key] = '[object]';
    }
  }
  return output;
}

export function securityLog(
  level: SecurityLogLevel,
  event: string,
  fields: Record<string, unknown> = {},
): void {
  const entry = JSON.stringify({
    ts: new Date().toISOString(),
    level,
    event,
    ...sanitize(fields),
  });

  if (level === 'error') console.error(entry);
  else if (level === 'warn') console.warn(entry);
  else console.info(entry);
}
