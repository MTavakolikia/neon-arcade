// ─── Neon Arcade · CSRF / same-origin enforcement ─────────────────────────────
// Next.js validates the Origin of Server Actions, and Auth.js has its own CSRF
// token for its API. This module adds an explicit layer in the proxy for all
// browser-initiated state-changing requests.

import type { NextRequest } from 'next/server';
import { getAllowedOrigins } from './config';

const STATE_CHANGING = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

function originOf(value: string | null): string | null {
  if (!value) return null;
  try {
    return new URL(value).origin;
  } catch {
    return null;
  }
}

export function isTrustedOrigin(
  origin: string | null,
  host: string | null,
  requestOrigin: string,
): boolean {
  if (!origin) return false;
  if (origin === requestOrigin) return true;
  if (getAllowedOrigins().includes(origin)) return true;
  if (host) {
    try {
      if (new URL(origin).host === host) return true;
    } catch {
      return false;
    }
  }
  return false;
}

/**
 * Returns true when a state-changing browser request is same-origin/allow-listed.
 * Non-browser clients without Origin/Referer/Sec-Fetch-Site are still subject
 * to Next.js's own Server Action origin check.
 */
export function isTrustedStateChangingRequest(request: NextRequest): boolean {
  if (!STATE_CHANGING.has(request.method.toUpperCase())) return true;

  const requestOrigin = request.nextUrl.origin;
  const host = request.headers.get('x-forwarded-host') ?? request.headers.get('host');
  const origin = request.headers.get('origin');

  if (origin) return isTrustedOrigin(origin, host, requestOrigin);

  const refererOrigin = originOf(request.headers.get('referer'));
  if (refererOrigin) return isTrustedOrigin(refererOrigin, host, requestOrigin);

  const fetchSite = request.headers.get('sec-fetch-site');
  if (fetchSite && fetchSite !== 'same-origin' && fetchSite !== 'same-site' && fetchSite !== 'none') {
    return false;
  }

  return true;
}
