import type { PoolClient } from 'pg';
import { isPgError, query, queryOne, withTransaction, PG_UNIQUE_VIOLATION } from '@/lib/db';
import { bookingHoldMinutes } from '@/lib/env';
import { BookingError } from '@/lib/errors';
import { authorize, capture, voidAuthorization } from '@/lib/payments/gateway';
import type { Booking, BookingStatus, TrialClass } from '@/lib/types';

const BOOKING_COLUMNS = `
    id, student_id, trial_class_id, status, seat_number,
    hold_expires_at, cancellation_reason, confirmed_at, created_at, updated_at
`;

async function recordEvent(
  client: Pick<PoolClient, 'query'>,
  input: {
    bookingId: string;
    eventType: string;
    fromStatus?: BookingStatus | null;
    toStatus?: BookingStatus | null;
    detail?: Record<string, unknown>;
  },
): Promise<void> {
  await client.query(
    `INSERT INTO booking_events (booking_id, event_type, from_status, to_status, detail)
     VALUES ($1, $2, $3, $4, $5::jsonb)`,
    [
      input.bookingId,
      input.eventType,
      input.fromStatus ?? null,
      input.toStatus ?? null,
      JSON.stringify(input.detail ?? {}),
    ],
  );
}

// ---------------------------------------------------------------------------
// Step 1 - selecting a class
// ---------------------------------------------------------------------------

export interface CreateBookingInput {
  studentId: string;
  trialClassId: string;
}

export interface CreateBookingResult {
  booking: Booking;
  /** True when we handed back an existing in-flight checkout instead of a new one. */
  reused: boolean;
}

/**
 * Opens a checkout for a child in a trial class.
 *
 * Deliberately does NOT reserve a seat. Seats are allocated at payment time
 * (see `payForBooking`), which is what makes the last-seat race possible in the
 * first place. The reasoning behind that trade is in the README - the short
 * version is that a hard hold lets one abandoned checkout sit on 25% of a
 * four-seat class.
 *
 * The capacity check here is advisory: it fails fast so a parent is not walked
 * into a checkout that cannot succeed, but it is never the thing we rely on.
 */
export async function createBooking(input: CreateBookingInput): Promise<CreateBookingResult> {
  const student = await queryOne<{ id: string }>(`SELECT id FROM students WHERE id = $1`, [
    input.studentId,
  ]);
  if (!student) {
    throw new BookingError('student_not_found', 'That student does not exist.', {
      studentId: input.studentId,
    });
  }

  const trialClass = await queryOne<TrialClass>(
    `SELECT * FROM trial_classes WHERE id = $1`,
    [input.trialClassId],
  );
  if (!trialClass) {
    throw new BookingError('class_not_found', 'That trial class does not exist.', {
      trialClassId: input.trialClassId,
    });
  }

  if (trialClass.starts_at.getTime() <= Date.now()) {
    throw new BookingError('class_already_started', 'That trial class has already started.', {
      trialClassId: input.trialClassId,
      startsAt: trialClass.starts_at,
    });
  }

  const existing = await queryOne<Booking>(
    `SELECT ${BOOKING_COLUMNS}
       FROM bookings
      WHERE student_id = $1
        AND trial_class_id = $2
        AND (status = 'confirmed'
             OR (status = 'pending_payment' AND hold_expires_at > now()))
      ORDER BY CASE status WHEN 'confirmed' THEN 0 ELSE 1 END
      LIMIT 1`,
    [input.studentId, input.trialClassId],
  );

  if (existing?.status === 'confirmed') {
    throw new BookingError('already_confirmed', 'This child is already booked into this class.', {
      bookingId: existing.id,
      seatNumber: existing.seat_number,
    });
  }

  // Re-entering checkout returns the same booking rather than piling up rows.
  if (existing) {
    return { booking: existing, reused: true };
  }

  const seatsRemaining = await countSeatsRemaining(input.trialClassId, trialClass.capacity);
  if (seatsRemaining <= 0) {
    throw new BookingError('class_full', 'This trial class is fully booked.', {
      trialClassId: input.trialClassId,
      capacity: trialClass.capacity,
    });
  }

  const booking = await withTransaction(async (client) => {
    const { rows } = await client.query<Booking>(
      `INSERT INTO bookings (student_id, trial_class_id, status, hold_expires_at)
       VALUES ($1, $2, 'pending_payment', now() + ($3 || ' minutes')::interval)
       RETURNING ${BOOKING_COLUMNS}`,
      [input.studentId, input.trialClassId, String(bookingHoldMinutes())],
    );

    const created = rows[0]!;
    await recordEvent(client, {
      bookingId: created.id,
      eventType: 'booking_created',
      toStatus: 'pending_payment',
      detail: { holdMinutes: bookingHoldMinutes() },
    });
    return created;
  });

  return { booking, reused: false };
}

