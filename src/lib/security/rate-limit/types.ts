// ─── Neon Arcade · Rate limiting types ────────────────────────────────────────

export type RateLimitFailureMode = 'closed' | 'memory';

export type RateLimitDimension = 'ip' | 'user' | 'email' | 'session' | 'apiKey' | 'global';

export interface RateLimitPolicy {
  readonly name: string;
  readonly limit: number;
  readonly windowMs: number;
  readonly dimensions: readonly RateLimitDimension[];
  readonly failureMode: RateLimitFailureMode;
  readonly description: string;
}

export interface RateLimitContext {
  ip?: string;
  userId?: string;
  email?: string;
  sessionKey?: string;
  apiKey?: string;
}

export interface WindowResult {
  denied: boolean;
  remaining: number;
  retryAfterMs: number;
  resetAtMs: number;
}

export interface RateLimitDecision {
  allowed: boolean;
  policy: string;
  limit: number;
  windowMs: number;
  remaining: number;
  resetAtMs: number;
  retryAfterSec: number;
  degraded: boolean;
  reason?: 'exceeded' | 'redis_unavailable';
}

export interface RateLimitStore {
  readonly kind: 'redis' | 'memory';
  incrementWindow(keys: readonly string[], limit: number, windowMs: number): Promise<WindowResult>;
  incrWithTtl(key: string, ttlMs: number): Promise<number>;
  getNumber(key: string): Promise<number | null>;
  getTtlMs(key: string): Promise<number>;
  setNumber(key: string, value: number, ttlMs: number): Promise<void>;
  del(key: string): Promise<void>;
  ping(): Promise<boolean>;
}
