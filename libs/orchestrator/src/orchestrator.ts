import {
  issueSourceKey,
  type TrackerIssue,
  trackerIssueSchema,
} from '@agent-lcars/dispatch-contracts';

import {
  changeCredentialOperation,
  reserveCredentialOperation,
} from './credential-operation';
import {
  admitEventResume,
  cancelRun,
  closeTask,
  confirmDispatch,
  decidedRun,
  type Decision,
  executorExitedAndRetry,
  type ExitClaimant,
  expireLeaseAndRetry,
  invalidateSourceRevision,
  isRefusal,
  markReviewSuperseded,
  observeAutomaticReviewHead,
  observePlacement,
  observeStartupPlacement,
  queueEventResume,
  type Refusal,
  refused,
  renewLease,
  reportResult,
  requestRevisionRun,
  requestRun,
  updateTaskWork,
} from './decide';
import {
  advanceDelivery,
  type DeliveryObservation,
  releaseDraftDelivery,
} from './delivery';
import { usesCodexCredentials } from './model';
import {
  type AgentDispatchHolds,
  type DeliveryBinding,
  type FreshSessionReason,
  type GithubAnchorProjection,
  isLive,
  isPolicyHeldAutomaticReview,
  type OperationalIntervention,
  type ProviderFallbackRequest,
  type QueuePriority,
  type RequestSource,
  type ReviewClaimPolicy,
  type Run,
  type RunDrive,
  type RunResult,
  type Task,
  type TaskId,
  taskKey,
  type WorkAnchor,
  type WorkPayload,
  type WorkRevision,
  workRevisionSchema,
} from './model';
import { providerIsCoolingDown } from './provider-cooldown';
import {
  isStalledGithubReview,
  mayLeaveFullProvider,
  reportResultWithFallback,
  rerouteQueuedRun,
  rerouteStalledReview,
  reviewWaitIsDeliberate,
  settlementNeedsInventory,
  settleProviderFallback,
} from './provider-fallback';
import { decideLabelProviderRequest } from './provider-routing';
import {
  idleReviewPipelines,
  reviewLimitReached,
} from './queue-admission-status';
import { acceptSteers, type NewWaitingReply, queueReply } from './run-control';
import {
  availableQueuePipelines,
  type OrchestratorStore,
  type RequestBinding,
  type RunTransactionState,
  StoreConflict,
  uncooledQueuePipelines,
  type VersionedTask,
} from './store';

type Decide<T extends Decision> = (
  task: VersionedTask | undefined,
  activeRun: Run | undefined,
) => Promise<T | Refusal> | T | Refusal;

export interface Clock {
  now(): string;
}

export interface SweepResult {
  /** Runs settled `lost` by this sweep. */
  readonly lost: Run[];
  /** Each lost run this sweep successfully auto-retried, paired with the
   *  fresh run it started. A lost run absent from this list either
   *  exhausted its task's auto-retry budget or had its retry request
   *  refused (e.g. an operator's manual request raced and won). */
  readonly retried: { lostRunId: string; newRunId: string }[];
}

export interface ProviderFallbackAuthority {
  /** Server-known providers whose cooldown/occupancy are read transactionally. */
  readonly pipelines: readonly string[];
  /** Re-evaluates alternatives and the first provider for a round restart. */
  allowedPipelines(task: Task, run: Run): readonly string[];
  /** The current code-review claim policy, or undefined when it cannot be
   * read. Omitted, rerouting treats every review as claimable. */
  reviewClaimPolicy?(): Promise<ReviewClaimPolicy | undefined>;
  /** The coding agents turned off, or undefined when the setting cannot be
   * read. Omitted, every agent is on. */
  agentDispatch?(): Promise<AgentDispatchHolds | undefined>;
}

const EVERY_AGENT_ON: AgentDispatchHolds = { off: [], onSince: {} };

/**
 * Read → decide → apply, with one retry on a lost compare-and-set. The
 * decision layer is pure; this class is the only place I/O and time meet it.
 */
export interface RequestInput {
  taskId: TaskId;
  requestId: string;
  /** Omitted for arbitrary caller-controlled request IDs. */
  requestSource?: RequestSource;
  pipeline: string;
  priority?: QueuePriority;
  /** Earliest start of this one run (canonical UTC); never inherited. */
  startAt?: string;
  params?: Record<string, string>;
  sessionDecision?: Run['sessionDecision'];
  /** Recheck any pre-admission lookup against the committed task. */
  continuation?: {
    scope?: 'issue' | 'pr';
    afterRunId: string;
    pipeline: string;
    crossRepo: boolean;
  } & (
    | { resumeSessionId: string; resumeTranscriptGcsUri: string }
    | { freshReason: FreshSessionReason }
  );
  operatorReviewRequest?: Run['operatorReviewRequest'];
  /** Typed action provenance supplied only by a trusted admission adapter. */
  intervention?: OperationalIntervention;
  work?: WorkPayload;
  issue?: TrackerIssue;
  /** Trusted source admission; coding requests never set this. */
  sourceRevision?: WorkRevision;
  /** Constructed by the authenticated admission adapter, not a raw API field. */
  providerFallback?: ProviderFallbackRequest;
  /** Authorize alternatives using the selected provider and current history. */
  providerFallbackForPipeline?: (
    pipeline: string,
    latestRun: Run | undefined,
  ) => ProviderFallbackRequest | undefined;
  /** Optional opaque atomic request binding. Its owner supplies the key and
   * canonical identity; the store records the first source request with the
   * request transaction rather than leaving a pre-request race to a caller. */
  requestBinding?: RequestBinding;
  /** Replace only this exact unclaimed queue attempt when changing provider.
   * Cancellation and admission share the request transaction and its claim fence. */
  replaceQueuedRunId?: string;
  expectedParkedRunId?: string;
  /** Conditional operator action on a particular settled round. */
  expectedWorkRunId?: string;
  /** This request starts the oldest waiting reply, which must still be first. */
  startsWaitingReply?: true;
  /** Trusted dependency monitor: resume only this latest yielding attempt. */
  expectedDependency?: { runId: string; workId: string };
  githubDecisionParams?: (
    projection: GithubAnchorProjection,
  ) => Record<string, string> | undefined;
  /** Server-validated label intent; only its trusted adapter grants provider change. */
  labelProviderRequest?: {
    requestedAt: string;
    actor: string;
    allowProviderChange: boolean;
  };
  /** The Work owner decodes its pipeline inside the request transaction. */
  pipelineForStoredTask?: (task: Task) => string;
  /** GitHub replies/retries follow an accepted handoff, not incidental run history. */
  useEffectivePipeline?: boolean;
  expectedEffectivePipeline?: string;
  isPipelineAuthorized?: (pipeline: string) => boolean;
  /**
   * Called with an already-admitted Task's immutable Work while the request
   * transaction still owns its consistent snapshot. Returning false refuses
   * before request history or the live-run mutex can mint a Run against a
   * different Work specification.
   *
   * The orchestrator stores Work opaquely, so its owner supplies this
   * deterministic comparison rather than teaching the durable core a
   * caller-specific payload schema.
   */
  isStoredWorkCompatible?: (stored: WorkPayload, task: Task) => boolean;
  /** Whether a replayed request names the same round as the source revision
   * already admitted under its `requestId`. Defaults to exact equality of the
   * whole revision. A caller whose revision key is the round's identity (a
   * repository-owned agent: definition digest, message and request id) can
   * compare by key, so an incidental input such as the commit an unchanged
   * definition was observed at cannot turn a replay into a conflict. */
  isSameSourceRevision?: (
    admitted: WorkRevision,
    replay: WorkRevision,
  ) => boolean;
}

