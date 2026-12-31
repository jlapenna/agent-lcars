import { DISPATCH_PIPELINES } from '@agent-lcars/dispatch-contracts';
import { Gauge, Registry } from 'prom-client';

import { hasObservedExecutionExit, runTerminalAt } from './item-state';
import {
  type AgentDispatchHolds,
  awaitsStartTime,
  deliveryBindingSchema,
  isLive,
  isPolicyHeldAutomaticReview,
  isScheduledDream,
  operationalInterventionSchema,
  type OutboxEntry,
  type ReviewClaimPolicy,
  reviewRunAllowed,
  type Run,
  taskKey,
} from './model';
import { providerCooldownExpiresAt } from './provider-cooldown';
import { reviewWaitIsDeliberate } from './provider-fallback';
import {
  isQueueAdmissionCandidate,
  reviewLimitReached,
} from './queue-admission-status';
import type { ReviewBudgetWindow } from './review-budget';

export const LIFECYCLE_METRICS_WINDOW_SECONDS = 3_600;
const PIPELINES = [...DISPATCH_PIPELINES, 'unknown'] as const;
/** Console defers these summary runs while their model endpoint is
 * unavailable (docs/human-needed-summaries.md), a provider wait like #3300. */
const UPSTREAM_DEFERRED_PIPELINES: ReadonlySet<string> = new Set([
  'inbox-summary',
  'handoff-summary',
]);

/** Deliberate review holds the claim path enforces, read beside the queue. */
export interface ReviewQueueHolds {
  /** The current code-review claim policy; omitted when it cannot be read. */
  reviewPolicy?: ReviewClaimPolicy;
  /** The current hourly review budget window; omitted when no budget is
   * configured or it cannot be read. */
  reviewBudgetWindow?: ReviewBudgetWindow;
  /** Omitted when the setting cannot be read. */
  agentDispatch?: AgentDispatchHolds;
}

/** Project the durable backlog without counting intentional sleep as a
 * stall: a deferred provider wait (including a summary run deferred while its
 * model endpoint is unavailable), or a recorded provider cooldown that
 * claims skip (#3822). Once either ends, age counts from its end. A review
 * waiting on the hourly review budget is the same kind of deliberate wait
 * (#4069), and so is a run of an agent an operator turned off. The budget wait
 * is judged as the stall reroute judges it, so a review the reroute leaves
 * alone never reads as stale and a silent provider still does. An automatic
 * review the code-review policy holds is not
 * backlog at all; maintenance settles it (#4070). */
