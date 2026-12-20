import type { SessionAgent } from '@agent-lcars/telemetry';
import { PIPELINES } from '@agent-lcars/work';

import type { AgentPipeline, AgentRun } from '../lib/agent-activity';
import { repoKey } from '../lib/watched-repo';

/** The toolbar's activity windows (design/fleet-console.html); absent is
 * all, so nothing is hidden unless asked. */
export const RUN_WINDOWS = ['1h', '24h', '7d'] as const;
export type RunWindow = (typeof RUN_WINDOWS)[number];
const WINDOW_MS: Record<RunWindow, number> = {
  '1h': 3_600_000,
  '24h': 86_400_000,
  '7d': 7 * 86_400_000,
};

/** The oldest `updatedAt` (epoch ms) a finished run may have to fall inside
 * `window`; undefined for all. */
export function runWindowStart(
  window: RunWindow | undefined,
  now: number,
): number | undefined {
  return window === undefined ? undefined : now - WINDOW_MS[window];
}

export interface RunViewFilters {
  agent?: AgentPipeline;
  window?: RunWindow;
  q?: string;
}

type RawParam = string | string[] | undefined;

/** Next hands a repeated parameter (`?q=a&q=b`) over as an array; the first
 * value wins, as on Sessions. */
function first(value: RawParam): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

/** Unknown values are ignored rather than rejected, as on Work. */
export function parseRunViewFilters(params: {
  agent?: RawParam;
  window?: RawParam;
  q?: RawParam;
}): RunViewFilters {
  const agentParam = first(params.agent) ?? '';
  const agent = (PIPELINES as readonly string[]).includes(agentParam)
    ? (agentParam as AgentPipeline)
    : undefined;
  const windowParam = first(params.window) ?? '';
  const window = (RUN_WINDOWS as readonly string[]).includes(windowParam)
    ? (windowParam as RunWindow)
    : undefined;
  const q = first(params.q)?.trim().slice(0, 128) || undefined;
  return { agent, window, q };
}

/** Free-text find over what a row shows: title, `owner/repo#N`, run id. */
export function matchesFind(
  fields: readonly (string | undefined)[],
  q: string | undefined,
): boolean {
  if (!q) return true;
  return fields.join(' ').toLowerCase().includes(q.toLowerCase());
}

/** Agent and find narrow every run. The window narrows finished runs only:
 * a live run is current by definition. */
export function matchesRunView(
  run: Pick<
    AgentRun,
    'id' | 'pipeline' | 'displayTitle' | 'repo' | 'issueNumber' | 'updatedAt'
  >,
  filters: RunViewFilters,
  {
    finished,
    now,
    shownTitle,
  }: {
    finished: boolean;
    now: number;
    /** The title the row displays when it differs from the run's own (a
     * live issue renamed since admission). */
    shownTitle?: string;
  },
): boolean {
  if (filters.agent && run.pipeline !== filters.agent) return false;
  const windowStart = runWindowStart(filters.window, now);
  if (
    finished &&
    windowStart !== undefined &&
    Date.parse(run.updatedAt) < windowStart
  ) {
    return false;
  }
  const anchor =
    run.issueNumber === undefined
      ? repoKey(run.repo)
      : `${repoKey(run.repo)}#${run.issueNumber}`;
  return matchesFind([run.displayTitle, shownTitle, anchor, run.id], filters.q);
}

/** Claimed work belongs to the pipeline its authoritative Work spec names;
 * only work with no task record falls back to its `agent:` label. */
export function matchesClaimedAgent(
  item: { labels: readonly string[] },
  specPipeline: string | undefined,
  agent: AgentPipeline | undefined,
): boolean {
  if (!agent) return true;
  return specPipeline === undefined
    ? item.labels.includes(`agent:${agent}`)
    : specPipeline === agent;
}

/** A dispatch pipeline's CLI adapter, for narrowing interactive sessions. */
const SESSION_AGENT: Record<AgentPipeline, SessionAgent> = {
  claude: 'claude-code',
  codex: 'codex',
  opencode: 'opencode',
  agy: 'antigravity',
};

/** The dispatch pipeline a Sessions agent filter names, if any: the Sessions
 * archive filters by CLI adapter, its finished runs by pipeline. */
export function pipelineForSessionAgent(
  agent: SessionAgent,
): AgentPipeline | undefined {
  return (Object.keys(SESSION_AGENT) as AgentPipeline[]).find(
    (pipeline) => SESSION_AGENT[pipeline] === agent,
  );
}

/** The Sessions agent filter (a CLI adapter) naming a dispatch pipeline. */
export function sessionAgentForPipeline(pipeline: AgentPipeline): SessionAgent {
  return SESSION_AGENT[pipeline];
}

/** Finished runs live on Sessions; this is that list in a Bridge scope. */
export function finishedRunsHref(
  repo: string | undefined,
  filters: RunViewFilters,
): string {
  const query = new URLSearchParams();
  if (repo) query.set('repo', repo);
  if (filters.agent) query.set('agent', SESSION_AGENT[filters.agent]);
  if (filters.q) query.set('q', filters.q);
  // Sessions' finished runs read the same window parameter.
  if (filters.window) query.set('window', filters.window);
  return query.size ? `/sessions?${query}` : '/sessions';
}

/** The Sessions archive uses CLI adapter names for its agent filter. */
export function cliSessionsArchiveHref(
  repo: string | undefined,
  agent: AgentPipeline | undefined,
): string {
  const query = new URLSearchParams({ source: 'cli' });
  if (repo) query.set('repo', repo);
  if (agent) query.set('agent', SESSION_AGENT[agent]);
  return `/sessions?${query}`;
}

/** Agent and find narrow interactive sessions too; they are live, so the
 * window does not apply. */
export function matchesCliSessionView(
  session: {
    agent: SessionAgent;
    sessionId: string;
    title?: string;
    branch?: string;
    repo?: { owner: string; name: string };
  },
  filters: RunViewFilters,
): boolean {
  if (filters.agent && session.agent !== SESSION_AGENT[filters.agent]) {
    return false;
  }
  return matchesFind(
    [
      session.title,
      session.sessionId,
      session.branch,
      session.repo && repoKey(session.repo),
    ],
    filters.q,
  );
}

/** `/agents` with these view filters and no repository scope. */
export function agentsViewHref(filters: RunViewFilters): string {
  const query = new URLSearchParams();
  if (filters.agent) query.set('agent', filters.agent);
  if (filters.window) query.set('window', filters.window);
  if (filters.q) query.set('q', filters.q);
  return query.size ? `/agents?${query}` : '/agents';
}
