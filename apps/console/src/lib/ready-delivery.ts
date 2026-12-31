import 'server-only';

import {
  AGENT_BOT_LOGINS,
  REVIEWER_BOT_LOGIN,
} from '@agent-lcars/dispatch-contracts';
import {
  formatAttemptId,
  formatClaimMarker,
  parseRunGeneration,
} from '@agent-lcars/dispatch-contracts';
import type {
  DeliveryBinding,
  DeliveryObservation,
  Run,
  Task,
} from '@agent-lcars/orchestrator';
import { isWorkAnchor } from '@agent-lcars/orchestrator';
import { workPayloadSchema } from '@agent-lcars/work';
import { z } from 'zod';

import { isControlPlaneRepository } from './deployment';
import type { DispatchTokenProvider } from './github-app-tokens';
import { createGithubClient, githubResponseStatus } from './github-client';
import {
  graphqlActorSchema,
  normalizeGraphqlActorLogin,
} from './graphql-actor';
import {
  grantForPrincipal,
  jobAutomationPrincipalForGrants,
  resolvePrincipal,
  workGrants,
} from './work-grants';
import { currentFallbackPipelines } from './work-provider-fallback';

export interface DeliveryGithubDeps {
  tokens: DispatchTokenProvider;
  fetchImpl?: typeof fetch;
  githubApiBaseUrl?: string;
}

const sha = z.string().regex(/^[a-f0-9]{40}$/u);
const checkRunSchema = z.object({
  id: z.number().int().positive().optional(),
  check_suite: z.object({ id: z.number().int().positive() }).optional(),
  app: z
    .object({
      id: z.number().int().positive(),
      slug: z.string().nullable().optional(),
    })
    .nullable()
    .optional(),
  name: z.string(),
  head_sha: sha,
  status: z.string(),
  conclusion: z.string().nullable(),
});
/** Only documented terminal failures authorize correction; unknown stays waiting. */
function isBlockingCheckConclusion(conclusion: string | null): boolean {
  return [
    'failure',
    'timed_out',
    'action_required',
    'cancelled',
    'startup_failure',
    'stale',
  ].includes(conclusion ?? '');
}

const prSchema = z.object({
  number: z.number().int().positive(),
  body: z.string().nullable(),
  state: z.enum(['open', 'closed']),
  draft: z.boolean(),
  head: z.object({
    sha,
    repo: z.object({ full_name: z.string() }).nullable().optional(),
  }),
  base: z.object({
    ref: z.string(),
    repo: z.object({ default_branch: z.string() }).optional(),
  }),
  user: z.object({ login: z.string() }),
  merged: z.boolean(),
  merge_commit_sha: sha.nullable(),
  mergeable: z.boolean().nullable().optional(),
  mergeable_state: z.string().nullable().optional(),
  auto_merge: z.object({ merge_method: z.string() }).nullable(),
});

function hasReviewLineMarker(
  body: string | null | undefined,
  marker: string,
): boolean {
  if (!body) return false;
  return body.split('\n').some((line) => line.replace(/\r$/u, '') === marker);
}

async function github(deps: DeliveryGithubDeps, repo: string, path: string) {
  const token = await deps.tokens.tokenFor(repo);
  const client = createGithubClient(token, {
    baseUrl: deps.githubApiBaseUrl,
    fetch: deps.fetchImpl,
    timeoutMs: 10_000,
  });
  try {
    const { data } = await client.request(`GET /repos/${repo}/${path}`);
    return data as unknown;
  } catch (error) {
    const status = githubResponseStatus(error);
    if (status !== undefined) {
      if (status === 429 || status >= 500)
        throw new DeliveryReadUnavailable(status);
      throw new Error(`Delivery read refused (${status})`, { cause: error });
    }
    throw error;
  }
}

/** The target's rules were read and do not require both a pull request and
 * status checks. An unreadable policy is a different, generic error. */
class UnprotectedTargetError extends Error {
  override readonly name = 'UnprotectedTargetError';

  constructor() {
    super('Protected delivery policy could not be established');
  }
}

async function protectedChecks(
  deps: DeliveryGithubDeps,
  repo: string,
  base: string,
) {
  const rulesSchema = z
    .array(z.object({ type: z.string(), parameters: z.unknown().optional() }))
    .max(100);
  const rules: z.infer<typeof rulesSchema> = [];
  for (let page = 1; page <= 10; page++) {
    const batch = rulesSchema.parse(
      await github(
        deps,
        repo,
        `rules/branches/${encodeURIComponent(base)}?per_page=100&page=${page}`,
      ),
    );
    rules.push(...batch);
    if (batch.length === 100) continue;
    const checkRules = rules.filter(
      (rule) => rule.type === 'required_status_checks',
    );
    if (
      !rules.some((rule) => rule.type === 'pull_request') ||
      checkRules.length === 0
    )
      throw new UnprotectedTargetError();
    const required = checkRules.flatMap(
      (rule) =>
        z
          .object({
            required_status_checks: z.array(
              z.object({
                context: z.string(),
                integration_id: z
                  .number()
                  .int()
                  .nonnegative()
                  .nullable()
                  .optional(),
              }),
            ),
          })
          .parse(rule.parameters).required_status_checks,
    );
    if (required.length === 0) throw new UnprotectedTargetError();
    return [
      ...new Map(
        required.map((check) => [
          JSON.stringify([check.context, check.integration_id ?? 0]),
          check,
        ]),
      ).values(),
    ];
  }
  throw new Error('Protected delivery policy read was truncated');
}

