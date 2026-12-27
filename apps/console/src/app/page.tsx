import { logger } from '@agent-lcars/logging';
import {
  parseProviderCooldown,
  REVIEW_ROUNDS_PER_CLAIM,
} from '@agent-lcars/orchestrator';
import { PIPELINES } from '@agent-lcars/work';
import type { ItemView, WorkSummary } from '@agent-lcars/work/derive';
import { Anchor, Group } from '@mantine/core';

import { consoleLandingPath } from '@/lib/console-access';
import { linearConfig } from '@/lib/linear-config';
import { createOrchestratorRuntime } from '@/lib/orchestrator-runtime';
import { listAdmittedNativeWork } from '@/lib/work-summary';

import type { ActionItem } from '../lib/action-items';
import {
  type AgentRun,
  LIVE_RUNS_UNAVAILABLE,
  RECENT_RUNS_UNAVAILABLE,
} from '../lib/agent-activity';
import { getCliSessions } from '../lib/cli-sessions';
import {
  getCachedAgentActivity,
  getCachedQueueItems,
  oldestFetchedAt,
} from '../lib/dashboard-data';
import {
  getWatchedRepos,
  parseRepoFilterParam,
  repoDisplayName,
  repoItemKey,
  repoKey,
  type WatchedRepo,
} from '../lib/github-client';
import { getNativeInboxEvidence } from '../lib/native-inbox';
import { derivePrimaryAction } from '../lib/primary-action';
import { buildQueueView } from '../lib/queue-view';
import { readTimings } from '../lib/read-timings';
import { indexSessionsByRunId } from '../lib/run-classification';
import { getRunnerSessionsByRunId } from '../lib/runner-sessions';
import { getArchiveSpendToday } from '../lib/session-archive';
import { getSessionAttentionCards } from '../lib/session-attention-inbox';
import {
  countHiddenHostSessions,
  filterSessionsForRepo,
} from '../lib/session-repo-filter';
import { type BoardCard, BridgeSections } from './action-items-board';
import { isActiveCliSession, type RunItemRef } from './agent-activity-panel';
import { deriveAgentStates } from './agents/agent-state';
import { BridgeDetail } from './bridge-detail';
import {
  bridgeDestinationReadouts,
  type BridgeDestinationReadoutsInput,
  bridgeWorkSummary,
  dispatchFigures,
  finishedRunsLastDay,
  loadBridgeAdmittedWork,
  RUNNER_COUNT_LABEL,
  WORK_SUMMARY_UNAVAILABLE_ERROR,
} from './bridge-readouts';
import { resolveBridgeDetail } from './bridge-rows';
import {
  bridgeSelectionHref,
  parseBridgeSelection,
  runKey,
  sessionKey,
} from './bridge-selection';
import { DataWarnings } from './console-header';
import { consolePage } from './console-page';
import { ConsoleReadouts } from './console-readouts';
import { ConsoleWorkspace } from './console-workspace';
import { DataFreshness } from './data-freshness';
import { DeckInboxSummary } from './deck-inbox-summary';
import { FilterToolbar } from './filter-toolbar';
import { FleetBusyCount, FleetChip } from './fleet-status';
import { formatRelativeTime } from './format';
import { inboxCardAgent, inboxCardMetadata } from './inbox-card';
import { bridgeJobRegistry } from './job-registry-warning';
import { LiveDashboard } from './live-dashboard';
import { NavSuspense } from './nav-suspense';
import { ActiveDispatchesPanel, CliSessionsPanel } from './ops-panels';
import { PageLoading } from './page-loading';
import { retiredBridgeStoppedWorkHref } from './retired-route';
import {
  cliSessionsArchiveHref,
  finishedRunsHref,
  matchesClaimedAgent,
  matchesCliSessionView,
  matchesFind,
  matchesRunView,
  parseRunViewFilters,
  type RunViewFilters,
} from './run-view-filters';
import { SPEND_READ_FAILED } from './spend-today-readout';
import { context as workContext } from './work/context';
import { listSchedules } from './work/schedules/actions';
import { readStoppedWork } from './work/stopped-work';
import { WORK_PAGE_LIMIT, workListHref } from './work/work-list-query';

