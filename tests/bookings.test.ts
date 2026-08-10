import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { closePool, query } from '@/lib/db';
import { CARD_TOKENS, capturedTotalCents, getLedgerEntry } from '@/lib/payments/gateway';
import { createBooking, expireStaleHolds, payForBooking } from '@/server/bookings';
import { getRoster } from '@/server/classes';
import {
  SEED,
  attemptByKey,
  bookingStatus,
  confirmedCount,
  expectBookingError,
  expectInvariantsHold,
  resetDatabase,
} from './helpers';

beforeEach(resetDatabase);
afterAll(closePool);

describe('happy path', () => {
  it('confirms a booking and puts the child on the roster', async () => {
    const { booking, reused } = await createBooking({
      studentId: SEED.STUDENT_NADIA,
      trialClassId: SEED.CLASS_OPEN,
    });

    expect(reused).toBe(false);
    expect(booking.status).toBe('pending_payment');
    // Selecting a class must not reserve a seat.
    expect(booking.seat_number).toBeNull();
    expect(booking.hold_expires_at).not.toBeNull();

    const result = await payForBooking({
      bookingId: booking.id,
      cardToken: CARD_TOKENS.SUCCESS,
      idempotencyKey: 'happy-path-1',
    });

    expect(result.booking.status).toBe('confirmed');
    expect(result.seatNumber).toBe(1);
    expect(capturedTotalCents()).toBe(2900);

    const roster = await getRoster(SEED.CLASS_OPEN);
    expect(roster.confirmed_count).toBe(1);
    expect(roster.seats_remaining).toBe(3);
    expect(roster.entries[0]?.student_name).toBe('Nadia Rahman');

    await expectInvariantsHold();
  });

  it('assigns the lowest free seat number', async () => {
    // CLASS_ONE_SEAT already has seats 1-3 taken.
    const { booking } = await createBooking({
      studentId: SEED.STUDENT_CHLOE,
      trialClassId: SEED.CLASS_ONE_SEAT,
    });
    const result = await payForBooking({
      bookingId: booking.id,
      cardToken: CARD_TOKENS.SUCCESS,
      idempotencyKey: 'lowest-seat',
    });

    expect(result.seatNumber).toBe(4);
    await expectInvariantsHold();
  });

  it('returns the existing checkout instead of opening a second one', async () => {
    const first = await createBooking({
      studentId: SEED.STUDENT_NADIA,
      trialClassId: SEED.CLASS_OPEN,
    });
    const second = await createBooking({
      studentId: SEED.STUDENT_NADIA,
      trialClassId: SEED.CLASS_OPEN,
    });

    expect(second.reused).toBe(true);
    expect(second.booking.id).toBe(first.booking.id);
  });
});

describe('duplicate bookings', () => {
  it('refuses a child who is already confirmed in that class', async () => {
    // Chloe is seeded as confirmed in CLASS_MIXED.
    await expectBookingError(
      createBooking({ studentId: SEED.STUDENT_CHLOE, trialClassId: SEED.CLASS_MIXED }),
      'already_confirmed',
    );

    expect(await confirmedCount(SEED.CLASS_MIXED)).toBe(1);
    await expectInvariantsHold();
  });

  it('refuses at payment time too, and does not charge the card', async () => {
    // Bypass createBooking to simulate a stale tab: a second pending booking for a
    // child who got confirmed in the meantime.
    const rows = await query<{ id: string }>(
      `INSERT INTO bookings (student_id, trial_class_id, status, hold_expires_at)
       VALUES ($1, $2, 'pending_payment', now() + interval '10 minutes')
       RETURNING id`,
      [SEED.STUDENT_CHLOE, SEED.CLASS_MIXED],
    );
    const staleBookingId = rows[0]!.id;

    await expectBookingError(
      payForBooking({
        bookingId: staleBookingId,
        cardToken: CARD_TOKENS.SUCCESS,
        idempotencyKey: 'dupe-at-payment',
      }),
      'already_confirmed',
    );

    expect(await bookingStatus(staleBookingId)).toBe('cancelled');
    expect(await confirmedCount(SEED.CLASS_MIXED)).toBe(1);
    // Authorized then released - the parent is not double charged.
    expect((await attemptByKey('dupe-at-payment'))?.status).toBe('voided');
    expect(capturedTotalCents()).toBe(0);

    await expectInvariantsHold();
  });
});