async function countSeatsRemaining(trialClassId: string, capacity: number): Promise<number> {
  const row = await queryOne<{ confirmed_count: number }>(
    `SELECT count(*)::int AS confirmed_count
       FROM bookings
      WHERE trial_class_id = $1 AND status = 'confirmed'`,
    [trialClassId],
  );
  return capacity - (row?.confirmed_count ?? 0);
}

// ---------------------------------------------------------------------------
// Step 2 - paying, and the seat allocation that goes with it
// ---------------------------------------------------------------------------

export interface PayForBookingInput {
  bookingId: string;
  cardToken: string;
  /** Client-supplied. Replaying the same key never charges the card twice. */
  idempotencyKey: string;
  /** Test/demo hook to widen the race window. */
  authorizeDelayMs?: number;
}

export interface PayForBookingResult {
  booking: Booking;
  seatNumber: number;
  paymentAttemptId: string;
  replayed: boolean;
}

type AllocationOutcome =
  | { kind: 'allocated'; seatNumber: number; booking: Booking }
  | { kind: 'no_seat' }
  | { kind: 'duplicate'; seatNumber: number | null }
  | { kind: 'not_pending'; status: BookingStatus };

/**
 * Authorizes the card, allocates a seat, then captures.
 *
 * The ordering is the whole point:
 *
 *   1. authorize  - money is held, not taken
 *   2. allocate   - short transaction, row lock on the class, seat assigned
 *   3. capture    - money is taken, only after the seat is definitely ours
 *
 * A parent who loses the race for the last seat is voided at step 2 and never
 * reaches step 3, so they are never charged. Neither external call happens
 * inside the transaction: holding a row lock across a third-party HTTP request
 * is how a 50ms lock becomes a 30 second outage.
 */
