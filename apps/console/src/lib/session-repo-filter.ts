import type { WatchedRepo } from './watched-repo';

/** A session a repository filter can place: by its own repository, or by the
 * repositories its deliverables name. */
interface RepoScopedSession {
  repo?: WatchedRepo;
  relatedRepos?: WatchedRepo[];
}

/**
 * Whether two spellings are the same repository.
 *
 * GitHub resolves `owner/name` case-insensitively, and a session persists
 * whatever spelling it carried: a `repo` from its git remote, a deliverable ref
 * from the case in a transcript's PR URL. The console's filter is always the
 * configured canonical spelling, so an exact compare drops sessions that do
 * belong here - the same reason `claimed-idle.ts` and `cli-sessions.ts`'s
 * `repoSpellings` already read both spellings.
 */
function sameRepo(a: WatchedRepo | undefined, b: WatchedRepo): boolean {
  return (
    a !== undefined &&
    a.owner.toLowerCase() === b.owner.toLowerCase() &&
    a.name.toLowerCase() === b.name.toLowerCase()
  );
}

/**
 * Whether a session belongs to `repoFilter`.
 *
 * A session without a repository is still valid (for example, a CLI session
 * running on a host). It cannot *be* a selected repository the way a checked-out
 * session is: a workspace-admitted session has no checkout that vouches for one
 * (see the hook privacy gate), so it is never bucketed under a repo for spend or
 * anchor-owner reads. But when its deliverables name the filtered repository
 * through evidence the gate already let through - `relatedRepos`, the qualified
 * and publication PR refs it keeps for a host-scoped session - the session
 * demonstrably worked that repository and belongs in the scoped view. A session
 * that names no repository stays out, and a session checked out to a different
 * repository stays out even if it mentions this one.
 */
function namesRepo(
  session: RepoScopedSession,
  repoFilter: WatchedRepo,
): boolean {
  return (
    sameRepo(session.repo, repoFilter) ||
    (session.repo === undefined &&
      session.relatedRepos?.some((ref) => sameRepo(ref, repoFilter)) === true)
  );
}

export function filterSessionsForRepo<T extends RepoScopedSession>(
  sessions: T[],
  repoFilter: WatchedRepo | undefined,
): T[] {
  if (!repoFilter) return sessions;

  return sessions.filter((session) => namesRepo(session, repoFilter));
}

/**
 * How many of `sessions` a repository filter excluded because nothing on their
 * host attributed a repository to them. These are the sessions a scoped view
 * cannot show without mislabeling them, so a panel that lists a repository's
 * sessions discloses the number instead of letting them disappear.
 *
 * Sessions checked out to some *other* repository are deliberately not counted:
 * the filter hides those too, but they do name a repository, so counting them
 * would state something false. Shares {@link namesRepo} with the filter so the
 * two cannot drift apart.
 */
export function countHiddenHostSessions<T extends RepoScopedSession>(
  sessions: T[],
  repoFilter: WatchedRepo | undefined,
): number {
  if (!repoFilter) return 0;

  return sessions.filter(
    (session) => session.repo === undefined && !namesRepo(session, repoFilter),
  ).length;
}
