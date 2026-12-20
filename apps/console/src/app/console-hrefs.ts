import { archiveDaysParam, DEFAULT_ARCHIVE_DAYS } from '../lib/archive-window';
import type { SessionArchiveQuery } from '../lib/session-archive';
import type { NavKey } from './console-navigation';

/**
 * Plain shared module - no 'use client', no server-only imports - so both
 * sides can import it. console-header.tsx is a client module, and a
 * function exported from a client module cannot be *called* by server
 * components (only rendered), which is exactly what action-items-board
 * and the page shells need to do with this helper.
 */
export function repoScopedConsoleHrefs(repoFilter?: string):
  | {
      deck: string;
      inbox: string;
      agents: string;
      work: string;
      sessions: string;
      costs: string;
    }
  | undefined {
  if (!repoFilter) return undefined;
  const query = new URLSearchParams({ repo: repoFilter }).toString();
  // Every destination whose list filters by repository keeps the scope, so
  // moving between them never drops it (docs/console-information-architecture.md,
  // "Moving a list or a figure"). Shuttlebay opens fleet-wide.
  return {
    deck: `/?${query}`,
    inbox: `/inbox?${query}`,
    agents: `/agents?${query}`,
    work: `/work?${query}`,
    sessions: `/sessions?${query}`,
    costs: `/costs?${query}`,
  };
}

/** What a page's destination links carry: its repository and, on Sessions
 * and Costs, the session archive query. */
export interface ConsoleNavigationScope {
  /** A watched repository, `owner/name`. */
  repoFilter?: string;
  archiveQuery?: SessionArchiveQuery;
}

/** `path` with the session archive query as Sessions and Costs read it
 * (window, source, issue, repository, agent and find), plus `extra`. The
 * repository is the query's own unless `repo` names one. */
export function archiveHref(
  archiveQuery: SessionArchiveQuery,
  path: string,
  extra: Record<string, string> = {},
  repo: string | undefined = archiveQuery.repo &&
    `${archiveQuery.repo.owner}/${archiveQuery.repo.name}`,
): string {
  const params = new URLSearchParams();
  if (archiveQuery.days !== DEFAULT_ARCHIVE_DAYS) {
    params.set('days', archiveDaysParam(archiveQuery.days));
  }
  if (archiveQuery.source) params.set('source', archiveQuery.source);
  if (archiveQuery.issueNumber !== undefined) {
    params.set('issue', String(archiveQuery.issueNumber));
  }
  if (repo) params.set('repo', repo);
  if (archiveQuery.agent) params.set('agent', archiveQuery.agent);
  if (archiveQuery.q) params.set('q', archiveQuery.q);
  for (const [key, value] of Object.entries(extra)) params.set(key, value);
  const queryString = params.toString();
  return queryString ? `${path}?${queryString}` : path;
}

/**
 * The one set of destination links for a page: the desktop rail and the
 * phone menu both read it, so the two can never disagree about scope
 * (docs/console-information-architecture.md, "The page helper"). A
 * destination without an entry links its bare route.
 */
export function consoleNavigationHrefs({
  repoFilter,
  archiveQuery,
}: ConsoleNavigationScope): Partial<Record<NavKey, string>> {
  const scoped = repoScopedConsoleHrefs(repoFilter) ?? {};
  if (!archiveQuery) return scoped;
  // The archive's own repository, or the page's.
  const repo =
    archiveQuery.repo !== undefined
      ? `${archiveQuery.repo.owner}/${archiveQuery.repo.name}`
      : repoFilter;
  return {
    ...scoped,
    sessions: archiveHref(archiveQuery, '/sessions', {}, repo),
    costs: archiveHref(archiveQuery, '/costs', {}, repo),
  };
}
