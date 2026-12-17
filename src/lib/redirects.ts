// ─── Neon Arcade · Redirect helpers ────────────────────────────────────────────
// Only ever redirect to a path on this site. Guards against open-redirect via
// ?returnTo=https://evil.example, protocol-relative //evil.example, backslashes
// and encoded variants (%2f%2fevil.example).

const SAFE = /^\/(?!\/)[A-Za-z0-9._~\-/?=&%+#]*$/;

export function sanitizeReturnTo(value: string | null | undefined, fallback = '/'): string {
  if (!value) return fallback;
  const trimmed = value.trim();
  if (trimmed.length > 512) return fallback;
  if (!SAFE.test(trimmed)) return fallback;
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f\\]/.test(trimmed)) return fallback;

  let decoded: string;
  try {
    decoded = decodeURIComponent(trimmed);
  } catch {
    return fallback;
  }

  if (decoded.startsWith('//') || decoded.includes('\\')) return fallback;
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(decoded)) return fallback;
  if (/^[a-z][a-z0-9+.-]*:/i.test(decoded)) return fallback;

  return trimmed;
}
