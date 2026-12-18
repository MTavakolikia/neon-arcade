// ─── Neon Arcade · Security configuration ─────────────────────────────────────
// Centralised, environment-driven security settings. Everything is read lazily
// so builds and tests can import this module without a fully populated env.

export type RateLimitFailureMode = 'closed' | 'memory';

const toInt = (value: string | undefined, fallback: number, min: number, max: number): number => {
  const parsed = Number.parseInt(value ?? '', 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
};

export const isProduction = (): boolean => process.env.NODE_ENV === 'production';
export const isDevelopment = (): boolean => process.env.NODE_ENV === 'development';

/**
 * Number of reverse proxies in front of Next.js that are allowed to append to
 * X-Forwarded-For. Defaults to 1 in production (Caddy) and 0 in development
 * (direct connection). Never set this higher than the number of proxies you
 * actually control, otherwise clients can spoof their IP.
 */
export function getTrustedProxyHops(): number {
  return toInt(process.env.TRUSTED_PROXY_HOPS, isProduction() ? 1 : 0, 0, 10);
}

export function getRedisUrl(): string | null {
  const url = process.env.REDIS_URL?.trim();
  return url ? url : null;
}

export function getRateLimitFailureMode(): RateLimitFailureMode {
  const raw = process.env.RATE_LIMIT_FAILURE_MODE?.trim().toLowerCase();
  if (raw === 'closed' || raw === 'memory') return raw;
  return isProduction() ? 'closed' : 'memory';
}

/** Maximum accepted request body size in bytes (default 1 MiB). */
export function getMaxBodyBytes(): number {
  return toInt(process.env.MAX_REQUEST_BODY_BYTES, 1024 * 1024, 1024, 10 * 1024 * 1024);
}

/** Maximum accepted request-target length (path + query) in characters. */
export function getMaxUrlLength(): number {
  return toInt(process.env.MAX_URL_LENGTH, 4096, 512, 65_536);
}

/** Maximum concurrent checkout transactions allowed per app instance. */
export function getMaxConcurrentCheckouts(): number {
  return toInt(process.env.MAX_CONCURRENT_CHECKOUTS, 8, 1, 128);
}

export function isRequestTargetTooLong(
  target: string,
  maxLength: number = getMaxUrlLength(),
): boolean {
  return target.length > maxLength;
}

function normalizeOrigin(value: string): string | null {
  try {
    const url = new URL(value);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    return url.origin;
  } catch {
    return null;
  }
}

export function getAppOrigin(): string | null {
  const value = process.env.APP_ORIGIN?.trim();
  return value ? normalizeOrigin(value) : null;
}

/** Extra origins explicitly trusted for CORS/CSRF (comma-separated env var). */
export function getAllowedOrigins(): string[] {
  const raw = process.env.ALLOWED_ORIGINS ?? '';
  const origins = new Set<string>();
  const app = getAppOrigin();
  if (app) origins.add(app);
  for (const part of raw.split(',')) {
    const origin = normalizeOrigin(part.trim());
    if (origin) origins.add(origin);
  }
  return [...origins];
}

export type SecurityConfig = {
  isProduction: boolean;
  trustedProxyHops: number;
  redisUrl: string | null;
  rateLimitFailureMode: RateLimitFailureMode;
  allowedOrigins: string[];
  appOrigin: string | null;
};

export function getSecurityConfig(): SecurityConfig {
  return {
    isProduction: isProduction(),
    trustedProxyHops: getTrustedProxyHops(),
    redisUrl: getRedisUrl(),
    rateLimitFailureMode: getRateLimitFailureMode(),
    allowedOrigins: getAllowedOrigins(),
    appOrigin: getAppOrigin(),
  };
}

/**
 * Validate the environment at runtime (called by the proxy/health route).
 * Never throws during a build; returns structured diagnostics instead.
 */
export function validateSecurityEnv(): {
  ok: boolean;
  errors: string[];
  warnings: string[];
} {
  const errors: string[] = [];
  const warnings: string[] = [];

  const secret = process.env.AUTH_SECRET ?? '';
  if (!secret) errors.push('AUTH_SECRET is not set.');
  else if (secret.length < 32) errors.push('AUTH_SECRET must be at least 32 characters.');

  if (!process.env.DATABASE_URL) errors.push('DATABASE_URL is not set.');

  if (isProduction()) {
    if (!getRedisUrl()) {
      errors.push('REDIS_URL is required in production for distributed rate limiting.');
    }
    if (!getAppOrigin()) {
      warnings.push('APP_ORIGIN is not set; CSRF origin checks will only trust the Host header.');
    }
    if (getTrustedProxyHops() === 0) {
      warnings.push('TRUSTED_PROXY_HOPS=0 in production: client IPs cannot be determined behind a proxy.');
    }
  }

  return { ok: errors.length === 0, errors, warnings };
}
