import 'server-only';

import type { TrackerIssue } from '@agent-lcars/dispatch-contracts';
import {
  AGENT_LABELS,
  isDispatchPipeline,
  REVIEW_LABELS,
} from '@agent-lcars/dispatch-contracts';
import { logger } from '@agent-lcars/logging';
import {
  decidedRun,
  type GithubAnchor,
  isRefusal,
  isWorkAnchor,
  policyOrder,
  type RequestBinding,
  type RequestInput,
  reviewRunAllowed,
  type Run,
  type TaskId,
  taskIdSchema,
  taskKey,
} from '@agent-lcars/orchestrator';
import {
  PIPELINES,
  storedWorkPayloadSchema,
  type WorkPayload,
  workPayloadSchema,
} from '@agent-lcars/work';

import { CODE_REVIEW_DISABLED_MESSAGE } from './code-review-control';
import { isAdminGithubLogin } from './deployment';
import {
  checkGithubLabelRouting,
  type GithubLabelRouting,
  type RoutingLabelConflict,
} from './github-routing-labels';
import type { OrchestratorRouteDeps } from './orchestrator-routes';
import {
  selectCrossModelReviewer,
  UNIFIED_REVIEW_LABEL,
} from './pr-review-routing';
import { pullRequestWorkParams } from './pull-request-work';
import { readEffectiveReviewPolicy } from './review-policy';
import { repositoryForbiddenReason } from './work-authorization';
import { normalizeWorkPayload } from './work-from-github';
import { forbiddenReason, type GrantsPrincipal, sameSpec } from './work-mint';
import {
  authorizeGithubRemediationProviderFallback,
  authorizeGithubReviewProviderFallback,
  authorizeProviderFallback,
} from './work-provider-fallback';
import { issueContinuation } from './work-resume-session';

type GithubAdmissionRuntime = Pick<
  OrchestratorRouteDeps,
  | 'orchestrator'
  | 'store'
  | 'drain'
  | 'endReturnedProviderHolds'
  | 'sessionDocsForRuns'
>;

interface GithubDispatchContext {
  anchorKind?: 'issue' | 'pr';
  /** Label deliveries already read these for their comment window. */
  priorRuns?: readonly Run[];
  params: Record<string, string>;
}

async function githubIssueContinuation(
  runtime: GithubAdmissionRuntime,
  anchor: GithubAnchor,
  { anchorKind, priorRuns, params }: GithubDispatchContext,
): Promise<RequestInput['continuation']> {
  if (
    (params['mode'] !== 'implement' && params['mode'] !== 'reply') ||
    params['runbook']
  )
    return undefined;
  const kind =
    anchorKind ??
    (await runtime.store.readGithubAnchorProjection(anchor))?.kind;
  if (kind !== 'issue') return undefined;
  const runs = priorRuns ?? (await runtime.store.listRuns(anchor));
  return issueContinuation(
    runs.filter((run) => taskKey(run.task) === taskKey(anchor)),
    runtime.sessionDocsForRuns,
    params['replyResumeRequested'] === 'false' ? 'explicit-fresh' : undefined,
  );
}

/** The one internal admission boundary for a GitHub issue or pull-request
 * anchor. HTTP, webhook, and console callers prepare their own identity and
 * user-facing response, but none may make an independent request/drain
 * decision. */
