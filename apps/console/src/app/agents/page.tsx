import { PIPELINES } from '@agent-lcars/work';

import {
  AGENT_DAY_UNAVAILABLE,
  getAgentRunDay,
  LIVE_RUNS_UNAVAILABLE,
} from '../../lib/agent-activity';
import { getCliSessions } from '../../lib/cli-sessions';
import { getCachedAgentActivity } from '../../lib/dashboard-data';
import { readTimings } from '../../lib/read-timings';
import { indexSessionsByRunId } from '../../lib/run-classification';
import { getRunnerSessionsByRunId } from '../../lib/runner-sessions';
import { withProviderAdmission } from '../../lib/shuttlebay-status';
import { isActiveCliSession } from '../agent-activity-panel';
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
import {
  matchesCliSessionView,
  matchesRunView,
  parseRunViewFilters,
  type RunViewFilters,
} from '../run-view-filters';
import { deriveAgentStates } from './agent-state';
import { AgentStateRow } from './agent-state-row';

interface PageProps {
  searchParams: Promise<{ agent?: string; q?: string }>;
}

async function AgentsBody({ view }: { view: RunViewFilters }) {
  const timings = readTimings('agents');
  const activityRead = timings.time('activity', getCachedAgentActivity());
  const [
    { data: activity, fetchedAt },
    { sessions: cliSessions, warnings: cliSessionWarnings },
    { sessionsByRunId: runnerSessionsByRunId, warnings: runnerSessionWarnings },
    { providerAdmission, warnings: admissionWarnings },
    day,
  ] = await Promise.all([
    activityRead,
    timings.time('cliSessions', getCliSessions()),
    activityRead.then(({ data }) =>
      timings.time('runnerSessions', getRunnerSessionsByRunId(data.liveRuns)),
    ),
    timings.time('admission', withProviderAdmission({ warnings: [] })),
    timings.time('day', getAgentRunDay()),
  ]);
  timings.log();

  const warnings = Array.from(
    new Set([
      ...activity.warnings,
      ...cliSessionWarnings,
      ...runnerSessionWarnings,
      ...admissionWarnings,
      ...(day === undefined ? [AGENT_DAY_UNAVAILABLE] : []),
    ]),
  );
  const liveRunsFailed = activity.warnings.includes(LIVE_RUNS_UNAVAILABLE);
  // A session read that stopped at its limit still returns the sessions it
  // read: they count towards an agent's state, not towards a total.
  const sessionsComplete = cliSessionWarnings.length === 0;
  const now = Date.now();

  const agents = deriveAgentStates({
    pipelines: view.agent ? [view.agent] : PIPELINES,
    live: activity.liveByPipeline,
    day,
    cliSessions,
    sessionsComplete,
    admission: providerAdmission,
    now,
  });
  const liveRuns = activity.liveRuns.filter((run) =>
    matchesRunView(run, view, { finished: false, now }),
  );
  const activeSessions = cliSessions.filter(
    (session) =>
      isActiveCliSession(session) && matchesCliSessionView(session, view),
  );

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
              liveRuns={liveRuns}
              unavailable={liveRunsFailed}
              showRunner
              updatedAt={fetchedAt}
              sessionsByRunId={indexSessionsByRunId(
                activity.liveRuns,
                runnerSessionsByRunId,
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
