import type { RunListCursor } from '@agent-lcars/orchestrator';
import {
  CLI_SESSION_RETENTION_DAYS,
  ISSUE_AGENT_SESSION_RETENTION_DAYS,
  SESSION_AGENTS,
} from '@agent-lcars/telemetry';
import { Anchor, Card, Group, Title } from '@mantine/core';
import { redirect } from 'next/navigation';
import { cache, Suspense } from 'react';

import { assertAdmin } from '@/lib/auth-guards';

import { auth } from '../../auth';
import {
  getWatchedRepos,
  repoDisplayName,
  repoKey,
} from '../../lib/github-client';
import {
  archiveDaysParam,
  DEFAULT_ARCHIVE_DAYS,
  describeArchiveFilters,
  describeArchiveWindow,
  getSessionArchive,
  parseSessionArchiveQuery,
  type SessionArchiveQuery,
} from '../../lib/session-archive';
import { groupSessionsByIssue } from '../../lib/session-issue-groups';
import { windowOptions } from '../archive-window-options';
import { parseBridgeSelection } from '../bridge-selection';
import { ConsoleCommandUtilities } from '../console-command-utilities';
import { DataWarnings } from '../console-header';
import {
  ConsoleToolbar,
  ToolbarApply,
  ToolbarSearch,
  ToolbarSelect,
  ToolbarWindow,
} from '../console-toolbar';
import { LiveDashboard } from '../live-dashboard';
import { NavSuspense } from '../nav-suspense';
import { NavPageLoading, PageLoading } from '../page-loading';
import { parseRunViewFilters, type RunWindow } from '../run-view-filters';
import { withConsolePageShell } from '../with-console-page-shell';
import { windowFlatRows, windowIssueGroups } from './archive-window';
import { FinishedRunsSection } from './finished-runs-section';
import { IssueGroupedSessions } from './issue-grouped-sessions';
import { encodeOutcomeCursor, parseOutcomeCursor } from './outcome-cursor';
import { SessionTable } from './session-table';
import {
  matchesSessionView,
  parseViewFilters,
  type SessionsViewFilters,
  setViewFilterParams,
} from './session-view-filters';
import { SessionsWorkspace } from './sessions-workspace';
import { ViewToggle } from './view-toggle';

type SessionsView = 'flat' | 'by-issue';

function parseView(searchParams: { view?: string }): SessionsView {
  return searchParams.view === 'flat' ? 'flat' : 'by-issue';
}

/** Serializes the archive query back into a query string, preserving the
 * data params while toggling `view` and/or dropping the `repo` filter (the
 * "show all repos" link) - kept next to parseView rather than in
 * session-archive.ts, since `view` and the presence of `repo` in the link
 * itself are purely display choices that never reach getSessionArchive's
 * Firestore query in this form (unlike days/source/issue/repo on `query`
 * itself). `path` is '' for a same-page link and '/costs' for the cost
 * ledger, which reads the same three data params (but not `repo` - see
 * getSessionArchive). */
function displayHref(
  query: SessionArchiveQuery,
  {
    view,
    path = '',
    filters,
    showAll = false,
    outcomes,
    sel,
    window,
  }: {
    view: SessionsView;
    path?: string;
    filters?: SessionsViewFilters;
    showAll?: boolean;
    /** The finished-run history page (newest when absent). */
    outcomes?: RunListCursor;
    /** The previewed finished run. */
    sel?: string;
    /** The finished runs' own window (all when absent). */
    window?: RunWindow;
  },
): string {
  const params = new URLSearchParams();
  if (query.days !== DEFAULT_ARCHIVE_DAYS) {
    params.set('days', archiveDaysParam(query.days));
  }
  if (query.source) params.set('source', query.source);
  if (query.issueNumber !== undefined) {
    params.set('issue', String(query.issueNumber));
  }
  if (query.repo) params.set('repo', repoKey(query.repo));
  if (query.agent) params.set('agent', query.agent);
  if (path !== '/costs' && view === 'flat') params.set('view', 'flat');
  if (filters) setViewFilterParams(params, filters);
  if (showAll && path === '') params.set('show', 'all');
  if (outcomes && path === '') {
    params.set('outcomes', encodeOutcomeCursor(outcomes));
  }
  if (window && path === '') params.set('window', window);
  if (sel && path === '') params.set('sel', sel);
  const qs = params.toString();
  return qs ? `${path}?${qs}` : path || '?';
}

