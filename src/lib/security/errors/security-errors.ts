// ─── Neon Arcade · Security error types ───────────────────────────────────────

export class SecurityError extends Error {
  readonly code: string;
  readonly status: number;
  readonly retryAfterSec?: number;

  constructor(code: string, message: string, status: number, retryAfterSec?: number) {
    super(message);
    this.name = 'SecurityError';
    this.code = code;
    this.status = status;
    this.retryAfterSec = retryAfterSec;
  }
}

export class RateLimitError extends SecurityError {
  constructor(retryAfterSec: number, message = 'Too many requests. Please try again later.') {
    super('RATE_LIMITED', message, 429, retryAfterSec);
    this.name = 'RateLimitError';
  }
}

export class UnauthorizedError extends SecurityError {
  constructor(message = 'Authentication required.') {
    super('UNAUTHORIZED', message, 401);
    this.name = 'UnauthorizedError';
  }
}

export class ForbiddenError extends SecurityError {
  constructor(message = 'You do not have permission to perform this action.') {
    super('FORBIDDEN', message, 403);
    this.name = 'ForbiddenError';
  }
}

export type SafeErrorBody = {
  error: { code: string; message: string };
};

/** Convert any thrown error into a sanitised client-facing payload. */
export function toSafeErrorResponse(error: unknown): {
  status: number;
  body: SafeErrorBody;
  headers: Record<string, string>;
} {
  if (error instanceof SecurityError) {
    return {
      status: error.status,
      body: { error: { code: error.code, message: error.message } },
      headers: error.retryAfterSec ? { 'Retry-After': String(error.retryAfterSec) } : {},
    };
  }

  return {
    status: 500,
    body: { error: { code: 'INTERNAL_ERROR', message: 'Something went wrong. Please try again.' } },
    headers: {},
  };
}
