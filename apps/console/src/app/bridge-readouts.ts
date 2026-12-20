import { workRepository } from '@agent-lcars/work';
import type { ItemView, WorkSummary } from '@agent-lcars/work/derive';
import type { ReactNode } from 'react';

import type { AgentActivity, AgentRun } from '../lib/agent-activity';
import type { AutoscalerStatusResult } from '../lib/autoscaler-status';
import type { CliSession } from '../lib/cli-sessions';
import { runCountHistory } from '../lib/run-history';
import { fleetRunnerHistory } from '../lib/runner-history';
import type { SessionArchiveResult } from '../lib/session-archive';
import { repoKey } from '../lib/watched-repo';
import type { ConsoleReadout } from './console-readouts';
import { formatCost, formatDuration } from './format';
import type { RunViewFilters } from './run-view-filters';
import { matchesStoppedWork } from './stopped-work-query';
import { matchesWorkView, parseWorkViewFilters } from './work/work-list-query';

export interface BridgeReadoutInput {
  /** Fresh ARC runner counts; undefined when any lane is missing or stale. */
  fleet: {
    online?: number;
    busy?: number;
    /** The lanes' registered runners: what `busy` (running jobs, also from
     * the lanes) is out of. */
    registered?: number;
    capacity?: number;
  };
  /** Live runs in scope; ignored when the authoritative read failed. */
  liveRuns: readonly {
    pipeline: string;
    status: 'queued' | 'running' | 'completed';
    elapsedSeconds: number;
  }[];
  liveRunsAvailable: boolean;
  /** Complete, scoped CLI telemetry; undefined means unavailable. Live and
   * idle sessions both represent processes still running on local hosts. */
  cliSessions?: readonly Pick<CliSession, 'sessionId' | 'agent' | 'liveness'>[];
  /** Authoritative lifecycle counts in the same scope as `liveRuns`;
   * undefined when the read failed. */
  queue?: { queued: number; claimed: number; running: number };
  /** Per-minute queue depth and running agents for the last 30 minutes, in
   * the same scope; undefined when the run history is unavailable. */
  history?: { queued: number[]; running: number[] };
  /** Fleet-wide runners online and busy per minute, last 30 minutes, from
   * the lanes' own windows; undefined while any lane lacks one. */
  runnerHistory?: {
    online: (number | undefined)[];
    busy: (number | undefined)[];
  };
  /** Known spend of sessions active since 00:00 UTC, the same figure as the
   * cost ledger's "Spend by repository"; undefined when the archive read
   * failed. */
  spendToday?: {
    costUsd?: number;
    /** `costUsd` split by the UTC hour of each session's last activity. */
    byHourUsd?: number[];
    estimated: boolean;
    /** Archive coverage is incomplete: the total is a lower bound. */
    partial: boolean;
  };
}

const UNAVAILABLE = '—';

/**
 * The Bridge's readout row (design/fleet-console.html): runners online, busy,
 * queue depth, agents running, spend today. A failed or incomplete read is
 * shown as unavailable, never as an exact figure: an outage must not read as
 * "no agents running".
 */
/** Maps the reads every readout row shares (fleet activity, autoscaler
 * lanes, today's archive) to `bridgeReadouts`' input, scoped to `liveRuns`.
 * The Bridge and the cost ledger both render the row from it. */
export function fleetReadoutInput({
  activity,
  liveRuns,
  repo,
  autoscaler,
  spendArchive,
  cliSessions,
  now = Date.now(),
}: {
  activity: Pick<AgentActivity, 'fleet' | 'queue' | 'runHistory'>;
  /** Live runs in the page's repository scope. */
  liveRuns: AgentActivity['liveRuns'];
  /** That scope (`owner/name`), which the run history is narrowed to. */
  repo?: string;
  now?: number;
  cliSessions?: BridgeReadoutInput['cliSessions'];
  autoscaler: Pick<AutoscalerStatusResult, 'lanes' | 'lanesIncomplete'>;
  spendArchive?: Pick<SessionArchiveResult, 'spend' | 'spendByRepository'>;
}): BridgeReadoutInput {
  const repoSpend = spendArchive?.spendByRepository;
  return {
    fleet: {
      online: activity.fleet?.online,
      busy: activity.fleet?.busy,
      registered: activity.fleet?.registered,
      // Set only with complete lanes; the same figure the rail shows.
      capacity: activity.fleet?.capacity,
    },
    liveRuns,
    cliSessions,
    liveRunsAvailable: activity.queue !== undefined,
    // Same scope as the runs: a repository filter narrows the counts too.
    queue: activity.queue && {
      queued: liveRuns.filter(
        (run) => run.status === 'queued' && run.queue?.state !== 'claimed',
      ).length,
      claimed: liveRuns.filter(
        (run) => run.status === 'queued' && run.queue?.state === 'claimed',
      ).length,
      running: liveRuns.filter((run) => run.status === 'running').length,
    },
    history:
      activity.queue && activity.runHistory
        ? runCountHistory(
            repo
              ? activity.runHistory.filter(
                  (timeline) => repoKey(timeline.repo) === repo,
                )
              : activity.runHistory,
            now,
          )
        : undefined,
    // Runner counts are fleet-wide, like the figures beside them.
    runnerHistory:
      autoscaler.lanesIncomplete || !autoscaler.lanes
        ? undefined
        : withCurrent(
            fleetRunnerHistory(autoscaler.lanes, now),
            activity.fleet,
          ),
    spendToday:
      spendArchive?.spend && repoSpend
        ? {
            costUsd: repoSpend.todayUsd,
            byHourUsd: repoSpend.todayByHourUsd,
            // Only today's sessions: the archive also holds yesterday's.
            estimated: repoSpend.todayEstimated,
            partial: spendArchive.spend.coverageLimited,
          }
        : undefined,
  };
}