export function projectQueuedBacklog(
  runs: readonly Run[],
  observedAt: string,
  cooldowns: Readonly<Record<string, unknown>> = {},
  holds: ReviewQueueHolds & { deferScheduledDreams?: boolean } = {},
) {
  const now = Date.parse(observedAt);
  const atReviewLimit = reviewLimitReached(runs);
  return PIPELINES.map((pipeline) => {
    let oldestQueuedSeconds = 0;
    let oldestQueuedReviewSeconds = 0;
    let oldestQueuedBackgroundSeconds = 0;
    let providerWaitRuns = 0;
    let reviewTurnWaitRuns = 0;
    const cooldownEndsAt =
      providerCooldownExpiresAt(cooldowns[pipeline]) ??
      Number.NEGATIVE_INFINITY;
    for (const run of runs) {
      if (
        !isLive(run.state) ||
        run.queue?.state !== 'queued' ||
        (PIPELINES.find((known) => known === run.pipeline) ?? 'unknown') !==
          pipeline ||
        (holds.reviewPolicy !== undefined &&
          isPolicyHeldAutomaticReview(run, holds.reviewPolicy)) ||
        awaitsStartTime(run, now)
      )
        continue;
      // Active reviews hold this one, so it is neither a budget wait nor a
      // provider sleep (#4443). Its age is judged as before.
      const waitsForTurn =
        run.params?.['mode'] === 'review' &&
        atReviewLimit(run.pipeline) &&
        cooldownEndsAt <= now &&
        isQueueAdmissionCandidate(run, observedAt) &&
        !holds.agentDispatch?.off.includes(run.pipeline) &&
        (holds.reviewPolicy === undefined ||
          reviewRunAllowed(run, holds.reviewPolicy)) &&
        !holds.reviewBudgetWindow?.exhausted;
      if (waitsForTurn) reviewTurnWaitRuns++;
      if (
        holds.reviewBudgetWindow !== undefined &&
        run.params?.['mode'] === 'review' &&
        reviewWaitIsDeliberate(run, observedAt, holds.reviewBudgetWindow)
      ) {
        if (!waitsForTurn) providerWaitRuns++;
        continue;
      }
      if (
        holds.agentDispatch?.off.includes(run.pipeline) ||
        (holds.deferScheduledDreams && isScheduledDream(run))
      ) {
        providerWaitRuns++;
        continue;
      }
      const queuedAt = Date.parse(run.startAt ?? run.createdAt);
      const retryAt =
        run.providerFallback?.providerWait === undefined &&
        !UPSTREAM_DEFERRED_PIPELINES.has(run.pipeline)
          ? queuedAt
          : Date.parse(run.queue.deferredUntil ?? run.createdAt);
      if (retryAt > now || cooldownEndsAt > now) {
        providerWaitRuns++;
        continue;
      }
      const onSince = Date.parse(
        holds.agentDispatch?.onSince[run.pipeline] ?? run.createdAt,
      );
      const age =
        (now - Math.max(queuedAt, retryAt, cooldownEndsAt, onSince)) / 1_000;
      if (!Number.isFinite(age)) continue;
      // Background Pods wait their turn behind ordinary CI by design, so
      // their age is no sign of a stuck queue.
      if (run.priority === 'background') {
        oldestQueuedBackgroundSeconds = Math.max(
          oldestQueuedBackgroundSeconds,
          age,
        );
        continue;
      }
      oldestQueuedSeconds = Math.max(oldestQueuedSeconds, age);
      if (run.params?.['mode'] === 'review')
        oldestQueuedReviewSeconds = Math.max(oldestQueuedReviewSeconds, age);
    }
    return {
      pipeline,
      oldestQueuedSeconds,
      oldestQueuedReviewSeconds,
      oldestQueuedBackgroundSeconds,
      providerWaitRuns,
      reviewTurnWaitRuns,
    };
  });
}