function applyIssueContinuation(
  params: Record<string, string>,
  continuation: RequestInput['continuation'],
  task: Task | undefined,
  pipeline: string,
): Run['sessionDecision'] {
  if (!continuation || !task) return undefined;
  const scope = continuation.scope ?? 'issue';
  const fresh = (reason: FreshSessionReason) => ({ scope, reason });
  if (params['replyResumeRequested'] === 'false')
    return fresh('explicit-fresh');
  if (continuation.afterRunId !== `${taskKey(task.task)}/r${task.runCount}`)
    return fresh('history-changed');
  if (continuation.pipeline !== pipeline) return fresh('provider-changed');
  if (continuation.crossRepo !== (params['crossRepo'] === 'true'))
    return fresh('access-changed');
  if ('freshReason' in continuation) return fresh(continuation.freshReason);
  params['resumeSessionId'] = continuation.resumeSessionId;
  params['resumeTranscriptGcsUri'] = continuation.resumeTranscriptGcsUri;
  return { scope, reason: 'resume' };
}

export class Orchestrator {
  #rerouteOffset: number | undefined;
  constructor(
    private readonly store: OrchestratorStore,
    private readonly clock: Clock,
    private readonly fallbackAuthority?: ProviderFallbackAuthority,
  ) {}

  async request(input: RequestInput): Promise<Decision | Refusal> {
    // Firestore may replay a transaction callback after a concurrent commit;
    // capture time once so every replay evaluates the same pure request.
    const now = this.clock.now();
    if (input.issue !== undefined) trackerIssueSchema.parse(input.issue);
    if (input.sourceRevision !== undefined) {
      workRevisionSchema.parse(input.sourceRevision);
      if (input.sourceRevision.key !== input.requestId)
        throw new Error('revision/request mismatch');
    }
    const requestSource = input.requestSource ?? 'caller';
    return this.store.transactRequest({
      taskId: input.taskId,
      requestId: input.requestId,
      requestSource,
      sourceRevision: input.sourceRevision,
      readGithubProjection:
        input.githubDecisionParams !== undefined ||
        input.expectedDependency !== undefined,
      ...(input.requestBinding === undefined
        ? {}
        : { requestBinding: input.requestBinding }),
      readProviderRouting:
        input.expectedParkedRunId !== undefined ||
        input.expectedDependency !== undefined ||
        input.labelProviderRequest !== undefined ||
        input.useEffectivePipeline === true,
      decide: ({
        task,
        activeRun,
        previousRun,
        previousSourceRevision,
        requestId,
        latestRun,
        retainedClaims,
        githubProjection,
      }) => {
        // This belongs inside transactRequest, not in a route-level pre-read:
        // two first admissions may otherwise both observe an absent Task, and
        // the loser can mint its pipeline after the winner persists different
        // immutable Work. Firestore retries this callback with the winner's
        // snapshot, and MemoryStore applies it without yielding.
        if (
          task !== undefined &&
          input.isStoredWorkCompatible !== undefined &&
          !input.isStoredWorkCompatible(task.task.work, task.task)
        ) {
          return refused('work-spec-mismatch');
        }
        if (previousSourceRevision !== undefined) {
          const same =
            input.sourceRevision !== undefined &&
            input.isSameSourceRevision !== undefined
              ? input.isSameSourceRevision(
                  previousSourceRevision,
                  input.sourceRevision,
                )
              : JSON.stringify(previousSourceRevision) ===
                JSON.stringify(input.sourceRevision);
          if (!same) return refused('work-spec-mismatch');
          return refused('duplicate-request', previousRun);
        }
        const storedPipeline =
          task === undefined
            ? input.pipeline
            : (input.pipelineForStoredTask?.(task.task) ?? input.pipeline);
        const admittedPipeline =
          task?.task.providerRouting?.acceptedGeneration?.pipeline ??
          storedPipeline;
        const pipeline = input.useEffectivePipeline
          ? admittedPipeline
          : input.pipeline;
        if (
          input.expectedEffectivePipeline !== undefined &&
          input.expectedEffectivePipeline !== pipeline
        )
          return refused('work-spec-mismatch');
        if (
          input.isPipelineAuthorized !== undefined &&
          !input.isPipelineAuthorized(previousRun?.pipeline ?? pipeline)
        )
          return refused('pipeline-forbidden');
        // The historical check precedes the live mutex. A retry remains a
        // duplicate even after its original run settled and a newer request
        // took the task lock; transactRequest keeps this check and minting
        // the replacement run in the same store transaction.
        if (previousRun !== undefined) {
          return refused('duplicate-request', previousRun);
        }
        if (
          input.expectedWorkRunId !== undefined &&
          (!task ||
            task.task.closedAt !== undefined ||
            activeRun ||
            input.expectedWorkRunId !==
              taskKey(input.taskId) + '/r' + task.task.runCount)
        )
          return refused('stale-lease');
        if (
          input.startsWaitingReply &&
          task?.task.waitingReplies?.[0]?.requestId !== input.requestId
        )
          return refused('stale-lease');
        if (
          input.expectedParkedRunId !== undefined &&
          (task?.task.closedAt !== undefined ||
            latestRun?.runId !== input.expectedParkedRunId ||
            latestRun.result?.summary !== 'park')
        ) {
          return refused('stale-lease');
        }
        if (input.expectedDependency !== undefined) {
          if (
            task?.task.closedAt !== undefined ||
            githubProjection?.state === 'closed' ||
            latestRun?.runId !== input.expectedDependency.runId ||
            latestRun.state !== 'finished' ||
            latestRun.result?.dependencyWorkId !==
              input.expectedDependency.workId ||
            pipeline !== latestRun.pipeline
          )
            return refused('stale-lease');
          if (latestRun.queue?.state === 'claimed' || retainedClaims?.length)
            return refused('task-busy');
        }
        const decisionParams =
          githubProjection === undefined
            ? undefined
            : input.githubDecisionParams?.(githubProjection);
        if (
          input.githubDecisionParams !== undefined &&
          decisionParams === undefined
        )
          return refused('stale-lease');
        const providerFallback =
          input.providerFallbackForPipeline === undefined
            ? input.providerFallback
            : input.providerFallbackForPipeline(pipeline, latestRun);
        const params = { ...input.params, ...decisionParams };
        const { continuation } = input;
        const sessionDecision =
          applyIssueContinuation(
            params,
            continuation && githubProjection?.kind === 'pr'
              ? { ...continuation, scope: 'pr' }
              : continuation,
            task?.task,
            pipeline,
          ) ?? input.sessionDecision;
        const requestArgs = {
          sessionDecision,
          now,
          taskId: input.taskId,
          requestId,
          requestSource,
          pipeline,
          priority:
            input.priority ??
            (input.replaceQueuedRunId ? activeRun?.priority : undefined),
          ...(input.startAt === undefined ? {} : { startAt: input.startAt }),
          ...(input.params === undefined &&
          decisionParams === undefined &&
          !continuation
            ? {}
            : { params }),
          ...(input.operatorReviewRequest === undefined
            ? {}
            : { operatorReviewRequest: input.operatorReviewRequest }),
          ...(input.intervention === undefined
            ? {}
            : { intervention: input.intervention }),
          ...(input.work === undefined ? {} : { work: input.work }),
          ...(input.issue === undefined ? {} : { issue: input.issue }),
          ...(providerFallback === undefined ? {} : { providerFallback }),
        };
        if (input.labelProviderRequest !== undefined) {
          return decideLabelProviderRequest({
            admittedPipeline,
            ...requestArgs,
            task: task?.task,
            activeRun,
            latestRun,
            retainedClaims,
            label: input.labelProviderRequest,
          });
        }
        if (input.replaceQueuedRunId !== undefined) {
          if (
            task === undefined ||
            activeRun?.runId !== input.replaceQueuedRunId
          ) {
            return refused('stale-lease');
          }
          if (activeRun.queue?.state === 'claimed') {
            return refused('run-already-claimed');
          }
          if (
            activeRun.queue?.state !== 'queued' ||
            activeRun.pipeline === input.pipeline
          ) {
            return refused('task-busy');
          }
          const canceled = cancelRun({
            now,
            task: task.task,
            run: activeRun,
            note: `queued provider switch to ${input.pipeline}`,
          });
          if (isRefusal(canceled)) return canceled;
          const replacement = requestRun({
            ...requestArgs,
            task: canceled.task,
            activeRun: undefined,
          });
          if (isRefusal(replacement)) return replacement;
          return {
            ...replacement,
            additionalRuns: [decidedRun(canceled)],
            outbox: [...canceled.outbox, ...replacement.outbox],
          };
        }
        return input.sourceRevision === undefined
          ? requestRun({ ...requestArgs, task: task?.task, activeRun })
          : requestRevisionRun({
              ...requestArgs,
              task: task?.task,
              activeRun,
              sourceRevision: input.sourceRevision,
            });
      },
    });
  }

