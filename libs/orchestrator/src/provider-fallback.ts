import {
  decidedRun,
  type Decision,
  isRefusal,
  type Refusal,
  refused,
  reportResult,
  requestRun,
  retireUnclaimedQueue,
  returnAcceptedSteers,
} from './decide';
import {
  isWorkAnchor,
  MAX_PROVIDER_WAITS,
  type ProviderFallback,
  queueOrderAt,
  type Run,
  RUN_ID_MAX_LENGTH,
  type RunResult,
  type Task,
} from './model';
import {
  providerCooldownForRun,
  providerIsCoolingDown,
} from './provider-cooldown';
import type { ReviewBudgetWindow } from './review-budget';

/** First quota wait; each later wait doubles it up to the cap. Bounded so a
 * wait never invents a long provider reset (#2537): MAX_PROVIDER_WAITS waits
 * defer about 20 hours in all, enough for a daily quota to reset. */
export const PROVIDER_WAIT_BASE_MS = 15 * 60_000;
export const PROVIDER_WAIT_MAX_MS = 6 * 60 * 60_000;

/** Policy order is preserved; current authority and availability only narrow it. */
export function selectFallbackPipeline(
  run: Run,
  authorizedPipelines: readonly string[],
  availablePipelines: readonly string[],
): string | undefined {
  const policy = run.providerFallback;
  if (policy === undefined) return undefined;
  return policy.allowedPipelines.find(
    (pipeline) =>
      pipeline !== run.pipeline &&
      !policy.attemptedPipelines.includes(pipeline) &&
      authorizedPipelines.includes(pipeline) &&
      availablePipelines.includes(pipeline),
  );
}

/** A free alternative first; otherwise queue behind a busy one that can
 * claim once its lane frees, and only then behind one that is cooling down
 * (it cannot claim until its cooldown ends, possibly days away). */
function selectQueueingFallback(
  run: Run,
  input: {
    authorizedPipelines: readonly string[];
    availablePipelines: readonly string[];
    uncooledPipelines: readonly string[];
  },
): string | undefined {
  return (
    selectFallbackPipeline(
      run,
      input.authorizedPipelines,
      input.availablePipelines,
    ) ??
    selectFallbackPipeline(
      run,
      input.authorizedPipelines,
      input.uncooledPipelines,
    ) ??
    selectFallbackPipeline(
      run,
      input.authorizedPipelines,
      input.authorizedPipelines,
    )
  );
}

/** Resume artifacts belong to the original provider; fresh alternatives retain
 * the human request/context, never the provider's archived conversation. */
function freshParams(params: Run['params']): Run['params'] {
  if (params === undefined) return undefined;
  return Object.fromEntries(
    Object.entries(params).filter(
      ([key]) => key !== 'resumeSessionId' && key !== 'resumeTranscriptGcsUri',
    ),
  );
}