/** The newest bar is the lanes' current count: their windows sample once a
 * minute, so the last entry can trail it. The series stays on the lanes'
 * registered runners throughout, even where the headline counts runner pods,
 * so a different measure never lands on its last bar. */
function withCurrent(
  history: ReturnType<typeof fleetRunnerHistory>,
  fleet: { registered?: number; busy?: number } | undefined,
): ReturnType<typeof fleetRunnerHistory> {
  if (!history || fleet?.registered === undefined || fleet.busy === undefined)
    return history;
  return {
    online: [...history.online.slice(0, -1), fleet.registered],
    busy: [...history.busy.slice(0, -1), fleet.busy],
  };
}

/** 24 hourly slots ending at the current hour; slots before UTC midnight
 * stay empty, so early in the day the few hours elapsed draw as bars rather
 * than one block, and the current hour stays the newest bar. */
export function dayOfHours(
  byHour: readonly number[] | undefined,
): (number | undefined)[] | undefined {
  if (byHour === undefined) return undefined;
  const pad = Math.max(0, 24 - byHour.length);
  return [...Array.from({ length: pad }, () => undefined), ...byHour];
}

export function bridgeReadouts(input: BridgeReadoutInput): ConsoleReadout[] {
  const { online, busy, capacity } = input.fleet;
  // Busy and its denominator come from one producer, the lanes; `online`
  // may count the inventory's pods, which can disagree with them.
  const busyOf = input.fleet.registered ?? online;
  const runningRuns = input.liveRuns.filter((run) => run.status === 'running');
  const byPipeline = new Map<string, number>();
  for (const run of runningRuns) {
    byPipeline.set(run.pipeline, (byPipeline.get(run.pipeline) ?? 0) + 1);
  }
  const activeCli = new Map(
    input.cliSessions
      ?.filter(
        (session) => session.liveness === 'live' || session.liveness === 'idle',
      )
      .map((session) => [session.sessionId, session]),
  );
  for (const session of activeCli.values()) {
    byPipeline.set(session.agent, (byPipeline.get(session.agent) ?? 0) + 1);
  }
  const runningAvailable =
    input.liveRunsAvailable && input.cliSessions !== undefined;
  const queuedRuns = input.liveRuns.filter((run) => run.status === 'queued');
  const oldestQueued = Math.max(0, ...queuedRuns.map((r) => r.elapsedSeconds));
  const spend = input.spendToday?.costUsd;

  return [
    {
      id: 'online',
      label: 'Runners online',
      value:
        online === undefined
          ? UNAVAILABLE
          : capacity === undefined
            ? String(online)
            : `${online} / ${capacity}`,
      detail: online === undefined ? 'runner status unavailable' : 'ARC lanes',
      spark: {
        label: 'Runners online, last 30 minutes',
        values: input.runnerHistory?.online,
      },
    },
    {
      id: 'busy',
      label: 'Busy',
      value:
        busy === undefined || busyOf === undefined
          ? UNAVAILABLE
          : `${busy} / ${busyOf}`,
      detail:
        busy === undefined || busyOf === undefined
          ? 'runner status unavailable'
          : `${busyOf === 0 ? 0 : Math.round((busy / busyOf) * 100)}% utilisation · ${Math.max(0, busyOf - busy)} idle`,
      spark: {
        label: 'Busy runners, last 30 minutes',
        values: input.runnerHistory?.busy,
      },
    },
    {
      id: 'queue',
      label: 'Queue depth',
      value: input.queue
        ? input.queue.queued + input.queue.claimed
        : UNAVAILABLE,
      detail: input.queue
        ? `${input.queue.claimed} claimed${queuedRuns.length > 0 ? ` · oldest ${formatDuration(oldestQueued)}` : ''}`
        : 'unavailable',
      spark: {
        label: 'Queue depth, last 30 minutes',
        values: input.history?.queued,
      },
    },
    {
      id: 'running',
      label: 'Agents running',
      value: runningAvailable
        ? runningRuns.length + activeCli.size
        : UNAVAILABLE,
      detail: runningAvailable
        ? [...byPipeline]
            .map(([pipeline, count]) => `${pipeline} ${count}`)
            .join(' · ') || 'none running'
        : 'unavailable',
      spark: {
        label: 'Dispatched agents running, last 30 minutes',
        values: input.history?.running,
      },
    },
    {
      id: 'spend',
      label: 'Spend today',
      value:
        spend === undefined
          ? UNAVAILABLE
          : `${formatCost(spend)}${input.spendToday?.partial ? '+' : ''}`,
      // The configured cost budget applies to a ledger window
      // (docs/cost-ledger.md), not a day, so today is not shown as a share.
      detail:
        spend === undefined
          ? 'unavailable'
          : input.spendToday?.partial
            ? 'partial: session archive coverage incomplete'
            : `since 00:00 UTC · no daily budget${input.spendToday?.estimated ? ' · est.' : ''}`,
      spark: {
        label: input.spendToday?.partial
          ? 'Spend per hour today, by last activity (lower bound)'
          : 'Spend per hour today, by last activity',
        values: dayOfHours(input.spendToday?.byHourUsd),
      },
    },
  ];
}