const OUTCOMES = [
  'pull-request',
  'merged-deliverable',
  'comment',
  'review',
  'park',
  'no-op',
  'report',
  'provider-limit',
  'provider-capacity',
  'runner-failed',
  'setup-failed',
  'agent-failed',
  'agent-timeout',
  'no-deliverable',
  'review-superseded',
  'verification-failed',
  'other',
] as const;
const BUCKETS = [60, 120, 300, 900, 3_600] as const;
const HELP = {
  snapshot_complete:
    'One for untruncated durable reads, zero for incomplete reads.',
  snapshot_observed_timestamp_seconds:
    'Snapshot observation time in Unix seconds.',
  snapshot_records: 'Records returned by each bounded durable feed.',
  session_eligible_window:
    'Settled issue follow-ups eligible for automatic session reuse during the rolling hour.',
  session_reuse_window:
    'Session outcomes of settled issue follow-ups during the rolling hour.',
  admitted_window: 'Run identities admitted during the rolling hour.',
  admitted_tasks_window:
    'Distinct task identities with at least one run admitted during the rolling hour, across pipelines and retry generations.',
  intervened_tasks_window:
    'Distinct admitted-hour cohort tasks with a typed authorized API intervention on an admitted run; kinds overlap and any is their union, not human identity.',
  task_intervention_unknown_window:
    'Distinct admitted-hour cohort tasks without a qualified intervention on an admitted run; absence is unknown, never untouched or human-free.',
  auto_retries_window:
    'Automatic retry generations admitted during the rolling hour.',
  claims_window:
    'Retained claims timestamped during the rolling hour, not all claim attempts.',
  provider_starts_window:
    'Retained server-observed provider OS spawns during the rolling hour, not authentication or model execution.',
  reply_interventions_window:
    'Admitted rolling-hour run identities with a typed authorized Work API reply, not unique tasks or human identity.',
  redispatch_interventions_window:
    'Admitted rolling-hour run identities with a typed authorized native Work API redispatch, not unique tasks or human identity.',
  operational_interventions_window:
    'Settled rolling-hour run identities with a typed server-recorded authorized API intervention, not a human-touch or unique-task rate.',
  executor_exit_candidates_window:
    'Run identities in the known terminal-hour cohort used for executor-exit observation coverage.',
  executor_exit_observed_window:
    'Terminal-hour run identities with ordered authenticated provider-start and executor-exit observations; not CPU time or exact process end.',
  terminal_clock_unknown_window:
    'Recently updated terminal runs without a valid terminal event clock.',
  settled_window:
    'Run identities whose current terminal event falls in the rolling hour.',
  live_runs: 'Currently live run identities by queue state.',
  live_review_runs:
    'Live code review runs by durable queue stage. A recorded provider start does not prove a process is still running.',
  silent_loss_runs:
    'Non-queued live runs with leases overdue beyond the recovery interval.',
  provider_wait_runs:
    'Queued runs in deliberate sleep: deferred provider waits, runs on a pipeline with an unexpired provider cooldown, and reviews waiting on an exhausted hourly review budget.',
  review_turn_wait_runs:
    'Queued reviews waiting for an active review to finish, on their provider or in total.',
  oldest_queued_seconds:
    'Oldest queued urgent or normal run age in seconds, excluding provider and review-budget waits and automatic reviews held by the code-review policy.',
  oldest_queued_review_seconds:
    'Oldest queued code review age in seconds, by the rules of oldest_queued_seconds.',
  oldest_queued_background_seconds:
    'Oldest queued background run age in seconds. These wait behind ordinary CI by design.',
  latency_window_samples:
    'Known rolling-hour latency samples at or below upper_bound_seconds; a gauge, not a histogram.',
  latency_window_observations:
    'Known nonnegative latency observations in the rolling hour.',
  latency_window_duration_seconds:
    'Sum of known rolling-hour latency durations in seconds; a decreasing gauge.',
  latency_window_unknown:
    'Rolling-hour latency candidates with missing, invalid, reversed or future clocks.',
  reported_outcome_window:
    'Finished rolling-hour run identities by worker-reported outcome, not verified usefulness.',
  completed_pr_delivery_window:
    'Finished rolling-hour run identities with trusted completed PR delivery, not all useful outcomes or delivery-observation events.',
  measurement_unknown_window:
    'Rolling-hour run identities whose named measurement is unavailable.',
  outbox_entries: 'Outstanding durable outbox entries by kind and state.',
  outbox_oldest_seconds:
    'Oldest outstanding outbox entry age since creation in seconds.',
  outbox_recorded_delivery_failures:
    'Persisted delivery failures summed over outstanding outbox entries; a stock gauge.',
} as const;

// Both callers pass one revision per durable run. Use admission evidence,
// never today's session lookup or the result of the work itself.
export function projectSessionReuse(runs: readonly Run[], observedAt: string) {
  const now = Date.parse(observedAt);
  const since = now - LIFECYCLE_METRICS_WINDOW_SECONDS * 1000;
  const providers = PIPELINES.map((pipeline) => ({
    pipeline,
    eligible: 0,
    confirmed: 0,
    failed: 0,
    unconfirmed: 0,
    explicit_fresh: 0,
    automatic_fresh: 0,
  }));
  for (const run of runs) {
    const decision = run.sessionDecision;
    if (
      decision?.scope !== 'issue' ||
      isLive(run.state) ||
      (run.requestSource !== 'caller' && run.requestSource !== 'event')
    )
      continue;
    const end = Date.parse(runTerminalAt(run) ?? '');
    if (!(end >= since && end <= now)) continue;
    const row =
      providers.find((p) => p.pipeline === run.pipeline) ??
      providers[providers.length - 1];
    const reason = decision.reason;
    const started = Date.parse(run.queue?.providerProcessStartedAt ?? '');
    const spawned = started >= Date.parse(run.createdAt) && started <= end;
    if (reason === 'resume' || reason === 'selected') {
      if (reason === 'resume') row.eligible++;
      const restore = run.queue?.sessionRestore;
      const restored = Date.parse(restore?.observedAt ?? '');
      const resumed = Date.parse(restore?.resumedAt ?? '');
      if (restore?.status === 'failed') row.failed++;
      else if (
        restore?.status === 'restored' &&
        spawned &&
        resumed > Math.max(started, restored) &&
        resumed <= end
      )
        row.confirmed++;
      else row.unconfirmed++;
    } else {
      if (
        reason === 'telemetry-unavailable' ||
        reason === 'missing-archive' ||
        reason === 'no-session'
      )
        row.eligible++;
      if (!spawned) continue;
      if (reason === 'explicit-fresh') row.explicit_fresh++;
      else row.automatic_fresh++;
    }
  }
  return { observedAt, providers };
}