// Request-scoped memoization (React's `cache`, not a `cacheLife`d Next.js
// cache - getSessionArchive stays uncached so the archive is always
// current, see dashboard-data.ts's `oldestFetchedAt` doc comment) so
// `SessionCount` and `SessionsBody` below, each awaited from its own
// Suspense boundary, share the one Firestore read instead of paying it
// twice per page load.
const getArchive = cache(getSessionArchive);

interface PageProps {
  searchParams: Promise<{
    days?: string;
    source?: string;
    issue?: string;
    repo?: string;
    view?: string;
    tab?: string;
    agent?: string;
    q?: string;
    show?: string;
    outcomes?: string;
    sel?: string;
    window?: string;
  }>;
}

/** The subtitle's row count, split out so it can stream in on its own,
 * narrower Suspense boundary while the rest of the header (title, window
 * description, nav) renders eagerly - see `SessionsPageShell` (#160). */
async function SessionCount({ query }: { query: SessionArchiveQuery }) {
  const { rows } = await getArchive(query);
  return (
    <>
      {rows.length} session{rows.length === 1 ? '' : 's'}
    </>
  );
}

async function SessionsBody({
  query,
  view,
  filters,
  showAll,
  watchedRepos,
  outcomesCursor,
  selectedKey,
  runWindow,
}: {
  query: SessionArchiveQuery;
  view: SessionsView;
  filters: SessionsViewFilters;
  showAll: boolean;
  watchedRepos: ReturnType<typeof getWatchedRepos>;
  outcomesCursor?: RunListCursor;
  selectedKey?: string;
  runWindow?: RunWindow;
}) {
  const { rows: allRows, warnings } = await getArchive(query);
  const rows = allRows.filter((row) => matchesSessionView(row, filters));
  const flat = view === 'flat' ? windowFlatRows(rows, showAll) : undefined;
  const grouped =
    view === 'by-issue'
      ? windowIssueGroups(groupSessionsByIssue(rows), showAll)
      : undefined;
  const hiddenSessions = (flat ?? grouped)?.hiddenSessions ?? 0;

  return (
    <SessionsWorkspace
      warnings={<DataWarnings warnings={warnings} />}
      toolbar={
        <ConsoleToolbar
          action="/sessions"
          folded={
            [query.repo, query.agent, query.source].filter(Boolean).length
          }
          preserve={{
            view: view === 'flat' ? 'flat' : undefined,
            issue:
              query.issueNumber === undefined
                ? undefined
                : String(query.issueNumber),
            // The finished runs' window and preview survive a filter change,
            // as they did on the retired Agents toolbar.
            window: runWindow,
            sel: selectedKey,
          }}
        >
          <ToolbarSelect
            name="repo"
            label="Repository"
            value={query.repo ? repoKey(query.repo) : ''}
            options={[
              { value: '', label: `All repositories (${watchedRepos.length})` },
              ...watchedRepos.map((repo) => ({
                value: repoKey(repo),
                label: repoKey(repo),
              })),
            ]}
          />
          <ToolbarSelect
            name="agent"
            label="Agent"
            value={query.agent ?? ''}
            options={[
              { value: '', label: 'All agents' },
              ...SESSION_AGENTS.map((agent) => ({
                value: agent,
                label: agent,
              })),
            ]}
          />
          <ToolbarWindow
            name="days"
            label="Window"
            value={archiveDaysParam(query.days)}
            options={windowOptions(query.days)}
          />
          <ToolbarSearch
            name="q"
            label="Search"
            placeholder="issue, PR, session id"
            value={filters.q}
          />
          {/* A filter the mockup's toolbar does not draw, kept one click
              away so the band stays one row. */}
          <details className="console-toolbar__more">
            <summary className="console-toolbar__field">
              More filters{query.source ? ' · 1' : ''}
            </summary>
            <div className="console-toolbar__more-panel">
              <ToolbarSelect
                name="source"
                label="Source"
                value={query.source ?? ''}
                options={[
                  { value: '', label: 'All sources' },
                  { value: 'cli', label: 'CLI' },
                  { value: 'issue-agent', label: 'Dispatched agent' },
                ]}
              />
            </div>
          </details>
          {/* Controls apply on change; Apply is for browsers without JavaScript (<noscript>). */}
          <ToolbarApply label="Apply" />
        </ConsoleToolbar>
      }
    >
      <Card withBorder className="lcars-panel sessions-panel">
        <Group
          gap={10}
          align="baseline"
          wrap="nowrap"
          className="sessions-panel__head"
        >
          {/* The mockup's "Sessions · today": the toolbar's window label. */}
          <Title order={2}>
            Sessions ·{' '}
            {windowOptions(query.days).find(
              (option) => option.value === archiveDaysParam(query.days),
            )?.label ?? `${query.days}d`}
          </Title>
          <span className="sessions-panel__count">{rows.length}</span>
          <span className="sessions-panel__meta">
            {[
              view === 'by-issue' ? 'grouped by issue' : 'flat',
              ...describeArchiveFilters(query),
              `retained ${ISSUE_AGENT_SESSION_RETENTION_DAYS} days · CLI ${CLI_SESSION_RETENTION_DAYS}`,
            ].join(' · ')}
          </span>
          {/* The panel's own layout control, beside the meta it names. */}
          <ViewToggle
            view={view}
            flatHref={displayHref(query, { view: 'flat', filters })}
            byIssueHref={displayHref(query, { view: 'by-issue', filters })}
          />
        </Group>
        <div data-testid="sessions-archive-content">
          {grouped ? (
            <IssueGroupedSessions
              groups={grouped.shown}
              find={filters.q}
              rowLimit={grouped.rowLimit}
            />
          ) : (
            <SessionTable rows={flat?.shown ?? []} find={filters.q} />
          )}
          {hiddenSessions > 0 && (
            <Anchor
              href={displayHref(query, { view, filters, showAll: true })}
              size="sm"
              className="sessions-show-all"
              data-testid="sessions-show-all"
            >
              Show all {rows.length} sessions ({hiddenSessions} more)
            </Anchor>
          )}
        </div>
      </Card>
      {/* After the archive, so its streamed arrival never shifts it. */}
      <Suspense fallback={null}>
        <FinishedRunsSection
          query={query}
          q={filters.q}
          window={runWindow}
          outcomesCursor={outcomesCursor}
          selectedKey={selectedKey}
          href={(state) =>
            displayHref(query, { view, filters, showAll, ...state })
          }
        />
      </Suspense>
    </SessionsWorkspace>
  );
}

