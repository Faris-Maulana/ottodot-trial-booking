import Link from 'next/link';
import { notFound } from 'next/navigation';
import { getBookingDetail } from '@/server/bookings';
import { PaymentPanel } from './payment-panel';

export const dynamic = 'force-dynamic';

const STATUS_LABEL: Record<string, { text: string; badge: string }> = {
  pending_payment: { text: 'Awaiting payment', badge: 'badge-warn' },
  confirmed: { text: 'Confirmed', badge: 'badge-ok' },
  payment_failed: { text: 'Payment failed', badge: 'badge-danger' },
  cancelled: { text: 'Cancelled', badge: 'badge-danger' },
  expired: { text: 'Checkout expired', badge: 'badge-danger' },
};

export default async function BookingPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const booking = await getBookingDetail(id);
  if (!booking) notFound();

  const status = STATUS_LABEL[booking.status] ?? {
    text: booking.status,
    badge: 'badge-warn',
  };

  return (
    <>
      <h1>Booking status</h1>
      <p className="subtitle">
        <span className={`badge ${status.badge}`}>{status.text}</span>
      </p>

      <div className="card">
        <dl className="facts">
          <dt>Child</dt>
          <dd>{booking.student_name}</dd>
          <dt>Parent</dt>
          <dd>{booking.parent_name}</dd>
          <dt>Class</dt>
          <dd>
            {booking.class_title} · {booking.teacher_name}
          </dd>
          <dt>Starts</dt>
          <dd>{new Date(booking.starts_at).toLocaleString()}</dd>
          <dt>Price</dt>
          <dd>
            {(booking.price_cents / 100).toFixed(2)} {booking.currency}
          </dd>
          <dt>Seat</dt>
          <dd>
            {booking.seat_number
              ? `Seat ${booking.seat_number} of ${booking.capacity}`
              : 'Not allocated — a seat is only assigned once payment succeeds'}
          </dd>
          {booking.cancellation_reason ? (
            <>
              <dt>Reason</dt>
              <dd>
                <code>{booking.cancellation_reason}</code>
              </dd>
            </>
          ) : null}
          <dt>Booking ID</dt>
          <dd>
            <code>{booking.id}</code>
          </dd>
        </dl>
      </div>

      {booking.status === 'pending_payment' ? (
        <PaymentPanel
          bookingId={booking.id}
          priceCents={booking.price_cents}
          currency={booking.currency}
          seatsRemaining={booking.seats_remaining}
        />
      ) : null}

      {booking.status === 'confirmed' ? (
        <div className="notice notice-ok">
          Confirmed. {booking.student_name} is on the roster in seat {booking.seat_number}.{' '}
          <Link href={`/admin`}>View the roster</Link>.
        </div>
      ) : null}

      {booking.status !== 'pending_payment' && booking.status !== 'confirmed' ? (
        <div className="row" style={{ marginTop: 20 }}>
          <Link href="/">
            <button type="button" className="secondary">
              Start a new booking
            </button>
          </Link>
        </div>
      ) : null}
    </>
  );
}
