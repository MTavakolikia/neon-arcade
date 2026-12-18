# Security Audit & Hardening Report — Neon Arcade

**Date:** 2026-12-17
**Scope:** Next.js 16 App Router application (`src/`), Server Actions, Auth.js
configuration, Prisma schema/seed, dependencies, build configuration, proxy and
deployment guidance.
**Method:** Manual source review, configuration review, `npm audit` (before and
after), dependency/version inspection, runtime smoke tests of the standalone
production build (headers, CSP nonce, rate-limit 429 and fail-closed 503), and a
new automated security test suite.

## 1. Executive summary

The pre-audit application had **21 dependency vulnerabilities (2 critical, 7
high, 12 moderate)**, a hardcoded API key committed in `opencode.json`, no
rate limiting, no security headers or CSP, no CSRF/origin layer, an
unauthenticated checkout endpoint without rate limits, a weak default seed
password, type errors suppressed in the build, and a committed SQLite database.

All identified critical/high code and dependency issues were remediated:

- Dependencies upgraded; **`npm audit` now reports 0 vulnerabilities**.
- Centralised security layer added (`src/lib/security/`, `src/server/security/`):
  headers/CSP, CORS, CSRF, trusted-proxy IP extraction, validation, SSRF guard,
  sanitisation, structured logging, Redis-backed rate limiting, auth backoff.
- Every Server Action independently enforces authentication/authorization,
  ownership/role rules, Zod validation, rate limits and audit logging.
- Distributed Redis rate limiter with atomic Lua windows, multi-dimensional
  identifiers, 429 + `Retry-After`/`RateLimit-*` headers and fail-closed
  behaviour for sensitive policies.
- Nonce-based CSP works with dynamic rendering; production headers verified.
- Seed passwords now require environment variables; bcrypt cost raised to 12.
- `.env.example`, `SECURITY.md`, `SECURITY_DEPLOYMENT.md`, and
  `docs/rate-limiting.md` added.
- **31 security tests pass** (`npm run test:security`), `tsc --noEmit` passes,
  and `npm run build` passes with type checking enabled.
- Follow-up hardening completed in the final pass: public health-check route
  (`/api/health`), checkout rate limiting keyed on both IP and authenticated
  user, request-target length guard (`414`), per-instance concurrency cap for
  checkout transactions, and UTF-8 byte-length password validation for bcrypt.

Residual risks and items requiring operator action (secret rotation, git
history purge, Redis/proxy/WAF provisioning) are listed in §5.

---

## 2. Findings and remediation

### Critical

| # | Finding | Evidence before | Remediation | Status |
|---|---------|-----------------|-------------|--------|
| C1 | Hardcoded NaraRouter API key committed in `opencode.json` | Literal `sk-nry-...` key in tracked config | Replaced with `{env:NARAROUTER_API_KEY}`; documented mandatory rotation and history purge; `.env.example` added | **Code fixed; key rotation/purge is operator action** |
| C2 | Vulnerable `next@16.3.8` with critical advisories (SVG image optimizer RCE, Server Actions DoS, `use cache` RCE/cache leaks) | `npm audit`: 2 critical + high Next advisories | Upgraded to `next@16.5.3`; `images.dangerouslyAllowSVG=false`; Server Action body limit `1mb`; proxy body-size guard | **Fixed** |

### High

