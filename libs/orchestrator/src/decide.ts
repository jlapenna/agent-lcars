import {
  issueSourceKey,
  type TrackerIssue,
} from '@agent-lcars/dispatch-contracts';

import { prepareIssueSnapshot } from './issue-snapshot';
import {
  EVENT_RESUME_MEMORY,
  type EventResumeState,
  MAX_EVENT_RESUMES,
  MAX_PENDING_EVENT_RESUMES,
  RECIPE_EXIT_PENDING_CREDENTIAL_CLEANUP,
  usesCodexCredentials,
} from './model';
import {
  type DeliveryBinding,
  deliveryWaiting,
  isClaimant,
  isLive,
  isWorkAnchor,
  type OperationalIntervention,
  type OutboxEntry,
  type ProviderFallback,
  type ProviderFallbackRequest,
  queueOrderAt,
  type QueuePriority,
  queuePrioritySchema,
  recoveryDeadlineElapsed,
  requestHistoryKey,
  type RequestSource,
  type Run,
  type RunDrive,
  runParamsSchema,
  runRecoveryDeadline,
  runRequestHistoryKey,
  type RunResult,
  startDeadlineElapsed,
  type Task,
  type TaskId,
  taskKey,
  type WaitingReply,
  type WorkAnchor,
  type WorkPayload,
  type WorkRevision,
} from './model';

/**
 * Pure decision logic. Given current state and one input, produce the next
 * state and any effects — no I/O, no clock reads, no randomness. Storage
 * applies a decision atomically or not at all.
 *
 * Every function here either returns a `Decision` or a `Refusal`. A refusal
 * is a normal outcome, not an error: "this task is already being worked" is
 * the orchestrator doing its one job.
 */

export interface Decision {
  readonly task: Task;
  /** Absent only for decisions that touch the task alone (`closeTask`). */
  readonly run?: Run;
  /** Additional runs committed in the same transaction. Lease expiry uses
   * this for its successor so a crash cannot separate loss settlement from
   * retry creation. */
  readonly additionalRuns?: readonly Run[];
  /** Payload for the one new snapshot this decision can admit. */
  readonly newIssueSnapshot?: ReturnType<typeof prepareIssueSnapshot>;
  readonly outbox: readonly OutboxEntry[];
}

export interface Refusal {
  readonly refused: true;
  readonly reason:
    | 'task-busy' // a live run holds the lock
    | 'duplicate-request' // same requestId as an existing run: return it
    | 'unknown-run'
    | 'run-already-claimed' // guarded cancellation cannot stop active work
    | 'run-newer-than-cutoff' // stale lifecycle event cannot stop newer work
    | 'run-not-live' // report/cancel/renew against a settled run
    | 'pipeline-forbidden' // current authority does not grant the effective provider
    | 'stale-provider-request' // out-of-order or equal-clock label intent
    | 'stale-lease' // renew/report from a run that already lost the lock
    | 'task-closed' // closeTask set closedAt; no further runs
    | 'missing-work' // strict Task documents always carry the Work payload
    | 'params-too-large' // run params exceed the byte budget a run document and the runner hold
    | 'work-spec-mismatch' // caller's immutable Work validation rejected it
    | 'unknown-task' // close on a task that was never created
    | 'stale-issue-source'
    | 'not-native' // closeTask on a GitHub anchor: closedAt is native-only
    | 'credential-operation-pending' // external CAS must be resolved before replacement
    | 'not-claimant' // exit report from a principal/runner that did not claim the run
    | 'event-resume-limit' // MAX_EVENT_RESUMES resumes in a row without a human reply
    | 'event-resume-full' // MAX_PENDING_EVENT_RESUMES already wait; transient
    | 'work-canceled' // an operator canceled the item; no event reopens it
    | 'no-pending-event'; // event-resume admission found nothing waiting
  /** For `duplicate-request`, the run the request already maps to. */
  readonly existingRun?: Run;
}

export function refused(reason: Refusal['reason'], existingRun?: Run): Refusal {
  return existingRun === undefined
    ? { refused: true, reason }
    : { refused: true, reason, existingRun };
}

export function isRefusal(value: Decision | Refusal): value is Refusal {
  return 'refused' in value;
}

/** For decisions that always carry a run; throws if the invariant breaks. */
export function decidedRun(decision: Decision): Run {
  if (decision.run === undefined) {
    throw new Error('decision unexpectedly carries no run');
  }
  return decision.run;
}

/** Fifteen-minute observer/bootstrap budget. Negotiated placement observations
 * renew only while waiting; placement starts the finite worker bootstrap clock.
 * Legacy claims include scheduling in this budget. Maintenance runs every five
 * minutes, so an unobserved/unstarted claim normally settles within twenty. */
export const RUN_START_TIMEOUT_MS = 15 * 60_000;

export function runStartDeadlineAt(now: string): string {
  return new Date(Date.parse(now) + RUN_START_TIMEOUT_MS).toISOString();
}

/** Total placement wait a negotiated claim may renew through, measured from
 * the claim. Beyond it the start deadline stops moving, the sweep records a
 * startup loss (not a provider attempt), and the executor retires the Job that
 * never placed, so one unplaceable Job cannot hold admission indefinitely. */
export const RUN_PLACEMENT_WAIT_MAX_MS = 60 * 60_000;

/** Consecutive capacity waits a lineage may requeue through in place
 * (about six hours at the one-hour placement bound). Past it the loss is
 * charged like any other, so an unplaceable run eventually parks visibly
 * instead of holding the head of the queue forever. */
export const MAX_PLACEMENT_WAITS = 6;

/** Loss-event note for a claim whose Job never placed (lostBeforePlacement). */
export const PLACEMENT_WAIT_EXCEEDED_NOTE =
  'placement observation deadline exceeded';

/** Loss-event note once MAX_PLACEMENT_WAITS is spent: still a Job that never
 * placed, now charged like any loss. */
export const PLACEMENT_WAIT_BUDGET_EXHAUSTED_NOTE =
  'placement wait budget exhausted';

function placementStartDeadlineAt(now: string, claimedAt?: string): string {
  const renewed = Date.parse(runStartDeadlineAt(now));
  const bound =
    claimedAt === undefined
      ? renewed
      : Date.parse(claimedAt) + RUN_PLACEMENT_WAIT_MAX_MS;
  return new Date(Math.min(renewed, bound)).toISOString();
}

export const RUN_LEASE_MS = 2 * 60 * 60 * 1_000;

/** Claimant name for a model call Console makes in its own process. */
export const MODEL_CALL_CLAIMANT = 'console-model-call';
/** Longest a Console model call may run. */
export const MODEL_CALL_MAX_MS = 120_000;
/** The call cap plus time to settle, so a claimant that dies mid-call does
 * not hold a claim slot for the ordinary lease. */
export const MODEL_CALL_LEASE_MS = MODEL_CALL_MAX_MS + 60_000;

function runLeaseExpiresAt(now: string, claimedBy?: string): string {
  const leaseMs =
    claimedBy === MODEL_CALL_CLAIMANT ? MODEL_CALL_LEASE_MS : RUN_LEASE_MS;
  return new Date(Date.parse(now) + leaseMs).toISOString();
}

/** Pure queued-to-claimed transition shared by the transactional stores and
 * receipt-backed capacity admission. Callers retain selection and persistence. */
export function claimQueuedRun(
  run: Run,
  input: {
    now: string;
    claimedBy: string;
    claimedBySubject: string;
    tokenHash: string;
    placementAware?: boolean;
  },
): Run {
  return {
    ...run,
    leaseExpiresAt: runLeaseExpiresAt(input.now, input.claimedBy),
    updatedAt: input.now,
    queue: {
      state: 'claimed',
      claimedAt: input.now,
      startDeadlineAt: runStartDeadlineAt(input.now),
      ...(input.placementAware === true
        ? {
            startupPlacement: {
              state: 'waiting' as const,
              observedAt: input.now,
            },
          }
        : {}),
      claimedBy: input.claimedBy,
      claimedBySubject: input.claimedBySubject,
      tokenHash: input.tokenHash,
    },
  };
}

/** A task whose runs go `lost` this many times in a row stops auto-retrying
 *  and parks instead -- see `expireLease` (which bumps the counter) and
 *  `Orchestrator.sweepExpired` (which reads it to decide whether to
 *  retry). A task's total attempts before parking is `MAX_AUTO_RETRIES + 1`
 *  (the original request plus this many retries). */
export const MAX_AUTO_RETRIES = 2;

/** Failed-run summaries that `advanceSourceRevision` never replays. A runtime
 *  reports `setup-failed` only when its pinned input fails a check the image
 *  decides by itself (docs/repository-agents.md, Admission and delivery), so
 *  an unchanged replay fails the same way. Fleet-wide: any runtime that
 *  reports one is settled once. */
export const TERMINAL_FAILURE_SUMMARIES: ReadonlySet<string> = new Set([
  'setup-failed',
]);

/** Whether a failed attempt is a claw round that stopped because its model
 *  backend did not answer (`provider-capacity`). It is not replayed: a
 *  replay would meet the same outage, and the capacity hold the stop opened
 *  already gates the lane until a later round finds the backend answering. */