  async confirmDispatch(runId: string): Promise<Decision | Refusal> {
    return this.transactOnRun(runId, (task, run) =>
      confirmDispatch({ now: this.clock.now(), task, run }),
    );
  }

  async observeStartupPlacement(
    runId: string,
    claimant: ExitClaimant,
    observation: {
      jobUid: string;
      observedAt: string;
      placed: boolean;
    },
  ): Promise<Decision | Refusal> {
    return this.transactOnRun(runId, (task, run) =>
      observeStartupPlacement({
        now: this.clock.now(),
        task,
        run,
        claimant,
        ...observation,
      }),
    );
  }

  async renew(
    runId: string,
    claimFingerprint?: string,
    providerProcessStarted?: boolean,
    firstHeartbeatNote?: string,
    sessionRestore?: 'restored' | 'failed',
    drive?: RunDrive,
  ): Promise<Decision | Refusal> {
    return this.transactOnRun(runId, (task, run) =>
      renewLease({
        now: this.clock.now(),
        task,
        run,
        providerProcessStarted,
        firstHeartbeatNote,
        sessionRestore,
        drive,
        ...(claimFingerprint === undefined ? {} : { claimFingerprint }),
      }),
    );
  }

  /** Keeps a reply for the live run; see `queueReply`. */
  async queueReply(
    taskId: TaskId,
    reply: NewWaitingReply,
  ): Promise<Decision | Refusal> {
    return this.transact(taskId, (task, activeRun) =>
      queueReply({
        now: this.clock.now(),
        task: task?.task,
        activeRun,
        reply,
      }),
    );
  }

