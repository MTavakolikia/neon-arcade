// ─── Neon Arcade · Explicit CORS policy ───────────────────────────────────────
// Same-origin requests never need CORS headers. Cross-origin access is opt-in
// through ALLOWED_ORIGINS; wildcards are never emitted and credentials are not
// exposed cross-origin.

import { getAllowedOrigins } from './config';

export function isOriginAllowed(origin: string | null | undefined, requestOrigin?: string): boolean {
  if (!origin) return false;
  if (requestOrigin && origin === requestOrigin) return true;
  return getAllowedOrigins().includes(origin);
}

export function getCorsHeaders(origin: string | null, requestOrigin: string): Record<string, string> {
  if (!origin || origin === requestOrigin || !isOriginAllowed(origin, requestOrigin)) {
    return { Vary: 'Origin' };
  }

  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Max-Age': '600',
    Vary: 'Origin',
  };
}