const TRUSTED_REVIEW_ASSOCIATIONS = new Set([
  'OWNER',
  'MEMBER',
  'COLLABORATOR',
]);

const TRUSTED_REVIEW_BOTS = new Set([
  ...AGENT_BOT_LOGINS.map((login) => login.toLowerCase()),
  'chatgpt-codex-connector[bot]',
  'gemini-code-assist[bot]',
  'copilot-pull-request-reviewer[bot]',
  'github-actions[bot]',
]);

function isTrustedDeliveryReviewer(
  login: string | undefined,
  association: string | null | undefined,
): boolean {
  if (login !== undefined && TRUSTED_REVIEW_BOTS.has(login.toLowerCase())) {
    return true;
  }
  // Absent association occurs only on synthetic unit-test fixtures; live GitHub
  // GraphQL responses always populate CommentAuthorAssociation.
  if (association === undefined || association === null) return true;
  return TRUSTED_REVIEW_ASSOCIATIONS.has(association);
}

async function reviews(
  deps: DeliveryGithubDeps,
  repo: string,
  number: number,
  head: string,
  pullRequestAuthor: string,
) {
  // Complete bounded reads only: truncation and field errors retain ownership.
  const token = await deps.tokens.tokenFor(repo);
  const [owner, name] = repo.split('/');
  const client = createGithubClient(token, {
    baseUrl: deps.githubApiBaseUrl,
    fetch: deps.fetchImpl,
    timeoutMs: 10_000,
  });
  let rawData: unknown;
  try {
    ({ data: rawData } = await client.request('POST /graphql', {
      query: `query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){headRefOid reviews(last:100){pageInfo{hasPreviousPage} nodes{state body authorAssociation author{__typename login} commit{oid}}} reviewThreads(first:100){pageInfo{hasNextPage} nodes{isResolved comments(first:1){nodes{authorAssociation author{__typename login}}}}}}}}`,
      variables: { owner, name, number },
    }));
  } catch (error) {
    if (githubResponseStatus(error) !== undefined) {
      throw new Error('Delivery review read refused', { cause: error });
    }
    throw error;
  }
  const data = z
    .object({
      errors: z.array(z.unknown()).optional(),
      data: z.object({
        repository: z.object({
          pullRequest: z.object({
            headRefOid: sha,
            reviews: z.object({
              pageInfo: z.object({ hasPreviousPage: z.literal(false) }),
              nodes: z.array(
                z.object({
                  state: z.string(),
                  body: z.string().nullable().optional(),
                  authorAssociation: z.string().nullable().optional(),
                  author: graphqlActorSchema.nullable(),
                  commit: z.object({ oid: sha }).nullable(),
                }),
              ),
            }),
            reviewThreads: z.object({
              pageInfo: z.object({ hasNextPage: z.literal(false) }),
              nodes: z.array(
                z.object({
                  isResolved: z.boolean(),
                  comments: z
                    .object({
                      nodes: z.array(
                        z
                          .object({
                            authorAssociation: z.string().nullable().optional(),
                            author: graphqlActorSchema.nullable().optional(),
                          })
                          .nullable(),
                      ),
                    })
                    .optional(),
                }),
              ),
            }),
          }),
        }),
      }),
    })
    .parse(rawData);
  if (
    data.errors?.length ||
    data.data.repository.pullRequest.headRefOid !== head
  )
    throw new Error('Delivery revision or review evidence changed');
  const pr = data.data.repository.pullRequest;
  const usableReviews = pr.reviews.nodes.filter(
    (
      review,
    ): review is typeof review & {
      author: NonNullable<typeof review.author>;
      commit: { oid: string };
    } => review.author !== null && review.commit !== null,
  );
  const latestVerdict = new Map<
    string,
    'blocked' | 'self-review-blocked' | 'clear'
  >();
  const author = pullRequestAuthor.toLowerCase();
  for (const review of usableReviews) {
    if (review.commit.oid !== head) continue;
    const login = normalizeGraphqlActorLogin(review.author);
    if (!login || !isTrustedDeliveryReviewer(login, review.authorAssociation))
      continue;
    const authorKey = login.toLowerCase();
    if (review.state === 'CHANGES_REQUESTED') {
      latestVerdict.set(authorKey, 'blocked');
    } else if (review.state === 'APPROVED' || review.state === 'DISMISSED') {
      latestVerdict.set(authorKey, 'clear');
      if (
        review.state === 'APPROVED' &&
        authorKey === REVIEWER_BOT_LOGIN &&
        latestVerdict.get('agent-lcars[bot]') === 'self-review-blocked'
      ) {
        latestVerdict.delete('agent-lcars[bot]');
      }
    } else if (
      review.state === 'COMMENTED' &&
      authorKey === author &&
      latestVerdict.get(authorKey) !== 'blocked' &&
      (authorKey === 'agent-lcars[bot]' || authorKey === REVIEWER_BOT_LOGIN)
    ) {
      if (hasReviewLineMarker(review.body, '<!-- lcars-review:block -->')) {
        latestVerdict.set(authorKey, 'self-review-blocked');
      } else if (
        hasReviewLineMarker(review.body, '<!-- lcars-review:pass -->')
      ) {
        latestVerdict.set(authorKey, 'clear');
      }
    }
  }
  return {
    changesRequested: [...latestVerdict.values()].some(
      (verdict) => verdict !== 'clear',
    ),
    unresolved: pr.reviewThreads.nodes.some((thread) => {
      if (thread.isResolved) return false;
      const firstComment = thread.comments?.nodes[0];
      if (firstComment === undefined || firstComment === null) return true;
      return isTrustedDeliveryReviewer(
        normalizeGraphqlActorLogin(firstComment.author),
        firstComment.authorAssociation,
      );
    }),
  };
}

