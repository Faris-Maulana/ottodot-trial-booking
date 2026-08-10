import { NextResponse } from 'next/server';
import { BookingError } from '@/lib/errors';
import { errorResponse } from '@/lib/http';
import { getBookingDetail } from '@/server/bookings';

export const dynamic = 'force-dynamic';

/** GET /api/bookings/:id - booking status for the parent-facing screen. */
export async function GET(
  _request: Request,
  { params }: { params: Promise<{ id: string }> },
): Promise<NextResponse> {
  try {
    const { id } = await params;
    const booking = await getBookingDetail(id);
    if (!booking) {
      throw new BookingError('booking_not_found', 'That booking does not exist.', {
        bookingId: id,
      });
    }
    return NextResponse.json({ booking });
  } catch (error) {
    return errorResponse(error);
  }
}
