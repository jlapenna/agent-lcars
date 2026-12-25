import 'server-only';

import type { CliSessionDoc } from '@agent-lcars/telemetry';

import { sessionReferencesItemNumber } from './claimed-idle';
import {
  type CliSession,
  type CliSessionsResult,
  getCliSessions,
  getPullRequestAuthorSessions,
  type PullRequestAuthorship,
  toCliSession,
} from './cli-sessions';
import { type HandoffStore, handoffStore } from './handoff-store';
import { readSessionDoc } from './work-sessions';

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
  /** The handoff records (docs/lifecycle-systems.md, "Local and fleet
   * handoff"). Absent in tests that exercise matching alone. */
  handoffs?: HandoffStore;
  /** One CLI session by id, for a session that took an anchor over from a
   * checkout the repository's telemetry read does not cover. Throws when
   * telemetry cannot be read; `undefined` is "no such session". */
  cliSession?: (sessionId: string) => Promise<CliSession | undefined>;
}

/** An anchor's interactive sessions, as {@link readAnchorSessions} finds
 * them. */
export interface AnchorSessionsResult extends CliSessionsResult {
  /** The session that took the anchor over, when its telemetry could not
   * be read: it is not in `sessions`, and may still be working. */
  takeoverUnverified?: string;
  /** The handoff records could not be read, so `sessions` is telemetry
   * alone: a session that took the anchor over may be missing from it. */
  handoffsUnread?: true;
}

/** The production {@link AnchorSessionReads}. */
export const anchorSessionReads: AnchorSessionReads = {
  cliSessions: (repo) => getCliSessions({ repo }),
  pullRequestAuthors: (pullRequest) =>
    getPullRequestAuthorSessions(pullRequest),
  handoffs: handoffStore,
  // The strict read: a failure must not read as "no such session", which
  // would drop a session that took the anchor over.
  cliSession: async (sessionId) => {
    const doc = await readSessionDoc(sessionId);
    return doc?.source === 'cli'
      ? toCliSession(doc as CliSessionDoc, new Date().toISOString())
      : undefined;
  },
};

/** Whether a session is working, as the owner verdict counts it. */
const active = (session: CliSession) =>
  session.liveness === 'live' || session.liveness === 'idle';

/**
 * Applies the handoff records to the sessions found on an anchor
 * (docs/lifecycle-systems.md, "Local and fleet handoff"): the session that
 * took the anchor over counts whatever its branch, and a session that gave
 * the work to the fleet does not count. A release covers the anchor itself
 * and the pull requests built on what was handed off: one that holds the
 * recorded commit, or one in the anchor's repository whose head is the
 * recorded branch. The anchor's own record is the newest word, so a session
 * that took the anchor over is not released by an older record.
 *
 * Returns the session that took the anchor over when its telemetry could
 * not be read: it may still be working, so the caller must not treat the
 * anchor as free.
 */
async function applyHandoffs(
  reads: AnchorSessionReads,
  anchor: { repo: string; issue: number },
  sessions: Map<string, CliSession>,
  telemetry: readonly CliSession[],
  pullRequest: { commits?: readonly string[]; headBranch?: string },
): Promise<string | undefined> {
  const { handoffs } = reads;
  if (handoffs === undefined) return undefined;
  const record = await handoffs.get({ kind: 'github', ...anchor });
  const tookOver = record?.to === 'session' ? record.sessionId : undefined;
  let unverified: string | undefined;
  if (tookOver !== undefined && !sessions.has(tookOver)) {
    let taker = telemetry.find(({ sessionId }) => sessionId === tookOver);
    if (taker === undefined) {
      try {
        taker = await reads.cliSession?.(tookOver);
      } catch {
        unverified = tookOver;
      }
    }
    if (taker) sessions.set(taker.sessionId, taker);
  }
  if (record?.to === 'fleet') sessions.delete(record.sessionId);
  const candidates = [...sessions.values()].filter(
    (session) => active(session) && session.sessionId !== tookOver,
  );
  const repo = anchor.repo.toLowerCase();
  await Promise.all(
    candidates.map(async ({ sessionId }) => {
      const released = (await handoffs.forSession(sessionId)).some(
        (given) =>
          given.to === 'fleet' &&
          ((given.sha !== undefined &&
            pullRequest.commits?.includes(given.sha) === true) ||
            (given.branch !== undefined &&
              given.branch === pullRequest.headBranch &&
              given.anchor.kind === 'github' &&
              given.anchor.repo.toLowerCase() === repo)),
      );
      if (released) sessions.delete(sessionId);
    }),
  );
  return unverified;
}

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
 * it (`sessionReferencesItemNumber`, or `alsoMatches`), adjusted by the
 * handoff records (`applyHandoffs`). `lcars work owner` and
 * automatic PR remediation both read ownership here, so they cannot
 * disagree about who holds a pull request.
 */
export async function readAnchorSessions(
  reads: AnchorSessionReads,
  anchor: { repo: string; issue: number },
  {
    authorship,
    alsoMatches = () => false,
    headBranch,
  }: {
    authorship?: PullRequestAuthorship;
    alsoMatches?: (session: CliSession) => boolean;
    /** A pull request's head branch, when the caller read it. */
    headBranch?: string;
  } = {},
): Promise<AnchorSessionsResult> {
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
  // Unreadable records leave the sessions as telemetry found them, with a
  // warning: a live author keeps counting, so nothing races its commits.
  // A session that took the anchor over may be missing, which the caller
  // is told.
  const handoffWarnings: string[] = [];
  let takeoverUnverified: string | undefined;
  let handoffsUnread = false;
  // Applied to a copy, used only once every record was read: one that
  // was read before another failed must not drop a session either.
  let listed = sessions;
  try {
    const applied = new Map(sessions);
    takeoverUnverified = await applyHandoffs(
      reads,
      anchor,
      applied,
      telemetry.sessions,
      { commits: authorship?.commits, headBranch },
    );
    listed = applied;
    if (takeoverUnverified !== undefined)
      handoffWarnings.push(
        `Session ${takeoverUnverified} took this over, but its telemetry could not be read.`,
      );
  } catch (error) {
    handoffsUnread = true;
    handoffWarnings.push(
      `Handoff records unavailable (${error instanceof Error ? error.message : String(error)}).`,
    );
  }
  return {
    sessions: [...listed.values()].sort((a, b) =>
      b.lastActivityAt.localeCompare(a.lastActivityAt),
    ),
    warnings: [
      ...new Set([
        ...telemetry.warnings,
        ...(authors?.warnings ?? []),
        ...handoffWarnings,
      ]),
    ],
    ...(takeoverUnverified !== undefined && { takeoverUnverified }),
    ...(handoffsUnread && { handoffsUnread }),
  };
}
