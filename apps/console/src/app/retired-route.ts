import { redirect } from 'next/navigation';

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

const STOPPED_SELECTION = 'parked:';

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