export function isClawCapacityStop(run: {
  pipeline: string;
  result?: { summary?: string } | undefined;
}): boolean {
  return (
    run.pipeline.startsWith('claw-') &&
    run.result?.summary === 'provider-capacity'
  );
}

/** Prefix of the `event-resume` outbox entries: `<prefix><runId>` when a run
 * settles with events waiting, `<prefix><taskKey>/e<seq>` when an event
 * arrives for an idle Work. */
export const EVENT_RESUME_OUTBOX_PREFIX = 'event-resume/';
/** `<prefix><runId>`: that run settled with replies waiting. */
export const REPLY_RESUME_OUTBOX_PREFIX = 'reply-resume/';

const EMPTY_EVENT_RESUMES: EventResumeState = {
  received: 0,
  admitted: 0,
  pending: [],
  recent: [],
};

/** Pipelines whose attempts may already have performed external effects.
 *  Their lost and failed attempts settle terminally: no automatic rerun of
 *  potentially effectful work; new work needs explicit admission. Repository
 *  recipes (`goose`) are the only member today. A claw agent with effect
 *  authority opts in here; read-only agents such as `claw-investigator`
 *  retry under the normal finite policy. */
const EFFECTFUL_PIPELINES: ReadonlySet<string> = new Set(['goose']);

export function isEffectfulPipeline(pipeline: string): boolean {
  return EFFECTFUL_PIPELINES.has(pipeline);
}

/** Whether a run may already have performed external effects: its pipeline
 *  is effectful, or the source revision it executes was admitted with
 *  `retry: terminal` (a repository-owned agent whose manifest declares
 *  effect authority, docs/repository-agents.md). The policy travels with the
 *  pinned revision, so a coalesced successor always runs under its own
 *  round's policy, never its predecessor's. Such runs settle lost and failed
 *  attempts terminally. */
export function isEffectfulRun(run: {
  pipeline: string;
  sourceRevision?: { input: Readonly<Record<string, unknown>> } | undefined;
}): boolean {
  return (
    isEffectfulPipeline(run.pipeline) ||
    run.sourceRevision?.input['retry'] === 'terminal'
  );
}

/** Charged lost-run auto-retries permitted for a run. Terminal-retry claw
 *  revisions never replay; repository jobs honor their manifest `maxAttempts`
 *  (`1` = terminal on loss, `2` = one retry); unparameterized effectful runs
 *  stay at zero and ordinary runs use `MAX_AUTO_RETRIES`. */
export function maxAutoRetries(run: {
  pipeline: string;
  params?: Readonly<Record<string, string>> | undefined;
  sourceRevision?: { input: Readonly<Record<string, unknown>> } | undefined;
}): number {
  if (run.sourceRevision?.input['retry'] === 'terminal') return 0;
  const raw = run.params?.['maxAttempts'];
  if (raw !== undefined) {
    const parsed = Number(raw);
    if (
      Number.isInteger(parsed) &&
      parsed >= 1 &&
      parsed <= MAX_AUTO_RETRIES + 1
    ) {
      return parsed - 1;
    }
  }
  return isEffectfulRun(run) ? 0 : MAX_AUTO_RETRIES;
}

export interface RequestRunInput {
  now: string;
  task: Task | undefined;
  taskId: TaskId;
  activeRun: Run | undefined;
  requestId: string;
  requestSource?: RequestSource;
  pipeline: string;
  priority?: QueuePriority;
  params?: Record<string, string>;
  sessionDecision?: Run['sessionDecision'];
  operatorReviewRequest?: Run['operatorReviewRequest'];
  intervention?: OperationalIntervention;
  work?: WorkPayload;
  issue?: TrackerIssue;
  issueSnapshot?: Run['issueSnapshot'];
  providerFallback?: ProviderFallbackRequest | ProviderFallback;
  sourceRevision?: WorkRevision;
  revisionAttempt?: number;
  /** Server-only: a reroute of a never-claimed run keeps its place in line. */
  queuedSince?: string;
  /** Earliest start; the run queues from it. */
  startAt?: string;
}

/**
 * A request to work a task.
 *
 * - No live run → start one, take the lock, enqueue its dispatch.
 * - Same request source/id as the task's live run → that run, idempotently.
 * - Any other live run → refused: the lock is held.
 */
export function requestRun(input: RequestRunInput): Decision | Refusal {
  const { now, taskId, activeRun, requestId } = input;
  if (activeRun !== undefined && isLive(activeRun.state)) {
    if (
      runRequestHistoryKey(activeRun) ===
      requestHistoryKey(input.requestSource ?? 'caller', requestId)
    ) {
      return refused('duplicate-request', activeRun);
    }
    return refused('task-busy', activeRun);
  }
  if (input.task?.closedAt !== undefined) {
    return refused('task-closed');
  }
  // This id already belongs to a reply that waits for its own run. Only that
  // reply may start it.
  const waiting =
    (input.requestSource ?? 'caller') === 'caller'
      ? input.task?.waitingReplies?.find(
          (reply) => reply.requestId === requestId,
        )
      : undefined;
  if (
    waiting !== undefined &&
    Object.entries(waiting.params).some(
      ([key, value]) => input.params?.[key] !== value,
    )
  )
    return refused('duplicate-request');
  if (
    input.task !== undefined &&
    deliveryWaiting(input.task) &&
    !(
      input.params?.mode === 'reply' &&
      input.params.replyPrincipal !== undefined
    ) &&
    !(
      input.requestSource !== undefined &&
      input.requestSource !== 'caller' &&
      input.params?.deliveryPredecessor === input.task.delivery?.runId
    )
  )
    return refused('task-busy');
  const work = input.task?.work ?? input.work;
  if (work === undefined) return refused('missing-work');
  // The store persists a decided run without re-validating it; a run whose
  // params later fail `runSchema` would be unreadable. Refuse it here, for
  // every admission path, instead.
  if (
    input.params !== undefined &&
    !runParamsSchema.safeParse(input.params).success
  )
    return refused('params-too-large');
  const previousIssue = input.task?.issue;
  if (
    previousIssue &&
    input.issue &&
    issueSourceKey(previousIssue.reference) !==
      issueSourceKey(input.issue.reference)
  )
    throw new Error('Issue source identity cannot change');
  const issue =
    input.issue &&
    (!previousIssue ||
      Date.parse(input.issue.updatedAt) > Date.parse(previousIssue.updatedAt))
      ? input.issue
      : previousIssue;
  const baseTask: Task = {
    task: taskId,
    runCount: input.task?.runCount ?? 0,
    // Carried over, not reset: only a `finished`/`canceled` report resets
    // the auto-retry streak (see `resetLossBudgets`). A request -- manual
    // or the auto-retry itself -- must not accidentally clear the budget
    // `expireLease` just spent computing.
    consecutiveLost: input.task?.consecutiveLost ?? 0,
    // Delivery correction/recovery retains logical ownership until a fresh
    // authenticated ready handoff replaces the binding.
    ...(input.task?.delivery === undefined
      ? {}
      : { delivery: input.task.delivery }),
    ...(input.task?.draftRelease === undefined
      ? {}
      : { draftRelease: input.task.draftRelease }),
    // Written once: only the request that creates the task may set `work`.
    work,
    ...(issue === undefined ? {} : { issue }),
    ...(input.sourceRevision === undefined
      ? {}
      : {
          desiredRevision: input.sourceRevision,
          ...(input.sourceRevision.observedAt === undefined
            ? {}
            : { sourceObservedAt: input.sourceRevision.observedAt }),
        }),
    ...(input.task?.providerRouting === undefined
      ? {}
      : { providerRouting: input.task.providerRouting }),
    // Waiting events survive every admission. A human reply is the turn that
    // restarts the event-resume budget, as it restarts remediation rounds;
    // any caller request (reply or redispatch) reopens a canceled item to
    // events.
    ...(input.task?.eventResumes === undefined
      ? {}
      : {
          eventResumes: reopenedEventResumes(
            input.task.eventResumes,
            input.params?.mode === 'reply' &&
              input.params.replyPrincipal !== undefined,
            (input.requestSource ?? 'caller') === 'caller',
          ),
        }),
    // The run a waiting reply starts takes that reply; the others may steer it.
    ...waitingReplies(
      input.task?.waitingReplies?.filter(
        (reply) =>
          (input.requestSource ?? 'caller') !== 'caller' ||
          reply.requestId !== requestId,
      ),
    ),
    updatedAt: now,
  };
  return mintRun({
    now,
    taskId,
    task: baseTask,
    issue: Object.hasOwn(input, 'issue') ? input.issue : issue,
    issueSnapshot: input.issueSnapshot,
    requestId,
    requestSource: input.requestSource,
    pipeline: input.pipeline,
    priority: input.priority,
    params: input.params,
    sessionDecision: input.sessionDecision,
    operatorReviewRequest: input.operatorReviewRequest,
    intervention: input.intervention,
    providerFallback: input.providerFallback,
    sourceRevision: input.sourceRevision,
    revisionAttempt: input.revisionAttempt,
    ...(input.queuedSince === undefined
      ? {}
      : { queuedSince: input.queuedSince }),
    ...(input.startAt === undefined
      ? {}
      : { startAt: input.startAt, queuedSince: input.startAt }),
  });
}

