import { PIPELINES } from '@agent-lcars/work';
import { Anchor, Group, Text } from '@mantine/core';
import { cache, Suspense } from 'react';

import { deploySummaries } from '@/lib/deploy-status';
import {
  getWatchedRepos,
  parseRepoFilterParam,
  repoKey,
} from '@/lib/github-client';
import { resolvePrincipal, workGrants } from '@/lib/work-grants';

import { consolePage } from '../console-page';
import { ToolbarSelect } from '../console-toolbar';
import { ConsoleWorkspace } from '../console-workspace';
import { FilterToolbar } from '../filter-toolbar';
import { LiveDashboard } from '../live-dashboard';
import { NavSuspense } from '../nav-suspense';
import { PageLoading } from '../page-loading';
import { QuickTaskButton } from '../quick-task-button';
import { listItems } from './actions';
import { ItemPaths } from './item-paths';
import { WorkHome } from './work-home';
import { WorkList } from './work-list';
import {
  firstParamValues,
  narrowsWorkView,
  parseWorkListQuery,
  parseWorkViewFilters,
  WORK_PAGE_LIMIT,
  WORK_WINDOWS,
  workListHref,
  type WorkListParams,
  workViewMatcher,
} from './work-list-query';
import { scanWorkPages } from './work-list-scan';
import { queueName } from './work-queue';
import { WorkReadWarnings } from './work-read-warnings';
import {
  ClaimedIdleWorkSection,
  StoppedWorkSection,
  type WorkSectionParams,
} from './work-sections';
import { WorkSubnav } from './work-subnav';

/**
 * Unlike most console destinations, this page is not admin-gated - its
 * `consolePage` access rule only checks that a session exists. `listItems`
 * itself still requires the `work.operator` grant (see `work-router.ts`'s
 * `operator` middleware); a signed-in user without one gets a 401 tuple
 * back, rendered here as a plain "no grant" message instead of the table.
 */
type ListResult = Awaited<ReturnType<typeof listItems>>;
type ListError = NonNullable<ListResult[0]>;
type ListedWork = NonNullable<ListResult[1]>['items'][number];

/** A watched repository named by `?repo=`, as the rail's scope. */
function workRepoScope(repo: string | undefined): string | undefined {
  const watched = parseRepoFilterParam(repo);
  return watched ? repoKey(watched) : undefined;
}

/** One Work API read per request and view, shared by the body and the
 * warnings band. Invalid filters or cursor read nothing. */
const readWorkView = cache(async (key: string) => {
  const query = JSON.parse(key) as WorkListParams;
  let input, filters;
  try {
    input = parseWorkListQuery(query);
    filters = parseWorkViewFilters(query);
  } catch {
    return { invalid: true as const };
  }
  const filtered = Boolean(
    input.state || input.repo || input.principal || narrowsWorkView(filters),
  );
  const view = workViewMatcher(filters, Date.now());
  const scan = await scanWorkPages<ListedWork, ListError>({
    list: async (cursor) => {
      const [error, page] = await listItems({ ...input, cursor });
      return error ? { error } : { page };
    },
    cursor: input.cursor,
    matches: (item) => view.matches(item),
    // Hiding internal work can empty a store page like any other filter.
    scan: filtered || filters.activity === undefined,
  });
  return { input, filtered, scan, hiddenInternal: view.hiddenInternal };
});

