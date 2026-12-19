import { redirect } from 'next/navigation';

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

/** A retired page's whole body (docs/console-information-architecture.md):
 * the same in-page `redirect()` the Sessions page uses for its retired
 * `?tab=costs` address. */
export async function redirectRetiredRoute(
  destination: string,
  searchParams: Promise<RetiredRouteSearchParams>,
): Promise<never> {
  redirect(retiredRouteHref(destination, await searchParams));
}
