import 'server-only';

import type { IssueReference } from '@agent-lcars/dispatch-contracts';
import {
  formatAttemptId,
  parseRunGeneration,
  recordRunEvidence,
  REVIEWER_BOT_LOGIN,
} from '@agent-lcars/dispatch-contracts';
import { logger } from '@agent-lcars/logging';
import {
  canceledRunMaySaveCredential,
  usesCodexCredentials,
} from '@agent-lcars/orchestrator';
import {
  agentDependencyEntryId,
  type DeliveryBinding,
  deliveryWaiting,
  externalizeRunMessage,
  type GithubAnchor,
  isLive,
  isRefusal,
  isWorkAnchor,
  type Orchestrator,
  type OrchestratorStore,
  readFullRunMessage,
  readRunIssue,
  REVIEW_SUPERSEDED_SUMMARY,
  reviewRunAllowed,
  type Run,
  runRecoveryDeadline,
  type RunResult,
  type Task,
  taskKey,
} from '@agent-lcars/orchestrator';
import {
  type AgentRunStatus,
  CLAW_RUNTIME_PIPELINE,
  outcomeReferenceSchema,
  REPOSITORY_JOB_BRIEF_MAX_BYTES,
  repositoryJobJsonBytes,
  runsContract,
  storedClawWorkSpec,
  storedWorkPayloadSchema,
  workIdSchema,
  workPayloadSchema,
} from '@agent-lcars/work';
import { deriveItemState } from '@agent-lcars/work/derive';
import { OpenAPIHandler } from '@orpc/openapi/fetch';
import { implement, ORPCError } from '@orpc/server';
import { z } from 'zod';

import { missingAcceptanceIds, readAcceptance } from './acceptance';
import { readAgentDispatchSetting } from './agent-dispatch';
import { anchorTarget } from './anchor-target';
import { CODE_REVIEW_DISABLED_MESSAGE } from './code-review-control';
import { type CodexAuthStore, CodexAuthStoreError } from './codex-auth-store';
import {
  persistCodexCredential,
  releaseCodexCredentialLease,
  renewCodexCredentialLease,
  restoreCodexCredential,
} from './codex-credential-operations';
import { consoleUrl, isAdminGithubLogin } from './deployment';
import { missingFindingIds, readFindingReceipt } from './finding-receipt';
import {
  parseTriageReport,
  TRIAGE_DESCRIPTION,
  triageBriefContext,
} from './fleet-triage-work';
import type { GithubAnchorLifecycle } from './github-anchor-lifecycle';
import type {
  DispatchTokenProvider,
  ExpiringDispatchTokenProvider,
} from './github-app-tokens';
import { createDispatchTokenProvider } from './github-app-tokens';
import {
  createGithubClient,
  type GithubHttpError,
  isGithubHttpError,
} from './github-client';
import { formatGithubErrorDetail } from './github-error-detail';
import { dismissGithubReview } from './github-review-dismissal';
import { normalizeGraphqlActorLogin } from './graphql-actor';
import { humanAskFromHandoff } from './human-ask';
import { issueReferenceForTask, issueTracker } from './issue-trackers';
import { workAtRun } from './issue-work-brief';
import { resumedSessionAt } from './item-timeline';
import type { JobSecrets } from './job-secrets';
import { jobSecrets } from './job-secrets-runtime';
import { linearConfig, linearIssueInRepository } from './linear-config';
import type { DrainOutboxResult } from './orchestrator-dispatch';
import { recipeReportSummary } from './output-report';
import {
  DeliveryReadUnavailable,
  draftDeliveryBinding,
  draftDeliveryRequested,
  readyDeliveryBinding,
  ReadyDeliveryRefusal,
  unchangedDeliveryBinding,
  UnqualifiedDeliveryError,
} from './ready-delivery';
import {
  admitAgentRun,
  AgentAdmissionError,
  type AgentProfile,
  agentProfiles,
  agentRunBrief,
} from './repository-agent-runs';
import type { AgentStore } from './repository-agent-store';
import { repositoryAgentStore } from './repository-agents-runtime';
import {
  type JobProfile,
  renderJobArtifactInstructions,
} from './repository-job-definition';
import {
  appendRecipeInstructions,
  fileParameterRecipe,
} from './repository-job-recipe';
import { validateJobResult } from './repository-job-result';
import type { JobOccurrence } from './repository-job-store';
import type { RepositoryJobs } from './repository-jobs';
import { repositoryJobs } from './repository-jobs-runtime';
import {
  ReviewCompletionUnavailable,
  verifyReviewCompletion,
} from './review-completion';
import { readEffectiveReviewPolicy } from './review-policy';
import { endsWithPark, toClawRunResult, toRunResult } from './run-result';
import { hashRunToken, mintRunToken, runTokenMatches } from './run-token';
import { getWatchedRepos } from './watched-repos-config';
import type { WorkPrincipal } from './work-auth';
import { workForbiddenReason } from './work-authorization';
import { grantForPrincipal } from './work-grants';
import { sessionsForRuns } from './work-sessions';
import { refreshSlackWork } from './work-slack';
import { plannerMessage } from './workflow-directory';

// The telemetry document follows the session to its next run. Snapshot the
// evidence before releasing this claim, within a bounded best-effort read.
async function completionActivity(run: Run, read = sessionsForRuns) {
  if (
    run.queue?.sessionRestore?.status !== 'restored' ||
    !run.queue.providerProcessStartedAt
  )
    return undefined;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    const sessions = await Promise.race([
      read([run.runId]),
      new Promise<never[]>((resolve) => {
        timeout = setTimeout(() => resolve([]), 1500);
      }),
    ]);
    return resumedSessionAt(run, sessions);
  } catch {
    return undefined;
  } finally {
    clearTimeout(timeout);
  }
}

/** Whether a scheduled item's run still rests on its creator's grant: the run
 * with the start time, or its automatic retry or fallback, which carries none.
 * A later request was authorized for whoever made it, and so are the
 * successors of that run. */
async function onCreatorsAuthority(
  store: Pick<OrchestratorStore, 'listRuns'>,
  run: Run,
): Promise<boolean> {
  if (run.startAt !== undefined) return true;
  if (
    run.requestSource !== 'auto-retry' &&
    run.requestSource !== 'provider-fallback'
  )
    return false;
  const runs = await store.listRuns(run.task);
  return !runs.some(
    (earlier) =>
      earlier.requestSource === 'caller' && earlier.startAt === undefined,
  );
}

export interface RunsContext {
  deferScheduledDreams?: boolean;
  sessionsFor?: typeof sessionsForRuns;
  /** Set by the route from `Authorization: Bearer <token>` verbatim --
   *  unlike `WorkContext.principal`, never itself verified against Google/
   *  session auth: every run-token route below hashes it and compares
   *  against the claimed run's own `queue.tokenHash`. */
  bearerToken?: string;
  /** Set only when the bearer verified as a Google ID token (`claim`'s
   *  gate); `undefined` for a raw run-token bearer, which never resolves
   *  to a `WorkPrincipal`. */
  principal?: WorkPrincipal;
  store: OrchestratorStore;
  orchestrator: Orchestrator;
  tokens: DispatchTokenProvider;
  checkoutTokens: ExpiringDispatchTokenProvider;
  /** For runs whose job profile sets `readOnly: true`. */
  readOnlyCheckoutTokens?: ExpiringDispatchTokenProvider;
  reviewerTokens?: ExpiringDispatchTokenProvider;
  /** Read-only reviewer App tokens a brokered review run checks out with. */
  reviewerRunTokens?: ExpiringDispatchTokenProvider;
  /** Reviewer App tokens holding `contents: write`, used only for the
   *  `resolveReviewThread` mutation GitHub refuses without it (#4166). */
  reviewerThreadTokens?: ExpiringDispatchTokenProvider;
  /** GitHub transport for completion-time review checks (tests inject it). */
  githubFetch?: typeof fetch;
  /** This runner publishes its verdict, park and thread resolutions through
   *  the Console review routes, so its checkout cannot approve (#3595). */
  reviewerCheckoutV2?: boolean;
  draftHandoffV1?: boolean;
  codexAuth: CodexAuthStore;
  jobCredentials?: Pick<JobSecrets, 'github' | 'deliver' | 'refused'> &
    Partial<Pick<JobSecrets, 'readSet'>>;
  /** Same outbox drain every other mutating route reaches through
   *  `WorkContext.runtime.drain` (`work-router.ts`, `work-mint.ts`,
   *  `work-reply.ts`) -- `RunsContext` has no `runtime` object of its own
   *  (it is built from the pieces of `OrchestratorRouteDeps` this
   *  router's other routes already needed, not the whole thing), so
   *  `complete` reaches it through this flat field instead. Wired in
   *  production from the same `createOrchestratorRuntime()` the route
   *  file already constructs for `work-router.ts` (see
   *  `app/api/work/v1/[[...rest]]/route.ts`). */
  drain: () => Promise<DrainOutboxResult>;
  /** Repository-owned agents a run may invoke (docs/repository-agents.md);
   *  production defaults to Firestore and `AGENT_LCARS_AGENT_PROFILES`. */
  agents?: AgentStore;
  agentProfiles?: () => AgentProfile[];
  loadReadyDeliveryBinding?: typeof readyDeliveryBinding;
  loadDraftDeliveryBinding?: typeof draftDeliveryBinding;
  loadUnchangedDeliveryBinding?: typeof unchangedDeliveryBinding;
  /** Exact lifecycle read before exposing a claimed GitHub implementation
   * run to a worker. Undefined is allowed for isolated callers/tests. */
  loadIssueLifecycle?: (
    anchor: IssueReference,
    repository?: string,
  ) => Promise<GithubAnchorLifecycle | undefined>;
  /** Post-settlement PR follow-up (automatic remediation after blocking review,
   * or cross-model re-review after a remediation push held the PR lock). */
  reconcilePullRequestRemediation?: (
    anchor: GithubAnchor,
    options?: { afterRun?: Run },
  ) => Promise<unknown>;
  /** Runs non-essential follow-up after the response (`next/server`'s
   *  `after` in production); maintenance recovers anything it misses. */
  afterResponse?: (task: () => Promise<unknown>) => void;
  /** Injected clock: every timestamp this router stamps (`requireRunToken`'s
   *  lease-expiry check, `claim`'s `claimedAt`, `checkoutToken`'s
   *  `expiresAt`) must be deterministic under test, not tied to wall-clock
   *  `Date.now()`/`new Date()` -- mirrors `WorkContext.now` (`work-
   *  mint.ts`). The `Orchestrator` instance above owns the clock that
   *  actually stamps `leaseExpiresAt` (its own private `Clock`, not this
   *  field), so production wires both to the same `() => new Date()`
   *  source; a test fixture wires both to the same fictional clock
   *  instead. */
  now: () => Date;
}

const os = implement(runsContract).$context<RunsContext>();

/** `claim`'s and `exit`'s gate: a Google-ID-token principal carrying
 *  `work.executor`. Structurally identical to `work-router.ts`'s `operator` middleware.
 *  Built with `os.use(...)`, NOT `os.claim.use(...)` -- `@orpc/server`
 *  2.0.0-beta.31's `ProcedureImplementer.use` returns an implementer for
 *  that SAME procedure, not a reusable builder, so `os.claim.use(mw)`
 *  cannot be chained into `.claim.handler(...)` the way this looked at
 *  first. `os.use(mw)` returns a router-level implementer instead, whose
 *  own `.claim` accessor carries the middleware -- applied below to
 *  exactly the executor-authenticated procedures. */
const executor = os.use(async ({ context, next }) => {
  if (!context.principal?.scopes.has('work.executor')) {
    throw new ORPCError('UNAUTHORIZED', {
      message: 'work.executor scope required',
    });
  }
  return next({ context: { principal: context.principal } });
});

/** `exit`'s answer when the caller lacks the run's pipeline grant. The
 *  QueueExecutor matches this text to keep the report retryable. */
const EXIT_PIPELINE_NOT_GRANTED = 'pipeline not granted to this executor';

/** The authenticated identity a claim is bound to: the principal's
 *  verified subject, lower-cased because grants resolve subjects
 *  case-insensitively (`work-grants.ts`'s `resolvePrincipal`). Recorded at
 *  `claim` as `queue.claimedBySubject` and required again by `exit`, so only
 *  the claiming executor can declare a run's worker gone. */
function claimantSubject(principal: WorkPrincipal): string {
  return principal.subject.toLowerCase();
}

const brokeredReviewNote =
  'Review checkout bound to the dedicated reviewer App; Console publishes its verdict';

/** The run negotiated a read-only checkout and publishes through Console. */
function usesReviewerCheckout(run: Run): boolean {
  return (
    run.params?.['mode'] === 'review' &&
    run.events.some(
      (event) => event.by === 'executor' && event.note === brokeredReviewNote,
    )
  );
}

/** Reviewer identities whose threads a review run may resolve. */
const LCARS_REVIEW_THREAD_AUTHORS = new Set([
  REVIEWER_BOT_LOGIN,
  'agent-lcars[bot]',
]);

const reviewThreadSchema = z.object({
  isResolved: z.boolean(),
  pullRequest: z.object({
    number: z.number().int(),
    repository: z.object({ nameWithOwner: z.string() }),
  }),
  comments: z.object({
    nodes: z.array(
      z.object({
        author: z
          .object({ __typename: z.string(), login: z.string() })
          .nullable(),
      }),
    ),
  }),
});

