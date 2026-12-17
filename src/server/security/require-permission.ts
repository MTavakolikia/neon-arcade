// ─── Neon Arcade · Server-side permission guard ───────────────────────────────

import { CAN } from '@/lib/constants';
import { fail } from '@/lib/action-result';
import { requireAuth, type AuthGuardResult } from './require-auth';

export async function requirePermission(
  permission: keyof typeof CAN,
  message = 'You do not have permission to perform this action.',
): Promise<AuthGuardResult> {
  const auth = await requireAuth();
  if (!auth.ok) return auth;
  if (!CAN[permission](auth.user.role)) {
    return { ok: false, result: fail(message) };
  }
  return auth;
}
