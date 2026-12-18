// ─── Neon Arcade · Health-check endpoint ──────────────────────────────────────
// Public liveness/readiness probe. Returns only a coarse status; never exposes
// versions, environment variables, connection strings, errors or component
// details. Rate limited by the proxy's `health` policy.

import { NextResponse } from 'next/server';
import { db } from '@/lib/db';
import { getRedisUrl } from '@/lib/security/config';
import { securityLog } from '@/lib/security/logging/security-logger';
import { getRedisClient } from '@/lib/security/rate-limit/redis';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

async function checkWithTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('timeout')), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function GET() {
  let databaseOk = false;
  try {
    await checkWithTimeout(db.$queryRaw`SELECT 1`, 2_000);
    databaseOk = true;
  } catch (error) {
    securityLog('error', 'health.database_unavailable', {
      error: error instanceof Error ? error.name : 'unknown',
    });
  }

  let redisOk = true;
  const redisUrl = getRedisUrl();
  if (redisUrl) {
    try {
      const client = getRedisClient(redisUrl);
      redisOk = await checkWithTimeout(client.ping().then((pong) => pong === 'PONG'), 1_500);
    } catch (error) {
      redisOk = false;
      securityLog('error', 'health.redis_unavailable', {
        error: error instanceof Error ? error.name : 'unknown',
      });
    }
  }

  const status = !databaseOk ? 'unhealthy' : redisOk ? 'ok' : 'degraded';
  return NextResponse.json(
    { status },
    {
      status: databaseOk ? 200 : 503,
      headers: {
        'Cache-Control': 'no-store',
      },
    },
  );
}