const pullRequestReviewThreadsSchema = z.object({
  repository: z.object({
    pullRequest: z.object({
      reviewThreads: z.object({
        nodes: z.array(
          z.object({
            id: z.string(),
            isResolved: z.boolean(),
            comments: reviewThreadSchema.shape.comments,
          }),
        ),
        pageInfo: z.object({
          hasNextPage: z.boolean(),
          endCursor: z.string().nullable(),
        }),
      }),
    }),
  }),
});

/** A GitHub read that did not succeed, with GitHub's status and request ID
 *  when there was a response, so the log names what GitHub said. */
function githubReadError(error: GithubHttpError): Error {
  const requestId = error.response.headers['x-github-request-id'];
  return new Error(
    `GitHub returned ${error.response.status}${requestId ? ` (request ${requestId})` : ''}`,
  );
}

/** Log why a GitHub read behind a review publication failed. The thrown
 *  BAD_GATEWAY stays generic; this line is the only record of the cause. */
function logGithubReadFailure(
  operation: string,
  runId: string,
  error: unknown,
): void {
  logger.warn(
    'agent-lcars: GitHub %s read failed for %s: %s',
    operation,
    runId,
    error instanceof Error ? error.message : String(error),
  );
}

/** The LCARS reviewer's own unresolved threads on a pull request. Under
 *  `required_review_thread_resolution` GitHub withholds the APPROVED review
 *  decision while one stays open, so the auto-merge sweep never arms the
 *  approval (homelab#4695, x1c#190). Throws when GitHub cannot answer. */
async function readUnresolvedReviewerThreads(
  repo: string,
  issue: number,
  token: string,
): Promise<string[]> {
  const [owner, name] = repo.split('/');
  const client = createGithubClient(token, {
    timeoutMs: 10_000,
    fetchInit: { redirect: 'error' },
  });
  const unresolved: string[] = [];
  let after: string | null = null;
  do {
    let rawData: unknown;
    try {
      ({ data: rawData } = await client.request('POST /graphql', {
        query: `
          query ($owner: String!, $name: String!, $issue: Int!, $after: String) {
            repository(owner: $owner, name: $name) {
              pullRequest(number: $issue) {
                reviewThreads(first: 100, after: $after) {
                  nodes {
                    id
                    isResolved
                    comments(first: 1) {
                      nodes {
                        author {
                          __typename
                          login
                        }
                      }
                    }
                  }
                  pageInfo {
                    hasNextPage
                    endCursor
                  }
                }
              }
            }
          }
        `,
        variables: { owner, name, issue, after },
      }));
    } catch (error) {
      if (isGithubHttpError(error)) throw githubReadError(error);
      throw error;
    }
    const body = rawData as {
      data?: unknown;
      errors?: unknown[];
    };
    // A 200 can carry field errors beside data: a thread whose author GitHub
    // could not resolve reads as a null author and would be skipped, letting
    // an approval through past an open LCARS thread.
    if (Array.isArray(body.errors) && body.errors.length > 0)
      throw new Error('GitHub returned partial review threads');
    const page: z.infer<
      typeof pullRequestReviewThreadsSchema
    >['repository']['pullRequest']['reviewThreads'] =
      pullRequestReviewThreadsSchema.parse(body.data).repository.pullRequest
        .reviewThreads;
    for (const thread of page.nodes) {
      const actor = thread.comments.nodes[0]?.author;
      const author =
        actor?.__typename === 'Bot'
          ? normalizeGraphqlActorLogin(actor)?.toLowerCase()
          : undefined;
      if (
        !thread.isResolved &&
        author !== undefined &&
        LCARS_REVIEW_THREAD_AUTHORS.has(author)
      )
        unresolved.push(thread.id);
    }
    after = page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null;
  } while (after !== null);
  return unresolved;
}

/** The claimed, live review run that owns its pull request, and the
 *  reviewer App credential the Console publishes with on its behalf. */
async function reviewerPublication(
  context: RunsContext,
  runId: string,
  errors: {
    FORBIDDEN: (options: { message: string }) => Error;
    CONFLICT: (options: { message: string }) => Error;
    BAD_GATEWAY: (options: { message: string }) => Error;
  },
): Promise<{
  run: Run;
  token: string;
}> {
  const run = await requireRunToken(context, runId);
  if (
    run.params?.['mode'] !== 'review' ||
    isWorkAnchor(run.task) ||
    !usesReviewerCheckout(run)
  ) {
    throw errors.FORBIDDEN({ message: 'Not a GitHub review run' });
  }
  const task = await context.store.readTask(run.task);
  if (task?.task.activeRunId !== run.runId) {
    throw errors.CONFLICT({
      message: 'Review run no longer owns the pull request',
    });
  }
  let token: string;
  try {
    if (!context.reviewerTokens) throw new Error('Missing review provider');
    token = await context.reviewerTokens.tokenFor(run.task.repo);
  } catch {
    throw errors.BAD_GATEWAY({ message: 'GitHub reviewer unavailable' });
  }
  return { run, token };
}

/** A push that moves the pull request past a review run's dispatched head
 *  supersedes that review. It is routine, not a blocker: the run ends without
 *  a verdict, and head-review recovery dispatches a review of the new head once
 *  the run settles (a park would stop that recovery and hand the PR to a
 *  human). Every publication route that refuses a moved head says so. */
const SUPERSEDED_REVIEW_MESSAGE =
  'Pull request head changed: this review is superseded. Do not park. End the run without a verdict; LCARS reviews the new head after this run settles.';

/** Records the head that superseded a claimed review before the Console
 *  refuses its submission or park, so a no-deliverable completion settles
 *  `review-superseded` and the runner skips its correction round
 *  (docs/lifecycle-systems.md). Best effort: the refusal stands either way. */
async function recordReviewSuperseded(
  context: RunsContext,
  run: Run,
  head: string,
): Promise<void> {
  try {
    const recorded = await context.orchestrator.markReviewSuperseded(
      run.runId,
      run.queue?.tokenHash ?? '',
      head,
    );
    if (isRefusal(recorded))
      logger.warn(
        'agent-lcars: could not record superseded review %s: %s',
        run.runId,
        recorded.reason,
      );
  } catch (error) {
    logger.warn(
      'agent-lcars: could not record superseded review %s:',
      run.runId,
      error,
    );
  }
}

/** The pull request's live head commit, read immediately before publishing. */
async function readPullRequestHead(
  repo: string,
  issue: number,
  token: string,
): Promise<string> {
  const [owner, name] = repo.split('/');
  const client = createGithubClient(token, {
    timeoutMs: 10_000,
    fetchInit: { cache: 'no-store', redirect: 'error' },
  });
  let data: unknown;
  try {
    ({ data } = await client.rest.pulls.get({
      owner,
      repo: name,
      pull_number: issue,
    }));
  } catch (error) {
    if (isGithubHttpError(error)) throw githubReadError(error);
    throw error;
  }
  return z.object({ head: z.object({ sha: z.string() }) }).parse(data).head.sha;
}

/** A review whose head moved this soon after admission may only be GitHub's
 *  read lagging the push that admitted it; publication decides that run. */
const CLAIM_REVIEW_HEAD_MIN_AGE_MS = 2 * 60_000;
/** Successors created after their predecessor settled. Their `reviewHead` is
 *  inherited from an admission that may be hours old, so their own creation
 *  time says nothing about GitHub's read lag and the age guard does not
 *  apply. */
const INHERITED_REVIEW_HEAD_SOURCES: ReadonlySet<string> = new Set([
  'provider-fallback',
  'auto-retry',
]);
/** Leaves most of the QueueExecutor's ten-second claim request to the rest
 *  of the claim. */
const CLAIM_REVIEW_HEAD_READ_TIMEOUT_MS = 3_500;
const FULL_COMMIT_SHA = /^[0-9a-f]{40}$/u;

/** Why a freshly claimed review of a GitHub pull request should not start:
 *  the pull request closed, or it moved past `reviewHead` while the run
 *  waited in the queue (or before a provider fallback inherited the head).
 *  Fails open: an unavailable or slow read returns undefined, and the
 *  exact-head check at publication stays the guarantee. */