/** Coalesce source updates under the existing task mutex. An unclaimed
 * attempt can be superseded; an executing claim retains ownership until it
 * settles. Admission receipts in the store preserve even skipped revisions. */
export function requestRevisionRun(
  input: RequestRunInput & { sourceRevision: WorkRevision },
): Decision | Refusal {
  const { task, activeRun, sourceRevision, now } = input;
  if (task?.closedAt !== undefined) return refused('task-closed');
  if (task !== undefined && sourceRevision.observedAt !== undefined) {
    const older = Object.entries(task.sourceObservedAt ?? {}).some(
      ([source, observedAt]) =>
        (sourceRevision.observedAt?.[source] ?? '') < observedAt,
    );
    if (older) return { task, outbox: [] };
    if (
      JSON.stringify(task.desiredRevision?.input) ===
      JSON.stringify(sourceRevision.input)
    ) {
      if (
        JSON.stringify(task.sourceObservedAt) ===
        JSON.stringify(sourceRevision.observedAt)
      )
        return refused('duplicate-request');
      return {
        task: { ...task, sourceObservedAt: sourceRevision.observedAt },
        outbox: [],
      };
    }
    if (
      task.sourceObservedAt !== undefined &&
      !Object.entries(sourceRevision.observedAt).some(
        ([source, observedAt]) =>
          observedAt > (task.sourceObservedAt?.[source] ?? ''),
      )
    )
      return { task, outbox: [] };
  }
  if (
    task !== undefined &&
    activeRun !== undefined &&
    isLive(activeRun.state)
  ) {
    const desiredTask = {
      ...task,
      desiredRevision: sourceRevision,
      ...(sourceRevision.observedAt === undefined
        ? {}
        : { sourceObservedAt: sourceRevision.observedAt }),
      updatedAt: now,
    };
    if (activeRun.queue?.state === 'claimed')
      return { task: desiredTask, outbox: [] };
    const canceled = cancelRun({
      now,
      task: desiredTask,
      run: activeRun,
      note: 'Superseded by a newer source revision',
    });
    if (isRefusal(canceled)) return canceled;
    const next = requestRun({
      ...input,
      task: canceled.task,
      activeRun: undefined,
    });
    if (isRefusal(next)) return next;
    return {
      ...next,
      additionalRuns: [decidedRun(canceled)],
      outbox: [...canceled.outbox, ...next.outbox],
    };
  }
  return requestRun(input);
}

/** Ordered source ineligibility fences effects without abandoning a running
 * worker's claim or permanently closing the source's Work item. */
export function invalidateSourceRevision(input: {
  now: string;
  task: Task;
  run: Run;
  observedAt: Record<string, string>;
}): Decision | Refusal {
  const { now, task, run, observedAt } = input;
  if (run.runId !== `${taskKey(task.task)}/r${task.runCount}`)
    return refused('stale-lease');
  if (run.sourceRevision === undefined) return refused('work-spec-mismatch');
  if (
    Object.entries(task.sourceObservedAt ?? {}).some(
      ([source, at]) => (observedAt[source] ?? '') < at,
    ) ||
    !Object.entries(observedAt).some(
      ([source, at]) => at > (task.sourceObservedAt?.[source] ?? ''),
    )
  )
    return { task, outbox: [] };
  const { desiredRevision: _desired, ...rest } = task;
  const invalidated = { ...rest, sourceObservedAt: observedAt, updatedAt: now };
  // A claimed worker retains its logical/physical ownership until settlement.
  // Clearing desiredRevision already prevents it from publishing or retrying.
  if (isLive(run.state) && run.queue?.state !== 'claimed')
    return cancelRun({
      now,
      task: invalidated,
      run,
      note: 'Source is no longer eligible',
    });
  return {
    task: invalidated,
    ...(run.triagePublication?.state === 'pending'
      ? {
          run: {
            ...run,
            triagePublication: {
              ...run.triagePublication,
              state: 'superseded' as const,
            },
            updatedAt: now,
          },
        }
      : {}),
    outbox: [],
  };
}

/** Settlement and successor admission share a transaction. */
function advanceSourceRevision(decision: Decision, now: string): Decision {
  const run = decidedRun(decision);
  const desired = decision.task.desiredRevision;
  if (
    run.sourceRevision === undefined ||
    desired === undefined ||
    decision.task.closedAt !== undefined
  )
    return decision;
  const superseded = run.sourceRevision.key !== desired.key;
  const retry =
    !superseded &&
    run.state === 'finished' &&
    run.result?.ok === false &&
    !TERMINAL_FAILURE_SUMMARIES.has(run.result.summary ?? '') &&
    !isClawCapacityStop(run) &&
    !isEffectfulRun(run) &&
    (run.revisionAttempt ?? 1) <= maxAutoRetries(run);
  if (!superseded && !retry) return decision;
  const next = mintRun({
    now,
    taskId: run.task,
    task: resetLossBudgets(decision.task),
    issue: superseded ? decision.task.issue : undefined,
    issueSnapshot: superseded ? undefined : run.issueSnapshot,
    requestId: superseded ? desired.key : `retry:${run.runId}`,
    requestSource: superseded ? 'caller' : 'auto-retry',
    pipeline: run.pipeline,
    priority: run.priority,
    params: run.params,
    sourceRevision: desired,
    revisionAttempt: superseded ? 1 : (run.revisionAttempt ?? 1) + 1,
  });
  return {
    ...decision,
    task: next.task,
    additionalRuns: [decidedRun(next)],
    ...(next.newIssueSnapshot === undefined
      ? {}
      : { newIssueSnapshot: next.newIssueSnapshot }),
    outbox: [...decision.outbox, ...next.outbox],
  };
}

/** Starts a fresh run for a task that has no live run and takes the lock. */
function mintRun(input: {
  now: string;
  taskId: TaskId;
  task: Task;
  issue?: TrackerIssue;
  issueSnapshot?: Run['issueSnapshot'];
  requestId: string;
  requestSource?: RequestSource;
  pipeline: string;
  priority?: QueuePriority;
  params?: Record<string, string>;
  sessionDecision?: Run['sessionDecision'];
  operatorReviewRequest?: Run['operatorReviewRequest'];
  intervention?: OperationalIntervention;
  providerFallback?: ProviderFallbackRequest | ProviderFallback;
  sourceRevision?: WorkRevision;
  revisionAttempt?: number;
  /** A capacity-wait requeue (lostBeforePlacement) and a reroute of a
   * never-claimed run pass queuedSince; only the requeue passes
   * placementWaits. */
  queuedSince?: string;
  startAt?: string;
  placementWaits?: number;
}): Decision {
  const { now, taskId, task, requestId, requestSource, pipeline, params } =
    input;
  const runCount = task.runCount + 1;
  const runId = `${taskKey(taskId)}/r${runCount}`;
  const issue = input.issue;
  const newIssueSnapshot =
    input.issueSnapshot === undefined && issue !== undefined
      ? prepareIssueSnapshot(issue)
      : undefined;
  const issueSnapshot = input.issueSnapshot ?? newIssueSnapshot?.reference;
  const run: Run = {
    runId,
    task: taskId,
    state: 'pending',
    pipeline,
    priority: queuePrioritySchema.parse(input.priority ?? 'normal'),
    requestId,
    requestSource: requestSource ?? 'caller',
    ...(issueSnapshot === undefined ? {} : { issueSnapshot }),
    ...(input.sourceRevision === undefined
      ? {}
      : {
          sourceRevision: input.sourceRevision,
          revisionAttempt: input.revisionAttempt ?? 1,
        }),
    ...(params === undefined ? {} : { params }),
    ...(input.sessionDecision && { sessionDecision: input.sessionDecision }),
    ...(input.operatorReviewRequest === undefined
      ? {}
      : { operatorReviewRequest: input.operatorReviewRequest }),
    ...(input.providerFallback === undefined ||
    input.providerFallback.allowedPipelines.length === 0
      ? {}
      : {
          providerFallback: {
            ...input.providerFallback,
            allowedPipelines: [...input.providerFallback.allowedPipelines],
            attemptedPipelines:
              'attemptedPipelines' in input.providerFallback
                ? [...input.providerFallback.attemptedPipelines]
                : [pipeline],
            originalRunId:
              'originalRunId' in input.providerFallback
                ? input.providerFallback.originalRunId
                : runId,
          },
        }),
    // Not before its start time: a run the outbox has not queued yet could
    // otherwise expire and be retried at once.
    leaseExpiresAt: runLeaseExpiresAt(input.startAt ?? now),
    events: [
      {
        at: now,
        to: 'pending',
        by: 'request',
        ...(input.intervention === undefined
          ? {}
          : { intervention: input.intervention }),
      },
    ],
    ...(input.queuedSince === undefined
      ? {}
      : { queuedSince: input.queuedSince }),
    ...(input.startAt === undefined ? {} : { startAt: input.startAt }),
    ...(input.placementWaits === undefined
      ? {}
      : { placementWaits: input.placementWaits }),
    createdAt: now,
    updatedAt: now,
  };
  return {
    task: { ...task, activeRunId: runId, runCount, updatedAt: now },
    run,
    ...(newIssueSnapshot === undefined ? {} : { newIssueSnapshot }),
    outbox: [
      {
        entryId: `dispatch/${runId}`,
        kind: 'dispatch-run',
        task: taskId,
        runId,
        state: 'pending',
        attempts: 0,
        createdAt: now,
        updatedAt: now,
      },
    ],
  };
}

