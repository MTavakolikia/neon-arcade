import test from 'node:test';
import assert from 'node:assert/strict';
import {
  RateLimiter,
  buildRateLimitKeys,
  hashIdentifier,
} from '../../src/lib/security/rate-limit';
import { MemoryRateLimitStore } from '../../src/lib/security/rate-limit/memory';
import { rateLimitHeaders, rateLimitedResponse } from '../../src/lib/security/rate-limit/middleware';
import type {
  RateLimitPolicy,
  RateLimitStore,
  WindowResult,
} from '../../src/lib/security/rate-limit/types';
import { NextRequest } from 'next/server';

const testPolicy: RateLimitPolicy = {
  name: 'testPolicy',
  limit: 3,
  windowMs: 60_000,
  dimensions: ['ip', 'email'],
  failureMode: 'closed',
  description: 'test',
};

const fallbackPolicy: RateLimitPolicy = {
  ...testPolicy,
  name: 'fallbackPolicy',
  failureMode: 'memory',
};

const noopLogger = () => undefined;

test('rate limiter allows up to the limit then denies with retryAfter', async () => {
  const limiter = new RateLimiter({ logger: noopLogger });
  const ctx = { ip: '203.0.113.1', email: 'a@example.com' };

  for (let i = 0; i < 3; i += 1) {
    const decision = await limiter.check(testPolicy, ctx);
    assert.equal(decision.allowed, true, `attempt ${i + 1} should pass`);
  }

  const denied = await limiter.check(testPolicy, ctx);
  assert.equal(denied.allowed, false);
  assert.equal(denied.reason, 'exceeded');
  assert.equal(denied.remaining, 0);
  assert.ok(denied.retryAfterSec >= 1);
});

test('multi-dimensional limits apply per IP and per account independently', async () => {
  const limiter = new RateLimiter({ logger: noopLogger });
  const ip = '203.0.113.1';

  for (let i = 0; i < 3; i += 1) {
    assert.equal((await limiter.check(testPolicy, { ip, email: 'a@example.com' })).allowed, true);
  }
  // Same IP, different email still hits the IP dimension limit.
  assert.equal((await limiter.check(testPolicy, { ip, email: 'b@example.com' })).allowed, false);

  // Different IP, same email hits the email dimension limit.
  assert.equal(
    (await limiter.check(testPolicy, { ip: '203.0.113.2', email: 'a@example.com' })).allowed,
    false,
  );
});

test('rate-limit keys are hashed and never contain raw identifiers', () => {
  const keys = buildRateLimitKeys('authLogin', testPolicy, {
    ip: '203.0.113.1',
    email: 'Secret@Example.com',
  });
  assert.equal(keys.length, 2);
  for (const key of keys) {
    assert.ok(!key.includes('203.0.113.1'));
    assert.ok(!key.toLowerCase().includes('secret@example.com'));
    assert.ok(key.startsWith('rl:authLogin:'));
  }
  assert.equal(hashIdentifier('x').length, 32);
});

class FailingStore implements RateLimitStore {
  readonly kind = 'redis' as const;
  async incrementWindow(): Promise<WindowResult> {
    throw new Error('redis down');
  }
  async incrWithTtl(): Promise<number> {
    throw new Error('redis down');
  }
  async getNumber(): Promise<number | null> {
    throw new Error('redis down');
  }
  async getTtlMs(): Promise<number> {
    throw new Error('redis down');
  }
  async setNumber(): Promise<void> {
    throw new Error('redis down');
  }
  async del(): Promise<void> {
    throw new Error('redis down');
  }
  async ping(): Promise<boolean> {
    throw new Error('redis down');
  }
}

test('sensitive policies fail closed when Redis is unavailable', async () => {
  const logs: string[] = [];
  const limiter = new RateLimiter({
    primary: new FailingStore(),
    production: true,
    logger: (_level, event) => logs.push(event),
  });

  const decision = await limiter.check(testPolicy, { ip: '203.0.113.1' });
  assert.equal(decision.allowed, false);
  assert.equal(decision.reason, 'redis_unavailable');
  assert.equal(decision.degraded, true);
  assert.ok(decision.retryAfterSec >= 1);
  assert.ok(logs.includes('rate_limit.redis_unavailable'));
});

test('non-sensitive policies fall back to a conservative in-memory limit', async () => {
  const limiter = new RateLimiter({
    primary: new FailingStore(),
    fallback: new MemoryRateLimitStore(),
    production: true,
    logger: noopLogger,
  });

  // limit 3 -> conservative fallback limit is 1.
  const first = await limiter.check(fallbackPolicy, { ip: '203.0.113.1' });
  assert.equal(first.allowed, true);
  assert.equal(first.degraded, true);
  assert.equal(first.limit, 1);

  const second = await limiter.check(fallbackPolicy, { ip: '203.0.113.1' });
  assert.equal(second.allowed, false);
  assert.equal(second.degraded, true);
});

test('production without a primary store fails closed for sensitive policies', async () => {
  const limiter = new RateLimiter({ production: true, logger: noopLogger });
  const decision = await limiter.check(testPolicy, { ip: '203.0.113.1' });
  assert.equal(decision.allowed, false);
  assert.equal(decision.reason, 'redis_unavailable');
});

test('auth lockout kicks in after repeated failures and clears on success', async () => {
  const limiter = new RateLimiter({ logger: noopLogger });
  const email = 'locked@example.com';

  for (let i = 0; i < 4; i += 1) {
    const result = await limiter.recordAuthFailure(email);
    assert.equal(result.locked, false);
  }
  const fifth = await limiter.recordAuthFailure(email);
  assert.equal(fifth.locked, true);
  assert.ok(fifth.retryAfterSec >= 60);

  const lock = await limiter.checkAuthLockout(email);
  assert.equal(lock.locked, true);
  assert.ok(lock.retryAfterSec >= 1);

  await limiter.clearAuthFailures(email);
  assert.equal((await limiter.checkAuthLockout(email)).locked, false);
});

test('429 responses include Retry-After and rate-limit headers', async () => {
  const decision = {
    allowed: false,
    policy: 'authLogin',
    limit: 5,
    windowMs: 900_000,
    remaining: 0,
    resetAtMs: Date.now() + 60_000,
    retryAfterSec: 60,
    degraded: false,
    reason: 'exceeded' as const,
  };

  const headers = rateLimitHeaders(decision);
  assert.equal(headers['Retry-After'], '60');
  assert.equal(headers['RateLimit-Limit'], '5');
  assert.equal(headers['RateLimit-Remaining'], '0');

  const request = new NextRequest('http://localhost/login', { method: 'POST' });
  const response = rateLimitedResponse(request, decision, { requestId: 'req-123' });
  assert.equal(response.status, 429);
  assert.equal(response.headers.get('Retry-After'), '60');
  assert.equal(response.headers.get('RateLimit-Policy'), '5;w=900');
  assert.equal(response.headers.get('Cache-Control'), 'no-store');
  assert.equal(response.headers.get('X-Request-Id'), 'req-123');
});

test('Redis failure returns 503 for closed policies', async () => {
  const decision = {
    allowed: false,
    policy: 'authLogin',
    limit: 5,
    windowMs: 900_000,
    remaining: 0,
    resetAtMs: Date.now() + 30_000,
    retryAfterSec: 30,
    degraded: true,
    reason: 'redis_unavailable' as const,
  };
  const request = new NextRequest('http://localhost/login', { method: 'POST' });
  const response = rateLimitedResponse(request, decision);
  assert.equal(response.status, 503);
  assert.equal(response.headers.get('Retry-After'), '30');
});
