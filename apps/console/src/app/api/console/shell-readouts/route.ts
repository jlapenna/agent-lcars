import { NextResponse } from 'next/server';

import { loadShellReadouts } from '../../../../lib/shell-readouts';
import { withinDeadline } from '../../../../lib/within-deadline';

/** The console frame's figures (rail readouts, destination counts, identity)
 * for the signed-in user. Bounded so a slow source leaves the frame showing
 * unavailable markers rather than holding the request open. */
export async function GET(): Promise<NextResponse> {
  const headers = { 'Cache-Control': 'private, no-store' };
  try {
    const readouts = await withinDeadline(
      loadShellReadouts(),
      8_000,
      'Read unavailable',
    );
    if (!readouts) {
      return NextResponse.json(
        { error: 'Unauthorized' },
        { status: 401, headers },
      );
    }
    return NextResponse.json(readouts, { headers });
  } catch {
    return NextResponse.json(
      { error: 'Console readouts unavailable' },
      { status: 503, headers },
    );
  }
}