/** Dispatch confirmed: the run exists in the outside world. */
export function confirmDispatch(input: {
  now: string;
  task: Task;
  run: Run;
}): Decision | Refusal {
  const { now, task, run } = input;
  if (run.state === 'running') return { task, run, outbox: [] }; // idempotent
  // A `pending` run is always the task's active run: every transition that
  // changes `activeRunId` also leaves `pending`.
  if (run.state !== 'pending') return refused('run-not-live');
  return {
    task: { ...task, updatedAt: now },
    run: {
      ...run,
      state: 'running',
      leaseExpiresAt: runLeaseExpiresAt(now, run.queue?.claimedBy),
      events: [...run.events, { at: now, to: 'running', by: 'dispatch' }],
      updatedAt: now,
    },
    outbox: [],
  };
}

/** Only the authenticated claiming executor can report physical placement.
 * A fresh Pending observation renews the finite observer deadline; once placed,
 * repeated observations cannot extend bootstrap. Neither is a worker heartbeat. */
export function observeStartupPlacement(input: {
  now: string;
  task: Task;
  run: Run;
  claimant: ExitClaimant;
  jobUid: string;
  observedAt: string;
  placed: boolean;
}): Decision | Refusal {
  const { now, task, run, claimant, jobUid, observedAt, placed } = input;
  const queue = run.queue;
  if (
    claimant.claimFingerprint === undefined ||
    !isClaimant(run, claimant.claimFingerprint) ||
    queue?.startupPlacement === undefined ||
    queue.claimedBy !== claimant.runner ||
    queue.claimedBySubject !== claimant.subject ||
    (queue.startupPlacement.jobUid !== undefined &&
      queue.startupPlacement.jobUid !== jobUid)
  )
    return refused('not-claimant');
  if (!isLive(run.state)) return refused('run-not-live');
  if (task.activeRunId !== run.runId || recoveryDeadlineElapsed(run, now))
    return refused('stale-lease');
  // Reject delayed/replayed observations before extending any clock. The
  // executor's clock is not deadline authority: deadlines use server time.
  if (
    Date.parse(observedAt) > Date.parse(now) + 5_000 ||
    Date.parse(now) - Date.parse(observedAt) > 60_000 ||
    Date.parse(observedAt) <= Date.parse(queue.startupPlacement.observedAt)
  )
    return refused('stale-lease');
  if (
    queue.firstHeartbeatAt !== undefined ||
    queue.startupPlacement.state === 'placed'
  )
    return { task, run, outbox: [] };
  return {
    task,
    run: {
      ...run,
      queue: {
        ...queue,
        startupPlacement: {
          state: placed ? 'placed' : 'waiting',
          jobUid,
          observedAt,
        },
        // Placement starts the ordinary bootstrap clock; only waiting is capped.
        startDeadlineAt: placed
          ? runStartDeadlineAt(now)
          : placementStartDeadlineAt(now, queue.claimedAt),
      },
      leaseExpiresAt: runLeaseExpiresAt(now, run.queue?.claimedBy),
      updatedAt: now,
    },
    outbox: [],
  };
}

/** A live run extends its lease by showing up. */
export function renewLease(input: {
  now: string;
  task: Task;
  run: Run;
  /** Existing authenticated queue token hash; omitted only by internal operations. */
  claimFingerprint?: string;
  providerProcessStarted?: boolean;
  firstHeartbeatNote?: string;
  sessionRestore?: 'restored' | 'failed';
  drive?: RunDrive;
}): Decision | Refusal {
  const { now, task, run } = input;
  if (
    input.claimFingerprint !== undefined &&
    !isClaimant(run, input.claimFingerprint)
  )
    return refused('not-claimant');
  if (!isLive(run.state)) return refused('run-not-live');
  if (task.activeRunId !== run.runId) return refused('stale-lease');
  if (startDeadlineElapsed(run, now)) return refused('stale-lease');
  // Token-authenticated callbacks must retain their live deadline through
  // commit as well as the fingerprint; internal server operations keep their
  // existing lease policy.
  if (input.claimFingerprint !== undefined && recoveryDeadlineElapsed(run, now))
    return refused('stale-lease');
  return {
    task,
    run: {
      ...run,
      ...(run.queue?.state === 'claimed'
        ? {
            queue: {
              ...run.queue,
              firstHeartbeatAt: run.queue.firstHeartbeatAt ?? now,
              ...(input.sessionRestore &&
              input.claimFingerprint !== undefined &&
              run.params?.['resumeSessionId'] &&
              run.params['resumeTranscriptGcsUri'] &&
              !run.queue.sessionRestore
                ? {
                    sessionRestore: {
                      status: input.sessionRestore,
                      observedAt: now,
                    },
                  }
                : {}),
              ...(input.providerProcessStarted === true &&
              input.claimFingerprint !== undefined &&
              run.queue.providerProcessStartedAt === undefined
                ? {
                    providerProcessStartedAt: now,
                    ...(input.drive === undefined
                      ? {}
                      : { drive: input.drive }),
                  }
                : {}),
            },
          }
        : {}),
      ...(input.firstHeartbeatNote !== undefined &&
      input.claimFingerprint !== undefined &&
      run.queue?.state === 'claimed' &&
      run.queue.firstHeartbeatAt === undefined
        ? {
            events: [
              ...run.events,
              {
                at: now,
                to: run.state,
                by: 'executor' as const,
                note: input.firstHeartbeatNote,
              },
            ],
          }
        : {}),
      leaseExpiresAt: runLeaseExpiresAt(now, run.queue?.claimedBy),
      updatedAt: now,
    },
    outbox:
      input.providerProcessStarted === true &&
      input.claimFingerprint !== undefined &&
      run.queue?.state === 'claimed' &&
      run.queue.providerProcessStartedAt === undefined &&
      run.issueSnapshot?.reference.tracker === 'linear' &&
      run.sourceRevision === undefined
        ? [
            {
              entryId: `issue-start/${run.runId}`,
              kind: 'publish-issue-start',
              task: run.task,
              runId: run.runId,
              state: 'pending',
              attempts: 0,
              createdAt: now,
              updatedAt: now,
            },
          ]
        : [],
  };
}

/** Executor observations never renew execution leases or count as worker heartbeats.
 * The claim, active lock and recovery deadline are checked at atomic commit. */
export function observePlacement(input: {
  now: string;
  task: Task;
  run: Run;
  claimant: ExitClaimant;
  placement: NonNullable<NonNullable<Run['queue']>['placement']>;
}): Decision | Refusal {
  const { now, task, run, claimant } = input;
  if (
    claimant.claimFingerprint === undefined ||
    !isClaimant(run, claimant.claimFingerprint) ||
    run.queue?.claimedBySubject !== claimant.subject ||
    run.queue.claimedBy !== claimant.runner
  )
    return refused('not-claimant');
  if (!isLive(run.state)) return refused('run-not-live');
  if (task.activeRunId !== run.runId || recoveryDeadlineElapsed(run, now))
    return refused('stale-lease');
  const observed = Date.parse(input.placement.observedAt);
  if (
    !Number.isFinite(observed) ||
    observed > Date.parse(now) ||
    Date.parse(now) - observed > 30_000 ||
    (run.queue.placement !== undefined &&
      observed < Date.parse(run.queue.placement.observedAt))
  )
    return refused('stale-lease');
  return {
    task,
    run: { ...run, queue: { ...run.queue, placement: input.placement } },
    outbox: [],
  };
}

/**
 * The Console refused this claimed review's submission or park because the
 * pull request's head moved past `params.reviewHead`. Records the observed
 * head on the live run so its completion settles as superseded rather than
 * as a failed review. The first observation stands.
 */
export function markReviewSuperseded(input: {
  now: string;
  task: Task;
  run: Run;
  claimFingerprint: string;
  head: string;
}): Decision | Refusal {
  const { now, task, run } = input;
  if (!isClaimant(run, input.claimFingerprint)) return refused('not-claimant');
  if (!isLive(run.state)) return refused('run-not-live');
  if (task.activeRunId !== run.runId) return refused('stale-lease');
  if (
    run.reviewSuperseded !== undefined ||
    run.params?.['mode'] !== 'review' ||
    run.params['reviewHead'] === input.head
  )
    return { task, run, outbox: [] };
  return {
    task,
    run: {
      ...run,
      reviewSuperseded: { head: input.head, observedAt: now },
      updatedAt: now,
    },
    outbox: [],
  };
}

/** Trusted control-plane observation after a live GitHub read agrees with a
 * signed newer-head event. Never infer automatic intent for legacy runs. */
