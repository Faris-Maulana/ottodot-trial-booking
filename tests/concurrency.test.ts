import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { closePool, query } from '@/lib/db';
import { isBookingError } from '@/lib/errors';
import { CARD_TOKENS, capturedTotalCents } from '@/lib/payments/gateway';
import { createBooking, payForBooking } from '@/server/bookings';
import { getRoster } from '@/server/classes';
import {
  SEED,
  attemptByKey,
  bookingStatus,
  confirmedCount,
  createStudents,
  expectInvariantsHold,
  resetDatabase,
} from './helpers';

beforeEach(resetDatabase);
afterAll(closePool);

describe('the last-seat race', () => {
  /**
   * The scenario spelled out in the brief:
   *   A takes the last seat to payment, B takes the same seat, B pays first,
   *   A then tries to pay.
   */
  it('lets exactly one of two racers confirm, and never charges the loser', async () => {
    const a = await createBooking({
      studentId: SEED.STUDENT_CHLOE,
      trialClassId: SEED.CLASS_ONE_SEAT,
    });
    const b = await createBooking({
      studentId: SEED.STUDENT_YUKI,
      trialClassId: SEED.CLASS_ONE_SEAT,
    });

    // Neither selection reserved anything.
    expect(a.booking.seat_number).toBeNull();
    expect(b.booking.seat_number).toBeNull();
    expect(await confirmedCount(SEED.CLASS_ONE_SEAT)).toBe(3);

    // A is on a slow card; B overtakes and confirms first.
    const payA = payForBooking({
      bookingId: a.booking.id,
      cardToken: CARD_TOKENS.SLOW,
      idempotencyKey: 'race-a',
      authorizeDelayMs: 400,
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    const payB = payForBooking({
      bookingId: b.booking.id,
      cardToken: CARD_TOKENS.SUCCESS,
      idempotencyKey: 'race-b',
      authorizeDelayMs: 0,
    });

    const [resultA, resultB] = await Promise.allSettled([payA, payB]);

    expect(resultB.status).toBe('fulfilled');
    expect(resultA.status).toBe('rejected');

    if (resultA.status === 'rejected') {
      expect(isBookingError(resultA.reason)).toBe(true);
      if (isBookingError(resultA.reason)) {
        expect(resultA.reason.code).toBe('class_full');
        expect(resultA.reason.details.charged).toBe(false);
      }
    }

    expect(await confirmedCount(SEED.CLASS_ONE_SEAT)).toBe(4);
    expect(await bookingStatus(a.booking.id)).toBe('cancelled');
    expect(await bookingStatus(b.booking.id)).toBe('confirmed');

    // The money question: A was authorized then released, never captured.
    expect((await attemptByKey('race-a'))?.status).toBe('voided');
    expect((await attemptByKey('race-b'))?.status).toBe('captured');
    expect(capturedTotalCents()).toBe(3200);

    await expectInvariantsHold();
  });

  it('holds when 10 parents pay for one seat simultaneously', async () => {
    const studentIds = await createStudents(10);
    const bookings = await Promise.all(
      studentIds.map((studentId) =>
        createBooking({ studentId, trialClassId: SEED.CLASS_ONE_SEAT }),
      ),
    );

    const results = await Promise.allSettled(
      bookings.map((booking, index) =>
        payForBooking({
          bookingId: booking.booking.id,
          cardToken: CARD_TOKENS.SUCCESS,
          idempotencyKey: `stampede-${index}`,
          authorizeDelayMs: 0,
        }),
      ),
    );

    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((r) => r.status === 'rejected')).toHaveLength(9);

    expect(await confirmedCount(SEED.CLASS_ONE_SEAT)).toBe(4);
    // Exactly one card charged, for exactly one seat.
    expect(capturedTotalCents()).toBe(3200);

    await expectInvariantsHold();
  });

  it('fills an empty class to exactly capacity under a 12-way stampede', async () => {
    const studentIds = await createStudents(12, 'Sprinter');
    const bookings = await Promise.all(
      studentIds.map((studentId) => createBooking({ studentId, trialClassId: SEED.CLASS_OPEN })),
    );

    const results = await Promise.allSettled(
      bookings.map((booking, index) =>
        payForBooking({
          bookingId: booking.booking.id,
          cardToken: CARD_TOKENS.SUCCESS,
          idempotencyKey: `fill-${index}`,
          authorizeDelayMs: 0,
        }),
      ),
    );

    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(4);

    const roster = await getRoster(SEED.CLASS_OPEN);
    expect(roster.confirmed_count).toBe(4);
    expect(roster.seats_remaining).toBe(0);
    // Seats are distinct and dense.
    expect(roster.entries.map((entry) => entry.seat_number)).toEqual([1, 2, 3, 4]);
    expect(capturedTotalCents()).toBe(4 * 2900);

    await expectInvariantsHold();
  });

  it('does not double-book one child racing against themselves', async () => {
    // Two tabs, two pending bookings for the same child, paid at the same moment.
    const rows = await query<{ id: string }>(
      `INSERT INTO bookings (student_id, trial_class_id, status, hold_expires_at)
       SELECT $1, $2, 'pending_payment', now() + interval '10 minutes'
         FROM generate_series(1, 2)
       RETURNING id`,
      [SEED.STUDENT_NADIA, SEED.CLASS_OPEN],
    );

    const results = await Promise.allSettled(
      rows.map((row, index) =>
        payForBooking({
          bookingId: row.id,
          cardToken: CARD_TOKENS.SUCCESS,
          idempotencyKey: `self-race-${index}`,
          authorizeDelayMs: 0,
        }),
      ),
    );

    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(await confirmedCount(SEED.CLASS_OPEN)).toBe(1);
    expect(capturedTotalCents()).toBe(2900);

    await expectInvariantsHold();
  });

  it('keeps separate classes independent', async () => {
    // The lock is scoped to a class row, so filling one class must not starve
    // another. Both should confirm.
    const [studentA, studentB] = await createStudents(2, 'Parallel');

    const bookingA = await createBooking({
      studentId: studentA!,
      trialClassId: SEED.CLASS_OPEN,
    });
    const bookingB = await createBooking({
      studentId: studentB!,
      trialClassId: SEED.CLASS_MIXED,
    });

    const results = await Promise.all([
      payForBooking({
        bookingId: bookingA.booking.id,
        cardToken: CARD_TOKENS.SUCCESS,
        idempotencyKey: 'parallel-a',
        authorizeDelayMs: 0,
      }),
      payForBooking({
        bookingId: bookingB.booking.id,
        cardToken: CARD_TOKENS.SUCCESS,
        idempotencyKey: 'parallel-b',
        authorizeDelayMs: 0,
      }),
    ]);

    expect(results.every((result) => result.booking.status === 'confirmed')).toBe(true);
    await expectInvariantsHold();
  });
});
