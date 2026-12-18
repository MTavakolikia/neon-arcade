import { NextResponse, type NextRequest } from 'next/server';
import NextAuth from 'next-auth';
import { randomBytes, randomUUID } from 'node:crypto';
import { authConfig, isStaffPath } from '@/auth.config';
import { buildCsp, buildSecurityHeaders } from '@/lib/security/headers';
import { getCorsHeaders } from '@/lib/security/cors';
import { isTrustedStateChangingRequest } from '@/lib/security/csrf';
import { extractClientIp } from '@/lib/security/ip-address';
import {
  getMaxBodyBytes,
  getTrustedProxyHops,
  isProduction,
  isRequestTargetTooLong,
} from '@/lib/security/config';
import {
  RATE_LIMIT_POLICIES,
  getRateLimiter,
  type RateLimitPolicyName,
} from '@/lib/security/rate-limit';
import {
  rateLimitHeaders,
  rateLimitedResponse,
} from '@/lib/security/rate-limit/middleware';
import { securityLog } from '@/lib/security/logging/security-logger';

const { auth } = NextAuth(authConfig);

const STATE_CHANGING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const REQUEST_ID_PATTERN = /^[A-Za-z0-9_-]{8,64}$/;

function jsonError(
  status: number,
  code: string,
  message: string,
  headers: Record<string, string>,
): NextResponse {
  return NextResponse.json({ error: { code, message } }, { status, headers });
}

function selectPolicy(request: NextRequest): {
  name: RateLimitPolicyName;
  key: string;
} {
  const { pathname } = request.nextUrl;
  const method = request.method.toUpperCase();

  if (pathname === '/api/auth/callback/credentials' && method === 'POST') {
    return { name: 'authLogin', key: 'authLogin' };
  }
  if (pathname === '/api/health' && method === 'GET') {
    return { name: 'health', key: 'health' };
  }
  if (pathname === '/api/auth' || pathname.startsWith('/api/auth/')) {
    return { name: 'authApi', key: 'authApi' };
  }
  if (pathname.startsWith('/api/')) {
    return { name: 'generalApi', key: 'generalApi' };
  }
  if (STATE_CHANGING_METHODS.has(method) && request.headers.get('next-action')) {
    return { name: 'serverAction', key: 'serverAction' };
  }
  return { name: 'generalPage', key: 'generalPage' };
}

export default auth((request) => {
  const { pathname } = request.nextUrl;
  const method = request.method.toUpperCase();
  const production = isProduction();
  const isDev = !production;

  // ── Request identity + CSP nonce ────────────────────────────────────────────
  const incomingRequestId = request.headers.get('x-request-id');
  const requestId =
    incomingRequestId && REQUEST_ID_PATTERN.test(incomingRequestId)
      ? incomingRequestId
      : randomUUID();
  const nonce = randomBytes(16).toString('base64');
  const csp = buildCsp(nonce, { isDev });

  const baseHeaders: Record<string, string> = {
    ...buildSecurityHeaders({ isProduction: production }),
    'Content-Security-Policy': csp,
    'X-Request-Id': requestId,
    ...getCorsHeaders(request.headers.get('origin'), request.nextUrl.origin),
  };

  // ── Method hardening ────────────────────────────────────────────────────────
  if (method === 'TRACE' || method === 'CONNECT') {
    return jsonError(405, 'METHOD_NOT_ALLOWED', 'Method not allowed.', baseHeaders);
  }

  // ── Request-target length guard (prevents oversized URL / query parsing) ────
  if (isRequestTargetTooLong(`${pathname}${request.nextUrl.search}`)) {
    securityLog('warn', 'request.url_too_long', {
      path: pathname.slice(0, 120),
      method,
      requestId,
    });
    return jsonError(414, 'URI_TOO_LONG', 'Request URL is too long.', baseHeaders);
  }

  // ── Client IP + rate limiting ───────────────────────────────────────────────
  const ip = extractClientIp(request.headers, getTrustedProxyHops());
  const policySelection = selectPolicy(request);
  const decision = getRateLimiter()
    .check(RATE_LIMIT_POLICIES[policySelection.name], { ip })
    .catch((error: unknown) => {
      // The limiter itself is designed to fail closed/safe; this is a last
      // resort if an unexpected bug escapes it.
      securityLog('error', 'rate_limit.internal_error', {
        policy: policySelection.key,
        error: error instanceof Error ? error.message : 'unknown',
      });
      return null;
    });

  return decision.then((rateDecision) => {
    if (!rateDecision) {
      return jsonError(
        503,
        'SERVICE_UNAVAILABLE',
        'The service is temporarily unavailable. Please try again shortly.',
        baseHeaders,
      );
    }

    const limitHeaders = rateLimitHeaders(rateDecision);
    const responseHeaders = { ...baseHeaders, ...limitHeaders };

    if (!rateDecision.allowed) {
      securityLog('warn', 'rate_limit.exceeded', {
        policy: rateDecision.policy,
        reason: rateDecision.reason,
        ip,
        path: pathname,
        method,
        requestId,
      });
      return rateLimitedResponse(request, rateDecision, {
        requestId,
        nonce,
        isDev,
        isProduction: production,
      });
    }

    // ── CORS preflight ────────────────────────────────────────────────────────
    if (method === 'OPTIONS') {
      return new NextResponse(null, { status: 204, headers: responseHeaders });
    }

    // ── Request body size guard (defense in depth; Next also enforces limits) ─
    if (STATE_CHANGING_METHODS.has(method)) {
      const rawLength = request.headers.get('content-length');
      const contentLength = rawLength ? Number(rawLength) : NaN;
      if (Number.isFinite(contentLength) && contentLength > getMaxBodyBytes()) {
        securityLog('warn', 'request.body_too_large', {
          ip,
          path: pathname,
          method,
          requestId,
        });
        return jsonError(413, 'PAYLOAD_TOO_LARGE', 'Request body is too large.', responseHeaders);
      }

      // ── CSRF / same-origin check ────────────────────────────────────────────
      if (!isTrustedStateChangingRequest(request)) {
        securityLog('warn', 'csrf.origin_rejected', {
          ip,
          path: pathname,
          method,
          requestId,
        });
        return jsonError(403, 'FORBIDDEN', 'Cross-origin request rejected.', responseHeaders);
      }
    }

    // ── Staff route gate (defense in depth; pages/actions re-verify) ──────────
    const signedIn = Boolean(request.auth?.user);
    if (isStaffPath(pathname) && !signedIn) {
      const url = new URL('/login', request.nextUrl.origin);
      url.searchParams.set('callbackUrl', pathname);
      const redirect = NextResponse.redirect(url);
      for (const [key, value] of Object.entries(responseHeaders)) {
        redirect.headers.set(key, value);
      }
      return redirect;
    }

    // Forward the request id, nonce and CSP to the app so Server Components
    // attach the nonce to framework scripts and actions can log the request id.
    const requestHeaders = new Headers(request.headers);
    requestHeaders.set('x-request-id', requestId);
    requestHeaders.set('x-nonce', nonce);
    requestHeaders.set('Content-Security-Policy', csp);

    const response = NextResponse.next({ request: { headers: requestHeaders } });
    for (const [key, value] of Object.entries(responseHeaders)) {
      response.headers.set(key, value);
    }
    return response;
  });
});

export const config = {
  matcher: [
    // Everything except Next internals and static assets. API routes and
    // Server Actions are deliberately included.
    '/((?!_next/static|_next/image|favicon.ico|.*\\.(?:svg|png|jpg|jpeg|gif|webp|ico|woff2?)$).*)',
  ],
};