/** A transient response from GitHub, without a usable delivery read. */
export class DeliveryReadUnavailable extends Error {
  constructor(status: number) {
    super(`Delivery read refused (${status})`);
  }
}

/** A bounded refusal from the authoritative PR read. Only reasons after
 * the attempt-marker check can carry a verified reference. */
export class ReadyDeliveryRefusal extends Error {
  override readonly name = 'ReadyDeliveryRefusal';

  constructor(
    readonly reason:
      'invalid-pr-claim' | 'draft-hold' | 'pr-closed' | 'non-squash-arm',
  ) {
    super(reason);
  }
}

/** Thrown only after an authoritative read proved the run's own exact
 * attempt-marked, non-draft, open PR in its target repository, which merely
 * has no auto-merge arm yet or targets a branch without the ruleset the
 * delivery monitor needs. Every other failure is a generic Error. */
export class UnqualifiedDeliveryError extends Error {
  override readonly name = 'UnqualifiedDeliveryError';
}

/** A successful PR artifact is not a completion verdict. This exact server
 * read establishes the narrow ready handoff before authenticated settlement. */
export async function readyDeliveryBinding(
  deps: DeliveryGithubDeps,
  input: {
    run: Run;
    task: Task;
    repo: string;
    number: number;
    now: string;
    expectedHead?: string;
    requireSameRepositoryHead?: boolean;
  },
): Promise<DeliveryBinding> {
  const { run, task, repo, number, now } = input;
  const pr = prSchema.parse(await github(deps, repo, `pulls/${number}`));
  if (
    (input.expectedHead !== undefined && input.expectedHead !== pr.head.sha) ||
    (input.requireSameRepositoryHead &&
      pr.head.repo?.full_name.toLowerCase() !== repo.toLowerCase())
  )
    throw new ReadyDeliveryRefusal('invalid-pr-claim');
  const generation = parseRunGeneration(run.runId);
  if (generation === undefined) throw new Error('Delivery generation invalid');
  const attempt = formatAttemptId({ generation, intentId: run.runId });
  const parsedPayload = workPayloadSchema.safeParse(task.work);
  if (!parsedPayload.success) throw new Error('Delivery requires coding Work');
  const payload = parsedPayload.data;
  if (payload.spec.target.repo !== repo)
    throw new Error('Delivery target changed');
  if (pr.number !== number || !pr.body?.includes(formatClaimMarker(attempt)))
    throw new ReadyDeliveryRefusal('invalid-pr-claim');
  if (pr.draft) throw new ReadyDeliveryRefusal('draft-hold');
  if (!pr.merged && pr.state !== 'open')
    throw new ReadyDeliveryRefusal('pr-closed');
  if (
    !pr.merged &&
    pr.auto_merge !== null &&
    pr.auto_merge.merge_method !== 'squash'
  )
    throw new ReadyDeliveryRefusal('non-squash-arm');
  // GitHub already applied the default branch's protection to a merge into it.
  // A merge into any other branch lands nothing unless that branch is protected.
  if (!pr.merged || pr.base.ref !== pr.base.repo?.default_branch)
    try {
      await protectedChecks(deps, repo, pr.base.ref);
    } catch (error) {
      if (error instanceof UnprotectedTargetError && !pr.merged)
        throw new UnqualifiedDeliveryError(error.message);
      throw error;
    }
  // Proven by the authoritative read above and the established protected
  // target policy: this run's exact marked, ready, open PR in its own target
  // repository, merely not armed yet.
  if (!pr.merged && pr.auto_merge === null)
    throw new UnqualifiedDeliveryError('Deliverable is not armed yet');
  // An open, armed artifact transfers waiting ownership to the durable
  // monitor, rather than the implementation executor. Its next read handles a
  // later merge, close, revision or disarm.
  const binding: DeliveryBinding = {
    runId: run.runId,
    repo,
    number,
    baseRef: pr.base.ref,
    head: pr.head.sha,
    state: 'waiting',
    observedAt: now,
  };
  if (pr.merged) {
    if (pr.merge_commit_sha === null)
      throw new Error('Merge commit not established');
    return {
      ...binding,
      mergeCommit: pr.merge_commit_sha,
      state: 'complete',
    };
  }
  return binding;
}

