import { useEffect } from 'react';

import {
  decisionsStillWaiting,
  type DisplayedNotificationData,
  formatInboxNotification,
  NOTIFICATION_PUSH_TAG,
  NOTIFICATION_SCOPE,
  notificationHref,
  notificationSnapshotFresh,
  notificationSourcesRegressed,
  openTabNotificationTag,
  stripDecisionPreview,
} from '../lib/inbox-notifications';
import { readInboxNotificationSnapshot } from '../lib/inbox-notifications-client';

const CHECK_MS = 30_000;

/** Page-initiated closes fire no `notificationclose`, so the page reports a
 * cleared background notification itself. Best effort: at worst a later push
 * finds nothing to clear. */
async function reportCleared(
  registration: ServiceWorkerRegistration,
  dismissedAt: number,
) {
  const subscription = await registration.pushManager.getSubscription();
  if (!subscription) return;
  await fetch('/api/inbox-push', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ endpoint: subscription.endpoint, dismissedAt }),
    signal: AbortSignal.timeout(5_000),
  });
}

/** Removes resolved decisions from this browser's displayed notifications.
 * The snapshot is read only when one of them is on display. */
async function clearResolved(principalId: string, active: () => boolean) {
  const registration =
    await navigator.serviceWorker.getRegistration(NOTIFICATION_SCOPE);
  if (!registration) return;
  const tags = [NOTIFICATION_PUSH_TAG, openTabNotificationTag(principalId)];
  const read = async () =>
    (
      await Promise.all(
        tags.map((tag) => registration.getNotifications({ tag })),
      )
    )
      .flat()
      .flatMap((notification) => {
        const data = notification.data as DisplayedNotificationData | undefined;
        return data?.decisions && data.principalId === principalId
          ? [{ notification, data }]
          : [];
      });
  if ((await read()).length === 0) return;
  const snapshot = await readInboxNotificationSnapshot();
  if (
    !active() ||
    snapshot.principalId !== principalId ||
    !notificationSnapshotFresh(snapshot, Date.now())
  )
    return;
  // Read again: a newer notification may have replaced one meanwhile.
  for (const { notification, data } of await read()) {
    if (notificationSourcesRegressed(snapshot.sourceTimes, data.sourceTimes))
      continue;
    const remaining = decisionsStillWaiting(data.decisions, snapshot);
    if (remaining.length === data.decisions.length) continue;
    if (remaining.length > 0) {
      const { title, body } = formatInboxNotification(remaining);
      await registration.showNotification(title, {
        body,
        tag: notification.tag,
        silent: true,
        data: {
          ...data,
          href: notificationHref(remaining),
          sourceTimes: snapshot.sourceTimes,
          decisions: remaining.map(stripDecisionPreview),
        } satisfies DisplayedNotificationData,
      });
      continue;
    }
    notification.close();
    if (data.attemptAt !== undefined)
      await reportCleared(registration, data.attemptAt);
  }
}

/** Runs on every signed-in Console page while it is visible. */
export function useClearResolvedNotifications(principalId: string) {
  useEffect(() => {
    if (!('serviceWorker' in navigator) || !('Notification' in window)) return;
    let mounted = true;
    let running = false;
    const check = async () => {
      if (running || document.visibilityState !== 'visible') return;
      running = true;
      try {
        await clearResolved(principalId, () => mounted);
      } catch {
        // Unavailable data or browser APIs leave the notification as it is.
      } finally {
        running = false;
      }
    };
    const run = () => void check();
    run();
    const timer = setInterval(run, CHECK_MS);
    document.addEventListener('visibilitychange', run);
    return () => {
      mounted = false;
      clearInterval(timer);
      document.removeEventListener('visibilitychange', run);
    };
  }, [principalId]);
}
