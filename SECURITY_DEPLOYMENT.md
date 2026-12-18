# Security Deployment Guide — Neon Arcade

This guide covers production hardening for the Next.js app, Redis rate-limit
store, reverse proxy, CDN/WAF, secrets, and database. The app itself also
applies headers, CSP, CSRF checks and rate limits (see `src/proxy.ts`), but
defence in depth requires the infrastructure controls below.

---

## 1. Environment variables

Copy `.env.example` and populate via your orchestrator's secret manager. Never
commit real values.

| Variable | Required | Notes |
|----------|----------|-------|
| `DATABASE_URL` | Yes | SQLite dev default is `file:./db/custom.db` (relative to project root). PostgreSQL with TLS in production; least-privilege app user. |
| `AUTH_SECRET` | Yes | ≥32 chars, `openssl rand -base64 48`. Rotating invalidates sessions. |
| `AUTH_TRUST_HOST` | Yes behind proxy | `true` only when a trusted reverse proxy sets `Host`/`X-Forwarded-*`. |
| `APP_ORIGIN` | Recommended | Canonical HTTPS origin, e.g. `https://arcade.example.com`. |
| `ALLOWED_ORIGINS` | Optional | Comma-separated extra origins for CORS/Server Actions. No wildcards. |
| `REDIS_URL` | Yes (production) | Prefer `rediss://` with ACL/password. |
| `TRUSTED_PROXY_HOPS` | Yes | Number of proxies you control that append `X-Forwarded-For`: `1` for nginx/Caddy directly in front, `2` for CDN + proxy. Never higher than actual hops. |
| `RATE_LIMIT_FAILURE_MODE` | Recommended | `closed` in production (sensitive endpoints return 503 if Redis is down). |
| `MAX_REQUEST_BODY_BYTES` | Optional | Default `1048576` (1 MiB). Also set proxy `client_max_body_size`. |
| `MAX_URL_LENGTH` | Optional | Default `4096` characters for path + query; longer requests get `414`. |
| `MAX_CONCURRENT_CHECKOUTS` | Optional | Default `8` concurrent checkout transactions per app instance (fail-fast overload guard; complements Redis limits). |
| `SECURITY_FAIL_FAST` | Optional | `true` aborts production startup when critical env validation fails. |
| `SEED_ADMIN_PASSWORD`, `SEED_EDITOR_PASSWORD`, `SEED_PLAYER_PASSWORD` | Only for seeding | 12–72 chars. Never use demo/default passwords. |

Startup logs structured `security.env_warning` / `security.env_error` events.
Verify there are no `security.env_error` lines before exposing traffic.

---

## 2. Secrets and credential rotation

### 2.1 Exposed provider key (mandatory)

A NaraRouter API key was previously committed in `opencode.json` and remains
in git history. The working tree now uses `{env:NARAROUTER_API_KEY}`.

1. **Revoke and rotate the key immediately** in the NaraRouter dashboard.
2. Store the new key in your local environment / secret manager, never in git.
3. Purge the secret from git history before pushing/forking widely. Example
   with `git filter-repo` (coordinate with collaborators, force-push only after
   review) or BFG Repo-Cleaner:
   ```bash
   git filter-repo --path opencode.json --invert-paths
   # or replace the old key literal using a filter-repo replace-text file
   ```
   Rotating the key is still required even after history rewrite.
4. Enable GitHub secret scanning / push protection and audit fork/CI logs for
   the old key.
5. If the repository was ever public with the key, treat any associated
   account/billing as compromised until audited.

### 2.2 Application secrets

- **`AUTH_SECRET`**: rotate with `openssl rand -base64 48`; deploy to all
  instances atomically. Rotation signs out every user.
- **Seed passwords**: set unique strong values for each environment; do not
  re-use across environments. Seeding is a deployment/admin step only.
- **Redis password/ACL**: rotate with `ACL SETUSER` and update `REDIS_URL` in
  the secret manager; restart app instances one at a time.
- **Database credentials**: rotate via your database provider; use short-lived
  credentials where supported.
- **`NARAROUTER_API_KEY`**: local tooling only; never required by the app.

