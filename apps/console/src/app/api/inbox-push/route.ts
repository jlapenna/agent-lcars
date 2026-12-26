import { logger } from '@agent-lcars/logging';
import { required } from '@agent-lcars/util-server';

import { auth } from '../../../auth';
import { isAdminGithubLogin } from '../../../lib/deployment';
import {
  decisionKey,
  notificationSnapshotFresh,
} from '../../../lib/inbox-notifications';
import { getInboxPushStore, pushSnapshot } from '../../../lib/inbox-push';
import { withinDeadline } from '../../../lib/within-deadline';

/** Why a check-in shows nothing. Only these reasons are logged by name. */
class CheckInRefused extends Error {}
const CHECK_IN_TIMED_OUT = 'timed out';
const CHECK_IN_DEADLINE_MS = 5_000;

/** A woken worker rechecks subscription, cookie identity, grants and snoozes
 * before requesting an OS notification with the bounded human decision preview.
 * Endpoints never enter URLs/logs.
 * The public origin is AUTH_URL: behind App Hosting, request.url carries the
 * internal Cloud Run host, which no browser Origin header ever matches. */
export async function POST(request: Request) {
  const headers = { 'Cache-Control': 'private, no-store' };
  if (request.headers.get('origin') !== new URL(required('AUTH_URL')).origin)
    return new Response(null, { status: 403, headers });
  const startedAt = Date.now();
  let sentAt: number | undefined;
  try {
    const result = await withinDeadline(
      (async () => {
        const session = await auth();
        if (
          !session?.user.id ||
          !session.user.isAdmin ||
          typeof session.user.login !== 'string' ||
          !isAdminGithubLogin(session.user.login)
        )
          throw new CheckInRefused('unauthorized');
        const raw = await request.text();
        if (raw.length > 4096) throw new CheckInRefused('invalid input');
        const { endpoint, attemptAt } = JSON.parse(raw) as {
          endpoint?: unknown;
          attemptAt?: unknown;
        };
        if (
          typeof attemptAt !== 'number' ||
          !Number.isFinite(attemptAt) ||
          typeof endpoint !== 'string' ||
          endpoint.length > 2048
        )
          throw new CheckInRefused('invalid input');
        sentAt = attemptAt;
        // This browser's cookie names the current principal; a copy of its
        // endpoint held for an earlier sign-in can never check in.
        await getInboxPushStore().release(session.user.id, endpoint);
        if (!(await getInboxPushStore().status(session.user.id, endpoint)))
          throw new CheckInRefused('no live subscription');
        const snapshot = await pushSnapshot(
          session.user.id,
          session.user.login,
        );
        if (!notificationSnapshotFresh(snapshot, Date.now()))
          throw new CheckInRefused('decisions unavailable');
        // The browser was already told no: leave the attempt unreceived, so
        // the next send carries its decisions.
        if (Date.now() - startedAt >= CHECK_IN_DEADLINE_MS)
          throw new CheckInRefused(CHECK_IN_TIMED_OUT);
        const candidates = await getInboxPushStore().receive(
          session.user.id,
          endpoint,
          attemptAt,
        );
        if (!candidates)
          throw new CheckInRefused('attempt superseded or already received');
        const currentByKey = new Map(
          snapshot.decisions.map((current) => [decisionKey(current), current]),
        );
        return {
          ...snapshot,
          decisions: candidates.flatMap((decision) => {
            const current = currentByKey.get(decisionKey(decision));
            return current ? [current] : [];
          }),
        };
      })(),
      CHECK_IN_DEADLINE_MS,
      CHECK_IN_TIMED_OUT,
    );
    return Response.json(result, { headers });
  } catch (error) {
    const timedOut =
      error instanceof Error && error.message === CHECK_IN_TIMED_OUT;
    logger.warn('agent-lcars: Inbox push check-in refused', {
      // Another error's text can hold request data, so it stays out.
      reason:
        error instanceof CheckInRefused || timedOut ? error.message : 'error',
      ...(sentAt === undefined
        ? {}
        : { attemptAgeSeconds: Math.round((Date.now() - sentAt) / 1000) }),
    });
    return new Response(null, { status: 503, headers });
  }
}