describe('payment failure', () => {
  it('keeps a declined card off the roster', async () => {
    const before = await confirmedCount(SEED.CLASS_OPEN);

    const { booking } = await createBooking({
      studentId: SEED.STUDENT_NADIA,
      trialClassId: SEED.CLASS_OPEN,
    });

    await expectBookingError(
      payForBooking({
        bookingId: booking.id,
        cardToken: CARD_TOKENS.DECLINED,
        idempotencyKey: 'declined-1',
      }),
      'payment_declined',
    );

    expect(await bookingStatus(booking.id)).toBe('payment_failed');
    expect(await confirmedCount(SEED.CLASS_OPEN)).toBe(before);

    const roster = await getRoster(SEED.CLASS_OPEN);
    expect(roster.entries).toHaveLength(0);
    expect(capturedTotalCents()).toBe(0);

    await expectInvariantsHold();
  });

  it('releases the seat when authorization succeeds but capture fails', async () => {
    const before = await confirmedCount(SEED.CLASS_OPEN);

    const { booking } = await createBooking({
      studentId: SEED.STUDENT_NADIA,
      trialClassId: SEED.CLASS_OPEN,
    });

    await expectBookingError(
      payForBooking({
        bookingId: booking.id,
        cardToken: CARD_TOKENS.CAPTURE_FAILURE,
        idempotencyKey: 'capture-fail-1',
      }),
      'payment_capture_failed',
    );

    // The seat was briefly allocated, then compensated back.
    expect(await bookingStatus(booking.id)).toBe('payment_failed');
    expect(await confirmedCount(SEED.CLASS_OPEN)).toBe(before);
    expect(capturedTotalCents()).toBe(0);

    const attempt = await attemptByKey('capture-fail-1');
    expect(attempt?.status).toBe('capture_failed');

    await expectInvariantsHold();
  });

  it('lets a parent retry after a decline', async () => {
    const { booking } = await createBooking({
      studentId: SEED.STUDENT_NADIA,
      trialClassId: SEED.CLASS_OPEN,
    });
    await expectBookingError(
      payForBooking({
        bookingId: booking.id,
        cardToken: CARD_TOKENS.DECLINED,
        idempotencyKey: 'retry-declined',
      }),
      'payment_declined',
    );

    // A failed booking is terminal; the parent starts a fresh checkout.
    const retry = await createBooking({
      studentId: SEED.STUDENT_NADIA,
      trialClassId: SEED.CLASS_OPEN,
    });
    expect(retry.booking.id).not.toBe(booking.id);

    const result = await payForBooking({
      bookingId: retry.booking.id,
      cardToken: CARD_TOKENS.SUCCESS,
      idempotencyKey: 'retry-success',
    });
    expect(result.booking.status).toBe('confirmed');

    await expectInvariantsHold();
  });
});