/** A typed draft is a held artifact, never inferred from a final PARK line. */
export function draftDeliveryRequested(
  run: Run,
  task: Task | undefined,
): boolean {
  return (
    isWorkAnchor(run.task) &&
    run.params?.['mode'] !== 'review' &&
    !run.params?.['deliveryPredecessor'] &&
    task?.draftRelease === undefined &&
    (task?.delivery === undefined || task.delivery.hold?.kind === 'draft') &&
    workPayloadSchema.safeParse(task?.work).data?.spec.deliverable ===
      'draft-pull-request'
  );
}

export async function draftDeliveryBinding(
  deps: DeliveryGithubDeps,
  input: { run: Run; task: Task; repo: string; number: number; now: string },
): Promise<DeliveryBinding> {
  const { run, task, repo, number, now } = input;
  const payload = workPayloadSchema.parse(task.work);
  if (
    !isWorkAnchor(run.task) ||
    payload.spec.deliverable !== 'draft-pull-request' ||
    payload.spec.target.repo !== repo
  )
    throw new ReadyDeliveryRefusal('invalid-pr-claim');
  const generation = parseRunGeneration(run.runId);
  if (generation === undefined)
    throw new ReadyDeliveryRefusal('invalid-pr-claim');
  const pr = prSchema.parse(await github(deps, repo, `pulls/${number}`));
  const marker = formatClaimMarker(
    formatAttemptId({ generation, intentId: run.runId }),
  );
  if (
    pr.number !== number ||
    !hasReviewLineMarker(pr.body, marker) ||
    pr.head.repo?.full_name.toLowerCase() !== repo.toLowerCase()
  )
    throw new ReadyDeliveryRefusal('invalid-pr-claim');
  if (
    !AGENT_BOT_LOGINS.some(
      (login) => login.toLowerCase() === pr.user.login.toLowerCase(),
    )
  )
    throw new ReadyDeliveryRefusal('invalid-pr-claim');
  if (pr.state !== 'open' || pr.merged)
    throw new ReadyDeliveryRefusal('pr-closed');
  if (!pr.draft || pr.auto_merge !== null)
    throw new Error('Requested draft is already ready or armed');
  return {
    runId: run.runId,
    repo,
    number,
    baseRef: pr.base.ref,
    head: pr.head.sha,
    state: 'waiting',
    observedAt: now,
    hold: { kind: 'draft', releasePrincipal: payload.origin.principal },
  };
}

/** The binding a correction takes over when it reports that nothing is left to
 * fix. Undefined when the bound PR still needs a correction, was withdrawn, or
 * is held (a draft or not armed), which leaves its feedback unread. */
export async function unchangedDeliveryBinding(
  deps: DeliveryGithubDeps,
  input: { run: Run; binding: DeliveryBinding; now: string },
): Promise<DeliveryBinding | undefined> {
  const { run, now } = input;
  let binding = input.binding;
  let observed = await observeGithubDelivery(deps, binding);
  if (observed.kind === 'revision') {
    // Whoever fixed the PR moved its head; judge the head it has now.
    binding = { ...binding, head: observed.newHead };
    observed = await observeGithubDelivery(deps, binding);
  }
  if (observed.kind !== 'merged' && observed.kind !== 'waiting')
    return undefined;
  // Nothing evaluated a held PR, so "no change needed" is unproven.
  if (observed.kind === 'waiting' && observed.held) return undefined;
  return {
    runId: run.runId,
    claimRunId: binding.claimRunId ?? binding.runId,
    repo: binding.repo,
    number: binding.number,
    baseRef: binding.baseRef,
    head: binding.head,
    observedAt: now,
    ...(observed.kind === 'merged'
      ? { state: 'complete', mergeCommit: observed.mergeCommit }
      : { state: 'waiting' }),
  };
}

/** Accepted label intent survives later refusals and temporary execution
 * fallback. Historical Run.pipeline never establishes durable provider intent. */