export interface GithubWorkAdmissionInput extends GithubDispatchContext {
  issue?: TrackerIssue;
  /** GitHub's event-time PR snapshot. Null means its source clock was missing. */
  pullRequestEventAt?: string | null;
  /** Recovery evaluated this revision and its exact-head resumption epoch. */
  expectedReviewPolicyRevision?: number;
  anchor: TaskId;
  requestId: string;
  /** Optional opaque source-to-canonical binding resolved atomically with
   * this admission's history lookup and Run decision. */
  requestBinding?: RequestBinding;
  /** Always passed, including a Retry of an existing task: a GitHub anchor
   * never relies on a caller default for its target or pipeline. */
  work: WorkPayload;
  /** Present only for label-triggered requests; validate again at the one
   * admission boundary before any durable request or executor dispatch. */
  labelRouting?: GithubLabelRouting;
  /** Ordered quota/cooldown fallback pipelines for signed GitHub review or PR remediation intake. */
  fallbackPipelines?: readonly WorkPayload['spec']['pipeline'][];
  /** Authorizes cross-provider quota fallback and cross-pipeline execution on a
   * pull-request task whose stored Work may have been created by a cross-model
   * review run. */
  remediationFallback?: boolean;
  /** The Work's title and description were copied from the anchor's current
   * GitHub text (webhook deliveries, the unstick runbook). An edit to that
   * text after first admission is not a new Work request: the stored Work
   * keeps its own text, and the run's issue snapshot carries the edit. */
  workMirrorsAnchor?: boolean;
  /** Console reply guard: this is an expectation, never a provider switch. */
  expectedEffectivePipeline?: string;
  /** A retry inherits execution intent; explicit API/reply selections do not. */
  followEffectivePipeline?: boolean;
  /** Work API callers are additionally constrained by their signed GitHub
   * Actions repository and their ordinary Work grant. Webhook and console
   * callers have already established their own admission identity. */
  authorization?: {
    sourceRepository?: string;
    grantsPrincipal?: GrantsPrincipal;
  };
}

export interface GithubWorkRedispatchInput {
  anchor: TaskId;
  requestId: string;
  params: Record<string, string>;
  fallbackPipelines?: readonly string[];
  authorization: {
    sourceRepository?: string;
    grantsPrincipal: GrantsPrincipal;
  };
}

export type GithubWorkAdmissionOutcome =
  | { kind: 'accepted'; runId: string; dispatched: boolean }
  | { kind: 'busy'; runId: string }
  | { kind: 'duplicate'; runId: string }
  | {
      kind: 'conflict';
      message: string;
      providerRouting?: NonNullable<
        import('@agent-lcars/orchestrator').Task['providerRouting']
      >;
    }
  | RoutingLabelConflict
  | { kind: 'invalid'; message: string }
  | { kind: 'forbidden'; message: string };

export type GithubWorkRedispatchOutcome =
  | Exclude<GithubWorkAdmissionOutcome, { kind: 'conflict' }>
  | { kind: 'not-found' }
  | { kind: 'conflict'; message: string };

/** A review redispatch's fallback alternatives from the latest run: its
 * review policy in the orchestrator's policy order, or the webhook reviewer
 * order when it has none. Exported for tests. */
export function previousReviewAlternatives(
  params: GithubWorkRedispatchInput['params'],
  previous: Run | undefined,
  pipeline: string,
  repo: string,
): readonly string[] | undefined {
  if (params['mode'] !== 'review') return undefined;
  const policy =
    previous?.params?.['mode'] === 'review'
      ? previous.providerFallback
      : undefined;
  // Without a prior review itinerary (the latest run was remediation, or the
  // last review had none), use the webhook reviewer order. A review with no
  // fallback waits out a provider's quota hold, which can last days.
  if (policy === undefined)
    return selectCrossModelReviewer({
      repo,
      ...(isDispatchPipeline(pipeline) ? { requestedPipeline: pipeline } : {}),
    }).fallbackPipelines.filter((candidate) => candidate !== pipeline);
  // The effective provider can differ from the last review's first choice.
  // Keep the whole prior itinerary in the orchestrator's policy order
  // (admission provider first, even after a round restarted on another lane),
  // minus the primary for this request.
  return policyOrder(policy).filter(
    (candidate) =>
      candidate !== pipeline &&
      PIPELINES.some((provider) => provider === candidate),
  );
}

/**
 * Normalizes, validates, idempotently requests, and drains one GitHub-anchor
 * run. This deliberately takes runtime dependencies directly instead of
 * POSTing to the Work API, so webhook and console admission cannot acquire a
 * second HTTP/auth boundary or drift from the public API's durable decision.
 */
