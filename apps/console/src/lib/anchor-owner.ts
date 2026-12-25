import 'server-only';

import {
  issueSourceKey,
  type TrackerIssue,
} from '@agent-lcars/dispatch-contracts';
import { type Task, type TaskId, taskKey } from '@agent-lcars/orchestrator';
import { isActiveLiveness } from '@agent-lcars/telemetry';
import type { anchorOwnerSchema } from '@agent-lcars/work';
import { toItemView } from '@agent-lcars/work/derive';
import type { z } from 'zod';

import { readAnchorSessions } from './anchor-sessions';
import type {
  CliSession,
  CliSessionsResult,
  PullRequestAuthorship,
} from './cli-sessions';
import { readHandoffView } from './handoffs';
import { issueReferenceForTask, readSourceWorkBinding } from './issue-trackers';
import { withItemRunIssues } from './item-run-issues';
import type { OrchestratorRouteDeps } from './orchestrator-routes';
import { PrRemediationGraphqlError } from './pr-remediation-observability';
import type { WorkContext } from './work-mint';

/** The handler's side of the contract: `z.input`, because oRPC validates the
 *  returned value through the output schema (which fills defaults). */
type AnchorOwner = z.input<typeof anchorOwnerSchema>;

function isActive(session: CliSession): boolean {
  return isActiveLiveness(session.liveness);
}

/** Whether the session runs in the anchor's repository. A pull request's
 *  author may run elsewhere; its host, branch, title and status describe
 *  work the caller's repository binding does not cover. */
function inRepository(session: CliSession, repo: string): boolean {
  return (
    session.repo !== undefined &&
    `${session.repo.owner}/${session.repo.name}`.toLowerCase() ===
      repo.toLowerCase()
  );
}

function toOwnerSession(
  session: CliSession,
  repo: string | undefined,
): AnchorOwner['cliSessions'][number] {
  const scoped = repo === undefined || inRepository(session, repo);
  return {
    sessionId: session.sessionId,
    agent: session.agent,
    liveness: session.liveness,
    ...(!scoped || session.host === undefined ? {} : { host: session.host }),
    ...(!scoped || session.branch === undefined
      ? {}
      : { branch: session.branch }),
    ...(session.pr === undefined ? {} : { pr: session.pr }),
    ...(!scoped || session.title === undefined ? {} : { title: session.title }),
    ...(!scoped || session.status === undefined
      ? {}
      : { status: session.status }),
    startedAt: session.startedAt,
    lastActivityAt: session.lastActivityAt,
  };
}

/**
 * Who Console says is working one GitHub anchor (#2502), read from what
 * Console already holds and nothing else: the orchestrator task's live-run
 * mutex and run history, the fleet sessions recorded for that run, and the
 * interactive sessions `readAnchorSessions` finds on the anchor -- the
 * sessions that wrote it, when it is a pull request, plus CLI session
 * telemetry matched by `sessionReferencesItemNumber` (the matcher the
 * Work's claimed-idle section uses). A live run wins over an
 * interactive session because the run holds the task's mutex; both are
 * still reported as evidence.
 */
type OwnerContext = Pick<
  WorkContext,
  | 'sessionsFor'
  | 'now'
  | 'cliSessions'
  | 'pullRequestAuthors'
  | 'handoffs'
  | 'cliSession'
> & {
  runtime: Pick<OrchestratorRouteDeps, 'store' | 'readPullRequestReviewState'>;
};

/** `sessions` is the read already under way for the anchor's repository;
 *  `matches` narrows it once the task is known. */
async function readTaskOwner(
  context: OwnerContext,
  taskId: TaskId | undefined,
  sessions: Promise<CliSessionsResult>,
  matches: (session: CliSession, task?: Task) => boolean = () => true,
  repo?: string,
): Promise<Omit<AnchorOwner, 'anchor'>> {
  const [versioned, cli] = await Promise.all([
    taskId ? context.runtime.store.readTask(taskId) : undefined,
    sessions,
  ]);
  let task: AnchorOwner['task'];
  if (versioned && taskId) {
    const runs = await context.runtime.store.listRuns(taskId);
    const item = toItemView({
      workId: taskKey(taskId),
      task: versioned.task,
      runs,
    });
    const { activeRunId } = versioned.task;
    const selected =
      item.runs.find((candidate) => candidate.runId === activeRunId) ??
      item.runs.at(-1);
    const [run] = selected
      ? await withItemRunIssues(
          context.runtime.store,
          [selected],
          runs.filter(({ runId }) => runId === selected.runId),
        )
      : [];
    task = {
      state: item.state,
      pipeline: item.spec.pipeline,
      runCount: versioned.task.runCount,
      ...(activeRunId === undefined ? {} : { activeRunId }),
      updatedAt: versioned.task.updatedAt,
      ...(run ? { run } : {}),
      runSessions: run ? await context.sessionsFor([run.runId]) : [],
    };
  }
  const matching = cli.sessions.filter((session) =>
    matches(session, versioned?.task),
  );
  return {
    observedAt: context.now().toISOString(),
    verdict:
      task?.state === 'running'
        ? 'fleet-run'
        : matching.some(isActive)
          ? 'interactive-session'
          : 'none',
    complete: cli.warnings.length === 0,
    warnings: cli.warnings,
    ...(task ? { task } : {}),
    cliSessions: [
      ...matching.filter(isActive),
      ...matching.filter((session) => !isActive(session)),
    ].map((session) => toOwnerSession(session, repo)),
  };
}