/** Schedules' own list read size. */
const SCHEDULE_SUMMARY_LIMIT = 200;

/**
 * When each agent's provider cooldown expires: one document per pipeline,
 * the records queue claims honour, without Agents' admission queue read.
 * Undefined when the read failed or a record is malformed, so the Agents
 * summary says cooldowns are unavailable rather than none.
 */
async function readAgentCooldowns(): Promise<
  Record<string, string | undefined> | undefined
> {
  try {
    const records =
      await createOrchestratorRuntime().store.readProviderCooldowns(PIPELINES);
    return Object.fromEntries(
      PIPELINES.map((pipeline) => [
        pipeline,
        parseProviderCooldown(records[pipeline], pipeline)?.expiresAt,
      ]),
    );
  } catch (error) {
    logger.error('agent-lcars: Bridge agent cooldowns unavailable:', error);
    return undefined;
  }
}

/** Bridge's Schedules summary, from the list Schedules reads (at most
 * `SCHEDULE_SUMMARY_LIMIT`); undefined when the read failed. */
async function readBridgeSchedules(): Promise<
  BridgeDestinationReadoutsInput['schedules']
> {
  const [error, data] = await listSchedules({ limit: SCHEDULE_SUMMARY_LIMIT });
  if (error) {
    if (error.code === 'UNAUTHORIZED') return 'unauthorized';
    logger.error('agent-lcars: Bridge schedules summary unavailable:', error);
    return undefined;
  }
  const enabled = data.schedules.filter((schedule) => schedule.enabled);
  const nextDueAt = enabled
    .map((schedule) => schedule.nextDueAt)
    .filter((due): due is string => due !== undefined)
    .sort()[0];
  return {
    enabled: enabled.length,
    total: data.schedules.length,
    partial: data.schedules.length >= SCHEDULE_SUMMARY_LIMIT,
    ...(nextDueAt === undefined ? {} : { nextDueAt }),
  };
}

/** Bridge's Reviews summary: the review budget Settings reads. Undefined
 * when no limit is configured or the budget cannot be read. */
async function readBridgeReviewBudget(): Promise<
  BridgeDestinationReadoutsInput['reviews']
> {
  try {
    const budget = await createOrchestratorRuntime().store.readReviewBudget?.(
      new Date().toISOString(),
    );
    if (budget?.remaining == null) return undefined;
    return {
      remaining: budget.remaining,
      limit: budget.limit,
      // As Settings: a limit below one claim never funds a review, so
      // waiting for the next hour would not help.
      state:
        budget.limit < REVIEW_ROUNDS_PER_CLAIM
          ? 'limit-too-low'
          : budget.remaining < REVIEW_ROUNDS_PER_CLAIM
            ? 'spent'
            : 'available',
    };
  } catch (error) {
    logger.error('agent-lcars: Bridge review budget unavailable:', error);
    return undefined;
  }
}

function toCard(item: ActionItem): BoardCard {
  return {
    item,
    primaryAction: derivePrimaryAction(item),
  };
}

/**
 * The Work destination summary's two counts: admitted native work (`running`,
 * as `/work`'s Admitted queue) and the first page of stopped work (as Work's
 * Stopped work section). Only a `work.operator` principal reads either, the
 * grant that section requires. Each read keeps its own failure boundary.
 */