function deliveryIntentPipeline(task: Task): string | undefined {
  const payload = workPayloadSchema.safeParse(task.work);
  if (!payload.success) return undefined;
  return (
    task.providerRouting?.acceptedGeneration?.pipeline ??
    task.providerRouting?.effectivePipeline ??
    payload.data.spec.pipeline
  );
}

interface GithubIntakePermission {
  runId: string;
  head: string;
  repo: string;
  principal: string;
  pipeline: string;
  observedAt: number;
  intentRunId?: string;
}

/** The webhook intake class is distinct from Work API grants. Current metadata
 * permission plus its original provider intent authorize only that same class. */
export async function readGithubIntakePermission(
  deps: DeliveryGithubDeps,
  task: Task,
  run: Run,
): Promise<GithubIntakePermission | undefined> {
  const payload = workPayloadSchema.safeParse(task.work);
  if (
    !payload.success ||
    payload.data.origin.channel !== 'github' ||
    task.delivery === undefined ||
    deliveryIntentPipeline(task) !== run.pipeline ||
    task.delivery.repo !== payload.data.spec.target.repo ||
    !isControlPlaneRepository(task.delivery.repo)
  )
    return undefined;
  const actor = /^github:([\w.-]+(?:\[bot\])?)$/u.exec(
    payload.data.origin.principal,
  )?.[1];
  if (actor === undefined) return undefined;
  const permission = z
    .object({
      permission: z.string(),
      role_name: z.string(),
      user: z.object({ login: z.string() }),
    })
    .parse(
      await github(
        deps,
        task.delivery.repo,
        `collaborators/${encodeURIComponent(actor)}/permission`,
      ),
    );
  if (
    permission.user.login.toLowerCase() !== actor.toLowerCase() ||
    (!['admin', 'write', 'maintain', 'triage'].includes(
      permission.permission,
    ) &&
      !['triage', 'triage_plus'].includes(permission.role_name))
  )
    return undefined;
  return {
    runId: run.runId,
    head: task.delivery.head,
    repo: task.delivery.repo,
    principal: payload.data.origin.principal,
    pipeline: run.pipeline,
    intentRunId: task.providerRouting?.acceptedGeneration?.runId,
    observedAt: Date.now(),
  };
}

export function deliveryCorrectionAuthorized(
  task: Task,
  run: Run,
  permission?: GithubIntakePermission,
): boolean {
  const payload = workPayloadSchema.safeParse(task.work);
  if (
    !payload.success ||
    !isControlPlaneRepository(payload.data.spec.target.repo) ||
    task.delivery?.repo !== payload.data.spec.target.repo ||
    ('repo' in task.task && task.task.repo !== payload.data.spec.target.repo)
  )
    return false;
  // A temporary fallback remains a fallback. Only the existing policy's
  // current source grant can authorize its same-provider correction; an
  // actor permission or incidental execution must not replace that grant.
  if (run.pipeline !== deliveryIntentPipeline(task))
    return (
      run.providerFallback?.fromRunId !== undefined &&
      run.providerFallback.attemptedPipelines.includes(run.pipeline) &&
      currentFallbackPipelines(
        task,
        run,
        workGrants(),
        isControlPlaneRepository,
      ).includes(run.pipeline)
    );
  const grants = workGrants();
  const exactGrant = grantForPrincipal(payload.data.origin.principal, grants);
  const grant =
    exactGrant ?? resolvePrincipal(payload.data.origin.principal, grants);
  const isJobAutomation =
    Boolean(run.params?.['jobOccurrence']) &&
    exactGrant !== undefined &&
    exactGrant.principal === jobAutomationPrincipalForGrants(grants);
  if (
    grant !== undefined &&
    (grant.scopes.includes('work.operator') || isJobAutomation) &&
    grant.pipelines.includes(
      run.pipeline as 'claude' | 'codex' | 'opencode' | 'agy' | 'pi',
    )
  )
    return true;
  return (
    payload.data.origin.channel === 'github' &&
    deliveryIntentPipeline(task) === run.pipeline &&
    permission?.runId === run.runId &&
    permission.head === task.delivery.head &&
    permission.repo === task.delivery.repo &&
    permission.pipeline === run.pipeline &&
    permission.principal === payload.data.origin.principal &&
    permission.intentRunId ===
      task.providerRouting?.acceptedGeneration?.runId &&
    Date.now() - permission.observedAt <= 30_000
  );
}

/** Whether the delivery monitor may correct this task's waiting PR. When it
 * may not, it only watches for the merge, so the PR needs another corrector. */
export async function deliveryMonitorMayCorrect(
  deps: DeliveryGithubDeps,
  task: Task,
  run: Run,
): Promise<boolean> {
  return (
    deliveryCorrectionAuthorized(task, run) ||
    deliveryCorrectionAuthorized(
      task,
      run,
      await readGithubIntakePermission(deps, task, run),
    )
  );
}

