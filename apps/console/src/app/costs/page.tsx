import { SESSION_AGENTS } from '@agent-lcars/telemetry';
import { Button, Text } from '@mantine/core';
import { cache, Suspense } from 'react';

import { getWatchedRepos, repoKey } from '../../lib/github-client';
import {
  archiveDaysParam,
  describeArchiveWindow,
  getSessionArchive,
  type SessionArchiveQuery,
} from '../../lib/session-archive';
import { parseCostBudget } from '../../lib/session-spend';
import { windowOptions } from '../archive-window-options';
import { DataWarnings } from '../console-header';
import { archiveHref } from '../console-hrefs';
import { consolePage } from '../console-page';
import { ConsoleReadouts } from '../console-readouts';
import { ConsoleWorkspace } from '../console-workspace';
import { FilterToolbar } from '../filter-toolbar';
import { loadFleetReadouts } from '../fleet-readouts';
import { NavSuspense } from '../nav-suspense';
import { PageLoading } from '../page-loading';
import { SessionSourceSelect } from '../sessions/session-source-select';
import { CodexTokenBreakdown } from './codex-token-breakdown';
import { parseCostsQuery } from './costs-query';
import { LedgerTables } from './ledger-tables';
import { SpendBreakdowns } from './spend-breakdowns';
import { SpendByRepository } from './spend-by-repository';

// Request-scoped memoization, same reasoning as /sessions': `CostsCount` and
// `CostsBody` each await from their own Suspense boundary, and this keeps
// that one Firestore read from being paid twice per page load.
const getArchive = cache((query: SessionArchiveQuery) =>
  getSessionArchive(query, {
    includeSpend: true,
    includeCodexSessionUsage: true,
  }),
);

interface PageProps {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}

/** The subtitle's session count, on its own narrow Suspense boundary so the
 * rest of the header renders without waiting on Firestore (#160's rule,
 * same as /sessions'). */
async function SessionCount({ query }: { query: SessionArchiveQuery }) {
  const { rows } = await getArchive(query);
  return (
    <>
      {rows.length} session{rows.length === 1 ? '' : 's'}
    </>
  );
}

function CostsToolbar({
  query,
  watchedRepos,
}: {
  query: SessionArchiveQuery;
  watchedRepos: ReturnType<typeof getWatchedRepos>;
}) {
  return (
    <FilterToolbar
      action="/costs"
      preserve={{
        issue:
          query.issueNumber === undefined
            ? undefined
            : String(query.issueNumber),
      }}
      primary={
        <Button
          component="a"
          href={archiveHref(query, '/costs/export')}
          download
          size="sm"
        >
          Export ledger
        </Button>
      }
      repo={{
        value: query.repo ? repoKey(query.repo) : undefined,
        repos: watchedRepos,
      }}
      agent={{ value: query.agent, agents: SESSION_AGENTS }}
      filters={{
        active: query.source ? 1 : 0,
        children: <SessionSourceSelect value={query.source} />,
      }}
      window={{
        // The session archive's window, shared with /sessions.
        name: 'days',
        value: archiveDaysParam(query.days),
        options: windowOptions(query.days),
      }}
      find={{ value: query.q, placeholder: 'issue, PR, session id' }}
    />
  );
}

async function CostsBody({
  query,
  watchedRepos,
  showAllIssues,
}: {
  query: SessionArchiveQuery;
  watchedRepos: ReturnType<typeof getWatchedRepos>;
  showAllIssues: boolean;
}) {
  const [
    {
      ledger,
      warnings: archiveWarnings,
      spend,
      spendByRepository,
      codexSessionUsage,
    },
    { readouts, warnings: readoutWarnings },
  ] = await Promise.all([
    getArchive(query),
    loadFleetReadouts(query.repo ? repoKey(query.repo) : undefined),
  ]);
  const warnings = Array.from(
    new Set([...archiveWarnings, ...readoutWarnings]),
  );
  const hasLedgerData = ledger.byIssue.length > 0 || ledger.byWeek.length > 0;
  const budget = parseCostBudget(
    process.env['AGENT_LCARS_COST_BUDGET_USD'],
    process.env['AGENT_LCARS_COST_WARNING_PERCENT'],
  );

  return (
    <ConsoleWorkspace
      ariaLabel="Cost ledger"
      warnings={<DataWarnings warnings={warnings} />}
      toolbar={<CostsToolbar query={query} watchedRepos={watchedRepos} />}
    >
      {/* Runners online, busy, queue depth and agents running in Costs'
          repository, then spend today (docs/console-information-architecture.md,
          "Figures"). */}
      <ConsoleReadouts label="Fleet readouts" readouts={readouts} />
      <Text size="sm" c="dimmed">
        Account quota usage is unavailable from LCARS session telemetry.
      </Text>
      {codexSessionUsage && <CodexTokenBreakdown groups={codexSessionUsage} />}
      {spendByRepository && <SpendByRepository spend={spendByRepository} />}
      {spend && <SpendBreakdowns spend={spend} budget={budget} />}
      {hasLedgerData ? (
        <LedgerTables
          ledger={ledger}
          showAllIssues={showAllIssues}
          showAllIssuesHref={archiveHref(query, '/costs', { ledger: 'all' })}
        />
      ) : (
        <Text
          size="sm"
          c="dimmed"
          data-testid="session-ledger-empty"
          className="console-workspace__empty"
        >
          No cost data in this window.
        </Text>
      )}
    </ConsoleWorkspace>
  );
}

/**
 * What the fleet costs, by issue and by week.
 *
 * A top-level destination rather than a section of /sessions: cost is a
 * question a maintainer arrives with ("what did this month run me"), not
 * one they stumble into while reading the session list, and #192 asked for
 * it as "a whole separate page, not embedded in sessions, even as a tab".
 * /sessions is back to being only a session list.
 *
 * Reads the same archive through the same `days`/`source`/`issue` query
 * params (`parseSessionArchiveQuery`), so `/costs?days=90` narrows this the
 * same way `/sessions?days=90` narrows that - one window, two views of it.
 */
export default consolePage<PageProps>({
  current: 'costs',
  title: 'Costs',
  loadingRows: 6,
  access: 'admin',
  async render({ route }) {
    const params = await route.searchParams;
    const query = parseCostsQuery(params);
    return {
      subtitle: (
        <>
          Cost ledger · {describeArchiveWindow(query)} ·{' '}
          <Suspense fallback="…">
            <SessionCount query={query} />
          </Suspense>
        </>
      ),
      // The rail and phone menu keep the ledger's repository, so the
      // repository's queue and running agents stay one click away on Bridge.
      scope: {
        repoFilter: query.repo ? repoKey(query.repo) : undefined,
        archiveQuery: query,
      },
      body: (
        <NavSuspense fallback={<PageLoading rows={6} header={false} />}>
          <CostsBody
            query={query}
            watchedRepos={getWatchedRepos()}
            showAllIssues={params.ledger === 'all'}
          />
        </NavSuspense>
      ),
    };
  },
});
