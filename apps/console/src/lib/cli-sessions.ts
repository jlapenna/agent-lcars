import 'server-only';

import { logger } from '@agent-lcars/logging';
import type {
  CliSessionDoc,
  SessionAgent,
  SessionBlock,
  SessionDoc,
  SessionLiveness,
  SessionPlan,
  SessionRepository,
  SessionStopFailure,
} from '@agent-lcars/telemetry';
import {
  displayLiveness,
  totalTokens,
  watchableHerdrPaneId,
} from '@agent-lcars/telemetry';
import {
  getAgentTelemetryReaderFirestore,
  listSessionDocs,
  MAX_LIST_LIMIT,
} from '@agent-lcars/telemetry/server';

import type { WatchedRepo } from './watched-repo';

/** Sessions with no activity in this window don't render at all - the
 * telemetry collection keeps one doc per session forever, and the dashboard
 * is a "what's happening" surface, not a session archive. */
const ACTIVE_WINDOW_HOURS = 24;

/** The anchor-owner query's wider window (see `getCliSessions`'s
 * `exhaustive`). Exported so its contract can name the bound. */
export const OWNER_WINDOW_HOURS = 72;

export interface JoinedPr {
  number: number;
  url: string;
}

export interface CliSession {
  sessionId: string;
  liveness: SessionLiveness;
  /** What a blocked session waits for, and since when. */
  blocked?: SessionBlock;
  /** The session's last turn ended in an error. */
  stopFailure?: SessionStopFailure;
  /** Explicit adapter identity from the persisted session contract. */
  agent: SessionAgent;
  host?: string;
  branch?: string;
  worktree?: string;
  /** The session's herdr terminal on `host`; the join key, with `host`, for
   * its live view (`sessionLiveViewUrl`). Absent once the session has
   * recorded its end (`watchableHerdrPaneId`). */
  herdrPaneId?: string;
  model?: string;
  turns: number;
  /** Cost-weighted token equivalent; see {@link totalTokens}. */
  totalTokens: number;
  title?: string;
  /** Agent-declared "what it's doing right now" (#1257) - see `SessionRow`
   * (session-archive.ts) for the same fields on the archive's view-model;
   * `statusUpdatedAt` is the declaring envelope's own `updatedAt`, not
   * `lastActivityAt`. */
  status?: string;
  statusUpdatedAt?: string;
  startedAt: string;
  lastActivityAt: string;
  pr?: JoinedPr;
  /** Filenames shared under this session's share dir on `host` - only
   * meaningful together with `host` (the join key for the share URL). */
  artifacts?: string[];
  /** Undefined for docs written before Phase 0's `repo` field existed. */
  repo?: WatchedRepo;
  /** Repositories this session names through deliverable evidence the hook
   * gate already allowlisted (qualified and publication PR refs). A host-scoped
   * session has no checkout to vouch for a `repo`, but these refs let a
   * repository-scoped console view still find it. Deduplicated case-insensitively
   * by owner/name; visibility only, never attribution. */
  relatedRepos?: WatchedRepo[];
  plan?: Pick<
    SessionPlan,
    | 'format'
    | 'title'
    | 'totalSteps'
    | 'completedSteps'
    | 'inProgressSteps'
    | 'failedSteps'
    | 'skippedSteps'
  >;
}

/** The given spelling first, then its lowercase form when different. */
function repoSpellings(repo: SessionRepository): SessionRepository[] {
  const lower = {
    owner: repo.owner.toLowerCase(),
    name: repo.name.toLowerCase(),
  };
  return lower.owner === repo.owner && lower.name === repo.name
    ? [repo]
    : [repo, lower];
}

/** The repositories a session names through deliverable evidence the hook
 * already allowlisted for a host-scoped session — the qualified and publication
 * PR refs. These survive the gate precisely because each one names an
 * allowlisted repository, so a repository-scoped console view can find a
 * session that has no checkout to vouch for its own `repo`. Deduplicated; an
 * empty list is omitted. Never a substitute for `repo`: it asserts no checkout
 * identity and carries no spend or anchor-owner attribution. */