export function observeAutomaticReviewHead(input: {
  now: string;
  task: Task;
  run: Run;
  head: string;
  eventAt: string;
}): Decision | Refusal {
  const { now, task, run, head, eventAt } = input;
  if (!isLive(run.state)) return refused('run-not-live');
  if (task.activeRunId !== run.runId) return refused('stale-lease');
  if (
    isWorkAnchor(run.task) ||
    run.queue?.state !== 'claimed' ||
    run.params?.['mode'] !== 'review' ||
    run.params['reviewIntent'] !== 'automatic-current-head' ||
    run.operatorReviewRequest ||
    run.reviewSuperseded ||
    !/^[0-9a-f]{40}$/u.test(run.params['reviewHead'] ?? '') ||
    !/^[0-9a-f]{40}$/u.test(head) ||
    run.params['reviewHead'] === head ||
    !Number.isFinite(Date.parse(eventAt)) ||
    Date.parse(eventAt) < Date.parse(run.createdAt) ||
    Date.parse(eventAt) > Date.parse(now)
  )
    return { task, run, outbox: [] };
  return {
    task,
    run: {
      ...run,
      reviewSuperseded: { head, observedAt: now },
      updatedAt: now,
    },
    outbox: [],
  };
}

/**
 * The run reports its result. The result is recorded verbatim; the lock is
 * released; reporting onward is an outbox effect. A report from a run that
 * already lost the lock is refused — its successor may be live, and a stale
 * run does not get to overwrite the present.
 */
export function reportResult(input: {
  now: string;
  task: Task;
  run: Run;
  /** Existing authenticated queue token hash; omitted only by internal operations. */
  claimFingerprint?: string;
  result: RunResult;
}): Decision | Refusal {
  const { now, task, run, result } = input;
  if (
    input.claimFingerprint !== undefined &&
    !isClaimant(run, input.claimFingerprint)
  )
    return refused('not-claimant');
  if (run.state === 'finished') return refused('run-not-live', run);
  if (!isLive(run.state)) {
    return refused(
      'run-not-live',
      input.claimFingerprint === undefined ? undefined : run,
    );
  }
  if (task.activeRunId !== run.runId) return refused('stale-lease');
  const pending = run.credentialPendingResult;
  if (
    pending !== undefined &&
    (pending.claimFingerprint !== run.queue?.tokenHash ||
      (['ok', 'summary', 'ref', 'message', 'dependencyWorkId'] as const).some(
        (key) => pending.result[key] !== result[key],
      ) ||
      JSON.stringify(pending.result.relatedRefs) !==
        JSON.stringify(result.relatedRefs))
  )
    return refused('credential-operation-pending');
  const admittedAt = pending?.requestedAt ?? now;
  if (startDeadlineElapsed(run, admittedAt)) return refused('stale-lease');
  // Token-authenticated callbacks must retain their live deadline through
  // commit as well as the fingerprint; internal server operations keep their
  // existing lease policy.
  if (
    input.claimFingerprint !== undefined &&
    recoveryDeadlineElapsed(run, admittedAt)
  )
    return refused('stale-lease');
  if (run.credentialOperation !== undefined) {
    // An operation is reserved only on the exact claimant, so its fingerprint
    // is the claim's token hash; a release refuses while it is outstanding.
    return {
      task,
      run: {
        ...run,
        credentialPendingResult: pending ?? {
          claimFingerprint: run.credentialOperation.claimFingerprint,
          requestedAt: now,
          result,
        },
        updatedAt: now,
      },
      outbox: [],
    };
  }
  const { credentialPendingResult: _pending, ...withoutPending } = run;
  const settled: Run = {
    ...withoutPending,
    state: 'finished',
    ...(run.triagePublication !== undefined &&
    task.desiredRevision?.key !== run.sourceRevision?.key
      ? { triagePublication: { ...run.triagePublication, state: 'superseded' } }
      : {}),
    result:
      run.sourceRevision !== undefined &&
      task.desiredRevision?.key !== run.sourceRevision.key
        ? { ...result, summary: 'superseded' }
        : result,
    events: [...run.events, { at: now, to: 'finished', by: 'report' }],
    updatedAt: now,
  };
  if (isPreProviderRunnerFailure(settled, task)) {
    const retryBudget = maxAutoRetries(settled);
    if (isEffectfulRun(settled) && retryBudget === 0) {
      return settle(
        resetLossBudgets(releaseLock(task, run.runId, now)),
        settled,
        now,
      );
    }
    const consecutiveLost = task.consecutiveLost + 1;
    const charged = settle(
      {
        ...returnAcceptedSteers(releaseLock(task, run.runId, now), run),
        consecutiveLost,
      },
      settled,
      now,
    );
    if (consecutiveLost > retryBudget) return charged;
    const retry = mintRun({
      now,
      taskId: settled.task,
      task: charged.task,
      issueSnapshot: settled.issueSnapshot,
      requestId: `retry:${settled.runId}`,
      requestSource: 'auto-retry',
      pipeline: settled.pipeline,
      priority: settled.priority ?? 'normal',
      ...(settled.placementWaits === undefined
        ? {}
        : { placementWaits: settled.placementWaits }),
      sessionDecision: settled.sessionDecision,
      ...(settled.params === undefined ? {} : { params: settled.params }),
      ...(settled.providerFallback === undefined
        ? {}
        : { providerFallback: settled.providerFallback }),
    });
    return {
      task: retry.task,
      run: settled,
      additionalRuns: [decidedRun(retry)],
      ...(retry.newIssueSnapshot === undefined
        ? {}
        : { newIssueSnapshot: retry.newIssueSnapshot }),
      outbox: [...charged.outbox, ...retry.outbox],
    };
  }
  const decision = settle(
    resetLossBudgets(releaseLock(task, run.runId, now)),
    settled,
    now,
  );
  if (result.ok && run.delivery !== undefined) {
    return {
      ...decision,
      task: { ...decision.task, delivery: run.delivery },
      outbox: [
        ...decision.outbox,
        ...deliveryHandoffOutbox(decision.task, settled, run.delivery, now),
      ],
    };
  }
  return advanceSourceRevision(decision, now);
}

const MISSING_REVIEW_HEAD_PREFIX = 'Could not fetch the review head ';

/** A claimed worker that reported `runner-failed` before spawning its provider
 *  process performed no model or tool work, so it shares the bounded lost-run
 *  retry budget unless its failure requires operator choice or current-head
 *  review recovery (#4675). */
function isPreProviderRunnerFailure(run: Run, task: Task): boolean {
  return (
    task.closedAt === undefined &&
    run.sourceRevision === undefined &&
    run.reviewSuperseded === undefined &&
    run.result?.ok === false &&
    run.result.summary === 'runner-failed' &&
    run.queue?.state === 'claimed' &&
    run.queue.providerProcessStartedAt === undefined &&
    run.queue.sessionRestore?.status !== 'failed' &&
    !(
      run.params?.['mode'] === 'review' &&
      (run.result.message ?? '').startsWith(MISSING_REVIEW_HEAD_PREFIX)
    )
  );
}

/** Returns a still-live claim to the queue when the exact claimant and token
 * hash still own it. A deferral also moves the run's queue position to the
 * time it becomes eligible again, so a retry waits behind runs that queued
 * before then. An attempt whose source revision was superseded while it was
 * claimed is not requeued: it is canceled and the desired revision is admitted
 * in the same transaction, as settlement would. */
export function releaseQueuedClaim(input: {
  now: string;
  task: Task;
  run: Run;
  claimedBy: string;
  tokenHash: string;
  deferredUntil?: string;
}): Decision | Refusal {
  const { now, task, run, deferredUntil } = input;
  if (!isLive(run.state)) return refused('run-not-live');
  if (run.credentialOperation !== undefined)
    return refused('credential-operation-pending');
  if (
    !isClaimant(run, input.tokenHash) ||
    run.queue?.claimedBy !== input.claimedBy
  )
    return refused('not-claimant');
  const requeued: Run = { ...run, queue: { state: 'queued' }, updatedAt: now };
  if (
    run.sourceRevision !== undefined &&
    task.activeRunId === run.runId &&
    task.desiredRevision?.key !== run.sourceRevision.key
  ) {
    const canceled = cancelRun({
      now,
      task,
      run: requeued,
      note: 'Superseded by a newer source revision',
    });
    if (isRefusal(canceled)) return canceled;
    return advanceSourceRevision(canceled, now);
  }
  return {
    task,
    run:
      deferredUntil === undefined
        ? requeued
        : {
            ...requeued,
            queue: { state: 'queued', deferredUntil },
            queuedSince: deferredUntil,
          },
    outbox: [],
  };
}