function successor(input: {
  now: string;
  settled: Decision;
  pipeline: string;
  reason:
    | 'provider-limit'
    | 'provider-cooldown'
    | 'agent-timeout'
    | 'agent-failed'
    | 'queue-stall';
  failureRunId: string;
  wait?: { attempt: number; retryAt: string };
}): Decision | Refusal {
  const previous = decidedRun(input.settled);
  const policy = previous.providerFallback;
  if (policy === undefined) return refused('work-spec-mismatch');
  const params = freshParams(previous.params);
  const order = policyOrder(policy);
  const next = requestRun({
    now: input.now,
    task: returnAcceptedSteers(input.settled.task, previous),
    // A fallback inherits the predecessor snapshot, including its absence.
    issue: undefined,
    issueSnapshot: previous.issueSnapshot,
    taskId: previous.task,
    activeRun: undefined,
    requestId: `fallback:${previous.runId}`,
    requestSource: 'provider-fallback',
    pipeline: input.pipeline,
    priority: previous.priority ?? 'normal',
    ...(params === undefined ? {} : { params }),
    // No executor ever claimed the predecessor, so its successor keeps the
    // predecessor's place in line, including a deferred new round. createdAt
    // stays the reroute time: the stall clock and lifecycle ages restart.
    ...(input.reason === 'queue-stall' || input.reason === 'provider-cooldown'
      ? { queuedSince: queueOrderAt(previous) }
      : {}),
    providerFallback: {
      ...policy,
      // Admission records its lane only in the first round's history. A new
      // round resets that history, so carry the whole policy order forward
      // in allowedPipelines; current authority still narrows it per decision.
      allowedPipelines:
        input.wait === undefined || order[0] === input.pipeline
          ? policy.allowedPipelines
          : order,
      // A wait starts a fresh round: after it, every authorized provider may
      // be tried again in policy order.
      attemptedPipelines:
        input.wait === undefined
          ? [...policy.attemptedPipelines, input.pipeline]
          : [input.pipeline],
      ...(input.wait === undefined
        ? {}
        : {
            providerWait: {
              ...input.wait,
              afterRunId: previous.runId,
            },
          }),
      fromRunId: previous.runId,
      trigger: {
        reason: input.reason,
        failureRunId: input.failureRunId,
        limitedPipeline: previous.pipeline,
      },
    },
  });
  if (isRefusal(next)) return next;
  const run = decidedRun(next);
  return {
    task: next.task,
    run: previous,
    // A waiting review is queued at once, deferred to its retry time: queued
    // waits never expire their lease, and claims skip it until then.
    additionalRuns: [
      input.wait === undefined
        ? run
        : {
            ...run,
            queue: { state: 'queued', deferredUntil: input.wait.retryAt },
          },
    ],
    ...(next.newIssueSnapshot === undefined
      ? {}
      : { newIssueSnapshot: next.newIssueSnapshot }),
    outbox: [...input.settled.outbox, ...next.outbox],
  };
}

/** Settlement, cooldown write, successor identity and dispatch share one commit. */
export function reportResultWithFallback(input: {
  now: string;
  task: Task;
  run: Run;
  result: RunResult;
  claimFingerprint?: string;
  authorizedPipelines: readonly string[];
  availablePipelines: readonly string[];
  uncooledPipelines: readonly string[];
}): Decision | Refusal {
  const settled = reportResult(input);
  if (isRefusal(settled)) return settled;
  return settleProviderFallback({ ...input, settled });
}

/** The same authorized policy applies when an exact deferred result settles
 * after credential IO recovery. Its original report and successor share one
 * store Decision; callers supply current authority and transactional inventory. */
export function settleProviderFallback(input: {
  now: string;
  settled: Decision;
  authorizedPipelines: readonly string[];
  availablePipelines: readonly string[];
  /** Pipelines not cooling down, whatever their occupancy. */
  uncooledPipelines: readonly string[];
}): Decision | Refusal {
  const { settled } = input;
  if (settled.task.activeRunId !== undefined) return settled;
  const previous = decidedRun(settled);
  // The Console already refused this review because its pull request moved
  // on: the review is moot whatever stopped it, so no provider retries it.
  // A provider stop keeps its summary, so the cooldown it reports still holds.
  if (previous.reviewSuperseded !== undefined) return settled;
  const aborted = abortedGithubReview(previous);
  if (aborted !== undefined) {
    // A hung (#3557) or crashed review provider must not leave the PR
    // unreviewed, and a retry must not land on the provider that just failed:
    // try the next authorized provider once each, never re-trying a provider
    // this round already attempted. Prefer one that is free now; otherwise queue
    // behind a busy one, as a provider-limited round does. OpenCode,
    // and Codex near its login renewal, run one review at a time, so "free now" alone often leaves nobody.
    const pipeline = selectQueueingFallback(previous, input);
    if (pipeline === undefined) return settled;
    return successor({
      now: input.now,
      settled,
      pipeline,
      reason: aborted,
      failureRunId: previous.runId,
    });
  }
  if (providerCooldownForRun(previous) === undefined) return settled;
  // Temporary occupancy/cooldown must not erase the user's remaining intent.
  // Prefer an available alternative; otherwise queue the first still-authorized
  // unattempted provider. Its ordinary claim retains the same capacity/cooldown
  // fences, and its deterministic successor owns the task while it waits.
  const pipeline = selectQueueingFallback(previous, input);
  if (pipeline === undefined)
    return waitForProvider({
      now: input.now,
      settled,
      authorizedPipelines: input.authorizedPipelines,
      uncooledPipelines: input.uncooledPipelines,
    });
  return successor({
    now: input.now,
    settled,
    pipeline,
    reason: 'provider-limit',
    failureRunId: previous.runId,
  });
}

