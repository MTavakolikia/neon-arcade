// ─── Neon Arcade · Password hashing helpers ───────────────────────────────────
// bcrypt with cost 12. Existing cost-10 hashes from older seeds still verify;
// re-hash on next password change.

import bcrypt from 'bcryptjs';

export const BCRYPT_ROUNDS = 12;

/** A valid cost-12 hash for an unguessable value, used on the "no user" path. */
export const DUMMY_PASSWORD_HASH =
  '$2b$12$VPvYaY2O3dUrGTDOc0qPy.EKtvXZxg7X8vulO4vhq0q4NUPpT2H3a';

export function hashPassword(password: string): Promise<string> {
  return bcrypt.hash(password, BCRYPT_ROUNDS);
}

export function verifyPassword(password: string, hash: string): Promise<boolean> {
  return bcrypt.compare(password, hash);
}