  /** Records the messages a live run's harness accepted; see `acceptSteers`. */
  async acceptSteers(
    runId: string,
    claimFingerprint: string,
    ids: readonly string[],
  ): Promise<Decision | Refusal> {
    return this.transactOnRun(runId, (task, run) =>
      acceptSteers({
        now: this.clock.now(),
        task,
        run,
        claimFingerprint,
        ids,
      }),
    );
  }

  /** Records the Console's superseded-review refusal on a claimed review. */
  async markReviewSuperseded(
    runId: string,
    claimFingerprint: string,
    head: string,
  ): Promise<Decision | Refusal> {
    return this.transactOnRun(runId, (task, run) =>
      markReviewSuperseded({
        now: this.clock.now(),
        task,
        run,
        claimFingerprint,
        head,
      }),
    );
  }

  /** Internal only: the caller confirmed this signed event's head at GitHub. */
  async observeAutomaticReviewHead(
    runId: string,
    head: string,
    eventAt: string,
  ): Promise<Decision | Refusal> {
    return this.transactOnRun(runId, (task, run) =>
      observeAutomaticReviewHead({
        now: this.clock.now(),
        task,
        run,
        head,
        eventAt,
      }),
    );
  }

  async observePlacement(
    runId: string,
    claimant: ExitClaimant,
    placement: NonNullable<NonNullable<Run['queue']>['placement']>,
  ): Promise<Decision | Refusal> {
    return this.transactOnRun(runId, (task, run) =>
      observePlacement({
        now: this.clock.now(),
        task,
        run,
        claimant,
        placement,
      }),
    );
  }

  async observeDelivery(
    runId: string,
    observation: DeliveryObservation,
    authorize: (task: Task, run: Run) => boolean,
  ): Promise<Decision | Refusal> {
    return this.transactOnRun(runId, (task, run) =>
      advanceDelivery({
        now: this.clock.now(),
        task,
        run,
        observation,
        correctionAuthorized: authorize(task, run),
      }),
    );
  }

  async releaseDraftDelivery(
    runId: string,
    input: {
      delivery: DeliveryBinding;
      heldHead: string;
      principal: string;
      administrator: boolean;
    },
  ): Promise<Decision | Refusal> {
    return this.transactOnRun(runId, (task, run) =>
      releaseDraftDelivery({ now: this.clock.now(), task, run, ...input }),
    );
  }

  async report(
    runId: string,
    result: RunResult,
    claimFingerprint?: string,
    /** Server-owned cleanup identity, captured before the retryable transaction. */
    credentialCleanupId?: string,
    /** Validated server-only ready handoff, never a raw worker field. */
    delivery?: DeliveryBinding,
    /** Set only after the triage owner validates this exact report/revision. */
    publishTriage?: boolean,
    /** Server-read session activity for this claim, captured before settlement. */
    resumedAt?: string,
  ): Promise<Decision | Refusal> {
    function withSessionActivity(run: Run): Run {
      const queue = run.queue;
      const restore = queue?.sessionRestore;
      if (
        !resumedAt ||
        !queue?.providerProcessStartedAt ||
        restore?.status !== 'restored' ||
        !claimFingerprint ||
        claimFingerprint !== queue.tokenHash ||
        resumedAt <= restore.observedAt ||
        resumedAt <= queue.providerProcessStartedAt
      )
        return run;
      return {
        ...run,
        queue: { ...queue, sessionRestore: { ...restore, resumedAt } },
      };
    }
    if (this.fallbackAuthority !== undefined && !result.ok) {
      const targets = await this.fallbackTargets(this.fallbackAuthority);
      return this.transactOnRun(
        runId,
        (task, run, queueEligibility) => {
          const decisionNow = this.clock.now();
          return reportResultWithFallback({
            now: decisionNow,
            task,
            run: withSessionActivity(run),
            result,
            ...(claimFingerprint === undefined ? {} : { claimFingerprint }),
            // Budget exhaustion can delay the successor claim. Keep the
            // fallback authority so settlement retains the active review.
            authorizedPipelines:
              this.fallbackAuthority?.allowedPipelines(task, run) ?? [],
            availablePipelines:
              queueEligibility === undefined
                ? []
                : availableQueuePipelines({
                    ...queueEligibility,
                    pipelines: targets,
                    now: decisionNow,
                  }),
            uncooledPipelines:
              queueEligibility === undefined
                ? []
                : uncooledQueuePipelines({
                    ...queueEligibility,
                    pipelines: targets,
                    now: decisionNow,
                  }),
          });
        },
        credentialCleanupId,
        {
          queueEligibilityPipelines: this.fallbackAuthority.pipelines,
          // Evaluate only after the consistent task/run read, before global
          // eligibility queries. Ordinary failures stay task-local.
          shouldReadQueueEligibility: ({ task, run }) =>
            task !== undefined &&
            run !== undefined &&
            task.task.activeRunId === run.runId &&
            (run.state === 'pending' || run.state === 'running') &&
            run.providerFallback !== undefined &&
            settlementNeedsInventory(
              {
                ...run,
                state: 'finished',
                result,
                updatedAt: this.clock.now(),
              },
              this.fallbackAuthority?.allowedPipelines(task.task, run) ?? [],
              this.fallbackAuthority?.pipelines ?? [],
            ),
        },
      );
    }
    return this.transactOnRun(
      runId,
      (task, run) => {
        if (
          delivery !== undefined &&
          (delivery.runId !== run.runId ||
            !result.ok ||
            (run.delivery !== undefined && run.delivery.head !== delivery.head))
        )
          return refused('stale-lease');
        return reportResult({
          now: this.clock.now(),
          task,
          run: {
            ...withSessionActivity(run),
            ...(delivery === undefined ? {} : { delivery }),
            ...(publishTriage && result.ok
              ? { triagePublication: { state: 'pending' as const } }
              : {}),
          },
          result,
          ...(claimFingerprint === undefined ? {} : { claimFingerprint }),
        });
      },
      credentialCleanupId,
    );
  }

