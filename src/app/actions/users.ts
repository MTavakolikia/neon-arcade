'use server';

import { z } from 'zod';
import { revalidatePath } from 'next/cache';
import { db } from '@/lib/db';
import { fail, ok, describeDbError, fieldErrorsFrom } from '@/lib/action-result';
import {
  idSchema,
  passwordSchema,
  userCreateSchema,
  userUpdateSchema,
} from '@/lib/validation';
import { ROLES, USER_STATUSES, type Role, type UserStatus } from '@/lib/constants';
import { hashPassword } from '@/lib/security/passwords';
import { auditLog } from '@/lib/security/logging/audit-logger';
import { getServerRequestContext } from '@/lib/security/request-context';
import { enforceActionRateLimit } from '@/server/security/action-guard';
import { requirePermission } from '@/server/security/require-permission';
import type { ActionResult } from '@/lib/action-result';

const roleSchema = z.enum(ROLES);
const userStatusSchema = z.enum(USER_STATUSES);

const REVOKE = () => {
  revalidatePath('/admin/users');
  revalidatePath('/admin/users/[id]');
  revalidatePath('/admin');
};

async function audit(
  actorId: string,
  action: string,
  targetId?: string,
): Promise<void> {
  const requestContext = await getServerRequestContext();
  auditLog({
    actorId,
    action,
    targetType: 'User',
    targetId,
    outcome: 'success',
    requestId: requestContext.requestId,
    ip: requestContext.ip,
  });
}

export async function createUserAction(_prev: unknown, formData: FormData): Promise<ActionResult<{ id: string }>> {
  const auth = await requirePermission('manageUsers', 'Only admins can create users.');
  if (!auth.ok) return auth.result;

  const rateLimited = await enforceActionRateLimit(
    'adminAction',
    { userId: auth.user.id },
    'users.create',
  );
  if (rateLimited) return rateLimited;

  const parsed = userCreateSchema.safeParse({
    name: formData.get('name'),
    email: formData.get('email'),
    password: formData.get('password'),
    role: formData.get('role'),
    callsign: formData.get('callsign') ?? '',
  });
  if (!parsed.success) return fail('Check the highlighted fields.', fieldErrorsFrom(parsed.error));

  const { name, email, password, role, callsign } = parsed.data;

  const emailTaken = await db.user.findUnique({ where: { email }, select: { id: true } });
  if (emailTaken) return fail('That email is already registered.', { email: 'Already registered' });

  if (callsign) {
    const csTaken = await db.user.findUnique({ where: { callsign }, select: { id: true } });
    if (csTaken) return fail('That callsign is taken.', { callsign: 'Already taken' });
  }

  try {
    const passwordHash = await hashPassword(password);
    const created = await db.user.create({
      data: { name, email, passwordHash, role, callsign: callsign || null },
      select: { id: true },
    });
    await audit(auth.user.id, 'user.create', created.id);
    REVOKE();
    return ok({ id: created.id });
  } catch (error) {
    return fail(describeDbError(error));
  }
}

