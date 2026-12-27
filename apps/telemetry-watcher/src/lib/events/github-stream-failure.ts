/** Why a host GitHub pull request source failed, and what a refused `lcars
 * watch` says about it. A closed set: gh's own output is matched here and
 * never logged or shown. */
export const GITHUB_SOURCE_FAILURES = {
  'host-limit':
    "this host's events agent has no process or memory room for another GitHub listener. Remove a watch nobody needs (lcars watches, lcars unwatch <id>) or raise the service's limits",
  'gh-missing': 'the GitHub CLI is not installed for the events agent',
  'gh-signed-out':
    "the events agent's GitHub CLI is not signed in, or its login expired",
  'not-enabled':
    "the host's GitHub account has no access to GitHub event subscriptions",
  'subscription-limit':
    "the host's GitHub account has no event subscription left. They expire within 24 hours",
  'rate-limited': "the host's GitHub account is over its API rate limit",
  'not-found': "the host's GitHub account cannot see this pull request",
  'timed-out': 'GitHub did not answer in time',
  'gh-failed': 'the GitHub CLI failed',
  'read-failed': "the pull request's current state could not be read",
  'report-failed': "LCARS did not accept the pull request's current state",
  reconnecting: 'the GitHub event stream is reconnecting',
} as const;

export type GithubSourceFailure = keyof typeof GITHUB_SOURCE_FAILURES;

export class GithubSourceError extends Error {
  constructor(readonly reason: GithubSourceFailure) {
    super(GITHUB_SOURCE_FAILURES[reason]);
    this.name = 'GithubSourceError';
  }
}

export const githubSourceFailure = (error: unknown): GithubSourceFailure =>
  error instanceof GithubSourceError ? error.reason : 'read-failed';

/** Names a failed gh run from its spawn error code and stderr. At the task
 * limit the fork itself fails, or gh starts and Go cannot create a thread. */
export function classifyGhFailure(
  code: unknown,
  stderr: string,
): GithubSourceFailure {
  if (
    code === 'EAGAIN' ||
    code === 'ENOMEM' ||
    /failed to create new OS thread|newosproc|pthread_create failed|cannot allocate memory|out of memory/iu.test(
      stderr,
    )
  )
    return 'host-limit';
  if (code === 'ENOENT') return 'gh-missing';
  if (/subscriptions are not enabled/iu.test(stderr)) return 'not-enabled';
  if (/subscription limit exceeded/iu.test(stderr)) return 'subscription-limit';
  if (/rate limit/iu.test(stderr)) return 'rate-limited';
  if (/gh auth login|HTTP 401|bad credentials/iu.test(stderr))
    return 'gh-signed-out';
  if (/HTTP 404/u.test(stderr)) return 'not-found';
  return 'gh-failed';
}
