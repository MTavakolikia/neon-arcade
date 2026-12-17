import test from 'node:test';
import assert from 'node:assert/strict';
import {
  extractClientIp,
  normalizeIp,
  type HeaderLike,
} from '../../src/lib/security/ip-address';

function headers(values: Record<string, string>): HeaderLike {
  return {
    get(name: string) {
      return values[name.toLowerCase()] ?? null;
    },
  };
}

test('normalizeIp accepts and canonicalises IPv4/IPv6 forms', () => {
  assert.equal(normalizeIp('203.0.113.7'), '203.0.113.7');
  assert.equal(normalizeIp('203.0.113.7:443'), '203.0.113.7');
  assert.equal(normalizeIp('[2001:DB8::1]:443'), '2001:db8::1');
  assert.equal(normalizeIp('::ffff:198.51.100.4'), '198.51.100.4');
  assert.equal(normalizeIp('fe80::1%eth0'), 'fe80::1');
  assert.equal(normalizeIp('not-an-ip'), null);
  assert.equal(normalizeIp(''), null);
  assert.equal(normalizeIp(null), null);
});

test('extractClientIp ignores spoofed left-most X-Forwarded-For entries', () => {
  const h = headers({ 'x-forwarded-for': '1.2.3.4, 203.0.113.7' });
  assert.equal(extractClientIp(h, 1), '203.0.113.7');
  assert.equal(extractClientIp(h, 2), '1.2.3.4');
});

test('extractClientIp does not trust proxy headers with zero trusted hops', () => {
  const h = headers({
    'x-forwarded-for': '203.0.113.7',
    'x-real-ip': '203.0.113.7',
  });
  assert.equal(extractClientIp(h, 0), 'unknown');
});

test('extractClientIp falls back to x-real-ip and validates it', () => {
  assert.equal(
    extractClientIp(headers({ 'x-real-ip': '198.51.100.9' }), 1),
    '198.51.100.9',
  );
  assert.equal(
    extractClientIp(headers({ 'x-forwarded-for': 'evil', 'x-real-ip': 'nope' }), 1),
    'unknown',
  );
  assert.equal(
    extractClientIp(headers({ 'x-forwarded-for': 'unknown, 203.0.113.7' }), 1),
    '203.0.113.7',
  );
});
