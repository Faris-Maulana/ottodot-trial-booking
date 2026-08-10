import { NextResponse } from 'next/server';
import { errorResponse } from '@/lib/http';
import { getRoster } from '@/server/classes';

export const dynamic = 'force-dynamic';

/**
 * GET /api/trial-classes/:id/roster
 *
 * What the teaching team reads before class. Confirmed bookings only - a booking
 * cannot appear here unless a payment was captured for it.
 */
export async function GET(
  _request: Request,
  { params }: { params: Promise<{ id: string }> },
): Promise<NextResponse> {
  try {
    const { id } = await params;
    return NextResponse.json(await getRoster(id));
  } catch (error) {
    return errorResponse(error);
  }
}
