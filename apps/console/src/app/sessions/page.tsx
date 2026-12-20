import type { RunListCursor } from '@agent-lcars/orchestrator';
import {
  CLI_SESSION_RETENTION_DAYS,
  ISSUE_AGENT_SESSION_RETENTION_DAYS,
  SESSION_AGENTS,
} from '@agent-lcars/telemetry';
import { Anchor, Card, Group, Title } from '@mantine/core';
import { redirect } from 'next/navigation';
import { cache, Suspense } from 'react';

import {
  getWatchedRepos,
  repoDisplayName,
  repoKey,
} from '../../lib/github-client';
import {
  archiveDaysParam,
  describeArchiveFilters,
  describeArchiveWindow,
  getSessionArchive,
  parseSessionArchiveQuery,
  type SessionArchiveQuery,
} from '../../lib/session-archive';
import { groupSessionsByIssue } from '../../lib/session-issue-groups';
import { windowOptions } from '../archive-window-options';
import { parseBridgeSelection } from '../bridge-selection';
import { DataWarnings } from '../console-header';
import { consolePage } from '../console-page';
import { ConsoleWorkspace } from '../console-workspace';
import { FilterToolbar } from '../filter-toolbar';
import { LiveDashboard } from '../live-dashboard';
import { NavSuspense } from '../nav-suspense';
import { PageLoading } from '../page-loading';
import { parseRunViewFilters, type RunWindow } from '../run-view-filters';
import { windowFlatRows, windowIssueGroups } from './archive-window';
import { displayHref, type SessionsView } from './display-href';
import { FinishedRunsSection } from './finished-runs-section';
import { IssueGroupedSessions } from './issue-grouped-sessions';
import { parseOutcomeCursor } from './outcome-cursor';
import { SessionSourceSelect } from './session-source-select';
import { SessionTable } from './session-table';
import {
  matchesSessionView,
  parseViewFilters,
  type SessionsViewFilters,
} from './session-view-filters';
import { ViewToggle } from './view-toggle';

function parseView(searchParams: { view?: string }): SessionsView {
  return searchParams.view === 'flat' ? 'flat' : 'by-issue';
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
 * description, nav) renders eagerly (#160). */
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
    <ConsoleWorkspace
      ariaLabel="Session archive"
      warnings={<DataWarnings warnings={warnings} />}
      toolbar={
        <FilterToolbar
          action="/sessions"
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
          repo={{
            value: query.repo ? repoKey(query.repo) : undefined,
            repos: watchedRepos,
          }}
          agent={{ value: query.agent, agents: SESSION_AGENTS }}
          window={{
            // The archive's window; `window` is the finished runs' own.
            name: 'days',
            value: archiveDaysParam(query.days),
            options: windowOptions(query.days),
          }}
          find={{ value: filters.q, placeholder: 'issue, PR, session id' }}
          // A filter the mockup's toolbar does not draw, kept one click away
          // so the band stays one row.
          more={{
            active: query.source ? 1 : 0,
            children: <SessionSourceSelect value={query.source} />,
          }}
        />
      }
    >
      <Card withBorder className="lcars-panel lcars-panel-inset">
        <Group
          gap={10}
          align="baseline"
          wrap="nowrap"
          className="lcars-panel__head"
        >
          {/* The mockup's "Sessions · today": the toolbar's window label. */}
          <Title order={2}>
            Sessions ·{' '}
            {windowOptions(query.days).find(
              (option) => option.value === archiveDaysParam(query.days),
            )?.label ?? `${query.days}d`}
          </Title>
          <span className="lcars-panel__count">{rows.length}</span>
          <span className="lcars-panel__meta">
            {[
              view === 'by-issue' ? 'grouped by issue' : 'flat',
              ...describeArchiveFilters(query),
              `retained ${ISSUE_AGENT_SESSION_RETENTION_DAYS} days · CLI ${CLI_SESSION_RETENTION_DAYS}`,
            ].join(' · ')}
          </span>
          {/* The panel's own layout control, beside the meta it names. */}
          <ViewToggle
            view={view}
            flatHref={displayHref(query, {
              view: 'flat',
              filters,
              window: runWindow,
            })}
            byIssueHref={displayHref(query, {
              view: 'by-issue',
              filters,
              window: runWindow,
            })}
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
              href={displayHref(query, {
                view,
                filters,
                showAll: true,
                window: runWindow,
                outcomes: outcomesCursor,
                sel: selectedKey,
              })}
              size="sm"
              className="show-all-link"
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
    </ConsoleWorkspace>
  );
}

/**
 * The session archive: every CLI and issue-agent session (not just the last
 * 24h the dashboard shows), searchable by four plain query params
 * (`days`/`source`/`issue`/`repo`) - the first three are the same the /costs
 * page reads, so the two describe one window two ways. `repo` matches the
 * Bridge's `?repo=owner/name` convention (parseRepoFilterParam) and gets the
 * same "show all repos" escape hatch those pages show once it narrows the
 * view. Query params are parsed defensively by parseSessionArchiveQuery.
 *
 * The subtitle includes the fetched row count; only that count sits behind
 * its own inline Suspense (`SessionCount`, falling back to an ellipsis), so
 * the title, window description and nav render as soon as the gate passes
 * (#160).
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

export default consolePage<PageProps>({
  current: 'sessions',
  title: 'Session Archive',
  loadingRows: 6,
  access: 'admin',
  async render({ route }) {
    const rawParams = await route.searchParams;
    const query = parseSessionArchiveQuery(rawParams);
    const view = parseView(rawParams);

    // The cost ledger lived here behind `?tab=costs` until #192 moved it to
    // its own destination. Send those links (bookmarks, and anything already
    // pasted into an issue thread) to the page that now owns them rather
    // than silently dropping them onto the session list.
    if (rawParams.tab === 'costs') {
      redirect(displayHref(query, { view, path: '/costs' }));
    }

    const repoFilter = query.repo && repoKey(query.repo);
    const filters = parseViewFilters(rawParams);
    return {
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
      // The rail and phone menu keep the archive's repository and query,
      // including Find, so Costs opens on the same search.
      scope: { repoFilter, archiveQuery: { ...query, ...filters } },
      utilities: { initialRepoKey: repoFilter },
      body: (
        <SessionsViewContent
          query={query}
          view={view}
          filters={filters}
          showAll={rawParams.show === 'all'}
          watchedRepos={getWatchedRepos()}
          outcomesCursor={parseOutcomeCursor(rawParams.outcomes)}
          selectedKey={parseBridgeSelection(rawParams.sel)}
          runWindow={parseRunViewFilters({ window: rawParams.window }).window}
        />
      ),
    };
  },
});