export async function updateUserAction(_prev: unknown, formData: FormData): Promise<ActionResult> {
  const auth = await requirePermission('manageUsers', 'Only admins can manage users.');
  if (!auth.ok) return auth.result;

  const rateLimited = await enforceActionRateLimit(
    'adminAction',
    { userId: auth.user.id },
    'users.update',
  );
  if (rateLimited) return rateLimited;

  const idParsed = idSchema.safeParse(formData.get('id'));
  if (!idParsed.success) return fail('Missing or invalid user id.');
  const id = idParsed.data;

  const parsed = userUpdateSchema.safeParse({
    name: formData.get('name'),
    role: formData.get('role'),
    status: formData.get('status'),
    bio: formData.get('bio') ?? '',
    xp: formData.get('xp') ?? 0,
    coins: formData.get('coins') ?? 0,
    callsign: formData.get('callsign') ?? '',
  });
  if (!parsed.success) return fail('Check the highlighted fields.', fieldErrorsFrom(parsed.error));

  const { name, role, status, bio, xp, coins, callsign } = parsed.data;
  const actor = auth.user;

  // Lock-out protection: an admin must not be able to strip the last admin, or
  // demote/suspend themselves into a state nobody can undo.
  const target = await db.user.findUnique({ where: { id }, select: { id: true, role: true } });
  if (!target) return fail('That user no longer exists.');

  if (target.id === actor.id && (role !== 'ADMIN' || status !== 'ACTIVE')) {
    return fail('You cannot demote or suspend your own account.', { role: 'Cannot change yourself' });
  }

  if (target.role === 'ADMIN' && (role !== 'ADMIN' || status !== 'ACTIVE')) {
    const adminCount = await db.user.count({ where: { role: 'ADMIN', status: 'ACTIVE' } });
    if (adminCount <= 1) {
      return fail('At least one active admin must remain.', { role: 'Last admin' });
    }
  }

  if (callsign) {
    const clash = await db.user.findUnique({
      where: { callsign },
      select: { id: true },
    });
    if (clash && clash.id !== id) return fail('That callsign is taken.', { callsign: 'Already taken' });
  }

  try {
    await db.user.update({
      where: { id },
      data: {
        name,
        role,
        status,
        bio: bio || null,
        xp,
        coins,
        callsign: callsign || null,
        ...(status === 'SUSPENDED' ? { sessions: { deleteMany: {} } } : {}),
      },
    });
  } catch (error) {
    return fail(describeDbError(error));
  }

  await audit(actor.id, 'user.update', id);
  REVOKE();
  return ok();
}

export async function setUserRoleAction(id: string, role: Role): Promise<ActionResult> {
  const auth = await requirePermission('manageUsers', 'Only admins can change roles.');
  if (!auth.ok) return auth.result;

  const rateLimited = await enforceActionRateLimit(
    'adminAction',
    { userId: auth.user.id },
    'users.setRole',
  );
  if (rateLimited) return rateLimited;

  const idParsed = idSchema.safeParse(id);
  const roleParsed = roleSchema.safeParse(role);
  if (!idParsed.success || !roleParsed.success) return fail('Invalid user or role.');
  const userId = idParsed.data;
  const nextRole = roleParsed.data;
  const actor = auth.user;

  const target = await db.user.findUnique({ where: { id: userId }, select: { id: true, role: true } });
  if (!target) return fail('That user no longer exists.');
  if (target.id === actor.id && nextRole !== 'ADMIN') return fail('You cannot demote yourself.');
  if (target.role === 'ADMIN' && nextRole !== 'ADMIN') {
    const adminCount = await db.user.count({ where: { role: 'ADMIN', status: 'ACTIVE' } });
    if (adminCount <= 1) return fail('At least one active admin must remain.');
  }

  await db.user.update({ where: { id: userId }, data: { role: nextRole } });
  await audit(actor.id, 'user.set_role', userId);
  REVOKE();
  return ok();
}

export async function setUserStatusAction(id: string, status: UserStatus): Promise<ActionResult> {
  const auth = await requirePermission('manageUsers', 'Only admins can change account status.');
  if (!auth.ok) return auth.result;

  const rateLimited = await enforceActionRateLimit(
    'adminAction',
    { userId: auth.user.id },
    'users.setStatus',
  );
  if (rateLimited) return rateLimited;

  const idParsed = idSchema.safeParse(id);
  const statusParsed = userStatusSchema.safeParse(status);
  if (!idParsed.success || !statusParsed.success) return fail('Invalid user or status.');
  const userId = idParsed.data;
  const nextStatus = statusParsed.data;
  const actor = auth.user;

  const target = await db.user.findUnique({ where: { id: userId }, select: { id: true, role: true } });
  if (!target) return fail('That user no longer exists.');
  if (target.id === actor.id && nextStatus !== 'ACTIVE') return fail('You cannot suspend yourself.');
  if (target.role === 'ADMIN' && nextStatus !== 'ACTIVE') {
    const adminCount = await db.user.count({ where: { role: 'ADMIN', status: 'ACTIVE' } });
    if (adminCount <= 1) return fail('At least one active admin must remain.');
  }

  await db.user.update({
    where: { id: userId },
    data: {
      status: nextStatus,
      // Suspending must kill live sessions, otherwise the JWT keeps working
      // until it expires on its own.
      ...(nextStatus === 'SUSPENDED' ? { sessions: { deleteMany: {} } } : {}),
    },
  });

  await audit(actor.id, 'user.set_status', userId);
  REVOKE();
  return ok();
}

