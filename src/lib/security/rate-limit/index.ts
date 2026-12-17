// ─── Neon Arcade · Distributed rate limiter ───────────────────────────────────
// Production uses Redis (atomic multi-key Lua windows). Development/tests and
// non-sensitive fallbacks use an in-memory store. Sensitive policies fail closed
// when Redis is unavailable so authentication/checkout cannot be brute-forced.

import { createHash } from 'node:crypto';
import {
  getRateLimitFailureMode,
  getRedisUrl,
  isProduction,
  type RateLimitFailureMode,
} from '../config';
import { securityLog, type SecurityLogLevel } from '../logging/security-logger';
import { MemoryRateLimitStore } from './memory';
import { AUTH_BACKOFF, RATE_LIMIT_POLICIES, type RateLimitPolicyName } from './policies';
import { RedisRateLimitStore, getRedisClient } from './redis';
import type {
  RateLimitContext,
  RateLimitDecision,
  RateLimitDimension,
  RateLimitPolicy,
  RateLimitStore,
} from './types';

export function hashIdentifier(value: string): string {
  return createHash('sha256').update(value).digest('base64url').slice(0, 32);
}

export function buildRateLimitKeys(
  policyName: string,
  policy: RateLimitPolicy,
  context: RateLimitContext,
): string[] {
  const keys: string[] = [];

  const add = (dimension: RateLimitDimension, value: string | undefined): void => {
    if (dimension === 'global') {
      keys.push(`rl:${policyName}:global`);
      return;
    }
    if (!value) return;
    const normalized = value.trim().toLowerCase();
    if (!normalized || normalized === 'unknown') return;
    keys.push(`rl:${policyName}:${dimension}:${hashIdentifier(normalized)}`);
  };

  for (const dimension of policy.dimensions) {
    switch (dimension) {
      case 'ip':
        add(dimension, context.ip);
        break;
      case 'user':
        add(dimension, context.userId);
        break;
      case 'email':
        add(dimension, context.email);
        break;
      case 'session':
        add(dimension, context.sessionKey);
        break;
      case 'apiKey':
        add(dimension, context.apiKey);
        break;
      case 'global':
        add(dimension, 'global');
        break;
    }
  }

  if (keys.length === 0) {
    keys.push(`rl:${policyName}:anonymous:${hashIdentifier(context.ip ?? 'unknown')}`);
  }

  return [...new Set(keys)];
}

function toDecision(
  policy: RateLimitPolicy,
  result: { denied: boolean; remaining: number; retryAfterMs: number; resetAtMs: number },
  degraded: boolean,
): RateLimitDecision {
  return {
    allowed: !result.denied,
    policy: policy.name,
    limit: policy.limit,
    windowMs: policy.windowMs,
    remaining: Math.max(0, result.remaining),
    resetAtMs: result.resetAtMs,
    retryAfterSec: result.denied ? Math.max(1, Math.ceil(result.retryAfterMs / 1000)) : 0,
    degraded,
    reason: result.denied ? 'exceeded' : undefined,
  };
}

export type RateLimiterLogger = (
  level: SecurityLogLevel,
  event: string,
  fields?: Record<string, unknown>,
) => void;

export type RateLimiterOptions = {
  primary?: RateLimitStore | null;
  fallback?: RateLimitStore;
  defaultFailureMode?: RateLimitFailureMode;
  production?: boolean;
  logger?: RateLimiterLogger;
};

export class RateLimiter {
  private readonly primary: RateLimitStore | null;
  private readonly fallback: RateLimitStore;
  private readonly defaultFailureMode: RateLimitFailureMode;
  private readonly production: boolean;
  private readonly logger: RateLimiterLogger;
  private lastUnavailableLog = 0;

  constructor(options: RateLimiterOptions = {}) {
    this.primary = options.primary ?? null;
    this.fallback = options.fallback ?? new MemoryRateLimitStore();
    this.defaultFailureMode = options.defaultFailureMode ?? 'closed';
    this.production = options.production ?? false;
    this.logger = options.logger ?? securityLog;
  }

  private logUnavailable(policy: string, error: unknown): void {
    const now = Date.now();
    if (now - this.lastUnavailableLog < 10_000) return;
    this.lastUnavailableLog = now;
    this.logger('error', 'rate_limit.redis_unavailable', {
      policy,
      error: error instanceof Error ? error.message : String(error),
    });
  }

  private async fallbackDecision(
    policy: RateLimitPolicy,
    keys: readonly string[],
    failureMode: RateLimitFailureMode,
    reason: 'redis_unavailable',
  ): Promise<RateLimitDecision> {
    if (failureMode === 'closed') {
      return {
        allowed: false,
        policy: policy.name,
        limit: policy.limit,
        windowMs: policy.windowMs,
        remaining: 0,
        resetAtMs: Date.now() + 30_000,
        retryAfterSec: 30,
        degraded: true,
        reason,
      };
    }

    // Conservative fallback: half the configured limit, in-process only.
    const conservativeLimit = Math.max(1, Math.floor(policy.limit / 2));
    const conservativePolicy: RateLimitPolicy = { ...policy, limit: conservativeLimit };
    const result = await this.fallback.incrementWindow(keys, conservativeLimit, policy.windowMs);
    return toDecision(conservativePolicy, result, true);
  }

