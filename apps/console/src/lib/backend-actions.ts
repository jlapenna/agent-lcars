import { createHash, randomUUID } from 'node:crypto';

import {
  fitsWorkParamText,
  formatQuickTaskMarker,
  isDispatchPipeline,
  parseTerminalQuickTaskBody,
  quickTaskDigest as sharedQuickTaskDigest,
  WORK_PARAM_TEXT_TOO_LARGE,
} from '@agent-lcars/dispatch-contracts';
import { logger } from '@agent-lcars/logging';
import type { Task } from '@agent-lcars/orchestrator';
import { storedWorkPayloadSchema, workPayloadSchema } from '@agent-lcars/work';

import {
  stripConsoleReplyMarker,
  withConsoleReplyMarker,
} from './console-reply-marker';
import { refreshCurrentGithubAnchorProjection } from './github-anchor-refresh';
import { REPO_HEADER } from './github-app-tokens';
import {
  createGithubUserClient,
  getGithubClient,
  type WatchedRepo,
} from './github-client';
import { formatGithubErrorDetail } from './github-error-detail';
import { admitGithubWork } from './github-work-admission';
import { recordOperatorComment } from './operator-comment-observability';
import { describeRefusedOperatorToken } from './operator-token-check';
import { createOrchestratorRuntime } from './orchestrator-runtime';
import { selectPullRequestRemediation } from './pr-review-routing';
import { type Pipeline } from './primary-action';
import {
  agentIntegration,
  hasCrossRepoOption,
  matchingAgentPipelines,
  repoKey,
  selectedReplyPipeline,
  supportedAgentPipelines,
} from './watched-repo';
import { workPayloadFromGithub } from './work-from-github';
import { freshSessionParams } from './work-resume-session';

const sha256Hex = (input: string): string =>
  createHash('sha256').update(input).digest('hex');

/** `params.crossRepo` is present, and `'true'`, iff the anchor's current
 *  GitHub labels (re-read at the dispatch boundary, same as every other
 *  label-derived decision in this file) carry `agent-option:cross-repo`.
 *  Mirrors `orchestrator-ingest.ts`'s `crossRepoParams` for the console's
 *  own dispatch paths. */
function crossRepoParam(labels: string[]): Record<string, string> {
  return hasCrossRepoOption(labels) ? { crossRepo: 'true' } : {};
}

export class ActionError extends Error {
  constructor(
    message: string,
    public statusCode: number,
  ) {
    super(message);
    this.name = 'ActionError';
  }
}

function requireAgentIntegration(repo: WatchedRepo, pipeline: Pipeline) {
  const integration = agentIntegration(repo, pipeline);
  if (!integration) {
    throw new ActionError(
      `${repo.owner}/${repo.name} does not declare a ${pipeline} agent integration`,
      400,
    );
  }
  return integration;
}

export function isNotFound(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'status' in error &&
    (error as { status: unknown }).status === 404
  );
}

/** Console writes receive the authoritative GitHub mutation response before
 * the asynchronous webhook. Refresh the same durable projection that the
 * webhook owns so the following render observes that write; this is an exact
 * control-plane read, not a render-time compatibility lookup. */
async function refreshGithubMutation(
  repo: WatchedRepo,
  issueNumber: number,
): Promise<void> {
  await refreshCurrentGithubAnchorProjection({
    repo: repoKey(repo),
    issue: issueNumber,
  });
}

// Replying or retriggering hands the ball back to the agent. The agent
// applies `status:needs-human`; handing work back clears it centrally. Also
// exposed as its own console action for stale trackers that need no reply.
export async function clearNeedsHumanLabel(
  repo: WatchedRepo,
  issueNumber: number,
): Promise<void> {
  const octokit = getGithubClient();
  try {
    await octokit.rest.issues.removeLabel({
      owner: repo.owner,
      repo: repo.name,
      issue_number: issueNumber,
      name: 'status:needs-human',
    });
  } catch (error) {
    // 404 = the label wasn't set. Anything else: the primary action already
    // succeeded, so a failed label cleanup should not fail the request.
    if (!isNotFound(error)) {
      // %s, not a template literal: issueNumber is declared `number`, but a
      // Server Action's arguments aren't runtime-type-checked at the HTTP
      // boundary, so treat it as untrusted input here (CodeQL
      // js/tainted-format-string) rather than interpolating it into the
      // format string itself.
      logger.error(
        'agent-lcars: failed to clear status:needs-human on #%s:',
        issueNumber,
        error,
      );
    }
    // Either way, the label write itself did not happen (already absent, or
    // failed outright) - nothing changed for the orchestrator to catch up
    // on.
    return;
  }
  await refreshGithubMutation(repo, issueNumber);
  // Label presentation is authoritative now. Unrelated lease/outbox maintenance
  // stays on the durable work.cron tick; it owns no label state to refresh.
}

/**
 * What a console reply actually did, so the caller can say so instead of
 * reporting a uniform success. `dispatched: false` is the ordinary,
 * non-error outcome for a comment on an item no agent owns - the case that
 * used to be indistinguishable from a real handoff (#1869).
 */
const GITHUB_SIGN_IN_AGAIN =
  'GitHub authorization failed. Sign out and sign in again, then retry.';

/**
 * The operator's GitHub user token is missing or GitHub refused it. GitHub
 * invalidates these tokens on its own schedule and the session cannot renew
 * one itself, so only a fresh GitHub authorization recovers. Callers report
 * this distinctly so the console can start that authorization for the
 * operator; the message is what they read if it cannot.
 */
export class GithubReauthRequiredError extends ActionError {
  constructor(
    /** GitHub's own reason for a refused token; absent for a missing one. */
    readonly githubMessage?: string,
    /** GitHub's id for the refused request, which its support can trace. */
    readonly githubRequestId?: string,
  ) {
    super(GITHUB_SIGN_IN_AGAIN, 401);
    this.name = 'GithubReauthRequiredError';
  }
}