### 2.3 What is ignored

- `.env*` (except `.env.example`)
- `db/*.db`, `db/*.db-journal` (SQLite files contain password hashes; the old
  committed `db/custom.db` was removed from tracking — purge history as needed)
- `.next/`, logs, `node_modules/`

---

## 3. Redis hardening

The rate limiter needs Redis with atomic Lua (`EVAL`). See
[`docs/rate-limiting.md`](../docs/rate-limiting.md) for full config.

Minimum production requirements:

- Private network only; firewall port 6379/6380 from the internet.
- TLS (`rediss://`) and authentication (ACL user limited to `rl:*` and
  `auth:*` keys and required commands).
- `maxmemory` with `maxmemory-policy noeviction` so lock writes fail closed
  instead of being silently evicted; monitor memory.
- Disable `FLUSHALL`, `FLUSHDB`, `CONFIG`, `KEYS`, `DEBUG`; keep `EVAL`.
- No public persistence required; if enabling persistence, encrypt disks and
  restrict access.
- Health-check Redis and alert on `rate_limit.redis_unavailable`,
  `rate_limit.redis_connection_error`, latency, memory and evictions.

Example `redis.conf` and ACL:

```conf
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
ACL SETUSER arcade on >STRONG_PASSWORD ~rl:* ~auth:* +eval +incr +pexpire +pttl +get +set +del +ping
```

Use `REDIS_URL=rediss://arcade:STRONG_PASSWORD@redis.internal:6380/0`.

---

## 4. Reverse proxy (nginx)

Terminate TLS at the proxy, restrict the origin to the proxy's IP, and set
request timeouts and body limits. The app also enforces limits; this protects
Node from slowloris and oversized uploads.

```nginx
# /etc/nginx/conf.d/neon-arcade.conf
limit_req_zone $binary_remote_addr zone=arcade_general:10m rate=20r/s;
limit_conn_zone $binary_remote_addr zone=arcade_conn:10m;

upstream neon_arcade {
    server 127.0.0.1:3000;
    keepalive 32;
}

server {
    listen 443 ssl http2;
    server_name arcade.example.com;

    ssl_certificate     /etc/letsencrypt/live/arcade.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/arcade.example.com/privkey.pem;
    ssl_protocols TLSv1.2 TLSv1.3;
    ssl_prefer_server_ciphers off;
    ssl_session_tickets off;

    # Security headers (app also sets these; keep consistent at edge)
    add_header Strict-Transport-Security "max-age=63072000; includeSubDomains; preload" always;
    add_header X-Content-Type-Options "nosniff" always;
    add_header X-Frame-Options "DENY" always;
    add_header Referrer-Policy "strict-origin-when-cross-origin" always;
    add_header Permissions-Policy "camera=(), microphone=(), geolocation=(), payment=(), usb=()" always;

    client_max_body_size 1m;
    client_body_timeout 10s;
    client_header_timeout 10s;
    keepalive_timeout 20s;
    send_timeout 15s;

    limit_conn arcade_conn 30;
    limit_req zone=arcade_general burst=60 nodelay;

    location / {
        proxy_pass http://neon_arcade;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header X-Forwarded-Host $host;
        proxy_set_header Connection "";

        proxy_connect_timeout 5s;
        proxy_send_timeout 15s;
        proxy_read_timeout 15s;
        proxy_buffering on;
    }

    # Optional: deny direct access to source maps if ever generated
    location ~* \.map$ { return 404; }
}

server {
    listen 80;
    server_name arcade.example.com;
    return 301 https://$host$request_uri;
}
```

Notes:

- If you run behind a CDN, **only allow the CDN IP ranges** to reach nginx
  (security group / `allow`/`deny`), use nginx `real_ip_header` with the CDN
  module, and set `TRUSTED_PROXY_HOPS=2`.
- Keep `X-Forwarded-For $proxy_add_x_forwarded_for` at the edge only if you
  control the full chain; if the CDN already set it, configure real-IP
  recovery and ensure the app's `TRUSTED_PROXY_HOPS` matches the number of
  proxies appending to the header. Never expose Next.js directly on `:3000`.