/** An operator stops a run and releases the lock; reports onward. */
export function cancelRun(input: {
  now: string;
  task: Task;
  run: Run;
  note?: string;
  /** Trusted ingress provenance; absent for automation and historical callers. */
  intervention?: OperationalIntervention;
  /** Server-only native item cancellation, distinct from canceling a run. */
  nativeTask?: WorkAnchor;
}): Decision | Refusal {
  const { now, task, run } = input;
  if (!isLive(run.state)) return refused('run-not-live');
  if (run.credentialOperation !== undefined)
    return refused('credential-operation-pending');
  if (input.nativeTask !== undefined) {
    if (!isWorkAnchor(task.task)) return refused('not-native');
    if (
      task.task.workId !== input.nativeTask.workId ||
      task.activeRunId !== run.runId
    )
      return refused('task-busy');
  }
  const settled: Run = {
    ...run,
    state: 'canceled',
    events: [
      ...run.events,
      {
        at: now,
        to: 'canceled',
        by: 'operator',
        ...(input.intervention === undefined
          ? {}
          : { intervention: input.intervention }),
        ...(input.note === undefined ? {} : { note: input.note }),
      },
    ],
    updatedAt: now,
  };
  // Nothing restarts what an operator stopped, so replies still waiting go too.
  const { waitingReplies: _dropped, ...lockReleased } = resetLossBudgets(
    releaseLock(task, run.runId, now),
  );
  // Canceling the item drops the events waiting on it and refuses later
  // ones, so no event restarts what an operator stopped.
  const released =
    input.nativeTask === undefined
      ? lockReleased
      : {
          ...lockReleased,
          eventResumes: {
            ...(lockReleased.eventResumes ?? EMPTY_EVENT_RESUMES),
            pending: [],
            canceledAt: now,
          },
        };
  const closeDelivery = input.nativeTask !== undefined && deliveryWaiting(task);
  return settle(
    closeDelivery ? { ...released, closedAt: now } : released,
    settled,
    now,
  );
}

/**
 * A live run whose lease has expired is presumed lost. This is the only
 * judgement the orchestrator makes about execution, and its only meaning is
 * that the lock is released so the task is not wedged forever. This
 * function itself never starts a new run *for its own sake* -- a lost run
 * may have half-finished work behind it -- but it does bump the task's
 * `consecutiveLost` streak; `Orchestrator.sweepExpired` reads that back to
 * decide whether to auto-retry (bounded by `MAX_AUTO_RETRIES`) or leave the
 * task parked for a manual request.
 */
export function expireLease(input: {
  now: string;
  task: Task;
  run: Run;
}): Decision | Refusal {
  return expireLeaseLoss(input);
}

/** `expireLease`'s guards, shared with the minting wrapper. */
function expireLeaseLoss(input: {
  now: string;
  task: Task;
  run: Run;
}): LossOutcome {
  const { now, run } = input;
  if (!isLive(run.state)) return refused('run-not-live');
  // QueueExecutor capacity waits are not execution attempts. A queued run
  // may wait past its original request lease without consuming the task's
  // lost-run retry budget; the atomic claim refreshes the execution lease.
  const deadline = runRecoveryDeadline(run);
  if (deadline === undefined || Date.parse(deadline) > Date.parse(now)) {
    return refused('stale-lease'); // not actually expired
  }
  if (input.task.activeRunId !== run.runId) return refused('stale-lease');
  if (input.run.credentialOperation !== undefined)
    return refused('credential-operation-pending');
  return settleLost(input, 'expiry');
}

/** What a loss guard returns: the settlement, or why there is nothing to
 * settle. */
type LossOutcome = Decision | Refusal;

function lossRefused(outcome: LossOutcome): outcome is Refusal {
  return 'refused' in outcome;
}

/** Who is reporting an exit: the authenticated principal's subject and the
 * runner name it claimed with. Both must equal what the claim recorded. */
export interface ExitClaimant {
  readonly subject: string;
  readonly runner: string;
  /** Original Job token hash; legacy reports can only observe terminal runs. */
  readonly claimFingerprint?: string;
}

/**
 * The QueueExecutor observed the claimed run's container or Job terminate
 * while the run was still live: the worker is gone without having reported
 * an outcome (a killed, evicted, out-of-memory, or deadline-exceeded
 * runner -- a runner that fails on its own reports `runner-failed` itself).
 * This is the same judgement lease expiry makes, delivered when the loss
 * happens instead of when the lease runs out.
 *
 * Only the executor that claimed the run may report its original fingerprint:
 * a pipeline grant
 * alone would let any executor kill another's healthy worker by settling
 * its run lost. Ownership is judged first, so even an already-settled run
 * answers its idempotent refusal only to its own claimant. Every claim
 * records its authenticated subject; a document persisted before subjects
 * were recorded has no provable owner and answers `not-claimant` to every
 * reporter, which the executor treats as final exactly like the idempotent
 * answer.
 */
export function executorExited(input: {
  now: string;
  task: Task;
  run: Run;
  claimant: ExitClaimant;
}): Decision | Refusal {
  return executorLoss(input);
}

/** `executorExited`'s guards, kept together so the minting wrapper sees the
 * same judgement without re-running the ownership checks. */
function executorLoss(input: {
  now: string;
  task: Task;
  run: Run;
  claimant: ExitClaimant;
}): LossOutcome {
  const queue = input.run.queue;
  if (
    (queue?.state !== 'claimed' &&
      !(queue?.state === 'retired' && !isLive(input.run.state))) ||
    queue.claimedBySubject !== input.claimant.subject ||
    queue.claimedBy !== input.claimant.runner ||
    (input.claimant.claimFingerprint !== undefined &&
      queue.tokenHash !== input.claimant.claimFingerprint) ||
    (isLive(input.run.state) && input.claimant.claimFingerprint === undefined)
  ) {
    return refused('not-claimant');
  }
  if (!isLive(input.run.state)) return refused('run-not-live');
  if (input.task.activeRunId !== input.run.runId) return refused('stale-lease');
  if (input.run.credentialOperation !== undefined)
    return refused('credential-operation-pending');
  return settleLost(input, 'executor');
}

/** A placement-aware claim whose Job never placed within
 * RUN_PLACEMENT_WAIT_MAX_MS: no node had room. That is capacity contention,
 * not an execution attempt -- no worker started, so nothing can have run --
 * and it must not consume the retry budget or the run's place in line. */
export function lostBeforePlacement(run: Run, now: string): boolean {
  const queue = run.queue;
  return (
    queue?.startupPlacement?.state === 'waiting' &&
    // The executor reported the Job Pending at least once. A claim it never
    // reported on (Job never created, reporting broken) is not capacity.
    queue.startupPlacement.jobUid !== undefined &&
    (run.placementWaits ?? 0) < MAX_PLACEMENT_WAITS &&
    queue.firstHeartbeatAt === undefined &&
    queue.providerProcessStartedAt === undefined &&
    startDeadlineElapsed(run, now)
  );
}

/** For a run whose session is not continued (lost, or replaced by a fresh
 * fallback attempt): the messages it accepted wait on the task again, for the
 * successor or the next resume. */
export function returnAcceptedSteers(task: Task, run: Run): Task {
  if (run.acceptedSteers === undefined) return task;
  const events = run.acceptedSteers.flatMap((steer) =>
    steer.kind === 'event' ? [steer.event] : [],
  );
  const replies = run.acceptedSteers.flatMap((steer) =>
    steer.kind === 'reply' ? [steer.reply] : [],
  );
  return {
    ...task,
    ...(task.eventResumes === undefined
      ? {}
      : {
          eventResumes: {
            ...task.eventResumes,
            pending: [...events, ...task.eventResumes.pending].sort(
              (a, b) => a.seq - b.seq,
            ),
          },
        }),
    // Accepted in order, so these are older than any still waiting.
    ...waitingReplies([...replies, ...(task.waitingReplies ?? [])]),
  };
}

/** The task field for these replies: absent when none wait. */
export function waitingReplies(
  replies: readonly WaitingReply[] | undefined,
): Pick<Task, 'waitingReplies'> {
  return replies?.length ? { waitingReplies: [...replies] } : {};
}

function settleLost(
  input: { now: string; task: Task; run: Run },
  by: 'expiry' | 'executor',
): Decision {
  const { now, task, run } = input;
  const unplaced = by === 'expiry' && lostBeforePlacement(run, now);
  const settled: Run = {
    ...run,
    // The executor reports an exit only after observing its worker's Job
    // terminate (or never created), so that report also retires the claim.
    ...(by === 'executor' &&
    run.queue !== undefined &&
    retiresOnExit(run) &&
    !usesCodexCredentials(run)
      ? { queue: { ...run.queue, state: 'retired' as const } }
      : {}),
    state: 'lost',
    events: [
      ...run.events,
      {
        at: now,
        to: 'lost',
        by,
        ...(by === 'expiry' && startDeadlineElapsed(run, now)
          ? {
              note: unplaced
                ? PLACEMENT_WAIT_EXCEEDED_NOTE
                : run.queue?.startupPlacement?.state === 'waiting' &&
                    run.queue.startupPlacement.jobUid !== undefined &&
                    run.queue.firstHeartbeatAt === undefined
                  ? PLACEMENT_WAIT_BUDGET_EXHAUSTED_NOTE
                  : 'first heartbeat deadline exceeded',
            }
          : {}),
      },
    ],
    updatedAt: now,
  };
  const released = returnAcceptedSteers(releaseLock(task, run.runId, now), run);
  return settle(
    {
      ...released,
      consecutiveLost: unplaced
        ? task.consecutiveLost
        : task.consecutiveLost + 1,
    },
    settled,
    now,
  );
}

/** Settle a lost run and, while budget remains, mint its deterministic
 * successor. Both runs and both outbox effects are one Decision, hence one
 * store transaction. */