| # | Finding | Evidence before | Remediation | Status |
|---|---------|-----------------|-------------|--------|
| H1 | Vulnerable production dependencies (`zod <4.6.6` memory exhaustion, `sharp <0.35.6` libvips/libheif/librsvg, `@mdxeditor/editor` via `js-yaml`, `react-syntax-highlighter`/`prismjs`) and dev chain (`cross-spawn`, minimatch/semver) | `npm audit`: 7 high, 12 moderate | Upgraded `zod@4.6.7`, `sharp@0.35.6`, `@mdxeditor/editor@4.6.4`, `react-syntax-highlighter@16.1.2`, `next@16.5.3`, `eslint-config-next@16.5.3`; added overrides `deepmerge-ts@^8.0.2`, `effect@^3.22.1`; `npm audit fix`; moved `prisma` to devDependencies | **Fixed — `npm audit` 0** |
| H2 | `checkoutAction` was an unauthenticated public Server Action with no rate limit; stock check/decrement was non-atomic and could oversell | `src/app/actions/orders.ts` | Rate limit `checkout` (5/hour per IP+user, fail closed); interactive Prisma transaction (`timeout: 5000`, `maxWait: 2000`) with conditional `updateMany({ stock: { gt: 0 } })`; all requested product IDs must be valid; Zod-bounded ids/cart; audit log | **Fixed** |
| H3 | `recordScoreAction` unauthenticated with no rate limit (telemetry spam / DB write DoS) | `src/app/actions/scores.ts` | Rate limit `scoreSubmit` (30/min IP+user); strict Zod limits and `sessionKey` charset; structured logging; no raw error logs | **Fixed** |
| H4 | No login brute-force protection; suspended status revealed before password check; registration allowed enumeration and auto-redirected to `/admin` | `src/auth.ts`, `src/app/actions/auth.ts` | Per-IP+email `authLogin` limit (5/15m, fail closed), per-account progressive lockout (5 failures → 60s doubling to 15m) enforced inside `authorize()` (covers direct API POSTs); password checked before suspension; constant-work dummy bcrypt hash cost 12; generic conflict/credential messages; registration rate limit 5/hour; redirect to `/` | **Fixed** |
| H5 | No security headers or CSP | No `headers()`/proxy header logic | `buildSecurityHeaders` + nonce CSP (`script-src 'nonce-...' 'strict-dynamic'`, `object-src 'none'`, `frame-ancestors 'none'`, `base-uri 'self'`, `form-action 'self'`); HSTS in production; `poweredByHeader: false`; verified on standalone runtime with all 13 scripts nonced | **Fixed** |
| H6 | `typescript.ignoreBuildErrors: true` allowed type errors into production | `next.config.ts` | Set `ignoreBuildErrors: false`; `npx tsc --noEmit` and `next build` type-check pass | **Fixed** |
| H7 | Weak default seed password `neonarcade`; bcrypt cost 10; password logged to stdout | `prisma/seed.ts` | Require `SEED_{ADMIN,EDITOR,PLAYER}_PASSWORD` (12–72 chars); bcrypt cost 12 via shared `hashPassword`; no password logging | **Fixed** |
| H8 | Committed SQLite database `db/custom.db` containing user/password hashes | Tracked `db/custom.db` | Untracked (`git rm --cached`), added `db/*.db` ignore and `db/.gitkeep`; documented history purge | **Fixed in tree; history remains** |
| H9 | No CSRF/same-origin enforcement for state-changing requests | No origin checks | Proxy checks Origin/Referer/Sec-Fetch-Site for POST/PUT/PATCH/DELETE; Next.js Server Action origin check + Auth.js CSRF token remain; tests cover evil origin rejection | **Fixed** |
| H10 | No distributed rate limiting | No limiter | Redis-backed atomic Lua windows, per-policy dimensions, hashed keys, trusted-proxy IP extraction, 429/503 responses with `Retry-After` and `RateLimit-*`, conservative memory fallback for non-sensitive policies, fail-closed sensitive policies | **Fixed** |

### Medium