async function getWorkSummary(repo?: string): Promise<{
  authorized: boolean;
  admittedItems: ItemView[];
  hasMoreAdmitted: boolean;
  error?: string;
  stopped?: { items: WorkSummary[]; hasMore: boolean };
}> {
  let work: Awaited<ReturnType<typeof workContext>>;
  try {
    work = await workContext();
  } catch (error) {
    // The Bridge must never fall to error.tsx because this summary's read
    // failed; the readout says unavailable instead of zero.
    logger.error('agent-lcars: bridge work summary unavailable:', error);
    return {
      authorized: true,
      admittedItems: [],
      hasMoreAdmitted: false,
      error: WORK_SUMMARY_UNAVAILABLE_ERROR,
    };
  }
  const { principal } = work;
  if (!principal?.scopes.has('work.operator')) {
    return { authorized: false, admittedItems: [], hasMoreAdmitted: false };
  }
  const [stopped, admitted] = await Promise.all([
    readStoppedWork(work, { repo }),
    loadBridgeAdmittedWork({
      repo,
      readAdmitted: () =>
        listAdmittedNativeWork(work.runtime.store, {
          principal,
          limit: WORK_PAGE_LIMIT,
        }),
      onError: (error) => {
        logger.error(
          'agent-lcars: bridge work summary readout unavailable:',
          error,
        );
      },
    }),
  ]);
  return {
    authorized: true,
    admittedItems: admitted.admittedItems,
    hasMoreAdmitted: admitted.hasMoreAdmitted,
    error: admitted.error,
    stopped: stopped.panelError
      ? undefined
      : { items: stopped.items, hasMore: stopped.hasMoreTasks },
  };
}

interface PageProps {
  searchParams: Promise<{
    repo?: string;
    agent?: string;
    q?: string;
    sel?: string;
    /** Retired: Bridge's stopped-work page, now on Work. */
    stoppedCursor?: string;
  }>;
}

