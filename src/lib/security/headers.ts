// ─── Neon Arcade · HTTP security headers & CSP ────────────────────────────────

export type HeaderMap = Record<string, string>;

/** Headers that are safe to send on every response (static config + proxy). */
export function buildSecurityHeaders(options: { isProduction?: boolean } = {}): HeaderMap {
  const headers: HeaderMap = {
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    'Permissions-Policy':
      'camera=(), microphone=(), geolocation=(), payment=(), usb=(), magnetometer=(), gyroscope=(), accelerometer=()',
    'Cross-Origin-Opener-Policy': 'same-origin',
    'Cross-Origin-Resource-Policy': 'same-origin',
    'X-DNS-Prefetch-Control': 'off',
    'X-Permitted-Cross-Domain-Policies': 'none',
    // Legacy XSS auditors can introduce vulnerabilities; modern browsers ignore it.
    'X-XSS-Protection': '0',
  };

  if (options.isProduction) {
    headers['Strict-Transport-Security'] = 'max-age=63072000; includeSubDomains; preload';
  }

  return headers;
}

/**
 * Build a Content-Security-Policy.
 *
 * Scripts use a per-request nonce + 'strict-dynamic'; styles keep
 * 'unsafe-inline' because the arcade relies heavily on inline style attributes
 * for game visuals (a nonce would cause browsers to ignore 'unsafe-inline' for
 * style attributes and break the UI).
 */
export function buildCsp(nonce: string | null, options: { isDev?: boolean } = {}): string {
  const isDev = options.isDev ?? false;
  const scriptSource = nonce
    ? `'self' 'nonce-${nonce}' 'strict-dynamic'${isDev ? " 'unsafe-eval'" : ''}`
    : `'self'${isDev ? " 'unsafe-eval'" : ''}`;

  const directives = [
    "default-src 'self'",
    `script-src ${scriptSource}`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' blob: data:",
    "font-src 'self'",
    `connect-src 'self'${isDev ? ' ws: wss:' : ''}`,
    "media-src 'self' blob:",
    "worker-src 'self' blob:",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
    "manifest-src 'self'",
  ];

  if (!isDev) directives.push('upgrade-insecure-requests');

  return directives.join('; ');
}
