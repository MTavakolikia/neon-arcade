'use server';

import { revalidatePath } from 'next/cache';
import { db } from '@/lib/db';
import { fail, ok, describeDbError, fieldErrorsFrom } from '@/lib/action-result';
import { idSchema, postSchema, toBool } from '@/lib/validation';
import { slugify } from '@/lib/constants';
import { auditLog } from '@/lib/security/logging/audit-logger';
import { getServerRequestContext } from '@/lib/security/request-context';
import { enforceActionRateLimit } from '@/server/security/action-guard';
import { requirePermission } from '@/server/security/require-permission';
import type { ActionResult } from '@/lib/action-result';

const PUBLIC_BLOG = '/';
const ADMIN_BLOG = '/admin/blog';

const REVOKE = () => {
  revalidatePath(ADMIN_BLOG);
  revalidatePath(`${ADMIN_BLOG}/[id]`, 'page');
  revalidatePath(PUBLIC_BLOG);
  revalidatePath('/blog', 'page');
};

async function audit(actorId: string, action: string, targetId?: string): Promise<void> {
  const requestContext = await getServerRequestContext();
  auditLog({
    actorId,
    action,
    targetType: 'Post',
    targetId,
    outcome: 'success',
    requestId: requestContext.requestId,
    ip: requestContext.ip,
  });
}

/** Ensure a slug is unique by appending -2, -3, … */
async function uniqueSlug(base: string, ignoreId?: string): Promise<string> {
  const root = slugify(base);
  let candidate = root;
  let n = 2;
  // Bounded loop; a collision storm here means something is wrong upstream.
  for (let i = 0; i < 50; i += 1) {
    const clash = await db.post.findUnique({ where: { slug: candidate }, select: { id: true } });
    if (!clash || clash.id === ignoreId) return candidate;
    candidate = `${root}-${n}`;
    n += 1;
  }
  return `${root}-${Date.now()}`;
}

export async function savePostAction(_prev: unknown, formData: FormData): Promise<ActionResult<{ id: string }>> {
  const auth = await requirePermission('managePosts', 'You do not have permission to edit posts.');
  if (!auth.ok) return auth.result;
  const user = auth.user;

  const rateLimited = await enforceActionRateLimit(
    'adminAction',
    { userId: user.id },
    'posts.save',
  );
  if (rateLimited) return rateLimited;

  const rawId = String(formData.get('id') ?? '').trim();
  if (rawId) {
    const idParsed = idSchema.safeParse(rawId);
    if (!idParsed.success) return fail('Missing or invalid post id.');
  }
  const id = rawId;
  const rawTags = String(formData.get('tags') ?? '');

  const parsed = postSchema.safeParse({
    title: formData.get('title'),
    slug: formData.get('slug') ?? '',
    excerpt: formData.get('excerpt'),
    body: formData.get('body'),
    emoji: formData.get('emoji'),
    accent: formData.get('accent'),
    tags: rawTags,
    readMin: formData.get('readMin'),
    status: formData.get('status'),
    featured: toBool(formData.get('featured')),
    authorId: formData.get('authorId') ?? '',
  });
  if (!parsed.success) return fail('Check the highlighted fields.', fieldErrorsFrom(parsed.error));

  const { title, excerpt, body, emoji, accent, readMin, status } = parsed.data;
  const tags = rawTags
    .split(',')
    .map((t) => t.trim().slice(0, 24))
    .filter(Boolean)
    .slice(0, 8);

  // Editors may only publish under their own name unless an admin overrides.
  const requestedAuthor = String(formData.get('authorId') ?? '').trim();
  if (requestedAuthor && user.role === 'ADMIN') {
    const authorParsed = idSchema.safeParse(requestedAuthor);
    if (!authorParsed.success) return fail('Invalid author id.', { authorId: 'Invalid author' });
  }
  const authorId = user.role === 'ADMIN' && requestedAuthor ? requestedAuthor : user.id;

  const publishedAt = status === 'PUBLISHED' ? new Date() : null;

  try {
    if (id) {
      const existing = await db.post.findUnique({ where: { id }, select: { id: true } });
      if (!existing) return fail('That post no longer exists.');

      await db.post.update({
        where: { id },
        data: {
          title,
          slug: await uniqueSlug(parsed.data.slug || title, id),
          excerpt,
          body,
          emoji,
          accent,
          tags: JSON.stringify(tags),
          readMin,
          status,
          featured: parsed.data.featured ?? false,
          authorId,
          ...(publishedAt ? { publishedAt } : {}),
        },
      });
      await audit(user.id, 'post.update', id);
      REVOKE();
      return ok({ id });
    }

    const created = await db.post.create({
      data: {
        title,
        slug: await uniqueSlug(parsed.data.slug || title),
        excerpt,
        body,
        emoji,
        accent,
        tags: JSON.stringify(tags),
        readMin,
        status,
        featured: parsed.data.featured ?? false,
        authorId,
        publishedAt,
      },
      select: { id: true },
    });
    await audit(user.id, 'post.create', created.id);
    REVOKE();
    return ok({ id: created.id });
  } catch (error) {
    return fail(describeDbError(error));
  }
}