function relatedReposFrom(doc: CliSessionDoc): WatchedRepo[] {
  const refs = [
    ...(doc.deliverables?.qualifiedPRs ?? []),
    ...(doc.deliverables?.publicationCandidates ?? []),
  ];
  const seen = new Set<string>();
  const repos: WatchedRepo[] = [];
  for (const ref of refs) {
    const key = `${ref.repo.owner.toLowerCase()}/${ref.repo.name.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    repos.push({ owner: ref.repo.owner, name: ref.repo.name });
  }
  return repos;
}

/** One stored CLI session as the Console shows it at `now`. */
export function toCliSession(doc: CliSessionDoc, now: string): CliSession {
  const relatedRepos = relatedReposFrom(doc);
  return {
    sessionId: doc.sessionId,
    // Recomputed at read time: the stored value is only as fresh as the
    // watcher's last write (see displayLiveness).
    liveness: displayLiveness(
      doc.liveness,
      doc.lastActivityAt,
      now,
      doc.observedAt,
    ),
    agent: doc.agent,
    host: doc.host,
    branch: doc.branch,
    worktree: doc.worktree,
    herdrPaneId: watchableHerdrPaneId(doc),
    model: doc.model,
    turns: doc.turns,
    totalTokens: totalTokens(doc.tokens),
    title: doc.title,
    status: doc.status,
    blocked: doc.blocked,
    stopFailure: doc.stopFailure,
    statusUpdatedAt: doc.statusUpdatedAt,
    startedAt: doc.startedAt,
    lastActivityAt: doc.lastActivityAt,
    artifacts: doc.artifacts,
    repo: doc.repo,
    ...(relatedRepos.length > 0 && { relatedRepos }),
    ...(doc.plan && {
      plan: {
        format: doc.plan.format,
        ...(doc.plan.title && { title: doc.plan.title }),
        totalSteps: doc.plan.totalSteps,
        completedSteps: doc.plan.completedSteps,
        inProgressSteps: doc.plan.inProgressSteps,
        failedSteps: doc.plan.failedSteps,
        skippedSteps: doc.plan.skippedSteps,
      },
    }),
  };
}

/** The session's own transcript already names the PRs it touched - use that
 * before ever asking GitHub. The newest PR number wins. A PR number is only
 * unique inside a repository, so legacy docs without `repo` must not turn it
 * into a guessed URL. */
function prFromDeliverables(doc: CliSessionDoc): JoinedPr | undefined {
  const prNumbers = doc.deliverables?.prNumbers;
  if (!doc.repo || !prNumbers || prNumbers.length === 0) return undefined;
  const number = prNumbers[prNumbers.length - 1];
  return {
    number,
    url: `https://github.com/${doc.repo.owner}/${doc.repo.name}/pull/${number}`,
  };
}

/**
 * The sessions that hold their herdr pane: for each pane, the one seen in it
 * most recently.
 *
 * A terminal outlives its sessions. One that died without recording its end
 * stays `idle` for an hour and still names the pane, while the next session
 * started there names it too; so does every session after a herdr-core
 * restart hands the same addresses out again. Both links would open the
 * same pane, which now shows only the newer session.
 *
 * "Seen" is the later of a session's last activity and its last observation,
 * so a session resumed a moment ago holds the pane before it has taken a
 * turn. Sessions that have recorded their end count as well: one that left
 * the pane cleanly still took it from whoever was there before, and no
 * older session gets the link back.
 */
function paneHolders(docs: readonly CliSessionDoc[]): Set<string> {
  const latest = new Map<string, { sessionId: string; seenAt: string }>();
  for (const doc of docs) {
    if (!doc.herdrPaneId) continue;
    const pane = `${doc.host ?? ''}\u0000${doc.herdrPaneId}`;
    const seenAt =
      doc.observedAt !== undefined && doc.observedAt > doc.lastActivityAt
        ? doc.observedAt
        : doc.lastActivityAt;
    const holder = latest.get(pane);
    if (!holder || seenAt > holder.seenAt) {
      latest.set(pane, { sessionId: doc.sessionId, seenAt });
    }
  }
  return new Set([...latest.values()].map((holder) => holder.sessionId));
}

