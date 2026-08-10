import { query, queryOne } from '@/lib/db';
import { BookingError } from '@/lib/errors';
import type { Parent, Roster, RosterEntry, Student, TrialClass, TrialClassWithAvailability } from '@/lib/types';

/**
 * Availability is derived from confirmed bookings, never from a stored counter.
 * A denormalised count would be faster but can drift from the bookings table,
 * and a wrong seat count on a four-seat class is worse than an extra scan.
 */
export async function listTrialClasses(): Promise<TrialClassWithAvailability[]> {
  return query<TrialClassWithAvailability>(
    `SELECT c.*,
            coalesce(b.confirmed_count, 0)::int AS confirmed_count,
            (c.capacity - coalesce(b.confirmed_count, 0))::int AS seats_remaining,
            coalesce(b.pending_count, 0)::int AS pending_count
       FROM trial_classes c
       LEFT JOIN (
            SELECT trial_class_id,
                   count(*) FILTER (WHERE status = 'confirmed') AS confirmed_count,
                   count(*) FILTER (WHERE status = 'pending_payment'
                                      AND hold_expires_at > now()) AS pending_count
              FROM bookings
             GROUP BY trial_class_id
       ) b ON b.trial_class_id = c.id
      ORDER BY c.starts_at ASC`,
  );
}

export async function getTrialClass(id: string): Promise<TrialClassWithAvailability | null> {
  const rows = await query<TrialClassWithAvailability>(
    `SELECT c.*,
            (SELECT count(*) FROM bookings b
              WHERE b.trial_class_id = c.id AND b.status = 'confirmed')::int AS confirmed_count,
            (c.capacity - (SELECT count(*) FROM bookings b
              WHERE b.trial_class_id = c.id AND b.status = 'confirmed'))::int AS seats_remaining,
            (SELECT count(*) FROM bookings b
              WHERE b.trial_class_id = c.id AND b.status = 'pending_payment'
                AND b.hold_expires_at > now())::int AS pending_count
       FROM trial_classes c
      WHERE c.id = $1`,
    [id],
  );
  return rows[0] ?? null;
}

/**
 * The roster the teaching team works from before class.
 *
 * Only `confirmed` bookings appear. This is the requirement that a failed
 * payment must never put a child in the room, and it holds by construction:
 * a booking cannot carry a seat number unless it is confirmed (see the
 * bookings_seat_iff_confirmed check constraint).
 */
export async function getRoster(trialClassId: string): Promise<Roster> {
  const trialClass = await queryOne<TrialClass>(`SELECT * FROM trial_classes WHERE id = $1`, [
    trialClassId,
  ]);

  if (!trialClass) {
    throw new BookingError('class_not_found', 'That trial class does not exist.', {
      trialClassId,
    });
  }

  const entries = await query<RosterEntry>(
    `SELECT b.seat_number,
            b.id         AS booking_id,
            s.id         AS student_id,
            s.full_name  AS student_name,
            s.grade_level,
            p.full_name  AS parent_name,
            p.email      AS parent_email,
            b.confirmed_at
       FROM bookings b
       JOIN students s ON s.id = b.student_id
       JOIN parents  p ON p.id = s.parent_id
      WHERE b.trial_class_id = $1
        AND b.status = 'confirmed'
      ORDER BY b.seat_number ASC`,
    [trialClassId],
  );

  return {
    trial_class: trialClass,
    capacity: trialClass.capacity,
    confirmed_count: entries.length,
    seats_remaining: trialClass.capacity - entries.length,
    entries,
  };
}

export async function listParentsWithStudents(): Promise<
  Array<Parent & { students: Student[] }>
> {
  const parents = await query<Parent>(`SELECT id, full_name, email FROM parents ORDER BY full_name`);
  const students = await query<Student>(
    `SELECT id, parent_id, full_name, grade_level FROM students ORDER BY full_name`,
  );

  return parents.map((parent) => ({
    ...parent,
    students: students.filter((student) => student.parent_id === parent.id),
  }));
}