  /** Positive exact-sequence lease resolution and deferred fallback settlement
   * commit together. Recovery needs the reserved claim, not an active worker. */
  async finishCredentialOperation(input: {
    runId: string;
    operationId: string;
    claimFingerprint: string;
    restored?: boolean;
    leaseRetiredAtSequence?: number;
    now: () => string;
  }): Promise<Decision | Refusal> {
    const authority = this.fallbackAuthority;
    const targets =
      authority === undefined ? [] : await this.fallbackTargets(authority);
    return this.store.transactRun({
      runId: input.runId,
      ...(authority === undefined
        ? {}
        : {
            queueEligibilityPipelines: authority.pipelines,
            shouldReadQueueEligibility: ({
              task,
              run,
            }: Pick<RunTransactionState, 'task' | 'run'>) =>
              task !== undefined &&
              run !== undefined &&
              task.task.activeRunId === run.runId &&
              run.credentialPendingResult !== undefined &&
              settlementNeedsInventory(
                {
                  ...run,
                  state: 'finished',
                  result: run.credentialPendingResult.result,
                  updatedAt: input.now(),
                },
                authority.allowedPipelines(task.task, run),
                authority.pipelines,
              ),
          }),
      decide: ({ task, run, queueEligibility }) => {
        if (task === undefined || run === undefined)
          return refused('unknown-run');
        const now = input.now();
        const outcome = changeCredentialOperation({
          now,
          task: task.task,
          run,
          id: input.operationId,
          claimFingerprint: input.claimFingerprint,
          change: {
            kind: 'finish',
            ...(input.restored === undefined
              ? {}
              : { restored: input.restored }),
            ...(input.leaseRetiredAtSequence === undefined
              ? {}
              : { leaseRetiredAtSequence: input.leaseRetiredAtSequence }),
          },
        });
        if (
          isRefusal(outcome) ||
          authority === undefined ||
          run.credentialPendingResult === undefined
        )
          return outcome;
        return settleProviderFallback({
          now,
          settled: outcome,
          authorizedPipelines: authority.allowedPipelines(task.task, run),
          availablePipelines:
            queueEligibility === undefined
              ? []
              : availableQueuePipelines({
                  ...queueEligibility,
                  pipelines: targets,
                  now,
                }),
          uncooledPipelines:
            queueEligibility === undefined
              ? []
              : uncooledQueuePipelines({
                  ...queueEligibility,
                  pipelines: targets,
                  now,
                }),
        });
      },
    });
  }

  /** Ends a provider's quota hold early when the provider itself reports
   * quota again (#3850). `hasQuota` is asked only while a hold is active; an
   * answer other than true keeps the hold until it expires. */
  async endProviderHoldWhenQuotaReturns(
    pipeline: string,
    hasQuota: () => Promise<boolean>,
  ): Promise<boolean> {
    const held = (await this.store.readProviderCooldowns([pipeline]))[pipeline];
    if (
      !providerIsCoolingDown(held, this.clock.now()) ||
      typeof held !== 'object' ||
      held === null ||
      !('probeQuota' in held) ||
      held.probeQuota !== true ||
      !('runId' in held) ||
      typeof held.runId !== 'string' ||
      !('observedAt' in held) ||
      typeof held.observedAt !== 'string'
    )
      return false;
    if (!(await hasQuota())) return false;
    return this.store.clearProviderCooldown(
      pipeline,
      {
        runId: held.runId,
        observedAt: held.observedAt,
      },
      this.clock.now(),
    );
  }

  /** The providers a failed run's work may move to at once. An agent an
   * operator turned off is not one of them. A result must settle even while
   * the setting cannot be read, so every agent then counts as on. */
  private async fallbackTargets(
    authority: ProviderFallbackAuthority,
  ): Promise<readonly string[]> {
    const off = (await authority.agentDispatch?.())?.off ?? [];
    return authority.pipelines.filter((pipeline) => !off.includes(pipeline));
  }