export async function payForBooking(input: PayForBookingInput): Promise<PayForBookingResult> {
  const context = await queryOne<{
    booking_id: string;
    status: BookingStatus;
    seat_number: number | null;
    student_id: string;
    trial_class_id: string;
    capacity: number;
    price_cents: number;
    currency: string;
    starts_at: Date;
  }>(
    `SELECT b.id AS booking_id, b.status, b.seat_number, b.student_id, b.trial_class_id,
            c.capacity, c.price_cents, c.currency, c.starts_at
       FROM bookings b
       JOIN trial_classes c ON c.id = b.trial_class_id
      WHERE b.id = $1`,
    [input.bookingId],
  );

  if (!context) {
    throw new BookingError('booking_not_found', 'That booking does not exist.', {
      bookingId: input.bookingId,
    });
  }

  const replay = await replayIfKeySeen(input.idempotencyKey, input.bookingId);
  if (replay) return replay;

  if (context.status === 'confirmed') {
    const booking = await mustGetBooking(input.bookingId);
    return {
      booking,
      seatNumber: booking.seat_number!,
      paymentAttemptId: await latestAttemptId(input.bookingId),
      replayed: true,
    };
  }

  if (context.status !== 'pending_payment') {
    throw new BookingError(
      'booking_not_payable',
      `A booking in state "${context.status}" cannot be paid for. Start a new booking.`,
      { bookingId: input.bookingId, status: context.status },
    );
  }

  // A checkout can outlive the class it points at: a booking opened days ago, a
  // hold sweeper that has not run yet, a parent who leaves the tab open. Paying
  // now would seat a child in a class that is already running.
  if (context.starts_at.getTime() <= Date.now()) {
    await releaseBookingWithoutCharge(input.bookingId, 'class_already_started');
    throw new BookingError('class_already_started', 'That trial class has already started.', {
      bookingId: input.bookingId,
      startsAt: context.starts_at,
      charged: false,
    });
  }

  // Fail fast so we never authorize a card for a class we already know is full.
  // Advisory only - the authoritative check is the locked transaction below.
  if ((await countSeatsRemaining(context.trial_class_id, context.capacity)) <= 0) {
    await releaseBookingWithoutCharge(input.bookingId, 'no_seats_available');
    throw new BookingError('class_full', 'This trial class filled up before payment started.', {
      bookingId: input.bookingId,
    });
  }

  // Reserve the idempotency key BEFORE talking to the PSP. If we crash between
  // here and the gateway response, this row is the evidence that a reconciliation
  // job needs to go looking for an orphaned authorization.
  const attemptId = await reserveAttempt({
    bookingId: input.bookingId,
    idempotencyKey: input.idempotencyKey,
    amountCents: context.price_cents,
    currency: context.currency,
  });

  const authorization = await authorize({
    amountCents: context.price_cents,
    currency: context.currency,
    cardToken: input.cardToken,
    delayMs: input.authorizeDelayMs,
  });

  if (!authorization.ok) {
    await withTransaction(async (client) => {
      await client.query(
        `UPDATE payment_attempts
            SET status = 'declined', failure_code = $2, failure_message = $3, updated_at = now()
          WHERE id = $1`,
        [attemptId, authorization.failureCode, authorization.failureMessage],
      );
      await client.query(
        `UPDATE bookings
            SET status = 'payment_failed', hold_expires_at = NULL,
                cancellation_reason = $2, updated_at = now()
          WHERE id = $1`,
        [input.bookingId, authorization.failureCode],
      );
      await recordEvent(client, {
        bookingId: input.bookingId,
        eventType: 'payment_declined',
        fromStatus: 'pending_payment',
        toStatus: 'payment_failed',
        detail: { failureCode: authorization.failureCode },
      });
    });

    // No seat was ever touched, so the roster is unaffected by a declined card.
    throw new BookingError('payment_declined', authorization.failureMessage, {
      bookingId: input.bookingId,
      failureCode: authorization.failureCode,
    });
  }

  await withTransaction(async (client) => {
    await client.query(
      `UPDATE payment_attempts
          SET status = 'authorized', provider_ref = $2, updated_at = now()
        WHERE id = $1`,
      [attemptId, authorization.authorizationId],
    );
    await recordEvent(client, {
      bookingId: input.bookingId,
      eventType: 'payment_authorized',
      fromStatus: 'pending_payment',
      toStatus: 'pending_payment',
      detail: {
        authorizationId: authorization.authorizationId,
        amountCents: context.price_cents,
        note: 'funds held, not captured',
      },
    });
  });

  const outcome = await allocateSeat(input.bookingId, context.trial_class_id, context.student_id);

  if (outcome.kind !== 'allocated') {
    // We hold money we cannot justify. Release it before doing anything else.
    await voidAuthorization(authorization.authorizationId);
    await withTransaction(async (client) => {
      await client.query(
        `UPDATE payment_attempts
            SET status = 'voided', failure_code = $2, updated_at = now()
          WHERE id = $1`,
        [attemptId, outcome.kind],
      );
      await client.query(
        `UPDATE bookings
            SET status = 'cancelled', hold_expires_at = NULL,
                cancellation_reason = $2, updated_at = now()
          WHERE id = $1 AND status = 'pending_payment'`,
        [input.bookingId, outcome.kind === 'duplicate' ? 'duplicate_booking' : 'no_seats_available'],
      );
      await recordEvent(client, {
        bookingId: input.bookingId,
        eventType: 'authorization_voided',
        toStatus: 'cancelled',
        detail: { reason: outcome.kind, authorizationId: authorization.authorizationId },
      });
    });

    if (outcome.kind === 'duplicate') {
      throw new BookingError(
        'already_confirmed',
        'This child is already booked into this class. Your card was not charged.',
        { bookingId: input.bookingId, seatNumber: outcome.seatNumber, charged: false },
      );
    }
    if (outcome.kind === 'not_pending') {
      throw new BookingError(
        'booking_not_payable',
        'This booking is no longer awaiting payment. Your card was not charged.',
        { bookingId: input.bookingId, status: outcome.status, charged: false },
      );
    }
    throw new BookingError(
      'class_full',
      'Someone confirmed the last seat first. Your card was not charged.',
      { bookingId: input.bookingId, charged: false },
    );
  }

  const captured = await capture(authorization.authorizationId);

  if (!captured.ok) {
    // Compensating transaction: we own a seat we could not collect money for, so
    // hand it back rather than let it rot as an unpaid confirmed booking.
    await withTransaction(async (client) => {
      await client.query(
        `UPDATE payment_attempts
            SET status = 'capture_failed', failure_code = $2, failure_message = $3, updated_at = now()
          WHERE id = $1`,
        [attemptId, captured.failureCode, captured.failureMessage],
      );
      await client.query(
        `UPDATE bookings
            SET status = 'payment_failed', seat_number = NULL, hold_expires_at = NULL,
                confirmed_at = NULL, cancellation_reason = $2, updated_at = now()
          WHERE id = $1`,
        [input.bookingId, captured.failureCode],
      );
      await recordEvent(client, {
        bookingId: input.bookingId,
        eventType: 'seat_released_capture_failed',
        fromStatus: 'confirmed',
        toStatus: 'payment_failed',
        detail: { seatNumber: outcome.seatNumber, failureCode: captured.failureCode },
      });
    });
    await voidAuthorization(authorization.authorizationId);

    throw new BookingError('payment_capture_failed', captured.failureMessage, {
      bookingId: input.bookingId,
      failureCode: captured.failureCode,
    });
  }

  await withTransaction(async (client) => {
    await client.query(
      `UPDATE payment_attempts SET status = 'captured', updated_at = now() WHERE id = $1`,
      [attemptId],
    );
    await recordEvent(client, {
      bookingId: input.bookingId,
      eventType: 'payment_captured',
      toStatus: 'confirmed',
      detail: { seatNumber: outcome.seatNumber, captureId: captured.captureId },
    });
  });

  return {
    booking: await mustGetBooking(input.bookingId),
    seatNumber: outcome.seatNumber,
    paymentAttemptId: attemptId,
    replayed: false,
  };
}