export interface CliSessionsResult {
  sessions: CliSession[];
  /** Human-readable notes when the store or a join degraded instead of
   * crashing (e.g. no telemetry infra reachable - PRD item 16). */
  warnings: string[];
}

/**
 * Fetches recently-active `source: 'cli'` session docs from the
 * agent-telemetry store. A PR link comes only from the session's recorded
 * deliverable; the Bridge never enumerates GitHub to infer one.
 *
 * A recorded deliverable never overrides liveness. CLI sessions are commonly
 * long-lived or resumed for later work, so a merged PR only describes one
 * thing the session produced; it does not prove that the still-running
 * process has ended. The watcher/process signals remain authoritative.
 *
 * A store-level failure (e.g. no telemetry infra reachable) degrades to an
 * empty list rather than crashing the dashboard.
 *
 * Every read is restricted to CLI docs at the store maximum, and a full store
 * page is disclosed as incomplete, never reported as an exact count.
 * `exhaustive` is for fleet readouts: it uses the wider owner window.
 *
 * `repo` is for the anchor-owner query (`anchor-owner.ts`), where a session
 * missing from the list reads as "nobody is working this". It reads only
 * that repository's `source: 'cli'` docs, filtered in Firestore on the
 * persisted `repo.owner`/`repo.name` fields (index
 * `sessions_source_repo_last_activity` in infra/terraform/main.tf), so other
 * repositories' and host-scoped sessions cannot fill the page. It covers a
 * wider {@link OWNER_WINDOW_HOURS} window (a session can stay `live`/`idle`
 * long after its last turn while it waits on CI or review), at the store's
 * maximum page, with no render cap, and still reports a full page as a
 * warning because it may have been truncated. GitHub names are
 * case-insensitive and the writer persists the spelling its git remote
 * reported, so the given spelling and its lowercase form are both read.
 */
export async function getCliSessions(
  options: { repo?: SessionRepository; exhaustive?: boolean } = {},
): Promise<CliSessionsResult> {
  const now = new Date();
  const { docs, warnings } = await listCliSessionDocs(options, now);
  const nowIso = now.toISOString();
  const holders = paneHolders(docs);
  const sessions = docs.map((doc) => {
    const { herdrPaneId, ...session } = toCliSession(doc, nowIso);
    const pr = prFromDeliverables(doc);
    return {
      ...session,
      ...(herdrPaneId && holders.has(doc.sessionId) ? { herdrPaneId } : {}),
      ...(pr === undefined ? {} : { pr }),
    };
  });

  sessions.sort((a, b) => b.lastActivityAt.localeCompare(a.lastActivityAt));
  return { sessions, warnings };
}

/** The docs behind {@link getCliSessions}, newest activity first. */
async function listCliSessionDocs(
  {
    repo,
    exhaustive = false,
  }: { repo?: SessionRepository; exhaustive?: boolean },
  now: Date,
): Promise<{ docs: CliSessionDoc[]; warnings: string[] }> {
  const windowHours =
    repo === undefined && !exhaustive
      ? ACTIVE_WINDOW_HOURS
      : OWNER_WINDOW_HOURS;
  const activeSince = new Date(
    now.getTime() - windowHours * 60 * 60 * 1000,
  ).toISOString();

  let docs: CliSessionDoc[];
  const warnings: string[] = [];
  try {
    const firestore = await getAgentTelemetryReaderFirestore();
    let recentDocs: SessionDoc[];
    if (repo === undefined) {
      // CLI docs only, at the store maximum: a smaller all-source page let
      // runner sessions crowd CLI sessions out of the window.
      recentDocs = await listSessionDocs(firestore, {
        activeSince,
        source: 'cli',
        limit: MAX_LIST_LIMIT,
      });
      if (recentDocs.length >= MAX_LIST_LIMIT) {
        warnings.push(
          `CLI session listing hit the ${MAX_LIST_LIMIT}-session page limit and may be incomplete.`,
        );
      }
    } else {
      const pages = await Promise.all(
        repoSpellings(repo).map((spelling) =>
          listSessionDocs(firestore, {
            activeSince,
            source: 'cli',
            repo: spelling,
            limit: MAX_LIST_LIMIT,
          }),
        ),
      );
      if (pages.some((page) => page.length >= MAX_LIST_LIMIT)) {
        warnings.push(
          `CLI session listing hit the ${MAX_LIST_LIMIT}-session page limit and may be incomplete.`,
        );
      }
      const byId = new Map(
        pages.flat().map((doc) => [doc.sessionId, doc] as const),
      );
      recentDocs = [...byId.values()].sort((a, b) =>
        b.lastActivityAt.localeCompare(a.lastActivityAt),
      );
    }
    docs = recentDocs.filter(
      (doc): doc is CliSessionDoc => doc.source === 'cli',
    );
  } catch (error) {
    logger.error('agent-lcars: failed to list CLI sessions:', error);
    return {
      docs: [],
      warnings: ['CLI sessions unavailable (agent-telemetry store failed).'],
    };
  }
  return { docs, warnings };
}