export interface ReplyOptions {
  /** Only an explicit choice can hand off an unlabeled PR or an admitted item. */
  handoff?: boolean;
  resume?: boolean;
}

export interface PostCommentResult {
  url: string;
  retryCommentId?: number;
  dispatched: boolean;
  dispatchWarning?: ReplyDispatchWarning;
}

export type AssignPipelineWarning =
  'dispatch-failed' | 'assignment-update-failed' | 'projection-refresh-failed';

/** Why a posted reply was not dispatched although the caller chose an agent. */
export type ReplyDispatchWarning =
  | AssignPipelineWarning
  | 'admitted-pipeline-mismatch'
  | 'provider-handoff-requested'
  | 'provider-handoff-failed';

export interface AssignPipelineResult {
  dispatched: true;
  warning?: AssignPipelineWarning;
}

/** The signed-in console operator a reply is posted as. */
export interface CommentActor {
  login: string;
  /** The operator's GitHub user token from the server-side session. */
  githubToken: string;
  /** Epoch ms of the sign-in that issued the token, when the session knows. */
  githubTokenIssuedAt?: number;
}

/** A missing operator token asks for a fresh sign-in rather than letting
 *  the write fall back to the GitHub App identity. */
function requireOperatorToken(actor: CommentActor): void {
  if (!actor.githubToken) {
    recordOperatorComment('missing_token');
    throw new GithubReauthRequiredError();
  }
}

/**
 * Runs one GitHub write as the signed-in operator. Agents read authorship as
 * authority, so text a maintainer typed must never be attributed to the App
 * (jlapenna/homelab#2725). A rejected token asks for a fresh sign-in instead
 * of surfacing a bare 401: retrying with it cannot succeed.
 */
async function asOperator<T>(
  actor: CommentActor,
  write: (octokit: ReturnType<typeof createGithubUserClient>) => Promise<T>,
): Promise<T> {
  requireOperatorToken(actor);
  return write(createGithubUserClient(actor.githubToken)).catch(
    (error: unknown) => {
      if (
        typeof error === 'object' &&
        error !== null &&
        'status' in error &&
        error.status === 401
      ) {
        throw new GithubReauthRequiredError(
          githubErrorMessage(error),
          githubRequestId(error),
        );
      }
      throw error;
    },
  );
}

/** GitHub's short reason for a failed request ("Bad credentials"), bounded
 *  so an unexpected response body cannot flood a log line. */
function githubErrorMessage(error: object): string | undefined {
  const message = (error as { response?: { data?: { message?: unknown } } })
    .response?.data?.message;
  return typeof message === 'string' ? message.slice(0, 120) : undefined;
}

/** GitHub's id for a failed request, bounded like the message above. */
function githubRequestId(error: object): string | undefined {
  const id = (error as { response?: { headers?: Record<string, unknown> } })
    .response?.headers?.['x-github-request-id'];
  return typeof id === 'string' ? id.slice(0, 64) : undefined;
}

/**
 * Creates an operator-typed comment as the signed-in operator. The hidden
 * console marker keeps the issue_comment webhook from dispatching it a
 * second time: the console action that posted it already decided whether it
 * hands off.
 */
async function postOperatorComment(
  repo: WatchedRepo,
  issueNumber: number,
  body: string,
  actor: CommentActor,
): Promise<{ id: number; html_url: string }> {
  requireOperatorToken(actor);
  try {
    const { data } = await asOperator(actor, (octokit) =>
      octokit.rest.issues.createComment({
        owner: repo.owner,
        repo: repo.name,
        issue_number: issueNumber,
        body: withConsoleReplyMarker(body),
      }),
    );
    recordOperatorComment('posted');
    return data;
  } catch (error) {
    if (error instanceof GithubReauthRequiredError) {
      recordOperatorComment('rejected_token', {
        ...(actor.githubTokenIssuedAt === undefined
          ? {}
          : {
              tokenAgeSeconds: Math.round(
                (Date.now() - actor.githubTokenIssuedAt) / 1000,
              ),
            }),
        ...(error.githubMessage === undefined
          ? {}
          : { githubMessage: error.githubMessage }),
        ...(error.githubRequestId === undefined
          ? {}
          : { githubRequestId: error.githubRequestId }),
        // GitHub's security log showed neither a revoked token nor a removed
        // authorization for tokens it refused, so ask its registry directly.
        ...(await describeRefusedOperatorToken(actor.githubToken)),
      });
    } else {
      recordOperatorComment('failed');
    }
    throw error;
  }
}

/**
 * Posts a console reply as the signed-in operator, not as the GitHub App.
 * Agents read comment authorship as authority: a bot-authored "close this"
 * cannot record an owner decision, so a reply posted with the App token was
 * ignored even though a maintainer typed it (jlapenna/homelab#2725). Only the
 * comment itself uses the operator's token; label reads and dispatch keep the
 * App client, whose permissions they were designed around.
 */
export async function postComment(
  repo: WatchedRepo,
  issueNumber: number,
  body: string,
  actor: CommentActor,
  assignedPipeline?: Pipeline,
  options: ReplyOptions = {},
): Promise<PostCommentResult> {
  if (!body.trim()) {
    throw new ActionError('Comment body is required', 400);
  }
  const actorLogin = actor.login.trim();
  if (!actorLogin) {
    throw new ActionError('Comment actor is required', 400);
  }
  requireOperatorToken(actor);
  // Validate an explicit dispatch choice before creating any GitHub-side
  // comment. The UI only supplies canonical selections, but Server Action
  // arguments are still untrusted at the network boundary.
  if (assignedPipeline !== undefined) {
    requireAgentIntegration(repo, assignedPipeline);
    // A dispatched comment becomes the run's reply parameter; refuse one
    // the runner cannot deliver whole before posting anything.
    if (!fitsWorkParamText(body)) {
      throw new ActionError(`Reply ${WORK_PARAM_TEXT_TOO_LARGE}`, 413);
    }
  }
  const data = await postOperatorComment(repo, issueNumber, body, actor);
  const result = await dispatchPostedReply(
    repo,
    issueNumber,
    body,
    actorLogin,
    assignedPipeline,
    options,
    actor,
  );
  return {
    url: data.html_url,
    ...result,
    ...(result.dispatchWarning === 'dispatch-failed'
      ? { retryCommentId: data.id }
      : {}),
  };
}

