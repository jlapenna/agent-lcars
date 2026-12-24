import { NextResponse } from 'next/server';

import { loadInboxNotificationSnapshot } from '../../../lib/inbox-notifications-data';
import { withinDeadline } from '../../../lib/within-deadline';

/** Bound the optional HTTP response separately from read-store timeouts. A
 * browser abort cannot cancel an underlying store read, but neither can hold
 * the app's Work mutation queue. Late reads have no side effects. */
export async function GET(): Promise<NextResponse> {
  const headers = { 'Cache-Control': 'private, no-store' };
  try {
    const snapshot = await withinDeadline(
      loadInboxNotificationSnapshot(),
      5_000,
      'Read unavailable',
    );
    return NextResponse.json(snapshot, { headers });
  } catch {
    return NextResponse.json(
      { error: 'Notification source unavailable' },
      { status: 503, headers },
    );
  }
}