  /** Only fresh unclaimed attempts can be rerouted, never a live provider
   * conversation. Each target stays within the deployment's fallback
   * pipelines and the requester's grant; an executor claims only the
   * pipelines it serves. An automatic review the code-review policy holds is
   * never rerouted: no provider will claim it, so it settles as canceled
   * instead (#4070). A run of an agent an operator turned off keeps its place
   * until the agent is on again; while that setting cannot be read, nothing
   * moves. */
  async rerouteQueued(
    limit = 30,
  ): Promise<{ fromRunId: string; newRunId: string }[]> {
    const authority = this.fallbackAuthority;
    if (authority === undefined || !Number.isSafeInteger(limit) || limit <= 0)
      return [];
    const batchLimit = Math.min(limit, 30);
    const selectionTime = this.clock.now();
    const [queued, cooldowns, reviewPolicy, reviewBudget, agentDispatch] =
      await Promise.all([
        this.store.listQueuedRuns(),
        this.store.readProviderCooldowns(authority.pipelines),
        authority.reviewClaimPolicy === undefined
          ? ({} satisfies ReviewClaimPolicy)
          : authority.reviewClaimPolicy(),
        this.store.readReviewBudget?.(selectionTime).catch(() => undefined),
        authority.agentDispatch === undefined
          ? EVERY_AGENT_ON
          : authority.agentDispatch(),
      ]);
    const targets = authority.pipelines.filter(
      (pipeline) => !agentDispatch?.off.includes(pipeline),
    );
    // Read once per pass so reviews waiting on the budget do not fill the
    // batch on every admission at the top of the hour. Each transaction
    // rereads the window before it decides.
    const budgetWindow = reviewBudget?.window;
    const isReview = (run: Run) => run.params?.['mode'] === 'review';
    // A policy read once per pass is safe for settlement: a hold only ends by
    // admitting a new run, never by the held run becoming claimable.
    const disposition = (run: Run): 'held' | 'unknown' | 'routable' =>
      run.params?.['mode'] !== 'review'
        ? 'routable'
        : reviewPolicy === undefined
          ? 'unknown'
          : isPolicyHeldAutomaticReview(run, reviewPolicy)
            ? 'held'
            : 'routable';
    // Healthy older requests must not consume the bounded reroute batch.
    // This prefilter grants no authority: the transaction rechecks cooldown,
    // exact run identity, current requester grants and provider occupancy.
    const candidates = queued.filter((run) => {
      const kind = disposition(run);
      if (kind !== 'routable') return kind === 'held';
      return (
        targets.includes(run.pipeline) &&
        agentDispatch !== undefined &&
        run.providerFallback !== undefined &&
        ((providerIsCoolingDown(cooldowns[run.pipeline], selectionTime) &&
          !(isReview(run) && budgetWindow?.exhausted === true)) ||
          (isStalledGithubReview(
            run,
            selectionTime,
            agentDispatch.onSince[run.pipeline],
          ) &&
            !(
              budgetWindow !== undefined &&
              reviewWaitIsDeliberate(run, selectionTime, budgetWindow)
            )) ||
          // Whether its provider is full is known only in the transaction.
          mayLeaveFullProvider(
            run,
            selectionTime,
            budgetWindow,
            agentDispatch.onSince[run.pipeline],
          )) &&
        (run.queue?.deferredUntil === undefined ||
          run.queue.deferredUntil <= selectionTime)
      );
    });
    if (candidates.length === 0) return [];
    // Rotate even on refusals. A minute-based initial slot also advances
    // cold instances; warm instances reserve their next batch before yielding.
    // This cursor changes scheduling only; every attempt is rechecked below.
    const offset =
      this.#rerouteOffset ??
      Math.floor(Date.parse(selectionTime) / 60_000) * batchLimit;
    const start =
      ((offset % candidates.length) + candidates.length) % candidates.length;
    const batch = Array.from(
      { length: Math.min(batchLimit, candidates.length) },
      (_, index) => candidates[(start + index) % candidates.length],
    );
    this.#rerouteOffset = start + batch.length;
    const rerouted: { fromRunId: string; newRunId: string }[] = [];
    for (const candidate of batch) {
      const now = this.clock.now();
      const outcome = await this.store.transactRun({
        runId: candidate.runId,
        queueEligibilityPipelines: authority.pipelines,
        queueEligibilityAt: now,
        decide: ({ task, run, queueEligibility }) => {
          if (
            task === undefined ||
            run === undefined ||
            queueEligibility === undefined
          )
            return refused('unknown-run');
          const kind = disposition(run);
          if (kind === 'unknown') return refused('work-spec-mismatch');
          if (kind === 'held') {
            if (task.task.activeRunId !== run.runId)
              return refused('stale-lease');
            if (run.queue?.state !== 'queued')
              return refused('run-already-claimed');
            return cancelRun({
              now,
              task: task.task,
              run,
              note: 'Automatic review held by the code-review policy; no provider can claim it',
            });
          }
          const authorizedPipelines = authority
            .allowedPipelines(task.task, run)
            .filter((pipeline) => authority.pipelines.includes(pipeline));
          const availablePipelines = availableQueuePipelines({
            ...queueEligibility,
            pipelines: targets,
            now,
          });
          const cooldown = queueEligibility.cooldowns[run.pipeline];
          const providerFull =
            !availablePipelines.includes(run.pipeline) ||
            reviewLimitReached(queueEligibility.liveRuns)(run.pipeline);
          const routing = {
            now,
            task: task.task,
            run,
            authorizedPipelines,
            availablePipelines,
            uncooledPipelines: uncooledQueuePipelines({
              ...queueEligibility,
              pipelines: targets,
              now,
            }),
            ...(providerFull && {
              idleReviewPipelines: idleReviewPipelines(
                availablePipelines,
                queueEligibility.liveRuns,
                now,
              ),
            }),
            onSince: agentDispatch?.onSince[run.pipeline],
            ...(queueEligibility.reviewBudgetWindow === undefined
              ? {}
              : { reviewBudgetWindow: queueEligibility.reviewBudgetWindow }),
          };
          // A spent budget blocks the cooldown reroute outright; the stall
          // reroute asks whether the budget explains the wait, so a silent
          // provider is still rescued.
          if (
            providerIsCoolingDown(cooldown, now) &&
            queueEligibility.reviewBudgetExhausted !== true
          ) {
            const reroute = rerouteQueuedRun({ ...routing, cooldown });
            if (
              !isRefusal(reroute) ||
              !isStalledGithubReview(run, now, routing.onSince)
            )
              return reroute;
          }
          return rerouteStalledReview(routing);
        },
      });
      if (!isRefusal(outcome)) {
        const replacement = outcome.additionalRuns?.[0];
        if (replacement !== undefined)
          rerouted.push({
            fromRunId: candidate.runId,
            newRunId: replacement.runId,
          });
      }
    }
    return rerouted;
  }

  async cancel(
    runId: string,
    note?: string,
    nativeTask?: WorkAnchor,
    intervention?: OperationalIntervention,
  ): Promise<Decision | Refusal> {
    return this.transactOnRun(runId, (task, run) =>
      cancelRun({
        now: this.clock.now(),
        task,
        run,
        ...(note === undefined ? {} : { note }),
        ...(nativeTask === undefined ? {} : { nativeTask }),
        ...(intervention === undefined ? {} : { intervention }),
      }),
    );
  }