/** Retry admission of an existing reply, without creating another comment. */
export async function retryPostedComment(
  repo: WatchedRepo,
  issueNumber: number,
  commentId: number,
  actorLogin: string,
  pipeline: Pipeline,
  options: ReplyOptions = {},
): Promise<Omit<PostCommentResult, 'url'>> {
  requireAgentIntegration(repo, pipeline);
  if (!actorLogin.trim())
    throw new ActionError('Comment actor is required', 400);
  if (!Number.isSafeInteger(commentId) || commentId <= 0) {
    throw new ActionError('A valid posted comment ID is required', 400);
  }
  const { data: comment } = await getGithubClient().rest.issues.getComment({
    owner: repo.owner,
    repo: repo.name,
    comment_id: commentId,
  });
  if (
    comment.issue_url !==
    `https://api.github.com/repos/${repo.owner}/${repo.name}/issues/${issueNumber}`
  ) {
    throw new ActionError('The posted reply belongs to another task', 400);
  }
  if (!comment.body?.trim())
    throw new ActionError('The posted reply is empty', 400);
  return dispatchPostedReply(
    repo,
    issueNumber,
    stripConsoleReplyMarker(comment.body),
    actorLogin,
    pipeline,
    options,
  );
}

/** Hands an explicit console reply on an unlabeled, already admitted anchor
 * to an agent. The agent its Work names takes the reply at once, and its label
 * then shows that assignment on GitHub. Any other agent is a provider switch,
 * which only an administrator's own label can request
 * (docs/github-label-contract.md), so the operator applies that label as
 * themselves and the label webhook admits the handoff. The automatic review
 * stores its reviewer's pipeline, which is deliberately not the PR author's,
 * so this is the usual case for "fix this PR". */
async function dispatchReplyToUnlabeledTask(
  runtime: ReturnType<typeof createOrchestratorRuntime>,
  input: {
    repo: WatchedRepo;
    issueNumber: number;
    body: string;
    actorLogin: string;
    assignedPipeline: Pipeline;
    currentLabels: string[];
    task: Task;
    isPullRequest?: boolean;
    resume?: boolean;
    /** Absent on Retry dispatch, which has no operator token. */
    operator?: CommentActor;
  },
): Promise<Omit<PostCommentResult, 'url'>> {
  const parsedWork = workPayloadSchema.safeParse(input.task.work);
  // Recipe and summary Work has no agent handoff to admit.
  if (!parsedWork.success) return { dispatched: false };
  const work = parsedWork.data;
  const effective =
    input.task.providerRouting?.acceptedGeneration?.pipeline ??
    work.spec.pipeline;
  const label = agentIntegration(input.repo, input.assignedPipeline)?.label;
  if (effective !== input.assignedPipeline) {
    if (input.operator === undefined || label === undefined) {
      return {
        dispatched: false,
        dispatchWarning: 'admitted-pipeline-mismatch',
      };
    }
    try {
      await asOperator(input.operator, (octokit) =>
        octokit.rest.issues.addLabels({
          owner: input.repo.owner,
          repo: input.repo.name,
          issue_number: input.issueNumber,
          labels: [label],
        }),
      );
    } catch {
      // Retry dispatch has no operator token, so it could never repeat this
      // write; report it without offering one.
      return { dispatched: false, dispatchWarning: 'provider-handoff-failed' };
    }
    return { dispatched: false, dispatchWarning: 'provider-handoff-requested' };
  }
  const prFallback = input.isPullRequest
    ? selectPullRequestRemediation({
        preferredPipeline: input.assignedPipeline,
        supportedPipelines: supportedAgentPipelines(input.repo),
      }).fallbackPipelines
    : undefined;
  const outcome = await admitGithubWork(runtime, {
    anchor: { repo: repoKey(input.repo), issue: input.issueNumber },
    anchorKind: input.isPullRequest ? 'pr' : 'issue',
    requestId: `console-reply:${randomUUID()}`,
    expectedEffectivePipeline: input.assignedPipeline,
    ...(prFallback?.length
      ? {
          remediationFallback: true,
          fallbackPipelines: prFallback,
        }
      : {}),
    params: {
      mode: 'reply',
      reply: input.body,
      ...freshSessionParams(input.resume),
      replyChannel: 'console',
      replyPrincipal: `github:${input.actorLogin}`,
      ...crossRepoParam(input.currentLabels),
    },
    work,
  });
  if (outcome.kind === 'busy') {
    throw new ActionError('A run is already active for this task', 409);
  }
  if (outcome.kind !== 'accepted') {
    throw new ActionError(`Reply dispatch was ${outcome.kind}`, 409);
  }
  // Admission is durable; the label only projects the new assignment, so
  // later replies route to this agent without asking again. Its webhook finds
  // the run just admitted and is refused as busy rather than starting another.
  if (label === undefined) return { dispatched: true };
  try {
    await getGithubClient().rest.issues.addLabels({
      owner: input.repo.owner,
      repo: input.repo.name,
      issue_number: input.issueNumber,
      labels: [label],
    });
  } catch {
    return { dispatched: true, dispatchWarning: 'assignment-update-failed' };
  }
  return { dispatched: true };
}