/**
 * The critical section.
 *
 * `SELECT ... FOR UPDATE` on the trial class row is used purely as a mutex keyed
 * by class: it serialises concurrent confirmations for the same class while
 * leaving different classes fully parallel. Without it, two transactions can
 * both read "3 confirmed" under READ COMMITTED and both insert a fourth.
 *
 * If this function were wrong, the partial unique index on
 * (trial_class_id, seat_number) would still reject the second writer. The lock
 * is the fast path; the index is the guarantee.
 */
async function allocateSeat(
  bookingId: string,
  trialClassId: string,
  studentId: string,
): Promise<AllocationOutcome> {
  return withTransaction(async (client) => {
    // Always lock the class before the booking - consistent ordering, no deadlocks.
    const { rows: classRows } = await client.query<{ capacity: number }>(
      `SELECT capacity FROM trial_classes WHERE id = $1 FOR UPDATE`,
      [trialClassId],
    );
    const capacity = classRows[0]!.capacity;

    const { rows: bookingRows } = await client.query<{ status: BookingStatus }>(
      `SELECT status FROM bookings WHERE id = $1 FOR UPDATE`,
      [bookingId],
    );
    const current = bookingRows[0]!;
    if (current.status !== 'pending_payment') {
      return { kind: 'not_pending', status: current.status };
    }

    const { rows: duplicateRows } = await client.query<{ seat_number: number | null }>(
      `SELECT seat_number
         FROM bookings
        WHERE student_id = $1 AND trial_class_id = $2 AND status = 'confirmed'
        LIMIT 1`,
      [studentId, trialClassId],
    );
    if (duplicateRows.length > 0) {
      return { kind: 'duplicate', seatNumber: duplicateRows[0]!.seat_number };
    }

    // Lowest unoccupied seat number, so rosters stay dense as bookings churn.
    const { rows: seatRows } = await client.query<{ seat_number: number }>(
      `SELECT s.n AS seat_number
         FROM generate_series(1, $2::int) AS s(n)
        WHERE NOT EXISTS (
              SELECT 1 FROM bookings b
               WHERE b.trial_class_id = $1
                 AND b.status = 'confirmed'
                 AND b.seat_number = s.n
        )
        ORDER BY s.n
        LIMIT 1`,
      [trialClassId, capacity],
    );

    if (seatRows.length === 0) {
      return { kind: 'no_seat' };
    }

    const seatNumber = seatRows[0]!.seat_number;

    const { rows: updated } = await client.query<Booking>(
      `UPDATE bookings
          SET status = 'confirmed', seat_number = $2, hold_expires_at = NULL,
              confirmed_at = now(), cancellation_reason = NULL, updated_at = now()
        WHERE id = $1 AND status = 'pending_payment'
        RETURNING ${BOOKING_COLUMNS}`,
      [bookingId, seatNumber],
    );

    // Compare-and-swap: if the row moved out of pending_payment under us, we lost.
    if (updated.length === 0) {
      return { kind: 'no_seat' };
    }

    await recordEvent(client, {
      bookingId,
      eventType: 'seat_allocated',
      fromStatus: 'pending_payment',
      toStatus: 'confirmed',
      detail: { seatNumber },
    });

    return { kind: 'allocated', seatNumber, booking: updated[0]! };
  });
}