/** How a GitHub PR review's agent stopped without a verdict: it ran out its
 * execution time (`agent-timeout`) or its process exited non-zero
 * (`agent-failed`, e.g. the provider's model gateway returned 502). */
export function abortedGithubReview(
  run: Pick<Run, 'state' | 'result' | 'params' | 'providerFallback' | 'task'>,
): 'agent-timeout' | 'agent-failed' | undefined {
  if (
    run.state !== 'finished' ||
    run.result?.ok !== false ||
    run.params?.['mode'] !== 'review' ||
    run.providerFallback === undefined ||
    isWorkAnchor(run.task)
  )
    return undefined;
  const summary = run.result.summary;
  return summary === 'agent-timeout' || summary === 'agent-failed'
    ? summary
    : undefined;
}

/** A failed result that can hand its intent to another provider. */
export function isFallbackFailure(
  run: Pick<
    Run,
    | 'runId'
    | 'state'
    | 'pipeline'
    | 'updatedAt'
    | 'result'
    | 'params'
    | 'providerFallback'
    | 'task'
  >,
): boolean {
  return (
    providerCooldownForRun(run) !== undefined ||
    abortedGithubReview(run) !== undefined
  );
}

/** GitHub PR reviews and remediations keep their intent through a provider
 * outage by restarting the round on its first provider (#3300); native Work
 * and other runs settle when their alternatives are exhausted. */
function mayRestartRound(
  run: Pick<Run, 'task' | 'params' | 'providerFallback'>,
): boolean {
  return (
    run.providerFallback !== undefined &&
    !isWorkAnchor(run.task) &&
    (run.params?.['mode'] === 'review' ||
      run.providerFallback.principal === 'svc:github-pr-remediation')
  );
}

/** Whether settling this failure picks a provider, for an unattempted
 * alternative or for a restarted round, and so needs current cooldowns and
 * occupancy. Other failures settle without those global reads. */
export function settlementNeedsInventory(
  failed: Run,
  authorizedPipelines: readonly string[],
  pipelines: readonly string[],
): boolean {
  return (
    isFallbackFailure(failed) &&
    (selectFallbackPipeline(failed, authorizedPipelines, pipelines) !==
      undefined ||
      (providerCooldownForRun(failed) !== undefined && mayRestartRound(failed)))
  );
}

/** When every authorized provider of a GitHub PR review has stopped on its
 * limit or capacity, the review waits instead of failing (#3300): a deferred
 * successor on the round's first provider, the one the request was admitted
 * on. That retries the same request; it grants nothing new. The deferral is a
 * bounded, doubling wait. The claim fence still holds the retried provider
 * through its own cooldown, including a provider-reported reset, and the
 * queued-cooldown reroute can move the due run to a free alternative.
 * Native Work and non-review runs keep settling as failed. */
function waitForProvider(input: {
  now: string;
  settled: Decision;
  authorizedPipelines: readonly string[];
  uncooledPipelines: readonly string[];
  reason?: 'queue-stall';
}): Decision | Refusal {
  const previous = decidedRun(input.settled);
  const policy = previous.providerFallback;
  if (policy === undefined || !mayRestartRound(previous)) return input.settled;
  const attempt = (policy.providerWait?.attempt ?? 0) + 1;
  if (attempt > MAX_PROVIDER_WAITS) return input.settled;
  // Current authority must still back the fallback policy (repository and
  // review scope); an empty list means it was withdrawn.
  const order = policyOrder(policy);
  const first = order[0];
  if (first === undefined || !input.authorizedPipelines.includes(first))
    return input.settled;
  // Restart on the admission provider unless it is cooling down or turned off
  // and another authorized one in policy order is not: a round restarted on a
  // cooling provider only waits out the deferral to be rerouted again. The
  // limit this result reports is not in the recorded cooldowns yet.
  const limited =
    providerCooldownForRun(previous) === undefined
      ? undefined
      : previous.pipeline;
  const pipeline =
    order.find(
      (candidate) =>
        input.authorizedPipelines.includes(candidate) &&
        input.uncooledPipelines.includes(candidate) &&
        candidate !== limited,
    ) ?? first;
  const retryAt = new Date(
    Date.parse(input.now) +
      Math.min(
        PROVIDER_WAIT_BASE_MS * 2 ** (attempt - 1),
        PROVIDER_WAIT_MAX_MS,
      ),
  ).toISOString();
  return successor({
    now: input.now,
    settled: input.settled,
    pipeline,
    reason: input.reason ?? 'provider-limit',
    failureRunId: previous.runId,
    wait: { attempt, retryAt },
  });
}

