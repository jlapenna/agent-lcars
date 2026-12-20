import { logger } from '@agent-lcars/logging';

import { auth } from '@/auth';
import type { ActionItem } from '@/lib/action-items';
import { LIVE_RUNS_UNAVAILABLE } from '@/lib/agent-activity';
import { readAuthoritativeTaskStates } from '@/lib/authoritative-task-state';
import { deriveClaimedIdle } from '@/lib/claimed-idle';
import { getCliSessions } from '@/lib/cli-sessions';
import {
  getCachedAgentActivity,
  getCachedQueueItems,
  oldestFetchedAt,
} from '@/lib/dashboard-data';
import { parseRepoFilterParam } from '@/lib/github-client';
import { filterSessionsForRepo } from '@/lib/session-repo-filter';
import { repoItemKey, repoKey } from '@/lib/watched-repo';

import { isActiveCliSession } from '../agent-activity-panel';
import { BridgeDetail } from '../bridge-detail';
import { resolveBridgeDetail } from '../bridge-rows';
import { parkedWorkKey } from '../bridge-selection';
import { DataFreshness } from '../data-freshness';
import { formatRelativeTime } from '../format';
import { ParkedWorkPanel } from '../parked-work-panel';
import {
  matchesClaimedAgent,
  matchesFind,
  parseRunViewFilters,
  runWindowStart,
} from '../run-view-filters';
import {
  matchesStoppedWork,
  STOPPED_WORK_PANEL_ERROR,
  workSectionsHref,
} from '../stopped-work-query';
import { cancelItem, redispatchItem } from './actions';
import { ClaimedIdleSection } from './claimed-idle-section';
import { context as workContext } from './context';
import { readStoppedWork } from './stopped-work';
import type { WorkListParams } from './work-list-query';

/** The stopped state a Work `state` filter narrows the Stopped work section
 * to: none (empty), `parked` or `failed`; any other state excludes it. */
export function stoppedStateFilter(
  state: string | undefined,
): 'parked' | 'failed' | 'excluded' | undefined {
  const value = state?.trim();
  if (!value) return undefined;
  return value === 'parked' || value === 'failed' ? value : 'excluded';
}

/** Work's event-activity and principal filters narrow the list to work
 * these sections cannot be matched against (event origin, the requesting
 * principal), so either filter hides both sections rather than listing
 * unrelated rows under a narrowed list. */
export function hiddenByWorkListFilters(query: WorkListParams): boolean {
  return Boolean(query.activity?.trim() || query.principal?.trim());
}

export const CLAIMED_IDLE_UNAVAILABLE =
  'Claimed, idle work unavailable (its reads failed).';

/** The reads that decide which claims are idle. */
async function readClaimedIdleInputs() {
  const [
    {
      data: { items },
      fetchedAt: itemsFetchedAt,
    },
    { data: activity, fetchedAt: activityFetchedAt },
    { sessions: cliSessions, warnings: cliSessionWarnings },
  ] = await Promise.all([
    getCachedQueueItems(),
    getCachedAgentActivity(),
    getCliSessions(),
  ]);
  // Every open item, before the repository filter, because `hasTaskRecord`
  // must see any anchor the fleet might have claimed.
  const authoritative = await readAuthoritativeTaskStates(
    items.map((item) => ({ repository: item.repo, issueNumber: item.number })),
  );
  return {
    items,
    itemsFetchedAt,
    activity,
    activityFetchedAt,
    cliSessions,
    cliSessionWarnings,
    authoritative,
  };
}

/** Claimed, idle work is open and unfinished: it shows under no state
 * filter or `running`, and under no other state. */
export function claimedIdleMatchesState(state: string | undefined): boolean {
  const value = state?.trim();
  return !value || value === 'running';
}

/** The Work toolbar's window (`?window=`, 1h/24h/7d) as the oldest update a
 * section row may have; undefined for all. Both sections apply it to the
 * row's `updatedAt`, as the Work list does. */
function workWindowStart(
  window: string | undefined,
  now: number,
): number | undefined {
  return runWindowStart(parseRunViewFilters({ window }).window, now);
}