| # | Finding | Remediation | Status |
|---|---------|-------------|--------|
| M1 | Server Actions relied on inline `currentUser()`/`can()` checks; no audit trail; some action arguments (`id`, `role`, `status`) were unvalidated at runtime | Added `requireAuth`/`requireRole`/`requirePermission`, `idSchema` validation for all ids/roles/statuses, `enforceActionRateLimit`, and structured audit logs on all admin mutations and checkout; suspended users' sessions deleted; self-demotion/last-admin protections retained | **Fixed** |
| M2 | Input validation gaps: unbounded blog body, `z.coerce.boolean()` treated `"false"` as `true`, arbitrary CSS/glow in themes, arbitrary `themeId`, long passwords (>72 bytes silently truncated by bcrypt) | Added `max(50_000)` body, `booleanish` parser, `isSafeCssBackground`/`isSafeCssColor` refinements, id/charset limits, password max 72, `idSchema` | **Fixed** |
| M3 | Open redirect edge cases in `sanitizeReturnTo` (`//`, backslash, encoded `%2f%2f`, control chars) | Hardened helper + tests | **Fixed** |
| M4 | `dangerouslySetInnerHTML` CSS injection risk in `src/components/ui/chart.tsx` | Sanitise chart id/key/colour; skip unsafe entries; regression-safe fallback | **Fixed** |
| M5 | No request body-size limit / DB timeout guard | Proxy `Content-Length` guard (default 1 MiB), Next `serverActions.bodySizeLimit: '1mb'`, checkout transaction timeout, `withTimeout` helper, proxy/nginx timeout guidance | **Fixed (app); proxy/WAF timeouts documented** |
| M6 | No SSRF protection for future outbound requests | Added `assertSafeOutboundUrl`/`isBlockedIp` blocking non-HTTPS, credentials, loopback/private/link-local/metadata and DNS-resolved private ranges; no current outbound fetch exists | **Preventive control added** |
| M7 | Session/JWT revocation: JWT stays valid after password change/suspension until expiry on paths that don't call `currentUser()` | `currentUser()` re-reads DB and rejects suspended/deleted users; suspend/reset/password change delete adapter sessions; every action uses `currentUser`; admin pages must use `requireStaff`/`currentUser`; rotating `AUTH_SECRET` invalidates all JWTs | **Mitigated; residual noted** |
| M8 | `registerAction` redirected new users to `/admin` (nonexistent/non-player destination) | Redirect to `/` | **Fixed** |
| M9 | Error handling could surface DB/Prisma messages; logs included raw payload/error details | `describeDbError` returns generic messages; `toSafeErrorResponse` for route handlers; `securityLog` redacts sensitive keys and hashes IPs | **Fixed** |
| M10 | No startup environment validation | `validateSecurityEnv()` + `src/instrumentation.ts` structured diagnostics; `SECURITY_FAIL_FAST` option; `.env.example` | **Fixed** |

### Low / informational

- Sidebar cookie now sets `SameSite=Lax` (non-sensitive UI state).
- `AUTH_TRUST_HOST` now fails closed unless explicitly `"true"`.
- `Caddyfile` dev `XTransformPort` behavior must not be exposed publicly; production guidance provided.
- Dependency install scripts remain allowlisted in `package.json`; reviewed/updated `sharp@0.35.6`.
- Order numbers use `Math.random`; they are display identifiers, not authentication secrets, and order lookup is not public. Low risk; consider `crypto.randomUUID` if order numbers ever become access tokens.

---

## 3. Dependency audit before/after

**Before:** 21 vulnerabilities — 2 critical, 7 high, 12 moderate (production and
dev).

**After:** `npm audit` → **found 0 vulnerabilities**.

Key changes:

- `next` 16.3.8 → 16.5.3
- `zod` → 4.6.7
- `sharp` → 0.35.6
- `@mdxeditor/editor` → 4.6.4
- `react-syntax-highlighter` → 16.1.2
- `eslint-config-next` → 16.5.3
- `prisma`/`@prisma/client` → 7.10.1 (Prisma 7 stable; Prisma 8 is still a
  release candidate). Datasource URL moved from `schema.prisma` to
  `prisma.config.ts`, generator switched to `prisma-client` with output in
  `src/generated/prisma`, runtime uses `@prisma/adapter-better-sqlite3` with
  `timestampFormat: 'unixepoch-ms'` to stay compatible with existing databases
  created by Prisma 6's native SQLite driver. Added `dotenv` for CLI env loading.
  Transitive `deepmerge-ts` and `effect` advisories remain patched with npm
  overrides and are verified with `prisma validate`, `prisma generate`,
  `prisma db push`, `prisma db seed`, and `next build`.
- New dependencies: `ioredis@6.2.0` (Redis client for distributed rate
  limiting), `@prisma/adapter-better-sqlite3@7.10.1` (Prisma 7 SQLite driver
  adapter), and `dotenv` (explicit `.env` loading for Prisma CLI/seed).

`package-lock.json` is updated and should be installed with `npm ci`.

---

## 4. Verification

