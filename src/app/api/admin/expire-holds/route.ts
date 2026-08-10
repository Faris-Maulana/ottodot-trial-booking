import { NextResponse } from 'next/server';
import { errorResponse } from '@/lib/http';
import { expireStaleHolds } from '@/server/bookings';

export const dynamic = 'force-dynamic';

/**
 * POST /api/admin/expire-holds
 *
 * The background job, exposed as an endpoint so it can be triggered by hand in
 * the demo. In production this is a cron every minute, not an HTTP route an
 * anonymous caller can hit.
 */
export async function POST(): Promise<NextResponse> {
  try {
    return NextResponse.json(await expireStaleHolds());
  } catch (error) {
    return errorResponse(error);
  }
}
