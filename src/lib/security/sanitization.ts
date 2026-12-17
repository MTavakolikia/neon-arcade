// ─── Neon Arcade · Input sanitisation helpers ─────────────────────────────────

import { sanitizeReturnTo } from '@/lib/redirects';

export { sanitizeReturnTo };

/** Remove ASCII control characters and collapse excessive whitespace. */
export function stripControlChars(value: string): string {
  // eslint-disable-next-line no-control-regex
  return value.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
}

export function truncate(value: string, max: number): string {
  return value.length > max ? value.slice(0, max) : value;
}

const CSS_FORBIDDEN = /url\s*\(|expression\s*\(|javascript:|@import|behavior\s*:|-moz-binding|<\/?style/i;
const CSS_ALLOWED = /^[a-zA-Z0-9#(),.%\s\-+*/]+$/;

/**
 * Validate an admin-supplied CSS background value (used for card themes).
 * Allows gradients/colours but blocks URL loading and script vectors.
 */
export function isSafeCssBackground(value: string): boolean {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (trimmed.length < 8 || trimmed.length > 300) return false;
  if (CSS_FORBIDDEN.test(trimmed)) return false;
  return CSS_ALLOWED.test(trimmed);
}

const GLOW_ALLOWED = /^[a-zA-Z0-9#(),.%\s\-]+$/;

/** Validate an admin-supplied glow colour (rgba(...), hex, etc.). */
export function isSafeCssColor(value: string): boolean {
  const trimmed = value.trim();
  if (trimmed.length > 80) return false;
  if (CSS_FORBIDDEN.test(trimmed)) return false;
  return GLOW_ALLOWED.test(trimmed);
}
