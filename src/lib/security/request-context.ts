// ─── Neon Arcade · Request context for Server Actions ─────────────────────────
// Server Actions are public HTTP entry points. They read the trusted client IP
// and request id injected by the proxy so per-action limits can be applied.

import { headers } from 'next/headers';
import { getTrustedProxyHops } from './config';
import { extractClientIp } from './ip-address';

export type ServerRequestContext = {
  ip: string;
  requestId: string;
};

export async function getServerRequestContext(): Promise<ServerRequestContext> {
  const headerStore = await headers();
  return {
    ip: extractClientIp(headerStore, getTrustedProxyHops()),
    requestId: headerStore.get('x-request-id') ?? 'unknown',
  };
}
