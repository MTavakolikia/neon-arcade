'use server';

import { revalidatePath } from 'next/cache';
import { currentUser } from '@/auth';
import { db } from '@/lib/db';
import { fail, ok, describeDbError, fieldErrorsFrom } from '@/lib/action-result';
import {
  idSchema,
  orderStatusSchema,
  orderNoteSchema,
  checkoutSchema,
} from '@/lib/validation';
import { makeOrderNumber } from '@/lib/constants';
import { auditLog } from '@/lib/security/logging/audit-logger';
import { securityLog } from '@/lib/security/logging/security-logger';
import { getServerRequestContext } from '@/lib/security/request-context';
import { enforceActionRateLimit } from '@/server/security/action-guard';
import { getCheckoutGate } from '@/server/security/concurrency';
import { requirePermission } from '@/server/security/require-permission';
import type { ActionResult } from '@/lib/action-result';

const REVOKE = () => {
  revalidatePath('/admin/orders');
  revalidatePath('/admin/orders/[id]');
  revalidatePath('/admin');
};

class CheckoutError extends Error {
  readonly code: 'UNAVAILABLE' | 'SOLD_OUT';
  readonly productName?: string;

  constructor(code: 'UNAVAILABLE' | 'SOLD_OUT', productName?: string) {
    super(code);
    this.code = code;
    this.productName = productName;
  }
}

export async function updateOrderStatusAction(_prev: unknown, formData: FormData): Promise<ActionResult> {
  const auth = await requirePermission('manageOrders', 'Only admins can manage orders.');
  if (!auth.ok) return auth.result;

  const rateLimited = await enforceActionRateLimit(
    'adminAction',
    { userId: auth.user.id },
    'orders.updateStatus',
  );
  if (rateLimited) return rateLimited;

  const idParsed = idSchema.safeParse(formData.get('id'));
  if (!idParsed.success) return fail('Missing or invalid order id.');
  const id = idParsed.data;

  const parsed = orderStatusSchema.safeParse({ status: formData.get('status') });
  if (!parsed.success) return fail('Pick a valid status.', fieldErrorsFrom(parsed.error));

  const order = await db.order.findUnique({ where: { id }, select: { id: true, status: true } });
  if (!order) return fail('That order no longer exists.');

  await db.order.update({ where: { id }, data: { status: parsed.data.status } });
  const requestContext = await getServerRequestContext();
  auditLog({
    actorId: auth.user.id,
    action: 'order.update_status',
    targetType: 'Order',
    targetId: id,
    outcome: 'success',
    requestId: requestContext.requestId,
    ip: requestContext.ip,
  });
  REVOKE();
  return ok();
}

export async function updateOrderNotesAction(_prev: unknown, formData: FormData): Promise<ActionResult> {
  const auth = await requirePermission('manageOrders', 'Only admins can manage orders.');
  if (!auth.ok) return auth.result;

  const rateLimited = await enforceActionRateLimit(
    'adminAction',
    { userId: auth.user.id },
    'orders.updateNotes',
  );
  if (rateLimited) return rateLimited;

  const idParsed = idSchema.safeParse(formData.get('id'));
  if (!idParsed.success) return fail('Missing or invalid order id.');
  const id = idParsed.data;

  const parsed = orderNoteSchema.safeParse({ notes: formData.get('notes') ?? '' });
  if (!parsed.success) return fail('That note is too long.', fieldErrorsFrom(parsed.error));

  try {
    await db.order.update({ where: { id }, data: { notes: parsed.data.notes || null } });
  } catch {
    return fail('That order no longer exists.');
  }

  const requestContext = await getServerRequestContext();
  auditLog({
    actorId: auth.user.id,
    action: 'order.update_notes',
    targetType: 'Order',
    targetId: id,
    outcome: 'success',
    requestId: requestContext.requestId,
    ip: requestContext.ip,
  });
  REVOKE();
  return ok();
}

export async function deleteOrderAction(id: string): Promise<ActionResult> {
  const auth = await requirePermission('manageOrders', 'Only admins can delete orders.');
  if (!auth.ok) return auth.result;

  const rateLimited = await enforceActionRateLimit(
    'adminAction',
    { userId: auth.user.id },
    'orders.delete',
  );
  if (rateLimited) return rateLimited;

  const idParsed = idSchema.safeParse(id);
  if (!idParsed.success) return fail('Missing or invalid order id.');

  try {
    await db.order.delete({ where: { id: idParsed.data } });
  } catch {
    return fail('That order no longer exists.');
  }

  const requestContext = await getServerRequestContext();
  auditLog({
    actorId: auth.user.id,
    action: 'order.delete',
    targetType: 'Order',
    targetId: idParsed.data,
    outcome: 'success',
    requestId: requestContext.requestId,
    ip: requestContext.ip,
  });
  REVOKE();
  return ok();
}

