import { NextResponse } from 'next/server';
import { errorResponse } from '@/lib/http';
import { checkInvariants } from '@/server/invariants';

export const dynamic = 'force-dynamic';

/**
 * GET /api/admin/invariants
 *
 * Runs every global consistency check and returns 500 if any of them fail.
 * Hammer the booking endpoints however you like, then hit this - if it stays
 * green, nothing drifted. In production this is what a scheduled job alerts on.
 */
export async function GET(): Promise<NextResponse> {
  try {
    const report = await checkInvariants();
    return NextResponse.json(report, { status: report.ok ? 200 : 500 });
  } catch (error) {
    return errorResponse(error);
  }
}
