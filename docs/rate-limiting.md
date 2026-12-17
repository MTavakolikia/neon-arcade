# Rate Limiting

Neon Arcade uses a distributed, Redis-backed rate limiter for production and a
conservative in-memory fallback for development and non-sensitive failure
handling. Implementation lives in `src/lib/security/rate-limit/`.

## How it works

1. **Client IP extraction** (`src/lib/security/ip-address.ts`)
   - `TRUSTED_PROXY_HOPS` controls how many proxies you operate in front of
     Next.js (default `1` in production, `0` in development).
   - The client is taken from the right-most trusted entry in
     `X-Forwarded-For`; left-most values are attacker-controlled and ignored.
   - Every candidate is validated with `node:net` `isIP()`; IPv4-mapped IPv6
     addresses are normalised, invalid values are discarded.
   - With `TRUSTED_PROXY_HOPS=0`, proxy headers are not trusted and the
     identifier is `unknown` (still rate limited as a shared bucket).
2. **Policy selection** (`src/lib/security/rate-limit/policies.ts`)
   - Each policy defines `limit`, `windowMs`, identifier `dimensions` and a
     `failureMode` (`closed` or `memory`).
   - Identifiers are hashed with SHA-256 (base64url, 32 chars) before becoming
     Redis keys; raw emails/IPs never appear in keys.
3. **Atomic window increment** (`src/lib/security/rate-limit/redis.ts`)
   - A Lua script increments every dimension key, sets `PEXPIRE` on first use
     and returns `{ denied, minRemaining, maxTtl }` atomically.
   - Multi-dimensional policies are denied if **any** dimension exceeds its
     limit, so one IP cannot spray many accounts and one account cannot be
     attacked from many IPs.
   - ioredis uses `enableOfflineQueue: false`, `maxRetriesPerRequest: 1`,
     connect/command timeouts so Redis outages fail fast instead of hanging
     requests.
4. **Response headers** (`src/lib/security/rate-limit/middleware.ts`)
   - Allowed responses include `RateLimit-Limit`, `RateLimit-Remaining`,
     `RateLimit-Reset`, `RateLimit-Policy`.
   - Denied requests return `429` (or `503` when a fail-closed policy cannot
     reach Redis), `Retry-After`, `Cache-Control: no-store` and a JSON error
     body with no infrastructure details.
5. **Auth backoff** (`RateLimiter.checkAuthLockout` / `recordAuthFailure`)
   - After 5 failed credential attempts for an email, a lock starts at 60s and
     doubles up to 15 minutes (tracked for 24h).
   - Successful sign-in clears the failure counter and lock.
   - Applied inside `authorize()` so direct POSTs to
     `/api/auth/callback/credentials` cannot bypass the Server Action guard.

## Policies

| Policy | Limit | Window | Dimensions | Redis failure |
|--------|------:|--------|------------|---------------|
| `generalPage` | 120 | 1 min | IP | memory fallback (half limit) |
| `generalApi` | 60 | 1 min | IP | memory fallback (half limit) |
| `search` | 30 | 1 min | IP | memory fallback (half limit) |
| `authLogin` | 5 | 15 min | IP, email (action) / IP (proxy) | **fail closed (503)** |
| `authRegister` | 5 | 1 hour | IP | **fail closed (503)** |
| `passwordReset` | 3 | 1 hour | IP | **fail closed (503)** |
| `otpVerify` | 5 | 10 min | IP, user | **fail closed (503)** |
| `contactForm` | 5 | 1 hour | IP | memory fallback |
| `expensiveAi` | 5 | 1 min | IP, user | **fail closed (503)** |
| `fileUpload` | 10 | 1 hour | IP, user | **fail closed (503)** |
| `accountSensitive` | 10 | 1 min | user, IP | **fail closed (503)** |
| `passwordChange` | 5 | 15 min | user, IP | **fail closed (503)** |
| `authApi` | 30 | 1 min | IP | memory fallback (half limit) |
| `serverAction` | 60 | 1 min | IP | memory fallback (half limit) |
| `scoreSubmit` | 30 | 1 min | IP, user | memory fallback (half limit) |
| `checkout` | 5 | 1 hour | IP, user | **fail closed (503)** |
| `adminAction` | 120 | 1 min | user, IP | memory fallback (half limit) |
| `health` | 60 | 1 min | IP | memory fallback (half limit) |

