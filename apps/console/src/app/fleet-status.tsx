'use client';

import { Text, VisuallyHidden } from '@mantine/core';
import { useEffect, useState } from 'react';

import type { FleetSummary } from '../lib/agent-activity';

/** Only a producer's original deadline authorizes a capacity claim. Missing
 * evidence fails closed; an SSE heartbeat or RSC fetch cannot renew it. */
function useFreshFleet(fleet: FleetSummary | undefined) {
  // The server has already checked freshness. Zero gives a deterministic
  // hydration snapshot; the mounted clock immediately checks original dates.
  const [now, setNow] = useState(0);
  const githubDeadline = Date.parse(fleet?.githubExpiresAt ?? '');
  const executorDeadline = Date.parse(fleet?.directExecutor?.expiresAt ?? '');
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const update = () => {
      clearTimeout(timer);
      const current = Date.now();
      setNow(current);
      const next = Math.min(
        ...[githubDeadline, executorDeadline].filter(
          (value) => value >= current,
        ),
      );
      if (Number.isFinite(next)) {
        timer = setTimeout(update, Math.min(next - current + 1, 2_147_483_647));
      }
    };
    update();
    window.addEventListener('focus', update);
    document.addEventListener('visibilitychange', update);
    return () => {
      clearTimeout(timer);
      window.removeEventListener('focus', update);
      document.removeEventListener('visibilitychange', update);
    };
  }, [githubDeadline, executorDeadline]);
  return {
    online:
      Number.isFinite(githubDeadline) && now <= githubDeadline
        ? fleet?.online
        : undefined,
    busy:
      Number.isFinite(githubDeadline) && now <= githubDeadline
        ? fleet?.busy
        : undefined,
    registered:
      Number.isFinite(githubDeadline) && now <= githubDeadline
        ? fleet?.registered
        : undefined,
    capacity:
      Number.isFinite(githubDeadline) && now <= githubDeadline
        ? fleet?.capacity
        : undefined,
    directExecutor:
      Number.isFinite(executorDeadline) && now <= executorDeadline
        ? fleet?.directExecutor
        : undefined,
  };
}

/** Small live islands keep the server-owned activity tree out of the client
 * bundle while expiring capacity even when streams stall or never change. */
export function FleetChip({
  fleet,
  executorOnly = false,
}: {
  fleet?: FleetSummary;
  /** Only the direct executor's half, beside a figure that already counts
   * the GitHub runners. */
  executorOnly?: boolean;
}) {
  const fresh = useFreshFleet(fleet);
  if (fleet === undefined) {
    return (
      <Text component="span" size="xs" c="dimmed" data-testid="fleet-chip">
        Runner status unavailable
      </Text>
    );
  }
  return (
    <Text component="span" size="xs" c="dimmed" data-testid="fleet-chip">
      {!executorOnly && (
        <>
          {fresh.online === undefined
            ? 'GitHub runner status unavailable'
            : `${fresh.online} GitHub runner${fresh.online === 1 ? '' : 's'} online (${fresh.busy ?? 0} running)`}
          {' · '}
        </>
      )}
      {fresh.directExecutor === undefined
        ? 'Direct executor status unavailable'
        : `Direct executor ${fresh.directExecutor.ready ? 'ready' : 'not ready'} (limit ${fresh.directExecutor.maxConcurrent})`}
    </Text>
  );
}

/** Runners online, as `online / capacity` when the capacity is known, with
 * the runners running a job beside it: the Bridge's Shuttlebay figure. It
 * expires with its producer like the chip. */
export function FleetOnlineCount({ fleet }: { fleet?: FleetSummary }) {
  const fresh = useFreshFleet(fleet);
  return (
    <>
      <span data-testid="fleet-online">
        {fresh.online === undefined
          ? '—'
          : fresh.capacity === undefined
            ? fresh.online
            : `${fresh.online} / ${fresh.capacity}`}
      </span>
      {fresh.online !== undefined && fresh.busy !== undefined && (
        <span data-testid="fleet-busy"> ({fresh.busy} running)</span>
      )}
    </>
  );
}

/** Busy runners over registered ones, a readout's figure: "2/5", read
 * aloud in full. A dash once the producer's claim expires. */
export function FleetRunnerOccupancy({ fleet }: { fleet?: FleetSummary }) {
  const fresh = useFreshFleet(fleet);
  if (fresh.online === undefined) return <>—</>;
  return (
    <span data-testid="metric-runner-occupancy">
      {/* Running jobs over the lanes' registered runners: one producer. */}
      {fresh.busy ?? 0}/{fresh.registered ?? fresh.online}
      <VisuallyHidden> GitHub runners running</VisuallyHidden>
    </span>
  );
}
