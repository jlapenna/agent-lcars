import {
  archiveDaysParam,
  DEFAULT_ARCHIVE_DAYS,
} from '../../lib/archive-window';
import {
  parseSessionArchiveQuery,
  type SessionArchiveQuery,
} from '../../lib/session-archive';
import { repoKey } from '../../lib/watched-repo';
import { parseViewFilters } from '../sessions/session-view-filters';

export function parseCostsQuery(
  params: Record<string, string | string[] | undefined>,
) {
  return { ...parseSessionArchiveQuery(params), ...parseViewFilters(params) };
}

/** `path` with the ledger's window, source, issue, repository, agent and
 * find, plus `extra`. */
export function archiveHref(
  query: SessionArchiveQuery,
  path: string,
  extra: Record<string, string> = {},
): string {
  const params = new URLSearchParams();
  if (query.days !== DEFAULT_ARCHIVE_DAYS) {
    params.set('days', archiveDaysParam(query.days));
  }
  if (query.source) params.set('source', query.source);
  if (query.issueNumber !== undefined) {
    params.set('issue', String(query.issueNumber));
  }
  if (query.repo) params.set('repo', repoKey(query.repo));
  if (query.agent) params.set('agent', query.agent);
  if (query.q) params.set('q', query.q);
  for (const [key, value] of Object.entries(extra)) params.set(key, value);
  const queryString = params.toString();
  return queryString ? `${path}?${queryString}` : path;
}
