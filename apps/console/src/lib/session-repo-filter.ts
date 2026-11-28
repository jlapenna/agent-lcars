import type { WatchedRepo } from './watched-repo';

/** Same repository identity, by the exact spelling the writer persisted. */
function sameRepo(a: WatchedRepo | undefined, b: WatchedRepo): boolean {
  return a !== undefined && a.owner === b.owner && a.name === b.name;
}

/**
 * Applies an optional GitHub repository filter to host-scoped sessions.
 *
 * A session without a repository is still valid (for example, a CLI session
 * running on a host). It cannot *be* a selected repository the way a checked-out
 * session is: a workspace-admitted session has no checkout that vouches for one
 * (see the hook privacy gate), so it is never bucketed under a repo for spend or
 * anchor-owner reads. But when its deliverables name the filtered repository
 * through evidence the gate already let through — `relatedRepos`, the qualified
 * and publication PR refs it keeps for a host-scoped session — the session
 * demonstrably worked that repository and belongs in the scoped view. A session
 * that names no repository stays out.
 */
export function filterSessionsForRepo<
  T extends { repo?: WatchedRepo; relatedRepos?: WatchedRepo[] },
>(sessions: T[], repoFilter: WatchedRepo | undefined): T[] {
  if (!repoFilter) return sessions;

  return sessions.filter(
    (session) =>
      sameRepo(session.repo, repoFilter) ||
      (session.repo === undefined &&
        session.relatedRepos?.some((ref) => sameRepo(ref, repoFilter)) ===
          true),
  );
}