// ---------------------------------------------------------------------------
// Supporting pieces
// ---------------------------------------------------------------------------

async function reserveAttempt(input: {
  bookingId: string;
  idempotencyKey: string;
  amountCents: number;
  currency: string;
}): Promise<string> {
  try {
    const row = await queryOne<{ id: string }>(
      `INSERT INTO payment_attempts (booking_id, idempotency_key, amount_cents, currency, status)
       VALUES ($1, $2, $3, $4, 'pending')
       RETURNING id`,
      [input.bookingId, input.idempotencyKey, input.amountCents, input.currency],
    );
    return row!.id;
  } catch (error) {
    if (isPgError(error, PG_UNIQUE_VIOLATION)) {
      throw new BookingError(
        'booking_not_payable',
        'A payment for this booking is already in progress.',
        { idempotencyKey: input.idempotencyKey },
      );
    }
    throw error;
  }
}

/** Returns a result only when this exact key was already fully processed. */
async function replayIfKeySeen(
  idempotencyKey: string,
  bookingId: string,
): Promise<PayForBookingResult | null> {
  const attempt = await queryOne<{
    id: string;
    booking_id: string;
    status: string;
    failure_code: string | null;
    failure_message: string | null;
  }>(
    `SELECT id, booking_id, status, failure_code, failure_message
       FROM payment_attempts WHERE idempotency_key = $1`,
    [idempotencyKey],
  );

  if (!attempt) return null;

  if (attempt.booking_id !== bookingId) {
    throw new BookingError(
      'idempotency_key_reused',
      'That idempotency key was already used for a different booking.',
      { idempotencyKey },
    );
  }

  switch (attempt.status) {
    case 'captured': {
      const booking = await mustGetBooking(bookingId);
      return {
        booking,
        seatNumber: booking.seat_number!,
        paymentAttemptId: attempt.id,
        replayed: true,
      };
    }
    case 'declined':
      throw new BookingError(
        'payment_declined',
        attempt.failure_message ?? 'The card was declined.',
        { bookingId, failureCode: attempt.failure_code, replayed: true },
      );
    case 'voided':
      throw new BookingError(
        attempt.failure_code === 'duplicate' ? 'already_confirmed' : 'class_full',
        'That attempt did not get a seat. Your card was not charged.',
        { bookingId, charged: false, replayed: true },
      );
    case 'capture_failed':
      throw new BookingError(
        'payment_capture_failed',
        attempt.failure_message ?? 'The capture failed.',
        { bookingId, replayed: true },
      );
    default:
      // 'pending' or 'authorized' - a concurrent request owns this key.
      throw new BookingError(
        'booking_not_payable',
        'A payment for this booking is already in progress.',
        { bookingId, idempotencyKey },
      );
  }
}

