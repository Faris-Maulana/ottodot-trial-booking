'use client';

import { useRouter } from 'next/navigation';
import { useState } from 'react';

interface StudentOption {
  id: string;
  full_name: string;
  grade_level: number;
}

interface ParentOption {
  id: string;
  full_name: string;
  students: StudentOption[];
}

interface ClassOption {
  id: string;
  title: string;
  subject: string;
  teacher_name: string;
  starts_at: string;
  capacity: number;
  seats_remaining: number;
  pending_count: number;
  price_cents: number;
  currency: string;
}

function formatWhen(iso: string): string {
  return new Date(iso).toLocaleString(undefined, {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    hour: 'numeric',
    minute: '2-digit',
  });
}

export function BookingForm({
  parents,
  trialClasses,
}: {
  parents: ParentOption[];
  trialClasses: ClassOption[];
}) {
  const router = useRouter();
  const [studentId, setStudentId] = useState<string | null>(null);
  const [trialClassId, setTrialClassId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  async function submit() {
    if (!studentId || !trialClassId) return;
    setSubmitting(true);
    setError(null);

    try {
      const response = await fetch('/api/bookings', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ studentId, trialClassId }),
      });
      const payload = await response.json();

      if (!response.ok) {
        setError(payload.error?.message ?? 'Could not start this booking.');
        return;
      }
      router.push(`/bookings/${payload.booking.id}`);
    } catch {
      setError('Could not reach the server.');
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <>
      <h2>1 · Choose a child</h2>
      <div className="grid grid-2">
        {parents.flatMap((parent) =>
          parent.students.map((student) => (
            <button
              key={student.id}
              type="button"
              className="option"
              aria-pressed={studentId === student.id}
              onClick={() => setStudentId(student.id)}
            >
              <span>
                <strong>{student.full_name}</strong>
                <small>
                  Grade {student.grade_level} · {parent.full_name}
                </small>
              </span>
            </button>
          )),
        )}
      </div>

      <h2>2 · Choose a class</h2>
      <div className="grid">
        {trialClasses.map((trialClass) => {
          const full = trialClass.seats_remaining <= 0;
          return (
            <button
              key={trialClass.id}
              type="button"
              className="option"
              disabled={full}
              aria-pressed={trialClassId === trialClass.id}
              onClick={() => setTrialClassId(trialClass.id)}
            >
              <span>
                <strong>{trialClass.title}</strong>
                <small>
                  {trialClass.subject} · {trialClass.teacher_name} ·{' '}
                  {formatWhen(trialClass.starts_at)} ·{' '}
                  {(trialClass.price_cents / 100).toFixed(2)} {trialClass.currency}
                </small>
              </span>
              <span className={`badge ${full ? 'badge-danger' : 'badge-ok'}`}>
                {full ? 'Full' : `${trialClass.seats_remaining} of ${trialClass.capacity} left`}
              </span>
            </button>
          );
        })}
      </div>

      {/* Seat counts are a snapshot, not a reservation. Saying so up front is the
          honest version of the last-seat race. */}
      <p className="muted" style={{ marginTop: 12 }}>
        Seats are allocated when payment completes, not when you select a class. If someone
        else pays first, you will not be charged.
      </p>

      {error ? <div className="notice notice-danger">{error}</div> : null}

      <div className="row" style={{ marginTop: 20 }}>
        <button
          type="button"
          className="primary"
          disabled={!studentId || !trialClassId || submitting}
          onClick={submit}
        >
          {submitting ? 'Starting…' : 'Continue to payment'}
        </button>
      </div>
    </>
  );
}