async function staleReviewAtClaim(
  context: RunsContext,
  run: Run,
): Promise<string | undefined> {
  const reviewHead = run.params?.['reviewHead'];
  if (
    run.params?.['mode'] !== 'review' ||
    isWorkAnchor(run.task) ||
    typeof reviewHead !== 'string' ||
    !FULL_COMMIT_SHA.test(reviewHead) ||
    context.reviewerTokens === undefined
  )
    return undefined;
  const { repo, issue } = run.task;
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(new Error('claim-time pull request read timed out')),
    CLAIM_REVIEW_HEAD_READ_TIMEOUT_MS,
  );
  const { signal } = controller;
  const timedOut = new Promise<never>((_, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), {
      once: true,
    });
  });
  timedOut.catch(() => undefined);
  try {
    const token = await Promise.race([
      context.reviewerTokens.tokenFor(repo),
      timedOut,
    ]);
    const [owner, name] = repo.split('/');
    const client = createGithubClient(token, {
      fetch: context.githubFetch,
      timeoutMs: CLAIM_REVIEW_HEAD_READ_TIMEOUT_MS,
      fetchInit: { cache: 'no-store', redirect: 'error' },
    });
    const { data } = await Promise.race([
      client.rest.pulls.get({
        owner,
        repo: name,
        pull_number: issue,
        request: { signal },
      }),
      timedOut,
    ]);
    const pullRequest = z
      .object({ state: z.string(), head: z.object({ sha: z.string() }) })
      .parse(data);
    if (pullRequest.state !== 'open')
      return `Review canceled before start: pull request is ${pullRequest.state}`;
    if (pullRequest.head.sha === reviewHead) return undefined;
    if (
      !INHERITED_REVIEW_HEAD_SOURCES.has(run.requestSource ?? 'caller') &&
      context.now().getTime() - Date.parse(run.createdAt) <
        CLAIM_REVIEW_HEAD_MIN_AGE_MS
    )
      return undefined;
    return `Review superseded before start: head ${reviewHead.slice(0, 12)} -> ${pullRequest.head.sha.slice(0, 12)}`;
  } catch (error) {
    logger.warn(
      'agent-lcars: could not compare claimed review %s with its pull request; starting it',
      run.runId,
      error,
    );
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

const operatorReviewPullRequestSchema = z.object({
  state: z.literal('open'),
  draft: z.literal(false),
  head: z.object({
    sha: z.string(),
    repo: z.object({ full_name: z.string() }),
  }),
  labels: z.array(z.object({ name: z.string() })),
});

/** A review or park body without the run's own claim marker, which the Console
 *  appends itself. */
function withoutLine(body: string, marker: string): string {
  return body
    .split('\n')
    .filter((line) => line.trim() !== marker)
    .join('\n')
    .trim();
}

async function requireCodeReviewAllowed(context: RunsContext, run: Run) {
  if (run.params?.['mode'] !== 'review') return;
  const policy = await readEffectiveReviewPolicy();
  if (
    !policy.available ||
    !reviewRunAllowed(run, {
      excludeReviews: !policy.automaticModelReviewsEnabled,
      allowOperatorReviewRequests: policy.manualReviewLabelsEnabled,
      automaticReviewsEnabledSince: policy.automaticReviewsEnabledSince,
    })
  )
    throw new ORPCError('FORBIDDEN', {
      message: CODE_REVIEW_DISABLED_MESSAGE,
    });
  if (run.operatorReviewRequest === undefined) return;

  const request = run.operatorReviewRequest;
  if (
    request === undefined ||
    !isAdminGithubLogin(request.actor) ||
    isWorkAnchor(run.task)
  ) {
    throw new ORPCError('FORBIDDEN', {
      message: CODE_REVIEW_DISABLED_MESSAGE,
    });
  }
  const { repo, issue } = run.task;
  let snapshot: z.infer<typeof operatorReviewPullRequestSchema> | undefined;
  try {
    const token = await context.tokens.tokenFor(repo);
    const [owner, name] = repo.split('/');
    const client = createGithubClient(token, {
      fetch: context.githubFetch,
      timeoutMs: 5_000,
      fetchInit: { cache: 'no-store', redirect: 'error' },
    });
    const { data } = await client.rest.pulls.get({
      owner,
      repo: name,
      pull_number: issue,
    });
    const result = operatorReviewPullRequestSchema.safeParse(data);
    if (result.success) snapshot = result.data;
  } catch (error) {
    if (!isGithubHttpError(error)) {
      logger.warn(
        'agent-lcars: operator review could not verify %s',
        run.runId,
        error,
      );
    }
  }
  if (
    snapshot === undefined ||
    snapshot.head.sha !== request.head ||
    snapshot.head.repo.full_name.toLowerCase() !== repo.toLowerCase() ||
    !snapshot.labels.some(({ name }) => name === request.label) ||
    snapshot.labels.some(
      ({ name }) => name === 'status:blocked' || name === 'status:needs-human',
    )
  ) {
    throw new ORPCError('FORBIDDEN', {
      message:
        'Operator review no longer has a verified, eligible pull request head',
    });
  }
}

/** Loads the run named by the path, verifies the bearer's hash against
 *  `run.queue.tokenHash` in constant time, that the run is still live
 *  (`isLive(run.state)`), and that its lease has not already expired --
 *  in that order, so a completed run's leaked token is refused even if
 *  its `leaseExpiresAt` (never advanced past settlement) happens to still
 *  read as "in the future". This is the token-invalidation mechanism the
 *  design spec's "Token model" describes as emergent from liveness: it is
 *  emergent only because THIS check enforces it, on every run-token
 *  route, not because `report`/`cancel` clear anything extra. Every
 *  non-`claim` route calls this first, by hand (not middleware: the runId
 *  lives in the validated input, which middleware registered via `.use`
 *  cannot see). */
async function requireRunToken(
  context: RunsContext,
  runId: string,
): Promise<Run> {
  return authenticateRunToken(context, await context.store.readRun(runId));
}

function presentsRunToken(
  context: RunsContext,
  run: Run | undefined,
): run is Run {
  const token = context.bearerToken;
  return (
    run?.queue?.tokenHash !== undefined &&
    token !== undefined &&
    runTokenMatches(token, run.queue.tokenHash)
  );
}

function authenticateRunToken(context: RunsContext, run: Run | undefined): Run {
  if (!presentsRunToken(context, run)) {
    throw new ORPCError('UNAUTHORIZED', { message: 'Invalid run token' });
  }
  if (!isLive(run.state)) {
    throw new ORPCError('UNAUTHORIZED', { message: 'Run is no longer live' });
  }
  if (
    Date.parse(runRecoveryDeadline(run) ?? run.leaseExpiresAt) <=
    context.now().getTime()
  ) {
    throw new ORPCError('UNAUTHORIZED', { message: 'Run token expired' });
  }
  return run;
}

function authorizedRecipeProfile(
  jobs: RepositoryJobs,
  occurrence: JobOccurrence,
  pipeline: string,
): JobProfile {
  try {
    return jobs.authorizeOccurrence(occurrence, pipeline);
  } catch {
    throw new ORPCError('FORBIDDEN', {
      message: 'Reserved execution profile changed or grant revoked',
    });
  }
}

async function requireCodexRun(
  context: RunsContext,
  runId: string,
  purpose: 'restore' | 'renew' | 'save',
): Promise<{ run: Run; repository: string }> {
  const stored = await context.store.readRun(runId);
  const run =
    purpose === 'save' &&
    stored !== undefined &&
    presentsRunToken(context, stored) &&
    canceledRunMaySaveCredential(stored, context.now().toISOString())
      ? stored
      : authenticateRunToken(context, stored);
  if (!usesCodexCredentials(run)) {
    throw new ORPCError('UNAUTHORIZED', {
      message: 'Codex authentication is only available to Codex runs',
    });
  }
  const task =
    'workId' in run.task
      ? (await context.store.readTask(run.task))?.task
      : undefined;
  const repository = anchorTarget(run, task).repo;
  if (run.pipeline === 'goose') {
    const jobs = repositoryJobs({
      store: context.store,
      orchestrator: context.orchestrator,
      drain: context.drain,
    });
    const id = run.params?.['jobOccurrence'];
    const occurrence = id
      ? await jobs.deps.store.readOccurrence(id)
      : undefined;
    if (
      !occurrence ||
      !('workId' in run.task) ||
      occurrence.workId !== run.task.workId ||
      occurrence.definition.repository !== repository ||
      (purpose !== 'restore'
        ? occurrence.profile.providerAuth
        : authorizedRecipeProfile(jobs, occurrence, run.pipeline)
            .providerAuth) !== 'codex'
    )
      throw new ORPCError('FORBIDDEN', {
        message: 'Codex provider not authorized for this recipe occurrence',
      });
  } else if (purpose === 'restore' && run.params?.['jobOccurrence']) {
    // Renewal and saving must remain possible to retire an existing lease.
    const { jobs, occurrence } = await requireRecipeOccurrence(context, run, {
      expectedRepo: repository,
    });
    authorizedRecipeProfile(jobs, occurrence, run.pipeline);
  }
  return { run, repository };
}

function codexAuthError(
  error: unknown,
  errors: {
    NOT_FOUND?: (options?: { message?: string }) => Error;
    BAD_REQUEST?: (options?: { message?: string }) => Error;
    CONFLICT?: (options?: { message?: string }) => Error;
    INTERNAL_SERVER_ERROR: (options?: { message?: string }) => Error;
  },
): never {
  if (error instanceof ORPCError) throw error;
  if (error instanceof CodexAuthStoreError) {
    if (error.kind === 'not-found' && errors.NOT_FOUND) {
      throw errors.NOT_FOUND();
    }
    if (error.kind === 'invalid' && errors.BAD_REQUEST) {
      throw errors.BAD_REQUEST();
    }
    if (error.kind === 'conflict' && errors.CONFLICT) {
      throw errors.CONFLICT();
    }
  }
  throw errors.INTERNAL_SERVER_ERROR();
}

/** `claim` retry budget for a stale queue entry -- see the loop's own
 *  comment below. */
const MAX_CLAIM_ATTEMPTS = 5;
/**
 * `complete`'s drain, guarded -- unlike every other mutating route's own
 * unguarded `await ...drain()` (`work-router.ts`'s cancel/redispatch,
 * `work-mint.ts`, `work-reply.ts`,
 * `github-work-admission.ts`). Those routes are fine letting a drain
 * failure fail the whole request: their caller is a human, a webhook
 * delivery, or a cron tick, any of which can simply be retried (GitHub
 * redelivers, an operator resubmits). This route's caller is a
 * QueueExecutor runner blocked on this exact HTTP response, and it has
 * already finished its work -- there is no "retry the completion" for it
 * to fall back to, only a runner left hanging on a request that should
 * have already succeeded. A drain problem here must not turn a genuinely
 * successful completion into an error the runner sees; the next drain
 * (another route's, or the maintenance tick) picks up whatever this
 * one missed, same as any other transiently-failed outbox entry.
 */
async function drainAfterCompletion(
  context: Pick<RunsContext, 'drain' | 'now' | 'store'>,
  runId: string,
  settledTask?: Task,
): Promise<void> {
  try {
    if (
      settledTask?.activeRunId === undefined &&
      settledTask?.delivery?.state === 'waiting' &&
      settledTask.delivery.hold === undefined &&
      settledTask.delivery.runId !== runId
    ) {
      await context.store.wakeOutbox({
        entryId: `delivery/${settledTask.delivery.runId}`,
        now: context.now().toISOString(),
      });
    }
    await context.drain();
  } catch (error) {
    logger.error(
      'agent-lcars: outbox drain after completing %s failed: %s',
      runId,
      error,
    );
  }
}

/** A claw run's stored spec, only when the run executes it: the pipeline and
 *  the stored Work must agree. Undefined for every other run, which keeps
 *  every repository check unchanged. */
function clawRunSpec(
  run: Pick<Run, 'pipeline'>,
  task: { work: unknown } | undefined,
) {
  const spec = storedClawWorkSpec(task?.work);
  return spec !== undefined && spec.pipeline === run.pipeline
    ? spec
    : undefined;
}

/** The principal a dispatched run invokes agents as. */
function runCaller(runId: string): string {
  return `run:${runId}`;
}

/** An agent round as the run that invoked it sees it; undefined for any item
 * that run did not admit, so the route is no existence oracle. */
async function agentRunStatus(
  context: RunsContext,
  workId: string,
  principal: string,
): Promise<AgentRunStatus | undefined> {
  const stored = await context.store.readTask({ workId });
  const origin = storedWorkPayloadSchema.safeParse(stored?.task.work).data
    ?.origin;
  if (stored === undefined || origin?.principal !== principal) return undefined;
  const runs = await context.store.listRuns({ workId });
  const latest = runs.at(-1);
  const result = latest?.state === 'finished' ? latest.result : undefined;
  // A report too large for the run record is stored whole out of line.
  const report =
    latest !== undefined && result !== undefined
      ? await readFullRunMessage(context.store, latest)
      : undefined;
  return {
    workId,
    state: deriveItemState(stored.task, runs),
    ...(result === undefined
      ? {}
      : {
          ok: result.ok,
          ...(result.summary === undefined ? {} : { summary: result.summary }),
          ...(report === undefined ? {} : { report }),
        }),
  };
}

async function supportsAgentDependencyWait(
  store: OrchestratorStore,
  run: Run,
  task: Task | undefined,
): Promise<boolean> {
  if (
    run.params?.mode !== 'implement' ||
    run.params.jobOccurrence !== undefined ||
    task === undefined ||
    deliveryWaiting(task) ||
    run.sourceRevision !== undefined ||
    workPayloadSchema.safeParse(task.work).data?.spec.deliverable === 'report'
  ) {
    return false;
  }
  // PR reconciliation owns PR implementations. Only advertise or accept a
  // GitHub wait when the stored anchor metadata establishes it is an issue.
  return (
    isWorkAnchor(run.task) ||
    (await store.readGithubAnchorProjection(run.task))?.kind === 'issue'
  );
}

/** Evidence is anchored to the admitting run and to the child attempt
 * observed at admission. A later child round cannot replace this report. */
async function dependencyEvidence(store: OrchestratorStore, run: Run) {
  const parentId = run.params?.dependencyParentRunId;
  const childId = run.params?.dependencyChildRunId;
  const state = run.params?.dependencyState;
  if (
    parentId === undefined ||
    (state !== 'done' &&
      state !== 'failed' &&
      state !== 'canceled' &&
      state !== 'parked' &&
      state !== 'unavailable')
  )
    return undefined;
  const parent = await store.readRun(parentId);
  const workId = parent?.result?.dependencyWorkId;
  if (
    parent === undefined ||
    workId === undefined ||
    parent.runId === run.runId ||
    taskKey(parent.task) !== taskKey(run.task)
  )
    return undefined;
  const childTask = (await store.readTask({ workId }))?.task;
  const owned =
    storedClawWorkSpec(childTask?.work) !== undefined &&
    storedWorkPayloadSchema.safeParse(childTask?.work).data?.origin
      .principal === runCaller(parentId);
  const child =
    owned && childId !== undefined ? await store.readRun(childId) : undefined;
  const exact =
    child !== undefined &&
    isWorkAnchor(child.task) &&
    child.task.workId === workId
      ? child
      : undefined;
  const result = exact?.result;
  return {
    workId,
    state: owned ? state : 'unavailable',
    ...(exact === undefined ? {} : { runId: exact.runId }),
    ...(result === undefined ? {} : { ok: result.ok }),
    ...(result?.summary === undefined ? {} : { summary: result.summary }),
    ...(result?.message === undefined ? {} : { report: result.message }),
    reportAvailability:
      result?.message === undefined
        ? 'unavailable'
        : result.messageOverflow === undefined
          ? 'complete'
          : 'partial',
  } as const;
}

async function requireRecipeOccurrence(
  context: Pick<RunsContext, 'store' | 'orchestrator' | 'drain'>,
  run: Run,
  opts?: { requireGoose?: boolean; expectedRepo?: string },
) {
  const jobs = repositoryJobs({
    store: context.store,
    orchestrator: context.orchestrator,
    drain: context.drain,
  });
  const id = run.params?.['jobOccurrence'];
  const occurrence =
    id === undefined ? undefined : await jobs.deps.store.readOccurrence(id);
  if (
    (opts?.requireGoose && run.pipeline !== 'goose') ||
    !occurrence ||
    !('workId' in run.task) ||
    occurrence.workId !== run.task.workId ||
    (opts?.expectedRepo !== undefined &&
      occurrence.definition.repository !== opts.expectedRepo)
  )
    throw new ORPCError('FORBIDDEN', { message: 'Not a recipe occurrence' });
  return { jobs, occurrence };
}

async function mintCheckoutToken(
  runId: string,
  context: RunsContext,
  review: boolean,
) {
  const run = await requireRunToken(context, runId);
  if (
    run.params?.['mode'] === 'review' &&
    run.queue?.firstHeartbeatAt === undefined
  ) {
    throw new ORPCError('CONFLICT', {
      message: 'Review startup heartbeat required',
    });
  }
  const isReviewRun = run.params?.['mode'] === 'review';
  if (isReviewRun) {
    if (!review || !usesReviewerCheckout(run)) {
      throw new ORPCError('CONFLICT', {
        message: 'Review runs require a brokered reviewer checkout',
      });
    }
  } else if (review) {
    throw new ORPCError('CONFLICT', {
      message: 'Checkout route does not match the bound App',
    });
  }
  const task =
    'workId' in run.task
      ? (await context.store.readTask(run.task))?.task
      : undefined;
  if (clawRunSpec(run, task) !== undefined)
    throw new ORPCError('FORBIDDEN', {
      message: 'Claw runs have no repository checkout',
    });
  const target = anchorTarget(run, task);

  let profile: JobProfile | undefined;
  if (run.pipeline === 'goose' || Boolean(run.params?.['jobOccurrence'])) {
    const { jobs, occurrence } = await requireRecipeOccurrence(context, run, {
      expectedRepo: target.repo,
    });
    profile = authorizedRecipeProfile(jobs, occurrence, run.pipeline);
    if (profile.credentialSet) {
      if (run.params?.['mode'] === 'review')
        throw new ORPCError('FORBIDDEN', {
          message: 'Review runs require the dedicated reviewer App',
        });
      const service = context.jobCredentials ?? jobSecrets();
      if (!service || !occurrence.secretSnapshot)
        throw new ORPCError('CONFLICT', {
          message: 'Job credentials unavailable',
        });
      const credential = await service
        .github(occurrence, occurrence.secretSnapshot)
        .catch(async () => {
          await service.refused(occurrence, 'delivery');
          throw new ORPCError('CONFLICT', {
            message:
              'Selected GitHub credential is unavailable, expired, or has the wrong identity',
          });
        });
      if (credential)
        return {
          token: credential.token,
          expiresAt: credential.expiresAt,
          refreshAt: credential.refreshAt,
          repository: target.repo,
          identity: {
            login: credential.login,
            git: profile.gitIdentity ?? {
              name: credential.login,
              email: `${credential.login}@users.noreply.github.com`,
            },
          },
        };
    }
  }

  // A review run holds no token that can approve: the Console publishes its
  // verdict, bound to its run, head and pull request.
  const checkoutTokens = review
    ? context.reviewerRunTokens
    : profile?.readOnly
      ? context.readOnlyCheckoutTokens
      : context.checkoutTokens;
  if (!checkoutTokens)
    throw new ORPCError('CONFLICT', {
      message: `${review ? 'Reviewer' : 'Read-only GitHub'} credentials unavailable`,
    });
  const reviewIdentity = review ? { reviewerLogin: REVIEWER_BOT_LOGIN } : {};
  if (run.params?.['crossRepo'] !== 'true') {
    const token = await checkoutTokens.expiringTokenFor(target.repo);
    return {
      token: token.token,
      repository: target.repo,
      expiresAt: token.expiresAt,
      ...(profile?.gitIdentity ? { gitIdentity: profile.gitIdentity } : {}),
      ...reviewIdentity,
    };
  }

  // agent-option:cross-repo (#1993): the run's credential covers every
  // watched repository, not just its own anchor's. One installation
  // token can never span two GitHub owners (GitHub's own constraint --
  // each App installation is per-account), so this mints one grant per
  // distinct owner among `getWatchedRepos()`, each scoped to every
  // watched repo name under that owner.
  const namesByOwner = new Map<string, string[]>();
  const addRepository = (owner: string, name: string) => {
    const names = namesByOwner.get(owner);
    if (names === undefined) namesByOwner.set(owner, [name]);
    else if (!names.includes(name)) names.push(name);
  };
  for (const repo of getWatchedRepos()) addRepository(repo.owner, repo.name);
  // A repository-owned job (docs/repository-jobs.md) is admitted by its
  // operator profile, not by watched-repo membership, so its anchor may
  // lie outside `getWatchedRepos()`. The run must still be able to check
  // out its own source: always cover the anchor in its owner's grant.
  const slash = target.repo.indexOf('/');
  if (slash <= 0 || slash === target.repo.length - 1) {
    // Admission validates the target as "owner/name"; a stored anchor
    // that is not must never be minted for a guessed owner.
    throw new ORPCError('INTERNAL_SERVER_ERROR', {
      message: `checkout token: malformed anchor repository ${JSON.stringify(target.repo)}`,
    });
  }
  const anchorOwner = target.repo.slice(0, slash);
  addRepository(anchorOwner, target.repo.slice(slash + 1));
  const grants = await Promise.all(
    [...namesByOwner.entries()].map(async ([owner, repositories]) => {
      const token = await checkoutTokens.expiringTokenForRepositories(
        owner,
        repositories,
      );
      return {
        owner,
        repositories,
        token: token.token,
        expiresAt: token.expiresAt,
      };
    }),
  );
  const anchorGrant = grants.find((grant) => grant.owner === anchorOwner);
  if (anchorGrant === undefined) {
    // Structural guard: the anchor was added to its owner's grant above,
    // so every mint produces one for `anchorOwner`. This is unreachable
    // unless the grant list itself is corrupted.
    throw new ORPCError('INTERNAL_SERVER_ERROR', {
      message: `checkout token: anchor owner ${JSON.stringify(anchorOwner)} has no grant`,
    });
  }
  // The singular token/repository/expiresAt fields keep meaning exactly
  // what they meant before this option existed -- the anchor repo's own
  // credential -- by simply reusing its owner's grant token, so a runner
  // that never reads `grants` keeps working unmodified.
  return {
    token: anchorGrant.token,
    repository: target.repo,
    expiresAt: anchorGrant.expiresAt,
    grants,
    ...reviewIdentity,
    ...(profile?.gitIdentity ? { gitIdentity: profile.gitIdentity } : {}),
  };
}

export const runsRouter = os.router({
  invokeAgent: os.invokeAgent.handler(async ({ input, context, errors }) => {
    const caller = await requireRunToken(context, input.runId);
    if (caller.params?.['jobOccurrence']) {
      const { jobs, occurrence } = await requireRecipeOccurrence(
        context,
        caller,
      );
      if (authorizedRecipeProfile(jobs, occurrence, caller.pipeline).readOnly)
        throw errors.FORBIDDEN({
          message: 'A read-only job may not start an agent',
        });
    }
    // Agents never invoke agents: a claw run's own token cannot start another
    // round, so no chain of agent Jobs can feed itself.
    if (CLAW_RUNTIME_PIPELINE.test(caller.pipeline))
      throw errors.FORBIDDEN({ message: 'Agent runs may not invoke agents' });
    const principal = runCaller(input.runId);
    let admitted: { workId: string };
    try {
      admitted = await admitAgentRun(
        {
          store: context.store,
          orchestrator: context.orchestrator,
          agents: context.agents ?? repositoryAgentStore(),
          profiles: context.agentProfiles ?? (() => agentProfiles()),
          // A dispatched run has no grant: the agent's profile must opt in.
          mayAdmit: ({ runCallers }) => runCallers,
        },
        {
          repository: `${input.owner}/${input.repo}`,
          name: input.name,
          message: input.message,
          requestId: input.requestId,
          sourceKey: input.requestId,
          principal,
        },
      );
    } catch (error) {
      if (error instanceof AgentAdmissionError) {
        if (error.code === 'NOT_FOUND')
          throw errors.NOT_FOUND({ message: error.message });
        if (error.code === 'FORBIDDEN')
          throw errors.FORBIDDEN({ message: error.message });
        throw errors.CONFLICT({ message: error.message });
      }
      throw error;
    }
    await context.drain();
    const status = await agentRunStatus(context, admitted.workId, principal);
    if (status === undefined)
      throw new ORPCError('INTERNAL_SERVER_ERROR', {
        message: 'Admitted agent round is missing',
      });
    return status;
  }),
  agentRun: os.agentRun.handler(async ({ input, context, errors }) => {
    await requireRunToken(context, input.runId);
    const status = await agentRunStatus(
      context,
      input.workId,
      runCaller(input.runId),
    );
    if (status === undefined) throw errors.NOT_FOUND();
    return status;
  }),
  jobSecrets: os.jobSecrets.handler(async ({ input, context }) => {
    const run = await requireRunToken(context, input.runId);
    if (
      (run.pipeline !== 'goose' && !run.params?.['jobOccurrence']) ||
      !('workId' in run.task)
    )
      throw new ORPCError('FORBIDDEN', { message: 'Not a repository job run' });
    const task = await context.store.readTask(run.task);
    const { jobs, occurrence } = await requireRecipeOccurrence(context, run, {
      expectedRepo: anchorTarget(run, task?.task).repo,
    });
    const profile = authorizedRecipeProfile(jobs, occurrence, run.pipeline);
    if (!profile.credentialSet) return { environment: {}, files: {} };
    const service = context.jobCredentials ?? jobSecrets();
    if (!service || !occurrence.secretSnapshot)
      throw new ORPCError('CONFLICT', {
        message: 'Job credentials unavailable',
      });
    return service
      .deliver(occurrence, occurrence.secretSnapshot)
      .catch(async () => {
        await service.refused(occurrence, 'delivery');
        throw new ORPCError('CONFLICT', {
          message: 'Job credential delivery refused or unavailable',
        });
      });
  }),
  issueSource: os.issueSource.handler(async ({ input, context, errors }) => {
    const run = await requireRunToken(context, input.runId);
    const task = await context.store.readTask(run.task);
    const reference = task && issueReferenceForTask(task.task);
    if (!reference) throw errors.NOT_FOUND();
    const tracker = issueTracker({ tokens: context.tokens });
    const issue = await tracker.read(reference);
    if (!issue) throw errors.NOT_FOUND();
    if (reference.tracker === 'linear' && task) {
      const config = linearConfig();
      const spec = storedWorkPayloadSchema.parse(task.task.work).spec;
      if (
        !('target' in spec) ||
        !linearIssueInRepository(config, issue, spec.target.repo)
      )
        throw new ORPCError('FORBIDDEN', {
          message: 'Issue moved outside this run’s repository scope',
        });
    }
    const [page, admittedIssue] = await Promise.all([
      tracker.comments(reference, input.cursor),
      readRunIssue(context.store, run),
    ]);
    await requireRunToken(context, input.runId);
    return {
      issue,
      ...(admittedIssue === undefined ? {} : { admittedIssue }),
      ...page,
    };
  }),
  claim: executor.claim.handler(async ({ input, context }) => {
    // The executor's authenticated grant is the only claim capability
    // source; a caller cannot choose a pipeline set that competes with
    // server-side authorization.
    // Passing the executor grant directly to the transactional store is what
    // prevents an ungranted run from reaching `claimed` (and therefore ever
    // minting a checkout token). Codex's subscription lease is enforced only
    // by its credential adapter after a run is claimed; it never changes the
    // shared executor grant or the route used to claim any provider.
    if (context.principal.pipelines.length === 0) return undefined;
    const [policy, dispatch] = await Promise.all([
      readEffectiveReviewPolicy(),
      readAgentDispatchSetting(),
    ]);
    if (dispatch === undefined) return undefined;
    const pipelines = context.principal.pipelines.filter(
      (pipeline) => !dispatch.off.some((off) => off === pipeline),
    );
    if (pipelines.length === 0) return undefined;
    const excludeReviews =
      !policy.available || !policy.automaticModelReviewsEnabled;
    const allowOperatorReviewRequests =
      policy.available && policy.manualReviewLabelsEnabled;
    if (excludeReviews && !allowOperatorReviewRequests && input.reviewOnly)
      return undefined;
    // `claimQueuedRun` only ever hands back a live run
    // (`isQueueAdmissionCandidate`): a canceled or lost run keeps its stale
    // `queue.state: 'queued'` record, but selection never sees it. The loop
    // exists for the one case this handler settles itself -- a freshly
    // claimed GitHub run whose anchor is confirmed closed, cancel refused --
    // bounded at `MAX_CLAIM_ATTEMPTS` so a pathological backlog cannot spin
    // unboundedly before answering "nothing queued".
    for (let attempt = 0; attempt < MAX_CLAIM_ATTEMPTS; attempt++) {
      // Mint the token BEFORE the one claimQueuedRun call: minting is a
      // local crypto.randomBytes call, not a network round trip, so the
      // "wasted mint on a claim that turns out already taken" cost of
      // minting speculatively is negligible next to the alternative --
      // claiming first with a placeholder hash, then overwriting it --
      // which would need a second store round trip that Task 2's
      // `claimQueuedRun` was never designed to compose safely with a race.
      // One call, one transaction, no store signature change.
      const token = mintRunToken();
      const claimed = await context.store.claimQueuedRun({
        pipelines,
        now: context.now().toISOString(),
        claimedBy: input.runner,
        placementAware: input.placementAware,
        reviewOnly: input.reviewOnly,
        skipBackground: input.skipBackground,
        deferScheduledDreams: context.deferScheduledDreams,
        excludeReviews,
        automaticReviewsEnabledSince: policy.automaticReviewsEnabledSince,
        allowOperatorReviewRequests,
        claimedBySubject: claimantSubject(context.principal),
        tokenHash: hashRunToken(token),
      });
      if (claimed === undefined) return undefined;
      const storedTask = isWorkAnchor(claimed.task)
        ? (await context.store.readTask(claimed.task))?.task
        : undefined;
      if (
        storedTask?.work['startAt'] !== undefined &&
        (await onCreatorsAuthority(context.store, claimed))
      ) {
        // The creator chose when this runs, so their grant must still hold
        // now, as a schedule's must at each occurrence. No run token has left
        // this handler, so canceling interrupts no worker.
        const { origin, spec } = storedWorkPayloadSchema.parse(storedTask.work);
        const grant = grantForPrincipal(origin.principal);
        const forbidden = workForbiddenReason(
          {
            principal: origin.principal,
            pipelines: grant?.scopes.includes('work.operator')
              ? grant.pipelines
              : [],
          },
          // A fallback runs on another agent than the spec names.
          { ...spec, pipeline: claimed.pipeline },
        );
        if (forbidden !== undefined) {
          const canceled = await context.orchestrator.cancel(
            claimed.runId,
            forbidden,
          );
          if (!isRefusal(canceled)) await context.drain();
          return undefined;
        }
      }
      const source = isWorkAnchor(claimed.task)
        ? storedTask === undefined
          ? undefined
          : issueReferenceForTask(storedTask)
        : { tracker: 'github' as const, ...claimed.task };
      if (
        source !== undefined &&
        claimed.params?.['mode'] === 'implement' &&
        context.loadIssueLifecycle !== undefined
      ) {
        const spec = storedTask
          ? storedWorkPayloadSchema.parse(storedTask.work).spec
          : undefined;
        const lifecycle =
          source.tracker === 'linear'
            ? await context.loadIssueLifecycle(
                source,
                spec && 'target' in spec ? spec.target.repo : undefined,
              )
            : await context.loadIssueLifecycle(source);
        if (lifecycle === undefined) {
          // The QueueExecutor's whole claim request is bounded at ten
          // seconds. Return uncertain work to the queue under the exact
          // claim identity and retry on a later poll; never expose a run we
          // could not prove still actionable, and never consume its work.
          const released = await context.store.releaseQueuedRunClaim({
            runId: claimed.runId,
            claimedBy: input.runner,
            tokenHash: hashRunToken(token),
            now: context.now().toISOString(),
            deferredUntil: new Date(
              context.now().getTime() + 5 * 60_000,
            ).toISOString(),
          });
          if (!released) {
            const current = await context.store.readRun(claimed.runId);
            if (current !== undefined && isLive(current.state)) {
              throw new Error(
                'could not safely release unverifiable queue claim',
              );
            }
          }
          return undefined;
        }
        if (lifecycle?.state === 'closed') {
          // No run token has left this handler yet, so settling the freshly
          // claimed run here cannot interrupt a worker. This final check
          // closes the maintenance interval and recovers arbitrarily old
          // queued records without waiting for another webhook.
          const canceled = await context.orchestrator.cancel(
            claimed.runId,
            `${source.tracker} issue confirmed closed at ${lifecycle.sourceUpdatedAt}`,
          );
          if (!isRefusal(canceled)) {
            await context.drain();
            return undefined;
          }
          const current = await context.store.readRun(claimed.runId);
          if (current === undefined || !isLive(current.state)) continue;
        }
      }
      const staleReview = await staleReviewAtClaim(context, claimed);
      if (staleReview !== undefined && !isWorkAnchor(claimed.task)) {
        // Same shape as the closed-issue branch: no token has left this
        // handler, so no worker is interrupted. Answer with no run rather
        // than claiming again inside the executor's ten-second budget.
        const canceled = await context.orchestrator.cancel(
          claimed.runId,
          staleReview,
        );
        if (!isRefusal(canceled)) {
          await context.drain();
          const anchor = claimed.task;
          const reconcile = context.reconcilePullRequestRemediation;
          if (reconcile !== undefined)
            context.afterResponse?.(() =>
              reconcile(anchor, { afterRun: canceled.run ?? claimed }).catch(
                (error: unknown) => {
                  logger.warn(
                    'agent-lcars: head-review recovery after canceling %s failed:',
                    claimed.runId,
                    error,
                  );
                },
              ),
            );
          return undefined;
        }
        // A refused cancel of a run that already settled answers with no run
        // too: another claim could spend a second PR read and push the
        // response past the executor's ten-second budget, losing its token.
        const current = await context.store.readRun(claimed.runId);
        if (current === undefined || !isLive(current.state)) return undefined;
      }
      if (storedTask)
        context.afterResponse?.(() => refreshSlackWork(storedTask.work));
      return {
        runId: claimed.runId,
        ...('workId' in claimed.task ? { workId: claimed.task.workId } : {}),
        pipeline: claimed.pipeline,
        ...(typeof claimed.params?.['mode'] === 'string'
          ? { mode: claimed.params['mode'] }
          : {}),
        priority: claimed.priority ?? 'normal',
        ...(claimed.pipeline === 'goose' &&
        (claimed.params?.['providerAuth'] === 'claude' ||
          claimed.params?.['providerAuth'] === 'agy')
          ? { providerAuth: claimed.params['providerAuth'] }
          : {}),
        token,
        expiresAt: claimed.leaseExpiresAt,
        ...(claimed.queue?.startupPlacement === undefined
          ? {}
          : { placementAware: true as const }),
      };
    }
    return undefined;
  }),

  recipeBrief: os.recipeBrief.handler(async ({ input, context }) => {
    const run = await requireRunToken(context, input.runId);
    const { jobs, occurrence } = await requireRecipeOccurrence(context, run, {
      requireGoose: true,
    });
    const profile = authorizedRecipeProfile(jobs, occurrence, run.pipeline);
    const previous =
      occurrence.baselineOccurrence === undefined
        ? undefined
        : await jobs.deps.store.readOccurrence(occurrence.baselineOccurrence);
    let artifactInstructions = '';
    if (profile.credentialSet) {
      const service = context.jobCredentials ?? jobSecrets();
      const credentialSet = await service?.readSet?.(profile.credentialSet);
      artifactInstructions = renderJobArtifactInstructions(
        occurrence.definition,
        credentialSet,
      );
    }
    let baseRecipeText = occurrence.definition.recipeText;
    if (artifactInstructions) {
      try {
        baseRecipeText = appendRecipeInstructions(
          occurrence.definition.recipeText,
          artifactInstructions,
        );
      } catch (error) {
        logger.warn(
          { error: error instanceof Error ? error.message : String(error) },
          'Skipping artifact instructions for recipe that cannot be spliced',
        );
      }
    }
    // Workers pass parameter values as Goose file parameters through this
    // rewritten recipe. A definition admitted before the rewrite existed may
    // not support it; those workers keep passing values as arguments.
    let fileRecipeText: string | undefined;
    try {
      fileRecipeText = fileParameterRecipe(baseRecipeText);
    } catch (error) {
      logger.warn(
        { error: error instanceof Error ? error.message : String(error) },
        'Recipe parameters stay on argv for this occurrence',
      );
      fileRecipeText = undefined;
    }
    const brief = {
      definition: artifactInstructions
        ? { ...occurrence.definition, recipeText: baseRecipeText }
        : occurrence.definition,
      ...(fileRecipeText === undefined ? {} : { fileRecipeText }),
      parameters: occurrence.parameters,
      profile: occurrence.profile,
      baseline: previous?.artifact?.baseline ?? null,
    };
    // Name an oversized brief here rather than leave the worker to refuse it.
    if (repositoryJobJsonBytes(brief) > REPOSITORY_JOB_BRIEF_MAX_BYTES)
      throw new ORPCError('FORBIDDEN', {
        message: `Recipe brief exceeds ${REPOSITORY_JOB_BRIEF_MAX_BYTES / 1024 / 1024} MiB`,
      });
    return brief;
  }),
  recipeComplete: os.recipeComplete.handler(async ({ input, context }) => {
    const run = await requireRunToken(context, input.runId);
    const { jobs, occurrence } = await requireRecipeOccurrence(context, run, {
      requireGoose: true,
    });
    const artifact = validateJobResult(occurrence.definition, input.result);
    await jobs.stage(occurrence, artifact);
    const settled = await context.orchestrator.report(
      run.runId,
      await externalizeRunMessage(context.store, run.runId, {
        ok: artifact.successful,
        ref: `job-result:${artifact.digest}`,
        summary: recipeReportSummary(artifact.successful),
        message: String(artifact.artifacts['report.md']),
      }),
      run.queue?.tokenHash ?? '',
    );
    if (isRefusal(settled))
      throw new ORPCError('CONFLICT', { message: settled.reason });
    try {
      await drainAfterCompletion(context, run.runId);
    } finally {
      if (usesCodexCredentials(run))
        await releaseCodexCredentialLease(context, run);
    }
    return { runId: run.runId, state: settled.run?.state ?? 'finished' };
  }),
  brief: os.brief.handler(async ({ input, context, errors }) => {
    const run = await requireRunToken(context, input.runId);
    await requireCodeReviewAllowed(context, run);
    const task = await context.store.readTask(run.task);
    const mode = run.params?.['mode'];
    const claw =
      isWorkAnchor(run.task) && task !== undefined
        ? clawRunSpec(run, task.task)
        : undefined;
    if (
      !mode ||
      !(claw !== undefined
        ? mode === 'claw'
        : run.pipeline === 'goose'
          ? mode === 'recipe'
          : ['implement', 'review', 'reply', 'event'].includes(mode))
    ) {
      throw errors.UNAUTHORIZED({ message: 'run has no valid dispatch mode' });
    }
    const resumeSessionId = run.params?.['resumeSessionId'];
    const resumeTranscriptGcsUri = run.params?.['resumeTranscriptGcsUri'];
    if (
      (resumeSessionId === undefined) !==
      (resumeTranscriptGcsUri === undefined)
    ) {
      throw errors.UNAUTHORIZED({
        message: 'run has an incomplete resume request',
      });
    }
    const resume =
      resumeSessionId !== undefined && resumeTranscriptGcsUri !== undefined
        ? {
            sessionId: resumeSessionId,
            transcriptGcsUri: resumeTranscriptGcsUri,
          }
        : undefined;
    const triageContext = triageBriefContext(run);
    const params = {
      mode,
      // An event-resume run (#3570) reads its event notice where a reply
      // round reads the human's turn; `mode` tells the two apart.
      reply:
        (mode === 'event'
          ? run.params?.['eventNotice']
          : run.params?.['reply']) ?? '',
      replyChannel: run.params?.['replyChannel'] ?? '',
      replyPrincipal: run.params?.['replyPrincipal'] ?? '',
      runbook: run.params?.['runbook'] ?? '',
      context: triageContext ?? run.params?.['context'] ?? '',
      // #1993's `agent-option:cross-repo` -- true iff admission captured
      // that label on the anchor. `checkoutToken` (below) reads the same
      // `run.params['crossRepo']` string independently; this is only the
      // brief's own copy of the fact for the runner to act on.
      crossRepo: run.params?.['crossRepo'] === 'true',
      ...(mode === 'review' &&
      /^[0-9a-f]{40}$/u.test(run.params?.['reviewHead'] ?? '')
        ? { reviewHead: run.params?.['reviewHead'] as string }
        : {}),
    };
    const generation = parseRunGeneration(run.runId);
    if (generation === undefined || generation < 1) {
      // A stored identity is authoritative: never invent an attempt for a
      // corrupt run. The brief contract requires a positive generation.
      throw new ORPCError('INTERNAL_SERVER_ERROR', {
        message: 'run has corrupted generation',
      });
    }
    const parsedTimeout = Number(run.params?.['timeoutMinutes']);
    const timeoutMinutes =
      Number.isInteger(parsedTimeout) &&
      parsedTimeout >= 1 &&
      parsedTimeout <= 80
        ? parsedTimeout
        : undefined;
    const issue = await readRunIssue(context.store, run);
    const agentDependency = await dependencyEvidence(context.store, run);
    const shared = {
      ...(agentDependency === undefined ? {} : { agentDependency }),
      ...(issue === undefined ? {} : { issue }),
      pipeline: run.pipeline,
      ...params,
      attemptId: formatAttemptId({ generation, intentId: run.runId }),
      generation,
      ...((await supportsAgentDependencyWait(context.store, run, task?.task))
        ? { agentDependencyWait: true as const }
        : {}),
      intentId: run.runId,
      ...(resume === undefined ? {} : { resume }),
      ...(timeoutMinutes === undefined ? {} : { timeoutMinutes }),
      ...(run.params?.['jobSecrets'] === 'true'
        ? { jobSecrets: true as const }
        : {}),
      ...(run.params?.['jobWorkflow'] === 'true'
        ? { jobWorkflow: true as const }
        : {}),
      ...(run.params?.['followUpIssues'] === 'true'
        ? { followUpIssues: true as const }
        : {}),
    };

    if (!isWorkAnchor(run.task)) {
      const parsed = workPayloadSchema.safeParse(
        workAtRun(issue, task?.task.work),
      );
      if (!parsed.success) {
        throw errors.UNAUTHORIZED({ message: 'run has no dispatchable Work' });
      }
      return {
        anchor: {
          type: 'github' as const,
          repo: run.task.repo,
          issue: run.task.issue,
          html_url: `https://github.com/${run.task.repo}/issues/${run.task.issue}`,
        },
        work: { spec: parsed.data.spec },
        ...shared,
      };
    }

    const work = workAtRun(issue, task?.task.work);
    if (work === undefined || task === undefined) {
      throw errors.UNAUTHORIZED({ message: 'run has no dispatchable Work' });
    }
    // `mintItem` never stores a payload that doesn't already pass this exact
    // schema, so a claimed run whose stored Work fails to parse here is not a
    // caller mistake -- it is a server bug (a schema tightened out from under
    // an already-stored task, or corrupted data). Logged with the parse
    // issues for diagnosis; the caller gets only the generic 500, never the
    // detail or raw stored value.
    const parsed = storedWorkPayloadSchema.safeParse(work);
    if (!parsed.success) {
      logger.error(
        'agent-lcars: claimed run has stored Work that no longer parses',
        { runId: run.runId, workId: run.task.workId, error: parsed.error },
      );
      throw new ORPCError('INTERNAL_SERVER_ERROR', {
        message: 'run has corrupted Work',
      });
    }
    const spec =
      triageContext === undefined
        ? parsed.data.spec
        : { ...parsed.data.spec, description: TRIAGE_DESCRIPTION };
    if (claw !== undefined) {
      // A repository-owned agent: the round pins the definition and message;
      // the brief carries the pinned files read back from GitHub.
      const workId = run.task.workId;
      const pinned = await agentRunBrief(
        run.sourceRevision?.input,
        createDispatchTokenProvider(process.env, { contents: 'read' }),
      ).catch((error: unknown) => {
        logger.error('agent-lcars: agent run brief unavailable', {
          runId: run.runId,
          workId,
          error,
        });
        throw new ORPCError('INTERNAL_SERVER_ERROR', {
          message: 'agent definition unavailable',
        });
      });
      const agent = {
        ...pinned,
        message: await plannerMessage(
          pinned.agent,
          parsed.data.origin.principal,
          pinned.message,
          context.agents,
        ),
      };
      return {
        id: run.task.workId,
        spec: claw,
        anchor: {
          type: 'work' as const,
          id: run.task.workId,
          title: claw.title,
          body: agent.message,
          html_url: `${consoleUrl()}/work/${run.task.workId}`,
        },
        ...shared,
        mode: 'claw' as const,
        claw: agent,
      };
    }
    const target = anchorTarget(run, task.task);
    return {
      id: run.task.workId,
      spec,
      ...(draftDeliveryRequested(run, task.task)
        ? {
            draftHandoff: {
              releasePrincipal: workPayloadSchema.parse(task.task.work).origin
                .principal,
            },
          }
        : {}),
      anchor: {
        type: 'work' as const,
        id: run.task.workId,
        title: spec.title,
        body: spec.description,
        target_repo: target.repo,
        html_url: `${consoleUrl()}/work/${run.task.workId}`,
      },
      ...shared,
    };
  }),

  introspect: os.introspect.handler(async ({ input, context }) => {
    let run = await requireRunToken(context, input.runId);
    const task = isWorkAnchor(run.task)
      ? (await context.store.readTask(run.task))?.task
      : undefined;
    // Native lookup may await cancellation or reclaim: authenticate again
    // after it, so the returned Run is the one the token still owns.
    if (isWorkAnchor(run.task))
      run = await requireRunToken(context, input.runId);
    if (clawRunSpec(run, task) !== undefined)
      throw new ORPCError('UNAUTHORIZED', {
        message: 'Claw runs have no repository identity',
      });
    const target = anchorTarget(run, task);
    const verifiedAt = context.now().toISOString();
    const validUntil = runRecoveryDeadline(run) ?? run.leaseExpiresAt;
    if (Date.parse(validUntil) <= context.now().getTime()) {
      throw new ORPCError('UNAUTHORIZED', { message: 'Run token expired' });
    }
    return {
      version: 1 as const,
      runId: run.runId,
      repository: target.repo,
      anchor: isWorkAnchor(run.task)
        ? { workId: run.task.workId }
        : { repo: run.task.repo, issue: run.task.issue },
      issueUrl:
        target.issue === undefined
          ? null
          : `https://github.com/${target.repo}/issues/${target.issue}`,
      verifiedAt,
      validUntil,
    };
  }),

  heartbeat: os.heartbeat.handler(async ({ input, context }) => {
    const run = await requireRunToken(context, input.runId);
    if (
      run.queue?.firstHeartbeatAt === undefined &&
      !context.draftHandoffV1 &&
      isWorkAnchor(run.task) &&
      draftDeliveryRequested(
        run,
        (await context.store.readTask(run.task))?.task,
      )
    )
      throw new ORPCError('CONFLICT', {
        message:
          'Requested draft handoff requires a compatible runner image; provider work must not start',
      });
    await requireCodeReviewAllowed(context, run);
    // Preserve the token that authenticated this callback through the atomic
    // Task+Run decision. A same-run release/reclaim changes this fingerprint.
    const renew = async () => {
      const renewed = await context.orchestrator.renew(
        run.runId,
        run.queue?.tokenHash ?? '',
        input.providerProcessStarted,
        run.params?.['mode'] === 'review' &&
          context.reviewerCheckoutV2 &&
          input.providerProcessStarted !== true
          ? brokeredReviewNote
          : undefined,
        input.sessionRestore,
        input.drive,
      );
      if (isRefusal(renewed))
        throw new ORPCError('UNAUTHORIZED', {
          message: 'Run heartbeat refused',
        });
      return renewed.run ?? run;
    };
    const renewed = usesCodexCredentials(run)
      ? await renewCodexCredentialLease(
          context,
          (await requireCodexRun(context, run.runId, 'renew')).run,
          renew,
        )
      : await renew();
    const expiresAt = renewed.leaseExpiresAt;
    return {
      runId: run.runId,
      expiresAt,
      ...(usesReviewerCheckout(renewed)
        ? { reviewerLogin: REVIEWER_BOT_LOGIN }
        : {}),
      // The Console refused this review as superseded: renew the lease so the
      // run can finalize, but tell the runner not to spend a correction round.
      ...(renewed.reviewSuperseded === undefined
        ? {}
        : { reviewSuperseded: true as const }),
    };
  }),

  evidence: os.evidence.handler(async ({ input, context }) => {
    const run = await requireRunToken(context, input.runId);
    const claimFingerprint = run.queue?.tokenHash;
    if (claimFingerprint === undefined)
      throw new ORPCError('UNAUTHORIZED', { message: 'Invalid run token' });
    // Beside the run, never in it: the run's outcome is `complete`'s alone.
    // The record is stored under the claim that authenticated this request
    // and read back only through the claim the run holds, so a claim the
    // run was taken from can never replace this claim's record. The write
    // takes no lock on the run: an evidence request the worker gave up on
    // cannot make its completion wait. The first record under a claim
    // stands, so a repeat changes nothing.
    await context.store.writeRunEvidence({
      runId: run.runId,
      claimFingerprint,
      // What is stored is never the report as sent: every word in it is
      // reduced to its closed list first.
      evidence: recordRunEvidence(input.evidence, context.now().toISOString()),
    });
    return { runId: run.runId };
  }),

  acceptSteers: os.acceptSteers.handler(async ({ input, context }) => {
    const run = await requireRunToken(context, input.runId);
    const accepted = await context.orchestrator.acceptSteers(
      run.runId,
      run.queue?.tokenHash ?? '',
      input.ids,
    );
    if (isRefusal(accepted))
      throw new ORPCError('UNAUTHORIZED', {
        message: 'Run no longer holds its claim',
      });
    return { runId: run.runId };
  }),

  placement: executor.placement.handler(async ({ input, context, errors }) => {
    const run = await context.store.readRun(input.runId);
    if (run === undefined) throw errors.NOT_FOUND();
    if (!context.principal.pipelines.includes(run.pipeline))
      throw errors.FORBIDDEN();
    const result = await context.orchestrator.observePlacement(
      input.runId,
      {
        subject: claimantSubject(context.principal),
        runner: input.runner,
        claimFingerprint: input.claimFingerprint,
      },
      input.placement,
    );
    if (isRefusal(result)) throw errors.FORBIDDEN();
    return { runId: input.runId };
  }),

  startupPlacement: executor.startupPlacement.handler(
    async ({ input, context, errors }) => {
      const run = await context.store.readRun(input.runId);
      if (run === undefined) throw errors.NOT_FOUND();
      if (!context.principal.pipelines.includes(run.pipeline))
        throw errors.FORBIDDEN();
      const result = await context.orchestrator.observeStartupPlacement(
        input.runId,
        {
          subject: claimantSubject(context.principal),
          runner: input.runner,
          claimFingerprint: input.claimFingerprint,
        },
        {
          jobUid: input.jobUid,
          observedAt: input.observedAt,
          placed: input.placed,
        },
      );
      if (isRefusal(result)) {
        if (result.reason === 'not-claimant') throw errors.FORBIDDEN();
        throw errors.CONFLICT();
      }
      return {
        runId: input.runId,
        jobUid: input.jobUid,
        expiresAt: runRecoveryDeadline(result.run ?? run) ?? run.leaseExpiresAt,
      };
    },
  ),

  claimStatus: executor.claimStatus.handler(
    async ({ input, context, errors }) => {
      const run = await context.store.readRun(input.runId);
      if (run === undefined) throw errors.NOT_FOUND();
      if (
        !context.principal.pipelines.includes(run.pipeline) ||
        run.queue?.claimedBySubject !== claimantSubject(context.principal) ||
        run.queue.claimedBy !== input.runner ||
        run.queue.tokenHash !== input.claimFingerprint
      ) {
        throw errors.FORBIDDEN();
      }
      // Expiry is not retirement: a heartbeat admitted before its deadline may
      // still commit. Only irreversible settlement permits executor cleanup.
      // The fingerprint also distinguishes same-millisecond release/reclaims.
      return {
        runId: run.runId,
        runner: input.runner,
        claimFingerprint: input.claimFingerprint,
        status: isLive(run.state) ? ('live' as const) : ('settled' as const),
      };
    },
  ),

  exit: executor.exit.handler(async ({ input, context, errors }) => {
    const run = await context.store.readRun(input.runId);
    if (run === undefined) throw errors.NOT_FOUND();
    // Declaring a worker gone kills the run and dispatches a retry, so it
    // needs ownership, not just capability: the executor must still hold
    // the run's pipeline grant AND be the authenticated principal that
    // claimed it, reporting under the same runner name. The ownership check
    // runs inside the settling transaction (`decide.ts`'s `executorExited`);
    // every ownership failure answers the same FORBIDDEN so a caller learns
    // nothing about another executor's claim. A missing grant is a fact about
    // the caller's own (changeable) configuration, so it carries its own
    // message: the executor retries it, while it never retries a claimant
    // mismatch, which cannot change.
    if (!context.principal.pipelines.includes(run.pipeline)) {
      throw errors.FORBIDDEN({ message: EXIT_PIPELINE_NOT_GRANTED });
    }
    const settled = await context.orchestrator.executorExited(run.runId, {
      subject: claimantSubject(context.principal),
      runner: input.runner,
      ...(input.claimFingerprint === undefined
        ? {}
        : { claimFingerprint: input.claimFingerprint }),
    });
    if (
      isRefusal(settled) &&
      settled.reason === 'credential-operation-pending'
    ) {
      throw new ORPCError('CONFLICT', {
        message: 'Credential operation pending recovery',
      });
    }
    if (isRefusal(settled) && settled.reason === 'not-claimant') {
      logger.warn(
        'agent-lcars: refused exit report for run %s from %s (runner %s): not its claimant',
        run.runId,
        context.principal.principal,
        input.runner,
      );
      throw errors.FORBIDDEN();
    }
    // A loss settlement always emits its outcome report; retiring the claim
    // of an already settled run emits nothing.
    if (isRefusal(settled) || settled.outbox.length === 0) {
      // The usual case: the worker reported its outcome, then exited. A
      // first report for a settled run retires its claim (physical exit).
      const current = (await context.store.readRun(run.runId)) ?? run;
      if (
        current.queue?.state === 'retired' &&
        current.result?.dependencyWorkId !== undefined
      ) {
        await context.store.wakeOutbox({
          entryId: agentDependencyEntryId(run.runId),
          now: context.now().toISOString(),
        });
        await drainAfterCompletion(context, run.runId);
      }
      return {
        runId: run.runId,
        state: current.state,
        ...(current.state === 'finished' && current.result !== undefined
          ? { ok: current.result.ok }
          : {}),
      };
    }
    logger.warn(
      'agent-lcars: run %s lost: executor %s reported its worker exited before completing',
      run.runId,
      input.runner,
    );
    if (usesCodexCredentials(run)) {
      try {
        await releaseCodexCredentialLease(context, run);
      } catch (error) {
        // The lease still expires on its own; never fail the loss report.
        logger.error(
          'agent-lcars: releasing the Codex lease of lost run %s failed: %s',
          run.runId,
          error,
        );
      }
    }
    // Deliver the loss outcome and dispatch the retry now, not on the next
    // maintenance tick. A drain failure leaves the entries pending for it.
    await drainAfterCompletion(context, run.runId, settled.task);
    return { runId: run.runId, state: 'lost' };
  }),

  complete: os.complete.handler(async ({ input, context }) => {
    const run = await requireRunToken(context, input.runId);
    // Same task fetch checkoutToken already needs below: a native run's
    // anchorTarget cannot resolve spec.target.repo from the run alone.
    const task = (await context.store.readTask(run.task))?.task;
    // A claw run has no repository: its spec, not `workPayloadSchema`'s
    // `deliverable`, permits exactly a report. Every other run keeps the
    // repository-bound mapper and its exact reference checks.
    const claw = isWorkAnchor(run.task) ? clawRunSpec(run, task) : undefined;
    const target = claw === undefined ? anchorTarget(run, task) : undefined;
    // The shared outcome mapper validates exact references against this
    // stored run's anchor and mode, not caller-supplied identity metadata.
    let dependencyWorkId: string | undefined;
    if (input.outcome === 'wait-for-agent') {
      const workId = workIdSchema.safeParse(input.outcomeReference);
      if (
        !workId.success ||
        !(await supportsAgentDependencyWait(context.store, run, task))
      )
        throw new ORPCError('CONFLICT', {
          message: 'Invalid implementation dependency wait',
        });
      const child = (await context.store.readTask({ workId: workId.data }))
        ?.task;
      if (
        storedWorkPayloadSchema.safeParse(child?.work).data?.origin
          .principal !== runCaller(run.runId) ||
        storedClawWorkSpec(child?.work) === undefined
      )
        throw new ORPCError('NOT_FOUND');
      dependencyWorkId = workId.data;
    }
    let result: RunResult =
      dependencyWorkId !== undefined
        ? { ok: true, summary: 'waiting-for-agent', dependencyWorkId }
        : target === undefined
          ? toClawRunResult(input.outcome, input.message)
          : toRunResult(
              target.repo,
              input.outcome,
              input.outcomeReference,
              input.message,
              {
                issue: target.issue,
                mode: run.params?.mode,
                report:
                  isWorkAnchor(run.task) &&
                  workPayloadSchema.safeParse(task?.work).data?.spec
                    .deliverable === 'report',
                recoveredAfterProviderExit: input.recoveredAfterProviderExit,
              },
            );
    let publishTriage = false;
    if (triageBriefContext(run) !== undefined && result.ok) {
      try {
        if (result.summary !== 'report')
          throw new Error('Triage requires a structured report');
        parseTriageReport(run, result.message);
        publishTriage = true;
      } catch {
        logger.warn('agent-lcars: invalid triage report for %s', run.runId);
        result = { ...result, ok: false, summary: 'invalid-triage-report' };
      }
    }
    // A review run's verdict must name the head it was dispatched for.
    const reviewHead = run.params?.['reviewHead'];
    const reviewReference = outcomeReferenceSchema.safeParse(
      input.outcomeReference,
    );
    if (
      result.ok &&
      result.summary === 'review' &&
      run.params?.mode === 'review' &&
      !isWorkAnchor(run.task) &&
      target !== undefined &&
      typeof reviewHead === 'string' &&
      reviewReference.success &&
      reviewReference.data.kind === 'review'
    ) {
      try {
        const provider = context.reviewerTokens ?? context.tokens;
        const check = await verifyReviewCompletion({
          repo: target.repo,
          number: run.task.issue,
          reviewId: reviewReference.data.id,
          reviewHead,
          token: await provider.tokenFor(target.repo),
          ...(context.githubFetch === undefined
            ? {}
            : { fetchImpl: context.githubFetch }),
        });
        if (check.kind === 'head-mismatch') {
          logger.warn(
            'agent-lcars: review run %s approved %s instead of its dispatched head %s; approval withdrawn',
            run.runId,
            check.reviewedCommit,
            reviewHead,
          );
          result = {
            ok: false,
            summary: 'review-head-mismatch',
            ...(result.ref === undefined ? {} : { ref: result.ref }),
          };
        }
      } catch (error) {
        if (!(error instanceof ReviewCompletionUnavailable)) throw error;
        logger.warn(
          'agent-lcars: could not verify review run %s at completion:',
          run.runId,
          error,
        );
        throw new ORPCError('SERVICE_UNAVAILABLE', {
          message: 'Review verification temporarily unavailable',
        });
      }
    }
    // The Console itself refused this review's verdict or park because the
    // pull request moved on: a routine race, not a failed review, whatever
    // then stopped the run. Read the marker from the stored run, never from
    // the worker's report. A withdrawn approval keeps its own summary, and a
    // provider stop keeps its summary so the provider cooldown still opens
    // (the orchestrator mints no fallback for a marked run either way).
    if (
      run.reviewSuperseded !== undefined &&
      !result.ok &&
      !['review-head-mismatch', 'provider-limit', 'provider-capacity'].includes(
        result.summary ?? '',
      )
    ) {
      result = { ...result, summary: REVIEW_SUPERSEDED_SUMMARY };
    }
    const deliveryCorrection =
      run.params?.deliveryPredecessor !== undefined ||
      (task !== undefined &&
        deliveryWaiting(task) &&
        task.delivery?.runId !== run.runId);
    let delivery: DeliveryBinding | undefined;
    if (
      deliveryCorrection &&
      result.ok &&
      (result.summary === 'no-op' ||
        (result.summary === 'comment' &&
          run.params?.deliveryPredecessor === undefined)) &&
      task?.delivery !== undefined
    ) {
      let unchanged: DeliveryBinding | undefined;
      try {
        unchanged = await (
          context.loadUnchangedDeliveryBinding ?? unchangedDeliveryBinding
        )(
          { tokens: context.tokens },
          { run, binding: task.delivery, now: context.now().toISOString() },
        );
      } catch (error) {
        if (error instanceof DeliveryReadUnavailable)
          throw new ORPCError('SERVICE_UNAVAILABLE', {
            message: 'Delivery evidence temporarily unavailable',
          });
        logger.warn(
          'agent-lcars: could not verify the no-op delivery correction %s:',
          run.runId,
          error,
        );
      }
      if (result.summary === 'no-op') {
        delivery = unchanged;
        // The task delivered a PR; only the correction had nothing to do. A
        // `no-op` here would release workflow steps that wait for the merge.
        if (delivery !== undefined)
          result = {
            ...result,
            summary: 'pull-request',
            ref: `https://github.com/${delivery.repo}/pull/${delivery.number}`,
          };
      } else if (unchanged?.state === 'complete') {
        delivery = unchanged;
      }
    }
    if (
      deliveryCorrection &&
      delivery === undefined &&
      result.ok &&
      result.summary !== 'park' &&
      (!['pull-request', 'merged-deliverable'].includes(result.summary ?? '') ||
        !/\/pull\/\d+$/u.test(result.ref ?? ''))
    ) {
      logger.warn(
        'agent-lcars: refused %s from delivery correction %s: its PR still needs a correction',
        result.summary,
        run.runId,
      );
      throw new ORPCError('CONFLICT', {
        message:
          'A delivery correction must publish its freshly marked PR, explicitly park, or report no-op once its PR needs no change',
      });
    }
    let deliveryRefused = false;
    const reference = result.ref?.match(/\/pull\/(\d+)$/u);
    const requestedDraft = draftDeliveryRequested(run, task);

    if (requestedDraft && result.ok && !reference && result.summary !== 'park')
      throw new ORPCError('CONFLICT', {
        message:
          'Requested draft Work must hand off its draft PR or explicitly park',
      });
    const samePullRequestAnchor =
      reference !== undefined &&
      reference !== null &&
      !isWorkAnchor(run.task) &&
      run.task.issue === Number(reference[1]);
    if (
      result.ok &&
      delivery === undefined &&
      reference !== undefined &&
      reference !== null &&
      !samePullRequestAnchor &&
      (result.summary !== 'park' || requestedDraft) &&
      run.params?.mode !== 'review'
    ) {
      if (task === undefined || target === undefined)
        throw new ORPCError('CONFLICT', {
          message: 'Ready delivery evidence missing',
        });
      try {
        delivery = await (
          requestedDraft
            ? (context.loadDraftDeliveryBinding ?? draftDeliveryBinding)
            : (context.loadReadyDeliveryBinding ?? readyDeliveryBinding)
        )(
          { tokens: context.tokens },
          {
            run,
            task,
            repo: target.repo,
            number: Number(reference[1]),
            now: context.now().toISOString(),
          },
        );
        if (requestedDraft && result.summary !== 'park')
          result = { ...result, summary: 'pull-request' };
      } catch (error) {
        if (
          error instanceof ReadyDeliveryRefusal &&
          error.reason === 'draft-hold' &&
          endsWithPark(result.message)
        ) {
          // The worker left the draft for someone to release, and said so.
          result = { ...result, summary: 'park' };
        } else if (error instanceof ReadyDeliveryRefusal) {
          // Settle through the same authenticated report transaction. The
          // rejected artifact never establishes delivery ownership, and only
          // this attempt's verified PR is retained for diagnosis.
          const ref = result.ref;
          result = {
            ok: false,
            summary: 'ready-delivery-refused',
            message: error.reason,
            ...(error.reason === 'invalid-pr-claim' || ref === undefined
              ? {}
              : { ref }),
          };
          deliveryRefused = true;
        } else if (error instanceof DeliveryReadUnavailable) {
          throw new ORPCError('SERVICE_UNAVAILABLE', {
            message: 'Delivery evidence temporarily unavailable',
          });
        } else if (
          error instanceof UnqualifiedDeliveryError &&
          !deliveryCorrection &&
          result.summary === 'pull-request'
        ) {
          // The exact ready PR can settle without ownership while its
          // repository's arming workflow catches up.
          logger.warn(
            'agent-lcars: ready delivery handoff not established for %s; settling the PR without delivery ownership: %s',
            run.runId,
            error.message,
          );
        } else {
          logger.warn(
            'agent-lcars: ready delivery handoff refused for %s: evidence unavailable or unqualified',
            run.runId,
          );
          throw new ORPCError('CONFLICT', {
            message:
              'Ready delivery handoff refused; exact review and protected delivery evidence required',
          });
        }
      }
    }
    // The whole message goes out of line when it overflows the inline
    // preview, before settlement: it is content-addressed, so a refused or
    // duplicate completion can never replace a settled run's message.
    const settled = await context.orchestrator.report(
      run.runId,
      await externalizeRunMessage(context.store, run.runId, result),
      run.queue?.tokenHash ?? '',
      undefined,
      delivery,
      publishTriage,
      await completionActivity(run, context.sessionsFor),
    );
    if (
      isRefusal(settled) &&
      settled.reason === 'credential-operation-pending'
    ) {
      throw new ORPCError('CONFLICT', {
        message: 'Credential operation pending recovery',
      });
    }
    if (isRefusal(settled) && settled.reason === 'not-claimant') {
      throw new ORPCError('UNAUTHORIZED', { message: 'Run claim changed' });
    }
    if (
      !isRefusal(settled) &&
      settled.run?.credentialPendingResult !== undefined
    ) {
      return {
        runId: run.runId,
        state: deliveryRefused
          ? 'ready-delivery-refusal-pending'
          : 'completion-pending',
      };
    }
    // #1799: this is the route that CREATES the `report-outcome` outbox
    // entry (`orchestrator.report`'s `settle`), but it used to be the
    // one mutating route that never drained it -- every other one
    // (`work-router.ts`'s cancel/redispatch, `work-reply.ts`,
    // `work-mint.ts`, `github-work-admission.ts`,
    // `orchestrator-routes.ts`'s reconcile) does. The outcome comment
    // and `status:needs-human` label then waited on an unrelated
    // webhook delivery or the 30-minute reconcile tick instead of
    // landing right away. Only on a settled report: a refusal (stale
    // lease, already-settled run) created no new entry, so there is
    // nothing fresh for this drain to deliver.
    // A terminal claim cannot be released/reclaimed. Its transaction snapshot
    // can safely authorize cleanup of that same credential lease even when
    // a concurrent cancel/report settled it first. Live refusals and changed
    // fingerprints never release another attempt's credential ownership.
    const terminalSameClaim =
      isRefusal(settled) &&
      settled.existingRun !== undefined &&
      !isLive(settled.existingRun.state) &&
      settled.existingRun.queue?.tokenHash === run.queue?.tokenHash;
    if (!isRefusal(settled) || terminalSameClaim) {
      try {
        if (!isRefusal(settled))
          await drainAfterCompletion(context, run.runId, settled.task);
      } finally {
        if (usesCodexCredentials(run)) {
          await releaseCodexCredentialLease(context, run);
        }
      }
      if (
        !isRefusal(settled) &&
        !isWorkAnchor(run.task) &&
        context.reconcilePullRequestRemediation !== undefined
      ) {
        const taskAnchor = run.task;
        await context.store
          .readGithubAnchorProjection(taskAnchor)
          .then((projection) =>
            projection?.kind === 'issue'
              ? undefined
              : context.reconcilePullRequestRemediation?.(taskAnchor, {
                  afterRun: settled.run ?? run,
                }),
          )
          .catch((error: unknown) => {
            logger.warn(
              'agent-lcars: post-completion PR remediation check failed for %s:',
              run.runId,
              error,
            );
          });
      }
    }
    if (dependencyWorkId !== undefined && isRefusal(settled)) {
      throw new ORPCError('CONFLICT', {
        message: 'Implementation dependency wait was refused',
      });
    }
    return {
      runId: run.runId,
      state: isRefusal(settled)
        ? settled.reason
        : deliveryRefused
          ? 'ready-delivery-refused'
          : 'finished',
    };
  }),

  checkoutToken: os.checkoutToken.handler(({ input, context }) =>
    mintCheckoutToken(input.runId, context, false),
  ),

  reviewerCheckoutToken: os.reviewerCheckoutToken.handler(
    ({ input, context }) => mintCheckoutToken(input.runId, context, true),
  ),

  submitReview: os.submitReview.handler(async ({ input, context, errors }) => {
    const { runId, commit_id, event, body, comments } = input;
    const run = await requireRunToken(context, runId);
    if (run.params?.['mode'] !== 'review' || isWorkAnchor(run.task)) {
      throw errors.FORBIDDEN({ message: 'Not a GitHub review run' });
    }
    const generation = parseRunGeneration(runId);
    if (
      generation === undefined ||
      generation < 1 ||
      run.params['reviewHead'] !== commit_id ||
      !usesReviewerCheckout(run) ||
      (event === 'APPROVE' && comments.length > 0)
    ) {
      throw errors.CONFLICT({ message: 'Review head or verdict refused' });
    }
    const { repo, issue } = run.task;
    const [owner, name] = repo.split('/');
    const url = `https://api.github.com/repos/${repo}/pulls/${issue}`;
    const marker = `<!-- attempt-claim:${formatAttemptId({ generation, intentId: runId })} -->`;
    const reviewBody = withoutLine(body, marker);
    if (!reviewBody || reviewBody.includes('<!-- attempt-claim:')) {
      throw errors.CONFLICT({
        message:
          'Review body contains a missing verdict or foreign attempt marker',
      });
    }
    const criteria = readAcceptance(reviewBody);
    if (
      criteria === null ||
      (event === 'APPROVE' && criteria?.some((c) => c.status === 'failed'))
    ) {
      throw errors.UNPROCESSABLE_CONTENT({
        message:
          'Use one valid lcars-acceptance array. A failed criterion requires REQUEST_CHANGES.',
      });
    }
    const findings = readFindingReceipt(reviewBody);
    if (
      findings === null ||
      (event === 'APPROVE' &&
        findings?.some((row) => row.disposition === 'blocking'))
    ) {
      throw errors.UNPROCESSABLE_CONTENT({
        message:
          'Use one valid lcars-findings array. A blocking finding requires REQUEST_CHANGES.',
      });
    }
    const verdict = `${reviewBody}\n\n${marker}`;
    let token: string;
    try {
      if (!context.reviewerTokens) throw new Error('Missing review provider');
      token = await context.reviewerTokens.tokenFor(repo);
    } catch {
      throw errors.BAD_GATEWAY({ message: 'GitHub reviewer unavailable' });
    }
    const headers = {
      authorization: `Bearer ${token}`,
      accept: 'application/vnd.github+json',
      'content-type': 'application/json',
    };
    const client = createGithubClient(token, {
      timeoutMs: 10_000,
      fetchInit: { redirect: 'error' },
    });
    const readHead = () => readPullRequestHead(repo, issue, token);

    if (findings !== undefined) {
      let missing: string[];
      try {
        const reviews = await client.paginate(client.rest.pulls.listReviews, {
          owner,
          repo: name,
          pull_number: issue,
          per_page: 100,
        });
        missing = missingFindingIds(reviews, findings);
      } catch (error) {
        logGithubReadFailure('finding history', runId, error);
        throw errors.BAD_GATEWAY({
          message: 'GitHub finding history unavailable or invalid',
        });
      }
      if (missing.length)
        throw errors.UNPROCESSABLE_CONTENT({
          message: `Retain prior finding IDs, including resolved findings: ${missing.join(', ')}`,
        });
    }

    if (criteria?.some((row) => row.id)) {
      const reviews = await client
        .paginate(client.rest.pulls.listReviews, {
          owner,
          repo: name,
          pull_number: issue,
          per_page: 100,
        })
        .catch((error: unknown) => {
          logGithubReadFailure('acceptance history', runId, error);
          throw errors.BAD_GATEWAY({
            message: 'GitHub acceptance history unavailable',
          });
        });
      const missing = missingAcceptanceIds(reviews, criteria);
      if (missing.length)
        throw errors.UNPROCESSABLE_CONTENT({
          message: `Retain prior acceptance requirement IDs, including unmet requirements: ${missing.slice(0, 32).join(', ')}`,
        });
    }

    if (event === 'APPROVE') {
      // An approval says the reviewer's blockers are gone; its own open
      // threads would still hold the merge, so resolve or keep them first.
      // Read before the ownership, head and policy checks so they stay the
      // last reads before publication.
      const unresolved = await readUnresolvedReviewerThreads(
        repo,
        issue,
        token,
      ).catch((error: unknown) => {
        logGithubReadFailure('review threads', runId, error);
        throw errors.BAD_GATEWAY({
          message: 'GitHub review threads unavailable',
        });
      });
      if (unresolved.length > 0) {
        throw errors.CONFLICT({
          message: `Approval refused: your review threads ${unresolved.join(' ')} are unresolved, and GitHub holds the merge until they are. Resolve each one fixed at this head with \`lcars work review resolve-threads <thread-id>...\` and submit again, or request changes for a blocker that remains.`,
        });
      }
    }
    // Recheck ownership before reading the live head, so the GitHub read
    // immediately precedes publication.
    const task = await context.store.readTask(run.task);
    const renewed = await requireRunToken(context, runId);
    if (task?.task.activeRunId !== renewed.runId) {
      throw errors.CONFLICT({
        message: 'Review run no longer owns the pull request',
      });
    }
    const head = await readHead().catch((error: unknown) => {
      logGithubReadFailure('pull request head', runId, error);
      throw errors.BAD_GATEWAY({ message: 'GitHub pull request unavailable' });
    });
    if (head !== commit_id) {
      await recordReviewSuperseded(context, renewed, head);
      throw errors.CONFLICT({ message: SUPERSEDED_REVIEW_MESSAGE });
    }
    await requireCodeReviewAllowed(context, renewed);
    let rawPublication: unknown;
    try {
      ({ data: rawPublication } = await client.rest.pulls.createReview({
        owner,
        repo: name,
        pull_number: issue,
        commit_id,
        event,
        body: verdict,
        comments,
      }));
    } catch (error) {
      if (isGithubHttpError(error)) {
        logger.warn(
          'agent-lcars: GitHub review publication returned HTTP %s for %s',
          error.response.status,
          runId,
        );
        if (error.response.status === 422) {
          const detail = error.response.data as
            { message?: unknown; errors?: unknown } | undefined;
          throw errors.UNPROCESSABLE_CONTENT({
            message:
              formatGithubErrorDetail(detail?.message, detail?.errors, token) ||
              'GitHub rejected the review payload',
          });
        }
        throw errors.BAD_GATEWAY({
          message: 'GitHub review publication unavailable',
        });
      }
      logger.warn(
        'agent-lcars: GitHub review publication request failed for %s',
        runId,
      );
      throw errors.BAD_GATEWAY({
        message: 'GitHub review publication unavailable',
      });
    }

    const publication = z
      .object({ id: z.number().int(), html_url: z.url() })
      .safeParse(rawPublication);
    if (!publication.success) {
      logger.warn(
        'agent-lcars: GitHub returned an invalid review receipt for %s',
        runId,
      );
      throw errors.BAD_GATEWAY({
        message: 'GitHub review publication unavailable',
      });
    }
    const published = publication.data;

    if (event === 'APPROVE') {
      // GitHub can accept the approval for a historical commit after the push
      // that would have dismissed it. Withdraw it if we cannot confirm the head.
      const verifiedHead = await readHead().catch((error: unknown) => {
        logGithubReadFailure('approved head', runId, error);
        return undefined;
      });
      if (verifiedHead !== commit_id) {
        try {
          await dismissGithubReview(
            url,
            published.id,
            'The reviewed head could not be confirmed after approval.',
            headers,
          );
        } catch {
          logger.error(
            'agent-lcars: could not withdraw review %s on %s#%s after head verification failed',
            published.id,
            repo,
            issue,
          );
          throw errors.BAD_GATEWAY({
            message: 'GitHub review dismissal unavailable',
          });
        }
        if (verifiedHead === undefined) {
          throw errors.BAD_GATEWAY({
            message: 'GitHub pull request unavailable after approval',
          });
        }
        await recordReviewSuperseded(context, renewed, verifiedHead);
        throw errors.CONFLICT({
          message: `${SUPERSEDED_REVIEW_MESSAGE} The approval was withdrawn.`,
        });
      }
    }
    return published;
  }),

  parkReview: os.parkReview.handler(async ({ input, context, errors }) => {
    const { run, token } = await reviewerPublication(
      context,
      input.runId,
      errors,
    );
    const { repo, issue } = run.task as { repo: string; issue: number };
    const [owner, name] = repo.split('/');
    const generation = parseRunGeneration(run.runId) ?? 0;
    const claim = `<!-- attempt-claim:${formatAttemptId({ generation, intentId: run.runId })} -->`;
    const body = withoutLine(input.body, claim);
    if (body.includes('<!-- attempt-claim:')) {
      throw errors.CONFLICT({
        message: 'Park body carries a foreign attempt marker',
      });
    }
    // A moved head is not a reason to park: refuse, so the run settles without
    // a verdict and the new head is reviewed automatically.
    const reviewHead = run.params?.['reviewHead'];
    if (typeof reviewHead === 'string') {
      const head = await readPullRequestHead(repo, issue, token).catch(
        (error: unknown) => {
          logGithubReadFailure('pull request head', run.runId, error);
          throw errors.BAD_GATEWAY({
            message: 'GitHub pull request unavailable',
          });
        },
      );
      if (head !== reviewHead) {
        await recordReviewSuperseded(context, run, head);
        throw errors.CONFLICT({ message: SUPERSEDED_REVIEW_MESSAGE });
      }
    }
    if (humanAskFromHandoff(body) === undefined) {
      throw errors.CONFLICT({
        message:
          'Park body must start with "Human ask: <1-400 characters>" naming the required human decision or action',
      });
    }
    const client = createGithubClient(token, {
      timeoutMs: 10_000,
      fetchInit: { redirect: 'error' },
    });
    let status: number;
    let rawComment: unknown;
    try {
      ({ status, data: rawComment } = await client.rest.issues.createComment({
        owner,
        repo: name,
        issue_number: issue,
        body: `${body}\n\n<!-- agent-result:v1:park -->\n${claim}`,
      }));
    } catch (error) {
      if (isGithubHttpError(error)) {
        logger.warn(
          'agent-lcars: review park comment returned HTTP %s for %s',
          error.response.status,
          run.runId,
        );
      }
      throw errors.BAD_GATEWAY({ message: 'GitHub review unavailable' });
    }
    const comment = z
      .object({ id: z.number().int(), html_url: z.url() })
      .safeParse(rawComment);
    if (status !== 201 || !comment.success) {
      logger.warn(
        'agent-lcars: review park comment returned HTTP %s for %s',
        status,
        run.runId,
      );
      throw errors.BAD_GATEWAY({ message: 'GitHub review unavailable' });
    }
    return comment.data;
  }),

  resolveReviewThreads: os.resolveReviewThreads.handler(
    async ({ input, context, errors }) => {
      const { run, token } = await reviewerPublication(
        context,
        input.runId,
        errors,
      );
      const readClient = createGithubClient(token, {
        timeoutMs: 10_000,
        fetchInit: { redirect: 'error' },
      });
      const graphql = async (
        query: string,
        variables: object,
        client = readClient,
      ) => {
        try {
          const { data } = await client.request('POST /graphql', {
            query,
            variables,
          });
          return (data ?? {}) as {
            data?: Record<string, unknown>;
            errors?: unknown;
          };
        } catch {
          throw errors.BAD_GATEWAY({ message: 'GitHub review unavailable' });
        }
      };
      const { repo, issue } = run.task as { repo: string; issue: number };
      // GitHub refuses `resolveReviewThread` to a token without
      // `contents: write` (#4166); mint that only once a thread has been
      // proven to be this reviewer's own on this run's pull request.
      let threadClient: ReturnType<typeof createGithubClient> | undefined;
      const resolveClient = async () => {
        if (threadClient) return threadClient;
        let threadToken: string;
        try {
          if (!context.reviewerThreadTokens)
            throw new Error('Missing review thread provider');
          threadToken = await context.reviewerThreadTokens.tokenFor(repo);
        } catch {
          throw errors.BAD_GATEWAY({ message: 'GitHub reviewer unavailable' });
        }
        threadClient = createGithubClient(threadToken, {
          timeoutMs: 10_000,
          fetchInit: { redirect: 'error' },
        });
        return threadClient;
      };
      const resolved: string[] = [];
      const refused: string[] = [];
      for (const threadId of new Set(input.threadIds)) {
        const thread = reviewThreadSchema.safeParse(
          (
            await graphql(
              `
                query ($id: ID!) {
                  node(id: $id) {
                    ... on PullRequestReviewThread {
                      isResolved
                      pullRequest {
                        number
                        repository {
                          nameWithOwner
                        }
                      }
                      comments(first: 1) {
                        nodes {
                          author {
                            __typename
                            login
                          }
                        }
                      }
                    }
                  }
                }
              `,
              { id: threadId },
            )
          ).data?.['node'],
        );
        // GraphQL names an App's bot account by its bare slug; only a Bot
        // actor may carry it, so a person's account of the same name fails.
        const actor = thread.success
          ? thread.data.comments.nodes[0]?.author
          : undefined;
        const author =
          actor?.__typename === 'Bot'
            ? normalizeGraphqlActorLogin(actor)?.toLowerCase()
            : undefined;
        // Only this reviewer's own threads on this run's pull request: a
        // person's thread, or another PR's, is never the run's to resolve.
        if (
          !thread.success ||
          thread.data.pullRequest.number !== issue ||
          thread.data.pullRequest.repository.nameWithOwner.toLowerCase() !==
            repo.toLowerCase() ||
          author === undefined ||
          !LCARS_REVIEW_THREAD_AUTHORS.has(author)
        ) {
          refused.push(threadId);
          continue;
        }
        if (thread.data.isResolved) {
          resolved.push(threadId);
          continue;
        }
        const result = await graphql(
          `
            mutation ($id: ID!) {
              resolveReviewThread(input: { threadId: $id }) {
                thread {
                  id
                  isResolved
                }
              }
            }
          `,
          { id: threadId },
          await resolveClient(),
        );
        const mutated = z
          .object({
            resolveReviewThread: z.object({
              thread: z.object({ isResolved: z.literal(true) }),
            }),
          })
          .safeParse(result.data);
        if (mutated.success) {
          resolved.push(threadId);
          continue;
        }
        logger.warn(
          'agent-lcars: GitHub refused to resolve review thread %s on %s#%d for run %s: %s',
          threadId,
          repo,
          issue,
          run.runId,
          JSON.stringify(result.errors ?? result.data ?? null),
        );
        refused.push(threadId);
      }
      return { resolved, refused };
    },
  ),

  codexAuth: os.codexAuth.handler(async ({ input, context, errors }) => {
    const { run, repository } = await requireCodexRun(
      context,
      input.runId,
      'restore',
    );
    try {
      return await restoreCodexCredential(context, run, repository);
    } catch (error) {
      return codexAuthError(error, errors);
    }
  }),

  persistCodexAuth: os.persistCodexAuth.handler(
    async ({ input, context, errors }) => {
      const { run, repository } = await requireCodexRun(
        context,
        input.runId,
        'save',
      );
      try {
        return await persistCodexCredential(context, run, repository, input);
      } catch (error) {
        return codexAuthError(error, errors);
      }
    },
  ),
});

export function createRunsHandler(): OpenAPIHandler<RunsContext> {
  return new OpenAPIHandler(runsRouter);
}
