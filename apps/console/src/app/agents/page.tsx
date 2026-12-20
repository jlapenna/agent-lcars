import { auth } from '../../auth';
import { LIVE_RUNS_UNAVAILABLE } from '../../lib/agent-activity';
import { getCachedAgentActivity } from '../../lib/dashboard-data';
import {
  redirectRetiredRoute,
  retiredAgentsHref,
  type RetiredRouteSearchParams,
  selectedRunId,
} from '../retired-route';

/** The live runs, read only to place a saved `?sel=run:` link: a live run
 * stays on Bridge, a finished one opens on Sessions. Only an admin, who
 * could open either, gets the read; a failed read places nothing. */
async function liveRunIdsFor(
  params: RetiredRouteSearchParams,
): Promise<ReadonlySet<string> | undefined> {
  if (
    selectedRunId(params) === undefined ||
    params['outcomes'] ||
    params['window']
  ) {
    return undefined;
  }
  const session = await auth();
  if (!session?.user?.isAdmin) return undefined;
  const { data } = await getCachedAgentActivity();
  // Without the live-runs read no run is known to be finished: stay on
  // Bridge, which can still show it, rather than guess Sessions.
  if (data.warnings.includes(LIVE_RUNS_UNAVAILABLE)) return undefined;
  return new Set(data.liveRuns.map((run) => run.id));
}

/** Agents is retired: its live lists are on Bridge, its finished runs on
 * Sessions and its stopped and claimed work on Work (retiredAgentsHref). */
export default function RetiredAgentsPage({
  searchParams,
}: {
  searchParams: Promise<RetiredRouteSearchParams>;
}) {
  return redirectRetiredRoute(
    async (params) => retiredAgentsHref(params, await liveRunIdsFor(params)),
    searchParams,
  );
}
