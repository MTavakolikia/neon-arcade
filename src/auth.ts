import NextAuth, { type NextAuthConfig } from 'next-auth';
import Credentials from 'next-auth/providers/credentials';
import { PrismaAdapter } from '@auth/prisma-adapter';
import { z } from 'zod';
import { db } from '@/lib/db';
import { authConfig } from '@/auth.config';
import { CAN, type Role, type UserStatus } from '@/lib/constants';
import {
  DUMMY_PASSWORD_HASH,
  verifyPassword,
} from '@/lib/security/passwords';
import { getRateLimiter } from '@/lib/security/rate-limit';

declare module 'next-auth' {
  interface Session {
    user: {
      id: string;
      role: Role;
      status: UserStatus;
      callsign: string | null;
    } & import('next-auth').DefaultSession['user'];
  }
  interface User {
    role: Role;
    status: UserStatus;
    callsign: string | null;
  }
}

const credentialsSchema = z.object({
  email: z.string().trim().toLowerCase().email('Enter a valid email address').max(190),
  password: z.string().min(1, 'Enter your password').max(200, 'Password is too long'),
});

export const { handlers, signIn, signOut, auth } = NextAuth({
  ...authConfig,
  adapter: PrismaAdapter(db),
  providers: [
    Credentials({
      name: 'Email and password',
      credentials: {
        email: { label: 'Email', type: 'email' },
        password: { label: 'Password', type: 'password' },
      },
      async authorize(raw) {
        const parsed = credentialsSchema.safeParse(raw);
        if (!parsed.success) return null;

        const { email, password } = parsed.data;
        const limiter = getRateLimiter();

        // Per-account progressive lockout applies to every sign-in path,
        // including direct POSTs to /api/auth/callback/credentials.
        const lock = await limiter.checkAuthLockout(email);
        if (lock.locked) return null;

        const user = await db.user.findUnique({ where: { email } });

        if (!user?.passwordHash) {
          // Constant-work path so unknown emails cannot be distinguished by timing.
          await verifyPassword(password, DUMMY_PASSWORD_HASH);
          await limiter.recordAuthFailure(email);
          return null;
        }

        const valid = await verifyPassword(password, user.passwordHash);
        if (!valid) {
          await limiter.recordAuthFailure(email);
          return null;
        }

        // Only reveal suspension status after the password has been verified.
        if (user.status === 'SUSPENDED') {
          throw new Error('This account is suspended. Contact an administrator.');
        }

        await limiter.clearAuthFailures(email);

        return {
          id: user.id,
          email: user.email,
          name: user.name,
          image: user.image,
          role: user.role,
          status: user.status,
          callsign: user.callsign,
        };
      },
    }),
  ],
  callbacks: {
    ...authConfig.callbacks,
    async jwt({ token, user, trigger }) {
      if (user) {
        token.id = user.id;
        token.role = (user as { role: Role }).role;
        token.status = (user as { status: UserStatus }).status;
        token.callsign = (user as { callsign: string | null }).callsign;
      }
      // Re-read on every explicit session update so a role change lands at once.
      else if (trigger === 'update' && token.id) {
        const fresh = await db.user.findUnique({
          where: { id: token.id as string },
          select: { role: true, status: true, callsign: true },
        });
        if (fresh) {
          token.role = fresh.role;
          token.status = fresh.status;
          token.callsign = fresh.callsign;
        }
      }
      return token;
    },
    async session({ session, token }) {
      if (session.user) {
        session.user.id = (token.id as string) ?? session.user.id;
        session.user.role = (token.role as Role) ?? 'PLAYER';
        session.user.status = (token.status as UserStatus) ?? 'ACTIVE';
        session.user.callsign = (token.callsign as string | null) ?? null;
      }
      return session;
    },
  },
});

/** Authoritative user record from the database — never trust the JWT alone. */
export async function currentUser() {
  const session = await auth();
  const id = session?.user?.id;
  if (!id) return null;

  const user = await db.user.findUnique({
    where: { id },
    select: {
      id: true,
      email: true,
      name: true,
      image: true,
      role: true,
      status: true,
      bio: true,
      callsign: true,
      xp: true,
      coins: true,
      gamesPlayed: true,
      wins: true,
      bestStreak: true,
      createdAt: true,
    },
  });

  if (!user || user.status === 'SUSPENDED') return null;
  return user;
}

/** Permission check against a database-verified user. */
export const can = (user: { role: Role } | null | undefined, action: keyof typeof CAN): boolean =>
  !!user && CAN[action](user.role);

/**
 * Guard for staff pages. Redirects to /login (anonymous) or /admin?denied=1
 * (signed in but insufficient role), and returns null when access is granted.
 */
export async function requireStaff(minimum: 'EDITOR' | 'ADMIN' = 'EDITOR') {
  const user = await currentUser();
  if (!user) return { user: null, denied: 'unauthenticated' as const };
  if (!CAN.viewAdmin(user.role) || !CAN[minimum === 'ADMIN' ? 'manageUsers' : 'managePosts'](user.role)) {
    return { user: null, denied: 'forbidden' as const };
  }
  return { user, denied: null };
}
