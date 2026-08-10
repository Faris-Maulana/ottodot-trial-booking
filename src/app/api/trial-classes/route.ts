import { NextResponse } from 'next/server';
import { errorResponse } from '@/lib/http';
import { listTrialClasses } from '@/server/classes';

export const dynamic = 'force-dynamic';

/** GET /api/trial-classes - every trial class with live seat availability. */
export async function GET(): Promise<NextResponse> {
  try {
    return NextResponse.json({ trial_classes: await listTrialClasses() });
  } catch (error) {
    return errorResponse(error);
  }
}
