import { getRoster, listTrialClasses } from '@/server/classes';
import { checkInvariants } from '@/server/invariants';
import { SweepHoldsButton } from './sweep-button';

export const dynamic = 'force-dynamic';

/** What the teaching team and ops would look at before a class runs. */
export default async function AdminPage() {
  const trialClasses = await listTrialClasses();
  const rosters = await Promise.all(trialClasses.map((c) => getRoster(c.id)));
  const invariants = await checkInvariants();

  return (
    <>
      <h1>Rosters</h1>
      <p className="subtitle">Confirmed bookings only. A failed payment never reaches this page.</p>

      <div
        className={`notice ${invariants.ok ? 'notice-ok' : 'notice-danger'}`}
        style={{ marginTop: 0 }}
      >
        {invariants.ok ? (
          <>
            <strong>All invariants hold.</strong> No class is overbooked, no child is
            double-booked, every confirmed seat has a captured payment behind it, and no captured
            payment is missing a seat.
          </>
        ) : (
          <>
            <strong>Invariant violations detected.</strong>
            <pre style={{ overflowX: 'auto' }}>
              {JSON.stringify(invariants.violations, null, 2)}
            </pre>
          </>
        )}
      </div>

      <div className="row">
        <SweepHoldsButton />
        <span className="muted">
          Expires abandoned checkouts. Normally a cron job, exposed here for the demo.
        </span>
      </div>

      {rosters.map((roster) => (
        <section key={roster.trial_class.id} style={{ marginTop: 32 }}>
          <div className="row" style={{ justifyContent: 'space-between' }}>
            <h3 style={{ margin: 0 }}>
              {roster.trial_class.title}{' '}
              <span className="muted">
                · {roster.trial_class.subject} · {roster.trial_class.teacher_name}
              </span>
            </h3>
            <span
              className={`badge ${roster.seats_remaining === 0 ? 'badge-danger' : 'badge-ok'}`}
            >
              {roster.confirmed_count} / {roster.capacity} seats
            </span>
          </div>

          <div className="card" style={{ marginTop: 10, padding: 0 }}>
            {roster.entries.length === 0 ? (
              <p className="muted" style={{ padding: 16, margin: 0 }}>
                No confirmed students yet.
              </p>
            ) : (
              <table>
                <thead>
                  <tr>
                    <th>Seat</th>
                    <th>Student</th>
                    <th>Grade</th>
                    <th>Parent</th>
                    <th>Confirmed</th>
                  </tr>
                </thead>
                <tbody>
                  {roster.entries.map((entry) => (
                    <tr key={entry.booking_id}>
                      <td>{entry.seat_number}</td>
                      <td>{entry.student_name}</td>
                      <td>{entry.grade_level}</td>
                      <td>
                        {entry.parent_name}
                        <br />
                        <span className="muted">{entry.parent_email}</span>
                      </td>
                      <td className="muted">
                        {new Date(entry.confirmed_at).toLocaleString()}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        </section>
      ))}
    </>
  );
}