async function dispatchPostedReply(
  repo: WatchedRepo,
  issueNumber: number,
  body: string,
  actorLogin: string,
  assignedPipeline: Pipeline | undefined,
  { handoff = false, resume }: ReplyOptions,
  operator?: CommentActor,
): Promise<Omit<PostCommentResult, 'url'>> {
  // The inbox projection's exactly-one canonical agent label is the explicit
  // console intent to hand this comment to an agent. A Task alone is not that
  // signal: Work can remain after somebody removes an assignment label, and
  // comments on that now-unassigned item must stay ordinary human comments.
  // The immutable Task Work still supplies the authoritative target once the
  // caller has made that explicit choice.
  let handedBackToAgent = false;
  let dispatchWarning: ReplyDispatchWarning | undefined;
  try {
    const octokit = getGithubClient();
    if (assignedPipeline !== undefined) {
      // A card's labels are only a render-time projection. Re-read the current
      // GitHub labels at the dispatch boundary so a removed, changed, or
      // contradictory assignment cannot be revived by a stale/crafted Server
      // Action argument. `selectedReplyPipeline` accepts exactly one canonical
      // agent:* target (or review:* target for a PR) and has no repo/provider-
      // specific precedence.
      const { data: issue } = await octokit.rest.issues.get({
        owner: repo.owner,
        repo: repo.name,
        issue_number: issueNumber,
      });
      const currentLabels = issue.labels.map((label) =>
        typeof label === 'string' ? label : (label.name ?? ''),
      );
      const currentAssignment = selectedReplyPipeline(
        repo,
        currentLabels,
        issue.pull_request ? 'pr' : 'issue',
      );
      const runtime = createOrchestratorRuntime();
      const taskId = { repo: repoKey(repo), issue: issueNumber };
      const existingTask = await runtime.store.readTask(taskId);
      // No agent label, and the caller explicitly chose who should take this
      // reply. `derivePrimaryAction` prescribes `reply` for every
      // `status:needs-human` item, but an item can be needs-human with no
      // `agent:*` label at all - and before #1869 that reply posted a
      // comment, dispatched nobody, and still reported success, so the queue
      // kept prescribing the same dead end (jlapenna/homelab#855). Treat the
      // choice as the handoff it is. The comment is already on the thread
      // above, so the agent starts with the steer that prompted it.
      if (
        currentAssignment === undefined &&
        matchingAgentPipelines(repo, currentLabels).length === 0
      ) {
        // An unlabeled issue with no Work has never been assigned, so any
        // chosen target is the hand-off. An unlabeled PR or admitted item
        // needs the explicit `handoff`: a stale card's assignment whose
        // label was removed after render must stay a plain comment.
        if (existingTask === undefined && (!issue.pull_request || handoff)) {
          // First admission: `assignPipeline` labels the issue or PR and
          // admits `mode: 'implement'`, as the agent label's webhook would.
          const assignment = await assignPipeline(
            repo,
            issueNumber,
            assignedPipeline,
            actorLogin,
            handoff,
          );
          handedBackToAgent = assignment.dispatched;
          dispatchWarning = assignment.warning;
          await clearNeedsHumanLabel(repo, issueNumber);
          return {
            dispatched: handedBackToAgent,
            ...(dispatchWarning === undefined ? {} : { dispatchWarning }),
          };
        }
        if (existingTask === undefined || !handoff) {
          return { dispatched: false };
        }
        // Already admitted: a PR that so far only had a review run, or an
        // issue whose agent label was removed by hand. Work is immutable per
        // anchor, so the reply reuses it, as Retry does, and only the
        // pipeline it is admitted for can take the reply.
        const handedOff = await dispatchReplyToUnlabeledTask(runtime, {
          repo,
          issueNumber,
          body,
          actorLogin,
          assignedPipeline,
          currentLabels,
          task: existingTask.task,
          isPullRequest: Boolean(issue.pull_request),
          resume,
          ...(operator === undefined ? {} : { operator }),
        });
        handedBackToAgent = handedOff.dispatched;
        dispatchWarning = handedOff.dispatchWarning;
        // The operator's own label is the hand-back, even though its webhook,
        // not this action, starts the run: nothing on that path clears
        // needs-human, and a refusal is recorded on the task's history.
        if (
          handedBackToAgent ||
          dispatchWarning === 'provider-handoff-requested'
        ) {
          await clearNeedsHumanLabel(repo, issueNumber);
        }
        return {
          dispatched: handedBackToAgent,
          ...(dispatchWarning === undefined ? {} : { dispatchWarning }),
        };
      }
      if (currentAssignment !== assignedPipeline) {
        return { dispatched: false };
      }
      // A label can be visible before its webhook admission reaches the
      // control plane. Preserve the comment in that transient state; the
      // webhook remains responsible for first Work admission.
      if (existingTask !== undefined) {
        const parsedWork = workPayloadSchema.safeParse(existingTask.task.work);
        // Recipe and summary Work has no agent-label handoff to admit.
        if (!parsedWork.success) return { dispatched: false };
        const work = parsedWork.data;
        // Only an accepted label handoff changes future admission. An older
        // or fallback run's provider is historical execution, not routing intent.
        const effective =
          existingTask.task.providerRouting?.acceptedGeneration?.pipeline ??
          work.spec.pipeline;
        if (effective !== assignedPipeline) return { dispatched: false };
        const prFallback = issue.pull_request
          ? selectPullRequestRemediation({
              preferredPipeline: assignedPipeline,
              supportedPipelines: supportedAgentPipelines(repo),
            }).fallbackPipelines
          : undefined;
        const outcome = await admitGithubWork(runtime, {
          anchor: taskId,
          anchorKind: issue.pull_request ? 'pr' : 'issue',
          requestId: `console-reply:${randomUUID()}`,
          expectedEffectivePipeline: assignedPipeline,
          ...(prFallback?.length
            ? {
                remediationFallback: true,
                fallbackPipelines: prFallback,
              }
            : {}),
          params: {
            mode: 'reply',
            reply: body,
            ...freshSessionParams(resume),
            replyChannel: 'console',
            replyPrincipal: `github:${actorLogin}`,
            ...crossRepoParam(currentLabels),
          },
          work,
        });
        if (outcome.kind === 'busy') {
          throw new ActionError('A run is already active for this task', 409);
        }
        if (outcome.kind !== 'accepted') {
          throw new ActionError(`Reply dispatch was ${outcome.kind}`, 409);
        }
        handedBackToAgent = true;
      }
    }
    // `status:needs-human` is the agent-to-human handoff. Clearing it is only
    // correct after this comment actually began a new agent run; a plain
    // comment on an unassigned item must leave that human-work signal intact.
    if (handedBackToAgent) {
      await clearNeedsHumanLabel(repo, issueNumber);
    }
    return { dispatched: handedBackToAgent };
  } catch {
    // GitHub already accepted the comment. Every later read, admission, and
    // cleanup failure is therefore a partial success: tell the client to
    // clear its input and never invite a duplicate comment. Preserve whether
    // Work admission completed before the failure.
    return {
      dispatched: handedBackToAgent,
      dispatchWarning:
        dispatchWarning ??
        (handedBackToAgent ? 'projection-refresh-failed' : 'dispatch-failed'),
    };
  }
}