  /**
   * Operator settlement of a GitHub anchor's active attempt that no executor
   * has claimed (#3710). It cancels the attempt, never the anchor: the task
   * stays open, so a later admission or redispatch can honour current labels
   * and provider health. A claimed run is a live provider conversation and is
   * refused, as is a run that is no longer the anchor's active attempt (the
   * caller's `runId` fences a newer attempt from a stale cancel).
   */
  async cancelUnclaimedAttempt(input: {
    taskId: TaskId;
    runId: string;
    note?: string;
    intervention?: OperationalIntervention;
    /** Caller authority over the exact run read in the transaction (its
     * pipeline, job parameters); false refuses `pipeline-forbidden`. */
    mayCancel?: (run: Run) => boolean;
  }): Promise<Decision | Refusal> {
    const now = this.clock.now();
    const anchorKey = taskKey(input.taskId);
    return this.transactOnRun(input.runId, (task, run) => {
      if (taskKey(run.task) !== anchorKey) return refused('unknown-run');
      if (task.activeRunId !== run.runId) {
        return refused('run-not-live');
      }
      if (run.queue?.state === 'claimed') {
        return refused('run-already-claimed');
      }
      if (input.mayCancel !== undefined && !input.mayCancel(run)) {
        return refused('pipeline-forbidden');
      }
      return cancelRun({
        now,
        task,
        run,
        ...(input.note === undefined ? {} : { note: input.note }),
        ...(input.intervention === undefined
          ? {}
          : { intervention: input.intervention }),
      });
    });
  }

  /**
   * Cancel a run only while it has not been claimed by an executor and only
   * when it predates the lifecycle event requesting cancellation. The store
   * observes the run in the same transaction as the transition, fencing a
   * concurrent claim and a newer generation from stale close deliveries.
   */
  async cancelUnclaimedBefore(input: {
    runId: string;
    notAfter: string;
    note?: string;
    issue?: TrackerIssue;
  }): Promise<Decision | Refusal> {
    const now = this.clock.now();
    return this.store.transactRun({
      runId: input.runId,
      decide: ({ task, run }) => {
        if (task === undefined || run === undefined) {
          return refused('unknown-run');
        }
        if (
          input.issue !== undefined &&
          (task.task.issue?.state !== 'closed' ||
            task.task.issue.updatedAt !== input.issue.updatedAt ||
            issueSourceKey(task.task.issue.reference) !==
              issueSourceKey(input.issue.reference))
        )
          return refused('stale-issue-source');
        if (run.queue?.state === 'claimed') {
          return refused('run-already-claimed');
        }
        if (Date.parse(run.createdAt) > Date.parse(input.notAfter)) {
          return refused('run-newer-than-cutoff');
        }
        return cancelRun({
          now,
          task: task.task,
          run,
          ...(input.note === undefined ? {} : { note: input.note }),
        });
      },
    });
  }

  /** Accepts an event for a native Work a dispatched run subscribed it to
   * (#3570); see `queueEventResume`. */
  async queueEventResume(
    taskId: WorkAnchor,
    event: { deliveryId: string; notice: string },
  ): Promise<Decision | Refusal> {
    return this.transact(taskId, (task, activeRun) =>
      queueEventResume({
        now: this.clock.now(),
        task: task?.task,
        activeRun,
        event,
      }),
    );
  }

  /** Starts the run that resumes a Work for the events waiting on it; see
   * `admitEventResume`. The request history records it under the `event`
   * source, so admitting the same events twice returns the first run. */
  async admitEventResume(input: {
    taskId: WorkAnchor;
    requestId: string;
    pipeline: string;
    priority?: QueuePriority;
    params?: Record<string, string>;
    sessionDecision?: Run['sessionDecision'];
    continuation?: RequestInput['continuation'];
  }): Promise<Decision | Refusal> {
    const now = this.clock.now();
    return this.store.transactRequest({
      taskId: input.taskId,
      requestId: input.requestId,
      requestSource: 'event',
      decide: ({ task, activeRun, previousRun, requestId }) => {
        const params = { ...input.params };
        const sessionDecision = applyIssueContinuation(
          params,
          input.continuation,
          task?.task,
          input.pipeline,
        );
        return admitEventResume({
          sessionDecision: sessionDecision ?? input.sessionDecision,
          now,
          task: task?.task,
          activeRun,
          previousRun,
          requestId,
          pipeline: input.pipeline,
          ...(input.priority === undefined ? {} : { priority: input.priority }),
          params,
        });
      },
    });
  }

  async close(
    taskId: TaskId,
    expectedWorkRunId?: string,
  ): Promise<Decision | Refusal> {
    return this.transact(taskId, async (task, activeRun) =>
      expectedWorkRunId !== undefined &&
      (!task ||
        task.task.closedAt !== undefined ||
        activeRun ||
        expectedWorkRunId !== taskKey(taskId) + '/r' + task.task.runCount)
        ? refused('stale-lease')
        : closeTask({ now: this.clock.now(), task: task?.task, activeRun }),
    );
  }

  async invalidateSource(
    runId: string,
    observedAt: Record<string, string>,
  ): Promise<Decision | Refusal> {
    return this.transactOnRun(runId, (task, run) =>
      invalidateSourceRevision({
        now: this.clock.now(),
        task,
        run,
        observedAt,
      }),
    );
  }

  async updateWork(
    taskId: TaskId,
    work: WorkPayload,
    expectedRevision?: number,
  ): Promise<Decision | Refusal> {
    return this.transact(taskId, (task, activeRun) => {
      // The caller validated and merged the payload at this revision.
      if (
        task &&
        expectedRevision !== undefined &&
        task.revision !== expectedRevision
      )
        return refused('work-spec-mismatch');
      return updateTaskWork({
        now: this.clock.now(),
        task: task?.task,
        activeRun,
        work,
      });
    });
  }