export interface BridgeWorkSummaryInput {
  authorized: boolean;
  error?: string;
  /** Preloaded admitted (`running`) native Work items already scoped to the
   *  Bridge's active repository filter and principal access rules, matching
   *  `/work`'s Admitted queue. */
  admittedItems: readonly Pick<
    ItemView,
    'id' | 'state' | 'updatedAt' | 'spec' | 'origin' | 'runs'
  >[];
  /** Whether older native tasks may hold additional admitted items past the
   *  bounded first page. */
  hasMoreAdmitted: boolean;
  /** The first page of Work's Stopped work section, in the same repository
   *  scope; `undefined` when that read failed. */
  stopped?: {
    items: readonly Pick<WorkSummary, 'id' | 'spec'>[];
    hasMore: boolean;
  };
  /** The same Bridge toolbar filters forwarded onto the Work destination link. */
  view: RunViewFilters;
  now?: number;
}

export const WORK_SUMMARY_UNAVAILABLE_ERROR = 'Work summary unavailable';

export interface AdmittedWorkPage {
  items: ItemView[];
  hasMore: boolean;
}

/**
 * Loads the Bridge's Work destination card summary (`Admitted queue`, native
 * items in `running` state) in its own failure boundary, independent of the
 * stopped-work count's cursor, store read, and GitHub projection enrichment.
 */
export async function loadBridgeAdmittedWork(input: {
  repo?: string;
  readAdmitted: () => Promise<AdmittedWorkPage>;
  onError?: (error: unknown) => void;
}): Promise<{
  admittedItems: ItemView[];
  hasMoreAdmitted: boolean;
  error?: string;
}> {
  try {
    const page = await input.readAdmitted();
    const admittedItems = page.items.filter(
      (item) =>
        item.state === 'running' &&
        (!input.repo || workRepository(item.spec) === input.repo),
    );
    return {
      admittedItems,
      hasMoreAdmitted: page.hasMore,
    };
  } catch (error) {
    input.onError?.(error);
    return {
      admittedItems: [],
      hasMoreAdmitted: false,
      error: WORK_SUMMARY_UNAVAILABLE_ERROR,
    };
  }
}

/**
 * Derives the Work destination readout's counts. Admitted work uses the exact
 * Work destination view filter (`agent`, `window`, `q`), matching what
 * `/work`'s Admitted queue displays; stopped work uses the agent and find
 * Work's Stopped work section applies, so each count matches what the link
 * opens.
 */
export function bridgeWorkSummary(
  input: BridgeWorkSummaryInput,
): BridgeDestinationReadoutsInput['work'] {
  const workView = parseWorkViewFilters(input.view);
  const now = input.now ?? Date.now();
  const admittedCount = input.admittedItems.filter(
    (item) => item.state === 'running' && matchesWorkView(item, workView, now),
  ).length;
  return {
    authorized: input.authorized,
    error: input.error,
    admittedCount,
    hasMoreAdmitted: input.hasMoreAdmitted,
    stopped: input.stopped && {
      count: input.stopped.items.filter((item) =>
        matchesStoppedWork(item, input.view),
      ).length,
      hasMore: input.stopped.hasMore,
    },
  };
}

