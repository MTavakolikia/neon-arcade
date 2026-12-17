// ─── Neon Arcade · In-memory rate-limit store ─────────────────────────────────
// Used for local development/tests and as a conservative fallback when Redis is
// unavailable. It is NOT used as the primary production store.

import type { RateLimitStore, WindowResult } from './types';

type WindowEntry = { count: number; expiresAt: number };
type ValueEntry = { value: number; expiresAt: number };

export class MemoryRateLimitStore implements RateLimitStore {
  readonly kind = 'memory' as const;
  private readonly windows = new Map<string, WindowEntry>();
  private readonly values = new Map<string, ValueEntry>();
  private readonly maxKeys: number;

  constructor(maxKeys = 50_000) {
    this.maxKeys = maxKeys;
  }

  private prune(now: number): void {
    if (this.windows.size + this.values.size <= this.maxKeys) return;

    for (const [key, entry] of this.windows) {
      if (entry.expiresAt <= now) this.windows.delete(key);
    }
    for (const [key, entry] of this.values) {
      if (entry.expiresAt <= now) this.values.delete(key);
    }

    // Hard cap: evict the oldest entries to bound memory usage.
    while (this.windows.size + this.values.size > this.maxKeys) {
      const firstWindow = this.windows.keys().next();
      if (!firstWindow.done) {
        this.windows.delete(firstWindow.value);
        continue;
      }
      const firstValue = this.values.keys().next();
      if (!firstValue.done) {
        this.values.delete(firstValue.value);
        continue;
      }
      break;
    }
  }

  async incrementWindow(
    keys: readonly string[],
    limit: number,
    windowMs: number,
  ): Promise<WindowResult> {
    const now = Date.now();
    this.prune(now);

    let denied = false;
    let minRemaining = limit;
    let maxTtl = 0;

    for (const key of keys) {
      let entry = this.windows.get(key);
      if (!entry || entry.expiresAt <= now) {
        entry = { count: 0, expiresAt: now + windowMs };
        this.windows.set(key, entry);
      }
      entry.count += 1;
      if (entry.count > limit) denied = true;
      minRemaining = Math.min(minRemaining, limit - entry.count);
      maxTtl = Math.max(maxTtl, entry.expiresAt - now);
    }

    return {
      denied,
      remaining: Math.max(0, minRemaining),
      retryAfterMs: maxTtl,
      resetAtMs: now + maxTtl,
    };
  }

  async incrWithTtl(key: string, ttlMs: number): Promise<number> {
    const now = Date.now();
    this.prune(now);
    const existing = this.values.get(key);
    const entry = existing && existing.expiresAt > now
      ? existing
      : { value: 0, expiresAt: now + ttlMs };
    entry.value += 1;
    this.values.set(key, entry);
    return entry.value;
  }

  async getNumber(key: string): Promise<number | null> {
    const entry = this.values.get(key);
    if (!entry) return null;
    if (entry.expiresAt <= Date.now()) {
      this.values.delete(key);
      return null;
    }
    return entry.value;
  }

  async getTtlMs(key: string): Promise<number> {
    const entry = this.values.get(key);
    if (!entry) return 0;
    const ttl = entry.expiresAt - Date.now();
    if (ttl <= 0) {
      this.values.delete(key);
      return 0;
    }
    return ttl;
  }

  async setNumber(key: string, value: number, ttlMs: number): Promise<void> {
    this.prune(Date.now());
    this.values.set(key, { value, expiresAt: Date.now() + ttlMs });
  }

  async del(key: string): Promise<void> {
    this.values.delete(key);
    this.windows.delete(key);
  }

  async ping(): Promise<boolean> {
    return true;
  }
}