const ATTEMPT_CLAIM_MARKER_RE = /<!-- attempt-claim:g(\d+):([^\s>]+) -->/gu;

/** Once initial handoff binds a PR, recognize the original claim marker, a
 * same-or-newer generation of the bound owning task, or a run on the bound
 * PR's own anchor (e.g. automatic PR remediation or a PR reply). */
function matchesBoundDeliveryClaim(
  body: string | null | undefined,
  binding: DeliveryBinding,
  claimRunId: string,
  claimGeneration: number,
): boolean {
  const attempt = formatAttemptId({
    generation: claimGeneration,
    intentId: claimRunId,
  });
  if (body?.includes(formatClaimMarker(attempt))) return true;
  if (!body) return false;
  const claimSlash = claimRunId.lastIndexOf('/r');
  const claimTaskPrefix =
    claimSlash > 0 ? claimRunId.slice(0, claimSlash) : undefined;
  const prAnchorPrefix = `${binding.repo}#${binding.number}`.toLowerCase();
  for (const match of body.matchAll(ATTEMPT_CLAIM_MARKER_RE)) {
    const markerRunId = match[2];
    const runGen = parseRunGeneration(markerRunId);
    if (runGen === undefined || runGen < 1) continue;
    const markerSlash = markerRunId.lastIndexOf('/r');
    if (markerSlash <= 0 || markerRunId.slice(markerSlash) !== `/r${runGen}`)
      continue;
    const canonical = formatClaimMarker(
      formatAttemptId({ generation: runGen, intentId: markerRunId }),
    );
    if (match[0] !== canonical) continue;
    const markerPrefix = markerRunId.slice(0, markerSlash);
    if (
      (claimTaskPrefix !== undefined &&
        markerPrefix === claimTaskPrefix &&
        runGen >= claimGeneration) ||
      markerPrefix.toLowerCase() === prAnchorPrefix
    ) {
      return true;
    }
  }
  return false;
}

export async function observeGithubDelivery(
  deps: DeliveryGithubDeps,
  binding: DeliveryBinding,
): Promise<DeliveryObservation> {
  const pr = prSchema.parse(
    await github(deps, binding.repo, `pulls/${binding.number}`),
  );
  if (pr.number !== binding.number)
    throw new Error('Delivery artifact identity changed');
  // A merge ends monitoring: GitHub already applied the target's branch
  // protection, and nothing after it changes what landed.
  // Closing without merging, or merging into a branch other than the bound
  // target, is final too and delivered nothing; reopening is a fresh decision.
  if (
    (pr.state === 'closed' && !pr.merged) ||
    (pr.merged && pr.base.ref !== binding.baseRef)
  )
    return { kind: 'withdrawn', head: binding.head };
  if (pr.merged && pr.merge_commit_sha !== null)
    return {
      kind: 'merged',
      head: binding.head,
      mergeCommit: pr.merge_commit_sha,
    };
  const claimRunId = binding.claimRunId ?? binding.runId;
  const generation = parseRunGeneration(claimRunId);
  if (generation === undefined) throw new Error('Delivery generation invalid');
  if (
    pr.base.ref !== binding.baseRef ||
    !matchesBoundDeliveryClaim(pr.body, binding, claimRunId, generation)
  )
    throw new Error('Delivery artifact identity changed');
  if (pr.draft || pr.auto_merge?.merge_method !== 'squash')
    return { kind: 'waiting', head: binding.head, held: true };
  if (pr.head.sha !== binding.head)
    return { kind: 'revision', head: binding.head, newHead: pr.head.sha };
  if (pr.mergeable === false || pr.mergeable_state?.toLowerCase() === 'dirty')
    return {
      kind: 'correction',
      head: binding.head,
      reason: 'Pull request has merge conflicts with base branch',
    };
  const review = await reviews(
    deps,
    binding.repo,
    binding.number,
    pr.head.sha,
    pr.user.login,
  );
  if (review.changesRequested || review.unresolved)
    return {
      kind: 'correction',
      head: binding.head,
      reason: 'Review feedback requires correction',
    };
  const required = await protectedChecks(deps, binding.repo, pr.base.ref);
  const checkRuns = await currentCheckRuns(deps, binding);
  const candidateFailures = checkRuns.filter(
    (check) =>
      check.head_sha === binding.head &&
      required.some(
        (rule) =>
          rule.context === check.name &&
          (!rule.integration_id || rule.integration_id === check.app?.id),
      ) &&
      check.status === 'completed' &&
      isBlockingCheckConclusion(check.conclusion),
  );
  const currentCheckIds = await currentActionCheckIds(
    deps,
    binding,
    candidateFailures.filter(
      (check) => !check.app?.slug || check.app.slug === 'github-actions',
    ),
  );
  const currentAppCheckIds = await currentNonActionCheckIds(
    deps,
    binding,
    candidateFailures.filter(
      (check) => check.app?.slug && check.app.slug !== 'github-actions',
    ),
  );
  const failed = candidateFailures.filter(
    (check) =>
      check.id !== undefined &&
      (currentCheckIds.has(check.id) || currentAppCheckIds.has(check.id)),
  );
  // The declared App can read Checks, not private-repository commit statuses.
  // Uncovered legacy required contexts remain unknown until protected landing;
  // available exact-head check failures and review feedback stay actionable.
  if (failed.length)
    return {
      kind: 'correction',
      head: binding.head,
      reason: `Required checks failed: ${failed.map((check) => check.name).join(', ')}`,
    };
  return { kind: 'waiting', head: binding.head };
}