async function IndexBody({
  repoFilter,
  repoFilterKey,
  view,
  selectedKey,
}: {
  repoFilter: WatchedRepo | undefined;
  repoFilterKey?: string;
  /** The toolbar's agent and find. */
  view: RunViewFilters;
  selectedKey?: string;
}) {
  const timings = readTimings('bridge');
  const activityRead = timings.time('activity', getCachedAgentActivity());
  const [
    {
      data: { items: rawItems },
      fetchedAt: itemsFetchedAt,
    },
    { data: activity, fetchedAt: activityFetchedAt },
    { sessions: cliSessions, warnings: cliSessionWarnings },
    { sessionsByRunId: runnerSessionsByRunId, warnings: runnerSessionWarnings },
    {
      authorized: workAuthorized,
      admittedItems,
      hasMoreAdmitted,
      error: workSummaryError,
      stopped: stoppedWork,
    },
    nativeInbox,
    sessionAttention,
    spend,
    jobRegistry,
    cooldowns,
    schedulesSummary,
    reviewBudget,
  ] = await Promise.all([
    timings.time('queue', getCachedQueueItems()),
    activityRead,
    timings.time('cliSessions', getCliSessions()),
    activityRead.then(({ data }) =>
      timings.time(
        'runnerSessions',
        getRunnerSessionsByRunId([...data.liveRuns, ...data.recentRuns]),
      ),
    ),
    timings.time('workSummary', getWorkSummary(repoFilterKey)),
    timings.time(
      'nativeInbox',
      getNativeInboxEvidence(async () => {
        const context = await workContext();
        return { store: context.runtime.store, principal: context.principal };
      }),
    ),
    timings.time('sessionAttention', getSessionAttentionCards()),
    timings.time(
      'spendToday',
      getArchiveSpendToday(repoFilterKey).catch((error: unknown) => {
        logger.error('agent-lcars: Bridge spend summary unavailable:', error);
        return undefined;
      }),
    ),
    // A warning only: the Jobs count lives on /work/jobs.
    timings.time('jobRegistry', bridgeJobRegistry()),
    timings.time('cooldowns', readAgentCooldowns()),
    timings.time('schedules', readBridgeSchedules()),
    timings.time('reviewBudget', readBridgeReviewBudget()),
  ]);
  timings.log();
  // Deduped: independent authoritative reads can fail independently, and
  // each unique problem only needs saying once.
  const warnings = Array.from(
    new Set([
      ...activity.warnings,
      ...cliSessionWarnings,
      ...runnerSessionWarnings,
      ...nativeInbox.warnings,
      ...sessionAttention.warnings,
      ...(workSummaryError
        ? ['Work summary unavailable (admitted native work read failed).']
        : []),
      ...(spend === undefined ? [SPEND_READ_FAILED] : []),
      ...(jobRegistry.warning ? [jobRegistry.warning] : []),
    ]),
  );

  const sessionsByRunId = indexSessionsByRunId(
    activity.liveRuns,
    runnerSessionsByRunId,
  );

  const queueView = buildQueueView(rawItems, activity, runnerSessionsByRunId);

  // The reverse join: live runs annotated with the item they're working, so
  // the In Flight panel can link the issue instead of the raw run title.
  const itemsByRunId: Record<string, RunItemRef> = {};
  for (const item of queueView.items) {
    const run = queueView.liveRunByItemKey.get(
      repoItemKey(item.repo, item.number),
    );
    if (run) {
      itemsByRunId[run.id] = {
        number: item.number,
        title: item.title,
        url: item.url,
      };
    }
  }

  // Applied last, after every cross-repo join above (itemsByRunId,
  // liveRunFor, silent-error diagnoses) already ran against the full,
  // unfiltered data - a repo filter should narrow what's *displayed*, never
  // which items can see each other's runs/sessions. The repository selector
  // and scoped navigation share this same `?repo=` state.
  // The toolbar's agent and find narrow the same rows after it; find also
  // narrows the item lists by title and reference.
  // A card with no repository (a session outside every watched one) shows
  // only when no repository is selected.
  const matchesFilter = (repo: { owner: string; name: string } | undefined) =>
    !repoFilter ||
    (repo !== undefined && repoKey(repo) === repoKey(repoFilter));
  const now = Date.now();
  const liveRuns = activity.liveRuns.filter(
    (run) =>
      matchesFilter(run.repo) &&
      matchesRunView(run, view, {
        finished: false,
        now,
        shownTitle: itemsByRunId[run.id]?.title,
      }),
  );
  // Agents' summary: every agent's state, fleet-wide, from the reads above.
  const agentStates = deriveAgentStates({
    pipelines: PIPELINES,
    live: activity.liveByPipeline,
    cliSessions,
    sessionsComplete: cliSessionWarnings.length === 0,
    cooldowns,
    now,
  });
  const agentsSummary = agentStates.every((agent) => agent.state)
    ? {
        working: agentStates.filter((agent) => agent.state === 'working')
          .length,
        waiting: agentStates.filter((agent) => agent.state === 'queued').length,
        cooling:
          cooldowns &&
          agentStates.filter((agent) => agent.state === 'cooling').length,
        total: agentStates.length,
      }
    : undefined;
  // Agent scope first: a session the toolbar's agent filter rejects is not
  // "hidden by the repository filter", so it must leave the population the
  // panel counts from before repository scope is applied.
  const agentScopedCliSessions = cliSessions.filter((session) =>
    matchesCliSessionView(session, view),
  );
  // A session waiting on a person leads; the sort is stable.
  const activeAgentScopedCliSessions = agentScopedCliSessions
    .filter(isActiveCliSession)
    .sort(
      (a, b) =>
        Number(b.liveness === 'blocked') - Number(a.liveness === 'blocked'),
    );
  const activeCliSessions = filterSessionsForRepo(
    activeAgentScopedCliSessions,
    repoFilter,
  );
  // Active sessions the host never attributed to a repository. A repository
  // scope cannot claim them, but they are neither idle nor gone, so the panel
  // says how many it left out instead of showing a smaller count silently.
  // Sessions of another repository are excluded: hidden, but they do name one.
  const hiddenHostSessions = countHiddenHostSessions(
    activeAgentScopedCliSessions,
    repoFilter,
  );
  const matchesItem = (item: {
    repo: { owner: string; name: string };
    number: number;
    title: string;
  }) =>
    matchesFilter(item.repo) &&
    matchesFind([item.title, `${repoKey(item.repo)}#${item.number}`], view.q);

  const dataAsOf = oldestFetchedAt(itemsFetchedAt, activityFetchedAt);

  // Waiting items have no task record here, so their `agent:` label names
  // the agent, as for Work's unrecorded claimed work.
  const matchesWaiting = (item: ActionItem) =>
    matchesItem(item) && matchesClaimedAgent(item, undefined, view.agent);
  const deployCards = queueView.waitingOnDeploy
    .filter(matchesWaiting)
    .map((item) => toCard(item));
  const blockedCards = queueView.blocked
    .filter(matchesWaiting)
    .map((item) => toCard(item));
  // Resolve the selection against the rows still visible on Bridge.
  const detail = resolveBridgeDetail({
    selectedKey,
    liveRuns,
    cliSessions: activeCliSessions,
    waitingOnDeploy: deployCards,
    blocked: blockedCards,
    itemsByRunId,
    sessionsByRunId,
  });
  // Base the mobile detail swap on whether a *resolved* row exists, not on the
  // raw `?sel=`: a stale, filtered-out, or malformed key must leave the mobile
  // list visible (its empty state carries no back control to recover to).
  const hasSelection = detail.kind !== 'none';

  // Agent and find narrow decisions exactly as the Inbox does, so the count
  // matches what "Review N decisions" opens. The window is the Inbox's own.
  // Finished reports are listed there too but are not decisions.
  const decisionCards = [
    ...queueView.yourQueue
      .filter((item) => matchesFilter(item.repo))
      .map((item) => toCard(item)),
    ...nativeInbox.cards.filter(
      (card) =>
        card.kind === 'decision' && matchesFilter(inboxCardMetadata(card).repo),
    ),
    ...sessionAttention.cards.filter((card) =>
      matchesFilter(card.session.repo),
    ),
  ].filter(
    (card) =>
      (!view.agent || inboxCardAgent(card) === view.agent) &&
      matchesFind([inboxCardMetadata(card).search], view.q),
  );
  const inboxQuery = new URLSearchParams();
  if (repoFilterKey) inboxQuery.set('repo', repoFilterKey);
  if (view.agent) inboxQuery.set('agent', view.agent);
  if (view.q) inboxQuery.set('q', view.q);
  const inboxHref = inboxQuery.size ? `/inbox?${inboxQuery}` : '/inbox';
  const decisionCount = decisionCards.length;
  const inboxAvailable = nativeInbox.available && sessionAttention.available;
  // The figure the frame's rail shows, from the activity read the Bridge
  // already holds: no separate autoscaler read for one count. Both islands
  // expire it in the browser at the producers' own deadline.
  const fleet = activity.fleet;
  const selectRun = (run: AgentRun) =>
    bridgeSelectionHref(runKey(run), repoFilterKey, view);
  const outcomesHref = finishedRunsHref(repoFilterKey, view);
  // The scope Shuttlebay narrows its lanes and token rate to.
  const shuttlebayQuery = new URLSearchParams();
  if (repoFilterKey) shuttlebayQuery.set('repo', repoFilterKey);
  if (view.agent) shuttlebayQuery.set('agent', view.agent);
  const shuttlebayHref = shuttlebayQuery.size
    ? `/shuttlebay?${shuttlebayQuery}`
    : '/shuttlebay';
  const workHref = workListHref({
    repo: repoFilterKey,
    agent: view.agent,
    window: view.window,
    q: view.q,
  });
  const eventWorkHref = workListHref({
    activity: 'events',
    repo: repoFilterKey,
    agent: view.agent,
    q: view.q,
  });

  return (
    <ConsoleWorkspace
      ariaLabel="Bridge"
      variant="split"
      warnings={<DataWarnings warnings={warnings} />}
      toolbar={
        <FilterToolbar
          action="/"
          preserve={{ repo: repoFilterKey, sel: selectedKey }}
          primary={
            <DeckInboxSummary
              compact
              count={decisionCount}
              available={inboxAvailable}
              inboxHref={inboxHref}
            />
          }
          // No repository control: scope arrives from navigation and "Clear
          // repository" leaves it (#2533). No window: Bridge lists what is
          // live now.
          agent={{ value: view.agent, agents: PIPELINES }}
          find={{ value: view.q, placeholder: 'issue, PR, session id' }}
          trailing={
            <>
              {repoFilterKey && (
                <Anchor
                  href={bridgeSelectionHref(undefined, undefined, view)}
                  size="sm"
                >
                  Clear repository
                </Anchor>
              )}
              <DataFreshness
                fetchedAt={dataAsOf}
                initialLabel={formatRelativeTime(dataAsOf)}
              />
            </>
          }
        />
      }
    >
      <ConsoleReadouts
        label="Destination summaries"
        readouts={bridgeDestinationReadouts({
          // Runners online is the frame's rail figure; the summary counts
          // the ARC runners running a job.
          ...(fleet?.online !== undefined && {
            runnerCount: <FleetBusyCount fleet={fleet} />,
          }),
          // The figure is the ARC runners; the chip adds the direct
          // executor, which that figure does not count.
          runnerStatus:
            fleet?.online === undefined ? (
              <FleetChip fleet={fleet} />
            ) : (
              <>
                {RUNNER_COUNT_LABEL} · <FleetChip fleet={fleet} executorOnly />
              </>
            ),
          shuttlebayHref,
          inboxHref,
          decisionCount,
          inboxAvailable,
          workHref,
          spend,
          costsHref: repoFilterKey
            ? `/costs?${new URLSearchParams({ repo: repoFilterKey })}`
            : '/costs',
          work: bridgeWorkSummary({
            authorized: workAuthorized,
            error: workSummaryError,
            admittedItems,
            hasMoreAdmitted,
            stopped: stoppedWork,
            view,
            now,
          }),
          // The figure counts the last 24 hours; the link opens that window.
          agents: agentsSummary,
          reviews: reviewBudget,
          schedules: schedulesSummary,
          jobs: jobRegistry.jobs,
          issueSources: {
            githubRepos: getWatchedRepos().length,
            linearTeams: new Set(
              linearConfig()?.routes.map((route) => route.teamId),
            ).size,
          },
          sessionsHref: finishedRunsHref(repoFilterKey, {
            ...view,
            window: '24h',
          }),
          finishedRuns: activity.warnings.includes(RECENT_RUNS_UNAVAILABLE)
            ? undefined
            : finishedRunsLastDay(
                activity.recentRuns.filter(
                  (run) =>
                    matchesFilter(run.repo) &&
                    matchesRunView(run, view, { finished: true, now }),
                ),
                activity.recentRuns,
                activity.olderOutcomes !== undefined,
                now,
              ),
        })}
      />
      <section
        className="preview-split"
        data-sel={hasSelection ? '' : undefined}
      >
        <div
          className="preview-split__list ops-columns"
          data-testid="preview-list"
        >
          <div className="ops-stack">
            <ActiveDispatchesPanel
              liveRuns={liveRuns}
              unavailable={activity.warnings.includes(LIVE_RUNS_UNAVAILABLE)}
              showRunner
              lifecycle={{
                queue: activity.queue,
                figures: dispatchFigures({
                  liveRuns,
                  // The authoritative live read, as the frame's queue depth.
                  liveRunsAvailable: activity.queue !== undefined,
                  cliSessions:
                    cliSessionWarnings.length === 0
                      ? activeCliSessions
                      : undefined,
                  runHistory: activity.runHistory,
                  repo: repoFilterKey,
                  historyApplies: !view.agent && !view.q,
                  now,
                }),
                historyNote:
                  view.agent || view.q
                    ? 'kept per repository, not per agent or find'
                    : 'unavailable',
              }}
              updatedAt={activityFetchedAt}
              itemsByRunId={itemsByRunId}
              sessionsByRunId={sessionsByRunId}
              selectHrefFor={selectRun}
              footer={
                <Group gap="sm">
                  <Anchor
                    href={workHref}
                    size="sm"
                    className="operations-more-link"
                  >
                    Browse Work →
                  </Anchor>
                  <Anchor
                    href="/work/schedules"
                    size="sm"
                    className="operations-more-link"
                  >
                    View schedules →
                  </Anchor>
                  <Anchor
                    href={outcomesHref}
                    size="sm"
                    className="operations-more-link"
                  >
                    Run outcomes →
                  </Anchor>
                  <Anchor
                    href={eventWorkHref}
                    size="sm"
                    className="operations-more-link"
                  >
                    Event-driven work →
                  </Anchor>
                </Group>
              }
            />
            <BridgeSections
              waitingOnDeploy={deployCards}
              blocked={blockedCards}
              repoFilterKey={repoFilterKey}
              view={view}
            />
          </div>
          <div className="ops-stack">
            <CliSessionsPanel
              sessions={activeCliSessions}
              unavailable={cliSessionWarnings.length > 0}
              hiddenHostSessions={hiddenHostSessions}
              allSessionsHref={cliSessionsArchiveHref(undefined, view.agent)}
              footer={
                <Anchor
                  href={cliSessionsArchiveHref(repoFilterKey, view.agent)}
                  size="sm"
                  className="operations-more-link"
                >
                  Browse CLI sessions →
                </Anchor>
              }
              selectHrefFor={(session) =>
                bridgeSelectionHref(sessionKey(session), repoFilterKey, view)
              }
            />
          </div>
        </div>

        {hasSelection && (
          <div className="preview-split__detail" data-testid="preview-detail">
            <BridgeDetail
              detail={detail}
              repoFilterKey={repoFilterKey}
              view={view}
            />
          </div>
        )}
      </section>
    </ConsoleWorkspace>
  );
}

