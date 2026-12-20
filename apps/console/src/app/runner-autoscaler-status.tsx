'use client';

import { PIPELINES } from '@agent-lcars/work';
import { Anchor, Badge, Group, Stack, Text } from '@mantine/core';
import { type ReactNode, useEffect, useState } from 'react';

import type {
  ArcLaneStatus,
  AutoscalerStatusResult,
  QueueExecutorStatus,
} from '../lib/autoscaler-status';
import {
  RUNNER_STATUS_EVENT,
  RUNNER_STATUS_STALENESS_MS,
} from '../lib/runner-status-contract';
import { expireTokenRate, type TokenRate } from '../lib/token-rate';
import { DataWarnings } from './console-header';
import { ConsoleWorkspace } from './console-workspace';
import { DataTable } from './data-table';
import { formatDuration } from './format';
import { OpsPanel, StateMark, UNAVAILABLE } from './ops-primitives';
import { RelativeTime } from './relative-time';
import { RunnerFleetPanel } from './runner-fleet-panel';
import { onlineRunnerCount, runnerFitMeta, RunnerRow } from './runner-rows';
import {
  executorMatches,
  laneMatches,
  runnerMatches,
  type ShuttlebayFilters,
} from './shuttlebay/shuttlebay-view-filters';

export const RUNNER_STATUS_STREAM_URL = '/api/runner-status/stream';
/** Local clock only: re-checks the last snapshot's age. No network. */
const EXPIRY_CHECK_INTERVAL_MS = 10_000;
const STALENESS_MS = RUNNER_STATUS_STALENESS_MS;
/** Backoff for reopening a stream the browser closed after an HTTP error. */
const STREAM_RETRY_MIN_MS = 5_000;
const STREAM_RETRY_MAX_MS = 60_000;

/** Removes a last-known snapshot once its producer's timestamp crosses the
 * same staleness boundary used by the server. A stopped producer writes
 * nothing, so no server event arrives to say so; and a browser that loses
 * auth/network access receives no events at all. Either way the panel must
 * not keep showing a dead snapshot as live. */
export function expireAutoscalerStatuses(
  result: AutoscalerStatusResult,
  now = Date.now(),
): AutoscalerStatusResult {
  const queueExecutor = result.queueExecutor;
  const lanes = result.lanes?.filter((status) => {
    const updatedAt = Date.parse(status.updatedAt);
    return Number.isFinite(updatedAt) && now - updatedAt <= STALENESS_MS;
  });
  const freshQueueExecutor =
    queueExecutor !== undefined &&
    Number.isFinite(Date.parse(queueExecutor.updatedAt)) &&
    now - Date.parse(queueExecutor.updatedAt) <= STALENESS_MS
      ? queueExecutor
      : undefined;
  const hostInventory =
    result.hostInventory &&
    Number.isFinite(Date.parse(result.hostInventory.updatedAt)) &&
    now - Date.parse(result.hostInventory.updatedAt) <= STALENESS_MS
      ? result.hostInventory
      : undefined;
  const admission = result.providerAdmission;
  const freshAdmission =
    admission !== undefined &&
    Number.isFinite(Date.parse(admission.observedAt)) &&
    now - Date.parse(admission.observedAt) <= STALENESS_MS &&
    !admission.providers.some(
      (provider) =>
        provider.cooldown !== undefined &&
        Date.parse(admission.observedAt) <
          Date.parse(provider.cooldown.expiresAt) &&
        now >= Date.parse(provider.cooldown.expiresAt),
    )
      ? admission
      : undefined;
  if (
    lanes?.length === result.lanes?.length &&
    freshQueueExecutor === queueExecutor &&
    hostInventory === result.hostInventory &&
    freshAdmission === admission
  ) {
    return result;
  }
  return {
    ...result,
    ...(lanes === undefined ? {} : { lanes }),
    ...(result.lanesIncomplete || lanes?.length !== result.lanes?.length
      ? { lanesIncomplete: true }
      : {}),
    queueExecutor: freshQueueExecutor,
    hostInventory,
    providerAdmission: freshAdmission,
    warnings: Array.from(
      new Set([
        ...result.warnings,
        ...(lanes?.length !== result.lanes?.length ||
        freshQueueExecutor !== queueExecutor
          ? ['Runner capacity status is stale.']
          : []),
        ...(freshAdmission !== admission
          ? [
              'Provider queue and cooldown status is stale or awaiting reset refresh.',
            ]
          : []),
      ]),
    ),
  };
}

/** The executor's claim window, exact: a fresh baseline samples seconds. */
function claimWindowLength(window: { windowStart: string; windowEnd: string }) {
  return formatDuration(
    (Date.parse(window.windowEnd) - Date.parse(window.windowStart)) / 1000,
  );
}

