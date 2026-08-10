import { NextResponse } from 'next/server';
import { errorResponse, readJson, requireString } from '@/lib/http';
import { createBooking } from '@/server/bookings';

export const dynamic = 'force-dynamic';

/**
 * POST /api/bookings
 * body: { studentId, trialClassId }
 *
 * Opens a checkout. Does NOT reserve a seat - see the README on why holds are
 * advisory. Re-posting for the same child and class returns the existing
 * checkout rather than stacking up rows.
 */
export async function POST(request: Request): Promise<NextResponse> {
  try {
    const body = await readJson<Record<string, unknown>>(request);
    const result = await createBooking({
      studentId: requireString(body, 'studentId'),
      trialClassId: requireString(body, 'trialClassId'),
    });

    return NextResponse.json(
      { booking: result.booking, reused: result.reused },
      { status: result.reused ? 200 : 201 },
    );
  } catch (error) {
    return errorResponse(error);
  }
}
