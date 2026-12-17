// ─── Neon Arcade · Request validation helpers ─────────────────────────────────
// Server Actions and Route Handlers share these parsers so every entry point
// validates input, content type and body size the same way.

import type { z } from 'zod';
import { fail, fieldErrorsFrom, type ActionResult } from '@/lib/action-result';

export type ParseResult<T> =
  | { ok: true; data: T }
  | { ok: false; result: ActionResult<never> };

/** Validate an already-extracted FormData object with a Zod schema. */
export function parseFormData<T extends z.ZodTypeAny>(
  schema: T,
  input: Record<string, unknown>,
): ParseResult<z.infer<T>> {
  const parsed = schema.safeParse(input);
  if (!parsed.success) {
    return { ok: false, result: fail('Check the highlighted fields.', fieldErrorsFrom(parsed.error)) };
  }
  return { ok: true, data: parsed.data };
}

export type JsonParseResult<T> =
  | { ok: true; data: T }
  | { ok: false; status: number; message: string; errors?: Record<string, string> };

function hasJsonContentType(request: Request): boolean {
  const contentType = request.headers.get('content-type') ?? '';
  return contentType.toLowerCase().split(';')[0].trim() === 'application/json';
}

async function readBodyWithLimit(request: Request, maxBytes: number): Promise<string | null> {
  const contentLength = Number(request.headers.get('content-length') ?? '');
  if (Number.isFinite(contentLength) && contentLength > maxBytes) return null;

  if (!request.body) return '';

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(merged);
}

/** Validate a JSON route-handler body with a size limit and schema. */
export async function readJsonBody<T extends z.ZodTypeAny>(
  request: Request,
  schema: T,
  maxBytes = 64 * 1024,
): Promise<JsonParseResult<z.infer<T>>> {
  if (!hasJsonContentType(request)) {
    return { ok: false, status: 415, message: 'Unsupported media type. Send application/json.' };
  }

  const raw = await readBodyWithLimit(request, maxBytes);
  if (raw === null) {
    return { ok: false, status: 413, message: 'Request body is too large.' };
  }

  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return { ok: false, status: 400, message: 'Malformed JSON body.' };
  }

  const parsed = schema.safeParse(json);
  if (!parsed.success) {
    return {
      ok: false,
      status: 422,
      message: 'Check the highlighted fields.',
      errors: fieldErrorsFrom(parsed.error),
    };
  }

  return { ok: true, data: parsed.data };
}