/** A pull-request anchor's live review-object state (#3706), or nothing for
 *  an issue. A failed read is a warning, never an ownership failure. */
async function readPullRequestReviews(
  context: OwnerContext,
  anchor: { repo: string; issue: number },
): Promise<
  Pick<AnchorOwner, 'pullRequest'> & {
    warning?: string;
    authorship?: PullRequestAuthorship;
    headBranch?: string;
  }
> {
  const read = context.runtime.readPullRequestReviewState;
  if (read === undefined) return {};
  try {
    const projection =
      await context.runtime.store.readGithubAnchorProjection(anchor);
    if (projection?.kind === 'issue') return {};
    const state = await read(anchor, { includePausedReviewWait: true });
    // Copy only the fields the owner contract declares: its output schema is
    // strict, so a field the reader adds for another caller (`fork`, #3728)
    // must not fail every pull-request owner read.
    return state === null
      ? {}
      : {
          pullRequest: {
            head: state.head,
            state: state.state,
            reviewDecision: state.reviewDecision,
            lcarsVerdict: state.lcarsVerdict,
            ...(state.pausedReviewWait === undefined
              ? {}
              : { pausedReviewWait: state.pausedReviewWait }),
            approvedBy: state.approvedBy,
            complete: state.complete,
          },
          authorship: state.authorship,
          ...(state.headBranch && { headBranch: state.headBranch }),
        };
  } catch (error) {
    // An issue number answers the pull-request query with NOT_FOUND.
    if (
      error instanceof PrRemediationGraphqlError &&
      error.types.includes('NOT_FOUND')
    )
      return {};
    return {
      warning: `pull request review state unavailable: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

export async function readAnchorOwner(
  context: OwnerContext,
  anchor: { repo: string; issue: number },
): Promise<AnchorOwner> {
  // The pull request's own commits name its authors, so its state is read
  // first and the session match waits on it.
  const pullRequestReviews = readPullRequestReviews(context, anchor);
  let handoffWarning: string | undefined;
  const [ownership, reviews, handoff] = await Promise.all([
    readTaskOwner(
      context,
      anchor,
      pullRequestReviews.then(({ authorship, headBranch }) =>
        readAnchorSessions(context, anchor, { authorship, headBranch }),
      ),
      undefined,
      anchor.repo,
    ),
    pullRequestReviews,
    // `readAnchorSessions` reads the record itself for the verdict; this
    // read describes it. A failure here leaves the answer without its
    // `handoff`, which is said and makes it incomplete.
    readHandoffView(
      context,
      { kind: 'github', ...anchor },
      { repo: anchor.repo },
      (error) => {
        // The wording `readAnchorSessions` uses, so one failure is said once.
        handoffWarning = `Handoff records unavailable (${error instanceof Error ? error.message : String(error)}).`;
      },
    ),
  ]);
  const warnings = [reviews.warning, handoffWarning].filter(
    (warning) => warning !== undefined,
  );
  return {
    anchor,
    ...ownership,
    ...(handoff && { handoff }),
    // A failed read may hide the live author, so nobody-found is not final.
    ...(warnings.length === 0
      ? {}
      : {
          complete: false,
          warnings: [...new Set([...ownership.warnings, ...warnings])],
        }),
    ...(reviews.pullRequest === undefined
      ? {}
      : { pullRequest: reviews.pullRequest }),
  };
}

export async function readTrackerIssueOwner(
  context: OwnerContext,
  issue: TrackerIssue,
  repository: string,
): Promise<AnchorOwner> {
  const reference = issue.reference;
  if (reference.tracker === 'github')
    return {
      ...(await readAnchorOwner(context, reference)),
      anchor: reference,
      identifier: issue.identifier,
      repository,
    };
  const binding = await readSourceWorkBinding(context.runtime.store, reference);
  const workId = binding?.workId;
  if (binding) {
    const bound = issueReferenceForTask(binding.task);
    if (!bound || issueSourceKey(bound) !== issueSourceKey(reference))
      throw new Error('Issue source binding does not match stored Work');
  }
  const identifier = issue.identifier.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
  const branchReference = new RegExp(
    `(?:^|[^a-z0-9])${identifier}(?:[^a-z0-9]|$)`,
    'iu',
  );
  const [owner = '', name = ''] = repository.split('/');
  const ownership = await readTaskOwner(
    context,
    workId ? { workId } : undefined,
    context.cliSessions({ owner, name }),
    (session, task) => {
      if (
        !session.repo ||
        `${session.repo.owner}/${session.repo.name}`.toLowerCase() !==
          repository.toLowerCase()
      )
        return false;
      return (
        (session.pr !== undefined &&
          task?.delivery?.number === session.pr.number) ||
        (session.branch !== undefined && branchReference.test(session.branch))
      );
    },
  );
  return {
    anchor: reference,
    identifier: issue.identifier,
    repository,
    ...(workId ? { workId } : {}),
    ...ownership,
  };
}