export async function admitGithubWork(
  runtime: GithubAdmissionRuntime,
  input: GithubWorkAdmissionInput,
): Promise<GithubWorkAdmissionOutcome> {
  const policy =
    input.params['mode'] === 'review'
      ? await readEffectiveReviewPolicy()
      : undefined;
  if (
    input.expectedReviewPolicyRevision !== undefined &&
    policy?.revision !== input.expectedReviewPolicyRevision
  )
    return { kind: 'forbidden', message: CODE_REVIEW_DISABLED_MESSAGE };
  const routing = input.labelRouting;
  const head = input.params['reviewHead'];
  const operatorReviewRequest =
    policy?.automaticModelReviewsEnabled === false &&
    policy.available &&
    policy.manualReviewLabelsEnabled &&
    routing?.mode === 'review' &&
    routing.actor !== undefined &&
    isAdminGithubLogin(routing.actor) &&
    routing.pullRequestDraft === false &&
    routing.labels !== undefined &&
    !routing.labels.some(
      ({ name }) => name === 'status:blocked' || name === 'status:needs-human',
    ) &&
    head !== undefined &&
    /^[0-9a-f]{40}$/u.test(head)
      ? {
          actor: routing.actor,
          label: routing.trigger,
          deliveryId: input.requestId,
          head,
        }
      : undefined;
  if (
    policy !== undefined &&
    (!policy.available || !policy.automaticModelReviewsEnabled) &&
    operatorReviewRequest === undefined
  ) {
    return { kind: 'forbidden', message: CODE_REVIEW_DISABLED_MESSAGE };
  }
  if (
    policy?.automaticModelReviewsEnabled &&
    policy.automaticReviewsEnabledSince &&
    input.pullRequestEventAt !== undefined &&
    !(
      Date.parse(input.pullRequestEventAt ?? '') >=
      Date.parse(policy.automaticReviewsEnabledSince)
    )
  ) {
    return { kind: 'forbidden', message: CODE_REVIEW_DISABLED_MESSAGE };
  }
  const parsedAnchor = taskIdSchema.safeParse(input.anchor);
  if (!parsedAnchor.success || isWorkAnchor(parsedAnchor.data)) {
    return {
      kind: 'invalid',
      message: 'A GitHub issue or pull-request anchor is required',
    };
  }
  const anchor = parsedAnchor.data;

  let work: WorkPayload;
  try {
    work = normalizeWorkPayload(input.work);
  } catch {
    return { kind: 'invalid', message: 'GitHub Work payload is invalid' };
  }
  if (work.spec.deliverable === 'draft-pull-request')
    return {
      kind: 'invalid',
      message: 'A requested draft handoff requires native Work',
    };
  if (work.spec.target.repo !== anchor.repo) {
    return {
      kind: 'invalid',
      message: 'GitHub Work target must match its anchor repository',
    };
  }
  if (
    repositoryForbiddenReason(input.authorization ?? {}, anchor.repo) !==
    undefined
  ) {
    return {
      kind: 'forbidden',
      message: 'GitHub Actions principal may only dispatch its own repository',
    };
  }
  if (
    input.labelRouting !== undefined &&
    input.authorization?.grantsPrincipal !== undefined
  ) {
    const forbidden = forbiddenReason(
      input.authorization.grantsPrincipal,
      work.spec,
    );
    if (forbidden !== undefined)
      return { kind: 'forbidden', message: forbidden };
  }
  if (
    work.spec.fallbackPipelines?.length &&
    input.authorization?.grantsPrincipal === undefined
  )
    return {
      kind: 'forbidden',
      message:
        'Explicit provider fallback requires an authenticated Work grant',
    };

  if (input.labelRouting !== undefined) {
    const conflict = checkGithubLabelRouting(input.labelRouting);
    if (conflict !== undefined) return conflict;
    const choices =
      input.labelRouting.mode === 'implement' ? AGENT_LABELS : REVIEW_LABELS;
    const triggerPipeline = choices.get(input.labelRouting.trigger);
    const triggerMatchesPipeline =
      triggerPipeline === work.spec.pipeline ||
      (input.labelRouting.mode === 'review' &&
        (input.labelRouting.trigger === UNIFIED_REVIEW_LABEL ||
          (input.labelRouting.crossModelOverride === true &&
            triggerPipeline !== undefined)));
    if (
      !triggerMatchesPipeline ||
      input.labelRouting.mode !== input.params['mode']
    ) {
      return {
        kind: 'invalid',
        message: 'Label routing must match requested Work and mode',
      };
    }
  }

  const principal = input.authorization?.grantsPrincipal;
  const labelProviderRequest =
    routing?.mode === 'implement' &&
    routing.requestedAt !== undefined &&
    typeof routing.actor === 'string'
      ? {
          requestedAt: routing.requestedAt,
          actor: routing.actor,
          allowProviderChange: isAdminGithubLogin(routing.actor),
        }
      : undefined;

  const request: RequestInput = {
    taskId: anchor,
    requestId: input.requestId,
    ...(input.requestBinding === undefined
      ? {}
      : { requestBinding: input.requestBinding }),
    labelProviderRequest,
    pipelineForStoredTask: (task) =>
      storedWorkPayloadSchema.parse(task.work).spec.pipeline,
    useEffectivePipeline:
      input.followEffectivePipeline === true ||
      input.expectedEffectivePipeline !== undefined,
    expectedEffectivePipeline: input.expectedEffectivePipeline,
    isPipelineAuthorized:
      principal === undefined
        ? undefined
        : (pipeline) =>
            forbiddenReason(principal, {
              ...work.spec,
              pipeline: pipeline as WorkPayload['spec']['pipeline'],
            }) === undefined,
    pipeline: work.spec.pipeline,
    priority: work.spec.priority,
    ...(operatorReviewRequest === undefined ? {} : { operatorReviewRequest }),
    providerFallbackForPipeline: (pipeline) =>
      operatorReviewRequest !== undefined
        ? undefined
        : input.authorization?.grantsPrincipal !== undefined
          ? authorizeProviderFallback(
              {
                ...input.authorization.grantsPrincipal,
                sourceRepository: input.authorization.sourceRepository,
              },
              pipeline,
              input.fallbackPipelines ?? work.spec.fallbackPipelines,
            )
          : input.params['mode'] === 'review' && input.fallbackPipelines?.length
            ? authorizeGithubReviewProviderFallback(
                anchor.repo,
                pipeline,
                input.fallbackPipelines,
              )
            : input.remediationFallback === true &&
                (input.params['mode'] === 'implement' ||
                  input.params['mode'] === 'reply') &&
                input.fallbackPipelines?.length
              ? authorizeGithubRemediationProviderFallback(
                  anchor.repo,
                  pipeline,
                  input.fallbackPipelines,
                )
              : undefined,
    continuation: input.remediationFallback
      ? undefined
      : await githubIssueContinuation(runtime, anchor, input),
    params: {
      ...input.params,
      ...(policy?.automaticReviewsEnabledSince
        ? { reviewPolicyEpoch: policy.automaticReviewsEnabledSince }
        : {}),
      ...(input.params['mode'] === 'review'
        ? {}
        : await pullRequestWorkParams(runtime.store, anchor, input.anchorKind)),
    },
    work,
    ...(input.issue === undefined ? {} : { issue: input.issue }),
    // This comparison must execute in the store transaction. A standalone
    // read can race another first admission: its Work wins the Task write,
    // but this request would otherwise mint a Run for a different pipeline.
    isStoredWorkCompatible: (stored, task) => {
      if (
        input.labelRouting?.mode === 'implement' &&
        task.providerRouting !== undefined &&
        labelProviderRequest === undefined
      )
        return false;
      // Recipe and summary Work is never a coding admission's stored form.
      const coding = workPayloadSchema.safeParse(stored);
      if (!coding.success) return false;
      const spec = coding.data.spec;
      // Authorization changes only execution intent, never the admitted payload.
      // Cross-model review or trusted PR remediation on an existing PR task may
      // execute on a different pipeline than the initial task's stored pipeline
      // while keeping the stored Work payload immutable.
      const relaxExecutionSpec =
        labelProviderRequest !== undefined ||
        input.params['mode'] === 'review' ||
        input.remediationFallback === true;
      const candidate = relaxExecutionSpec
        ? {
            ...work.spec,
            pipeline: spec.pipeline,
            ...(input.workMirrorsAnchor === true
              ? {
                  priority: spec.priority,
                  fallbackPipelines: spec.fallbackPipelines,
                }
              : {}),
          }
        : work.spec;
      return sameSpec(
        spec,
        input.workMirrorsAnchor === true
          ? { ...candidate, title: spec.title, description: spec.description }
          : candidate,
      );
    },
  };
  let outcome = await runtime.orchestrator.request(request);
  // Only a fresh signed PR event may retire a still-unclaimed automatic
  // review that holds this anchor: one a pause left behind (policy-held), or
  // one of an older head than the event's (it would only be refused at
  // publication). Claimed runs and every other mode keep the PR.
  if (
    input.pullRequestEventAt !== undefined &&
    isRefusal(outcome) &&
    outcome.reason === 'task-busy' &&
    outcome.existingRun &&
    outcome.existingRun.params?.['mode'] === 'review' &&
    !outcome.existingRun.operatorReviewRequest
  ) {
    const queuedAutomaticReview = (run: Run) =>
      run.params?.['mode'] === 'review' &&
      run.queue?.state === 'queued' &&
      !run.operatorReviewRequest;
    let retire: { mayCancel: (run: Run) => boolean; note: string } | undefined;
    if (policy?.available) {
      const current = await readEffectiveReviewPolicy();
      const held = (run: Run) =>
        queuedAutomaticReview(run) &&
        !reviewRunAllowed(run, {
          excludeReviews: !current.automaticModelReviewsEnabled,
          automaticReviewsEnabledSince: current.automaticReviewsEnabledSince,
        });
      if (
        current.available &&
        current.revision === policy.revision &&
        held(outcome.existingRun)
      )
        retire = {
          mayCancel: held,
          note: 'Fresh review request superseded a queued review held by policy',
        };
    }
    const newHead = input.params['reviewHead'];
    const eventAt = Date.parse(input.pullRequestEventAt ?? '');
    if (
      retire === undefined &&
      input.params['mode'] === 'review' &&
      newHead !== undefined &&
      /^[0-9a-f]{40}$/u.test(newHead)
    ) {
      // A run admitted after the event (a late or redelivered webhook) may
      // already name the newer head, so only an earlier run is retired.
      const olderHead = (run: Run) =>
        queuedAutomaticReview(run) &&
        typeof run.params?.['reviewHead'] === 'string' &&
        run.params['reviewHead'] !== newHead &&
        Date.parse(run.createdAt) <= eventAt;
      if (olderHead(outcome.existingRun))
        retire = {
          mayCancel: olderHead,
          note: `Superseded by a review request for ${newHead.slice(0, 12)}`,
        };
    }
    if (retire !== undefined) {
      const canceled = await runtime.orchestrator.cancelUnclaimedAttempt({
        taskId: anchor,
        runId: outcome.existingRun.runId,
        ...retire,
      });
      if (!isRefusal(canceled))
        outcome = await runtime.orchestrator.request(request);
    }
  }
  if (isRefusal(outcome)) {
    if (outcome.reason === 'pipeline-forbidden') {
      return {
        kind: 'forbidden',
        message: 'Current authority does not grant the effective provider',
      };
    }
    if (outcome.reason === 'stale-provider-request') {
      return { kind: 'conflict', message: 'stale-provider-request' };
    }
    if (outcome.reason === 'work-spec-mismatch') {
      return {
        kind: 'conflict',
        message: 'GitHub Work specification is immutable once admitted',
      };
    }
    const runId = outcome.existingRun?.runId;
    if (runId === undefined && outcome.reason === 'task-busy')
      return { kind: 'conflict', message: 'task-busy' };
    if (runId === undefined) {
      return {
        kind: 'invalid',
        message: 'GitHub Work refusal had no existing run',
      };
    }
    if (outcome.reason === 'duplicate-request') {
      return { kind: 'duplicate', runId };
    }
    if (outcome.reason === 'task-busy') return { kind: 'busy', runId };
    return {
      kind: 'invalid',
      message: `Unexpected GitHub Work refusal: ${outcome.reason}`,
    };
  }

  if (outcome.run === undefined && outcome.task.providerRouting !== undefined) {
    return {
      kind: 'conflict',
      message: 'Provider handoff refused',
      providerRouting: outcome.task.providerRouting,
    };
  }
  const decided = decidedRun(outcome);
  const { runId } = decided;
  const drained = await drainAndRerouteCooledProvider(runtime, decided);
  return {
    kind: 'accepted',
    runId,
    dispatched: drained.dispatched.includes(runId),
  };
}

