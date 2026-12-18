# Security Policy — Neon Arcade

## Supported versions

Security fixes are applied to the current `main` branch. Older snapshots are
not maintained. Production deployments must track the latest release and keep
dependencies patched.

## Reporting a vulnerability

Please report suspected vulnerabilities **privately**:

- Open a draft [GitHub Security Advisory](https://github.com/MTavakolikia/neon-arcade/security/advisories/new)
  for this repository, or
- Contact the repository maintainers directly through GitHub.

Do **not** open a public issue, pull request, or discussion for a vulnerability
before a fix has been released. Include:

- A description of the issue and affected paths/versions
- Reproduction steps or a proof of concept
- Impact assessment (what an attacker could achieve)
- Any suggested remediation

We aim to acknowledge reports within 72 hours and to provide a remediation
timeline after triage.

## Security architecture

Neon Arcade is a Next.js 16 App Router application with these defence layers:

| Layer | Implementation |
|-------|----------------|
| **Edge/request hardening** | `src/proxy.ts` applies security headers, a per-request nonce-based CSP, CORS, CSRF origin checks, request body-size limits, request IDs and rate limits before requests reach pages or Server Actions. |
| **Authentication** | Auth.js v5 credentials provider with bcrypt cost 12, constant-work unknown-account path, per-account progressive lockout and per-IP/email rate limits. Sessions are JWT cookies (`HttpOnly`, `SameSite=Lax`, `Secure` in production). |
| **Authorization** | Every Server Action calls `requireAuth`, `requireRole` or `requirePermission` from `src/server/security/`, and `currentUser()` re-reads the database so suspended/deleted accounts are rejected immediately. |
| **Input validation** | Zod schemas in `src/lib/validation.ts` validate every mutation and route-handler body. Strict id, length, enum, CSS and URL checks are applied. |
| **Rate limiting** | Distributed Redis-backed sliding/fixed windows with atomic Lua scripts (`src/lib/security/rate-limit/`). Sensitive policies fail closed if Redis is unavailable. See [`docs/rate-limiting.md`](docs/rate-limiting.md). |
| **Output/UI safety** | CSP nonce + `strict-dynamic`, no `dangerouslyAllowSVG`, CSS sanitisation for admin themes and chart styles, open-redirect-safe return paths. |
| **Resource protection** | 1 MiB body limit, 4 KiB request-target limit, per-policy rate limits, fail-fast per-instance checkout concurrency gate and transactional stock updates. |
| **Health/monitoring** | `GET /api/health` returns only `{ status }` (ok/degraded/unhealthy) with DB/Redis timeout checks and `no-store`; structured JSON security/audit logs redact sensitive fields and hash IPs. |
| **Dependencies** | `npm audit` is clean; exact transitive overrides pin patched versions of `deepmerge-ts` and `effect`. |

For deployment hardening (Redis, reverse proxy, CDN/WAF, TLS, secret rotation,
database), see [`SECURITY_DEPLOYMENT.md`](SECURITY_DEPLOYMENT.md). The full
assessment is in [`SECURITY_AUDIT.md`](SECURITY_AUDIT.md).

## Secrets

- Never commit real secrets. `.env*` is ignored; `.env.example` documents the
  required variables.
- `AUTH_SECRET` must be at least 32 characters (generate with
  `openssl rand -base64 48`).
- Database seed passwords come only from `SEED_*_PASSWORD` environment
  variables; there is no default demo password.
- Rotate any credential that has ever been committed. See the rotation
  procedure in `SECURITY_DEPLOYMENT.md`.

## Dependency management

- Run `npm audit` and `npm run test:security` before every release.
- Keep `next`, `zod`, `sharp`, Auth.js, Prisma and Redis client patched.
- Use `npm ci` in CI/production and commit `package-lock.json`.
- Review new dependencies for maintenance and install scripts (`allowScripts`
  in `package.json`).

## Testing

```bash
npm run test:security   # rate limiting, IP spoofing, CSRF, SSRF, validation, authz
npm run lint
npx tsc --noEmit
npm run build
```

Security tests cover:

- Trusted-proxy IP extraction and X-Forwarded-For spoofing resistance
- Rate-limit thresholds, multi-dimensional identifiers, 429 + `Retry-After`
- Redis-failure behaviour (fail-closed vs conservative memory fallback)
- Auth lockout/backoff and reset on success
- CSRF/origin enforcement and open-redirect sanitisation
- Input schema limits, CSS sanitisation, SSRF address blocking
- Role/permission helpers and safe error envelopes
- Startup environment validation

## Out of scope / known design choices

- Arcade XP, coins and unlocked themes are stored in browser `localStorage` for
  anonymous play; they are not authoritative and can be edited by the player.
  Server-side actions never pay out XP/coins from client-supplied scores.
- Admin UI pages are not part of this repository snapshot, but all admin
  Server Actions are independently authenticated and authorized.
