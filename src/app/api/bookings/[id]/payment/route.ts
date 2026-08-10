import { NextResponse } from 'next/server';
import { errorResponse, optionalNumber, readJson, requireString } from '@/lib/http';
import { payForBooking } from '@/server/bookings';

export const dynamic = 'force-dynamic';

/**
 * POST /api/bookings/:id/payment
 * body: { cardToken, idempotencyKey, authorizeDelayMs? }
 *
 * Authorises, allocates a seat, then captures. The interesting failure modes all
 * surface here:
 *
 *   402 payment_declined       card refused, no seat touched
 *   402 payment_capture_failed authorised then failed, seat handed back
 *   409 class_full             lost the last seat, card never charged
 *   409 already_confirmed      duplicate, card never charged
 *
 * `authorizeDelayMs` is a demo hook for reproducing the last-seat race by hand.
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
): Promise<NextResponse> {
  try {
    const { id } = await params;
    const body = await readJson<Record<string, unknown>>(request);

    const result = await payForBooking({
      bookingId: id,
      cardToken: requireString(body, 'cardToken'),
      idempotencyKey: requireString(body, 'idempotencyKey'),
      authorizeDelayMs: optionalNumber(body, 'authorizeDelayMs'),
    });

    return NextResponse.json({
      booking: result.booking,
      seat_number: result.seatNumber,
      payment_attempt_id: result.paymentAttemptId,
      replayed: result.replayed,
    });
  } catch (error) {
    return errorResponse(error);
  }
}
