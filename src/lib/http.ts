import { NextResponse } from 'next/server';
import { BookingError, isBookingError } from './errors';

/**
 * One place that turns a thrown error into a response, so no route handler has
 * to decide what status code a domain failure deserves. Unknown errors are
 * logged and flattened to a 500 rather than leaking a stack trace to a parent.
 */
export function errorResponse(error: unknown): NextResponse {
  if (isBookingError(error)) {
    return NextResponse.json(
      { error: { code: error.code, message: error.message, ...error.details } },
      { status: error.httpStatus },
    );
  }

  console.error('[unhandled]', error);
  return NextResponse.json(
    { error: { code: 'internal_error', message: 'Something went wrong.' } },
    { status: 500 },
  );
}

export async function readJson<T>(request: Request): Promise<T> {
  try {
    return (await request.json()) as T;
  } catch {
    throw new BookingError('invalid_request', 'Request body must be valid JSON.');
  }
}

export function requireString(
  body: Record<string, unknown>,
  field: string,
): string {
  const value = body[field];
  if (typeof value !== 'string' || value.trim() === '') {
    throw new BookingError('invalid_request', `"${field}" is required.`, { field });
  }
  return value;
}

export function optionalNumber(
  body: Record<string, unknown>,
  field: string,
): number | undefined {
  const value = body[field];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'number' || Number.isNaN(value)) {
    throw new BookingError('invalid_request', `"${field}" must be a number.`, { field });
  }
  return value;
}
