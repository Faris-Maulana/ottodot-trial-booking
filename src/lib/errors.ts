/**
 * Every failure a caller can meaningfully react to gets a stable machine code.
 * The HTTP layer only maps these to status codes; it never invents its own.
 */
export type BookingErrorCode =
  | 'student_not_found'
  | 'class_not_found'
  | 'booking_not_found'
  | 'class_already_started'
  | 'already_confirmed'
  | 'class_full'
  | 'booking_not_payable'
  | 'payment_declined'
  | 'payment_capture_failed'
  | 'idempotency_key_reused'
  | 'invalid_request';

const HTTP_STATUS: Record<BookingErrorCode, number> = {
  student_not_found: 404,
  class_not_found: 404,
  booking_not_found: 404,
  class_already_started: 409,
  already_confirmed: 409,
  class_full: 409,
  booking_not_payable: 409,
  payment_declined: 402,
  payment_capture_failed: 402,
  idempotency_key_reused: 409,
  invalid_request: 400,
};

export class BookingError extends Error {
  readonly code: BookingErrorCode;
  readonly httpStatus: number;
  readonly details: Record<string, unknown>;

  constructor(code: BookingErrorCode, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = 'BookingError';
    this.code = code;
    this.httpStatus = HTTP_STATUS[code];
    this.details = details;
  }
}

export function isBookingError(error: unknown): error is BookingError {
  return error instanceof BookingError;
}