/** What the Bridge's Shuttlebay figure counts: the ARC runner pods online
 * over every ARC runner pod (or the lanes' configured maximum before the
 * inventory lists pods), fleet-wide. It is the rail's figure and the count
 * on Shuttlebay's Runner fleet panel; Shuttlebay's Runners panel also counts
 * direct-executor runners, so it can be higher
 * (docs/console-information-architecture.md, "Figures"). */
export const RUNNER_COUNT_LABEL = 'ARC runners online / capacity';

export interface BridgeDestinationReadoutsInput {
  /** ARC runners online / capacity (`RUNNER_COUNT_LABEL`); undefined when
   * the fleet read has no current figure. A node lets a live island expire
   * the figure in the browser. */
  runnerCount?: ReactNode;
  /** The producers' own status line (`FleetChip`), which expires with the
   * figure; replaces the generic detail when given. */
  runnerStatus?: ReactNode;
  /** Shuttlebay in the Bridge's repository and agent scope. */
  shuttlebayHref: string;
  inboxHref: string;
  decisionCount: number;
  nativeInboxAvailable: boolean;
  spend?: { todayUsd: number; todayEstimated: boolean };
  costsHref: string;
  workHref: string;
  work: {
    authorized: boolean;
    error?: string;
    admittedCount: number;
    hasMoreAdmitted: boolean;
    /** Undefined when the stopped-work read failed. */
    stopped?: { count: number; hasMore: boolean };
  };
  sessionsHref: string;
  /** Runs that finished in the last 24 hours, in scope; undefined when the
   * run read failed. */
  finishedRuns?: { count: number; partial: boolean };
}

/**
 * Linked destination summaries for the Bridge: a count and a link for each
 * destination that owns a list the Bridge does not show
 * (docs/console-information-architecture.md, "Figures"). Any failed or
 * unauthorized source reports `—` rather than zero.
 */
export function bridgeDestinationReadouts(
  input: BridgeDestinationReadoutsInput,
): ConsoleReadout[] {
  const workAvailable = input.work.authorized && !input.work.error;
  const stopped = input.work.stopped;
  return [
    {
      id: 'shuttlebay',
      label: 'Shuttlebay',
      href: input.shuttlebayHref,
      value: input.runnerCount ?? UNAVAILABLE,
      detail:
        input.runnerStatus ??
        (input.runnerCount === undefined
          ? 'Runner status unavailable'
          : `${RUNNER_COUNT_LABEL} · fleet-wide`),
    },
    {
      id: 'inbox',
      label: 'Inbox',
      href: input.inboxHref,
      value: input.nativeInboxAvailable ? input.decisionCount : UNAVAILABLE,
      detail: input.nativeInboxAvailable
        ? 'Decisions waiting'
        : 'Native decisions unavailable',
    },
    {
      id: 'sessions',
      label: 'Sessions',
      href: input.sessionsHref,
      value: input.finishedRuns
        ? `${input.finishedRuns.count}${input.finishedRuns.partial ? '+' : ''}`
        : UNAVAILABLE,
      detail: input.finishedRuns
        ? 'Runs finished · 24h'
        : 'Finished runs unavailable',
    },
    {
      id: 'work',
      label: 'Work',
      href: input.workHref,
      value: workAvailable
        ? input.work.hasMoreAdmitted
          ? `${input.work.admittedCount}+`
          : input.work.admittedCount
        : UNAVAILABLE,
      detail: input.work.error
        ? 'Work summary unavailable'
        : !input.work.authorized
          ? 'Work grant required'
          : `Admitted queue · ${
              stopped === undefined
                ? 'stopped work unavailable'
                : `${stopped.count}${stopped.hasMore ? '+' : ''} stopped`
            }`,
    },
    {
      id: 'costs',
      label: 'Costs',
      href: input.costsHref,
      value: input.spend ? formatCost(input.spend.todayUsd) : UNAVAILABLE,
      detail: input.spend
        ? `Known spend today (UTC)${input.spend.todayEstimated ? ' · est.' : ''}`
        : 'Spend unavailable',
    },
  ];
}

/** Finished runs in the last 24 hours among the newest outcomes, counted
 * over `shownRuns` (the Bridge's filters applied). The newest page is
 * bounded over every run, so the count is a lower bound only when older
 * outcomes exist and every run on that unfiltered page is that recent: a
 * filter that drops runs does not make an exact count partial. */
export function finishedRunsLastDay(
  shownRuns: readonly Pick<AgentRun, 'updatedAt'>[],
  newestRuns: readonly Pick<AgentRun, 'updatedAt'>[],
  hasOlder: boolean,
  now: number,
): { count: number; partial: boolean } {
  const recent = (run: Pick<AgentRun, 'updatedAt'>) =>
    now - Date.parse(run.updatedAt) <= DAY_MS;
  return {
    count: shownRuns.filter(recent).length,
    partial: hasOlder && newestRuns.every(recent),
  };
}

const DAY_MS = 86_400_000;
