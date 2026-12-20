import { logger } from '@agent-lcars/logging';

import { auth } from '../../auth';
import { LIVE_RUNS_UNAVAILABLE } from '../../lib/agent-activity';
import { getCachedAgentActivity } from '../../lib/dashboard-data';
import { NavSuspense } from '../nav-suspense';
import { NavPageLoading } from '../page-loading';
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
  if (selectedRunId(params) === undefined) return undefined;
  const session = await auth();
  if (!session?.user?.isAdmin) return undefined;
  let data: Awaited<ReturnType<typeof getCachedAgentActivity>>['data'];
  try {
    ({ data } = await getCachedAgentActivity());
  } catch (error) {
    logger.error('agent-lcars: /agents live-run read failed:', error);
    return undefined;
  }
  // Without the live-runs read no run is known to be finished: stay on
  // Bridge, which can still show it, rather than guess Sessions.
  if (data.warnings.includes(LIVE_RUNS_UNAVAILABLE)) return undefined;
  return new Set(data.liveRuns.map((run) => run.id));
}

async function RetiredAgentsRedirect({
  searchParams,
}: {
  searchParams: Promise<RetiredRouteSearchParams>;
}) {
  return redirectRetiredRoute(
    async (params) => retiredAgentsHref(params, await liveRunIdsFor(params)),
    searchParams,
  );
}

/** Agents is retired: its live lists are on Bridge, its finished runs on
 * Sessions and its stopped and claimed work on Work (retiredAgentsHref).
 * The redirect may wait on the live-run read, so a saved link shows the
 * Bridge skeleton meanwhile, not a blank page. */
export default function RetiredAgentsPage({
  searchParams,
}: {
  searchParams: Promise<RetiredRouteSearchParams>;
}) {
  return (
    <NavSuspense
      fallback={
        <NavPageLoading
          current="deck"
          title="Bridge"
          className="deck-page-shell"
          rows={6}
        />
      }
    >
      <RetiredAgentsRedirect searchParams={searchParams} />
    </NavSuspense>
  );
}