/** Requests another run without accepting a replacement Work specification. */
export async function redispatchGithubWork(
  runtime: GithubAdmissionRuntime,
  input: GithubWorkRedispatchInput,
): Promise<GithubWorkRedispatchOutcome> {
  const policy =
    input.params['mode'] === 'review'
      ? await readEffectiveReviewPolicy()
      : undefined;
  if (policy && (!policy.available || !policy.automaticModelReviewsEnabled)) {
    return { kind: 'forbidden', message: CODE_REVIEW_DISABLED_MESSAGE };
  }
  const parsedAnchor = taskIdSchema.safeParse(input.anchor);
  if (!parsedAnchor.success || isWorkAnchor(parsedAnchor.data)) {
    return {
      kind: 'invalid',
      message: 'A GitHub issue or pull-request anchor is required',
    };
  }
  const anchor = parsedAnchor.data;

  if (
    repositoryForbiddenReason(input.authorization, anchor.repo) !== undefined
  ) {
    return {
      kind: 'forbidden',
      message: 'GitHub Actions principal may only dispatch its own repository',
    };
  }

  const task = await runtime.store.readTask(anchor);
  if (task === undefined) return { kind: 'not-found' };
  const parsedWork = workPayloadSchema.safeParse(task.task.work);
  if (!parsedWork.success) {
    return {
      kind: 'invalid',
      message: 'Stored Work is not a GitHub coding task',
    };
  }
  const work = parsedWork.data;
  if (work.spec.target.repo !== anchor.repo) {
    return {
      kind: 'invalid',
      message: 'Stored GitHub Work target does not match its anchor repository',
    };
  }
  const outcome = await runtime.orchestrator.request({
    taskId: anchor,
    requestId: input.requestId,
    useEffectivePipeline: true,
    pipelineForStoredTask: (task) =>
      storedWorkPayloadSchema.parse(task.work).spec.pipeline,
    isPipelineAuthorized: (pipeline) =>
      forbiddenReason(input.authorization.grantsPrincipal, {
        ...work.spec,
        pipeline: pipeline as WorkPayload['spec']['pipeline'],
      }) === undefined,
    pipeline: work.spec.pipeline,
    priority: work.spec.priority,
    providerFallbackForPipeline: (pipeline, latestRun) =>
      authorizeProviderFallback(
        {
          ...input.authorization.grantsPrincipal,
          sourceRepository: input.authorization.sourceRepository,
        },
        pipeline,
        input.fallbackPipelines ??
          work.spec.fallbackPipelines ??
          // Webhook review policy is stored on the run. Retrying the review
          // under the current operator must keep that intent.
          previousReviewAlternatives(
            input.params,
            latestRun,
            pipeline,
            anchor.repo,
          ),
      ),
    continuation: await githubIssueContinuation(runtime, anchor, input),
    params: {
      ...input.params,
      ...(policy?.automaticReviewsEnabledSince
        ? { reviewPolicyEpoch: policy.automaticReviewsEnabledSince }
        : {}),
      ...(input.params['mode'] === 'review'
        ? {}
        : await pullRequestWorkParams(runtime.store, anchor)),
    },
  });
  if (isRefusal(outcome)) {
    if (outcome.reason === 'pipeline-forbidden')
      return {
        kind: 'forbidden',
        message: 'Current authority does not grant the effective provider',
      };
    const runId = outcome.existingRun?.runId;
    if (outcome.reason === 'duplicate-request' && runId !== undefined) {
      return { kind: 'duplicate', runId };
    }
    if (outcome.reason === 'task-busy' && runId !== undefined) {
      return { kind: 'busy', runId };
    }
    return {
      kind: 'conflict',
      message: `GitHub Work cannot be redispatched: ${outcome.reason}`,
    };
  }

  const decided = decidedRun(outcome);
  const { runId } = decided;
  const drained = await drainAndRerouteCooledProvider(runtime, decided);
  return {
    kind: 'accepted',
    runId,
    dispatched: drained.dispatched.includes(runId),
  };
}

