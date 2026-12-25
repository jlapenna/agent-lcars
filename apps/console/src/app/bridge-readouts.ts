import { isActiveLiveness } from '@agent-lcars/telemetry';
import { workRepository } from '@agent-lcars/work';
import type { ItemView, WorkSummary } from '@agent-lcars/work/derive';
import type { ReactNode } from 'react';

import type { AgentActivity, AgentRun } from '../lib/agent-activity';
import type { CliSession } from '../lib/cli-sessions';
import { runCountHistory } from '../lib/run-history';
import type { SessionArchiveResult } from '../lib/session-archive';
import { repoKey } from '../lib/watched-repo';
import type { ConsoleReadout } from './console-readouts';
import { formatCost } from './format';
import type { RunViewFilters } from './run-view-filters';
import { matchesStoppedWork } from './stopped-work-query';
import { matchesWorkView, parseWorkViewFilters } from './work/work-list-query';

const UNAVAILABLE = '—';

/** The queue and running figures under the Bridge's Active dispatches
 * lifecycle line (docs/console-information-architecture.md, "Figures"). A
 * figure is undefined when a read it needs failed: shown as unavailable,
 * never as zero. */
export interface DispatchFigures {
  /** Shown live runs not yet running (queued or claimed). */
  queueDepth?: { count: number; claimed: number; oldestSeconds?: number };
  /** Shown running runs; present whenever the live read succeeded, even
   * when the CLI-session read failed. */
  runningRuns?: number;
  /** Shown running runs plus the active CLI sessions shown beside them. */
  agentsRunning?: {
    count: number;
    cliSessions: number;
    /** `pipeline count` pairs, runs and CLI sessions together. */
    byAgent: string;
  };
  /** Per-minute queue depth and running runs, last 30 minutes, in the
   * repository scope; undefined when the run history is unavailable or a
   * filter the history does not keep (agent, find) is applied. */
  history?: { queued: number[]; running: number[] };
}