function settleLostAndRetry(
  input: { now: string },
  loss: LossOutcome,
): Decision | Refusal {
  if (lossRefused(loss)) return loss;
  const lost = loss;
  const lostRun = decidedRun(lost);
  // The observed head made this attempt obsolete even if its worker died
  // before /complete. Preserve the real loss, but let head-review recovery
  // choose new work instead of replaying the obsolete params.
  if (lostRun.reviewSuperseded !== undefined) return lost;
  const retryBudget = maxAutoRetries(lostRun);
  // Effectful work without an explicit retry allowance may already have
  // performed effects: the lost round itself is never replayed. A newer round
  // that was explicitly admitted behind it (its desired revision) still
  // advances, exactly as it would after a reported settlement.
  if (isEffectfulRun(lostRun) && retryBudget === 0)
    return advanceSourceRevision(lost, input.now);
  const desired = advanceSourceRevision(lost, input.now);
  if (desired !== lost) return desired;
  if (lost.task.consecutiveLost > retryBudget) {
    return lost;
  }
  // The settled run's last event is the loss; its note says whether the Job
  // ever placed (settleLost marks only expiry losses that way).
  const unplaced = lostRun.events.at(-1)?.note === PLACEMENT_WAIT_EXCEEDED_NOTE;
  if (
    lostRun.sourceRevision !== undefined &&
    (lost.task.desiredRevision === undefined ||
      (!unplaced && (lostRun.revisionAttempt ?? 1) > retryBudget))
  )
    return lost;
  const retry = mintRun({
    now: input.now,
    taskId: lostRun.task,
    task: lost.task,
    issueSnapshot: lostRun.issueSnapshot,
    requestId: `retry:${lostRun.runId}`,
    requestSource: 'auto-retry',
    pipeline: lostRun.pipeline,
    priority: lostRun.priority ?? 'normal',
    sourceRevision: lostRun.sourceRevision,
    revisionAttempt:
      lostRun.sourceRevision === undefined
        ? undefined
        : (lostRun.revisionAttempt ?? 1) + (unplaced ? 0 : 1),
    // A charged successor keeps the spent wait count, so the bound holds
    // across charges and an unplaceable lineage parks within the lost-run
    // budget instead of earning fresh free waits.
    ...(unplaced
      ? {
          queuedSince: queueOrderAt(lostRun),
          placementWaits: (lostRun.placementWaits ?? 0) + 1,
        }
      : lostRun.placementWaits === undefined
        ? {}
        : { placementWaits: lostRun.placementWaits }),
    sessionDecision: lostRun.sessionDecision,
    ...(lostRun.params === undefined ? {} : { params: lostRun.params }),
    ...(lostRun.providerFallback === undefined
      ? {}
      : { providerFallback: lostRun.providerFallback }),
  });
  return {
    task: retry.task,
    run: lostRun,
    additionalRuns: [decidedRun(retry)],
    ...(retry.newIssueSnapshot === undefined
      ? {}
      : { newIssueSnapshot: retry.newIssueSnapshot }),
    outbox: [...lost.outbox, ...retry.outbox],
  };
}

/** `executorExited`, then the same bounded auto-retry lease expiry uses. */
export function executorExitedAndRetry(input: {
  now: string;
  task: Task;
  run: Run;
  claimant: ExitClaimant;
}): Decision | Refusal {
  const loss = executorLoss(input);
  // `run-not-live` is reached only after subject/runner/generation checks.
  // A settled Codex claim remains reserved for credential cleanup; observing
  // its exit must not retire that claim or re-settle the run.
  const outcome =
    lossRefused(loss) &&
    loss.reason === 'run-not-live' &&
    input.run.queue?.state === 'claimed'
      ? retiresOnExit(input.run)
        ? retireSettledClaim(input)
        : { task: input.task, run: input.run, outbox: [] }
      : settleLostAndRetry(input, loss);
  if (isRefusal(outcome) || outcome.run === undefined) return outcome;
  return {
    ...outcome,
    run: {
      ...outcome.run,
      executorExitObservedAt: input.run.executorExitObservedAt ?? input.now,
    },
  };
}

/** Codex keeps its claim after settlement: server credential cleanup is
 * authorized by the original claim, so ordinary Codex executor exits never
 * retire it. Repository jobs and dependency waits need physical-exit proof
 * and retire once any reserved Codex cleanup finishes. */
function retiresOnExit(run: Run): boolean {
  return (
    run.pipeline !== 'codex' ||
    Boolean(run.params?.['jobOccurrence']) ||
    run.result?.dependencyWorkId !== undefined
  );
}

/** The claimant executor observed the worker of an already settled run exit.
 * Retiring the claim is the physical-exit evidence consumers such as
 * repository jobs wait for; native terminal state alone never proves it. */
function retireSettledClaim(input: {
  now: string;
  task: Task;
  run: Run;
}): Decision | Refusal {
  const { run } = input;
  if (run.queue === undefined || !retiresOnExit(run))
    return refused('run-not-live');
  if (run.credentialOperation !== undefined) {
    // Preserve an authenticated physical-exit receipt without clearing any
    // claim, unknown mutation, result or original settlement timestamp.
    if (!usesCodexCredentials(run)) return refused('run-not-live');
    const observed =
      run.events.at(-1)?.note === RECIPE_EXIT_PENDING_CREDENTIAL_CLEANUP &&
      run.events.at(-1)?.by === 'executor';
    return {
      task: input.task,
      run: observed
        ? run
        : {
            ...run,
            events: [
              ...run.events,
              {
                at: input.now,
                to: run.state,
                by: 'executor',
                note: RECIPE_EXIT_PENDING_CREDENTIAL_CLEANUP,
              },
            ],
          },
      outbox: [],
    };
  }
  return {
    task: input.task,
    // Only the claim changes: the settled Run keeps its settlement time, which
    // provider cooldowns and elapsed-time reads are derived from.
    run: { ...run, queue: { ...run.queue, state: 'retired' } },
    outbox: [],
  };
}

/** Atomically settle an expired run and, while budget remains, mint its
 * deterministic successor. Both runs and both outbox effects are one
 * Decision, hence one store transaction. */
export function expireLeaseAndRetry(input: {
  now: string;
  task: Task;
  run: Run;
}): Decision | Refusal {
  return settleLostAndRetry(input, expireLeaseLoss(input));
}

/**
 * Close a native task that has no live run: sets `closedAt`, after which
 * `requestRun` refuses it. The one piece of item state the orchestrator
 * stores on behalf of the work layer, kept here so it lives in the same
 * transaction discipline as everything else that touches a task.
 */
export function closeTask(input: {
  now: string;
  task: Task | undefined;
  activeRun: Run | undefined;
}): Decision | Refusal {
  const { now, task, activeRun } = input;
  if (task === undefined) return refused('unknown-task');
  if (!isWorkAnchor(task.task)) return refused('not-native');
  if (task.closedAt !== undefined) return refused('task-closed');
  if (activeRun !== undefined && isLive(activeRun.state)) {
    return refused('task-busy', activeRun);
  }
  const { waitingReplies: _dropped, ...rest } = task;
  return { task: { ...rest, closedAt: now, updatedAt: now }, outbox: [] };
}

/**
 * Replaces a native task's `work` payload while no run is live. The payload
 * is otherwise written once at creation; this is the single sanctioned
 * rewrite, used by the work layer's item edit. A live run already carries the
 * payload it was dispatched with, so editing under it would let the item
 * disagree with the work in flight.
 */
export function updateTaskWork(input: {
  now: string;
  task: Task | undefined;
  activeRun: Run | undefined;
  work: Task['work'];
}): Decision | Refusal {
  const { now, task, activeRun, work } = input;
  if (task === undefined) return refused('unknown-task');
  if (!isWorkAnchor(task.task)) return refused('not-native');
  if (activeRun !== undefined && isLive(activeRun.state)) {
    return refused('task-busy', activeRun);
  }
  return { task: { ...task, work, updatedAt: now }, outbox: [] };
}

/** A queued run has no worker or credentials to retire after settlement. */
export function retireUnclaimedQueue(run: Run): Run {
  return run.queue?.state === 'queued'
    ? { ...run, queue: { ...run.queue, state: 'retired' } }
    : run;
}

export function agentDependencyEntryId(runId: string): string {
  return `wait-for-agent/${runId}`;
}

/** Shared tail of every settle path. Events that arrived while this run held
 * the Work are handed to the drain now that the lock is released; if another
 * run took the lock in the same decision, that run's settlement hands them on
 * instead. */