// Resolves the `behind` mergeable_state ("Base branch has moved" in
// action-item-card.tsx's MERGEABLE_WARNINGS) the same way GitHub's own
// "Update branch" button does: merges the base branch into the PR branch,
// rather than a true rebase, since that's all the update-branch REST
// endpoint offers.
export async function updatePrBranch(
  repo: WatchedRepo,
  prNumber: number,
): Promise<void> {
  const octokit = getGithubClient();
  await octokit.rest.pulls.updateBranch({
    owner: repo.owner,
    repo: repo.name,
    pull_number: prNumber,
  });
  await refreshGithubMutation(repo, prNumber);
}

// GitHub's REST API has no "enable auto-merge" endpoint - only the GraphQL
// schema exposes enablePullRequestAutoMerge, and it's keyed by the PR's
// GraphQL node ID rather than its REST pull number.
const ENABLE_AUTO_MERGE_MUTATION = `
  mutation EnableAutoMerge($pullRequestId: ID!, $head: GitObjectID!) {
    enablePullRequestAutoMerge(
      input: { pullRequestId: $pullRequestId, mergeMethod: SQUASH, expectedHeadOid: $head }
    ) {
      clientMutationId
    }
  }
`;

export async function approveAndMergePr(
  repo: WatchedRepo,
  prNumber: number,
  head: string | undefined,
  actor: CommentActor,
): Promise<string | undefined> {
  return approvePullRequest(repo, prNumber, head, actor, 'merge');
}

export async function approveAndRebasePr(
  repo: WatchedRepo,
  prNumber: number,
  head: string | undefined,
  actor: CommentActor,
): Promise<string | undefined> {
  return approvePullRequest(repo, prNumber, head, actor, 'update');
}

async function approvePullRequest(
  repo: WatchedRepo,
  prNumber: number,
  head: string | undefined,
  actor: CommentActor,
  operation: 'merge' | 'update',
): Promise<string | undefined> {
  if (!head || !/^[a-f0-9]{40}$/i.test(head)) {
    await refreshGithubMutation(repo, prNumber).catch(() => undefined);
    throw new ActionError(
      'The Inbox did not have a current revision to confirm. Reopen the confirmation or review the pull request on GitHub.',
      409,
    );
  }
  const octokit = getGithubClient();
  const params = { owner: repo.owner, repo: repo.name, pull_number: prNumber };
  const read = async () => (await octokit.rest.pulls.get(params)).data;
  const refresh = async (note: string | undefined, outcome: string) => {
    try {
      await refreshGithubMutation(repo, prNumber);
      return note;
    } catch {
      return `${note ?? outcome} The Inbox could not refresh yet.`;
    }
  };
  const merged = () =>
    refresh('GitHub reports that the pull request is already merged.', '');
  let approvalRecorded = false;
  let autoMergeEnabled = false;
  let phase: 'read' | 'approve' | 'arm' | 'merge' | 'update' = 'read';

  try {
    const pr = await read();
    if (pr.merged) return merged();
    if (pr.head.sha !== head) {
      await refreshGithubMutation(repo, prNumber).catch(() => undefined);
      throw new ActionError(
        'The pull request head changed. Review the new revision and confirm again.',
        409,
      );
    }
    if (pr.state !== 'open' || pr.draft) {
      throw new ActionError(
        'The pull request must be open and ready for review.',
        409,
      );
    }
    if (pr.user?.login.toLowerCase() === actor.login.toLowerCase()) {
      throw new ActionError(
        'GitHub requires someone else to approve a pull request you authored.',
        422,
      );
    }

    phase = 'approve';
    const approval = await asOperator(actor, (user) =>
      user.rest.pulls.createReview({
        ...params,
        commit_id: head,
        event: 'APPROVE',
      }),
    );
    // GitHub can accept an approval of a historical commit after the push
    // that would have dismissed it, and then counts it. Withdraw an approval
    // the head outran, or one whose head cannot be confirmed.
    const approvedHead = await read()
      .then((current) => current.head.sha)
      .catch(() => undefined);
    if (approvedHead !== head) {
      await asOperator(actor, (user) =>
        user.rest.pulls.dismissReview({
          ...params,
          review_id: approval.data.id,
          message:
            'The pull request head moved while this approval was submitted.',
        }),
      );
      await refreshGithubMutation(repo, prNumber).catch(() => undefined);
      throw new ActionError(
        approvedHead === undefined
          ? 'GitHub could not confirm the revision after approving, so the approval was withdrawn. Confirm again.'
          : 'The pull request head changed while the approval was submitted, so it was withdrawn. Review the new revision and confirm again.',
        409,
      );
    }
    approvalRecorded = true;

    if (operation === 'merge') {
      phase = 'merge';
      const { data } = await octokit.rest.pulls.merge({
        ...params,
        sha: head,
        merge_method: 'squash',
      });
      if (!data.merged)
        throw new ActionError('GitHub declined the squash merge.', 409);
      return refresh(undefined, 'Pull request merged.');
    }

    // Arm on the reviewed head before requesting the asynchronous branch
    // update. GitHub applies its normal review and check rules to the new head.
    phase = 'arm';
    if (pr.auto_merge?.merge_method !== 'squash') {
      await octokit.graphql(ENABLE_AUTO_MERGE_MUTATION, {
        pullRequestId: pr.node_id,
        head,
        headers: { [REPO_HEADER]: repoKey(repo) },
      });
    }
    autoMergeEnabled = true;
    phase = 'update';
    await octokit.rest.pulls.updateBranch({
      ...params,
      expected_head_sha: head,
    });
    return refresh(
      undefined,
      'Approval recorded, squash auto-merge enabled, and branch update requested.',
    );
  } catch (error) {
    if (phase === 'read' && error instanceof ActionError) throw error;
    const current =
      phase === 'read' ? undefined : await read().catch(() => undefined);
    if (current?.merged) return merged();
    if (error instanceof GithubReauthRequiredError) throw error;
    // A lost review response can still leave a real, attributable approval.
    if (phase === 'approve' && current) {
      const reviews = await octokit
        .paginate(octokit.rest.pulls.listReviews, {
          ...params,
          // Pagination expands the route before the installation auth hook.
          headers: { [REPO_HEADER]: repoKey(repo) },
        })
        .catch(() => []);
      const latest = reviews.findLast(
        (review) =>
          review.user?.login.toLowerCase() === actor.login.toLowerCase() &&
          ['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED'].includes(review.state),
      );
      approvalRecorded =
        latest?.state === 'APPROVED' && latest.commit_id === head;
    }
    if (
      phase === 'arm' &&
      current?.head.sha === head &&
      current.auto_merge?.merge_method === 'squash'
    ) {
      // GitHub committed the arm, but this request never reached the update.
      autoMergeEnabled = true;
    }
    const changed = current !== undefined && current.head.sha !== head;
    const detail = changed
      ? 'The pull request head changed. Review the new revision and confirm again.'
      : githubPullRequestFailure(error, actor.githubToken);
    if (approvalRecorded) {
      return refresh(
        `Approval recorded for the selected revision.${autoMergeEnabled ? ' Squash auto-merge was enabled before the update request.' : ''} ${detail}`,
        '',
      );
    }
    if (changed)
      await refreshGithubMutation(repo, prNumber).catch(() => undefined);
    throw new ActionError(
      detail,
      error instanceof ActionError ? error.statusCode : 409,
    );
  }
}