async function WorkBody({
  query,
  isAdmin,
}: {
  query: WorkListParams;
  isAdmin: boolean;
}) {
  const view = await readWorkView(JSON.stringify(query));
  if ('invalid' in view) {
    return (
      <Text role="alert">
        Invalid Work filters or cursor.{' '}
        <Anchor href="/work?view=items">Reset filters</Anchor>
      </Text>
    );
  }
  const { input, filtered, scan, hiddenInternal } = view;
  if ('error' in scan) {
    const err = scan.error;
    return (
      <div className="console-workspace__empty">
        <Text c="dimmed" size="sm">
          {err.code === 'UNAUTHORIZED'
            ? 'Your GitHub login has no work grant.'
            : `Could not load work items: ${err.message}`}
        </Text>
      </div>
    );
  }
  const summaries = isAdmin ? await deploySummaries(scan.items) : undefined;
  const examined =
    scan.pages === 1
      ? `up to ${WORK_PAGE_LIMIT} native tasks`
      : `${scan.pages} pages of up to ${WORK_PAGE_LIMIT} native tasks`;
  return (
    <>
      <div className="console-workspace__section console-workspace__list">
        {scan.items.length === 0 ? (
          <Text c="dimmed" size="sm">
            {scan.nextCursor
              ? 'No matching work items yet.'
              : 'No matching work items.'}
          </Text>
        ) : (
          <WorkList
            items={scan.items.map((item) => ({
              ...item,
              deploySummary: summaries?.get(item.id),
            }))}
          />
        )}
        {scan.stoppedOn && (
          <Text size="xs" c="red" role="alert">
            Stopped reading older work: {scan.stoppedOn.message}
          </Text>
        )}
        <Text size="xs" c="dimmed" data-testid="work-scan-extent">
          {filtered
            ? `Searched ${examined}${scan.nextCursor ? '; older work continues on the next page.' : ', through the oldest.'}`
            : `Showing ${examined}.`}
        </Text>
        {hiddenInternal > 0 && (
          <Text size="xs" c="dimmed" data-testid="work-internal-hidden">
            {hiddenInternal} internal {hiddenInternal === 1 ? 'item' : 'items'}{' '}
            hidden.{' '}
            <Anchor
              href={workListHref({
                ...query,
                cursor: undefined,
                activity: 'all',
              })}
            >
              Show all work
            </Anchor>
          </Text>
        )}
        <Group mt="sm" wrap="wrap">
          {input.cursor && (
            <Anchor href={workListHref({ ...query, cursor: undefined })}>
              First work page
            </Anchor>
          )}
          {scan.nextCursor && (
            <Anchor href={workListHref({ ...query, cursor: scan.nextCursor })}>
              {filtered ? 'Search older work →' : 'Next work page →'}
            </Anchor>
          )}
        </Group>
      </div>
    </>
  );
}

function WorkViewContent({
  query,
  sections,
  watchedRepos,
  canCreateWork,
  isAdmin,
}: WorkViewProps) {
  return (
    <>
      {/* Stopped and claimed-idle work refresh live. Only admins see them,
          and the stream and its refresh are admin-only. */}
      {isAdmin && <LiveDashboard />}
      <WorkSubnav current="items" repo={workRepoScope(query.repo)} />
      {(canCreateWork || isAdmin) && (
        <ItemPaths
          query={query}
          inbox={isAdmin ? { repo: workRepoScope(query.repo) } : undefined}
          create={
            canCreateWork && (
              <QuickTaskButton
                watchedRepos={watchedRepos}
                initialRepoKey={workRepoScope(query.repo)}
                size="sm"
                primary
              />
            )
          }
        />
      )}
      <ConsoleWorkspace
        ariaLabel="Work items"
        warnings={
          <WorkReadWarnings
            onlyProblems
            key={JSON.stringify(query)}
            read={() =>
              readWorkView(JSON.stringify(query)).then((view) =>
                'invalid' in view ? undefined : view.scan,
              )
            }
          />
        }
        toolbar={
          // An admin without the Work grant still filters stopped and
          // claimed-idle work; only the grant opens a quick task.
          canCreateWork || isAdmin ? (
            <FilterToolbar
              action="/work"
              // A filter change keeps the preview, as the old Bridge did;
              // it restarts stopped work's paging.
              preserve={{ view: 'items', sel: sections.sel }}
              repo={{ value: query.repo, repos: watchedRepos }}
              agent={{ value: query.agent, agents: PIPELINES }}
              filters={{
                active: query.activity ? 1 : 0,
                children: (
                  <ToolbarSelect
                    name="activity"
                    label="Activity"
                    value={query.activity}
                    options={[
                      { value: '', label: 'Hide internal work' },
                      { value: 'events', label: 'Event-driven work' },
                      { value: 'all', label: 'All work' },
                    ]}
                  />
                ),
              }}
              window={{
                value: query.window ?? '',
                options: [
                  ...WORK_WINDOWS.map((window) => ({
                    value: window,
                    label: window,
                  })),
                  { value: '', label: 'all' },
                ],
              }}
              find={{ value: query.q, placeholder: 'title, repo, work id' }}
              // Filters the mockup's toolbar does not draw, kept one click
              // away so the band stays one row.
              more={{
                active: [query.state, query.principal].filter(Boolean).length,
                children: (
                  <>
                    <ToolbarSelect
                      name="state"
                      label="State"
                      value={query.state}
                      options={[
                        '',
                        'running',
                        'done',
                        'parked',
                        'failed',
                        'canceled',
                      ].map((value) => ({
                        value,
                        label: value || 'All states',
                      }))}
                    />
                    <input
                      className="console-toolbar__field principal-filter"
                      name="principal"
                      aria-label="Principal"
                      defaultValue={query.principal ?? ''}
                      maxLength={128}
                      placeholder="All principals"
                    />
                    <Anchor href="/work?view=items" size="sm">
                      Clear filters
                    </Anchor>
                  </>
                ),
              }}
              trailing={
                // The form's default button, so Enter in either text field
                // submits (two text fields block implicit submission without
                // one). Hidden: the mockup's toolbar shows no Apply step.
                <button
                  type="submit"
                  className="console-toolbar__implicit-submit"
                  tabIndex={-1}
                  aria-hidden="true"
                >
                  Apply
                </button>
              }
            />
          ) : undefined
        }
      >
        <NavSuspense
          key={JSON.stringify(query)}
          fallback={<PageLoading rows={4} header={false} />}
        >
          <WorkBody query={query} isAdmin={isAdmin} />
        </NavSuspense>
        {/* Stopped and claimed-idle work, after the list so their streamed
            arrival never shifts it. Each gates its own access. */}
        <Suspense fallback={null}>
          <StoppedWorkSection query={query} sections={sections} />
        </Suspense>
        <Suspense key={JSON.stringify(query)} fallback={null}>
          <ClaimedIdleWorkSection query={query} />
        </Suspense>
      </ConsoleWorkspace>
    </>
  );
}

