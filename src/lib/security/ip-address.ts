// ─── Neon Arcade · Client IP extraction ───────────────────────────────────────
// X-Forwarded-For is attacker-controlled on the left. We only trust the
// right-most entries added by our configured reverse proxies and validate every
// candidate with node:net before using it as a rate-limit identifier.

import { isIP } from 'node:net';

export type HeaderLike = { get(name: string): string | null };

/** Validate and canonicalise an IPv4/IPv6 address, or return null. */
export function normalizeIp(raw: string | null | undefined): string | null {
  if (!raw) return null;
  let value = raw.trim();
  if (!value) return null;

  // [2001:db8::1]:443 -> 2001:db8::1
  if (value.startsWith('[')) {
    const end = value.indexOf(']');
    if (end === -1) return null;
    value = value.slice(1, end);
  }

  // Strip a trailing :port from IPv4 (IPv6 contains colons itself).
  if (isIP(value) === 0) {
    const v4WithPort = /^(\d{1,3}(?:\.\d{1,3}){3}):\d{1,5}$/.exec(value);
    if (v4WithPort) value = v4WithPort[1];
  }

  // Strip IPv6 zone identifier (%eth0).
  const zone = value.indexOf('%');
  if (zone !== -1) value = value.slice(0, zone);

  const version = isIP(value);
  if (version === 4) return value;
  if (version === 6) {
    const lower = value.toLowerCase();
    // IPv4-mapped IPv6 (::ffff:192.0.2.1) -> IPv4
    if (lower.startsWith('::ffff:')) {
      const mapped = lower.slice(7);
      if (isIP(mapped) === 4) return mapped;
    }
    return lower;
  }
  return null;
}

/**
 * Extract the client IP from trusted proxy headers.
 *
 * `trustedProxyHops` is the number of proxies you control that append to
 * X-Forwarded-For. The client is the entry `hops` positions from the right;
 * anything further left is untrusted and ignored. With 0 hops, proxy headers
 * are not trusted at all and `'unknown'` is returned.
 */
export function extractClientIp(headers: HeaderLike, trustedProxyHops: number): string {
  if (trustedProxyHops <= 0) return 'unknown';

  const forwarded = headers.get('x-forwarded-for');
  if (forwarded) {
    const chain = forwarded
      .split(',')
      .map((entry) => entry.trim())
      .filter(Boolean);
    if (chain.length > 0) {
      const index = Math.max(0, chain.length - trustedProxyHops);
      const candidate = normalizeIp(chain[index]);
      if (candidate) return candidate;
    }
  }

  // Only consult X-Real-IP when a trusted proxy is configured.
  const realIp = normalizeIp(headers.get('x-real-ip'));
  if (realIp) return realIp;

  return 'unknown';
}
