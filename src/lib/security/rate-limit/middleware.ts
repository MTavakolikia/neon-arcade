// ─── Neon Arcade · Rate-limit HTTP response helpers ───────────────────────────

import { NextResponse, type NextRequest } from 'next/server';
import { buildCsp, buildSecurityHeaders } from '../headers';
import type { RateLimitDecision } from './types';

export function rateLimitHeaders(decision: RateLimitDecision): Record<string, string> {
  const resetSeconds = Math.max(1, Math.ceil((decision.resetAtMs - Date.now()) / 1000));
  const headers: Record<string, string> = {
    'RateLimit-Limit': String(decision.limit),
    'RateLimit-Remaining': String(Math.max(0, decision.remaining)),
    'RateLimit-Reset': String(resetSeconds),
    'RateLimit-Policy': `${decision.limit};w=${Math.ceil(decision.windowMs / 1000)}`,
  };
  if (!decision.allowed) headers['Retry-After'] = String(Math.max(1, decision.retryAfterSec));
  return headers;
}

export function rateLimitedResponse(
  _request: NextRequest,
  decision: RateLimitDecision,
  options: { requestId?: string; nonce?: string | null; isDev?: boolean; isProduction?: boolean } = {},
): NextResponse {
  const body = {
    error: {
      code: decision.reason === 'redis_unavailable' ? 'SERVICE_UNAVAILABLE' : 'RATE_LIMITED',
      message:
        decision.reason === 'redis_unavailable'
          ? 'The service is temporarily unable to process this request. Please try again shortly.'
          : 'Too many requests. Please try again later.',
    },
  };

  const response = NextResponse.json(body, {
    status: decision.reason === 'redis_unavailable' ? 503 : 429,
    headers: {
      ...buildSecurityHeaders({ isProduction: options.isProduction }),
      ...(options.nonce ? { 'Content-Security-Policy': buildCsp(options.nonce, { isDev: options.isDev }) } : {}),
      ...rateLimitHeaders(decision),
      'Cache-Control': 'no-store',
      ...(options.requestId ? { 'X-Request-Id': options.requestId } : {}),
    },
  });

  return response;
}
