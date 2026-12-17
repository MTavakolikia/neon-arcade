// ─── Neon Arcade · Server Action rate-limit guard ─────────────────────────────
// Every Server Action is a public HTTP endpoint. This wrapper reads the trusted
// client IP injected by the proxy, applies the policy and turns a denial into a
// safe ActionResult instead of leaking infrastructure details.

import { fail, type ActionResult } from '@/lib/action-result';
import { securityLog } from '@/lib/security/logging/security-logger';
import {
  RATE_LIMIT_POLICIES,
  getRateLimiter,
  type RateLimitContext,
  type RateLimitPolicyName,
} from '@/lib/security/rate-limit';
import { getServerRequestContext } from '@/lib/security/request-context';

export async function enforceActionRateLimit(
  policyName: RateLimitPolicyName,
  context: RateLimitContext = {},
  action?: string,
): Promise<ActionResult<never> | null> {
  const requestContext = await getServerRequestContext();
  const decision = await getRateLimiter().check(RATE_LIMIT_POLICIES[policyName], {
    ...context,
    ip: context.ip ?? requestContext.ip,
  });

  if (decision.allowed) return null;

  securityLog('warn', 'rate_limit.exceeded', {
    policy: decision.policy,
    action,
    reason: decision.reason,
    ip: requestContext.ip,
    requestId: requestContext.requestId,
    userId: context.userId,
  });

  const message =
    decision.reason === 'redis_unavailable'
      ? 'The service is temporarily unable to process this request. Please try again shortly.'
      : `Too many requests. Please try again in ${Math.max(1, decision.retryAfterSec)} seconds.`;

  return fail(message, { form: message });
}

/** Reject after `ms` so a hung dependency cannot pin a request open forever. */
export async function withTimeout<T>(
  promise: Promise<T>,
  ms = 10_000,
  label = 'operation',
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out`)), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