/** A commit SHA as `git commit` prints it: abbreviated or full. */
const RECORDED_COMMIT_SHA = /^[0-9a-f]{7,40}$/iu;

/** What a pull request itself records about who wrote it. */
export interface PullRequestAuthorship {
  /** `owner/name`. */
  repo: string;
  number: number;
  /** Full SHAs of the pull request's commits. */
  commits: readonly string[];
  /** Claude Code sessions named by a `Claude-Session:` trailer on one of
   * those commits or by the session link in the description. */
  claudeSessions: readonly string[];
}

/**
 * Whether a session wrote a pull request, by evidence both sides record
 * exactly: the pull request names the session, the session recorded making
 * one of its commits, or the session recorded publishing it. The session's
 * working directory and branch play no part, so a session that works from
 * the primary checkout, a sibling worktree or another repository's checkout
 * still matches, as does one that has opened other pull requests since.
 */
export function sessionAuthoredPullRequest(
  doc: Pick<CliSessionDoc, 'deliverables'>,
  pr: PullRequestAuthorship,
): boolean {
  const deliverables = doc.deliverables;
  if (deliverables === undefined) return false;
  const { claudeSessionId, commitShas } = deliverables;
  if (
    claudeSessionId !== undefined &&
    pr.claudeSessions.includes(claudeSessionId)
  )
    return true;
  if (
    commitShas?.some((recorded) => {
      // A stored value that is not an abbreviated SHA would prefix-match
      // every commit.
      if (!RECORDED_COMMIT_SHA.test(recorded)) return false;
      const prefix = recorded.toLowerCase();
      return pr.commits.some((commit) =>
        commit.toLowerCase().startsWith(prefix),
      );
    })
  )
    return true;
  const key = `${pr.repo}#${pr.number}`.toLowerCase();
  // Only a literal publication counts: a candidate can be a PR URL a
  // compound command merely looked up.
  return (deliverables.qualifiedPRs ?? []).some(
    (ref) =>
      `${ref.repo.owner}/${ref.repo.name}#${ref.number}`.toLowerCase() === key,
  );
}

/**
 * The CLI sessions that wrote a pull request
 * ({@link sessionAuthoredPullRequest}), newest first, each listed under
 * that pull request. Every repository's recent sessions are read: the
 * author's telemetry reports the checkout it runs in, which is often not
 * the pull request's repository. A failed or possibly truncated read is a
 * warning, as in {@link getCliSessions}.
 */
export async function getPullRequestAuthorSessions(
  pr: PullRequestAuthorship,
): Promise<CliSessionsResult> {
  const now = new Date();
  const { docs, warnings } = await listCliSessionDocs({}, now);
  const nowIso = now.toISOString();
  return {
    sessions: docs
      .filter((doc) => sessionAuthoredPullRequest(doc, pr))
      .map((doc) => ({
        ...toCliSession(doc, nowIso),
        pr: {
          number: pr.number,
          url: `https://github.com/${pr.repo}/pull/${pr.number}`,
        },
      })),
    warnings,
  };
}
