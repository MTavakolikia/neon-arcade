// ─── Neon Arcade · SSRF protection helpers ────────────────────────────────────
// No current route fetches user-supplied URLs, but these helpers are provided
// for any future outbound integration (webhooks, URL previews, imports).
// They block non-HTTPS schemes, credentials in URLs, loopback/private/link-local
// ranges, cloud metadata endpoints, and DNS names that resolve to such ranges.

import { isIP } from 'node:net';
import { lookup } from 'node:dns/promises';

const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'localhost.localdomain',
  'metadata',
  'metadata.google.internal',
  'instance-data',
]);

function ipv4ToInt(ip: string): number | null {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return ((parts[0] << 24) >>> 0) + (parts[1] << 16) + (parts[2] << 8) + parts[3];
}

function isBlockedIpv4(ip: string): boolean {
  const value = ipv4ToInt(ip);
  if (value === null) return true;
  const inRange = (base: string, bits: number): boolean => {
    const baseInt = ipv4ToInt(base);
    if (baseInt === null) return false;
    const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
    return (value & mask) === (baseInt & mask);
  };

  return (
    inRange('0.0.0.0', 8) ||
    inRange('10.0.0.0', 8) ||
    inRange('100.64.0.0', 10) ||
    inRange('127.0.0.0', 8) ||
    inRange('169.254.0.0', 16) ||
    inRange('172.16.0.0', 12) ||
    inRange('192.0.0.0', 24) ||
    inRange('192.0.2.0', 24) ||
    inRange('192.168.0.0', 16) ||
    inRange('198.18.0.0', 15) ||
    inRange('198.51.100.0', 24) ||
    inRange('203.0.113.0', 24) ||
    inRange('224.0.0.0', 4) ||
    inRange('240.0.0.0', 4)
  );
}

function isBlockedIpv6(ip: string): boolean {
  const lower = ip.toLowerCase();
  if (lower === '::' || lower === '::1') return true;
  // IPv4-mapped IPv6 (::ffff:192.0.2.1) — delegate to IPv4 checks.
  if (lower.startsWith('::ffff:')) {
    const mapped = lower.slice(7);
    if (isIP(mapped) === 4) return isBlockedIpv4(mapped);
  }
  // Unique local (fc00::/7), link-local (fe80::/10), multicast (ff00::/8).
  if (/^f[cd][0-9a-f]{2}:/.test(lower)) return true;
  if (/^fe[89ab][0-9a-f]:/.test(lower)) return true;
  if (/^ff[0-9a-f]{2}:/.test(lower)) return true;
  return false;
}

export function isBlockedIp(ip: string): boolean {
  const version = isIP(ip);
  if (version === 4) return isBlockedIpv4(ip);
  if (version === 6) return isBlockedIpv6(ip);
  return true;
}

/**
 * Validate a URL before making a server-side request. Performs DNS resolution
 * and rejects any private/reserved address. Callers should connect to the
 * returned resolved address (or re-validate after resolution) to avoid DNS
 * rebinding.
 */
export async function assertSafeOutboundUrl(
  raw: string,
  options: { allowHttp?: boolean } = {},
): Promise<{ url: URL; addresses: string[] }> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error('Invalid URL');
  }

  const allowedProtocols = options.allowHttp ? new Set(['https:', 'http:']) : new Set(['https:']);
  if (!allowedProtocols.has(url.protocol)) throw new Error('URL protocol is not allowed');
  if (url.username || url.password) throw new Error('URL credentials are not allowed');

  const hostname = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!hostname) throw new Error('URL host is missing');
  if (BLOCKED_HOSTNAMES.has(hostname) || hostname.endsWith('.localhost')) {
    throw new Error('URL host is not allowed');
  }

  if (isIP(hostname)) {
    if (isBlockedIp(hostname)) throw new Error('URL resolves to a private address');
    return { url, addresses: [hostname] };
  }

  const resolved = await lookup(hostname, { all: true, verbatim: true });
  if (resolved.length === 0) throw new Error('URL host did not resolve');
  for (const entry of resolved) {
    if (isBlockedIp(entry.address)) throw new Error('URL resolves to a private address');
  }

  return { url, addresses: resolved.map((entry) => entry.address) };
}
