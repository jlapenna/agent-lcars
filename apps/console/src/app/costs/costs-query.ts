import { parseSessionArchiveQuery } from '../../lib/session-archive';
import { parseViewFilters } from '../sessions/session-view-filters';

export function parseCostsQuery(
  params: Record<string, string | string[] | undefined>,
) {
  return { ...parseSessionArchiveQuery(params), ...parseViewFilters(params) };
}