interface IndexContentProps {
  repoFilter: ReturnType<typeof parseRepoFilterParam>;
  repoFilterKey?: string;
  view: RunViewFilters;
  selectedKey?: string;
}

function IndexContent({
  repoFilter,
  repoFilterKey,
  view,
  selectedKey,
}: IndexContentProps) {
  return (
    <>
      <LiveDashboard />
      <NavSuspense
        key={`${repoFilterKey ?? ''}:${view.agent ?? ''}:${view.q ?? ''}`}
        fallback={<PageLoading rows={6} header={false} />}
      >
        <IndexBody
          repoFilter={repoFilter}
          repoFilterKey={repoFilterKey}
          view={view}
          selectedKey={selectedKey}
        />
      </NavSuspense>
    </>
  );
}

/**
 * The header needs only the session and search parameters, never the slow
 * GitHub/Firestore reads `IndexBody` streams behind its own boundary, so it
 * renders as soon as the gate passes (#160).
 */
export default consolePage<PageProps>({
  current: 'deck',
  title: 'Bridge',
  loadingRows: 6,
  access: 'admin',
  async redirect({ route, session }) {
    // Stopped work moved to Work: a saved Bridge stopped-work link opens
    // there, whoever follows it (Work checks its own access).
    const stoppedWorkHref = retiredBridgeStoppedWorkHref(
      await route.searchParams,
    );
    if (stoppedWorkHref) return stoppedWorkHref;
    // A Work operator without the admin grant lands on Work.
    if (!session?.user?.isAdmin && consoleLandingPath(session) === '/work') {
      return '/work';
    }
    return undefined;
  },
  async render({ route }) {
    const params = await route.searchParams;
    const watchedRepos = getWatchedRepos();
    const repoFilter = parseRepoFilterParam(params.repo);
    const repoFilterKey = repoFilter ? repoKey(repoFilter) : undefined;
    const view = parseRunViewFilters({ agent: params.agent, q: params.q });
    const scopeLabel =
      watchedRepos.length <= 1
        ? repoDisplayName(watchedRepos[0])
        : repoFilter
          ? repoDisplayName(repoFilter)
          : `${watchedRepos.length} repos`;
    return {
      subtitle: (
        <>
          Fleet overview · {scopeLabel}
          {repoFilter && (
            <>
              {' · '}
              <Anchor href="/" size="sm">
                show all repos
              </Anchor>
            </>
          )}
        </>
      ),
      scope: { repoFilter: repoFilterKey },
      utilities: {
        initialRepoKey: repoFilterKey,
        refreshesAuthoritativeQueue: true,
      },
      body: (
        <IndexContent
          repoFilter={repoFilter}
          repoFilterKey={repoFilterKey}
          view={view}
          selectedKey={parseBridgeSelection(params.sel)}
        />
      ),
    };
  },
});