function ProviderAdmissionRows({
  result,
  agent,
}: {
  result: AutoscalerStatusResult;
  /** The toolbar's agent filter: one provider's row. */
  agent?: string;
}) {
  const admission = result.providerAdmission;
  const executor = result.queueExecutor;
  return (
    <>
      {PIPELINES.filter((pipeline) => !agent || pipeline === agent).map(
        (pipeline) => {
          const provider = admission?.providers.find(
            (value) => value.pipeline === pipeline,
          );
          const cooldown = provider?.cooldown;
          const cooling =
            cooldown !== undefined &&
            Date.parse(cooldown.expiresAt) > Date.now();
          const window = executor?.claims;
          const executorAccepting =
            executor !== undefined &&
            executor.ready &&
            executor.activeRuns !== undefined &&
            executor.activeRuns < executor.maxConcurrent;
          const paused =
            executor !== undefined &&
            (!executor.ready ||
              (executor.activeRuns !== undefined &&
                executor.activeRuns >= executor.maxConcurrent));
          const eligible =
            provider === undefined
              ? undefined
              : paused
                ? 0
                : executorAccepting
                  ? provider.eligible
                  : undefined;
          return (
            <div
              key={pipeline}
              className="console-workspace__section runner-scale-set"
              data-testid={`provider-admission-${pipeline}`}
            >
              <Stack gap={4}>
                <Group gap="xs" wrap="wrap">
                  <Text size="sm" fw={700}>
                    {pipeline}
                  </Text>
                  {provider === undefined ? (
                    <Badge color="gray" size="xs">
                      admission unavailable
                    </Badge>
                  ) : cooling ? (
                    <Badge color="yellow" size="xs">
                      cooling down
                    </Badge>
                  ) : (
                    <Badge color="green" size="xs">
                      no active cooldown
                    </Badge>
                  )}
                  {paused && (
                    <Badge color="yellow" size="xs">
                      {!executor.ready
                        ? 'executor not ready'
                        : 'executor at capacity'}
                    </Badge>
                  )}
                </Group>
                <Text size="xs">
                  {eligible === undefined
                    ? 'Eligible queue unavailable'
                    : `${eligible} eligible queued`}{' '}
                  ·{' '}
                  {provider === undefined
                    ? 'queue unavailable'
                    : `${provider.queued} queued · ${provider.deferred} deferred · ${provider.liveClaims} live claim${provider.liveClaims === 1 ? '' : 's'}`}
                </Text>
                {cooling && (
                  <Text size="xs">
                    Provider limit: cooling down, clears{' '}
                    <RelativeTime iso={cooldown.expiresAt} />. Retry/reset
                    deadline from run {cooldown.runId}; reported{' '}
                    <RelativeTime iso={cooldown.observedAt} />.
                  </Text>
                )}
                {provider !== undefined && (
                  <Text size="xs" c="dimmed">
                    Durable provider queue: {provider.eligible} eligible before
                    executor capacity checks
                    {admission ? (
                      <>
                        , as of <RelativeTime iso={admission.observedAt} />
                      </>
                    ) : null}
                    .
                    {provider.maxLiveClaims === undefined
                      ? ''
                      : ` Provider live-claim limit: ${provider.maxLiveClaims}.`}
                  </Text>
                )}
                <Text size="xs" c="dimmed">
                  {window?.[pipeline] === undefined ? (
                    'Recent claims unavailable.'
                  ) : (
                    <>
                      {window[pipeline]} claim
                      {window[pipeline] === 1 ? '' : 's'} in the{' '}
                      {claimWindowLength(window)} to{' '}
                      <RelativeTime iso={window.windowEnd} />. Executor
                      successful-claim counter; sampled interval, up to 15
                      minutes.
                    </>
                  )}
                </Text>
              </Stack>
            </div>
          );
        },
      )}
      <Text size="xs" c="dimmed">
        Eligible work can still wait for host placement, credentials, or
        external checks. Claims precede worker launch.
      </Text>
    </>
  );
}

function laneState(status: ArcLaneStatus) {
  if (status.pendingJobs > 0)
    return { tone: 'warn' as const, label: 'Pending' };
  if (status.runningJobs > 0) return { tone: 'busy' as const, label: 'Busy' };
  return { tone: 'idle' as const, label: 'Idle' };
}

function ArcLaneRow({ status }: { status: ArcLaneStatus }) {
  const state = laneState(status);
  return (
    <tr data-testid={`arc-lane-${status.lane}`}>
      <td>
        <Anchor
          href={status.registrationUrl}
          target="_blank"
          rel="noreferrer"
          className="ops-host"
        >
          {status.lane} on GitHub ↗
        </Anchor>
        <span className="ops-host-spec">ARC runner lane</span>
      </td>
      <td>
        <StateMark tone={state.tone}>{state.label}</StateMark>
      </td>
      <td className="ops-mono-dim">
        {status.pendingJobs > 0 ? `${status.pendingJobs} pending` : UNAVAILABLE}
      </td>
      <td className="ops-mono-dim">
        {status.runningJobs} running · {status.idleRunners} idle ·{' '}
        {status.registeredRunners} registered · {status.desiredRunners} desired
        · {status.maxRunners ?? 'no'} max
      </td>
      <td className="data-table__num ops-dim">
        <RelativeTime iso={status.updatedAt} variant="compact" />
      </td>
    </tr>
  );
}