| Check | Result |
|-------|--------|
| `npm audit` | **0 vulnerabilities** |
| `npx tsc --noEmit` | **Pass** |
| `npm run build` | **Pass** (Next 16.5.3, TypeScript checked, all routes dynamic for nonce CSP) |
| `npm run test:security` | **31/31 pass** |
| Prisma 7 toolchain | `prisma validate` and `prisma generate` pass (with and without `.env`); `prisma db push` reports schema in sync; `prisma db seed` works on a fresh database; runtime adapter reads existing `unixepoch-ms` dates correctly |
| Standalone runtime headers | Verified: CSP with per-request nonce, HSTS, nosniff, DENY frame, Permissions-Policy, COOP/CORP, `X-Request-Id`, `RateLimit-*`; all 13 scripts nonced |
| Rate-limit smoke test | 61st request returned **429** with `Retry-After: 60` and `RateLimit-Limit: 60` (conservative fallback without Redis) |
| Fail-closed sensitive policy | `POST /api/auth/callback/credentials` without Redis returned **503** `SERVICE_UNAVAILABLE` |
| Health endpoint | `GET /api/health` returns `{ "status": "ok" }` with `Cache-Control: no-store`, no version/env/error details, and is rate limited by the `health` policy |
| Request-target guard | Path + query > 4096 chars returns **414** `URI_TOO_LONG` |
| Checkout overload guard | Per-instance `ConcurrencyGate` rejects excess concurrent checkouts fast; checkout limiter keys IP + user |

> `npm run lint` still reports pre-existing React hooks rule errors in
> `src/components/arcade/games/game-2048.tsx`, `src/components/ui/carousel.tsx`,
> and `src/hooks/use-mobile.ts`; they are unrelated to these changes and do not
> block the build.

---

## 5. Remaining risks and operator actions

1. **Rotate the exposed NaraRouter key now** and purge it from git history
   (`git filter-repo`/BFG). Treat it as compromised until rotated. Also rotate
   any credentials that were ever in `db/custom.db` if it was pushed.
2. **Provision Redis in production** (`rediss://` + ACL, private network) and
   set `REDIS_URL`; without it, sensitive policies intentionally return 503.
   Redis is a availability dependency; use managed/replicated Redis and alert
   on `rate_limit.redis_unavailable`.
3. **Deploy the edge controls**: TLS/HSTS, nginx/Caddy config, CDN/WAF rules,
   origin firewall, timeouts, body limits, bot challenges. The app-level limits
   do not replace L3/L4/L7 DDoS protection.
4. **Secrets/rotation**: set a strong `AUTH_SECRET`, rotate seed passwords, use
   secret manager, enable GitHub secret scanning/push protection.
5. **CSP style exception**: `style-src 'unsafe-inline'` remains because the
   arcade uses inline style attributes for game visuals; script execution is
   nonce + `strict-dynamic`. Refactoring styles to CSS classes/nonces would
   allow removing `unsafe-inline` later.
6. **JWT revocation**: sessions are checked against the DB in `currentUser()`
   for actions/pages, but the proxy only decodes the JWT. Ensure any future
   admin page/layout calls `requireStaff()`/`currentUser()`. Rotating
   `AUTH_SECRET` is the global kill switch.
7. **No MFA/email verification/password reset** flows exist in this snapshot;
   add them with equivalent rate limits and token hygiene if required.
8. **Auth.js v5 beta**: track releases/security advisories and upgrade when
   stable.
9. **Prisma 7 + npm overrides**: overrides pin patched `deepmerge-ts`/`effect`
   versions for `@prisma/config`; re-verify `npm audit` when upgrading Prisma or
   removing overrides. If moving to PostgreSQL, switch the schema provider and
   runtime to `@prisma/adapter-pg` (not bundled) and migrate existing SQLite
   `unixepoch-ms` timestamps deliberately.
10. **Tests are unit/component-level** (no live Redis/Postgres E2E in this
    environment). Add CI integration tests against real Redis and a staging
    deployment smoke test before launch.
11. **Logging pipeline**: structured JSON goes to stdout/stderr; ship to a
    SIEM/log service with retention and alerts.
12. **Client-side progress**: `localStorage` XP/coins/themes are intentionally
    client-authoritative for anonymous play and can be modified by users; no
    server payouts rely on them. If real-money or competitive leaderboards are
    added, move scoring/economy server-side.
13. **History cleanup** is not performed automatically because it rewrites all
    commits; coordinate with collaborators and force-push only after rotation.
