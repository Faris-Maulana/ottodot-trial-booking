import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import {
  closePool,
  isPgError,
  pgConstraintName,
  getPool,
  PG_CHECK_VIOLATION,
  PG_UNIQUE_VIOLATION,
} from '@/lib/db';
import { SEED, resetDatabase } from './helpers';

beforeEach(resetDatabase);
afterAll(closePool);

/**
 * These tests deliberately bypass every line of application code and write
 * straight to Postgres. If the service layer were rewritten badly tomorrow, or
 * someone ran an UPDATE by hand during an incident, these are the guarantees
 * that would still hold.
 */

async function expectRejected(
  sql: string,
  params: unknown[],
  expected: { code: string; constraint?: string },
): Promise<void> {
  try {
    await getPool().query(sql, params);
  } catch (error) {
    expect(
      isPgError(error, expected.code),
      `expected SQLSTATE ${expected.code}, got ${(error as { code?: string }).code}: ${String(error)}`,
    ).toBe(true);
    if (expected.constraint) {
      expect(pgConstraintName(error)).toBe(expected.constraint);
    }
    return;
  }
  throw new Error('Expected the statement to be rejected, but it succeeded.');
}

describe('capacity is structurally impossible to exceed', () => {
  it('rejects a seat number beyond the class capacity', async () => {
    await expectRejected(
      `INSERT INTO bookings (student_id, trial_class_id, status, seat_number, confirmed_at)
       VALUES ($1, $2, 'confirmed', 5, now())`,
      [SEED.STUDENT_YUKI, SEED.CLASS_OPEN],
      { code: PG_CHECK_VIOLATION },
    );
  });

  it('rejects a seat number of zero', async () => {
    await expectRejected(
      `INSERT INTO bookings (student_id, trial_class_id, status, seat_number, confirmed_at)
       VALUES ($1, $2, 'confirmed', 0, now())`,
      [SEED.STUDENT_YUKI, SEED.CLASS_OPEN],
      { code: PG_CHECK_VIOLATION },
    );
  });

  it('rejects two confirmed bookings sharing a seat', async () => {
    // Seat 1 of CLASS_ONE_SEAT is already taken in the seed.
    await expectRejected(
      `INSERT INTO bookings (student_id, trial_class_id, status, seat_number, confirmed_at)
       VALUES ($1, $2, 'confirmed', 1, now())`,
      [SEED.STUDENT_YUKI, SEED.CLASS_ONE_SEAT],
      { code: PG_UNIQUE_VIOLATION, constraint: 'bookings_one_booking_per_seat' },
    );
  });

  it('blocks a forced fifth confirmed booking however it is attempted', async () => {
    // Every seat number is either out of range or already occupied, so there is
    // no value of seat_number that gets a fifth child into a full class.
    for (const seatNumber of [1, 2, 3, 4, 5]) {
      await expectRejected(
        `INSERT INTO bookings (student_id, trial_class_id, status, seat_number, confirmed_at)
         VALUES ($1, $2, 'confirmed', $3, now())`,
        [SEED.STUDENT_YUKI, SEED.CLASS_FULL, seatNumber],
        { code: seatNumber > 4 ? PG_CHECK_VIOLATION : PG_UNIQUE_VIOLATION },
      );
    }
  });
});

describe('duplicate bookings are structurally impossible', () => {
  it('rejects a second confirmed booking for the same child and class', async () => {
    await expectRejected(
      `INSERT INTO bookings (student_id, trial_class_id, status, seat_number, confirmed_at)
       VALUES ($1, $2, 'confirmed', 2, now())`,
      [SEED.STUDENT_CHLOE, SEED.CLASS_MIXED],
      { code: PG_UNIQUE_VIOLATION, constraint: 'bookings_one_confirmed_per_student_class' },
    );
  });

  it('still allows a cancelled booking to sit alongside a confirmed one', async () => {
    // The unique index is partial on purpose: history must not block a retry.
    await getPool().query(
      `INSERT INTO bookings (student_id, trial_class_id, status, cancellation_reason)
       VALUES ($1, $2, 'cancelled', 'changed_mind')`,
      [SEED.STUDENT_CHLOE, SEED.CLASS_MIXED],
    );
  });
});

describe('a seat and a payment cannot come apart', () => {
  it('rejects a confirmed booking with no seat', async () => {
    await expectRejected(
      `INSERT INTO bookings (student_id, trial_class_id, status, confirmed_at)
       VALUES ($1, $2, 'confirmed', now())`,
      [SEED.STUDENT_YUKI, SEED.CLASS_OPEN],
      { code: PG_CHECK_VIOLATION, constraint: 'bookings_seat_iff_confirmed' },
    );
  });

  it('rejects a failed payment that still holds a seat', async () => {
    // This is the constraint that makes "payment failure must not add the child
    // to the roster" a property of the schema rather than a hope about the code.
    await expectRejected(
      `INSERT INTO bookings (student_id, trial_class_id, status, seat_number)
       VALUES ($1, $2, 'payment_failed', 2)`,
      [SEED.STUDENT_YUKI, SEED.CLASS_OPEN],
      { code: PG_CHECK_VIOLATION, constraint: 'bookings_seat_iff_confirmed' },
    );
  });

  it('rejects a pending checkout with no expiry', async () => {
    await expectRejected(
      `INSERT INTO bookings (student_id, trial_class_id, status)
       VALUES ($1, $2, 'pending_payment')`,
      [SEED.STUDENT_YUKI, SEED.CLASS_OPEN],
      { code: PG_CHECK_VIOLATION, constraint: 'bookings_hold_iff_pending' },
    );
  });
});

describe('payment idempotency keys are unique', () => {
  it('rejects a reused idempotency key at the database level', async () => {
    await expectRejected(
      `INSERT INTO payment_attempts (booking_id, idempotency_key, amount_cents, currency, status)
       VALUES ($1, 'seed-d-declined', 3200, 'SGD', 'pending')`,
      [SEED.BOOKING_CHLOE_CONFIRMED],
      { code: PG_UNIQUE_VIOLATION },
    );
  });
});