/** Collect the complete bounded current-check read before classifying failures. */
async function currentCheckRuns(
  deps: DeliveryGithubDeps,
  binding: DeliveryBinding,
): Promise<z.infer<typeof checkRunSchema>[]> {
  const collected: z.infer<typeof checkRunSchema>[] = [];
  const ids = new Set<number>();
  let total: number | undefined;
  for (let page = 1; page <= 10; page += 1) {
    const data = z
      .object({
        total_count: z.number().int().nonnegative(),
        check_runs: z.array(checkRunSchema).max(100),
      })
      .parse(
        await github(
          deps,
          binding.repo,
          `commits/${binding.head}/check-runs?per_page=100&filter=latest&page=${page}`,
        ),
      );
    if (total !== undefined && total !== data.total_count)
      throw new Error('Checks changed during pagination');
    total = data.total_count;
    for (const check of data.check_runs) {
      if (check.id !== undefined) {
        if (ids.has(check.id))
          throw new Error('Checks pagination repeated evidence');
        ids.add(check.id);
      }
      collected.push(check);
    }
    if (collected.length > total) throw new Error('Checks count inconsistent');
    if (collected.length === total) return collected;
    if (data.check_runs.length < 100) throw new Error('Checks truncated');
  }
  throw new Error('Checks exceed bounded read');
}

/** Other Apps have their own check suites, not Actions workflow attempts.
 * Only complete, exact-App/suite/current-check evidence authorizes correction. */
async function currentNonActionCheckIds(
  deps: DeliveryGithubDeps,
  binding: DeliveryBinding,
  checks: readonly z.infer<typeof checkRunSchema>[],
): Promise<Set<number>> {
  const qualified = new Set<number>();
  if (checks.length > 10) return qualified;
  for (const check of checks) {
    const app = check.app;
    if (check.id === undefined || check.check_suite === undefined || !app?.slug)
      continue;
    try {
      const suite = z
        .object({
          id: z.number().int().positive(),
          head_sha: sha,
          app: z.object({ id: z.number().int().positive(), slug: z.string() }),
          status: z.string(),
          conclusion: z.string().nullable(),
        })
        .parse(
          await github(
            deps,
            binding.repo,
            `check-suites/${check.check_suite.id}`,
          ),
        );
      if (
        suite.id !== check.check_suite.id ||
        suite.head_sha !== binding.head ||
        suite.app.id !== app.id ||
        suite.app.slug !== app.slug ||
        suite.status !== 'completed' ||
        !isBlockingCheckConclusion(suite.conclusion)
      )
        continue;
      const latest = z
        .object({
          total_count: z.number().int().nonnegative(),
          check_runs: z.array(checkRunSchema),
        })
        .parse(
          await github(
            deps,
            binding.repo,
            `commits/${binding.head}/check-runs?per_page=100&filter=latest&app_id=${app.id}&check_name=${encodeURIComponent(check.name)}`,
          ),
        );
      if (latest.total_count !== 1 || latest.check_runs.length !== 1) continue;
      const current = latest.check_runs[0];
      if (
        current.id === check.id &&
        current.name === check.name &&
        current.head_sha === binding.head &&
        current.check_suite?.id === suite.id &&
        current.app?.id === app.id &&
        current.app?.slug === app.slug &&
        current.status === 'completed' &&
        isBlockingCheckConclusion(current.conclusion)
      )
        qualified.add(check.id);
    } catch {
      // Unknown provider evidence never becomes a failure or grants completion.
    }
  }
  return qualified;
}

/** Same-head checks can outlive canceled draft CI and earlier run attempts.
 * Only a current workflow attempt's jobs can qualify an Actions failure. */
