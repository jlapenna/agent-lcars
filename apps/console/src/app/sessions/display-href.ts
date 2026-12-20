import type { RunListCursor } from '@agent-lcars/orchestrator';

import { repoKey } from '../../lib/github-client';
import {
  archiveDaysParam,
  DEFAULT_ARCHIVE_DAYS,
  type SessionArchiveQuery,
} from '../../lib/session-archive';
import type { RunWindow } from '../run-view-filters';
import { encodeOutcomeCursor } from './outcome-cursor';
import {
  type SessionsViewFilters,
  setViewFilterParams,
} from './session-view-filters';

export type SessionsView = 'flat' | 'by-issue';

/** Serializes the archive query back into a query string, preserving the
 * data params while toggling `view` and/or dropping the `repo` filter (the
 * "show all repos" link) - kept next to parseView rather than in
 * session-archive.ts, since `view` and the presence of `repo` in the link
 * itself are purely display choices that never reach getSessionArchive's
 * Firestore query in this form (unlike days/source/issue/repo on `query`
 * itself). `path` is '' for a same-page (`/sessions`) link and '/costs' for the cost
 * ledger, which reads the same three data params (but not `repo` - see
 * getSessionArchive). */
export function displayHref(
  query: SessionArchiveQuery,
  {
    view,
    path = '',
    filters,
    showAll = false,
    outcomes,
    sel,
    window,
  }: {
    view: SessionsView;
    path?: string;
    filters?: SessionsViewFilters;
    showAll?: boolean;
    /** The finished-run history page (newest when absent). */
    outcomes?: RunListCursor;
    /** The previewed finished run. */
    sel?: string;
    /** The finished runs' own window (all when absent). */
    window?: RunWindow;
  },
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
  if (path !== '/costs' && view === 'flat') params.set('view', 'flat');
  if (filters) setViewFilterParams(params, filters);
  if (showAll && path === '') params.set('show', 'all');
  if (outcomes && path === '') {
    params.set('outcomes', encodeOutcomeCursor(outcomes));
  }
  if (window && path === '') params.set('window', window);
  if (sel && path === '') params.set('sel', sel);
  const qs = params.toString();
  // Same-page links are absolute: a relative `?…` link is onsite, but a
  // row link checked or copied from the page should name its route.
  const base = path || '/sessions';
  return qs ? `${base}?${qs}` : base;
}
