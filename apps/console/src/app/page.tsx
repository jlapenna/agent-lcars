import { logger } from '@agent-lcars/logging';
import { PIPELINES } from '@agent-lcars/work';
import type { ItemView, WorkSummary } from '@agent-lcars/work/derive';
import { Anchor, Group } from '@mantine/core';
import { redirect } from 'next/navigation';

import { assertAdmin } from '@/lib/auth-guards';
import { consoleLandingPath } from '@/lib/console-access';
import { listAdmittedNativeWork } from '@/lib/work-summary';

import { auth } from '../auth';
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
import {
  countHiddenHostSessions,
  filterSessionsForRepo,
} from '../lib/session-repo-filter';
import { type BoardCard, BridgeSections } from './action-items-board';
import { isActiveCliSession, type RunItemRef } from './agent-activity-panel';
import { BridgeDetail } from './bridge-detail';
import {
  bridgeDestinationReadouts,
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
import { ConsoleReadouts } from './console-readouts';
import {
  ConsoleToolbar,
  ToolbarApply,
  ToolbarSearch,
  ToolbarSelect,
} from './console-toolbar';
import { ConsoleWorkspace } from './console-workspace';
import { DataFreshness } from './data-freshness';
import { DeckInboxSummary } from './deck-inbox-summary';
import { FleetBusyCount, FleetChip } from './fleet-status';
import { formatRelativeTime } from './format';
import { inboxCardAgent, inboxCardMetadata } from './inbox-card';
import { jobRegistryWarning } from './job-registry-warning';
import { LiveDashboard } from './live-dashboard';
import { NavSuspense } from './nav-suspense';
import { ActiveDispatchesPanel, CliSessionsPanel } from './ops-panels';
import { NavPageLoading, PageLoading } from './page-loading';
import { QueueConsoleUtilities } from './queue-console-utilities';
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
import { withConsolePageShell } from './with-console-page-shell';
import { context as workContext } from './work/context';
import { readStoppedWork } from './work/stopped-work';
import { WORK_PAGE_LIMIT, workListHref } from './work/work-list-query';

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
    spend,
    jobRegistry,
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
    timings.time(
      'spendToday',
      getArchiveSpendToday(repoFilterKey).catch((error: unknown) => {
        logger.error('agent-lcars: Bridge spend summary unavailable:', error);
        return undefined;
      }),
    ),
    // A warning only: the Jobs count lives on /work/jobs.
    timings.time('jobRegistry', jobRegistryWarning()),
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
      ...(workSummaryError
        ? ['Work summary unavailable (admitted native work read failed).']
        : []),
      ...(spend === undefined ? [SPEND_READ_FAILED] : []),
      ...(jobRegistry ? [jobRegistry] : []),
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
  const matchesFilter = (repo: { owner: string; name: string }) =>
    !repoFilter || repoKey(repo) === repoKey(repoFilter);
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
  // Agent scope first: a session the toolbar's agent filter rejects is not
  // "hidden by the repository filter", so it must leave the population the
  // panel counts from before repository scope is applied.
  const agentScopedCliSessions = cliSessions.filter((session) =>
    matchesCliSessionView(session, view),
  );
  const activeAgentScopedCliSessions =
    agentScopedCliSessions.filter(isActiveCliSession);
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
      className="bridge-frame"
      warnings={<DataWarnings warnings={warnings} />}
      toolbar={
        <ConsoleToolbar
          action="/"
          preserve={{ repo: repoFilterKey, sel: selectedKey }}
          folded={view.agent ? 1 : 0}
          primary={
            <DeckInboxSummary
              compact
              count={decisionCount}
              nativeAvailable={nativeInbox.available}
              inboxHref={inboxHref}
            />
          }
        >
          {/* No repository select here: scope arrives from navigation and
              "Clear repository" below leaves it (#2533). */}
          <ToolbarSelect
            name="agent"
            label="Agent"
            value={view.agent ?? ''}
            options={[
              { value: '', label: 'All agents' },
              ...PIPELINES.map((pipeline) => ({
                value: pipeline,
                label: pipeline,
              })),
            ]}
          />
          <ToolbarSearch
            name="q"
            label="Find"
            placeholder="issue, PR, session id"
            value={view.q}
          />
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
          {/* Controls apply on change; Apply is for browsers without JavaScript (<noscript>). */}
          <ToolbarApply label="Apply" />
        </ConsoleToolbar>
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
          nativeInboxAvailable: nativeInbox.available,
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
        className="bridge-workspace"
        data-sel={hasSelection ? '' : undefined}
      >
        <div className="bridge-workspace__list bridge-cols">
          <div className="bridge-stack">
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
          <div className="bridge-stack">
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
          <div className="bridge-workspace__detail">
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

/**
 * Auth-gate, title/subtitle, and nav render eagerly here - none of
 * it needs the slow GitHub/Firestore reads `IndexBody` fetches, so this
 * shell only has to wait on `auth()` and `searchParams` (both fast, no
 * network), not the ~30-request fleet activity fetch. That keeps the header
 * off the streamed placeholder `IndexBody`'s own Suspense boundary shows
 * while its data resolves - see #160.
 */
interface IndexViewProps {
  watchedRepos: ReturnType<typeof getWatchedRepos>;
  repoFilter: ReturnType<typeof parseRepoFilterParam>;
  repoFilterKey?: string;
  view: RunViewFilters;
  selectedKey?: string;
  subtitle: string;
}

function IndexViewContent({
  repoFilter,
  repoFilterKey,
  view,
  selectedKey,
}: IndexViewProps) {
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

const IndexView = withConsolePageShell(
  IndexViewContent,
  ({ watchedRepos, repoFilter, repoFilterKey, subtitle }) => ({
    className: 'deck-page-shell',
    current: 'deck',
    title: 'Bridge',
    repoFilter: repoFilterKey,
    subtitle: (
      <>
        Fleet overview · {subtitle}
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
    utilities: (
      <>
        <div className="deck-utilities deck-utilities--desktop console-utilities--desktop">
          <QueueConsoleUtilities
            watchedRepos={watchedRepos}
            repoFilter={repoFilterKey}
          />
        </div>
        <div className="deck-utilities deck-utilities--mobile console-utilities--mobile">
          <QueueConsoleUtilities
            watchedRepos={watchedRepos}
            repoFilter={repoFilterKey}
            includeNavigation
          />
        </div>
      </>
    ),
  }),
);

async function IndexShell({ searchParams }: PageProps) {
  // Stopped work moved to Work: a saved Bridge stopped-work link opens there,
  // whoever follows it (Work checks its own access).
  const params = await searchParams;
  const stoppedWorkHref = retiredBridgeStoppedWorkHref(params);
  if (stoppedWorkHref) redirect(stoppedWorkHref);

  const session = await auth();
  if (!session?.user?.isAdmin && consoleLandingPath(session) === '/work') {
    redirect('/work');
  }
  assertAdmin(session, '/login');

  const watchedRepos = getWatchedRepos();

  const repoFilter = parseRepoFilterParam(params.repo);
  const repoFilterKey = repoFilter ? repoKey(repoFilter) : undefined;
  const selectedKey = parseBridgeSelection(params.sel);
  const view = parseRunViewFilters({ agent: params.agent, q: params.q });

  const subtitle =
    watchedRepos.length <= 1
      ? repoDisplayName(watchedRepos[0])
      : repoFilter
        ? repoDisplayName(repoFilter)
        : `${watchedRepos.length} repos`;

  return (
    <IndexView
      watchedRepos={watchedRepos}
      repoFilter={repoFilter}
      repoFilterKey={repoFilterKey}
      view={view}
      selectedKey={selectedKey}
      subtitle={subtitle}
    />
  );
}

// `cacheComponents` requires uncached data access to sit inside a Suspense
// boundary, so `IndexShell` (auth() + searchParams, both fast) streams in
// behind a 6-row placeholder rather than blocking on those; its own nested
// Suspense around `IndexBody` covers the slow GitHub/Firestore reads
// separately, so the header never waits on those (see #160).
export default function Index({ searchParams }: PageProps) {
  return (
    <NavSuspense
      fallback={
        <NavPageLoading
          current="deck"
          title="Bridge"
          className="deck-page-shell"
          rows={6}
        />
      }
    >
      <IndexShell searchParams={searchParams} />
    </NavSuspense>
  );
}
