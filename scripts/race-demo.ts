/**
 * Reproduces the exact scenario from the brief, deterministically:
 *
 *   1. User A selects the last available seat and moves to payment (slow card).
 *   2. User B selects the same seat.
 *   3. User B completes payment first and confirms.
 *   4. User A then tries to complete payment.
 *
 * Expected: exactly one confirmed booking, and User A is never charged.
 *
 * Then runs a 10-way stampede on a single seat as a stronger version of the same
 * property, and finishes with a full invariant sweep.
 *
 *   npm run demo:race
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import './load-env';
import { closePool, getPool, query, queryOne } from '../src/lib/db';
import { isBookingError } from '../src/lib/errors';
import { CARD_TOKENS, capturedTotalCents, getLedgerEntry, resetLedger } from '../src/lib/payments/gateway';
import { createBooking, payForBooking } from '../src/server/bookings';
import { getRoster } from '../src/server/classes';
import { checkInvariants } from '../src/server/invariants';

const RACE_CLASS_ID = '20000000-0000-4000-8000-000000000002'; // Volcanoes, 3 confirmed
const STUDENT_A = '10000000-0000-4000-8000-000000000005'; // Chloe Lee
const STUDENT_B = '10000000-0000-4000-8000-000000000006'; // Yuki Kobayashi

const rule = (label = '') =>
  console.log(`\n${'─'.repeat(72)}${label ? `\n${label}` : ''}`);

async function reseed(): Promise<void> {
  await getPool().query(readFileSync(resolve(process.cwd(), 'db/seed.sql'), 'utf8'));
  resetLedger();
}

function describeFailure(error: unknown): string {
  if (isBookingError(error)) {
    const charged = error.details.charged === false ? ' (card NOT charged)' : '';
    return `${error.code}: ${error.message}${charged}`;
  }
  return String(error);
}

async function seatsLeft(classId: string): Promise<number> {
  const row = await queryOne<{ seats_remaining: number }>(
    `SELECT (c.capacity - count(b.id) FILTER (WHERE b.status = 'confirmed'))::int AS seats_remaining
       FROM trial_classes c LEFT JOIN bookings b ON b.trial_class_id = c.id
      WHERE c.id = $1 GROUP BY c.capacity`,
    [classId],
  );
  return row?.seats_remaining ?? 0;
}

// ---------------------------------------------------------------------------

async function scenarioLastSeatRace(): Promise<void> {
  rule('SCENARIO 1 — the last-seat race from the brief');
  await reseed();

  console.log(`Seats left in "Volcanoes & Earthquakes": ${await seatsLeft(RACE_CLASS_ID)}`);

  // 1 & 2: both parents open checkout on the same last seat.
  const bookingA = await createBooking({ studentId: STUDENT_A, trialClassId: RACE_CLASS_ID });
  const bookingB = await createBooking({ studentId: STUDENT_B, trialClassId: RACE_CLASS_ID });
  console.log(`\nUser A opened checkout  → booking ${bookingA.booking.id}`);
  console.log(`User B opened checkout  → booking ${bookingB.booking.id}`);
  console.log('Both are pending_payment. Neither holds a seat yet.');

  // 3 & 4: A is on a slow card, B pays immediately and wins.
  const attemptA = payForBooking({
    bookingId: bookingA.booking.id,
    cardToken: CARD_TOKENS.SLOW,
    idempotencyKey: 'demo-race-a',
    authorizeDelayMs: 400,
  });

  await new Promise((r) => setTimeout(r, 50));

  const attemptB = payForBooking({
    bookingId: bookingB.booking.id,
    cardToken: CARD_TOKENS.SUCCESS,
    idempotencyKey: 'demo-race-b',
    authorizeDelayMs: 0,
  });

  const [resultA, resultB] = await Promise.allSettled([attemptA, attemptB]);

  console.log('\nOutcome');
  console.log(
    `  User B: ${
      resultB.status === 'fulfilled'
        ? `CONFIRMED in seat ${resultB.value.seatNumber}`
        : `rejected — ${describeFailure(resultB.reason)}`
    }`,
  );
  console.log(
    `  User A: ${
      resultA.status === 'fulfilled'
        ? `CONFIRMED in seat ${resultA.value.seatNumber}`
        : `rejected — ${describeFailure(resultA.reason)}`
    }`,
  );

  // The money question: was the loser charged?
  const attemptRowA = await queryOne<{ status: string; provider_ref: string | null }>(
    `SELECT status, provider_ref FROM payment_attempts WHERE idempotency_key = 'demo-race-a'`,
  );
  const ledgerA = attemptRowA?.provider_ref ? getLedgerEntry(attemptRowA.provider_ref) : undefined;

  console.log(`\nUser A's payment attempt : ${attemptRowA?.status}`);
  console.log(`User A at the gateway    : ${ledgerA?.status ?? 'never authorized'}`);
  console.log(`Total money captured     : ${(capturedTotalCents() / 100).toFixed(2)} SGD (one seat)`);

  const events = await query<{ event_type: string; from_status: string; to_status: string }>(
    `SELECT event_type, from_status, to_status FROM booking_events
      WHERE booking_id = $1 ORDER BY id`,
    [bookingA.booking.id],
  );
  console.log("\nUser A's audit trail:");
  for (const event of events) {
    console.log(`  · ${event.event_type} (${event.from_status ?? '—'} → ${event.to_status ?? '—'})`);
  }

  const roster = await getRoster(RACE_CLASS_ID);
  console.log(`\nFinal roster (${roster.confirmed_count}/${roster.capacity}):`);
  for (const entry of roster.entries) {
    console.log(`  seat ${entry.seat_number}: ${entry.student_name}`);
  }
}

async function scenarioStampede(): Promise<void> {
  rule('SCENARIO 2 — 10 parents, 1 seat, all paying at the same instant');
  await reseed();

  // Give every contender their own child so duplicate-prevention is not what
  // saves us here; the only thing standing between them is seat allocation.
  const studentIds = await query<{ id: string }>(
    `INSERT INTO students (parent_id, full_name, grade_level)
     SELECT '00000000-0000-4000-8000-000000000001', 'Racer ' || g, 4
       FROM generate_series(1, 10) AS g
     RETURNING id`,
  );

  const bookings = await Promise.all(
    studentIds.map((student) =>
      createBooking({ studentId: student.id, trialClassId: RACE_CLASS_ID }),
    ),
  );

  const results = await Promise.allSettled(
    bookings.map((booking, index) =>
      payForBooking({
        bookingId: booking.booking.id,
        cardToken: CARD_TOKENS.SUCCESS,
        idempotencyKey: `demo-stampede-${index}`,
        authorizeDelayMs: 0,
      }),
    ),
  );

  const winners = results.filter((r) => r.status === 'fulfilled');
  const losers = results.filter((r) => r.status === 'rejected');

  console.log(`\nConfirmed : ${winners.length}`);
  console.log(`Rejected  : ${losers.length}`);
  console.log(`Captured  : ${(capturedTotalCents() / 100).toFixed(2)} SGD`);
  console.log(`\nExpected  : exactly 1 confirmed, 9 rejected, 32.00 SGD captured`);
  console.log(
    winners.length === 1 && capturedTotalCents() === 3200
      ? '✓ PASS — one seat sold, one card charged'
      : '✗ FAIL — invariant broken',
  );
}

async function main(): Promise<void> {
  await scenarioLastSeatRace();
  await scenarioStampede();

  rule('INVARIANT SWEEP');
  const report = await checkInvariants();
  if (report.ok) {
    console.log('✓ all invariants hold');
  } else {
    console.log('✗ violations found:');
    console.dir(report.violations, { depth: 6 });
  }

  rule();
  await closePool();
  process.exit(report.ok ? 0 : 1);
}

main().catch(async (error: unknown) => {
  console.error(error);
  await closePool();
  process.exit(1);
});