/** When a section's data was read, as the retired Agents page showed it. */
function SectionFreshness({
  fetchedAt,
  testId,
}: {
  fetchedAt: string;
  testId: string;
}) {
  return (
    <DataFreshness
      fetchedAt={fetchedAt}
      initialLabel={formatRelativeTime(fetchedAt)}
      dataTestId={testId}
    />
  );
}

/** `/work`'s own section state beside the Work list's query: the stopped-work
 * page and the previewed stopped row. */
export interface WorkSectionParams {
  stoppedCursor?: string;
  sel?: string;
}

/**
 * Work's "Stopped work" section (docs/console-information-architecture.md,
 * "One home per list"): parked or failed work across every anchor, newest
 * stop first, with cancel and redispatch, cursor paging and a `?sel=`
 * preview of the item page.
 *
 * Shown only to a principal who could see it on Bridge before it moved
 * here: a console admin who also holds the `work.operator` grant. `/work`
 * itself admits any signed-in Work user, so both are checked here, before
 * anything is read.
 */
export async function StoppedWorkSection({
  query,
  sections,
}: {
  query: WorkListParams;
  sections: WorkSectionParams;
}) {
  // A Work state filter naming another state excludes stopped work; parked
  // or failed narrows the section to that state.
  if (hiddenByWorkListFilters(query)) return null;
  const stoppedState = stoppedStateFilter(query.state);
  if (stoppedState === 'excluded') return null;
  const session = await auth();
  if (!session?.user?.isAdmin) return null;

  let work: Awaited<ReturnType<typeof workContext>>;
  try {
    work = await workContext();
  } catch (error) {
    logger.error('agent-lcars: stopped work unavailable:', error);
    return (
      <ParkedWorkPanel
        items={[]}
        hasMoreTasks={false}
        error={STOPPED_WORK_PANEL_ERROR}
        firstPageHref={workSectionsHref(query)}
        cancel={cancelItem}
        redispatch={redispatchItem}
        selectHrefFor={() => workSectionsHref(query)}
      />
    );
  }
  if (!work.principal?.scopes.has('work.operator')) return null;

  const { stoppedCursor, sel } = sections;
  // Only a watched repository scopes the section, as on the old Bridge and
  // in the claimed-idle section below.
  const repoFilter = parseRepoFilterParam(query.repo);
  const page = await readStoppedWork(work, {
    repo: repoFilter ? repoKey(repoFilter) : undefined,
    rawCursor: stoppedCursor,
  });
  const now = Date.now();
  const readAt = new Date(now).toISOString();
  const view = { agent: query.agent?.trim(), q: query.q?.trim() };
  const windowStart = workWindowStart(query.window, now);
  const items = page.items.filter(
    (item) =>
      (stoppedState === undefined || item.state === stoppedState) &&
      (windowStart === undefined ||
        Date.parse(item.updatedAt) >= windowStart) &&
      matchesStoppedWork(item, view),
  );
  const detail = resolveBridgeDetail({
    selectedKey: sel,
    liveRuns: [],
    cliSessions: [],
    waitingOnDeploy: [],
    parkedWork: items,
  });

  return (
    <div className="console-workspace__section" data-testid="work-stopped">
      {(items.length > 0 ||
        page.hasMoreTasks ||
        stoppedCursor ||
        page.panelError) && (
        <SectionFreshness fetchedAt={readAt} testId="work-stopped-freshness" />
      )}
      {detail.kind !== 'none' && (
        <BridgeDetail
          detail={detail}
          backHref={workSectionsHref(query, { stoppedCursor })}
          backLabel="Stopped work"
          cancel={cancelItem}
          redispatch={redispatchItem}
        />
      )}
      <ParkedWorkPanel
        items={items}
        hasMoreTasks={page.hasMoreTasks}
        error={page.panelError}
        nextPageHref={
          page.nextCursor
            ? workSectionsHref(query, { stoppedCursor: page.nextCursor })
            : undefined
        }
        firstPageHref={
          stoppedCursor || page.panelError ? workSectionsHref(query) : undefined
        }
        cancel={cancelItem}
        redispatch={redispatchItem}
        selectHrefFor={(item) =>
          workSectionsHref(query, { stoppedCursor, sel: parkedWorkKey(item) })
        }
      />
    </div>
  );
}