- Ensure `AUTH_TRUST_HOST=true` and `APP_ORIGIN=https://arcade.example.com`.

### Development Caddyfile

The existing `Caddyfile` forwards `X-Forwarded-For`/`X-Real-IP` for local
preview. Do not expose its `XTransformPort` query behavior publicly; use the
nginx-style production configuration (or a restricted Caddy config without the
port-query matcher) for production.

Example production Caddy block:

```caddyfile
arcade.example.com {
    encode zstd gzip
    request_body {
        max_size 1MB
    }
    header {
        Strict-Transport-Security "max-age=63072000; includeSubDomains; preload"
        X-Content-Type-Options nosniff
        X-Frame-Options DENY
        Referrer-Policy strict-origin-when-cross-origin
        -Server
    }
    reverse_proxy 127.0.0.1:3000 {
        header_up Host {host}
        header_up X-Real-IP {remote_host}
        header_up X-Forwarded-For {remote_host}
        header_up X-Forwarded-Proto {scheme}
        transport http {
            dial_timeout 5s
            read_timeout 15s
            write_timeout 15s
        }
    }
}
```

---

## 5. CDN / WAF

Use a CDN/WAF (Cloudflare, Fastly, AWS WAF/CloudFront, etc.) in front of the
reverse proxy:

- **TLS**: enforce HTTPS, HSTS, TLS 1.2+, modern ciphers, OCSP stapling.
- **DDoS**: enable L3/L4/L7 DDoS protection and bot management.
- **WAF managed rules**: OWASP CRS / provider managed rules; block path
  traversal, SQLi/XSS probes, known bad user agents, and unexpected methods
  (`TRACE`, `CONNECT`).
- **Rate limits at edge** (coarse):
  - `POST /login`, `/register`, `/api/auth/*`: aggressive challenge/limit by IP
    and JA3/bot score (e.g. 10 req/min/IP, challenge on anomaly).
  - `POST /` with `Next-Action` header: 60 req/min/IP burst.
  - All other paths: volumetric limit per IP (e.g. 300 req/min).
  - Add a rule to block requests with `Content-Length` > 1 MiB and missing/
    invalid `Content-Type` for JSON APIs.
- **Timeouts**: origin connect 5s, read 15s; enable retry/fallback only for
  idempotent GETs.
- **Caching**: cache only static assets (`/_next/static/*`, images/fonts);
  bypass cache for `/api/*`, authenticated cookies, and Server Action POSTs.
- **Origin protection**: firewall origin to CDN IPs only; use authenticated
  origin pulls (Cloudflare Tunnel / AWS VPC origin / mTLS) so attackers cannot
  bypass WAF and hit nginx/Next directly.
- **Bot challenges**: challenge `/login` and `/register` on suspicious scores;
  keep accessibility fallback for legitimate users.
- **Logging**: ship WAF/CDN logs to SIEM; alert on spikes in 403/429/503 and
  credential-stuffing patterns.

---

## 6. Database

- Prisma 7 reads the datasource URL from `prisma.config.ts` (not
  `schema.prisma`) and does not load `.env` automatically; the config imports
  `dotenv/config`. The runtime uses a driver adapter
  (`@prisma/adapter-better-sqlite3` for local SQLite, with
  `timestampFormat: 'unixepoch-ms'` for Prisma 6 database compatibility).
  `npm run build`/`npm run dev` run `prisma generate` automatically and the
  generated client lives in `src/generated/prisma` (ignored by git). For
  PostgreSQL, install `@prisma/adapter-pg`, switch the schema provider, and
  configure the adapter in `src/lib/db.ts`/`prisma/seed.ts`.
- Move from SQLite to PostgreSQL for multi-instance production.
- Require TLS, use a least-privilege app role (DML only, no DDL), and run
  migrations from a separate privileged CI step (`prisma migrate deploy`).
- Do not commit database files; `db/*.db` is ignored. The previously tracked
  `db/custom.db` was untracked; treat its hashes as exposed if it was pushed
  and rotate any seeded passwords.
