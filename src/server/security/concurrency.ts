// ─── Neon Arcade · Concurrency gate for expensive operations ──────────────────
// Bounds how many expensive operations (e.g. checkout transactions) may run at
// once inside one Node process. This complements — never replaces — the
// distributed Redis rate limiter; together they protect both total request
// volume and per-instance DB/CPU/connection capacity.

import { getMaxConcurrentCheckouts } from '@/lib/security/config';

export class ConcurrencyGate {
  private active = 0;

  constructor(readonly maxConcurrent: number) {
    if (!Number.isInteger(maxConcurrent) || maxConcurrent < 1) {
      throw new Error('maxConcurrent must be a positive integer');
    }
  }

  get activeCount(): number {
    return this.active;
  }

  /** Non-blocking acquire. Returns a single-use release function, or null when busy. */
  tryAcquire(): (() => void) | null {
    if (this.active >= this.maxConcurrent) return null;
    this.active += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.active = Math.max(0, this.active - 1);
    };
  }

  /** Run `fn` if capacity is available; otherwise fail fast with reason "busy". */
  async run<T>(
    fn: () => Promise<T>,
  ): Promise<{ ok: true; value: T } | { ok: false; reason: 'busy' }> {
    const release = this.tryAcquire();
    if (!release) return { ok: false, reason: 'busy' };
    try {
      return { ok: true, value: await fn() };
    } finally {
      release();
    }
  }
}

type GlobalWithGates = typeof globalThis & {
  __neonArcadeCheckoutGate?: ConcurrencyGate;
};

export function getCheckoutGate(): ConcurrencyGate {
  const globalStore = globalThis as GlobalWithGates;
  if (!globalStore.__neonArcadeCheckoutGate) {
    globalStore.__neonArcadeCheckoutGate = new ConcurrencyGate(getMaxConcurrentCheckouts());
  }
  return globalStore.__neonArcadeCheckoutGate;
}
