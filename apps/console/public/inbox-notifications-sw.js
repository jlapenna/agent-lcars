/* No authenticated response caching. Push payload carries identifiers only;
 * decision previews come only from the authenticated /api/inbox-push response. */
function previewLine(text, limit) {
  if (typeof text !== 'string') return '';
  const first = text.trim().split(/\r?\n/, 1)[0]?.replace(/\s+/g, ' ').trim();
  if (!first) return '';
  return first.length <= limit
    ? first
    : first.slice(0, limit - 1).trimEnd() + '…';
}

function formatNotification(decisions) {
  const defaultTitle = 'Agent LCARS';
  const defaultBody =
    'A new human decision is available. Open the Inbox to review.';
  if (decisions.length === 1) {
    const only = decisions[0];
    const title =
      typeof only.title === 'string' && only.title.trim()
        ? only.title.trim()
        : defaultTitle;
    const body =
      typeof only.decision === 'string' && only.decision.trim()
        ? only.decision.trim()
        : defaultBody;
    return { title, body };
  }
  if (decisions.length > 1) {
    const title = defaultTitle + ' — ' + decisions.length + ' human decisions';
    const lines = decisions
      .slice(0, 3)
      .map((d) => {
        // Which item or session it is, then what it asks.
        const title = previewLine(d.title, 140);
        const summary = previewLine(d.decision, 140);
        return title && summary ? title + ' — ' + summary : title || summary;
      })
      .filter(Boolean)
      .map((line) => '• ' + line);
    if (lines.length === 0)
      return {
        title,
        body: 'New human decisions are available. Open the Inbox to review.',
      };
    if (decisions.length > 3)
      lines.push('… and ' + (decisions.length - 3) + ' more');
    return { title, body: lines.join('\n') };
  }
  return { title: defaultTitle, body: defaultBody };
}

const PUSH_TAG = 'lcars-inbox-push';

/** The user opened or dismissed a background notification: tell the server,
 * so it does not spend a push on clearing it. Best effort. */
async function reportDismissed(notification) {
  try {
    const dismissedAt = notification.data?.attemptAt;
    if (typeof dismissedAt !== 'number') return;
    const subscription = await self.registration.pushManager.getSubscription();
    if (!subscription) return;
    await fetch('/api/inbox-push', {
      method: 'POST',
      credentials: 'include',
      cache: 'no-store',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ endpoint: subscription.endpoint, dismissedAt }),
      signal: AbortSignal.timeout(5000),
    });
  } catch {
    /* At worst a later push finds nothing to clear. */
  }
}

self.addEventListener('push', (event) => {
  event.waitUntil(
    (async () => {
      try {
        // Freshness is judged by the receiver on the server clock: comparing
        // server timestamps with this device's clock drops pushes under skew.
        const payload = event.data?.json();
        if (!payload || typeof payload.attemptAt !== 'number') return;
        const subscription =
          await self.registration.pushManager.getSubscription();
        if (!subscription) return;
        const response = await fetch('/api/inbox-push', {
          method: 'POST',
          credentials: 'include',
          cache: 'no-store',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            endpoint: subscription.endpoint,
            attemptAt: payload.attemptAt,
            canRefresh: true,
          }),
          signal: AbortSignal.timeout(5000),
        });
        if (!response.ok) return;
        const snapshot = await response.json();
        if (!snapshot.available || snapshot.principalId !== payload.principalId)
          return;
        let current = snapshot.decisions;
        // A refresh updates what is on display. It never announces, and never
        // brings back a notification the user already dismissed.
        const refresh = snapshot.refresh === true;
        if (refresh) {
          const displayed = await self.registration.getNotifications({
            tag: PUSH_TAG,
          });
          const shown = displayed[0]?.data;
          // An open page or a later push may have updated it since this
          // check-in was read: only ever remove from what it lists now.
          if (
            !shown?.decisions ||
            shown.principalId !== snapshot.principalId ||
            shown.attemptAt > payload.attemptAt ||
            ['queue', 'activity', 'native'].some(
              (key) => snapshot.sourceTimes[key] < shown.sourceTimes[key],
            )
          )
            return;
          current = current.filter((decision) =>
            shown.decisions.some(
              ({ id, generation }) =>
                id === decision.id && generation === decision.generation,
            ),
          );
          if (!current.length)
            for (const notification of displayed) notification.close();
        }
        if (!current.length) return;
        const href =
          current.length === 1
            ? '/inbox?' + new URLSearchParams({ item: current[0].id })
            : '/inbox';
        const notice = formatNotification(current);
        await self.registration.showNotification(notice.title, {
          body: notice.body,
          tag: PUSH_TAG,
          silent: refresh,
          data: {
            href,
            principalId: snapshot.principalId,
            sourceTimes: snapshot.sourceTimes,
            decisions: current.map(({ id, generation }) => ({
              id,
              generation,
            })),
            attemptAt: payload.attemptAt,
          },
        });
      } catch {
        /* A revoked, expired or unavailable source stays quiet. */
      }
    })(),
  );
});
self.addEventListener('install', (event) =>
  event.waitUntil(self.skipWaiting()),
);
self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const target = new URL('/inbox', self.location.origin);
  try {
    const supplied = new URL(
      event.notification.data?.href,
      self.location.origin,
    );
    if (
      supplied.origin === self.location.origin &&
      supplied.pathname === '/inbox'
    ) {
      const item = supplied.searchParams.get('item');
      if (item && item.length <= 200) target.searchParams.set('item', item);
    }
  } catch {
    /* A malformed link opens the authenticated Inbox. */
  }
  event.waitUntil(
    Promise.all([
      self.clients.openWindow(target.href),
      reportDismissed(event.notification),
    ]),
  );
});
self.addEventListener('notificationclose', (event) =>
  event.waitUntil(reportDismissed(event.notification)),
);