- Back up regularly, encrypt backups, and test restores.
- Keep `DATABASE_URL` in the secret manager; never log it.
- Server Actions use bounded Zod inputs and transactional checkout stock
  decrements (`db.$transaction` with `timeout: 5000`, `maxWait: 2000`). For
  PostgreSQL, also set `statement_timeout` on the app role (e.g. `5s`) and
  connection pool limits.
- Consider read replicas/connection pooler (PgBouncer) for scale; apply
  timeouts at the pooler as well.

---

## 7. Application process

- Run the standalone build (`.next/standalone/server.js`) as a non-root user in
  a container or systemd unit with a read-only root filesystem where possible.
- Set `NODE_ENV=production`, bind only to localhost/private interface
  (`HOSTNAME=127.0.0.1`), and run multiple instances behind the proxy.
- Resource limits: memory/CPU limits, `ulimit -n`, restart policies.
- Do not run `npm run dev` or expose `Caddyfile`'s `XTransformPort` behavior in
  production.
- Keep Node.js on a supported LTS release and rebuild the image on base-image
  security updates.
- Use the standalone traced output (includes the generated Prisma client and
  `better-sqlite3` native binding) built with dev dependencies available so
  `prisma generate` can run. Do not deploy with `npm ci --omit=dev` on raw
  source without a prior build. Verify `npm audit` is clean in CI.
- Disable build-time type-error suppression (now fixed:
  `typescript.ignoreBuildErrors` is `false`).
- Rotate `AUTH_SECRET` on suspected compromise; rotating invalidates all JWTs.

---

## 8. Monitoring, logging, and incident response

Structured security events are emitted as JSON to stdout/stderr:

- `security.env_warning` / `security.env_error`
- `rate_limit.exceeded`, `rate_limit.redis_unavailable`,
  `rate_limit.redis_connection_error`, `rate_limit.internal_error`
- `csrf.origin_rejected`, `request.body_too_large`
- `auth.login_failed`, `auth.login_locked`, `auth.login_rate_limited`,
  `auth.registered`, `auth.register_conflict`, `auth.password_changed`
- `audit.<action>` for admin mutations and checkout (actor id, target id,
  request id, hashed IP)

Recommended alerts:

- Any `security.env_error` or `rate_limit.redis_unavailable` in production
- Spike in `csrf.origin_rejected`, `auth.login_failed`/`locked`, or 4xx/5xx
- Audit events outside expected admin working hours or unusual target IDs
- WAF/CDN 429/403 spikes and origin 5xx/latency

Incident response checklist:

1. Contain: block offending IPs/ASNs at CDN/WAF, disable compromised accounts
   (`SUSPENDED`), rotate exposed secrets (`AUTH_SECRET`, Redis, DB, provider
   keys).
2. Preserve logs (structured security logs, proxy/CDN logs, audit trail).
3. Patch and redeploy; verify `npm audit`, `npm run test:security`, build.
4. Notify affected users/authorities as required by policy/law.
5. Post-incident review: add regression test and update this guide.

---

## 9. Production readiness checklist

- [ ] `AUTH_SECRET` ≥32 chars from secret manager; not committed
- [ ] `REDIS_URL` uses TLS + ACL; private network; `maxmemory-policy noeviction`
- [ ] `TRUSTED_PROXY_HOPS` matches real proxy chain; origin not publicly exposed
- [ ] `APP_ORIGIN` and `ALLOWED_ORIGINS` set; `AUTH_TRUST_HOST=true`
- [ ] TLS/HSTS at edge; HTTP redirected to HTTPS
- [ ] `client_max_body_size`/WAF body limit ≤ 1 MiB; timeouts configured
- [ ] CDN/WAF managed rules + rate limits + bot challenges on auth endpoints
- [ ] `npm audit` reports 0 vulnerabilities
- [ ] `npm run test:security`, `npx tsc --noEmit`, `npm run build` pass in CI
- [ ] Old NaraRouter key revoked and git history purged; `db/custom.db` not tracked
- [ ] Structured logs shipped and alerts configured
- [ ] Database backups encrypted and restore tested; least-privilege DB role
- [ ] `SECURITY_FAIL_FAST=true` enabled after env is validated