export async function togglePostStatusAction(id: string): Promise<ActionResult> {
  const auth = await requirePermission('managePosts', 'You do not have permission.');
  if (!auth.ok) return auth.result;

  const rateLimited = await enforceActionRateLimit(
    'adminAction',
    { userId: auth.user.id },
    'posts.toggleStatus',
  );
  if (rateLimited) return rateLimited;

  const idParsed = idSchema.safeParse(id);
  if (!idParsed.success) return fail('Missing or invalid post id.');

  const post = await db.post.findUnique({
    where: { id: idParsed.data },
    select: { id: true, status: true },
  });
  if (!post) return fail('That post no longer exists.');

  const next = post.status === 'PUBLISHED' ? 'DRAFT' : 'PUBLISHED';
  await db.post.update({
    where: { id: post.id },
    data: {
      status: next,
      publishedAt: next === 'PUBLISHED' ? new Date() : post.status === 'PUBLISHED' ? null : undefined,
    },
  });

  await audit(auth.user.id, 'post.toggle_status', post.id);
  REVOKE();
  return ok();
}

export async function togglePostFeaturedAction(id: string): Promise<ActionResult> {
  const auth = await requirePermission('managePosts', 'You do not have permission.');
  if (!auth.ok) return auth.result;

  const rateLimited = await enforceActionRateLimit(
    'adminAction',
    { userId: auth.user.id },
    'posts.toggleFeatured',
  );
  if (rateLimited) return rateLimited;

  const idParsed = idSchema.safeParse(id);
  if (!idParsed.success) return fail('Missing or invalid post id.');

  const post = await db.post.findUnique({
    where: { id: idParsed.data },
    select: { featured: true },
  });
  if (!post) return fail('That post no longer exists.');

  await db.post.update({ where: { id: idParsed.data }, data: { featured: !post.featured } });
  await audit(auth.user.id, 'post.toggle_featured', idParsed.data);
  REVOKE();
  return ok();
}

export async function deletePostAction(id: string): Promise<ActionResult> {
  const auth = await requirePermission('managePosts', 'You do not have permission.');
  if (!auth.ok) return auth.result;

  const rateLimited = await enforceActionRateLimit(
    'adminAction',
    { userId: auth.user.id },
    'posts.delete',
  );
  if (rateLimited) return rateLimited;

  const idParsed = idSchema.safeParse(id);
  if (!idParsed.success) return fail('Missing or invalid post id.');

  try {
    await db.post.delete({ where: { id: idParsed.data } });
  } catch {
    return fail('That post no longer exists.');
  }

  await audit(auth.user.id, 'post.delete', idParsed.data);
  REVOKE();
  return ok();
}
