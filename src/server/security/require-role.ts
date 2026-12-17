// ─── Neon Arcade · Server-side role guard ─────────────────────────────────────

import { atLeast, type Role } from '@/lib/constants';
import { fail } from '@/lib/action-result';
import { requireAuth, type AuthGuardResult } from './require-auth';

export function hasRole(user: { role: Role } | null | undefined, minimum: Role): boolean {
  if (!user) return false;
  return atLeast(user.role, minimum);
}

export async function requireRole(
  minimum: Role,
  message = 'You do not have permission to perform this action.',
): Promise<AuthGuardResult> {
  const auth = await requireAuth();
  if (!auth.ok) return auth;
  if (!hasRole(auth.user, minimum)) {
    return { ok: false, result: fail(message) };
  }
  return auth;
}