/** Use only bounded GitHub response fields, never Octokit's request or headers. */
function githubPullRequestFailure(error: unknown, token: string): string {
  if (error instanceof ActionError) return error.message;
  const failure = error as {
    response?: { data?: { message?: unknown; errors?: unknown } };
    errors?: unknown;
  } | null;
  const data = failure?.response?.data;
  const errors = data?.errors ?? failure?.errors;
  return (
    formatGithubErrorDetail(data?.message, errors, token) ||
    'GitHub could not confirm the pull request action. Check the pull request before retrying.'
  );
}

// The console's "Done" affordance for a loop that's simply finished (stale
// tracker, question answered elsewhere, agent PR abandoned) - closes without
// requiring a trip to GitHub.
export async function closeIssue(
  repo: WatchedRepo,
  issueNumber: number,
): Promise<void> {
  const octokit = getGithubClient();
  await octokit.rest.issues.update({
    owner: repo.owner,
    repo: repo.name,
    issue_number: issueNumber,
    state: 'closed',
  });
  await refreshGithubMutation(repo, issueNumber);
  // Queued work is retired by the close webhook or its authoritative claim
  // check. A maintenance sweep does not read GitHub lifecycle state.
}

/** Updates the human-authored issue content without changing any dispatch
 * control fields. Title/body edits do not affect the ledger's close/park/
 * pipeline state, so no fleet reconciliation runs on this request. */
export async function updateIssueContent(
  repo: WatchedRepo,
  issueNumber: number,
  content: { title: string; body: string },
): Promise<void> {
  if (!content || typeof content.title !== 'string') {
    throw new ActionError('Issue title is required', 400);
  }
  const title = content.title.trim();
  if (!title) {
    throw new ActionError('Issue title is required', 400);
  }
  if (typeof content.body !== 'string') {
    throw new ActionError('Issue body must be text', 400);
  }

  const octokit = getGithubClient();
  const { data: existing } = await octokit.rest.issues.get({
    owner: repo.owner,
    repo: repo.name,
    issue_number: issueNumber,
  });
  const existingBody = existing.body ?? '';
  const quickTask = parseTerminalQuickTaskBody(existingBody);
  if (
    existingBody.includes('<!-- agent-lcars:quick-task-request:v1') &&
    !quickTask
  ) {
    throw new ActionError(
      'Quick Task identity marker is malformed; refusing to edit',
      409,
    );
  }

  let body = content.body;
  const submittedQuickTask = parseTerminalQuickTaskBody(content.body);
  if (
    content.body.includes('<!-- agent-lcars:quick-task-request:v1') &&
    !submittedQuickTask
  ) {
    throw new ActionError('Quick Task identity marker is malformed', 400);
  }
  if (!quickTask && submittedQuickTask) {
    throw new ActionError(
      'A Quick Task identity marker cannot be added through issue editing',
      400,
    );
  }
  if (quickTask) {
    const originalPipeline = supportedAgentPipelines(repo).find(
      (pipeline) =>
        sharedQuickTaskDigest(
          {
            repository: repoKey(repo),
            pipeline,
            title: existing.title,
            description: quickTask.description,
          },
          sha256Hex,
        ) === quickTask.digest,
    );
    if (!originalPipeline) {
      throw new ActionError(
        'Quick Task identity digest does not match its current content; refusing to edit',
        409,
      );
    }

    const description = (
      submittedQuickTask?.description ?? content.body
    ).trim();
    const digest = sharedQuickTaskDigest(
      {
        repository: repoKey(repo),
        pipeline: originalPipeline,
        title,
        description,
      },
      sha256Hex,
    );
    const marker = formatQuickTaskMarker({
      requestId: quickTask.requestId,
      digest,
    });
    body = description ? `${description}\n\n${marker}` : marker;
  }

  await octokit.rest.issues.update({
    owner: repo.owner,
    repo: repo.name,
    issue_number: issueNumber,
    title,
    body,
  });
  await refreshGithubMutation(repo, issueNumber);
}