  /** Refresh source facts without changing any admitted execution intent. */
  async refreshIssue(
    taskId: TaskId,
    input: TrackerIssue,
  ): Promise<Decision | Refusal> {
    const issue = trackerIssueSchema.parse(input);
    return this.transact(taskId, (current) => {
      if (current === undefined) return refused('unknown-task');
      const previous = current.task.issue;
      if (
        previous !== undefined &&
        issueSourceKey(previous.reference) !== issueSourceKey(issue.reference)
      )
        throw new Error('Issue source identity cannot change');
      if (
        previous !== undefined &&
        Date.parse(previous.updatedAt) >= Date.parse(issue.updatedAt)
      )
        return { task: current.task, outbox: [] };
      return {
        task: { ...current.task, issue, updatedAt: this.clock.now() },
        outbox: [],
      };
    });
  }

  /**
   * Settle every live run whose lease has expired, then -- for each one
   * whose task is still within its auto-retry budget -- immediately request
   * a fresh run for the same task, copying the lost run's pipeline and
   * params verbatim. A task whose runs go lost more than `MAX_AUTO_RETRIES`
   * times in a row exhausts its budget and is left parked rather than
   * retried forever.
   *
   * The retry request uses a deterministic requestId (`retry:<lostRunId>`) in
   * its own internal history namespace,
   * so re-issuing it -- a re-sweep landing on the same run, or a caller
   * retrying after a crash -- maps to the run already created instead of
   * starting a second one; this is the same duplicate-request idempotency
   * `request()` already gives every caller, not a new mechanism.
   *
   * Loss settlement and retry creation are one store transaction. A crash
   * commits both or neither; repeated and concurrent sweeps therefore cannot
   * lose the retry or mint a duplicate.
   */
  async sweepExpired(): Promise<SweepResult> {
    const now = this.clock.now();
    const lost: Run[] = [];
    const retried: { lostRunId: string; newRunId: string }[] = [];
    for (const run of await this.store.listExpiredRuns(now)) {
      const outcome = await this.transactOnRun(run.runId, (task, current) =>
        expireLeaseAndRetry({ now: this.clock.now(), task, run: current }),
      );
      if (isRefusal(outcome)) continue;
      const settled = decidedRun(outcome);
      lost.push(settled);
      const retry = outcome.additionalRuns?.[0];
      if (retry !== undefined) {
        retried.push({ lostRunId: settled.runId, newRunId: retry.runId });
      }
    }
    return { lost, retried };
  }

  /**
   * The QueueExecutor reports that a claimed run's worker terminated. A run
   * still live at that point never reported its outcome, so it is settled
   * `lost` now -- with the same bounded auto-retry `sweepExpired` applies --
   * instead of holding its task until the two-hour lease runs out. A run
   * that already settled (the usual case: the worker reported, then exited)
   * is refused and left untouched, so reporting every exit is safe.
   */
  async executorExited(
    runId: string,
    claimant: ExitClaimant,
  ): Promise<Decision | Refusal> {
    return this.transactOnRun(runId, (task, run) =>
      executorExitedAndRetry({
        now: this.clock.now(),
        task,
        run,
        claimant,
      }),
    );
  }

  async #once<T extends Decision>(
    taskId: TaskId,
    decide: Decide<T>,
  ): Promise<T | Refusal> {
    const task = await this.store.readTask(taskId);
    const activeRun = await this.store.readActiveRun(taskId);
    const outcome = await decide(task, activeRun);
    if (isRefusal(outcome)) return outcome;
    await this.store.apply({
      decision: outcome,
      expectedRevision: task?.revision,
    });
    return outcome;
  }

  private async transact<T extends Decision = Decision>(
    taskId: TaskId,
    decide: Decide<T>,
  ): Promise<T | Refusal> {
    try {
      return await this.#once(taskId, decide);
    } catch (error) {
      if (!(error instanceof StoreConflict)) throw error;
      // Lost the race; the winner may have changed the answer. Re-decide
      // exactly once against fresh state — a second loss is surfaced.
      return this.#once(taskId, decide);
    }
  }

  private async transactOnRun(
    runId: string,
    decide: (
      task: VersionedTask['task'],
      run: Run,
      queueEligibility?: RunTransactionState['queueEligibility'],
    ) => Decision | Refusal,
    credentialCleanupId: string = crypto.randomUUID(),
    queueEligibilityOptions?: Pick<
      Parameters<OrchestratorStore['transactRun']>[0],
      'queueEligibilityPipelines' | 'shouldReadQueueEligibility'
    >,
  ): Promise<Decision | Refusal> {
    // Queue release/reclaim changes Run without advancing Task revision.
    // Decide against both documents inside the existing store transaction,
    // so a stale expiry/renewal/report cannot overwrite a fresh claim.
    return this.store.transactRun({
      runId,
      ...queueEligibilityOptions,
      decide: ({ task, run, queueEligibility }) => {
        if (task === undefined || run === undefined) {
          return { refused: true, reason: 'unknown-run' };
        }
        const outcome = decide(task.task, run, queueEligibility);
        if (
          isRefusal(outcome) ||
          !isLive(run.state) ||
          outcome.run === undefined ||
          isLive(outcome.run.state) ||
          !usesCodexCredentials(run) ||
          run.queue?.state !== 'claimed' ||
          run.queue.tokenHash === undefined ||
          outcome.run.credentialOperation !== undefined
        )
          return outcome;
        // Every accepted claimed-Codex terminal transition must retain exact
        // server cleanup authority before physical release. Keep the original
        // terminal Run, deterministic retry and outbox in this one Decision.
        // The ID is stable outside a retryable callback; the decided timestamp
        // follows the owning callback clock, never an earlier pre-read clock.
        const cleanup = reserveCredentialOperation({
          now: outcome.run.updatedAt,
          task: outcome.task,
          run: outcome.run,
          claimFingerprint: run.queue.tokenHash,
          id: credentialCleanupId,
          kind: 'cleanup',
        });
        if (isRefusal(cleanup)) return cleanup;
        return { ...outcome, run: cleanup.run };
      },
    });
  }
}
