import { NextResponse } from 'next/server';
import { errorResponse } from '@/lib/http';
import { listParentsWithStudents } from '@/server/classes';

export const dynamic = 'force-dynamic';

/**
 * GET /api/parents - parents and their children.
 *
 * Stands in for "the logged-in parent and their children". There is no auth in
 * this slice; see the README for what would change if there were.
 */
export async function GET(): Promise<NextResponse> {
  try {
    return NextResponse.json({ parents: await listParentsWithStudents() });
  } catch (error) {
    return errorResponse(error);
  }
}