/** A queued intent can encounter a cooldown caused by another task. Replace
 * only its exact unclaimed run, with the triggering failure linked explicitly.
 * A known cooldown is not a reason to sleep while an alternative could run the
 * work: prefer one free now, then a recovered round restart, then queue behind
 * a busy alternative that is not cooling down. Only when every authorized
 * alternative is cooling down does the run keep waiting where it is. */
export function rerouteQueuedRun(input: {
  now: string;
  task: Task;
  run: Run;
  cooldown: unknown;
  authorizedPipelines: readonly string[];
  availablePipelines: readonly string[];
  /** Pipelines not cooling down, whatever their occupancy. */
  uncooledPipelines: readonly string[];
}): Decision | Refusal {
  const { now, task, run, cooldown } = input;
  if (task.activeRunId !== run.runId) return refused('stale-lease');
  if (run.queue?.state === 'claimed') return refused('run-already-claimed');
  if (
    run.queue?.state !== 'queued' ||
    (run.state !== 'pending' && run.state !== 'running') ||
    (run.queue.deferredUntil !== undefined && run.queue.deferredUntil > now)
  )
    return refused('run-not-live');
  if (
    !providerIsCoolingDown(cooldown, now) ||
    typeof cooldown !== 'object' ||
    cooldown === null ||
    !('runId' in cooldown) ||
    typeof cooldown.runId !== 'string' ||
    cooldown.runId.length === 0 ||
    cooldown.runId.length > RUN_ID_MAX_LENGTH ||
    !('pipeline' in cooldown) ||
    cooldown.pipeline !== run.pipeline
  )
    return refused('stale-lease');
  const pipeline = selectFallbackPipeline(
    run,
    input.authorizedPipelines,
    input.availablePipelines,
  );
  const restart =
    pipeline === undefined ? recoveredRoundRestart(input) : undefined;
  const target =
    pipeline ??
    restart?.pipeline ??
    selectFallbackPipeline(
      run,
      input.authorizedPipelines,
      input.uncooledPipelines,
    );
  if (target === undefined) return refused('work-spec-mismatch');
  // Cancellation is a routing decision, not a fabricated execution failure.
  const { activeRunId: _activeRunId, ...released } = task;
  const settled: Decision = {
    task: { ...released, updatedAt: now },
    run: retireUnclaimedQueue({
      ...run,
      state: 'canceled',
      updatedAt: now,
      events: [
        ...run.events,
        {
          at: now,
          to: 'canceled',
          by: 'provider-fallback',
          note: `Provider cooldown from ${cooldown.runId}; fresh ${restart === undefined ? 'fallback' : 'round'} to ${target}`,
        },
      ],
    }),
    // The successor outcome carries the auditable reroute. Do not publish an
    // operator-cancellation outcome for work the user still expects to run.
    outbox: [],
  };
  return successor({
    now,
    settled,
    pipeline: target,
    reason: 'provider-cooldown',
    failureRunId: cooldown.runId,
    ...(restart === undefined
      ? {}
      : { wait: { attempt: restart.attempt, retryAt: now } }),
  });
}

/** How long a GitHub review may wait unclaimed on one provider before it
 *  moves to another authorized provider with free capacity. A lane can stop
 *  claiming (no executor, an unreported quota stop) without any cooldown
 *  being recorded, and the review then waited for hours (#3705). */