/**
 * Cart checkout. Physical merch only — digital goods are bought with coins and
 * settled on the client so they never touch the network.
 *
 * Prices are recomputed from the database rather than trusted from the client,
 * and stock is decremented inside the same transaction that creates the order.
 */
export async function checkoutAction(_prev: unknown, formData: FormData): Promise<ActionResult<{ orderNumber: string }>> {
  // Resolve the authoritative user first so the rate-limit policy can key on
  // both the IP and the authenticated account (guests are limited per IP).
  const user = await currentUser();
  const rateLimited = await enforceActionRateLimit(
    'checkout',
    { userId: user?.id },
    'checkout',
  );
  if (rateLimited) return rateLimited;

  const parsed = checkoutSchema.safeParse({
    productIds: formData.getAll('productIds').map(String),
    customerName: formData.get('customerName'),
    email: formData.get('email'),
    notes: formData.get('notes') ?? '',
  });
  if (!parsed.success) return fail('Check the highlighted fields.', fieldErrorsFrom(parsed.error));

  const { productIds, customerName, email, notes } = parsed.data;
  const uniqueIds = [...new Set(productIds)];

  const release = getCheckoutGate().tryAcquire();
  if (!release) {
    securityLog('warn', 'checkout.overloaded', { userId: user?.id });
    return fail('Checkout is busy right now. Please try again in a moment.', {
      form: 'Too many checkouts in progress',
    });
  }

  try {
    const order = await db.$transaction(
      async (tx) => {
        const products = await tx.product.findMany({
          where: { id: { in: uniqueIds }, type: 'PHYSICAL', status: 'ACTIVE' },
          select: { id: true, name: true, emoji: true, priceCents: true, shippingCents: true, stock: true },
        });

        if (products.length !== uniqueIds.length || products.length === 0) {
          throw new CheckoutError('UNAVAILABLE');
        }

        for (const product of products) {
          if (product.stock === null) continue;
          if (product.stock <= 0) throw new CheckoutError('SOLD_OUT', product.name);

          // Conditional decrement prevents overselling under concurrent checkouts.
          const updated = await tx.product.updateMany({
            where: { id: product.id, stock: { gt: 0 } },
            data: { stock: { decrement: 1 } },
          });
          if (updated.count !== 1) throw new CheckoutError('SOLD_OUT', product.name);
        }

        const subtotal = products.reduce((sum, p) => sum + p.priceCents, 0);
        const shipping = products.reduce((sum, p) => sum + p.shippingCents, 0);
        const total = subtotal + shipping;

        return tx.order.create({
          data: {
            orderNumber: makeOrderNumber(),
            status: 'PENDING',
            userId: user?.id ?? null,
            email,
            customerName,
            notes: notes || null,
            subtotalCents: subtotal,
            shippingCents: shipping,
            totalCents: total,
            items: {
              create: products.map((p) => ({
                productId: p.id,
                productName: p.name,
                productEmoji: p.emoji,
                quantity: 1,
                unitCents: p.priceCents,
                lineCents: p.priceCents,
              })),
            },
          },
          select: { id: true, orderNumber: true, totalCents: true },
        });
      },
      { maxWait: 2_000, timeout: 5_000 },
    );

    const requestContext = await getServerRequestContext();
    auditLog({
      actorId: user?.id ?? 'guest',
      action: 'order.create',
      targetType: 'Order',
      targetId: order.id,
      outcome: 'success',
      requestId: requestContext.requestId,
      ip: requestContext.ip,
    });

    REVOKE();
    return ok({ orderNumber: order.orderNumber });
  } catch (error) {
    if (error instanceof CheckoutError) {
      if (error.code === 'SOLD_OUT') {
        return fail(`${error.productName ?? 'That item'} just sold out.`, {
          productIds: `${error.productName ?? 'That item'} is sold out`,
        });
      }
      return fail('None of those items are available right now.', {
        productIds: 'Cart is no longer valid',
      });
    }
    securityLog('error', 'checkout.failed', {
      userId: user?.id,
      error: error instanceof Error ? error.message : 'unknown',
    });
    return fail(describeDbError(error));
  } finally {
    release();
  }
}
