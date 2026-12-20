import { logger } from '@agent-lcars/logging';
import type { RunListCursor } from '@agent-lcars/orchestrator';
import { Group, Text } from '@mantine/core';
import Link from 'next/link';

import {
  type AgentRun,
  getRecentOutcomesPage,
  INVALID_TASK_METADATA,
  OLDER_OUTCOMES_UNAVAILABLE,
  RECENT_RUNS_UNAVAILABLE,
} from '../../lib/agent-activity';
import { getCachedAgentActivity } from '../../lib/dashboard-data';
import { indexSessionsByRunId } from '../../lib/run-classification';
import { getRunnerSessionsByRunId } from '../../lib/runner-sessions';
import type { SessionArchiveQuery } from '../../lib/session-archive';
import { repoKey } from '../../lib/watched-repo';
import { BridgeDetail } from '../bridge-detail';
import { resolveBridgeDetail } from '../bridge-rows';
import { runKey } from '../bridge-selection';
import { DataFreshness } from '../data-freshness';
import { formatRelativeTime } from '../format';
import { MergedLastDay } from '../merged-last-day';
import {
  matchesRunView,
  pipelineForSessionAgent,
  RUN_WINDOWS,
  type RunWindow,
  runWindowStart,
} from '../run-view-filters';
import { RecentOutcomesSection } from './recent-outcomes-section';

/** Narrows finished runs with the Sessions toolbar (repository, agent - a
 * CLI adapter, mapped to its dispatch pipeline - issue and find) and the
 * section's own window. The archive's `days` window does not apply: finished
 * runs keep the 1h/24h/7d/all window they had on the retired Agents page. */
export function matchesFinishedRun(
  run: AgentRun,
  query: SessionArchiveQuery,
  filters: { q?: string; window?: RunWindow },
  now: number,
): boolean {
  if (query.repo && repoKey(run.repo) !== repoKey(query.repo)) return false;
  if (query.agent) {
    const pipeline = pipelineForSessionAgent(query.agent);
    if (pipeline === undefined || run.pipeline !== pipeline) return false;
  }
  if (
    query.issueNumber !== undefined &&
    run.issueNumber !== query.issueNumber
  ) {
    return false;
  }
  return matchesRunView(run, filters, { finished: true, now });
}

/** Where the history continues, unless every run behind `cursor` is older
 * than the window: the feed is newest first, so nothing past it can match. */
export function olderOutcomesWithin(
  cursor: RunListCursor | undefined,
  window: RunWindow | undefined,
  now: number,
): RunListCursor | undefined {
  const start = runWindowStart(window, now);
  return cursor &&
    (start === undefined || Date.parse(cursor.updatedAt) >= start)
    ? cursor
    : undefined;
}

/** The section's state in a link: its window (all when absent), the history
 * page (newest when absent) and the previewed row. */
export interface FinishedRunsLinkState {
  window?: RunWindow;
  outcomes?: RunListCursor;
  sel?: string;
}

/**
 * Sessions' finished runs (docs/console-information-architecture.md, "One
 * home per list"): the newest outcomes, or one page of the history behind
 * them, with the merged-in-24h head, in the section's own window (all by
 * default) and with its data age. A run with a session opens its session
 * page; one without previews in `?sel=`. A failed read keeps the panel with
 * its count unavailable. Dispatched runs are not CLI sessions, so a CLI-only
 * view omits the list.
 */
/** The newest outcomes (or one history page) and their sessions. */
async function readFinishedRuns(outcomesCursor: RunListCursor | undefined) {
  const [{ data: activity, fetchedAt }, outcomePage] = await Promise.all([
    getCachedAgentActivity(),
    outcomesCursor ? getRecentOutcomesPage(outcomesCursor) : undefined,
  ]);
  const runs = outcomePage ? outcomePage.runs : activity.recentRuns;
  const { sessionsByRunId: runnerSessions, warnings: sessionWarnings } =
    await getRunnerSessionsByRunId(runs);
  return {
    activity,
    fetchedAt,
    outcomePage,
    runs,
    runnerSessions,
    sessionWarnings,
  };
}