describe('idempotency', () => {
  it('charges once when the same key is replayed', async () => {
    const { booking } = await createBooking({
      studentId: SEED.STUDENT_NADIA,
      trialClassId: SEED.CLASS_OPEN,
    });

    const first = await payForBooking({
      bookingId: booking.id,
      cardToken: CARD_TOKENS.SUCCESS,
      idempotencyKey: 'idem-key-1',
    });
    const second = await payForBooking({
      bookingId: booking.id,
      cardToken: CARD_TOKENS.SUCCESS,
      idempotencyKey: 'idem-key-1',
    });

    expect(first.replayed).toBe(false);
    expect(second.replayed).toBe(true);
    expect(second.seatNumber).toBe(first.seatNumber);
    expect(capturedTotalCents()).toBe(2900);

    const attempts = await query<{ count: number }>(
      `SELECT count(*)::int AS count FROM payment_attempts WHERE booking_id = $1`,
      [booking.id],
    );
    expect(attempts[0]?.count).toBe(1);

    await expectInvariantsHold();
  });

  it('survives a double-clicked pay button', async () => {
    const { booking } = await createBooking({
      studentId: SEED.STUDENT_NADIA,
      trialClassId: SEED.CLASS_OPEN,
    });

    const results = await Promise.allSettled([
      payForBooking({
        bookingId: booking.id,
        cardToken: CARD_TOKENS.SUCCESS,
        idempotencyKey: 'double-click',
      }),
      payForBooking({
        bookingId: booking.id,
        cardToken: CARD_TOKENS.SUCCESS,
        idempotencyKey: 'double-click',
      }),
    ]);

    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(capturedTotalCents()).toBe(2900);
    expect(await confirmedCount(SEED.CLASS_OPEN)).toBe(1);

    await expectInvariantsHold();
  });

  it('rejects a key that was already used for a different booking', async () => {
    const a = await createBooking({
      studentId: SEED.STUDENT_NADIA,
      trialClassId: SEED.CLASS_OPEN,
    });
    const b = await createBooking({
      studentId: SEED.STUDENT_IMAN,
      trialClassId: SEED.CLASS_OPEN,
    });

    await payForBooking({
      bookingId: a.booking.id,
      cardToken: CARD_TOKENS.SUCCESS,
      idempotencyKey: 'shared-key',
    });

    await expectBookingError(
      payForBooking({
        bookingId: b.booking.id,
        cardToken: CARD_TOKENS.SUCCESS,
        idempotencyKey: 'shared-key',
      }),
      'idempotency_key_reused',
    );

    await expectInvariantsHold();
  });
});

describe('capacity and scheduling guards', () => {
  it('refuses to open a checkout on a full class', async () => {
    await expectBookingError(
      createBooking({ studentId: SEED.STUDENT_YUKI, trialClassId: SEED.CLASS_FULL }),
      'class_full',
    );
    expect(await confirmedCount(SEED.CLASS_FULL)).toBe(4);
  });

  it('refuses a class that has already started', async () => {
    const rows = await query<{ id: string }>(
      `INSERT INTO trial_classes (subject, title, teacher_name, starts_at, ends_at, price_cents)
       VALUES ('math', 'Yesterday Class', 'Ms. Past',
               now() - interval '2 hours', now() - interval '1 hour', 2900)
       RETURNING id`,
    );

    await expectBookingError(
      createBooking({ studentId: SEED.STUDENT_NADIA, trialClassId: rows[0]!.id }),
      'class_already_started',
    );
  });

  it('refuses payment on a checkout whose class started in the meantime', async () => {
    // A booking opened while the class was still in the future, paid for after it
    // started - a stale tab, or a hold sweeper that has not run yet.
    const classRows = await query<{ id: string }>(
      `INSERT INTO trial_classes (subject, title, teacher_name, starts_at, ends_at, price_cents)
       VALUES ('math', 'Starts Soon', 'Ms. Now',
               now() + interval '1 hour', now() + interval '2 hours', 2900)
       RETURNING id`,
    );
    const trialClassId = classRows[0]!.id;

    const { booking } = await createBooking({
      studentId: SEED.STUDENT_NADIA,
      trialClassId,
    });

    // The class starts while the parent is still sitting on the payment screen.
    await query(
      `UPDATE trial_classes
          SET starts_at = now() - interval '10 minutes', ends_at = now() + interval '50 minutes'
        WHERE id = $1`,
      [trialClassId],
    );

    await expectBookingError(
      payForBooking({
        bookingId: booking.id,
        cardToken: CARD_TOKENS.SUCCESS,
        idempotencyKey: 'pay-after-start',
      }),
      'class_already_started',
    );

    expect(await bookingStatus(booking.id)).toBe('cancelled');
    expect(await confirmedCount(trialClassId)).toBe(0);
    // Rejected before the gateway was ever contacted.
    expect(await attemptByKey('pay-after-start')).toBeNull();
    expect(capturedTotalCents()).toBe(0);

    await expectInvariantsHold();
  });
});

