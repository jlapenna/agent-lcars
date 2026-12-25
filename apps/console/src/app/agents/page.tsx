import { PIPELINES } from '@agent-lcars/work';

import { loadAgents } from '../../lib/console-views';
import { indexSessionsByRunId } from '../../lib/run-classification';
import { DataWarnings } from '../console-header';
import { consolePage } from '../console-page';
import { ConsoleWorkspace } from '../console-workspace';
import { DataFreshness } from '../data-freshness';
import { DataTable } from '../data-table';
import { FilterToolbar } from '../filter-toolbar';
import { formatRelativeTime } from '../format';
import { LiveDashboard } from '../live-dashboard';
import { NavSuspense } from '../nav-suspense';
import { ActiveDispatchesPanel, CliSessionsPanel } from '../ops-panels';
import { OpsPanel } from '../ops-primitives';
import { PageLoading } from '../page-loading';
import { parseRunViewFilters, type RunViewFilters } from '../run-view-filters';
import { AgentStateRow } from './agent-state-row';

interface PageProps {
  searchParams: Promise<{ agent?: string; q?: string }>;
}

async function AgentsBody({ view }: { view: RunViewFilters }) {
  const {
    fetchedAt,
    warnings,
    agents,
    liveRuns,
    allLiveRuns,
    sessionsByRunId,
    activeSessions,
    sessionsComplete,
  } = await loadAgents(view);

  return (
    <ConsoleWorkspace
      ariaLabel="Agents"
      variant="list"
      warnings={<DataWarnings warnings={warnings} />}
      toolbar={
        <FilterToolbar
          action="/agents"
          agent={{ value: view.agent, agents: PIPELINES }}
          find={{ value: view.q, placeholder: 'issue, PR, session id' }}
          trailing={
            <DataFreshness
              fetchedAt={fetchedAt}
              initialLabel={formatRelativeTime(fetchedAt)}
            />
          }
        />
      }
    >
      <div className="ops-stack">
        <OpsPanel
          title="Agent state"
          count={agents.length}
          data-testid="agent-state-panel"
        >
          <DataTable stack aria-label="Agent state">
            <thead>
              <tr>
                <th>Agent</th>
                <th>State</th>
                <th>Now</th>
                <th>Provider queue</th>
                <th>Last 24h</th>
                <th>Last run</th>
              </tr>
            </thead>
            <tbody>
              {agents.map((agent) => (
                <AgentStateRow key={agent.pipeline} agent={agent} />
              ))}
            </tbody>
          </DataTable>
        </OpsPanel>
        <div className="ops-columns">
          <div className="ops-stack">
            <ActiveDispatchesPanel
              liveRuns={liveRuns ?? []}
              unavailable={liveRuns === undefined}
              showRunner
              updatedAt={fetchedAt}
              sessionsByRunId={indexSessionsByRunId(
                allLiveRuns,
                sessionsByRunId,
              )}
            />
          </div>
          <div className="ops-stack">
            <CliSessionsPanel
              sessions={activeSessions}
              unavailable={!sessionsComplete}
            />
          </div>
        </div>
      </div>
    </ConsoleWorkspace>
  );
}

/** Each coding agent's state now: provider cooldown and queue, what it is
 * running and waiting on, its CLI sessions and the last day's outcomes
 * (docs/console-information-architecture.md, "Agents"). */
export default consolePage<PageProps>({
  current: 'agents',
  title: 'Agents',
  loadingRows: 6,
  access: 'admin',
  async render({ route }) {
    const params = await route.searchParams;
    const view = parseRunViewFilters({ agent: params.agent, q: params.q });
    return {
      subtitle: 'Agent state · providers, runs and sessions',
      body: (
        <>
          <LiveDashboard />
          <NavSuspense
            key={`${view.agent ?? ''}:${view.q ?? ''}`}
            fallback={<PageLoading rows={6} header={false} />}
          >
            <AgentsBody view={view} />
          </NavSuspense>
        </>
      ),
    };
  },
});