/**
 * Work's "Claimed, idle" section: open items the fleet has claimed with no
 * live run or session working them. Admin only, as on the retired Agents
 * page; nothing is read for anyone else. Filtered by the Work toolbar's
 * repository, agent and find.
 */
export async function ClaimedIdleWorkSection({
  query,
}: {
  query: WorkListParams;
}) {
  // Claimed, idle work is open and unfinished: a state filter naming a
  // finished or stopped state excludes it.
  if (hiddenByWorkListFilters(query)) return null;
  if (!claimedIdleMatchesState(query.state)) return null;
  const session = await auth();
  if (!session?.user?.isAdmin) return null;

  let reads: Awaited<ReturnType<typeof readClaimedIdleInputs>>;
  try {
    reads = await readClaimedIdleInputs();
  } catch (error) {
    // A failed read keeps the section with its warning, as stopped work
    // does, rather than taking down /work.
    logger.error('agent-lcars: claimed-idle work unavailable:', error);
    return (
      <div
        className="console-workspace__section"
        data-testid="work-claimed-idle"
      >
        <ClaimedIdleSection items={[]} warnings={[CLAIMED_IDLE_UNAVAILABLE]} />
      </div>
    );
  }
  const {
    items,
    itemsFetchedAt,
    activity,
    activityFetchedAt,
    cliSessions,
    cliSessionWarnings,
    authoritative,
  } = reads;

  // Join only the exact GitHub identity; title equality cannot establish it.
  const liveRunKeys = new Set(
    activity.liveRuns
      .filter((run) => !run.workId && run.issueNumber !== undefined)
      .map((run) => repoItemKey(run.repo, run.issueNumber as number)),
  );
  const hasLiveRun = (item: ActionItem) =>
    liveRunKeys.has(repoItemKey(item.repo, item.number));
  const claimedIdle = deriveClaimedIdle(
    items,
    hasLiveRun,
    cliSessions.filter(isActiveCliSession),
    (item) => authoritative.states.has(repoItemKey(item.repo, item.number)),
  );

  const repoFilter = parseRepoFilterParam(query.repo);
  const filters = parseRunViewFilters({ agent: query.agent, q: query.q });
  const windowStart = workWindowStart(query.window, Date.now());
  const shown = claimedIdle.filter(
    (item) =>
      (!repoFilter || repoKey(item.repo) === repoKey(repoFilter)) &&
      (windowStart === undefined ||
        Date.parse(item.updatedAt) >= windowStart) &&
      matchesClaimedAgent(
        item,
        authoritative.states.get(repoItemKey(item.repo, item.number))?.spec
          .pipeline,
        filters.agent,
      ) &&
      matchesFind(
        [item.title, `${repoKey(item.repo)}#${item.number}`],
        filters.q,
      ),
  );
  // The reads that decide "idle": without them a busy item can look idle,
  // so the section says so, as the retired Agents page did.
  const warnings = Array.from(
    new Set([
      ...activity.warnings.filter(
        (warning) => warning === LIVE_RUNS_UNAVAILABLE,
      ),
      ...cliSessionWarnings,
      ...authoritative.warnings,
    ]),
  );
  if (shown.length === 0 && warnings.length === 0) return null;
  const dataAsOf = oldestFetchedAt(itemsFetchedAt, activityFetchedAt);

  return (
    <div className="console-workspace__section" data-testid="work-claimed-idle">
      <SectionFreshness
        fetchedAt={dataAsOf}
        testId="work-claimed-idle-freshness"
      />
      <ClaimedIdleSection
        items={shown}
        cliSessions={filterSessionsForRepo(cliSessions, repoFilter)}
        authoritativeStates={authoritative.states}
        unavailableTaskKeys={authoritative.unavailableTaskKeys}
        warnings={warnings}
      />
    </div>
  );
}