function QueueExecutorRow({ status }: { status: QueueExecutorStatus }) {
  return (
    <tr data-testid="queue-executor-status">
      <td>
        <span className="ops-host">Direct agent executor</span>
        <span className="ops-host-spec">QueueExecutor</span>
      </td>
      <td>
        <StateMark tone={status.ready ? 'ok' : 'fail'}>
          {status.ready ? 'ready' : 'not ready'}
        </StateMark>
      </td>
      <td className="ops-mono-dim">{UNAVAILABLE}</td>
      <td className="ops-mono-dim">
        {status.activeRuns === undefined
          ? 'active unknown'
          : `${status.activeRuns} active`}{' '}
        · {status.maxConcurrent} max
      </td>
      <td className="data-table__num ops-dim">
        <RelativeTime iso={status.updatedAt} variant="compact" />
      </td>
    </tr>
  );
}

/** A tiny, isolated live island: the server pushes a fresh projection
 * whenever the autoscaler writes a status change (or its heartbeat), without
 * re-running the dashboard's authoritative queue projections or invalidating
 * their cache. */
export function RunnerAutoscalerStatus({
  initial,
  filters = {},
  toolbar,
  tokenRate,
  readWarnings = [],
}: {
  initial: AutoscalerStatusResult;
  /** The page's other reads that failed (the token rate), for the band. */
  readWarnings?: string[];
  /** Read once with the page, already narrowed to the filters. */
  tokenRate?: TokenRate | { unavailable: string };
  /** The toolbar's repository, agent and find filters. */
  filters?: ShuttlebayFilters;
  /** The workspace toolbar band (the page's filter form). */
  toolbar?: ReactNode;
}) {
  const [storedResult, setResult] = useState(() =>
    expireAutoscalerStatuses(initial),
  );
  // The token rate arrives once with the page; this tick ages it out. Zero
  // until mounted, so the server render and hydration agree; the clock-drawn
  // runner histories and the token-rate expiry wait for the real clock.
  const [clock, setClock] = useState(0);
  // Arrival and render are both clock boundaries. A reset/stale timestamp
  // crossed during RSC transport or a sibling render cannot look healthy.
  const live = expireAutoscalerStatuses(storedResult);
  // Narrowed for display only; staleness and warnings stay whole-fleet.
  const result: AutoscalerStatusResult = {
    ...live,
    lanes: live.lanes?.filter((lane) => laneMatches(lane, filters)),
    queueExecutor: executorMatches(filters) ? live.queueExecutor : undefined,
  };
  const filtered = Boolean(filters.repo || filters.q);
  const filteredEmpty =
    filtered &&
    (result.lanes?.length ?? 0) === 0 &&
    (live.lanes?.length ?? 0) > 0;
  // Only a complete inventory can prove no lane matches: a missing, stale or
  // invalid lane might be the one asked for.
  const noMatch = filteredEmpty && !live.lanesIncomplete;
  // Per-runner rows once the executor publishes them; lane totals before.
  const runners = live.hostInventory?.runners;
  const shownRunners = runners?.filter((runner) =>
    runnerMatches(runner, live.lanes ?? [], filters),
  );

  useEffect(() => {
    // EventSource reconnects by itself after the server ends a stream or the
    // connection drops. It gives up for good on an HTTP error (a 503 during a
    // rollout, a 401 after the session lapses), so reopen it after a backoff
    // in that case. Until a stream delivers, the last snapshot stays and
    // expires locally below.
    let source: EventSource | undefined;
    let reconnect: number | undefined;
    let backoffMs = STREAM_RETRY_MIN_MS;
    const open = () => {
      reconnect = undefined;
      const next = new EventSource(RUNNER_STATUS_STREAM_URL);
      source = next;
      next.addEventListener(RUNNER_STATUS_EVENT, (event) => {
        backoffMs = STREAM_RETRY_MIN_MS;
        try {
          setResult(
            expireAutoscalerStatuses(
              JSON.parse(event.data) as AutoscalerStatusResult,
            ),
          );
        } catch {
          // A malformed frame leaves the previous snapshot to expire locally.
        }
      });
      next.onerror = () => {
        if (next.readyState !== EventSource.CLOSED) return;
        next.close();
        reconnect = window.setTimeout(open, backoffMs);
        backoffMs = Math.min(backoffMs * 2, STREAM_RETRY_MAX_MS);
      };
    };
    open();
    setClock(Date.now());
    const timer = window.setInterval(() => {
      setResult((previous) => expireAutoscalerStatuses(previous));
      setClock(Date.now());
    }, EXPIRY_CHECK_INTERVAL_MS);
    return () => {
      source?.close();
      if (reconnect !== undefined) window.clearTimeout(reconnect);
      window.clearInterval(timer);
    };
  }, []);

  return (
    <ConsoleWorkspace
      ariaLabel="Runner fleet"
      warnings={
        <DataWarnings
          warnings={[...result.warnings, ...readWarnings]}
          // Absent telemetry raises no warning of its own, but the panels
          // below then say unavailable; only a full report vouches for all.
          sourcesChecked={
            (live.lanes?.length ?? 0) > 0 &&
            !live.lanesIncomplete &&
            live.queueExecutor !== undefined
          }
        />
      }
      toolbar={
        toolbar ?? (
          <Text c="dimmed" size="sm">
            Updates live as runner capacity changes.
          </Text>
        )
      }
    >
      <div data-testid="runner-autoscaler-status" className="ops-columns">
        <div className="ops-stack">
          {runners === undefined ? (
            <OpsPanel
              title="Runners"
              count={
                (result.lanes?.length ?? 0) + (result.queueExecutor ? 1 : 0)
              }
              meta="pool totals · per-runner status unavailable"
              data-testid="shuttlebay-runners"
            >
              <DataTable stack>
                <thead>
                  <tr>
                    <th>Runner</th>
                    <th>State</th>
                    <th>Job</th>
                    <th>Capacity</th>
                    <th className="data-table__num">For</th>
                  </tr>
                </thead>
                <tbody>
                  {result.lanes?.map((status) => (
                    <ArcLaneRow key={status.lane} status={status} />
                  ))}
                  {(result.lanes?.length ?? 0) === 0 && (
                    <tr>
                      <td colSpan={5} className="ops-dim">
                        {noMatch
                          ? 'No runner lane matches these filters.'
                          : filteredEmpty
                            ? 'No reporting lane matches these filters; some lanes are not reporting.'
                            : 'GitHub runner status unavailable.'}
                      </td>
                    </tr>
                  )}
                  {result.queueExecutor ? (
                    <QueueExecutorRow status={result.queueExecutor} />
                  ) : filtered && live.queueExecutor ? null : (
                    <tr>
                      <td colSpan={5} className="ops-dim">
                        Direct executor status unavailable.
                      </td>
                    </tr>
                  )}
                </tbody>
              </DataTable>
            </OpsPanel>
          ) : (
            <OpsPanel
              title="Runners"
              count={`${onlineRunnerCount(shownRunners ?? [])}/${shownRunners?.length ?? 0} online`}
              meta={
                runnerFitMeta(runners, live.hostInventory?.hosts) ??
                'host capacity unavailable'
              }
              data-testid="shuttlebay-runners"
            >
              <DataTable stack>
                <thead>
                  <tr>
                    <th>Runner</th>
                    <th>State</th>
                    <th>Job</th>
                    <th className="data-table__num">Request</th>
                    <th className="data-table__num">For</th>
                  </tr>
                </thead>
                <tbody>
                  {shownRunners?.map((runner) => (
                    <RunnerRow key={runner.name} runner={runner} />
                  ))}
                  {shownRunners?.length === 0 && (
                    <tr>
                      <td colSpan={5} className="ops-dim">
                        {runners.length > 0
                          ? 'No runner matches these filters.'
                          : 'No runner pods are up.'}
                      </td>
                    </tr>
                  )}
                </tbody>
              </DataTable>
              {live.hostInventory?.runnerJobsKnown === false && (
                <Text c="dimmed" size="xs" px="sm" pb="xs">
                  ARC job assignments are unavailable, so up ARC runners show as
                  online.
                </Text>
              )}
            </OpsPanel>
          )}
          <OpsPanel
            title="Provider admission"
            meta="cooldowns, queues and claims"
            data-testid="shuttlebay-admission"
          >
            <ProviderAdmissionRows result={live} agent={filters.agent} />
          </OpsPanel>
        </div>
        <div className="ops-stack">
          <RunnerFleetPanel
            lanes={result.lanes}
            lanesIncomplete={result.lanesIncomplete}
            executor={result.queueExecutor}
            filteredOut={noMatch}
            tokenRate={
              clock === 0
                ? tokenRate
                : expireTokenRate(tokenRate, clock, STALENESS_MS)
            }
            workApiLatency={live.queueExecutor?.workApiLatency}
            hostInventory={noMatch ? undefined : live.hostInventory}
            now={clock === 0 ? undefined : clock}
          />
        </div>
      </div>
    </ConsoleWorkspace>
  );
}
