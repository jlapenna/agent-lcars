import type { RunListCursor } from '@agent-lcars/orchestrator';
import { Text } from '@mantine/core';

import {
  type AgentRun,
  getRecentOutcomesPage,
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
import { MergedLastDay } from '../merged-last-day';
import { matchesRunView, pipelineForSessionAgent } from '../run-view-filters';
import { RecentOutcomesSection } from './recent-outcomes-section';

const DAY_MS = 86_400_000;

/** Narrows finished runs with the Sessions toolbar: repository, agent (a
 * CLI adapter, mapped to its dispatch pipeline), issue, window and find. */
export function matchesFinishedRun(
  run: AgentRun,
  query: SessionArchiveQuery,
  q: string | undefined,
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
  if (now - Date.parse(run.updatedAt) > query.days * DAY_MS) return false;
  return matchesRunView(run, { q }, { finished: true, now });
}

/**
 * Sessions' finished runs (docs/console-information-architecture.md, "One
 * home per list"): the newest outcomes, or one page of the history behind
 * them, with the merged-in-24h head. A run with a session opens its session
 * page; one without previews in `?sel=`. Dispatched runs are not CLI
 * sessions, so a CLI-only view omits the list.
 */
export async function FinishedRunsSection({
  query,
  q,
  outcomesCursor,
  selectedKey,
  href,
}: {
  query: SessionArchiveQuery;
  q?: string;
  outcomesCursor?: RunListCursor;
  selectedKey?: string;
  /** This view's URL at an outcome page (newest when absent) with a row
   * previewed (none when absent). */
  href: (state: { outcomes?: RunListCursor; sel?: string }) => string;
}) {
  if (query.source === 'cli') return null;

  const activityRead = getCachedAgentActivity();
  const outcomeRead = outcomesCursor
    ? getRecentOutcomesPage(outcomesCursor)
    : undefined;
  const [{ data: activity }, outcomePage] = await Promise.all([
    activityRead,
    outcomeRead,
  ]);
  const runs = outcomePage ? outcomePage.runs : activity.recentRuns;
  const { sessionsByRunId: runnerSessions, warnings: sessionWarnings } =
    await getRunnerSessionsByRunId(runs);
  const sessionsByRunId = indexSessionsByRunId(runs, runnerSessions);

  const now = Date.now();
  const shown = runs.filter((run) => matchesFinishedRun(run, query, q, now));
  const olderOutcomes = outcomePage
    ? outcomePage.nextCursor
    : activity.olderOutcomes;
  const warnings = Array.from(
    new Set([
      ...(outcomePage
        ? outcomePage.warnings
        : activity.warnings.filter(
            (warning) => warning === RECENT_RUNS_UNAVAILABLE,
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

  return (
    <div className="sessions-finished-runs" data-testid="finished-runs">
      {warnings.map((warning) => (
        <Text key={warning} role="alert" size="sm">
          {warning}
        </Text>
      ))}
      {detail.kind !== 'none' && (
        <BridgeDetail
          detail={detail}
          backHref={href({ outcomes: outcomesCursor })}
        />
      )}
      <RecentOutcomesSection
        recentRuns={shown}
        sessionsByRunId={sessionsByRunId}
        olderHref={
          olderOutcomes ? href({ outcomes: olderOutcomes }) : undefined
        }
        newestHref={outcomePage ? href({}) : undefined}
        selectHrefFor={(run) => {
          const session = sessionsByRunId[run.id];
          return session
            ? `/sessions/${session.sessionId}`
            : href({ outcomes: outcomesCursor, sel: runKey(run) });
        }}
        merged={
          <MergedLastDay repo={query.repo ? repoKey(query.repo) : undefined} />
        }
      />
    </div>
  );
}