> **Proxy + action interaction:** `POST /api/auth/callback/credentials` is
> limited by `authLogin` per IP at the proxy. The `loginAction` also applies
> `authLogin` per IP+email and a per-account lockout. Direct API calls bypass
> `loginAction` but still hit the proxy IP limit, per-account lockout and
> Auth.js's own CSRF token.

## Failure behaviour

Configure with `RATE_LIMIT_FAILURE_MODE`:

- `closed` (default in production): policies marked fail-closed return `503`
  with `Retry-After` if Redis is unavailable or not configured. This prevents
  brute-force/checkout abuse during a Redis outage.
- `memory` (default in development): every policy falls back to an in-process
  store with **half** the configured limit, logs
  `rate_limit.redis_unavailable`, and marks the decision `degraded`.
  Memory state is per-process and resets on restart; do not rely on it for
  production-sensitive endpoints.

In production, `validateSecurityEnv()` reports a startup error if `REDIS_URL`
is missing. Set `SECURITY_FAIL_FAST=true` to abort startup on missing critical
configuration.

## Redis configuration

Use a dedicated Redis instance/database with:

- Private network binding / firewall; never expose port 6379 publicly
- TLS (`rediss://`) and a strong password or ACL user
- `maxmemory` sized for rate-limit keys; prefer `noeviction` so lock writes
  fail closed rather than silently evicting auth locks
- Disable dangerous commands (`FLUSHALL`, `FLUSHDB`, `CONFIG`, `KEYS`, `DEBUG`)
  while keeping `EVAL` (required by the Lua scripts)
- No persistence required for rate-limit keys, but monitor memory/evictions

Example ACL:

```conf
# redis.conf
bind 10.0.0.20
protected-mode yes
port 0
tls-port 6380
tls-cert-file /etc/redis/tls/redis.crt
tls-key-file /etc/redis/tls/redis.key
tls-ca-cert-file /etc/redis/tls/ca.crt
maxmemory 256mb
maxmemory-policy noeviction
rename-command FLUSHALL ""
rename-command FLUSHDB ""
rename-command CONFIG ""
rename-command KEYS ""
rename-command DEBUG ""
```

```text
# redis-cli ACL SETUSER arcade on >STRONG_PASSWORD ~rl:* ~auth:* +eval +incr +pexpire +pttl +get +set +del +ping
REDIS_URL=rediss://arcade:STRONG_PASSWORD@redis.internal:6380/0
```

## Tuning

- Limits live in one place: `src/lib/security/rate-limit/policies.ts`.
- Keep sensitive policies on `failureMode: 'closed'`.
- If you add a new Server Action, call `enforceActionRateLimit(policy, context, actionName)`
  from `src/server/security/action-guard.ts` in addition to the proxy's general
  `serverAction` guard.
- Rate-limit keys use fixed windows from first request (`PEXPIRE`); for strict
  sliding windows use Redis sorted sets or a token bucket at the edge/CDN.
- Put coarse volumetric limits and bot rules in the CDN/WAF as well; Redis
  limits protect application endpoints but cannot absorb a large L3/L4 flood.

## Observability

Rate limiter events are emitted as single-line JSON via `securityLog`:

- `rate_limit.exceeded` — policy, reason (`exceeded` / `redis_unavailable`),
  hashed IP, path, method, request id
- `rate_limit.redis_unavailable` — throttled to one log per 10s per process
- `rate_limit.redis_connection_error`
- `rate_limit.internal_error`

Alert on sustained `rate_limit.exceeded` spikes and any
`rate_limit.redis_unavailable` in production.

## Tests

`npm run test:security` covers thresholds, multi-dimensional isolation, key
hashing, fail-closed Redis failure, conservative memory fallback, auth backoff,
429/503 response headers (`Retry-After`, `RateLimit-*`) and IP spoofing.
