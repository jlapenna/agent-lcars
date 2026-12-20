import { redirect } from 'next/navigation';

import {
  parseRunViewFilters,
  sessionAgentForPipeline,
} from './run-view-filters';
import { workSectionsHref } from './stopped-work-query';

export type RetiredRouteSearchParams = Record<
  string,
  string | string[] | undefined
>;

/** The address a retired route now lives at, with the request's query
 * string carried over so a saved link lands on the same content. */
export function retiredRouteHref(
  destination: string,
  params: RetiredRouteSearchParams,
): string {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    for (const entry of [value].flat()) {
      if (entry !== undefined) query.append(key, entry);
    }
  }
  const search = query.toString();
  return search ? `${destination}?${search}` : destination;
}

/** Next hands a repeated parameter over as an array; the first value wins. */
function first(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

const RUN_SELECTION = 'run:';
const STOPPED_SELECTION = 'parked:';

/** The run id a `?sel=run:<id>` names, if any. */
export function selectedRunId(
  params: RetiredRouteSearchParams,
): string | undefined {
  const sel = first(params['sel']);
  return sel?.startsWith(RUN_SELECTION) && sel.length > RUN_SELECTION.length
    ? sel.slice(RUN_SELECTION.length)
    : undefined;
}

/**
 * Where a saved `/agents` link lands now that Agents is retired
 * (docs/console-information-architecture.md, "Moving a list or a figure").
 * Its finished-run state - the outcome history page (`outcomes`), the
 * finished-run window (`window`) or a selected run that is not live - lives
 * on Sessions, with `repo`, `agent` (a dispatch pipeline, mapped to its CLI
 * adapter), `q`, `window`, `outcomes` and `sel` carried over. Any other link
 * goes to Bridge with its query, as before.
 *
 * `liveRunIds` decides whether a selected run is finished; a live one opens
 * on Bridge with `repo`, `agent`, `q` and `sel` whatever else the link held.
 * Without it a selection alone is not known to be finished and stays with
 * Bridge.
 */
export function retiredAgentsHref(
  params: RetiredRouteSearchParams,
  liveRunIds?: ReadonlySet<string>,
): string {
  const runId = selectedRunId(params);
  if (runId !== undefined && liveRunIds?.has(runId)) {
    // A live run previews on Bridge, which has no finished-run window or
    // history page to carry.
    const bridge = new URLSearchParams();
    for (const key of ['repo', 'agent', 'q', 'sel']) {
      const value = first(params[key]);
      if (value) bridge.set(key, value);
    }
    return `/?${bridge}`;
  }
  const finishedSelection =
    runId !== undefined && liveRunIds !== undefined && !liveRunIds.has(runId);
  const outcomes = first(params['outcomes']);
  const windowParam = first(params['window']);
  if (!outcomes && !windowParam && !finishedSelection) {
    return retiredRouteHref('/', params);
  }
  const filters = parseRunViewFilters(params);
  const query = new URLSearchParams();
  const repo = first(params['repo']);
  if (repo) query.set('repo', repo);
  if (filters.agent) query.set('agent', sessionAgentForPipeline(filters.agent));
  if (filters.q) query.set('q', filters.q);
  if (filters.window) query.set('window', filters.window);
  if (outcomes) query.set('outcomes', outcomes);
  if (runId !== undefined && !liveRunIds?.has(runId)) {
    query.set('sel', `${RUN_SELECTION}${runId}`);
  }
  return query.size ? `/sessions?${query}` : '/sessions';
}

/**
 * Where a saved Bridge stopped-work link lands now that stopped work lives
 * on Work: `/?stoppedCursor=` and `/?sel=parked:<id>` open Work's Stopped
 * work section at the same page and preview, keeping `repo`, `agent` and
 * `q`. Undefined for any other Bridge address, including a cursor beside a
 * selection that is not stopped work.
 */
export function retiredBridgeStoppedWorkHref(
  params: RetiredRouteSearchParams,
): string | undefined {
  const stoppedCursor = first(params['stoppedCursor']);
  const sel = first(params['sel']);
  const stoppedSel = sel?.startsWith(STOPPED_SELECTION) ? sel : undefined;
  if (!stoppedCursor && !stoppedSel) return undefined;
  // The old Bridge carried its stopped-work page on every row link, so a
  // cursor beside another row's selection (a run, a session) belongs to that
  // row: Bridge keeps it and ignores the cursor.
  if (sel && !stoppedSel) return undefined;
  return workSectionsHref(
    {
      repo: first(params['repo']),
      agent: first(params['agent']),
      q: first(params['q']),
    },
    { stoppedCursor, sel: stoppedSel },
  );
}

/** A retired page's whole body (docs/console-information-architecture.md):
 * the same in-page `redirect()` the Sessions page uses for its retired
 * `?tab=costs` address. `destination` is the new address, or maps the
 * request's query to it when the old page's state now lives in more than one
 * place. */
export async function redirectRetiredRoute(
  destination:
    string | ((params: RetiredRouteSearchParams) => string | Promise<string>),
  searchParams: Promise<RetiredRouteSearchParams>,
): Promise<never> {
  const params = await searchParams;
  redirect(
    typeof destination === 'string'
      ? retiredRouteHref(destination, params)
      : await destination(params),
  );
}