/** Derives `DispatchFigures` from reads the Bridge already holds. */
export function dispatchFigures({
  liveRuns,
  liveRunsAvailable,
  cliSessions,
  runHistory,
  repo,
  historyApplies,
  now = Date.now(),
}: {
  /** Live runs in the page's scope. */
  liveRuns: readonly Pick<
    AgentActivity['liveRuns'][number],
    'pipeline' | 'status' | 'elapsedSeconds' | 'queue'
  >[];
  liveRunsAvailable: boolean;
  /** Active CLI sessions in the page's scope; undefined when their read
   * failed or was incomplete. */
  cliSessions?: readonly Pick<CliSession, 'sessionId' | 'agent' | 'liveness'>[];
  runHistory?: AgentActivity['runHistory'];
  /** The repository scope (`owner/name`) the history is narrowed to. */
  repo?: string;
  /** False when the page applies a filter the history cannot honour. */
  historyApplies: boolean;
  now?: number;
}): DispatchFigures {
  if (!liveRunsAvailable) return {};
  const queuedRuns = liveRuns.filter((run) => run.status === 'queued');
  const runningRuns = liveRuns.filter((run) => run.status === 'running');
  const byAgent = new Map<string, number>();
  for (const run of runningRuns) {
    byAgent.set(run.pipeline, (byAgent.get(run.pipeline) ?? 0) + 1);
  }
  const activeCli =
    cliSessions &&
    new Map(
      cliSessions
        .filter((session) => isActiveLiveness(session.liveness))
        .map((session) => [session.sessionId, session]),
    );
  for (const session of activeCli?.values() ?? []) {
    byAgent.set(session.agent, (byAgent.get(session.agent) ?? 0) + 1);
  }
  return {
    queueDepth: {
      count: queuedRuns.length,
      claimed: queuedRuns.filter((run) => run.queue?.state === 'claimed')
        .length,
      ...(queuedRuns.length > 0
        ? {
            oldestSeconds: Math.max(
              ...queuedRuns.map((run) => run.elapsedSeconds),
            ),
          }
        : {}),
    },
    runningRuns: runningRuns.length,
    ...(activeCli
      ? {
          agentsRunning: {
            count: runningRuns.length + activeCli.size,
            cliSessions: activeCli.size,
            byAgent: [...byAgent]
              .map(([agent, count]) => `${agent} ${count}`)
              .join(' · '),
          },
        }
      : {}),
    ...(historyApplies && runHistory
      ? {
          history: runCountHistory(
            repo
              ? runHistory.filter((timeline) => repoKey(timeline.repo) === repo)
              : runHistory,
            now,
          ),
        }
      : {}),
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

/**
 * Costs' "Spend today": known spend of sessions active since 00:00 UTC in
 * the page's repository, with its hourly history. Spend is Costs' own
 * subject; the fleet figures that once shared its row are drawn by the frame,
 * Bridge and Shuttlebay (docs/console-information-architecture.md,
 * "Figures"). A failed archive read shows as unavailable, never as zero.
 */
export function spendTodayReadout(
  spendArchive?: Pick<SessionArchiveResult, 'spend' | 'spendByRepository'>,
): ConsoleReadout {
  const repoSpend = spendArchive?.spendByRepository;
  const spendToday =
    spendArchive?.spend && repoSpend
      ? {
          costUsd: repoSpend.todayUsd,
          byHourUsd: repoSpend.todayByHourUsd,
          // Only today's sessions: the archive also holds yesterday's.
          estimated: repoSpend.todayEstimated,
          partial: spendArchive.spend.coverageLimited,
        }
      : undefined;
  const spend = spendToday?.costUsd;
  return {
    id: 'spend',
    label: 'Spend today',
    value:
      spend === undefined
        ? UNAVAILABLE
        : `${formatCost(spend)}${spendToday?.partial ? '+' : ''}`,
    // The configured cost budget applies to a ledger window
    // (docs/cost-ledger.md), not a day, so today is not shown as a share.
    detail:
      spend === undefined
        ? 'unavailable'
        : spendToday?.partial
          ? 'partial: session archive coverage incomplete'
          : `since 00:00 UTC · no daily budget${spendToday?.estimated ? ' · est.' : ''}`,
    spark: {
      label: spendToday?.partial
        ? 'Spend per hour today, by last activity (lower bound)'
        : 'Spend per hour today, by last activity',
      values: dayOfHours(spendToday?.byHourUsd),
    },
  };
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
    items: readonly Pick<WorkSummary, 'id' | 'spec' | 'origin'>[];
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

/** What the Bridge's Shuttlebay figure counts: the ARC lanes' runners
 * running a job over their registered runners, fleet-wide. The runners
 * online figure is the frame's rail; Shuttlebay counts it in its own filters
 * (docs/console-information-architecture.md, "Figures"). */
export const RUNNER_COUNT_LABEL = 'ARC runners running a job';

export interface BridgeDestinationReadoutsInput {
  /** ARC runners running a job / registered (`RUNNER_COUNT_LABEL`);
   * undefined when the fleet read has no current figure. A node lets a live
   * island expire the figure in the browser. */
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
  /** Agents working, waiting for a runner and cooling down, fleet-wide,
   * from Agents' `deriveAgentStates`; undefined when any agent's state is
   * unavailable. `cooling` is undefined when the cooldown read failed. */
  agents?: {
    working: number;
    waiting: number;
    cooling?: number;
    total: number;
  };
  /** Review execution rounds left this UTC hour, as Settings reads them;
   * undefined when unread, unreadable or no limit is configured. */
  reviews?: {
    remaining: number;
    limit: number;
    /** `spent` until the next UTC hour; `limit-too-low` when the limit
     * itself cannot fund one review claim, so no reset helps. */
    state: 'available' | 'spent' | 'limit-too-low';
  };
  /** Schedules' list; undefined when the read failed. */
  schedules?:
    | 'unauthorized'
    | {
        enabled: number;
        total: number;
        /** The read stopped at its limit, so more may exist. */
        partial: boolean;
        /** The earliest enabled schedule's next due time. */
        nextDueAt?: string;
      };
  /** Jobs' registry list; undefined when the read failed. */
  jobs?:
    | 'unauthorized'
    | { registered: number; enabled: number; sourceIssues: number };
  /** Watched GitHub repositories and configured Linear teams. */
  issueSources: { githubRepos: number; linearTeams: number };
}

/** `HH:MM UTC`, so a server-drawn time does not age while the page is open. */
function utcClock(iso: string): string {
  return `${new Date(iso).toISOString().slice(11, 16)} UTC`;
}

function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? '' : 's'}`;
}

/**
 * Linked summaries for the Bridge, the overview of every other destination
 * and LCARS system: a count and a link for each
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
      id: 'agents',
      label: 'Agents',
      href: '/agents',
      value: input.agents
        ? `${input.agents.working} / ${input.agents.total}`
        : UNAVAILABLE,
      detail: input.agents
        ? `Agents working · ${input.agents.waiting} waiting for a runner${
            input.agents.cooling === undefined
              ? ' · cooldowns unavailable'
              : input.agents.cooling > 0
                ? ` · ${input.agents.cooling} cooling down`
                : ''
          }`
        : 'Agent state unavailable',
    },
    {
      id: 'reviews',
      label: 'Reviews',
      href: '/settings',
      value: input.reviews
        ? `${input.reviews.remaining} / ${input.reviews.limit}`
        : UNAVAILABLE,
      detail: !input.reviews
        ? 'Review budget unavailable'
        : input.reviews.state === 'limit-too-low'
          ? 'Review limit too low to fund a review'
          : input.reviews.state === 'spent'
            ? 'Review budget spent until the next UTC hour'
            : 'Review rounds left this UTC hour',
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
      id: 'schedules',
      label: 'Schedules',
      href: '/work/schedules',
      value:
        typeof input.schedules === 'object'
          ? `${input.schedules.enabled}${input.schedules.partial ? '+' : ''}`
          : UNAVAILABLE,
      detail:
        input.schedules === undefined
          ? 'Schedules unavailable'
          : input.schedules === 'unauthorized'
            ? 'Work grant required'
            : `Enabled · ${input.schedules.total}${input.schedules.partial ? '+' : ''} in all${
                input.schedules.nextDueAt
                  ? ` · next ${utcClock(input.schedules.nextDueAt)}`
                  : ''
              }`,
    },
    {
      id: 'jobs',
      label: 'Jobs',
      href: '/work/jobs',
      value:
        typeof input.jobs === 'object' ? input.jobs.registered : UNAVAILABLE,
      detail:
        input.jobs === undefined
          ? 'Job registry unavailable'
          : input.jobs === 'unauthorized'
            ? 'Goose operator grant required'
            : `Registered · ${input.jobs.enabled} enabled${
                input.jobs.sourceIssues
                  ? ` · ${plural(input.jobs.sourceIssues, 'source issue')}`
                  : ''
              }`,
    },
    {
      id: 'issue-sources',
      label: 'Issue sources',
      href: '/work/issues',
      value: input.issueSources.githubRepos + input.issueSources.linearTeams,
      detail: `GitHub ${plural(input.issueSources.githubRepos, 'repo')}${
        input.issueSources.linearTeams
          ? ` · Linear ${plural(input.issueSources.linearTeams, 'team')}`
          : ''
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
