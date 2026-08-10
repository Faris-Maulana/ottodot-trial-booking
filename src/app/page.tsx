import { listParentsWithStudents, listTrialClasses } from '@/server/classes';
import { BookingForm } from './booking-form';

export const dynamic = 'force-dynamic';

/**
 * Data is loaded on the server; the interactive part is a client island that
 * talks to the same public API a mobile app would use.
 */
export default async function HomePage() {
  const [parents, trialClasses] = await Promise.all([
    listParentsWithStudents(),
    listTrialClasses(),
  ]);

  return (
    <>
      <h1>Book a trial class</h1>
      <p className="subtitle">
        Pick a child and an available class. Trial classes seat four students.
      </p>
      <BookingForm
        parents={parents}
        trialClasses={trialClasses.map((trialClass) => ({
          id: trialClass.id,
          title: trialClass.title,
          subject: trialClass.subject,
          teacher_name: trialClass.teacher_name,
          starts_at: trialClass.starts_at.toISOString(),
          capacity: trialClass.capacity,
          seats_remaining: trialClass.seats_remaining,
          pending_count: trialClass.pending_count,
          price_cents: trialClass.price_cents,
          currency: trialClass.currency,
        }))}
      />
    </>
  );
}