interface WorkViewProps {
  query: WorkListParams;
  sections: WorkSectionParams;
  watchedRepos: ReturnType<typeof getWatchedRepos>;
  canCreateWork: boolean;
  isAdmin: boolean;
}

type WorkPageParams = WorkListParams &
  WorkSectionParams & { view?: string; focus?: string; queue?: string };
/** As Next delivers them: a repeated parameter arrives as an array. */
type RawWorkPageParams = Record<string, string | string[] | undefined>;

export default consolePage<{ searchParams: Promise<RawWorkPageParams> }>({
  current: 'work',
  title: 'Work',
  loadingRows: 4,
  access: 'signed-in',
  async render({ route, session }) {
    // The sections' own state stays out of the Work list's query, so paging
    // stopped work or previewing a row does not re-read the list.
    // Every reader below takes one string per filter: normalize once.
    const { stoppedCursor, sel, view, focus, queue, ...query }: WorkPageParams =
      firstParamValues(await route.searchParams);
    const repo = workRepoScope(query.repo);
    const isAdmin = session.user?.isAdmin === true;
    const canCreateWork =
      session.user?.login !== undefined &&
      resolvePrincipal(
        `github:${session.user.login}`,
        workGrants(),
      )?.scopes.includes('work.operator') === true;
    const watchedRepos = getWatchedRepos();
    // Keep existing filtered links, including stopped-work previews, on Items.
    const home =
      view !== 'items' &&
      !stoppedCursor &&
      !sel &&
      Object.keys(query).every((key) => key === 'repo') &&
      (!query.repo || repo !== undefined);
    return {
      compact: home,
      subtitle: home
        ? 'Start or continue work'
        : 'Search and filter work items',
      scope: { repoFilter: repo },
      utilities: { includeQuickTask: false },
      body: home ? (
        <WorkHome
          operatorLogin={canCreateWork ? session.user?.login : undefined}
          repo={repo}
          focus={focus}
          queue={queueName(queue)}
          watchedRepos={watchedRepos}
          isAdmin={isAdmin}
          canCreateWork={canCreateWork}
        />
      ) : (
        <WorkViewContent
          query={query}
          sections={{ stoppedCursor, sel }}
          watchedRepos={watchedRepos}
          isAdmin={isAdmin}
          canCreateWork={canCreateWork}
        />
      ),
    };
  },
});