/** The flat/by-issue toggle, in the Sessions panel's header. The cost
 * ledger has no equivalent view, and since #192 it isn't on this page at
 * all - it's the top-level /costs destination. */

/**
 * The session archive: every CLI and issue-agent session (not just the last
 * 24h the dashboard shows), searchable by four plain query params
 * (`days`/`source`/`issue`/`repo`) - the first three are the same the /costs
 * page reads, so the two describe one window two ways; `repo` is
 * sessions-only (see getSessionArchive) - deliberately no filter chrome
 * beyond that (#2694/#3019's "no speculative widgets" rule still applies
 * here, even though this route can otherwise be denser than the dashboard).
 * `repo` matches the Bridge's `?repo=owner/name` convention
 * (parseRepoFilterParam) and gets the same "show all repos" escape hatch
 * those pages show once it narrows the view. Query params are parsed
 * defensively by parseSessionArchiveQuery; there's no form to validate
 * against, a maintainer edits the URL bar directly.
 *
 * Unlike the Bridge, the subtitle can't render eagerly in
 * full - it includes the fetched row count. Only that count sits behind its
 * own inline Suspense (`SessionCount`, falling back to an ellipsis); the
 * title, window description, and nav render as soon as `auth()` +
 * `searchParams` resolve, same as the Bridge (see #160).
 */
interface SessionsViewProps {
  query: SessionArchiveQuery;
  view: SessionsView;
  filters: SessionsViewFilters;
  /** `?show=all`: render the whole window instead of its newest sessions. */
  showAll: boolean;
  watchedRepos: ReturnType<typeof getWatchedRepos>;
  /** `?outcomes=`: a page of the finished-run history. */
  outcomesCursor?: RunListCursor;
  /** `?sel=`: the previewed finished run. */
  selectedKey?: string;
  /** `?window=`: the finished runs' window. */
  runWindow?: RunWindow;
  mobileNavigationHrefs: { sessions: string; costs: string };
}

