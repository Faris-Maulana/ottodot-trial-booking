import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect } from 'vitest';
import { getPool, query } from '@/lib/db';
import { isBookingError, type BookingErrorCode } from '@/lib/errors';
import { resetLedger } from '@/lib/payments/gateway';
import { checkInvariants } from '@/server/invariants';

/** Fixed IDs from db/seed.sql. */
export const SEED = {
  /** Wide open, 4 seats free. */
  CLASS_OPEN: '20000000-0000-4000-8000-000000000001',
  /** Exactly 3 confirmed - one seat left. The race target. */
  CLASS_ONE_SEAT: '20000000-0000-4000-8000-000000000002',
  /** All 4 seats taken. */
  CLASS_FULL: '20000000-0000-4000-8000-000000000003',
  /** Mixed history: 1 confirmed, 1 declined, 1 expired hold. */
  CLASS_MIXED: '20000000-0000-4000-8000-000000000004',

  STUDENT_NADIA: '10000000-0000-4000-8000-000000000001',
  STUDENT_IMAN: '10000000-0000-4000-8000-000000000002',
  STUDENT_ETHAN: '10000000-0000-4000-8000-000000000003',
  STUDENT_ARJUN: '10000000-0000-4000-8000-000000000004',
  /** Already confirmed in CLASS_MIXED - use for duplicate tests. */
  STUDENT_CHLOE: '10000000-0000-4000-8000-000000000005',
  STUDENT_YUKI: '10000000-0000-4000-8000-000000000006',

  PARENT_AISYAH: '00000000-0000-4000-8000-000000000001',

  /** The expired pending hold in CLASS_MIXED. */
  BOOKING_EXPIRED_HOLD: '30000000-0000-4000-8000-00000000000a',
  /** Chloe's confirmed booking in CLASS_MIXED. */
  BOOKING_CHLOE_CONFIRMED: '30000000-0000-4000-8000-000000000008',
} as const;

const SEED_SQL = readFileSync(resolve(process.cwd(), 'db/seed.sql'), 'utf8');

/** Restores the database and the mock gateway to a known state. */
export async function resetDatabase(): Promise<void> {
  await getPool().query(SEED_SQL);
  resetLedger();
}

/** Adds `count` throwaway students so concurrency tests are not limited by fixtures. */
export async function createStudents(count: number, prefix = 'Racer'): Promise<string[]> {
  const rows = await query<{ id: string }>(
    `INSERT INTO students (parent_id, full_name, grade_level)
     SELECT $1, $2 || ' ' || g, 4 FROM generate_series(1, $3::int) AS g
     RETURNING id`,
    [SEED.PARENT_AISYAH, prefix, count],
  );
  return rows.map((row) => row.id);
}

export async function confirmedCount(trialClassId: string): Promise<number> {
  const rows = await query<{ count: number }>(
    `SELECT count(*)::int AS count FROM bookings
      WHERE trial_class_id = $1 AND status = 'confirmed'`,
    [trialClassId],
  );
  return rows[0]?.count ?? 0;
}

export async function bookingStatus(bookingId: string): Promise<string | null> {
  const rows = await query<{ status: string }>(`SELECT status FROM bookings WHERE id = $1`, [
    bookingId,
  ]);
  return rows[0]?.status ?? null;
}

export async function attemptByKey(
  idempotencyKey: string,
): Promise<{ status: string; provider_ref: string | null; failure_code: string | null } | null> {
  const rows = await query<{
    status: string;
    provider_ref: string | null;
    failure_code: string | null;
  }>(
    `SELECT status, provider_ref, failure_code FROM payment_attempts WHERE idempotency_key = $1`,
    [idempotencyKey],
  );
  return rows[0] ?? null;
}

/** Asserts the promise rejects with a BookingError carrying `code`. */
export async function expectBookingError(
  promise: Promise<unknown>,
  code: BookingErrorCode,
): Promise<void> {
  try {
    await promise;
  } catch (error) {
    if (!isBookingError(error)) throw error;
    expect(error.code, `expected ${code} but got ${error.code}: ${error.message}`).toBe(code);
    return;
  }
  throw new Error(`Expected the call to reject with "${code}" but it resolved.`);
}

/** Every test ends with this. If any global property broke, the test fails. */
export async function expectInvariantsHold(): Promise<void> {
  const report = await checkInvariants();
  expect(report.violations, JSON.stringify(report.violations, null, 2)).toEqual([]);
  expect(report.ok).toBe(true);
}