function hasRequestIntervention(
  run: Run,
  now: number,
  kind: 'work-api-reply' | 'work-api-redispatch',
): boolean {
  const event = run.events[0];
  const updated = Date.parse(run.updatedAt);
  return (
    run.requestSource === 'caller' &&
    event?.by === 'request' &&
    event.to === 'pending' &&
    event.at === run.createdAt &&
    event.intervention?.kind === kind &&
    operationalInterventionSchema.safeParse(event.intervention).success &&
    Number.isFinite(updated) &&
    Date.parse(run.createdAt) <= updated &&
    updated <= now
  );
}

function hasCancelIntervention(run: Run, now: number): boolean {
  const event = [...run.events]
    .reverse()
    .find((value) => value.to === run.state);
  const admission = Date.parse(run.createdAt);
  const settlement = Date.parse(event?.at ?? '');
  const updated = Date.parse(run.updatedAt);
  return (
    run.state === 'canceled' &&
    event?.by === 'operator' &&
    event.intervention?.kind === 'work-api-cancel' &&
    operationalInterventionSchema.safeParse(event.intervention).success &&
    Number.isFinite(admission) &&
    Number.isFinite(updated) &&
    admission <= settlement &&
    settlement <= updated &&
    updated <= now
  );
}

/** DeliveryBinding is written by the exact-attempt server verifier and trusted
 * delivery observations. Worker summaries and PR-shaped refs supply no credit. */
function completedPullRequestDelivery(run: Run, now: number): boolean {
  const parsed = deliveryBindingSchema.safeParse(run.delivery);
  if (
    !parsed.success ||
    run.state !== 'finished' ||
    !run.result?.ok ||
    ['park', 'no-op', 'review'].includes(run.result.summary ?? '') ||
    run.params?.mode === 'review'
  )
    return false;
  const binding = parsed.data;
  const admission = Date.parse(run.createdAt);
  const settlement = Date.parse(runTerminalAt(run) ?? '');
  const observation = Date.parse(binding.observedAt);
  const updated = Date.parse(run.updatedAt);
  if (
    binding.runId !== run.runId ||
    binding.state !== 'complete' ||
    binding.mergeCommit === undefined ||
    !Number.isFinite(admission) ||
    !Number.isFinite(settlement) ||
    !Number.isFinite(observation) ||
    !Number.isFinite(updated) ||
    settlement < admission ||
    settlement > updated ||
    observation < admission ||
    observation > updated ||
    observation > now
  )
    return false;
  return true;
}

export interface LifecycleMetricRecords {
  readonly recentRuns: readonly Run[];
  readonly liveRuns: readonly Run[];
  readonly outstandingOutbox: readonly OutboxEntry[];
  readonly complete: boolean;
}

export interface LifecycleMetricRead {
  readonly since: string;
  readonly until: string;
}

export function validateLifecycleMetricRead(input: LifecycleMetricRead): void {
  if (
    !Number.isFinite(Date.parse(input.since)) ||
    !Number.isFinite(Date.parse(input.until)) ||
    input.since > input.until
  )
    throw new Error('Invalid lifecycle metric read bounds');
}

/** Bounded maintenance and the full lifecycle export use the same terminal
 * clock and positive execution-exit predicate. Child sessions never enter it. */
