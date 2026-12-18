import test from 'node:test';
import assert from 'node:assert/strict';
import { assertSafeOutboundUrl, isBlockedIp } from '../../src/lib/security/ssrf';
import { CAN } from '../../src/lib/constants';
import { hasRole } from '../../src/server/security/require-role';
import { parseFormData, readJsonBody } from '../../src/server/security/validate-request';
import { z } from 'zod';
import { NextRequest } from 'next/server';
import { isTrustedOrigin, isTrustedStateChangingRequest } from '../../src/lib/security/csrf';
import {
  RateLimitError,
  UnauthorizedError,
  toSafeErrorResponse,
} from '../../src/lib/security/errors/security-errors';
import { validateSecurityEnv, isRequestTargetTooLong } from '../../src/lib/security/config';
import { ConcurrencyGate } from '../../src/server/security/concurrency';

test('SSRF guard blocks private, loopback, link-local and metadata addresses', () => {
  const blocked = [
    '127.0.0.1',
    '10.1.2.3',
    '172.16.0.1',
    '192.168.1.1',
    '169.254.169.254',
    '100.64.0.1',
    '0.0.0.0',
    '::1',
    '::',
    'fc00::1',
    'fd12::1',
    'fe80::1',
    '::ffff:127.0.0.1',
  ];
  for (const ip of blocked) assert.equal(isBlockedIp(ip), true, `${ip} should be blocked`);
  assert.equal(isBlockedIp('8.8.8.8'), false);
  assert.equal(isBlockedIp('93.184.216.34'), false);
  assert.equal(isBlockedIp('2606:4700:4700::1111'), false);
});

test('assertSafeOutboundUrl rejects unsafe schemes, credentials and hosts', async () => {
  await assert.rejects(() => assertSafeOutboundUrl('file:///etc/passwd'));
  await assert.rejects(() => assertSafeOutboundUrl('http://example.com'));
  await assert.rejects(() => assertSafeOutboundUrl('https://user:pass@example.com'));
  await assert.rejects(() => assertSafeOutboundUrl('https://localhost/admin'));
  await assert.rejects(() => assertSafeOutboundUrl('https://169.254.169.254/latest/meta-data'));
  await assert.rejects(() => assertSafeOutboundUrl('https://10.0.0.5/internal'));

  const ok = await assertSafeOutboundUrl('https://93.184.216.34/resource');
  assert.equal(ok.url.hostname, '93.184.216.34');
});

test('action authorization helpers enforce role hierarchy and permissions', () => {
  assert.equal(hasRole({ role: 'ADMIN' }, 'EDITOR'), true);
  assert.equal(hasRole({ role: 'EDITOR' }, 'ADMIN'), false);
  assert.equal(hasRole({ role: 'PLAYER' }, 'EDITOR'), false);
  assert.equal(hasRole(null, 'PLAYER'), false);

  assert.equal(CAN.manageUsers('ADMIN'), true);
  assert.equal(CAN.manageUsers('EDITOR'), false);
  assert.equal(CAN.manageUsers('PLAYER'), false);
  assert.equal(CAN.managePosts('EDITOR'), true);
  assert.equal(CAN.managePosts('PLAYER'), false);
  assert.equal(CAN.manageOrders('ADMIN'), true);
  assert.equal(CAN.manageOrders('EDITOR'), false);
});

test('parseFormData returns field errors for invalid payloads', () => {
  const schema = z.object({ name: z.string().min(3) });
  assert.equal(parseFormData(schema, { name: 'ok' }).ok, false);
  const valid = parseFormData(schema, { name: 'valid' });
  assert.equal(valid.ok, true);
  if (valid.ok) assert.equal(valid.data.name, 'valid');
});

test('readJsonBody enforces content type, size and schema', async () => {
  const schema = z.object({ value: z.string().max(10) });

  const wrongType = new Request('http://localhost/api/x', {
    method: 'POST',
    headers: { 'content-type': 'text/plain' },
    body: '{}',
  });
  const wrongTypeResult = await readJsonBody(wrongType, schema);
  assert.equal(wrongTypeResult.ok, false);
  if (!wrongTypeResult.ok) assert.equal(wrongTypeResult.status, 415);

  const oversized = new Request('http://localhost/api/x', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'content-length': '999999' },
    body: '{}',
  });
  const oversizedResult = await readJsonBody(oversized, schema, 100);
  assert.equal(oversizedResult.ok, false);
  if (!oversizedResult.ok) assert.equal(oversizedResult.status, 413);

  const malformed = new Request('http://localhost/api/x', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{',
  });
  const malformedResult = await readJsonBody(malformed, schema);
  assert.equal(malformedResult.ok, false);
  if (!malformedResult.ok) assert.equal(malformedResult.status, 400);

  const invalid = new Request('http://localhost/api/x', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ value: 'x'.repeat(50) }),
  });
  const invalidResult = await readJsonBody(invalid, schema);
  assert.equal(invalidResult.ok, false);
  if (!invalidResult.ok) assert.equal(invalidResult.status, 422);

  const valid = new Request('http://localhost/api/x', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ value: 'hello' }),
  });
  const validResult = await readJsonBody(valid, schema);
  assert.equal(validResult.ok, true);
  if (validResult.ok) assert.equal(validResult.data.value, 'hello');
});