const DISPATCH_CALLER_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;

// dispatchUnstickPrs is console-level ops, but its repository is always
// explicit. There is no primary-repository substitution.
export async function dispatchUnstickPrs(
  context: string | undefined,
  repo: WatchedRepo,
  actor: CommentActor,
): Promise<void> {
  const targetRepo = repo;
  const actorLogin = actor.login.trim();
  if (!actorLogin) {
    throw new ActionError('Unstick actor is required', 400);
  }
  // Operator-typed context below is posted as the operator; fail before any
  // GitHub or orchestrator side effect when it cannot be.
  requireOperatorToken(actor);
  const octokit = getGithubClient();
  const trimmedContext = context?.trim();
  const { data: openAnchors } = await octokit.rest.issues.listForRepo({
    owner: targetRepo.owner,
    repo: targetRepo.name,
    state: 'open',
    labels: 'automation:unstick-prs',
    per_page: 1,
  });
  let anchor = openAnchors.find((item) => item.pull_request === undefined);
  // The audit anchor is a system container, so the App creates it: an
  // App-authored anchor stays in the queue whether or not the best-effort
  // fleet claim lands (github-anchor-selector.ts). Everything the operator
  // typed goes up as their own marked comment, so agents read it as theirs
  // and the issue_comment webhook does not dispatch it again; this action
  // admits the runbook below.
  if (!anchor) {
    const { data: created } = await octokit.rest.issues.create({
      owner: targetRepo.owner,
      repo: targetRepo.name,
      title: `playbook: unstick stuck PRs (${new Date().toISOString().slice(0, 10)})`,
      labels: ['automation:unstick-prs'],
      body:
        `Dispatched by @${actorLogin} through Agent LCARS.\n\n` +
        'Execute the unsticking-stuck-prs runbook and keep the per-PR summary here.',
    });
    anchor = created;
    if (trimmedContext) {
      await postOperatorComment(
        targetRepo,
        anchor.number,
        `Context: ${trimmedContext}`,
        actor,
      );
    }
  } else {
    await postOperatorComment(
      targetRepo,
      anchor.number,
      `Re-dispatched from Agent LCARS. Context: ${trimmedContext || '(none)'}`,
      actor,
    );
  }
  const description =
    anchor.body?.trim() || 'Unstick the current pull-request queue.';
  const runtime = createOrchestratorRuntime();
  const outcome = await admitGithubWork(runtime, {
    anchor: { repo: repoKey(targetRepo), issue: anchor.number },
    requestId: `console-unstick:${randomUUID()}`,
    workMirrorsAnchor: true,
    params: {
      mode: 'implement',
      reply:
        'Post the queue diagnosis, actions taken, and remaining blockers on this issue.',
      runbook: 'unsticking-stuck-prs',
      context: trimmedContext ?? '',
    },
    work: workPayloadFromGithub({
      title: anchor.title,
      body: description,
      pipeline: 'claude',
      repo: repoKey(targetRepo),
      actor: actorLogin,
    }),
  });
  if (outcome.kind === 'busy') {
    throw new ActionError('The unstick runbook is already active', 409);
  }
  if (outcome.kind !== 'accepted') {
    throw new ActionError(`Unstick dispatch was ${outcome.kind}`, 409);
  }
}

/**
 * Re-requests work on a task through the orchestrator (#1183): unlike the
 * legacy broker's label-driven admission, the orchestrator's `request()` is
 * the one dispatch entry point, keyed by the clicked item's own `TaskId`.
 * The repository is part of task identity, so a Retry click must preserve the
 * watched repository rather than collapsing every item onto the controller's
 * home repository. A Retry click always mints a fresh idempotency key: unlike
 * a webhook replay, there is no meaningful "same request" to converge on.
 */
