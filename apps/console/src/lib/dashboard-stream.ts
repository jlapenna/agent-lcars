import 'server-only';

import { logger } from '@agent-lcars/logging';
import { getAgentTelemetryReaderFirestore } from '@agent-lcars/telemetry/server';
import { required } from '@agent-lcars/util-server';
import { Firestore } from '@google-cloud/firestore';

import type { DashboardSignal } from './dashboard-stream-contract';
import { SESSION_ATTENTION } from './session-attention-store';

// One connection per server process; each subscription is owned by its request.
let broker: Firestore | undefined;

/** Bounded change feeds, not dashboard data. Lifecycle writers advance these
 * timestamps on every accepted change; anchor removal retains its watermark.
 * Anchor sourceUpdatedAt is deliberately
 * NOT used: a late webhook must still invalidate an open dashboard. Initial
 * snapshots also invalidate, covering any gap while the browser disconnected.
 * Only automatic single-field indexes are needed. No GitHub calls or polling.
 */
export function subscribeDashboardChanges(
  onSignal: (signal: DashboardSignal) => void,
  sessionId?: string,
): () => void {
  const stops: (() => void)[] = [];
  let closed = false;
  let degraded = false;
  let remaining = 7;
  const signal = () => {
    if (!closed && remaining === 0)
      onSignal({ state: degraded ? 'degraded' : 'live', changed: true });
  };
  const stop = () => {
    closed = true;
    for (const unsubscribe of stops.splice(0)) unsubscribe();
  };
  function unavailable(error: unknown) {
    if (closed) return;
    logger.error('agent-lcars: dashboard subscription unavailable:', error);
    stop();
    onSignal({ state: 'degraded', changed: false });
  }
  if (sessionId) {
    void Promise.resolve(getAgentTelemetryReaderFirestore())
      .then((db) => {
        if (closed) return;
        stops.push(
          db
            .collection('sessions')
            .doc(sessionId)
            .onSnapshot(() => {
              if (!closed) onSignal({ state: 'live', changed: true });
            }, unavailable),
        );
      })
      .catch(unavailable);
    return stop;
  }
  const listen = (firestore: Firestore, collection: string, field: string) => {
    let initial = true;
    let previous: string | undefined;
    const initialized = () => {
      if (initial) {
        initial = false;
        remaining -= 1;
      }
    };
    stops.push(
      firestore
        .collection(collection)
        .orderBy(field, 'desc')
        .limit(200)
        .onSnapshot(
          (snapshot) => {
            // Admission watermarks are bookkeeping, not lifecycle changes.
            // Invalidating on every Task write would refresh the Inbox and
            // immediately write another observation watermark forever.
            const current = JSON.stringify(
              snapshot.docs.map((doc) => [doc.id, doc.get(field)]),
            );
            const changed = current !== previous;
            previous = current;
            initialized();
            if (changed) signal();
          },
          (error) => {
            logger.error('agent-lcars: dashboard listener failed:', error);
            degraded = true;
            initialized();
            signal();
          },
        ),
    );
  };
  try {
    broker ??= new Firestore({
      projectId: required('PROJECT_ID'),
      databaseId: required('DISPATCH_FIRESTORE_DATABASE_ID'),
    });
    listen(broker, 'orchestrator-github-anchors', 'streamChangedAt');
    listen(broker, 'orchestrator-tasks', 'task.updatedAt');
    listen(broker, 'orchestrator-runs', 'updatedAt');
    listen(broker, 'work-interactions', 'updatedAt');
    // Not reportedAt: hosts re-confirm a standing wait every few minutes, and
    // that changes nothing the Inbox shows.
    listen(broker, SESSION_ATTENTION, 'since');
    void Promise.resolve(getAgentTelemetryReaderFirestore())
      .then((telemetry) => {
        if (closed) return;
        listen(telemetry, 'sessions', 'lastActivityAt');
        listen(telemetry, 'runner-status', 'updatedAt');
      })
      .catch(unavailable);
  } catch (error) {
    unavailable(error);
  }
  return stop;
}