export interface GithubAttemptCancelInput {
  anchor: TaskId;
  /** The attempt the operator saw. Omitted: the anchor's active run. */
  runId?: string;
  principal: string;
  /** The operator's pipeline grants: like native item cancel, they must
   * cover the run's pipeline, and Jobs (`goose`) authority a job run. */
  pipelines: readonly string[];
  authorization: { sourceRepository?: string };
}

export type GithubAttemptCancelOutcome =
  | { kind: 'canceled'; runId: string }
  | { kind: 'invalid'; message: string }
  | { kind: 'forbidden'; message: string }
  | { kind: 'not-found' }
  | { kind: 'conflict'; message: string };

/**
 * Operator settlement of a GitHub anchor's unclaimed active attempt (#3710):
 * the run a provider-fallback chain left queued on a provider that will never
 * claim it. Cancels the attempt, not the anchor, so the next admission
 * honours the anchor's current labels and provider health.
 */
export async function cancelGithubAttempt(
  runtime: Pick<OrchestratorRouteDeps, 'orchestrator' | 'store'>,
  input: GithubAttemptCancelInput,
): Promise<GithubAttemptCancelOutcome> {
  const parsedAnchor = taskIdSchema.safeParse(input.anchor);
  if (!parsedAnchor.success || isWorkAnchor(parsedAnchor.data)) {
    return {
      kind: 'invalid',
      message: 'A GitHub issue or pull-request anchor is required',
    };
  }
  const anchor = parsedAnchor.data;
  if (
    repositoryForbiddenReason(input.authorization, anchor.repo) !== undefined
  ) {
    return {
      kind: 'forbidden',
      message: 'GitHub Actions principal may only cancel its own repository',
    };
  }
  const task = await runtime.store.readTask(anchor);
  if (task === undefined) return { kind: 'not-found' };
  const runId = input.runId ?? task.task.activeRunId;
  if (runId === undefined) return { kind: 'not-found' };

  const outcome = await runtime.orchestrator.cancelUnclaimedAttempt({
    taskId: anchor,
    runId,
    note: `unclaimed attempt canceled by ${input.principal}`,
    intervention: { kind: 'work-api-cancel', principal: input.principal },
    mayCancel: (run) =>
      input.pipelines.includes(run.pipeline) &&
      (input.pipelines.includes('goose') || !run.params?.['jobOccurrence']),
  });
  if (isRefusal(outcome)) {
    if (outcome.reason === 'unknown-run') return { kind: 'not-found' };
    if (outcome.reason === 'pipeline-forbidden') {
      return {
        kind: 'forbidden',
        message: 'Principal is not granted the pipeline of this run',
      };
    }
    return {
      kind: 'conflict',
      message:
        outcome.reason === 'run-already-claimed'
          ? `${runId} has been claimed by an executor; it is a live run`
          : `${runId} is not the anchor's live active attempt (${outcome.reason})`,
    };
  }
  logger.info(
    'agent-lcars: %s canceled unclaimed attempt %s of %s#%d',
    input.principal,
    runId,
    anchor.repo,
    anchor.issue,
  );
  return { kind: 'canceled', runId };
}