export async function FinishedRunsSection({
  query,
  q,
  window,
  outcomesCursor,
  selectedKey,
  href,
}: {
  query: SessionArchiveQuery;
  q?: string;
  /** `?window=`: 1h, 24h or 7d; absent is all. */
  window?: RunWindow;
  outcomesCursor?: RunListCursor;
  selectedKey?: string;
  /** This view's URL in the given section state. */
  href: (state: FinishedRunsLinkState) => string;
}) {
  if (query.source === 'cli') return null;

  let reads: Awaited<ReturnType<typeof readFinishedRuns>>;
  try {
    reads = await readFinishedRuns(outcomesCursor);
  } catch (error) {
    // A thrown read keeps the panel with its count unavailable rather than
    // taking down the Sessions archive above it.
    logger.error('agent-lcars: finished runs unavailable:', error);
    return (
      <div className="sessions-finished-runs" data-testid="finished-runs">
        <Text role="alert" size="sm">
          {RECENT_RUNS_UNAVAILABLE}
        </Text>
        <RecentOutcomesSection recentRuns={[]} unavailable />
      </div>
    );
  }
  const {
    activity,
    fetchedAt,
    outcomePage,
    runs,
    runnerSessions,
    sessionWarnings,
  } = reads;
  const sessionsByRunId = indexSessionsByRunId(runs, runnerSessions);

  const now = Date.now();
  const shown = runs.filter((run) =>
    matchesFinishedRun(run, query, { q, window }, now),
  );
  const olderOutcomes = olderOutcomesWithin(
    outcomePage ? outcomePage.nextCursor : activity.olderOutcomes,
    window,
    now,
  );
  const unavailable = outcomePage
    ? outcomePage.warnings.includes(OLDER_OUTCOMES_UNAVAILABLE)
    : activity.warnings.includes(RECENT_RUNS_UNAVAILABLE);
  const warnings = Array.from(
    new Set([
      ...(outcomePage
        ? outcomePage.warnings
        : activity.warnings.filter(
            (warning) =>
              warning === RECENT_RUNS_UNAVAILABLE ||
              warning === INVALID_TASK_METADATA,
          )),
      ...sessionWarnings,
    ]),
  );

  const detail = resolveBridgeDetail({
    selectedKey,
    liveRuns: [],
    recentRuns: shown,
    cliSessions: [],
    waitingOnDeploy: [],
    sessionsByRunId,
  });
  // The newest page is read with the rest of the page; a history page is
  // read for this request only.
  const dataAsOf = outcomePage ? new Date(now).toISOString() : fetchedAt;

  return (
    <div className="sessions-finished-runs" data-testid="finished-runs">
      {warnings.map((warning) => (
        <Text key={warning} role="alert" size="sm">
          {warning}
        </Text>
      ))}
      <Group justify="space-between" gap="sm" wrap="wrap">
        <nav
          className="console-subnav"
          aria-label="Finished runs window"
          data-testid="finished-runs-window"
        >
          {[...RUN_WINDOWS, undefined].map((option) => (
            <Link
              key={option ?? 'all'}
              href={href({ window: option })}
              className="console-subnav__option"
              data-active={option === window ? '' : undefined}
              aria-current={option === window ? 'page' : undefined}
            >
              {option ?? 'all'}
            </Link>
          ))}
        </nav>
        <DataFreshness
          fetchedAt={dataAsOf}
          initialLabel={formatRelativeTime(dataAsOf)}
          dataTestId="finished-runs-freshness"
        />
      </Group>
      {detail.kind !== 'none' && (
        <BridgeDetail
          detail={detail}
          backHref={href({ window, outcomes: outcomesCursor })}
          backLabel="Finished runs"
        />
      )}
      <RecentOutcomesSection
        recentRuns={shown}
        sessionsByRunId={sessionsByRunId}
        unavailable={unavailable}
        olderHref={
          olderOutcomes ? href({ window, outcomes: olderOutcomes }) : undefined
        }
        newestHref={outcomePage ? href({ window }) : undefined}
        selectHrefFor={(run) => {
          const session = sessionsByRunId[run.id];
          return session
            ? `/sessions/${session.sessionId}`
            : href({ window, outcomes: outcomesCursor, sel: runKey(run) });
        }}
        // Fleet-wide, the figure is the frame's Merged · 24h; it is drawn
        // here only in a repository's scope, which the frame cannot show
        // (docs/console-information-architecture.md, "Figures").
        merged={
          query.repo ? <MergedLastDay repo={repoKey(query.repo)} /> : undefined
        }
      />
    </div>
  );
}
