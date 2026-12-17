'use server';

import { redirect, unstable_rethrow } from 'next/navigation';
import { signIn, signOut, currentUser } from '@/auth';
import { db } from '@/lib/db';
import { fail, ok, describeDbError, fieldErrorsFrom } from '@/lib/action-result';
import {
  loginSchema,
  registerSchema,
  profileSchema,
  passwordChangeSchema,
} from '@/lib/validation';
import { sanitizeReturnTo } from '@/lib/redirects';
import { getRateLimiter, RATE_LIMIT_POLICIES } from '@/lib/security/rate-limit';
import { getServerRequestContext } from '@/lib/security/request-context';
import { securityLog } from '@/lib/security/logging/security-logger';
import { hashPassword, verifyPassword } from '@/lib/security/passwords';
import { enforceActionRateLimit } from '@/server/security/action-guard';
import { requireAuth } from '@/server/security/require-auth';

/** Collect messages from an error and its `cause` chain (Auth.js wraps errors). */
function errorChainMessage(error: unknown): string {
  let message = '';
  let current: unknown = error;
  for (let depth = 0; depth < 5 && current; depth += 1) {
    if (current instanceof Error) {
      message += ` ${current.message}`;
      current = current.cause;
    } else {
      break;
    }
  }
  return message;
}

export async function loginAction(_prev: unknown, formData: FormData) {
  const requestContext = await getServerRequestContext();
  const rawEmail = String(formData.get('email') ?? '').trim().toLowerCase().slice(0, 190);
  const limiter = getRateLimiter();

  const decision = await limiter.check(RATE_LIMIT_POLICIES.authLogin, {
    ip: requestContext.ip,
    email: rawEmail,
  });
  if (!decision.allowed) {
    securityLog('warn', 'auth.login_rate_limited', {
      ip: requestContext.ip,
      email: rawEmail,
      reason: decision.reason,
      requestId: requestContext.requestId,
    });
    const message =
      decision.reason === 'redis_unavailable'
        ? 'Sign-in is temporarily unavailable. Please try again shortly.'
        : `Too many sign-in attempts. Please try again in ${Math.max(1, decision.retryAfterSec)} seconds.`;
    return fail(message, { password: ' ' });
  }

  if (rawEmail) {
    const lock = await limiter.checkAuthLockout(rawEmail);
    if (lock.locked) {
      securityLog('warn', 'auth.login_locked', {
        ip: requestContext.ip,
        email: rawEmail,
        requestId: requestContext.requestId,
      });
      return fail(
        `Too many failed attempts. Please try again in ${lock.retryAfterSec} seconds.`,
        { password: ' ' },
      );
    }
  }

  const parsed = loginSchema.safeParse({
    email: formData.get('email'),
    password: formData.get('password'),
  });
  if (!parsed.success) return fail('Check the highlighted fields.', fieldErrorsFrom(parsed.error));

  const returnTo = sanitizeReturnTo(String(formData.get('returnTo') ?? '/'));

  try {
    await signIn('credentials', {
      ...parsed.data,
      redirectTo: returnTo,
    });
  } catch (error) {
    // Next.js redirects are thrown as special errors; let them propagate.
    unstable_rethrow(error);

    securityLog('warn', 'auth.login_failed', {
      ip: requestContext.ip,
      email: parsed.data.email,
      requestId: requestContext.requestId,
    });

    const chain = errorChainMessage(error);
    const suspended = /suspended/i.test(chain);
    return fail(
      suspended
        ? 'This account is suspended. Contact an administrator.'
        : 'That email and password combination did not match.',
      { password: ' ' },
    );
  }
  return ok();
}

