// ─── Neon Arcade · Rate limit policies ────────────────────────────────────────
// Each policy has its own limit, window and identifier dimensions. Sensitive
// policies fail closed when Redis is unavailable; general traffic falls back to
// a conservative in-memory limiter and logs the incident.

import type { RateLimitPolicy } from './types';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

export const RATE_LIMIT_POLICIES = {
  generalPage: {
    name: 'generalPage',
    limit: 120,
    windowMs: MINUTE,
    dimensions: ['ip'],
    failureMode: 'memory',
    description: 'General page navigation per IP.',
  },
  generalApi: {
    name: 'generalApi',
    limit: 60,
    windowMs: MINUTE,
    dimensions: ['ip'],
    failureMode: 'memory',
    description: 'General public API requests per IP.',
  },
  search: {
    name: 'search',
    limit: 30,
    windowMs: MINUTE,
    dimensions: ['ip'],
    failureMode: 'memory',
    description: 'Search endpoints per IP.',
  },
  authLogin: {
    name: 'authLogin',
    limit: 5,
    windowMs: 15 * MINUTE,
    dimensions: ['ip', 'email'],
    failureMode: 'closed',
    description: 'Sign-in attempts per IP and per account email.',
  },
  passwordReset: {
    name: 'passwordReset',
    limit: 3,
    windowMs: HOUR,
    dimensions: ['ip'],
    failureMode: 'closed',
    description: 'Password reset requests per IP.',
  },
  authRegister: {
    name: 'authRegister',
    limit: 5,
    windowMs: HOUR,
    dimensions: ['ip'],
    failureMode: 'closed',
    description: 'Account registrations per IP.',
  },
  otpVerify: {
    name: 'otpVerify',
    limit: 5,
    windowMs: 10 * MINUTE,
    dimensions: ['ip', 'user'],
    failureMode: 'closed',
    description: 'OTP verification attempts.',
  },
  contactForm: {
    name: 'contactForm',
    limit: 5,
    windowMs: HOUR,
    dimensions: ['ip'],
    failureMode: 'memory',
    description: 'Contact form submissions per IP.',
  },
  expensiveAi: {
    name: 'expensiveAi',
    limit: 5,
    windowMs: MINUTE,
    dimensions: ['ip', 'user'],
    failureMode: 'closed',
    description: 'Expensive AI / external-API operations.',
  },
  fileUpload: {
    name: 'fileUpload',
    limit: 10,
    windowMs: HOUR,
    dimensions: ['ip', 'user'],
    failureMode: 'closed',
    description: 'File uploads.',
  },
  accountSensitive: {
    name: 'accountSensitive',
    limit: 10,
    windowMs: MINUTE,
    dimensions: ['user', 'ip'],
    failureMode: 'closed',
    description: 'Sensitive account operations.',
  },
  passwordChange: {
    name: 'passwordChange',
    limit: 5,
    windowMs: 15 * MINUTE,
    dimensions: ['user', 'ip'],
    failureMode: 'closed',
    description: 'Password change attempts.',
  },
  authApi: {
    name: 'authApi',
    limit: 30,
    windowMs: MINUTE,
    dimensions: ['ip'],
    failureMode: 'memory',
    description: 'Auth.js API route requests per IP.',
  },
  serverAction: {
    name: 'serverAction',
    limit: 60,
    windowMs: MINUTE,
    dimensions: ['ip'],
    failureMode: 'memory',
    description: 'All Server Action requests per IP (general flood guard).',
  },
  scoreSubmit: {
    name: 'scoreSubmit',
    limit: 30,
    windowMs: MINUTE,
    dimensions: ['ip', 'user'],
    failureMode: 'memory',
    description: 'Anonymous score telemetry submissions.',
  },
  checkout: {
    name: 'checkout',
    limit: 5,
    windowMs: HOUR,
    dimensions: ['ip', 'user'],
    failureMode: 'closed',
    description: 'Guest checkout submissions.',
  },
  adminAction: {
    name: 'adminAction',
    limit: 120,
    windowMs: MINUTE,
    dimensions: ['user', 'ip'],
    failureMode: 'memory',
    description: 'Authenticated staff mutations.',
  },
  health: {
    name: 'health',
    limit: 60,
    windowMs: MINUTE,
    dimensions: ['ip'],
    failureMode: 'memory',
    description: 'Health-check endpoint per IP.',
  },
} as const satisfies Record<string, RateLimitPolicy>;

export type RateLimitPolicyName = keyof typeof RATE_LIMIT_POLICIES;

// Progressive lockout after repeated credential failures.
export const AUTH_BACKOFF = {
  threshold: 5,
  baseLockMs: 60_000,
  maxLockMs: 15 * 60_000,
  failureTtlMs: 24 * HOUR,
} as const;