async function currentActionCheckIds(
  deps: DeliveryGithubDeps,
  binding: DeliveryBinding,
  checks: readonly { id?: number; check_suite?: { id: number } }[],
): Promise<Set<number>> {
  const qualified = new Set<number>();
  if (checks.length === 0) return qualified;
  try {
    let reads = 0;
    const runPageSchema = z.object({
      total_count: z.number().int().nonnegative(),
      workflow_runs: z.array(
        z.object({
          id: z.number().int().positive(),
          workflow_id: z.number().int().positive(),
          run_number: z.number().int().positive(),
          run_attempt: z.number().int().positive(),
          head_sha: sha,
          check_suite_id: z.number().int().positive(),
          event: z.string(),
          conclusion: z.string().nullable(),
        }),
      ),
    });
    const runs = {
      workflow_runs: [] as z.infer<typeof runPageSchema>['workflow_runs'],
    };
    const runIds = new Set<number>();
    let runTotal: number | undefined;
    for (let page = 1; page <= 10; page += 1) {
      reads += 1;
      const data = runPageSchema.parse(
        await github(
          deps,
          binding.repo,
          `actions/runs?head_sha=${binding.head}&per_page=100&page=${page}`,
        ),
      );
      if (
        data.workflow_runs.length > 100 ||
        (runTotal !== undefined && runTotal !== data.total_count)
      )
        throw new Error('Actions workflow evidence changed');
      runTotal = data.total_count;
      for (const run of data.workflow_runs) {
        if (runIds.has(run.id))
          throw new Error('Actions workflow evidence repeated');
        runIds.add(run.id);
        runs.workflow_runs.push(run);
      }
      if (runs.workflow_runs.length > runTotal)
        throw new Error('Actions workflow count inconsistent');
      if (runs.workflow_runs.length === runTotal) break;
      if (data.workflow_runs.length < 100 || page === 10)
        throw new Error('Actions workflow evidence incomplete');
    }
    const current = new Map<string, (typeof runs.workflow_runs)[number]>();
    for (const run of runs.workflow_runs) {
      if (run.head_sha !== binding.head) continue;
      const key = String(run.workflow_id);
      const previous = current.get(key);
      if (
        previous !== undefined &&
        previous.run_number === run.run_number &&
        previous.id !== run.id
      )
        return qualified;
      if (
        previous === undefined ||
        run.run_number > previous.run_number ||
        (run.run_number === previous.run_number &&
          run.run_attempt > previous.run_attempt)
      )
        current.set(key, run);
    }
    const parents = [...current.values()].filter(
      (run) =>
        run.conclusion !== 'cancelled' &&
        checks.some((check) => check.check_suite?.id === run.check_suite_id),
    );
    if (parents.length > 10) return qualified;
    for (const run of parents) {
      const jobPageSchema = z.object({
        total_count: z.number().int().nonnegative(),
        jobs: z.array(
          z.object({
            run_id: z.number(),
            run_attempt: z.number().optional(),
            head_sha: sha,
            check_run_url: z.string(),
            status: z.string(),
            conclusion: z.string().nullable(),
          }),
        ),
      });
      const jobs = { jobs: [] as z.infer<typeof jobPageSchema>['jobs'] };
      const jobUrls = new Set<string>();
      let jobTotal: number | undefined;
      for (let page = 1; page <= 10; page += 1) {
        reads += 1;
        if (reads > 20)
          throw new Error('Actions evidence exceeds bounded read');
        const data = jobPageSchema.parse(
          await github(
            deps,
            binding.repo,
            `actions/runs/${run.id}/attempts/${run.run_attempt}/jobs?per_page=100&page=${page}`,
          ),
        );
        if (
          data.jobs.length > 100 ||
          (jobTotal !== undefined && jobTotal !== data.total_count)
        )
          throw new Error('Actions job evidence changed');
        jobTotal = data.total_count;
        for (const job of data.jobs) {
          if (jobUrls.has(job.check_run_url))
            throw new Error('Actions job evidence repeated');
          jobUrls.add(job.check_run_url);
          jobs.jobs.push(job);
        }
        if (jobs.jobs.length > jobTotal)
          throw new Error('Actions job count inconsistent');
        if (jobs.jobs.length === jobTotal) break;
        if (data.jobs.length < 100 || page === 10)
          throw new Error('Actions job evidence incomplete');
      }
      for (const job of jobs.jobs) {
        const prefix = `https://api.github.com/repos/${binding.repo}/check-runs/`;
        if (
          job.run_id !== run.id ||
          (job.run_attempt !== undefined &&
            job.run_attempt !== run.run_attempt) ||
          job.head_sha !== binding.head ||
          !job.check_run_url.startsWith(prefix) ||
          job.status !== 'completed' ||
          !isBlockingCheckConclusion(job.conclusion)
        )
          continue;
        const suffix = job.check_run_url.slice(prefix.length);
        if (!/^\d+$/u.test(suffix)) continue;
        const id = Number(suffix);
        if (
          checks.some(
            (check) =>
              check.id === id && check.check_suite?.id === run.check_suite_id,
          )
        )
          qualified.add(id);
      }
    }
  } catch {
    // Missing/ambiguous Actions provenance has no correction authority.
    // Independent current review feedback remains actionable below.
  }
  return qualified;
}