export const REVIEW_QUEUE_STALL_MS = 30 * 60_000;

/** How long a GitHub review may wait on a provider that is full before it
 * moves to one that could start it now. */
export const REVIEW_FULL_PROVIDER_MS = 5 * 60_000;

/** The hourly review budget, not a silent provider, explains this wait. The
 * allowance refills at the top of each UTC hour, so a review that aged while
 * it was spent is not stalled when the window opens: the first claims of a
 * window land in its first minutes. While the budget is spent, a provider
 * that claimed a review in this window is serving its queue, not stalled.
 * A provider that has claimed nothing, or any provider while budget remains,
 * is judged by the ordinary stall window. An unreadable allowance explains
 * every wait: no provider can claim, so no lane can be judged silent. */
export function reviewWaitIsDeliberate(
  run: Pick<Run, 'pipeline'>,
  now: string,
  window: ReviewBudgetWindow,
): boolean {
  return (
    window.unreadable === true ||
    Date.parse(now) - Date.parse(window.startedAt) < REVIEW_QUEUE_STALL_MS ||
    (window.exhausted && window.claimedPipelines.includes(run.pipeline))
  );
}

/** Give each provider one full claim window, then back off after an exhausted
 * round. The existing provider-wait budget bounds the number of rounds. */
export function rerouteStalledReview(input: {
  now: string;
  task: Task;
  run: Run;
  authorizedPipelines: readonly string[];
  availablePipelines: readonly string[];
  /** Pipelines not cooling down, whatever their occupancy. */
  uncooledPipelines: readonly string[];
  /** Pipelines that could start this review now, when its own is full. */
  idleReviewPipelines?: readonly string[];
  /** Absent when no review budget is configured. */
  reviewBudgetWindow?: ReviewBudgetWindow;
  /** When an operator last turned the run's agent back on. */
  onSince?: string;
}): Decision | Refusal {
  const { now, task, run } = input;
  if (task.activeRunId !== run.runId) return refused('stale-lease');
  if (run.queue?.state === 'claimed') return refused('run-already-claimed');
  if (
    run.queue?.state !== 'queued' ||
    (run.state !== 'pending' && run.state !== 'running') ||
    (run.queue.deferredUntil !== undefined && run.queue.deferredUntil > now)
  )
    return refused('run-not-live');
  const idle = mayLeaveFullProvider(
    run,
    now,
    input.reviewBudgetWindow,
    input.onSince,
  )
    ? selectFallbackPipeline(
        run,
        input.authorizedPipelines,
        input.idleReviewPipelines ?? [],
      )
    : undefined;
  if (
    idle === undefined &&
    (!isStalledGithubReview(run, now, input.onSince) ||
      (input.reviewBudgetWindow !== undefined &&
        reviewWaitIsDeliberate(run, now, input.reviewBudgetWindow)))
  )
    return refused('work-spec-mismatch');
  // Never move a stalled review onto a provider that is cooling down: it
  // cannot claim there, and the move costs the review its queue position.
  const pipeline =
    idle ??
    selectFallbackPipeline(
      run,
      input.authorizedPipelines,
      input.availablePipelines,
    ) ??
    selectFallbackPipeline(
      run,
      input.authorizedPipelines,
      input.uncooledPipelines,
    );
  // Without another authorized lane out of cooldown, keep the queue position
  // and wait budget. Maintenance can revisit the run as soon as a lane recovers.
  if (
    pipeline === undefined &&
    roundPipelines(run).every(
      (candidate) =>
        candidate === run.pipeline ||
        !input.authorizedPipelines.includes(candidate) ||
        !input.uncooledPipelines.includes(candidate),
    )
  )
    return refused('work-spec-mismatch');
  const { activeRunId: _activeRunId, ...released } = task;
  const settled: Decision = {
    task: { ...released, updatedAt: now },
    run: retireUnclaimedQueue({
      ...run,
      state: 'canceled',
      updatedAt: now,
      events: [
        ...run.events,
        {
          at: now,
          to: 'canceled',
          by: 'provider-fallback',
          note: `Unclaimed on ${run.pipeline} for ${(idle === undefined ? REVIEW_QUEUE_STALL_MS : REVIEW_FULL_PROVIDER_MS) / 60_000} minutes; ${pipeline === undefined ? 'waiting for a new provider round' : `fresh fallback to ${pipeline}`}`,
        },
      ],
    }),
    outbox: [],
  };
  if (pipeline === undefined) {
    const wait = waitForProvider({ ...input, settled, reason: 'queue-stall' });
    // Without routing authority or a remaining wait, retain the queued run
    // so it can still be claimed and the stale-queue alert can see it.
    return wait === settled ? refused('work-spec-mismatch') : wait;
  }
  return successor({
    now,
    settled,
    pipeline,
    reason: 'queue-stall',
    failureRunId: run.runId,
  });
}