test('CSRF checks reject cross-origin state-changing requests', () => {
  assert.equal(isTrustedOrigin('https://arcade.example', 'arcade.example', 'https://arcade.example'), true);
  assert.equal(isTrustedOrigin('https://evil.example', 'arcade.example', 'https://arcade.example'), false);
  assert.equal(isTrustedOrigin('null', 'arcade.example', 'https://arcade.example'), false);

  const evil = new NextRequest('http://localhost/api/action', {
    method: 'POST',
    headers: { origin: 'https://evil.example', host: 'localhost' },
  });
  assert.equal(isTrustedStateChangingRequest(evil), false);

  const sameOrigin = new NextRequest('http://localhost/api/action', {
    method: 'POST',
    headers: { origin: 'http://localhost', host: 'localhost' },
  });
  assert.equal(isTrustedStateChangingRequest(sameOrigin), true);

  const getRequest = new NextRequest('http://localhost/api/action', {
    method: 'GET',
    headers: { origin: 'https://evil.example', host: 'localhost' },
  });
  assert.equal(isTrustedStateChangingRequest(getRequest), true);
});

test('safe error responses never leak internal error details', () => {
  const internal = toSafeErrorResponse(new Error('SQLITE_BUSY: database is locked at /srv/app/db'));
  assert.equal(internal.status, 500);
  assert.equal(internal.body.error.code, 'INTERNAL_ERROR');
  assert.ok(!internal.body.error.message.includes('SQLITE'));

  const limited = toSafeErrorResponse(new RateLimitError(42));
  assert.equal(limited.status, 429);
  assert.equal(limited.headers['Retry-After'], '42');

  const unauthorized = toSafeErrorResponse(new UnauthorizedError());
  assert.equal(unauthorized.status, 401);
});

test('request-target length guard rejects oversized path/query strings', () => {
  assert.equal(isRequestTargetTooLong('/api/health', 4096), false);
  assert.equal(isRequestTargetTooLong(`/?q=${'a'.repeat(4096)}`, 4096), true);
  assert.equal(isRequestTargetTooLong('/x'.repeat(3000)), true);
});

test('ConcurrencyGate caps concurrent expensive operations and releases permits', async () => {
  const gate = new ConcurrencyGate(2);
  const release1 = gate.tryAcquire();
  const release2 = gate.tryAcquire();
  assert.ok(release1);
  assert.ok(release2);
  assert.equal(gate.activeCount, 2);
  assert.equal(gate.tryAcquire(), null);

  // Double release must not create extra capacity.
  release1();
  release1();
  assert.equal(gate.activeCount, 1);

  const busy = await gate.run(async () => 'ok');
  assert.equal(busy.ok, true);
  const release3 = gate.tryAcquire();
  assert.ok(release3);
  assert.deepEqual(await gate.run(async () => 'nope'), { ok: false, reason: 'busy' });
  release2();
  release3();
  assert.equal(gate.activeCount, 0);
});

test('environment validation reports missing secrets and production Redis', () => {
  const saved = {
    NODE_ENV: process.env.NODE_ENV,
    AUTH_SECRET: process.env.AUTH_SECRET,
    DATABASE_URL: process.env.DATABASE_URL,
    REDIS_URL: process.env.REDIS_URL,
  };

  const env = process.env as Record<string, string | undefined>;
  try {
    env.NODE_ENV = 'development';
    delete process.env.AUTH_SECRET;
    delete process.env.DATABASE_URL;
    delete process.env.REDIS_URL;
    const dev = validateSecurityEnv();
    assert.equal(dev.ok, false);
    assert.ok(dev.errors.some((e) => e.includes('AUTH_SECRET')));
    assert.ok(dev.errors.some((e) => e.includes('DATABASE_URL')));

    process.env.AUTH_SECRET = 'a'.repeat(48);
    process.env.DATABASE_URL = 'file:./db/custom.db';
    assert.equal(validateSecurityEnv().ok, true);

    env.NODE_ENV = 'production';
    const prod = validateSecurityEnv();
    assert.equal(prod.ok, false);
    assert.ok(prod.errors.some((e) => e.includes('REDIS_URL')));

    process.env.REDIS_URL = 'rediss://:secret@redis.internal:6380/0';
    assert.equal(validateSecurityEnv().ok, true);
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});
