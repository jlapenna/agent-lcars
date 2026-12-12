'use client';

import { useSyncExternalStore } from 'react';

import { RelativeTime, TICK_MS } from '../relative-time';
import { subscribeToTick } from '../shared-tick';

const subscribe = (notify: () => void) => subscribeToTick(TICK_MS, notify);

export function QuotaObservation({
  observedAt,
  staleAt,
  stale,
}: {
  observedAt: string;
  staleAt: number;
  stale: boolean;
}) {
  const expired = useSyncExternalStore(
    subscribe,
    () => stale || Date.now() >= staleAt,
    () => stale,
  );
  return (
    <>
      {expired ? 'Stale · ' : ''}
      <RelativeTime iso={observedAt} />
    </>
  );
}