function settle(releasedTask: Task, settledRun: Run, now: string): Decision {
  return {
    task: releasedTask,
    run: retireUnclaimedQueue(settledRun),
    outbox: [
      settledRun.state === 'finished' && settledRun.result?.dependencyWorkId
        ? {
            ...outcomeEntry(settledRun, now),
            entryId: agentDependencyEntryId(settledRun.runId),
            kind: 'wait-for-agent',
          }
        : outcomeEntry(settledRun, now),
      ...(releasedTask.waitingReplies !== undefined &&
      releasedTask.closedAt === undefined
        ? [
            {
              ...outcomeEntry(settledRun, now),
              entryId: `${REPLY_RESUME_OUTBOX_PREFIX}${settledRun.runId}`,
              kind: 'reply-resume' as const,
            },
          ]
        : []),
      ...((releasedTask.eventResumes?.pending.length ?? 0) > 0 &&
      releasedTask.closedAt === undefined
        ? [
            {
              ...outcomeEntry(settledRun, now),
              entryId: `${EVENT_RESUME_OUTBOX_PREFIX}${settledRun.runId}`,
              kind: 'event-resume' as const,
            },
          ]
        : []),
      ...(settledRun.state === 'finished' &&
      settledRun.result?.ok &&
      settledRun.triagePublication?.state === 'pending'
        ? [
            {
              ...outcomeEntry(settledRun, now),
              entryId: `triage/${settledRun.runId}`,
              kind: 'publish-triage' as const,
            },
          ]
        : []),
      ...(settledRun.state === 'finished' &&
      settledRun.result?.summary === 'park' &&
      settledRun.result.message?.trim()
        ? [
            {
              ...outcomeEntry(settledRun, now),
              entryId: `handoff-summary/${settledRun.runId}`,
              kind: 'admit-handoff-summary' as const,
            },
          ]
        : []),
    ],
  };
}

function releaseLock(task: Task, runId: string, now: string): Task {
  const { activeRunId, ...rest } = task;
  return activeRunId === runId
    ? { ...rest, updatedAt: now }
    : { ...task, updatedAt: now };
}

/** Resets the retry budget after a run settles into a state where retrying
 * makes no sense: `finished` or `canceled`. The budget counts losses since
 * the last such settle, so a completed run clears the streak. */
function resetLossBudgets(task: Task): Task {
  return { ...task, consecutiveLost: 0 };
}

function outcomeEntry(run: Run, now: string): OutboxEntry {
  return {
    entryId: `outcome/${run.runId}`,
    kind: 'report-outcome',
    task: run.task,
    runId: run.runId,
    state: 'pending',
    attempts: 0,
    createdAt: now,
    updatedAt: now,
  };
}

/** Shared handoff scheduling; an explicit draft hold owns no monitor. */
export function deliveryHandoffOutbox(
  task: Task,
  run: Run,
  delivery: DeliveryBinding,
  now: string,
): OutboxEntry[] {
  if (delivery.hold) return [];
  if (isWorkAnchor(run.task) && delivery.state === 'complete')
    return finalDeliveryOutbox(task, run, delivery, now);
  return [
    {
      entryId: `delivery/${run.runId}`,
      kind: 'monitor-delivery',
      nextAttemptAt: new Date(Date.parse(now) + 60_000).toISOString(),
      task: run.task,
      runId: run.runId,
      state: 'pending',
      attempts: 0,
      createdAt: now,
      updatedAt: now,
    },
  ];
}

/** The original execution outcome is immutable and already delivered. Native
 * logical completion owns a distinct durable event through the same dispatcher. */
export function finalDeliveryOutbox(
  task: Task,
  run: Run,
  delivery: DeliveryBinding,
  now: string,
): OutboxEntry[] {
  if (!isWorkAnchor(task.task) || delivery.state !== 'complete') return [];
  return [
    {
      entryId: `delivery-outcome/${run.runId}`,
      kind: 'report-outcome',
      task: run.task,
      runId: run.runId,
      state: 'pending',
      attempts: 0,
      createdAt: now,
      updatedAt: now,
    },
  ];
}

/** The request id of the run that resumes a Work for the events starting
 * with `seq`. Unique per Work, so the durable request history makes the
 * admission idempotent. */
export function eventResumeRequestId(seq: number): string {
  return `event:e${seq}`;
}

/**
 * Accepts an event for a native Work that a dispatched run subscribed it to
 * (#3570). The event waits on the task until a run can take it:
 *
 * - a repeated delivery id is a `duplicate-request`;
 * - the Work must exist, be native and not be closed;
 * - an item an operator canceled refuses every event (`work-canceled`);
 * - `MAX_EVENT_RESUMES` resume runs in a row without a human reply refuse
 *   further events (`event-resume-limit`), so a subscription cannot wake
 *   its Work forever; `MAX_PENDING_EVENT_RESUMES` events already waiting
 *   refuse one more (`event-resume-full`) until a run takes them;
 * - while a run holds the Work the event only waits: that run's settlement
 *   hands it to the drain (`settle`). Otherwise an `event-resume` outbox
 *   entry hands it to the drain now. Both are writes to the task under its
 *   revision, so an event that arrives while the subscribing run is still
 *   finishing is never lost and never resumes the Work twice.
 */
export function queueEventResume(input: {
  now: string;
  task: Task | undefined;
  activeRun: Run | undefined;
  event: { deliveryId: string; notice: string };
}): Decision | Refusal {
  const { now, task, activeRun, event } = input;
  if (task === undefined || task.runCount === 0) return refused('unknown-task');
  if (!isWorkAnchor(task.task)) return refused('not-native');
  if (task.closedAt !== undefined) return refused('task-closed');
  const state = task.eventResumes ?? EMPTY_EVENT_RESUMES;
  if (state.canceledAt !== undefined) return refused('work-canceled');
  if (state.recent.includes(event.deliveryId))
    return refused('duplicate-request');
  if (state.admitted >= MAX_EVENT_RESUMES) return refused('event-resume-limit');
  if (state.pending.length >= MAX_PENDING_EVENT_RESUMES)
    return refused('event-resume-full');
  const seq = state.received + 1;
  const next: EventResumeState = {
    ...state,
    received: seq,
    pending: [
      ...state.pending,
      {
        seq,
        deliveryId: event.deliveryId,
        notice: event.notice,
        receivedAt: now,
      },
    ],
    recent: [...state.recent, event.deliveryId].slice(-EVENT_RESUME_MEMORY),
  };
  const busy = activeRun !== undefined && isLive(activeRun.state);
  return {
    task: { ...task, eventResumes: next, updatedAt: now },
    outbox: busy
      ? []
      : [
          {
            entryId: `${EVENT_RESUME_OUTBOX_PREFIX}${taskKey(task.task)}/e${seq}`,
            kind: 'event-resume',
            task: task.task,
            runId: `${taskKey(task.task)}/r${task.runCount}`,
            state: 'pending',
            attempts: 0,
            createdAt: now,
            updatedAt: now,
          },
        ],
  };
}

/** The input of a resume run: every waiting notice, oldest first. */
export function eventResumeNotice(state: EventResumeState): string {
  return state.pending.map((event) => event.notice).join('\n\n');
}

/**
 * Starts the run that resumes a Work for every event waiting on it, and
 * clears them, in one transaction. `requestId` names the oldest waiting event
 * (`eventResumeRequestId`); a stale read, a live run, or nothing waiting is
 * refused and changes nothing. A waiting delivery binding does not block it:
 * like a human reply, the resume continues the same Work.
 */
export function admitEventResume(input: {
  now: string;
  task: Task | undefined;
  activeRun: Run | undefined;
  previousRun: Run | undefined;
  requestId: string;
  pipeline: string;
  priority?: QueuePriority;
  sessionDecision?: Run['sessionDecision'];
  /** Resume-session params chosen by the caller, e.g. `resumeSessionId`. */
  params?: Record<string, string>;
}): Decision | Refusal {
  const { now, task, activeRun, previousRun, requestId } = input;
  if (previousRun !== undefined)
    return refused('duplicate-request', previousRun);
  if (task === undefined) return refused('unknown-task');
  if (!isWorkAnchor(task.task)) return refused('not-native');
  if (task.closedAt !== undefined) return refused('task-closed');
  const state = task.eventResumes;
  const oldest = state?.pending[0];
  if (state?.canceledAt !== undefined) return refused('work-canceled');
  if (state === undefined || oldest === undefined)
    return refused('no-pending-event');
  if (eventResumeRequestId(oldest.seq) !== requestId)
    return refused('stale-lease');
  if (activeRun !== undefined && isLive(activeRun.state))
    return refused('task-busy', activeRun);
  // A waiting reply goes first; the run it starts hands the events on.
  if (task.waitingReplies !== undefined) return refused('task-busy');
  if (state.admitted >= MAX_EVENT_RESUMES) return refused('event-resume-limit');
  const params = {
    ...input.params,
    mode: 'event',
    eventNotice: eventResumeNotice(state),
    eventDeliveries: state.pending.map((event) => event.deliveryId).join(','),
  };
  if (!runParamsSchema.safeParse(params).success)
    return refused('params-too-large');
  return mintRun({
    now,
    taskId: task.task,
    task: {
      ...task,
      eventResumes: { ...state, admitted: state.admitted + 1, pending: [] },
      updatedAt: now,
    },
    requestId,
    issue: task.issue,
    requestSource: 'event',
    sessionDecision: input.sessionDecision,
    pipeline: input.pipeline,
    priority: input.priority,
    params,
  });
}

/** The event-resume state a new caller request leaves: a human reply
 * restarts the resume budget, and any caller request reopens a canceled
 * item to events. */
function reopenedEventResumes(
  state: EventResumeState,
  humanReply: boolean,
  callerRequest: boolean,
): EventResumeState {
  const { canceledAt: _canceledAt, ...open } = state;
  const next = callerRequest ? open : state;
  return humanReply ? { ...next, admitted: 0 } : next;
}
