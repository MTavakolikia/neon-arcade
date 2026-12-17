// ─── Neon Arcade · Server-side authentication guard ───────────────────────────
// Every Server Action / Route Handler that needs an identity goes through here.
// `currentUser()` re-reads the database, so suspended/deleted accounts fail.

import { currentUser } from '@/auth';
import { fail, type ActionResult } from '@/lib/action-result';

export type AuthedUser = NonNullable<Awaited<ReturnType<typeof currentUser>>>;

export type AuthGuardResult =
  | { ok: true; user: AuthedUser }
  | { ok: false; result: ActionResult<never> };

export async function requireAuth(message = 'You need to sign in first.'): Promise<AuthGuardResult> {
  const user = await currentUser();
  if (!user) return { ok: false, result: fail(message) };
  return { ok: true, user };
}
