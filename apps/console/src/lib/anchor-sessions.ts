import 'server-only';

import { sessionReferencesItemNumber } from './claimed-idle';
import {
  type CliSession,
  type CliSessionsResult,
  getCliSessions,
  getPullRequestAuthorSessions,
  type PullRequestAuthorship,
} from './cli-sessions';

/** The reads that find the interactive sessions on a GitHub anchor. */
export interface AnchorSessionReads {
  /** One repository's recent CLI session telemetry
   * (`getCliSessions({ repo })`). A failed or possibly truncated read is
   * reported in `warnings`. */
  cliSessions: (repo: {
    owner: string;
    name: string;
  }) => Promise<CliSessionsResult>;
  /** The CLI sessions that wrote a pull request
   * (`getPullRequestAuthorSessions`), live or not. Absent in tests that
   * exercise telemetry matching alone. */
  pullRequestAuthors?: (
    pullRequest: PullRequestAuthorship,
  ) => Promise<CliSessionsResult>;
}

/** The production {@link AnchorSessionReads}. */
export const anchorSessionReads: AnchorSessionReads = {
  cliSessions: (repo) => getCliSessions({ repo }),
  pullRequestAuthors: (pullRequest) =>
    getPullRequestAuthorSessions(pullRequest),
};

const CLAUDE_SESSION_TRAILER =
  /^Claude-Session:[ \t]*https:\/\/claude\.ai\/code\/(session_[A-Za-z0-9_-]+)[ \t]*$/gmu;
const CLAUDE_SESSION_LINK =
  /^(?:Claude-Session:[ \t]*)?https:\/\/claude\.ai\/code\/(session_[A-Za-z0-9_-]+)[ \t]*$/gmu;

/**
 * What a pull request records about who wrote it (#3906): its commits, and
 * the Claude Code sessions named by a `Claude-Session:` trailer on a commit
 * or by the session link Claude Code ends a description with. Commits keep
 * naming their author after a later push or an edited description.
 */
export function pullRequestAuthorship(
  anchor: { repo: string; issue: number },
  pullRequest: {
    body?: string | null;
    commits: readonly { oid: string; message?: string | null }[];
  },
): PullRequestAuthorship {
  const claudeSessions = new Set<string>();
  for (const commit of pullRequest.commits) {
    for (const [, id] of (commit.message ?? '')
      .replaceAll('\r', '')
      .matchAll(CLAUDE_SESSION_TRAILER))
      claudeSessions.add(id);
  }
  for (const [, id] of (pullRequest.body ?? '')
    .replaceAll('\r', '')
    .matchAll(CLAUDE_SESSION_LINK))
    claudeSessions.add(id);
  return {
    repo: anchor.repo,
    number: anchor.issue,
    commits: pullRequest.commits.map((commit) => commit.oid),
    claudeSessions: [...claudeSessions],
  };
}

/**
 * The interactive CLI sessions working one GitHub anchor, newest first and
 * whatever their liveness: those that wrote it, when it is a pull request
 * whose `authorship` the caller read, and those whose telemetry references
 * it (`sessionReferencesItemNumber`, or `alsoMatches`). `lcars work owner`
 * and automatic PR remediation both read ownership here, so they cannot
 * disagree about who holds a pull request.
 */
export async function readAnchorSessions(
  reads: AnchorSessionReads,
  anchor: { repo: string; issue: number },
  {
    authorship,
    alsoMatches = () => false,
  }: {
    authorship?: PullRequestAuthorship;
    alsoMatches?: (session: CliSession) => boolean;
  } = {},
): Promise<CliSessionsResult> {
  const [owner = '', name = ''] = anchor.repo.split('/');
  const item = { repo: { owner, name }, number: anchor.issue };
  const [telemetry, authors] = await Promise.all([
    reads.cliSessions(item.repo),
    authorship === undefined
      ? undefined
      : reads.pullRequestAuthors?.(authorship),
  ]);
  const sessions = new Map<string, CliSession>();
  for (const session of telemetry.sessions) {
    if (sessionReferencesItemNumber(session, item) || alsoMatches(session)) {
      sessions.set(session.sessionId, session);
    }
  }
  // An author is listed under the pull request asked about, not under the
  // newest one its telemetry names.
  for (const session of authors?.sessions ?? []) {
    sessions.set(session.sessionId, session);
  }
  return {
    sessions: [...sessions.values()].sort((a, b) =>
      b.lastActivityAt.localeCompare(a.lastActivityAt),
    ),
    warnings: [
      ...new Set([...telemetry.warnings, ...(authors?.warnings ?? [])]),
    ],
  };
}
