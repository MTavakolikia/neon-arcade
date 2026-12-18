import test from 'node:test';
import assert from 'node:assert/strict';
import { sanitizeReturnTo } from '../../src/lib/redirects';
import {
  isSafeCssBackground,
  isSafeCssColor,
  stripControlChars,
} from '../../src/lib/security/sanitization';
import {
  checkoutSchema,
  idSchema,
  passwordSchema,
  scoreSchema,
  themeSchema,
} from '../../src/lib/validation';

test('sanitizeReturnTo blocks open redirects and control characters', () => {
  const blocked = [
    'https://evil.example',
    '//evil.example',
    '/\\evil.example',
    '/%2f%2fevil.example',
    '/%5cevil.example',
    'javascript:alert(1)',
    '/foo\nbar',
    'http:/evil.example',
  ];
  for (const value of blocked) {
    assert.equal(sanitizeReturnTo(value), '/', `expected ${JSON.stringify(value)} to be blocked`);
  }

  assert.equal(sanitizeReturnTo('/admin/orders?status=PAID'), '/admin/orders?status=PAID');
  assert.equal(sanitizeReturnTo('/account#security'), '/account#security');
  assert.equal(sanitizeReturnTo(null), '/');
});

test('CSS sanitizers reject url()/script vectors and allow gradients', () => {
  assert.equal(
    isSafeCssBackground('linear-gradient(135deg,#3b0764 0%,#831843 100%)'),
    true,
  );
  assert.equal(isSafeCssBackground('url(https://evil.example/x.png)'), false);
  assert.equal(isSafeCssBackground('javascript:alert(1)'), false);
  assert.equal(isSafeCssBackground('expression(alert(1))'), false);
  assert.equal(isSafeCssBackground('@import "evil.css"'), false);
  assert.equal(isSafeCssColor('rgba(232,121,249,0.55)'), true);
  assert.equal(isSafeCssColor('url(//evil)'), false);
});

test('stripControlChars removes control characters', () => {
  assert.equal(stripControlChars(' hello\u0000world\n'), 'hello world');
});

test('boolean form fields parse "false" as false, not truthy', () => {
  const base = {
    gameId: 'memory',
    difficulty: 'normal',
    score: 100,
    won: 'false',
    xpEarned: 10,
    coinsEarned: 5,
    sessionKey: 'abc_123',
  };
  const parsed = scoreSchema.parse(base);
  assert.equal(parsed.won, false);
  assert.equal(scoreSchema.parse({ ...base, won: 'true' }).won, true);
  assert.equal(scoreSchema.safeParse({ ...base, won: 'maybe' }).success, false);
});

test('score schema rejects unknown games, oversized values and bad session keys', () => {
  const base = {
    gameId: 'memory',
    difficulty: 'normal',
    score: 100,
    won: true,
    xpEarned: 10,
    coinsEarned: 5,
    sessionKey: 'abc_123',
  };
  assert.equal(scoreSchema.safeParse({ ...base, gameId: 'evil' }).success, false);
  assert.equal(scoreSchema.safeParse({ ...base, score: 100_000_001 }).success, false);
  assert.equal(scoreSchema.safeParse({ ...base, sessionKey: '<script>' }).success, false);
});

test('checkout schema bounds cart size and validates product ids', () => {
  const valid = {
    productIds: ['poster-neon', 'mug-neon'],
    customerName: 'Ada Lovelace',
    email: 'ada@example.com',
    notes: '',
  };
  assert.equal(checkoutSchema.safeParse(valid).success, true);
  assert.equal(
    checkoutSchema.safeParse({ ...valid, productIds: Array(21).fill('poster-neon') }).success,
    false,
  );
  assert.equal(
    checkoutSchema.safeParse({ ...valid, productIds: ['../../etc/passwd'] }).success,
    false,
  );
  assert.equal(checkoutSchema.safeParse({ ...valid, productIds: [] }).success, false);
});

test('theme schema rejects unsafe CSS values', () => {
  const base = {
    id: 'evil-theme',
    name: 'Evil',
    emoji: 'x',
    css: 'linear-gradient(135deg,#000 0%,#fff 100%)',
    glow: 'rgba(0,0,0,0.5)',
    price: 10,
  };
  assert.equal(themeSchema.safeParse(base).success, true);
  assert.equal(
    themeSchema.safeParse({ ...base, css: 'url(javascript:alert(1))' }).success,
    false,
  );
  assert.equal(themeSchema.safeParse({ ...base, glow: 'expression(alert(1))' }).success, false);
});

test('id and password schemas enforce strict bounds', () => {
  assert.equal(idSchema.safeParse('cm123_abc-XYZ').success, true);
  assert.equal(idSchema.safeParse('../admin').success, false);
  assert.equal(idSchema.safeParse('x'.repeat(65)).success, false);
  assert.equal(passwordSchema.safeParse('short').success, false);
  assert.equal(passwordSchema.safeParse('a'.repeat(73)).success, false);
  assert.equal(passwordSchema.safeParse('a'.repeat(72)).success, true);
  // 19 emoji = 19 UTF-16 pairs? Each emoji is 4 UTF-8 bytes/2 code units: 76 bytes.
  assert.equal(passwordSchema.safeParse('😀'.repeat(19)).success, false);
});