describe('hold expiry background job', () => {
  it('expires abandoned checkouts and is safe to re-run', async () => {
    expect(await bookingStatus(SEED.BOOKING_EXPIRED_HOLD)).toBe('pending_payment');

    const first = await expireStaleHolds();
    expect(first.expired).toBe(1);
    expect(await bookingStatus(SEED.BOOKING_EXPIRED_HOLD)).toBe('expired');

    const second = await expireStaleHolds();
    expect(second.expired).toBe(0);

    await expectInvariantsHold();
  });

  it('leaves live checkouts alone', async () => {
    const { booking } = await createBooking({
      studentId: SEED.STUDENT_NADIA,
      trialClassId: SEED.CLASS_OPEN,
    });

    await expireStaleHolds();
    expect(await bookingStatus(booking.id)).toBe('pending_payment');
  });

  it('refuses payment on an expired booking without charging', async () => {
    await expireStaleHolds();

    await expectBookingError(
      payForBooking({
        bookingId: SEED.BOOKING_EXPIRED_HOLD,
        cardToken: CARD_TOKENS.SUCCESS,
        idempotencyKey: 'pay-expired',
      }),
      'booking_not_payable',
    );

    expect(capturedTotalCents()).toBe(0);
  });
});

describe('roster', () => {
  it('shows only confirmed bookings', async () => {
    // CLASS_MIXED seeds one confirmed, one declined and one abandoned hold.
    const roster = await getRoster(SEED.CLASS_MIXED);

    expect(roster.confirmed_count).toBe(1);
    expect(roster.seats_remaining).toBe(3);
    expect(roster.entries.map((entry) => entry.student_name)).toEqual(['Chloe Lee']);
  });

  it('exposes the seat number and the paying parent', async () => {
    const roster = await getRoster(SEED.CLASS_ONE_SEAT);
    expect(roster.entries.map((entry) => entry.seat_number)).toEqual([1, 2, 3]);
    expect(roster.entries[0]?.parent_email).toBe('aisyah@example.com');
  });
});

describe('losing the last seat never costs the parent money', () => {
  /**
   * There are two ways to lose, and they cost the parent differently.
   *
   * This one is the cheap case: the seat was already gone before the parent hit
   * pay, so the pre-check rejects them and the card is never touched at all.
   * The expensive case - authorised, then voided because the seat vanished
   * mid-flight - is unavoidable and is covered in concurrency.test.ts.
   */
  it('never contacts the gateway when the class is already full at pay time', async () => {
    const loserBooking = await createBooking({
      studentId: SEED.STUDENT_CHLOE,
      trialClassId: SEED.CLASS_ONE_SEAT,
    });
    const winnerBooking = await createBooking({
      studentId: SEED.STUDENT_YUKI,
      trialClassId: SEED.CLASS_ONE_SEAT,
    });

    await payForBooking({
      bookingId: winnerBooking.booking.id,
      cardToken: CARD_TOKENS.SUCCESS,
      idempotencyKey: 'ledger-winner',
    });

    await expectBookingError(
      payForBooking({
        bookingId: loserBooking.booking.id,
        cardToken: CARD_TOKENS.SUCCESS,
        idempotencyKey: 'ledger-loser',
      }),
      'class_full',
    );

    // No authorization was ever created for the loser.
    expect(await attemptByKey('ledger-loser')).toBeNull();
    expect(await bookingStatus(loserBooking.booking.id)).toBe('cancelled');
    expect(capturedTotalCents()).toBe(3200);

    await expectInvariantsHold();
  });

  it('authorises and then voids when the seat disappears mid-payment', async () => {
    const a = await createBooking({
      studentId: SEED.STUDENT_CHLOE,
      trialClassId: SEED.CLASS_ONE_SEAT,
    });
    const b = await createBooking({
      studentId: SEED.STUDENT_YUKI,
      trialClassId: SEED.CLASS_ONE_SEAT,
    });

    const payA = payForBooking({
      bookingId: a.booking.id,
      cardToken: CARD_TOKENS.SLOW,
      idempotencyKey: 'void-a',
      authorizeDelayMs: 400,
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    await payForBooking({
      bookingId: b.booking.id,
      cardToken: CARD_TOKENS.SUCCESS,
      idempotencyKey: 'void-b',
      authorizeDelayMs: 0,
    });

    await expectBookingError(payA, 'class_full');

    const loser = await attemptByKey('void-a');
    expect(loser?.status).toBe('voided');
    // The hold exists at the gateway, and it was released rather than taken.
    expect(getLedgerEntry(loser!.provider_ref!)?.status).toBe('voided');
    expect(capturedTotalCents()).toBe(3200);

    await expectInvariantsHold();
  });
});