export function projectExecutorExits(runs: readonly Run[], observedAt: string) {
  const now = Date.parse(observedAt);
  if (!Number.isFinite(now)) throw Error('Invalid observation clock');
  const since = now - LIFECYCLE_METRICS_WINDOW_SECONDS * 1000;
  const byId = new Map<string, Run>();
  for (const run of runs) {
    const prior = byId.get(run.runId);
    if (!prior || run.updatedAt >= prior.updatedAt) byId.set(run.runId, run);
  }
  const cohort = [...byId.values()].filter((run) => {
    const terminal = Date.parse(runTerminalAt(run) ?? '');
    return !isLive(run.state) && terminal >= since && terminal <= now;
  });
  return {
    observedAt,
    windowSeconds: LIFECYCLE_METRICS_WINDOW_SECONDS as 3600,
    providers: PIPELINES.map((pipeline) => {
      const terminal = cohort.filter(
        (run) =>
          (PIPELINES.find((p) => p === run.pipeline) ?? 'unknown') === pipeline,
      );
      const observed = terminal.filter((run) =>
        hasObservedExecutionExit(run, observedAt),
      ).length;
      return {
        pipeline,
        terminal: terminal.length,
        observed,
        unknown: terminal.length - observed,
      };
    }),
  };
}

/** Rolling-window GAUGES derived from durable identities, never process-local
 * counters. Repeated exports and HTTP/idempotency retries do not add events.
 * Completeness means untruncated reads, not a cross-query atomic snapshot. */