function SessionsViewContent({
  query,
  view,
  filters,
  showAll,
  watchedRepos,
  outcomesCursor,
  selectedKey,
  runWindow,
}: SessionsViewProps) {
  return (
    <>
      {/* Finished runs move as runs finish; the archive refreshes with them. */}
      <LiveDashboard />
      <NavSuspense fallback={<PageLoading rows={6} header={false} />}>
        <SessionsBody
          query={query}
          view={view}
          filters={filters}
          showAll={showAll}
          watchedRepos={watchedRepos}
          outcomesCursor={outcomesCursor}
          selectedKey={selectedKey}
          runWindow={runWindow}
        />
      </NavSuspense>
    </>
  );
}

const SessionsPageView = withConsolePageShell(
  SessionsViewContent,
  ({ query, view, watchedRepos, mobileNavigationHrefs }) => ({
    className: 'sessions-page-shell',
    current: 'sessions',
    archiveQuery: query,
    title: 'Session Archive',
    subtitle: (
      <>
        Durable session records ·{' '}
        {query.repo && `${repoDisplayName(query.repo)} — `}
        {describeArchiveWindow(query)} ·{' '}
        <Suspense fallback="…">
          <SessionCount query={query} />
        </Suspense>
        {query.repo && (
          <>
            {' · '}
            <Anchor
              href={displayHref({ ...query, repo: undefined }, { view })}
              size="sm"
            >
              show all repos
            </Anchor>
          </>
        )}
      </>
    ),
    utilities: (
      <>
        <div className="sessions-utilities sessions-utilities--desktop console-utilities--desktop">
          <ConsoleCommandUtilities
            watchedRepos={watchedRepos}
            initialRepoKey={query.repo ? repoKey(query.repo) : undefined}
          />
        </div>
        <div className="sessions-utilities sessions-utilities--mobile console-utilities--mobile">
          <ConsoleCommandUtilities
            watchedRepos={watchedRepos}
            initialRepoKey={query.repo ? repoKey(query.repo) : undefined}
            includeNavigation
            navigationHrefs={mobileNavigationHrefs}
          />
        </div>
      </>
    ),
  }),
);

async function SessionsPageShell({ searchParams }: PageProps) {
  const session = await auth();
  assertAdmin(session, '/login');

  const rawParams = await searchParams;
  const query = parseSessionArchiveQuery(rawParams);
  const view = parseView(rawParams);
  const watchedRepos = getWatchedRepos();
  const sharedArchiveQuery = { ...query, repo: undefined };
  const mobileNavigationHrefs = {
    // Sessions keeps the repository scope; the cost ledger is fleet-wide.
    sessions: displayHref(query, {
      view: 'by-issue',
      path: '/sessions',
    }),
    costs: displayHref(sharedArchiveQuery, {
      view: 'flat',
      path: '/costs',
    }),
  };

  // The cost ledger lived here behind `?tab=costs` until #192 moved it to
  // its own destination. Send those links (bookmarks, and anything already
  // pasted into an issue thread) to the page that now owns them rather than
  // silently dropping them onto the session list.
  if (rawParams.tab === 'costs') {
    redirect(displayHref(query, { view, path: '/costs' }));
  }

  return (
    <SessionsPageView
      query={query}
      view={view}
      filters={parseViewFilters(rawParams)}
      showAll={rawParams.show === 'all'}
      watchedRepos={watchedRepos}
      outcomesCursor={parseOutcomeCursor(rawParams.outcomes)}
      selectedKey={parseBridgeSelection(rawParams.sel)}
      runWindow={parseRunViewFilters({ window: rawParams.window }).window}
      mobileNavigationHrefs={mobileNavigationHrefs}
    />
  );
}

// `cacheComponents` requires uncached data access to sit inside a Suspense
// boundary, so `SessionsPageShell` (auth() + searchParams, both fast)
// streams in behind a 6-row placeholder rather than blocking on those; its
// own nested Suspense boundaries (around the row count and around the body)
// cover the Firestore read separately, so the header never waits on it (see
// #160).
export default function SessionsPage({ searchParams }: PageProps) {
  return (
    <NavSuspense
      fallback={
        <NavPageLoading
          current="sessions"
          title="Session Archive"
          className="sessions-page-shell"
          rows={6}
        />
      }
    >
      <SessionsPageShell searchParams={searchParams} />
    </NavSuspense>
  );
}