/** Drains a fresh run, then moves it to its fallback at once when its
 * provider is in a provider-reported quota cooldown, rather than at the next
 * five-minute maintenance pass. It is the same audited reroute that pass runs;
 * a provider that is not cooling down is untouched. */
async function drainAndRerouteCooledProvider(
  runtime: Pick<
    OrchestratorRouteDeps,
    'orchestrator' | 'drain' | 'endReturnedProviderHolds'
  >,
  run: Run,
): Promise<Awaited<ReturnType<OrchestratorRouteDeps['drain']>>> {
  const drained = await runtime.drain();
  if (run.providerFallback === undefined) return drained;
  // Admission is already committed. A failed eager reroute is logged and left
  // to the maintenance pass; it never fails the admission.
  try {
    // A hold can outlive the provider's own reset (#3850), so ask before
    // moving the review off a provider that may have quota again.
    await runtime.endReturnedProviderHolds?.();
  } catch (error) {
    logger.warn('agent-lcars: quota probe failed for %s:', run.runId, error);
  }
  try {
    const rerouted = await runtime.orchestrator.rerouteQueued();
    if (rerouted.some((entry) => entry.fromRunId === run.runId)) {
      await runtime.drain();
    }
  } catch (error) {
    logger.warn(
      'agent-lcars: eager cooldown reroute failed for %s:',
      run.runId,
      error,
    );
  }
  return drained;
}