  async check(policy: RateLimitPolicy, context: RateLimitContext): Promise<RateLimitDecision> {
    const keys = buildRateLimitKeys(policy.name, policy, context);
    const failureMode = policy.failureMode ?? this.defaultFailureMode;

    if (this.primary) {
      try {
        const result = await this.primary.incrementWindow(keys, policy.limit, policy.windowMs);
        return toDecision(policy, result, false);
      } catch (error) {
        this.logUnavailable(policy.name, error);
        return this.fallbackDecision(policy, keys, failureMode, 'redis_unavailable');
      }
    }

    if (!this.production) {
      const result = await this.fallback.incrementWindow(keys, policy.limit, policy.windowMs);
      return toDecision(policy, result, true);
    }

    this.logUnavailable(policy.name, new Error('REDIS_URL is not configured'));
    return this.fallbackDecision(policy, keys, failureMode, 'redis_unavailable');
  }

  private async authStoreOp<T>(
    operation: (store: RateLimitStore) => Promise<T>,
    unavailable: () => T,
  ): Promise<T> {
    if (this.primary) {
      try {
        return await operation(this.primary);
      } catch (error) {
        this.logUnavailable('auth_backoff', error);
        if (this.production) return unavailable();
        return operation(this.fallback);
      }
    }

    if (this.production) {
      this.logUnavailable('auth_backoff', new Error('REDIS_URL is not configured'));
      return unavailable();
    }

    return operation(this.fallback);
  }

  async checkAuthLockout(identifier: string): Promise<{ locked: boolean; retryAfterSec: number }> {
    const key = `auth:lock:${hashIdentifier(identifier)}`;
    return this.authStoreOp(
      async (store) => {
        const ttl = await store.getTtlMs(key);
        return ttl > 0
          ? { locked: true, retryAfterSec: Math.max(1, Math.ceil(ttl / 1000)) }
          : { locked: false, retryAfterSec: 0 };
      },
      () => ({ locked: true, retryAfterSec: 30 }),
    );
  }

  async recordAuthFailure(identifier: string): Promise<{ locked: boolean; retryAfterSec: number }> {
    const failKey = `auth:fail:${hashIdentifier(identifier)}`;
    const lockKey = `auth:lock:${hashIdentifier(identifier)}`;

    return this.authStoreOp(
      async (store) => {
        const count = await store.incrWithTtl(failKey, AUTH_BACKOFF.failureTtlMs);
        if (count < AUTH_BACKOFF.threshold) return { locked: false, retryAfterSec: 0 };
        const exponent = Math.min(count - AUTH_BACKOFF.threshold, 6);
        const lockMs = Math.min(AUTH_BACKOFF.maxLockMs, AUTH_BACKOFF.baseLockMs * 2 ** exponent);
        await store.setNumber(lockKey, 1, lockMs);
        return { locked: true, retryAfterSec: Math.ceil(lockMs / 1000) };
      },
      () => ({ locked: true, retryAfterSec: 30 }),
    );
  }

  async clearAuthFailures(identifier: string): Promise<void> {
    const failKey = `auth:fail:${hashIdentifier(identifier)}`;
    const lockKey = `auth:lock:${hashIdentifier(identifier)}`;
    await this.authStoreOp(
      async (store) => {
        await store.del(failKey);
        await store.del(lockKey);
      },
      () => undefined,
    );
  }
}

let singleton: RateLimiter | null = null;

export function createDefaultRateLimiter(): RateLimiter {
  const url = getRedisUrl();
  const primary = url ? new RedisRateLimitStore(getRedisClient(url)) : null;
  return new RateLimiter({
    primary,
    fallback: new MemoryRateLimitStore(),
    defaultFailureMode: getRateLimitFailureMode(),
    production: isProduction(),
  });
}

export function getRateLimiter(): RateLimiter {
  if (!singleton) singleton = createDefaultRateLimiter();
  return singleton;
}

export function resetRateLimiterForTests(): void {
  singleton = null;
}

export async function enforceRateLimit(
  policyName: RateLimitPolicyName,
  context: RateLimitContext,
): Promise<RateLimitDecision> {
  return getRateLimiter().check(RATE_LIMIT_POLICIES[policyName], context);
}

export { RATE_LIMIT_POLICIES, AUTH_BACKOFF };
export type { RateLimitPolicyName };
export type { RateLimitContext, RateLimitDecision, RateLimitPolicy, RateLimitStore };