/** The admission policy order: the admitted provider, then its alternatives.
 * Admission keeps its own lane out of allowedPipelines and records it only as
 * the first attempt; a round restarted on another lane carries the full order
 * in allowedPipelines instead (see successor). Console redispatch reuses this
 * order so a retried review keeps the same provider preference. */
export function policyOrder(
  policy: Pick<ProviderFallback, 'allowedPipelines' | 'attemptedPipelines'>,
): string[] {
  const first = policy.attemptedPipelines[0];
  return first === undefined || policy.allowedPipelines.includes(first)
    ? [...policy.allowedPipelines]
    : [first, ...policy.allowedPipelines];
}

/** Every provider the run's fallback round may use. */
function roundPipelines(run: Run): string[] {
  const policy = run.providerFallback;
  return policy === undefined
    ? []
    : [...new Set([...policy.attemptedPipelines, ...policy.allowedPipelines])];
}

/** A GitHub review run that has waited unclaimed past the stall window. While
 * its agent was turned off nothing could claim it, so the window starts when
 * the agent came back on. */
export function isStalledGithubReview(
  run: Run,
  now: string,
  onSince: string = run.createdAt,
  waitMs: number = REVIEW_QUEUE_STALL_MS,
): boolean {
  return (
    !isWorkAnchor(run.task) &&
    run.params?.['mode'] === 'review' &&
    run.providerFallback !== undefined &&
    run.queue?.state === 'queued' &&
    Date.parse(now) -
      Math.max(
        Date.parse(run.createdAt),
        Date.parse(run.queue.deferredUntil ?? run.createdAt),
        Date.parse(onSince),
      ) >=
      waitMs
  );
}

/** Whether a review has waited long enough to leave a full provider for an
 * idle one. The move spends budget at once, so it needs some left. */
export function mayLeaveFullProvider(
  run: Run,
  now: string,
  window: ReviewBudgetWindow | undefined,
  onSince?: string,
): boolean {
  return (
    window?.exhausted !== true &&
    window?.unreadable !== true &&
    isStalledGithubReview(run, now, onSince, REVIEW_FULL_PROVIDER_MS)
  );
}

/** An exhausted review round parks its last attempt on a provider that is
 * cooling down, possibly for days, while the round's first provider (the one
 * the request was admitted on) may already have recovered. Nothing settles a
 * queued run, so waitForProvider never sees it: start the same bounded fresh
 * round here, due now, once that first provider can claim. */
function recoveredRoundRestart(input: {
  run: Run;
  authorizedPipelines: readonly string[];
  availablePipelines: readonly string[];
}): { pipeline: string; attempt: number } | undefined {
  const { run } = input;
  const policy = run.providerFallback;
  if (policy === undefined || !mayRestartRound(run)) return undefined;
  // Withdrawn fallback authority withdraws the restart as well.
  if (input.authorizedPipelines.length === 0) return undefined;
  const attempt = (policy.providerWait?.attempt ?? 0) + 1;
  if (attempt > MAX_PROVIDER_WAITS) return undefined;
  const first = policyOrder(policy)[0];
  if (
    first === undefined ||
    first === run.pipeline ||
    !input.authorizedPipelines.includes(first) ||
    !input.availablePipelines.includes(first)
  )
    return undefined;
  return { pipeline: first, attempt };
}
