import { query } from '@/lib/db';

/**
 * The properties that must hold for every row in the database, at all times.
 *
 * Constraints and triggers already make most of these unrepresentable. This
 * module exists so they can be asserted from the outside: the tests run it after
 * every concurrency scenario, and `/api/admin/invariants` exposes it so a
 * reviewer can hammer the app and then confirm nothing drifted.
 *
 * In production this is the query a scheduled job runs, alerting on any non-empty
 * violation set.
 */

export interface InvariantViolation {
  invariant: string;
  description: string;
  offenders: Record<string, unknown>[];
}

export interface InvariantReport {
  ok: boolean;
  checkedAt: string;
  violations: InvariantViolation[];
}

interface Check {
  name: string;
  description: string;
  sql: string;
}

const CHECKS: Check[] = [
  {
    name: 'capacity_never_exceeded',
    description: 'A trial class never has more confirmed bookings than its capacity.',
    sql: `SELECT c.id AS trial_class_id, c.title, c.capacity, count(b.id)::int AS confirmed_count
            FROM trial_classes c
            JOIN bookings b ON b.trial_class_id = c.id AND b.status = 'confirmed'
           GROUP BY c.id, c.title, c.capacity
          HAVING count(b.id) > c.capacity`,
  },
  {
    name: 'no_duplicate_confirmed_booking',
    description: 'A child holds at most one confirmed booking per trial class.',
    sql: `SELECT student_id, trial_class_id, count(*)::int AS confirmed_count
            FROM bookings
           WHERE status = 'confirmed'
           GROUP BY student_id, trial_class_id
          HAVING count(*) > 1`,
  },
  {
    name: 'no_shared_seat',
    description: 'Two confirmed bookings never occupy the same seat number.',
    sql: `SELECT trial_class_id, seat_number, count(*)::int AS bookings
            FROM bookings
           WHERE status = 'confirmed'
           GROUP BY trial_class_id, seat_number
          HAVING count(*) > 1`,
  },
  {
    name: 'seat_within_capacity',
    description: 'Every confirmed seat number falls within 1..capacity.',
    sql: `SELECT b.id AS booking_id, b.seat_number, c.capacity
            FROM bookings b
            JOIN trial_classes c ON c.id = b.trial_class_id
           WHERE b.status = 'confirmed'
             AND (b.seat_number IS NULL OR b.seat_number < 1 OR b.seat_number > c.capacity)`,
  },
  {
    name: 'seat_only_when_confirmed',
    description: 'A booking that is not confirmed never holds a seat.',
    sql: `SELECT id AS booking_id, status, seat_number
            FROM bookings
           WHERE status <> 'confirmed' AND seat_number IS NOT NULL`,
  },
  {
    name: 'every_confirmed_seat_is_paid',
    description: 'Every confirmed booking has a captured payment behind it.',
    sql: `SELECT b.id AS booking_id, b.trial_class_id, b.seat_number
            FROM bookings b
           WHERE b.status = 'confirmed'
             AND NOT EXISTS (
                 SELECT 1 FROM payment_attempts pa
                  WHERE pa.booking_id = b.id AND pa.status = 'captured'
             )`,
  },
  {
    name: 'no_charge_without_a_seat',
    description: 'We never keep money from a parent whose child is not on a roster.',
    sql: `SELECT pa.id AS payment_attempt_id, pa.booking_id, b.status AS booking_status
            FROM payment_attempts pa
            JOIN bookings b ON b.id = pa.booking_id
           WHERE pa.status = 'captured'
             AND b.status <> 'confirmed'`,
  },
];

export async function checkInvariants(): Promise<InvariantReport> {
  const violations: InvariantViolation[] = [];

  for (const check of CHECKS) {
    const offenders = await query<Record<string, unknown>>(check.sql);
    if (offenders.length > 0) {
      violations.push({
        invariant: check.name,
        description: check.description,
        offenders,
      });
    }
  }

  return {
    ok: violations.length === 0,
    checkedAt: new Date().toISOString(),
    violations,
  };
}

export const INVARIANT_NAMES = CHECKS.map((check) => check.name);
