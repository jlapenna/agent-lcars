import { Anchor } from '@mantine/core';

import { oldestFetchedAt } from '../../lib/dashboard-data';
import {
  getWatchedRepos,
  parseRepoFilterParam,
  repoDisplayName,
  repoKey,
  type WatchedRepo,
} from '../../lib/github-client';
import { loadInbox } from '../../lib/inbox-view';
import { getRunnerSessionsByRunId } from '../../lib/runner-sessions';
import { resolveSessionTranscriptTarget } from '../../lib/session-transcript';
import { DataWarnings } from '../console-header';
import { consolePage } from '../console-page';
import { ConsoleWorkspace } from '../console-workspace';
import { DataFreshness } from '../data-freshness';
import { DecisionInbox } from '../decision-inbox';
import { formatRelativeTime } from '../format';
import {
  type InboxCard,
  inboxCardKey,
  inboxCardMetadata,
  inboxDecisionRunId,
} from '../inbox-card';
import { InboxNotificationsWatch } from '../inbox-notifications';
import { LiveDashboard } from '../live-dashboard';
import { NavSuspense } from '../nav-suspense';
import { PageLoading } from '../page-loading';
import { RepositorySelector } from '../repository-selector';
import { replyToWorkItem } from '../work/actions';
import { context as workContext } from '../work/context';

interface PageProps {
  searchParams: Promise<{ repo?: string; item?: string }>;
}

async function InboxBody({
  repoFilter,
  selectedItemKey,
  mobileScopeLabel,
  watchedRepos,
}: {
  repoFilter: WatchedRepo | undefined;
  selectedItemKey?: string;
  mobileScopeLabel: string;
  watchedRepos: WatchedRepo[];
}) {
  const {
    allCards,
    queuedCards,
    sessionsByRunId,
    partial,
    warnings,
    snapshotStartedAt,
    itemsFetchedAt,
    activityFetchedAt,
  } = await loadInbox(async () => {
    const { runtime, principal } = await workContext();
    return { store: runtime.store, principal };
  }, selectedItemKey);
  // A selected repository hides other repositories' cards and the sessions
  // that run outside any watched repository.
  const matchesFilter = (repo: { owner: string; name: string } | undefined) =>
    !repoFilter ||
    (repo !== undefined && repoKey(repo) === repoKey(repoFilter));
  const selectedCard = selectedItemKey
    ? allCards.find(
        (card) =>
          matchesFilter(inboxCardMetadata(card).repo) &&
          inboxCardKey(card) === selectedItemKey,
      )
    : undefined;
  const decisionCards = queuedCards.filter((card) =>
    matchesFilter(inboxCardMetadata(card).repo),
  );

  const trajectoryRunIds = new Set(
    (selectedCard ? [selectedCard] : selectedItemKey ? [] : decisionCards)
      .map(inboxDecisionRunId)
      .filter((id): id is string => id !== undefined),
  );
  const missingRuns = [...trajectoryRunIds]
    .filter((id) => !sessionsByRunId.has(id))
    .map((id) => ({ id }));
  const olderSessions = missingRuns.length
    ? (await getRunnerSessionsByRunId(missingRuns)).sessionsByRunId
    : undefined;
  function withTrajectory<T extends InboxCard>(card: T): T {
    const runId = inboxDecisionRunId(card);
    if (!runId || !trajectoryRunIds.has(runId)) return card;
    const session = sessionsByRunId.get(runId) ?? olderSessions?.get(runId);
    if (!session) return card;
    // Live telemetry can precede the archive, including on a resumed session.
    const target = resolveSessionTranscriptTarget(session);
    return {
      ...card,
      trajectorySessionId: session.sessionId,
      ...(target.status === 'eligible' && {
        trajectorySnapshotId: target.snapshotId,
      }),
    };
  }

  const dataAsOf = oldestFetchedAt(itemsFetchedAt, activityFetchedAt);

  return (
    <ConsoleWorkspace
      ariaLabel="Inbox workspace"
      variant="fixed"
      warnings={<DataWarnings warnings={warnings} />}
    >
      <DecisionInbox
        sourceObservations={{
          native: { source: snapshotStartedAt },
          github: {
            queue: itemsFetchedAt,
            activity: activityFetchedAt,
            sessions: snapshotStartedAt,
          },
        }}
        yourQueue={decisionCards.map(withTrajectory)}
        replyToWorkItem={replyToWorkItem}
        selectedCard={selectedCard && withTrajectory(selectedCard)}
        selectedItemKey={selectedItemKey}
        mobileDataFreshness={
          <DataFreshness
            fetchedAt={dataAsOf}
            initialLabel={formatRelativeTime(dataAsOf)}
            dataTestId="mobile-data-freshness"
            compact
          />
        }
        mobileScopeLabel={mobileScopeLabel}
        repoScoped={repoFilter !== undefined}
        incomplete={partial.session}
        toolbarStart={
          <RepositorySelector
            repos={watchedRepos}
            selected={repoFilter ? repoKey(repoFilter) : undefined}
            action="/inbox"
          />
        }
        toolbarEnd={
          <>
            <InboxNotificationsWatch />
            <div className="decision-data-freshness">
              <DataFreshness
                fetchedAt={dataAsOf}
                initialLabel={formatRelativeTime(dataAsOf)}
              />
            </div>
          </>
        }
      />
    </ConsoleWorkspace>
  );
}

export default consolePage<PageProps>({
  current: 'inbox',
  title: 'Decision Inbox',
  loadingRows: 6,
  access: 'admin',
  async render({ route }) {
    const watchedRepos = getWatchedRepos();
    const params = await route.searchParams;
    const repoFilter = parseRepoFilterParam(params.repo);
    const repoFilterKey = repoFilter ? repoKey(repoFilter) : undefined;
    const scopeLabel =
      watchedRepos.length <= 1
        ? repoDisplayName(watchedRepos[0])
        : repoFilter
          ? repoDisplayName(repoFilter)
          : `${watchedRepos.length} repos`;
    return {
      subtitle: (
        <>
          Pending decisions and completed reports · {scopeLabel}
          {repoFilter && (
            <>
              {' · '}
              <Anchor href="/inbox" size="sm">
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
        <>
          <LiveDashboard />
          <NavSuspense fallback={<PageLoading rows={6} header={false} />}>
            <InboxBody
              repoFilter={repoFilter}
              selectedItemKey={params.item || undefined}
              mobileScopeLabel={scopeLabel}
              watchedRepos={watchedRepos}
            />
          </NavSuspense>
        </>
      ),
    };
  },
});