export async function lifecycleMetricSnapshot(
  records: LifecycleMetricRecords,
  observedAt: string,
  cooldowns: Readonly<Record<string, unknown>> = {},
  holds: ReviewQueueHolds = {},
) {
  const now = Date.parse(observedAt);
  if (!Number.isFinite(now)) throw new Error('Invalid observation clock');
  const since = now - LIFECYCLE_METRICS_WINDOW_SECONDS * 1_000;
  const registry = new Registry();
  const gauges = new Map<keyof typeof HELP, Gauge>();
  function gauge(
    name: keyof typeof HELP,
    value: number,
    labels?: Record<string, string>,
  ) {
    let metric = gauges.get(name);
    if (metric === undefined) {
      metric = new Gauge({
        name: `lcars_product_${name}`,
        help: HELP[name],
        labelNames: labels ? Object.keys(labels) : [],
        registers: [registry],
      });
      gauges.set(name, metric);
    }
    if (labels) metric.set(labels, value);
    else metric.set(value);
  }
  gauge('snapshot_complete', records.complete ? 1 : 0);
  gauge('snapshot_observed_timestamp_seconds', now / 1_000);
  gauge('snapshot_records', records.recentRuns.length, { feed: 'recent_runs' });
  gauge('snapshot_records', records.liveRuns.length, { feed: 'live_runs' });
  gauge('snapshot_records', records.outstandingOutbox.length, {
    feed: 'outstanding_outbox',
  });
  if (records.complete) {
    // A live run may also be recent. Keep one durable identity, using the
    // newest observed revision if a transition raced the separate queries.
    const byId = new Map<string, Run>();
    for (const run of [...records.recentRuns, ...records.liveRuns]) {
      const previous = byId.get(run.runId);
      if (previous === undefined || run.updatedAt >= previous.updatedAt)
        byId.set(run.runId, run);
    }
    for (const entry of projectQueuedBacklog(
      [...byId.values()],
      observedAt,
      cooldowns,
      holds,
    )) {
      const labels = { pipeline: entry.pipeline };
      gauge('provider_wait_runs', entry.providerWaitRuns, labels);
      gauge('review_turn_wait_runs', entry.reviewTurnWaitRuns, labels);
      gauge('oldest_queued_seconds', entry.oldestQueuedSeconds, labels);
      gauge(
        'oldest_queued_review_seconds',
        entry.oldestQueuedReviewSeconds,
        labels,
      );
      gauge(
        'oldest_queued_background_seconds',
        entry.oldestQueuedBackgroundSeconds,
        labels,
      );
    }
    const inWindow = (at: string | undefined) =>
      at !== undefined && Date.parse(at) >= since && Date.parse(at) <= now;
    const pipelineFor = (run: Run) =>
      PIPELINES.find((pipeline) => pipeline === run.pipeline) ?? 'unknown';
    const providerStarted = (run: Run) => {
      const start = Date.parse(run.queue?.providerProcessStartedAt ?? '');
      const claim = Date.parse(run.queue?.claimedAt ?? '');
      const admission = Date.parse(run.createdAt);
      return (
        Number.isFinite(start) &&
        Number.isFinite(claim) &&
        Number.isFinite(admission) &&
        start >= claim &&
        start >= admission &&
        start <= now
      );
    };
    // This cohort concerns admitted Run generations, not every task touched or
    // first-ever task admission. Count one canonical identity across pipelines.
    const admittedRuns = [...byId.values()].filter((run) =>
      inWindow(run.createdAt),
    );
    const admittedTasks = new Set(admittedRuns.map((run) => taskKey(run.task)));
    const replyTasks = new Set(
      admittedRuns
        .filter((run) => hasRequestIntervention(run, now, 'work-api-reply'))
        .map((run) => taskKey(run.task)),
    );
    const cancelTasks = new Set(
      admittedRuns
        .filter((run) => hasCancelIntervention(run, now))
        .map((run) => taskKey(run.task)),
    );
    const redispatchTasks = new Set(
      admittedRuns
        .filter((run) =>
          hasRequestIntervention(run, now, 'work-api-redispatch'),
        )
        .map((run) => taskKey(run.task)),
    );
    const intervenedTasks = new Set([
      ...replyTasks,
      ...cancelTasks,
      ...redispatchTasks,
    ]);
    gauge('admitted_tasks_window', admittedTasks.size);
    for (const [kind, tasks] of [
      ['work-api-reply', replyTasks],
      ['work-api-cancel', cancelTasks],
      ['work-api-redispatch', redispatchTasks],
      ['any', intervenedTasks],
    ] as const)
      gauge('intervened_tasks_window', tasks.size, { kind });
    gauge(
      'task_intervention_unknown_window',
      admittedTasks.size - intervenedTasks.size,
    );
    for (const { pipeline, eligible, ...outcomes } of projectSessionReuse(
      [...byId.values()],
      observedAt,
    ).providers) {
      gauge('session_eligible_window', eligible, { pipeline });
      for (const [outcome, count] of Object.entries(outcomes))
        gauge('session_reuse_window', count, { pipeline, outcome });
    }
    for (const pipeline of PIPELINES) {
      const runs = [...byId.values()].filter(
        (run) => pipelineFor(run) === pipeline,
      );
      const admitted = runs.filter((run) => inWindow(run.createdAt));
      const replyInterventions = admitted.filter((run) =>
        hasRequestIntervention(run, now, 'work-api-reply'),
      );
      gauge('reply_interventions_window', replyInterventions.length, {
        pipeline,
      });
      const redispatchInterventions = admitted.filter((run) =>
        hasRequestIntervention(run, now, 'work-api-redispatch'),
      );
      gauge('redispatch_interventions_window', redispatchInterventions.length, {
        pipeline,
      });
      const claimed = runs.filter((run) => inWindow(run.queue?.claimedAt));
      const terminal = runs.filter(
        (run) => !isLive(run.state) && inWindow(runTerminalAt(run)),
      );
      // by=operator also covers automated anchor closure and provider switches.
      // Only the authenticated ingress's typed durable fact earns credit.
      const interventions = terminal.filter((run) =>
        hasCancelIntervention(run, now),
      );
      gauge('operational_interventions_window', interventions.length, {
        pipeline,
        kind: 'work-api-cancel',
      });
      const live = runs.filter((run) => isLive(run.state));
      gauge('admitted_window', admitted.length, { pipeline });
      gauge(
        'auto_retries_window',
        admitted.filter((run) => run.requestSource === 'auto-retry').length,
        { pipeline },
      );
      gauge('claims_window', claimed.length, { pipeline });
      const started = runs.filter(
        (run) =>
          providerStarted(run) && inWindow(run.queue?.providerProcessStartedAt),
      );
      const providerStartCandidates = runs.filter(
        (run) =>
          inWindow(run.queue?.providerProcessStartedAt) ||
          (inWindow(run.queue?.claimedAt) && !providerStarted(run)),
      );
      gauge('provider_starts_window', started.length, { pipeline });
      const exited = terminal.filter((run) =>
        hasObservedExecutionExit(run, observedAt),
      );
      gauge('executor_exit_observed_window', exited.length, { pipeline });
      gauge('executor_exit_candidates_window', terminal.length, { pipeline });
      gauge(
        'terminal_clock_unknown_window',
        runs.filter(
          (run) =>
            !isLive(run.state) &&
            inWindow(run.updatedAt) &&
            !Number.isFinite(Date.parse(runTerminalAt(run) ?? '')),
        ).length,
        { pipeline },
      );
      for (const state of [
        'pending',
        'running',
        'finished',
        'canceled',
        'lost',
      ] as const) {
        if (isLive(state)) continue;
        gauge(
          'settled_window',
          terminal.filter((run) => run.state === state).length,
          { pipeline, state },
        );
      }
      for (const state of ['queued', 'claimed', 'unclassified'] as const) {
        gauge(
          'live_runs',
          live.filter((run) => (run.queue?.state ?? 'unclassified') === state)
            .length,
          { pipeline, state },
        );
      }
      const reviewStages = {
        queued: 0,
        claimed: 0,
        'provider-start-recorded': 0,
        unclassified: 0,
      };
      for (const run of live) {
        if (run.params?.['mode'] !== 'review') continue;
        switch (run.queue?.state) {
          case 'queued':
            reviewStages.queued++;
            break;
          case 'claimed':
            reviewStages[
              providerStarted(run) ? 'provider-start-recorded' : 'claimed'
            ]++;
            break;
          default:
            reviewStages.unclassified++;
        }
      }
      for (const [stage, count] of Object.entries(reviewStages))
        gauge('live_review_runs', count, { pipeline, stage });
      // Queued capacity waits deliberately do not expire execution leases.
      gauge(
        'silent_loss_runs',
        live.filter(
          (run) =>
            run.queue?.state !== 'queued' &&
            Date.parse(run.leaseExpiresAt) + 300_000 < now,
        ).length,
        { pipeline },
      );
      const finished = terminal.filter((run) => run.state === 'finished');
      const completedDeliveries = finished.filter((run) =>
        completedPullRequestDelivery(run, now),
      );
      for (const stage of [
        'admission_to_queue',
        'queue_to_claim',
        'claim_to_provider_start',
        'admission_to_completed_pr_delivery',
      ] as const) {
        const candidates =
          stage === 'admission_to_queue'
            ? runs.filter((run) => {
                const dispatched = run.events.find(
                  (event) => event.by === 'dispatch',
                )?.at;
                return (
                  inWindow(dispatched) ||
                  (dispatched === undefined &&
                    run.queue !== undefined &&
                    inWindow(run.createdAt))
                );
              })
            : stage === 'queue_to_claim'
              ? claimed
              : stage === 'claim_to_provider_start'
                ? providerStartCandidates
                : finished;
        const durations: number[] = [];
        for (const run of candidates) {
          const dispatched = run.events.find(
            (event) => event.by === 'dispatch',
          )?.at;
          const start =
            stage === 'admission_to_queue'
              ? run.createdAt
              : stage === 'admission_to_completed_pr_delivery'
                ? (run.startAt ?? run.createdAt)
                : stage === 'queue_to_claim'
                  ? dispatched !== undefined &&
                    run.startAt !== undefined &&
                    Date.parse(run.startAt) > Date.parse(dispatched)
                    ? run.startAt
                    : dispatched
                  : run.queue?.claimedAt;
          const end =
            stage === 'admission_to_queue'
              ? dispatched
              : stage === 'queue_to_claim'
                ? run.queue?.claimedAt
                : stage === 'claim_to_provider_start'
                  ? run.queue?.providerProcessStartedAt
                  : run.delivery?.observedAt;
          const seconds =
            start === undefined || end === undefined
              ? NaN
              : (Date.parse(end) - Date.parse(start)) / 1_000;
          if (
            Number.isFinite(seconds) &&
            seconds >= 0 &&
            (stage !== 'claim_to_provider_start' || providerStarted(run)) &&
            (stage !== 'admission_to_completed_pr_delivery' ||
              completedPullRequestDelivery(run, now))
          )
            durations.push(seconds);
        }
        for (const bound of BUCKETS)
          gauge(
            'latency_window_samples',
            durations.filter((seconds) => seconds <= bound).length,
            { pipeline, stage, upper_bound_seconds: String(bound) },
          );
        gauge('latency_window_samples', durations.length, {
          pipeline,
          stage,
          upper_bound_seconds: '+Inf',
        });
        gauge('latency_window_observations', durations.length, {
          pipeline,
          stage,
        });
        gauge(
          'latency_window_duration_seconds',
          durations.reduce((sum, seconds) => sum + seconds, 0),
          { pipeline, stage },
        );
        gauge('latency_window_unknown', candidates.length - durations.length, {
          pipeline,
          stage,
        });
      }
      gauge('completed_pr_delivery_window', completedDeliveries.length, {
        pipeline,
      });
      for (const outcome of OUTCOMES) {
        gauge(
          'reported_outcome_window',
          finished.filter((run) => {
            const summary = run.result?.summary;
            const category =
              OUTCOMES.find(
                (value) => value !== 'other' && value === summary,
              ) ?? 'other';
            return category === outcome;
          }).length,
          { pipeline, outcome },
        );
      }
      // Only the authenticated server spawn clock proves provider start.
      // Claims/heartbeats/result.ok are not spawn, evidence, merge or cost.
      // Only this finished cohort's trusted completed PR bindings remove
      // useful-outcome unknowns; unsupported deliverable kinds stay unknown.
      for (const [measurement, count] of [
        [
          'provider_start',
          providerStartCandidates.filter((run) => !providerStarted(run)).length,
        ],
        ['executor_exit', terminal.length - exited.length],
        ['verified_evidence', finished.length],
        ['useful_outcome', finished.length - completedDeliveries.length],
        ['operational_intervention', terminal.length - interventions.length],
        ['reply_intervention', admitted.length - replyInterventions.length],
        [
          'redispatch_intervention',
          admitted.length - redispatchInterventions.length,
        ],
        ['human_touch', terminal.length],
        ['cost', finished.length],
      ] as const)
        gauge('measurement_unknown_window', count, { pipeline, measurement });
    }
    const outbox = [
      ...new Map(
        records.outstandingOutbox.map((entry) => [entry.entryId, entry]),
      ).values(),
    ];
    for (const kind of [
      'dispatch-run',
      'report-outcome',
      'monitor-delivery',
      'agent-event',
      'event-resume',
      'reply-resume',
      'wait-for-agent',
    ] as const) {
      const entries = outbox.filter((entry) => entry.kind === kind);
      for (const state of ['pending', 'leased', 'failed'] as const)
        gauge(
          'outbox_entries',
          entries.filter((entry) => entry.state === state).length,
          { kind, state },
        );
      // Age is a liveness signal for entries the drain can still deliver. A
      // dead-lettered `failed` entry is counted above but never ages this
      // gauge: it has no further transition, so it would pin the age forever.
      gauge(
        'outbox_oldest_seconds',
        Math.max(
          0,
          ...entries
            .filter((entry) => entry.state !== 'failed')
            .map((entry) => (now - Date.parse(entry.createdAt)) / 1_000),
        ),
        { kind },
      );
      // A claim/expired-lease recovery is not an actual delivery failure.
      gauge(
        'outbox_recorded_delivery_failures',
        entries.reduce((sum, entry) => sum + (entry.deliveryFailures ?? 0), 0),
        { kind },
      );
    }
  }
  return {
    observedAt,
    windowSeconds: LIFECYCLE_METRICS_WINDOW_SECONDS as 3600,
    complete: records.complete,
    prometheus: await registry.metrics(),
  };
}