export async function retriggerIssue(
  repo: WatchedRepo,
  issueNumber: number,
  callerId: string,
  actor: CommentActor,
  note?: string,
  { resume }: { resume?: boolean } = {},
): Promise<void> {
  if (!DISPATCH_CALLER_ID_PATTERN.test(callerId)) {
    throw new ActionError('A valid dispatch caller ID is required', 400);
  }
  const trimmedNote = note?.trim();
  // Fail before any GitHub or orchestrator side effect when the steering
  // note cannot be posted as the operator.
  if (trimmedNote) requireOperatorToken(actor);

  const runtime = createOrchestratorRuntime();
  const { store } = runtime;
  const taskId = { repo: repoKey(repo), issue: issueNumber };
  const existingTask = await store.readTask(taskId);
  if (existingTask === undefined) {
    throw new ActionError(
      'No authoritative Work is recorded for this task; assign an agent before retrying',
      409,
    );
  }
  const parsedWork = workPayloadSchema.safeParse(existingTask.task.work);
  if (!parsedWork.success) {
    throw new ActionError('Only coding Work can be retried here', 409);
  }
  const existingWork = parsedWork.data;

  // A steering note goes up BEFORE the retrigger so the fresh run reads it
  // as part of the thread, and before clearing needs-human so a rejected
  // operator token leaves the task untouched. It is posted as the operator
  // with the console marker, so even a note mentioning the pipeline
  // (`@claude`) is not dispatched again by the issue_comment webhook; this
  // action admits the retry below.
  if (trimmedNote) {
    await postOperatorComment(repo, issueNumber, trimmedNote, actor);
  }

  await clearNeedsHumanLabel(repo, issueNumber);

  // Deliberately does not re-read GitHub for `agent-option:cross-repo`
  // (unlike `assignPipeline`/`postComment`, both of which already
  // re-fetch labels for other reasons): retrigger's whole contract is
  // reusing the task's already-admitted, durable Work verbatim without a
  // GitHub round trip (see the "reuses the task's durable Work payload
  // without re-reading GitHub" test below). `params.crossRepo` was fixed
  // at the run's original admission and is not re-derived here.
  const projection = await store.readGithubAnchorProjection(taskId);
  const effectivePipeline =
    existingTask.task.providerRouting?.acceptedGeneration?.pipeline ??
    existingWork.spec.pipeline;
  const prFallback =
    projection?.kind === 'pr'
      ? selectPullRequestRemediation({
          ...(isDispatchPipeline(effectivePipeline)
            ? { preferredPipeline: effectivePipeline }
            : {}),
          supportedPipelines: supportedAgentPipelines(repo),
        }).fallbackPipelines
      : undefined;
  const outcome = await admitGithubWork(runtime, {
    anchor: taskId,
    anchorKind: projection?.kind,
    requestId: `console-retry:${randomUUID()}`,
    followEffectivePipeline: true,
    ...(prFallback?.length
      ? {
          remediationFallback: true,
          fallbackPipelines: prFallback,
        }
      : {}),
    params: { mode: 'implement', ...freshSessionParams(resume) },
    work: existingWork,
  });
  if (outcome.kind === 'busy') {
    throw new ActionError('A run is already active for this task', 409);
  }
  if (outcome.kind !== 'accepted') {
    throw new ActionError('Retrigger could not be processed', 500);
  }
  return;
}

/** Assigns an unclaimed open issue to an agent pipeline. */
export async function assignPipeline(
  repo: WatchedRepo,
  issueNumber: number,
  targetPipeline: Pipeline,
  actorLogin: string,
  allowPullRequest = false,
): Promise<AssignPipelineResult> {
  const targetIntegration = requireAgentIntegration(repo, targetPipeline);
  const taskId = { repo: repoKey(repo), issue: issueNumber };
  const existingTask = await createOrchestratorRuntime().store.readTask(taskId);
  if (existingTask !== undefined) {
    // Work is written exactly once for every GitHub anchor. GitHub labels are
    // only a request signal, so a manually removed agent label must not make
    // the console recreate Reassign by relabeling an already-admitted task.
    // Validate the durable payload before relying on its immutable contract.
    storedWorkPayloadSchema.parse(existingTask.task.work);
    throw new ActionError(
      'Issue already has immutable Work; retry its admitted pipeline instead',
      409,
    );
  }

  const octokit = getGithubClient();
  const { data: issue } = await octokit.rest.issues.get({
    owner: repo.owner,
    repo: repo.name,
    issue_number: issueNumber,
  });
  // A reply handoff may admit an open PR the same way its `agent:*` label
  // webhook admits it; the Assign menu stays issue-only.
  if (issue.state !== 'open' || (issue.pull_request && !allowPullRequest)) {
    throw new ActionError('Only open issues can be assigned to an agent', 400);
  }
  const labels = issue.labels.map((label) =>
    typeof label === 'string' ? label : (label.name ?? ''),
  );
  const agentLabels = supportedAgentPipelines(repo)
    .map((pipeline) => agentIntegration(repo, pipeline)?.label)
    .filter((label): label is string => Boolean(label));
  if (labels.some((label) => agentLabels.includes(label))) {
    throw new ActionError('Issue already has an agent assignment', 400);
  }
  const runtime = createOrchestratorRuntime();
  const outcome = await admitGithubWork(runtime, {
    anchor: taskId,
    ...(issue.pull_request && { anchorKind: 'pr' }),
    requestId: `console-assign:${randomUUID()}`,
    params: { mode: 'implement', ...crossRepoParam(labels) },
    work: workPayloadFromGithub({
      title: issue.title,
      body: issue.body,
      pipeline: targetPipeline,
      repo: repoKey(repo),
      actor: actorLogin,
    }),
  });
  if (outcome.kind === 'conflict') {
    throw new ActionError(outcome.message, 409);
  }
  if (outcome.kind !== 'accepted' && outcome.kind !== 'busy') {
    throw new ActionError(`Assignment dispatch was ${outcome.kind}`, 409);
  }
  // The primary production scenario for this action is a
  // `status:ready-for-agent` Inbox item: clear that handoff status in the
  // same write, or action-items.ts keeps classifying the now-dispatched
  // issue as ready-for-agent and it lingers in the maintainer queue with a
  // misleading reason even though an agent label is now present.
  try {
    await octokit.rest.issues.setLabels({
      owner: repo.owner,
      repo: repo.name,
      issue_number: issueNumber,
      labels: labels
        .filter((label) => label !== 'status:ready-for-agent')
        .concat(targetIntegration.label),
    });
  } catch {
    // Work admission is authoritative and already durable. Preserve that
    // successful dispatch even if its GitHub assignment projection cannot be
    // updated; retrying admission would only conflict with immutable Work.
    return { dispatched: true, warning: 'assignment-update-failed' };
  }
  try {
    await refreshGithubMutation(repo, issueNumber);
  } catch {
    // The label write succeeded and its webhook can refresh the projection.
    // Do not turn two durable successes into an apparent total failure.
    return { dispatched: true, warning: 'projection-refresh-failed' };
  }
  return { dispatched: true };
}