async function releaseBookingWithoutCharge(bookingId: string, reason: string): Promise<void> {
  await withTransaction(async (client) => {
    await client.query(
      `UPDATE bookings
          SET status = 'cancelled', hold_expires_at = NULL,
              cancellation_reason = $2, updated_at = now()
        WHERE id = $1 AND status = 'pending_payment'`,
      [bookingId, reason],
    );
    await recordEvent(client, {
      bookingId,
      eventType: 'booking_cancelled',
      fromStatus: 'pending_payment',
      toStatus: 'cancelled',
      detail: { reason, charged: false },
    });
  });
}

async function latestAttemptId(bookingId: string): Promise<string> {
  const row = await queryOne<{ id: string }>(
    `SELECT id FROM payment_attempts
      WHERE booking_id = $1 ORDER BY created_at DESC LIMIT 1`,
    [bookingId],
  );
  return row?.id ?? '';
}

export async function getBooking(bookingId: string): Promise<Booking | null> {
  return queryOne<Booking>(`SELECT ${BOOKING_COLUMNS} FROM bookings WHERE id = $1`, [bookingId]);
}

async function mustGetBooking(bookingId: string): Promise<Booking> {
  const booking = await getBooking(bookingId);
  if (!booking) {
    throw new BookingError('booking_not_found', 'That booking does not exist.', { bookingId });
  }
  return booking;
}

export interface BookingDetail extends Booking {
  student_name: string;
  parent_name: string;
  class_title: string;
  subject: string;
  teacher_name: string;
  starts_at: Date;
  price_cents: number;
  currency: string;
  capacity: number;
  seats_remaining: number;
}

export async function getBookingDetail(bookingId: string): Promise<BookingDetail | null> {
  return queryOne<BookingDetail>(
    `SELECT b.id, b.student_id, b.trial_class_id, b.status, b.seat_number,
            b.hold_expires_at, b.cancellation_reason, b.confirmed_at,
            b.created_at, b.updated_at,
            s.full_name  AS student_name,
            p.full_name  AS parent_name,
            c.title      AS class_title,
            c.subject, c.teacher_name, c.starts_at, c.price_cents, c.currency, c.capacity,
            c.capacity - (
                SELECT count(*) FROM bookings x
                 WHERE x.trial_class_id = c.id AND x.status = 'confirmed'
            )::int AS seats_remaining
       FROM bookings b
       JOIN students s      ON s.id = b.student_id
       JOIN parents p       ON p.id = s.parent_id
       JOIN trial_classes c ON c.id = b.trial_class_id
      WHERE b.id = $1`,
    [bookingId],
  );
}

// ---------------------------------------------------------------------------
// Background job
// ---------------------------------------------------------------------------

/**
 * Sweeps abandoned checkouts. Because holds are advisory these rows are not
 * blocking anyone, but leaving them in `pending_payment` forever would make the
 * parent's booking list lie and would keep re-entering a dead checkout.
 *
 * Idempotent and safe to run concurrently - the WHERE clause is the guard.
 */
export async function expireStaleHolds(): Promise<{ expired: number }> {
  return withTransaction(async (client) => {
    const { rows } = await client.query<{ id: string }>(
      `UPDATE bookings
          SET status = 'expired', hold_expires_at = NULL,
              cancellation_reason = 'hold_expired', updated_at = now()
        WHERE status = 'pending_payment'
          AND hold_expires_at <= now()
        RETURNING id`,
    );

    for (const row of rows) {
      await recordEvent(client, {
        bookingId: row.id,
        eventType: 'hold_expired',
        fromStatus: 'pending_payment',
        toStatus: 'expired',
      });
    }

    return { expired: rows.length };
  });
}
