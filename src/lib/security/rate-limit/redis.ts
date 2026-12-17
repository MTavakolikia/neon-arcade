// ─── Neon Arcade · Redis-backed rate-limit store ──────────────────────────────
// Uses atomic Lua scripts so multi-key limits are consistent across instances.
// Fails fast when Redis is unreachable (no offline queue) so callers can apply
// their failure policy instead of hanging requests.

import Redis from 'ioredis';
import { securityLog } from '../logging/security-logger';
import type { RateLimitStore, WindowResult } from './types';

const WINDOW_SCRIPT = `
local limit = tonumber(ARGV[1])
local window = tonumber(ARGV[2])
local denied = 0
local minRemaining = limit
local maxTtl = 0

for i = 1, #KEYS do
  local count = redis.call('INCR', KEYS[i])
  if count == 1 then
    redis.call('PEXPIRE', KEYS[i], window)
  end
  local ttl = redis.call('PTTL', KEYS[i])
  if ttl < 0 then
    redis.call('PEXPIRE', KEYS[i], window)
    ttl = window
  end
  if count > limit then
    denied = 1
  end
  local remaining = limit - count
  if remaining < minRemaining then
    minRemaining = remaining
  end
  if ttl > maxTtl then
    maxTtl = ttl
  end
end

return { denied, minRemaining, maxTtl }
`;

const INCR_TTL_SCRIPT = `
local count = redis.call('INCR', KEYS[1])
if count == 1 then
  redis.call('PEXPIRE', KEYS[1], ARGV[1])
end
return count
`;

export class RedisRateLimitStore implements RateLimitStore {
  readonly kind = 'redis' as const;

  constructor(private readonly client: Redis) {}

  async incrementWindow(
    keys: readonly string[],
    limit: number,
    windowMs: number,
  ): Promise<WindowResult> {
    if (keys.length === 0) {
      return { denied: false, remaining: limit, retryAfterMs: windowMs, resetAtMs: Date.now() + windowMs };
    }

    const raw = (await this.client.eval(
      WINDOW_SCRIPT,
      keys.length,
      ...keys,
      String(limit),
      String(windowMs),
    )) as [number, number, number];

    const denied = Number(raw[0]) === 1;
    const remaining = Math.max(0, Number(raw[1]));
    const retryAfterMs = Math.max(0, Number(raw[2]));

    return { denied, remaining, retryAfterMs, resetAtMs: Date.now() + retryAfterMs };
  }

  async incrWithTtl(key: string, ttlMs: number): Promise<number> {
    const count = await this.client.eval(INCR_TTL_SCRIPT, 1, key, String(ttlMs));
    return Number(count);
  }

  async getNumber(key: string): Promise<number | null> {
    const value = await this.client.get(key);
    if (value === null) return null;
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }

  async getTtlMs(key: string): Promise<number> {
    const ttl = await this.client.pttl(key);
    return ttl > 0 ? ttl : 0;
  }

  async setNumber(key: string, value: number, ttlMs: number): Promise<void> {
    await this.client.set(key, String(value), 'PX', ttlMs);
  }

  async del(key: string): Promise<void> {
    await this.client.del(key);
  }

  async ping(): Promise<boolean> {
    const pong = await this.client.ping();
    return pong === 'PONG';
  }
}

let singleton: Redis | null = null;
let lastErrorLog = 0;

export function getRedisClient(url: string): Redis {
  if (singleton) return singleton;

  const client = new Redis(url, {
    enableOfflineQueue: false,
    maxRetriesPerRequest: 1,
    connectTimeout: 2000,
    commandTimeout: 1500,
    retryStrategy: (times) => Math.min(times * 1000, 10_000),
  });

  // ioredis emits 'error' events on connection failures; without a listener
  // Node treats them as unhandled and crashes the process.
  client.on('error', (error) => {
    const now = Date.now();
    if (now - lastErrorLog < 10_000) return;
    lastErrorLog = now;
    securityLog('error', 'rate_limit.redis_connection_error', { error: String(error) });
  });

  singleton = client;
  return client;
}

export function resetRedisClientForTests(): void {
  if (singleton) {
    singleton.disconnect();
    singleton = null;
  }
}