export async function toggleAchievementAction(userId: string, achievementId: string): Promise<ActionResult<{ granted: boolean }>> {
  const auth = await requirePermission('manageUsers', 'Only admins can grant achievements.');
  if (!auth.ok) return auth.result;

  const rateLimited = await enforceActionRateLimit(
    'adminAction',
    { userId: auth.user.id },
    'users.toggleAchievement',
  );
  if (rateLimited) return rateLimited;

  const userParsed = idSchema.safeParse(userId);
  const achievementParsed = idSchema.safeParse(achievementId);
  if (!userParsed.success || !achievementParsed.success) return fail('Invalid user or achievement.');
  const targetUserId = userParsed.data;
  const targetAchievementId = achievementParsed.data;

  const existing = await db.userAchievement.findUnique({
    where: { userId_achievementId: { userId: targetUserId, achievementId: targetAchievementId } },
    select: { userId: true },
  });

  if (existing) {
    await db.userAchievement.delete({
      where: { userId_achievementId: { userId: targetUserId, achievementId: targetAchievementId } },
    });
    await audit(auth.user.id, 'user.revoke_achievement', targetUserId);
    REVOKE();
    return ok({ granted: false });
  }

  const [user, achievement] = await Promise.all([
    db.user.findUnique({ where: { id: targetUserId }, select: { id: true } }),
    db.achievement.findUnique({ where: { id: targetAchievementId }, select: { id: true } }),
  ]);
  if (!user || !achievement) return fail('That user or achievement no longer exists.');

  await db.userAchievement.create({
    data: { userId: targetUserId, achievementId: targetAchievementId },
  });
  await audit(auth.user.id, 'user.grant_achievement', targetUserId);
  REVOKE();
  return ok({ granted: true });
}

export async function deleteUserAction(id: string): Promise<ActionResult> {
  const auth = await requirePermission('manageUsers', 'Only admins can delete users.');
  if (!auth.ok) return auth.result;

  const rateLimited = await enforceActionRateLimit(
    'adminAction',
    { userId: auth.user.id },
    'users.delete',
  );
  if (rateLimited) return rateLimited;

  const idParsed = idSchema.safeParse(id);
  if (!idParsed.success) return fail('Missing or invalid user id.');
  const userId = idParsed.data;
  const actor = auth.user;

  if (userId === actor.id) return fail('You cannot delete your own account.');

  const target = await db.user.findUnique({ where: { id: userId }, select: { role: true } });
  if (!target) return fail('That user no longer exists.');

  if (target.role === 'ADMIN') {
    const adminCount = await db.user.count({ where: { role: 'ADMIN', status: 'ACTIVE' } });
    if (adminCount <= 1) return fail('At least one active admin must remain.');
  }

  try {
    // Posts and scores cascade; orders are preserved for accounting.
    await db.user.delete({ where: { id: userId } });
  } catch (error) {
    return fail(describeDbError(error));
  }

  await audit(actor.id, 'user.delete', userId);
  REVOKE();
  return ok();
}

export async function resetUserPasswordAction(id: string, formData: FormData): Promise<ActionResult> {
  const auth = await requirePermission('manageUsers', 'Only admins can reset passwords.');
  if (!auth.ok) return auth.result;

  const rateLimited = await enforceActionRateLimit(
    'adminAction',
    { userId: auth.user.id },
    'users.resetPassword',
  );
  if (rateLimited) return rateLimited;

  const idParsed = idSchema.safeParse(id);
  if (!idParsed.success) return fail('Missing or invalid user id.');
  const userId = idParsed.data;

  const passwordParsed = passwordSchema.safeParse(String(formData.get('password') ?? ''));
  if (!passwordParsed.success) {
    return fail('Password must be 8–72 characters.', {
      password: passwordParsed.error.issues[0]?.message ?? 'Invalid password',
    });
  }

  try {
    const passwordHash = await hashPassword(passwordParsed.data);
    await db.user.update({
      where: { id: userId },
      data: { passwordHash, sessions: { deleteMany: {} } },
    });
  } catch {
    return fail('That user no longer exists.');
  }

  await audit(auth.user.id, 'user.reset_password', userId);
  REVOKE();
  return ok();
}