export async function registerAction(_prev: unknown, formData: FormData) {
  const rateLimited = await enforceActionRateLimit('authRegister', {}, 'register');
  if (rateLimited) return rateLimited;

  const parsed = registerSchema.safeParse({
    name: formData.get('name'),
    email: formData.get('email'),
    password: formData.get('password'),
    callsign: formData.get('callsign') ?? undefined,
  });
  if (!parsed.success) return fail('Check the highlighted fields.', fieldErrorsFrom(parsed.error));

  const { name, email, password, callsign } = parsed.data;
  const existing = await db.user.findUnique({ where: { email }, select: { id: true } });
  const taken = callsign
    ? await db.user.findUnique({ where: { callsign }, select: { id: true } })
    : null;

  if (existing || taken) {
    // Do not reveal whether the email or the callsign caused the conflict.
    securityLog('warn', 'auth.register_conflict', { email });
    return fail('That email or callsign is not available. Try signing in instead.', {
      email: 'Not available',
    });
  }

  try {
    const passwordHash = await hashPassword(password);
    await db.user.create({
      data: {
        name,
        email,
        passwordHash,
        callsign: callsign || null,
        role: 'PLAYER',
        status: 'ACTIVE',
      },
    });
  } catch (error) {
    return fail(describeDbError(error), { email: 'Could not create that account' });
  }

  securityLog('info', 'auth.registered', { email });

  // Sign the new player straight in and land them on the arcade.
  try {
    await signIn('credentials', { email, password, redirectTo: '/' });
  } catch (error) {
    unstable_rethrow(error);
    // The account exists; if auto sign-in fails the user can sign in manually.
  }
  return ok();
}

export async function logoutAction() {
  await signOut({ redirectTo: '/' });
}

export async function updateProfileAction(_prev: unknown, formData: FormData) {
  const auth = await requireAuth();
  if (!auth.ok) return auth.result;
  const user = auth.user;

  const rateLimited = await enforceActionRateLimit(
    'accountSensitive',
    { userId: user.id },
    'updateProfile',
  );
  if (rateLimited) return rateLimited;

  const parsed = profileSchema.safeParse({
    name: formData.get('name'),
    bio: formData.get('bio') ?? '',
    callsign: formData.get('callsign') ?? '',
  });
  if (!parsed.success) return fail('Check the highlighted fields.', fieldErrorsFrom(parsed.error));

  const { name, bio, callsign } = parsed.data;

  if (callsign && callsign !== user.callsign) {
    const taken = await db.user.findUnique({ where: { callsign }, select: { id: true } });
    if (taken) return fail('That callsign is taken.', { callsign: 'Already taken' });
  }

  try {
    await db.user.update({
      where: { id: user.id },
      data: { name, bio: bio || null, callsign: callsign || null },
    });
  } catch (error) {
    return fail(describeDbError(error));
  }

  return ok();
}

export async function changePasswordAction(_prev: unknown, formData: FormData) {
  const auth = await requireAuth();
  if (!auth.ok) return auth.result;
  const session = auth.user;

  const rateLimited = await enforceActionRateLimit(
    'passwordChange',
    { userId: session.id },
    'changePassword',
  );
  if (rateLimited) return rateLimited;

  const parsed = passwordChangeSchema.safeParse({
    currentPassword: formData.get('currentPassword'),
    newPassword: formData.get('newPassword'),
  });
  if (!parsed.success) return fail('Check the highlighted fields.', fieldErrorsFrom(parsed.error));

  const { currentPassword, newPassword } = parsed.data;
  if (currentPassword === newPassword) {
    return fail('Choose a new password that is different from your current one.', {
      newPassword: 'Must be different',
    });
  }

  const record = await db.user.findUnique({
    where: { id: session.id },
    select: { passwordHash: true },
  });
  if (!record?.passwordHash) return fail('This account uses a different sign-in method.');

  const matches = await verifyPassword(currentPassword, record.passwordHash);
  if (!matches) {
    securityLog('warn', 'auth.password_change_failed', { userId: session.id });
    return fail('Your current password is not correct.', { currentPassword: 'Incorrect' });
  }

  const passwordHash = await hashPassword(newPassword);
  await db.$transaction([
    db.user.update({ where: { id: session.id }, data: { passwordHash } }),
    // Clear adapter sessions as defense in depth. currentUser() re-checks the
    // database on every request so suspended accounts are locked out as well.
    db.session.deleteMany({ where: { userId: session.id } }),
  ]);

  securityLog('info', 'auth.password_changed', { userId: session.id });
  redirect('/account?password=changed');
}
