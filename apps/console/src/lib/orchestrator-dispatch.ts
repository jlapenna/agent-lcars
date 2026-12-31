import { parseRunGeneration } from '@agent-lcars/dispatch-contracts';
import { logger } from '@agent-lcars/logging';
import {
  agentDependencyEntryId,
  agentEventIdOf,
  deliveryBindingSchema,
  isRefusal,
  isWorkAnchor,
  type LeasedOutboxEntry,
  MAX_AUTO_RETRIES,
  MAX_PROVIDER_WAITS,
  type Orchestrator,
  type OrchestratorStore,
  OUTBOX_LEASE_MS,
  PLACEMENT_WAIT_EXCEEDED_NOTE,
  PULL_REQUEST_WORK_PARAM,
  REVIEW_SUPERSEDED_SUMMARY,
  type Run,
  type Task,
  taskKey,
} from '@agent-lcars/orchestrator';
import {
  type AgentEvent,
  isSourceManagedWork,
  storedClawWorkSpec,
  storedWorkPayloadSchema,
  workAgentEvent,
} from '@agent-lcars/work';
import { deriveItemState, latestRun } from '@agent-lcars/work/derive';

import {
  defaultAgentEventPublisher,
  routeAgentEvent as routeAgentEventDefault,
} from './agent-event-routing';
import { agentEventSubscriptionStore } from './agent-event-store';
import {
  type AnchorTarget,
  anchorTarget,
  resolveNativeTarget,
} from './anchor-target';
import { agentFleetLogin, consoleUrl } from './deployment';
import { publishFleetTriage } from './fleet-triage-publish';
import { recordTriagePublication } from './fleet-triage-work';
import { loadGithubAnchorLifecycle } from './github-anchor-lifecycle';
import type { DispatchTokenProvider } from './github-app-tokens';
import {
  createGithubClient,
  type GithubHttpError,
  isGithubHttpError,
} from './github-client';
import { admitHandoffSummary } from './handoff-summary-work';
import { issueReferenceForTask } from './issue-trackers';
import { deliverLinearOutcome } from './linear-outcome';
import { publishLinearState } from './linear-state';
import {
  deliverOutcomeWebhook as deliverOutcomeWebhookDefault,
  outcomeWebhookFor,
  type OutcomeWebhookPayload,
} from './outcome-webhook';
import {
  deliveryCorrectionAuthorized,
  observeGithubDelivery,
  readGithubIntakePermission,
} from './ready-delivery';
import { admitWaitingReply, type ReplyResumeDeps } from './reply-resume';
import {
  admitWorkEventResume,
  queueWorkEventResume,
  type WorkEventResumeDeps,
} from './work-event-resume';
import { sessionSelection, workSession } from './work-resume-session';
import { notifySlack, SLACK_PRINCIPAL } from './work-slack';

/**
 * The outbox drain: turns `@agent-lcars/orchestrator` decisions into real
 * GitHub effects. The orchestrator itself never does I/O beyond its own
 * store (see `libs/orchestrator/src/orchestrator.ts`) - it only records
 * that a run should be dispatched or that its outcome should be reported,
 * as a durable outbox entry. This module is the worker that drains that
 * outbox: it makes each run claimable by QueueExecutor and posts the outcome
 * back to an issue as a comment.
 *
 * Nothing here is durable itself - `store.claimPendingOutbox` /
 * `store.settleOutbox` own that. A failed GitHub call just leaves its entry
 * `pending` for a later `drainOutbox` call to retry, with exponential
 * backoff between attempts (`OUTBOX_BACKOFF_BASE_MS`/`_CAP_MS`) until it has
 * been failing for `OUTBOX_RETIRE_AFTER_MS` -- past that it is retired
 * (`failed`) rather than retried forever (#1548, and its own follow-up: a
 * bound keyed on claim *count* rather than failure *time* let normal fleet
 * traffic -- dispatches and completions each trigger a drain (#1799: true
 * of every mutating route including this one's own completion handler,
 * `runs-router.ts`'s `complete`), on top of the 5-minute maintenance tick --
 * burn through it in minutes during a transient GitHub outage, which is a
 * worse failure than the one being fixed).
 *
 * Every GitHub call resolves its bearer token per-repo through `tokens`
 * (see `github-app-tokens.ts`) rather than a single ambient token, so a
 * dispatch or outcome comment against a foreign repo can use a token
 * actually scoped there.
 *
 * A `report-outcome` entry old enough to be considered stale
 * (`OUTBOX_STALE_REPORT_AGE_MS`) is additionally checked against its
 * anchor issue/PR before delivery: if the anchor has since closed, the
 * entry is retired instead of delivered. This is a maintainer decision
 * about outward-facing delivery (#1548's backlog release should not spam
 * resolved issues with days-old outcome reports), not a technical
 * constraint -- see `isAnchorOpen`/`handleReportOutcome` below.
 */

/** Why a fallback attempt replaced its predecessor, as the outcome comment says it. */
const FALLBACK_TRIGGER_TEXT: Record<
  NonNullable<NonNullable<Run['providerFallback']>['trigger']>['reason'],
  string
> = {
  'provider-limit': 'provider limit',
  'provider-cooldown': 'provider limit',
  'agent-timeout': 'timeout',
  'agent-failed': 'agent failure',
  'queue-stall': 'run waited unclaimed',
};

/**
 * Bounds how long a single outbox entry may keep failing actual delivery
 * attempts, measured from the first one (`OutboxEntry.firstFailedAt`),
 * before it is retired (`failed`) instead of released back to `pending`
 * (#1548 follow-up). Deliberately a *time* budget, not a claim-count one:
 * drains fire on every dispatch and completion in addition to the
 * 5-minute maintenance tick (#1799 closed the one gap in that: the
 * direct-runner completion route used to settle a run's outcome without
 * ever draining it, so its own outcome comment wasn't actually covered by
 * this "completions drain too" reasoning until then), so a count-based
 * budget (the original version of this fix used `attempts >= 20`) can be
 * exhausted by ordinary fleet traffic within minutes of a transient
 * GitHub outage or a bout of rate-limiting -- turning something that
 * should just clear on its own into a permanently lost dispatch or
 * outcome report, which is worse than the unbounded-retry bug this PR
 * fixes (#1548's own backlog: one entry reached 485 attempts over six
 * days with no bound at all).
 *
 * 72 hours (three days) is comfortably longer than any plausible GitHub
 * outage or rate-limit episode (these clear in minutes to low hours, not
 * days) while still being well short of the six-day backlog #1548
 * produced, so an entry that is *actually* dead -- not just caught in a
 * passing outage -- still gets retired instead of accumulating forever.
 * Paired with `OUTBOX_BACKOFF_CAP_MS` below, an entry failing for the
 * entire window gets on the order of 100-150 real delivery attempts, not
 * thousands.
 */
export const OUTBOX_RETIRE_AFTER_MS = 72 * 60 * 60 * 1000;

/**
 * Backoff between delivery attempts for a failing outbox entry (#1548
 * follow-up), so the fast dispatch/completion drain cadence doesn't
 * hammer an entry that is currently failing -- only the slower, steadier
 * reconcile heartbeat (or a drain that happens to land after backoff has
 * elapsed) gets to retry it. Doubles per consecutive delivery failure
 * (`OutboxEntry.deliveryFailures`) starting at one minute, capped at 30
 * minutes -- deliberately the same as the reconcile interval, so once an
 * entry's backoff has ramped all the way up it settles into being retried
 * roughly once per reconcile pass, no faster, regardless of how much
 * dispatch/completion traffic happens in between.
 */
export const OUTBOX_BACKOFF_BASE_MS = 60_000;
export const OUTBOX_BACKOFF_CAP_MS = 30 * 60_000;

/** Bounds when a `report-outcome` entry is old enough to pay for an extra
 *  GitHub lookup (`isAnchorOpen`) before delivery, checking whether its
 *  anchor issue/PR is still open. A run's outcome normally lands within
 *  minutes of completion -- the very next drain cycle after `decide.ts`
 *  writes the entry -- so an entry below this age is virtually never a
 *  stale backlog item, and charging every single delivery an extra API
 *  call just to cover that near-impossible case would be pure overhead.
 *  24 hours is deliberately generous headroom above "minutes": comfortably
 *  clear of a transient drain pause, a burst of claim contention, or a
 *  brief GitHub outage, while still catching entries anywhere near the
 *  multi-day backlog #1548 actually produced (up to six days old) long
 *  before they would otherwise reach delivery. */
export const OUTBOX_STALE_REPORT_AGE_MS = 24 * 60 * 60 * 1000;

/**
 * How long a waiting delivery monitor sleeps between unprompted GitHub reads.
 * The App's `pull_request`, `pull_request_review`, `pull_request_review_thread`
 * and `check_run` webhooks wake the entry the moment its PR changes
 * (`wakeDeliveryMonitor`), so this clock only covers a dropped webhook.
 */
export const DELIVERY_MONITOR_FALLBACK_MS = 60 * 60_000;

export interface DispatchDeps {
  reconcileWorkflows?: (workId: string) => Promise<void>;
  store: OrchestratorStore;
  orchestrator: Orchestrator;
  /** Resolves the bearer token to use for a given repo's GitHub calls. */
  tokens: DispatchTokenProvider;
  /** Injectable for tests; defaults to the ambient `fetch`. */
  fetchImpl?: typeof fetch;
  /** Injectable GitHub REST root; defaults to the production API. */
  githubApiBaseUrl?: string;
  /** Injectable for deterministic lease tests; defaults to wall-clock UTC. */
  now?: () => string;
  /** Injectable for tests; defaults to the real signed webhook POST
   *  (`./outcome-webhook`'s `deliverOutcomeWebhook`). */
  deliverOutcomeWebhook?: typeof deliverOutcomeWebhookDefault;
  /** Injectable for tests; defaults to the subscription router
   *  (`./agent-event-routing`'s `routeAgentEvent`). */
  routeAgentEvent?: (event: AgentEvent) => Promise<unknown>;
  /** Session telemetry for an event-resume run to continue its Work's own
   *  conversation (`admitWorkEventResume`); absent, it starts fresh. */
  sessionDocsForRuns?: WorkEventResumeDeps['sessionDocsForRuns'];
  /** Whether a parked run still waits for its form to be answered. */
  awaitingForm?: ReplyResumeDeps['awaitingForm'];
}

export interface DrainOutboxResult {
  /** runIds whose worker workflow was successfully dispatched. */
  dispatched: string[];
  /** runIds whose outcome comment was successfully posted. */
  reported: string[];
  failed: { entryId: string; error: string }[];
}

/**
 * Claims up to `limit` available outbox entries and attempts to deliver each.
 * Never throws: every handled entry is either settled (`done`), retired
 * (`failed`, once it has been failing for `OUTBOX_RETIRE_AFTER_MS`), or
 * explicitly released (`pending`, with backoff -- see
 * `OUTBOX_BACKOFF_BASE_MS`/`_CAP_MS`) with its failure recorded and logged.
 * If the process itself dies, the durable lease expires so a later
 * invocation can retry it.
 *
 * #1548: earlier versions stopped the whole drain on the first failure, on
 * the theory that continuing would just let this same invocation immediately
 * reclaim the entry it had just failed and burn its whole `limit` budget
 * retrying it. That protection came at the cost of blocking every *other*
 * pending entry too -- for six days, fleet-wide, since the claim query has
 * no ordering and kept handing drains the same unlucky entries first. The
 * fix keeps the original protection (`failedThisDrain` excludes an entry
 * this invocation already failed from being reclaimed within the same
 * call) without the collateral damage: the loop now keeps going, so every
 * *other* pending entry still gets its fair attempt this invocation.
 */
export async function drainOutbox(
  deps: DispatchDeps,
  limit?: number,
): Promise<DrainOutboxResult> {
  const result: DrainOutboxResult = {
    dispatched: [],
    reported: [],
    failed: [],
  };
  const failedThisDrain = new Set<string>();

  // Claim immediately before delivery, not as one upfront batch. Otherwise a
  // slow first GitHub call can consume the leases of later entries before
  // their first attempt, allowing another drain to recover them while this
  // invocation still intends to deliver them.
  for (let claimed = 0; claimed < (limit ?? 10); claimed += 1) {
    const claimedAt = now(deps);
    const [entry] = await deps.store.claimPendingOutbox({
      limit: 1,
      now: claimedAt,
      leaseExpiresAt: new Date(
        Date.parse(claimedAt) + OUTBOX_LEASE_MS,
      ).toISOString(),
      excludeEntryIds: failedThisDrain,
    });
    if (entry === undefined) break;

    const failuresBefore = result.failed.length;
    try {
      if (entry.kind === 'publish-issue-start') {
        await publishLinearState(
          deps.store,
          entry.runId,
          'started',
          deps.fetchImpl,
        );
        await settleClaim(deps, entry, 'done');
      } else if (entry.kind === 'publish-triage') {
        await publishFleetTriage(deps.store, entry);
        await settleClaim(deps, entry, 'done');
      } else if (entry.kind === 'admit-handoff-summary') {
        const source = await deps.store.readRun(entry.runId);
        if (source === undefined)
          throw new Error(`Missing handoff source: ${entry.runId}`);
        await admitHandoffSummary(deps, source);
        await settleClaim(deps, entry, 'done');
      } else if (entry.kind === 'dispatch-run') {
        await handleDispatchRun(deps, entry, result);
      } else if (entry.kind === 'monitor-delivery') {
        await handleMonitorDelivery(deps, entry);
      } else if (entry.kind === 'agent-event') {
        await handleAgentEvent(deps, entry);
      } else if (entry.kind === 'wait-for-agent') {
        await handleAgentDependency(deps, entry);
      } else if (entry.kind === 'event-resume') {
        await handleEventResume(deps, entry);
      } else if (entry.kind === 'reply-resume') {
        const outcome = await admitWaitingReply(deps, entry.task);
        logger.info(
          'agent-lcars: waiting reply for %s: %s',
          taskKey(entry.task),
          outcome,
        );
        await settleClaim(deps, entry, 'done');
      } else {
        await handleReportOutcome(deps, entry, result);
      }
    } catch (error) {
      await settleRetryableFailureQuietly(deps, entry, result, error);
    }
    // Excluded from this invocation's remaining claims only -- not stopped
    // entirely -- so forward progress continues on every other pending
    // entry. A later, separate `drainOutbox` call is free to reclaim it. A
    // delivery monitor that observed its PR still waiting is not a failure,
    // but it was released `pending` the same way and is excluded alike.
    if (
      result.failed.length > failuresBefore ||
      entry.kind === 'monitor-delivery'
    ) {
      failedThisDrain.add(entry.entryId);
    }
  }

  return result;
}

/** A durable lightweight wait, not a failed worker or a second capacity ledger.
 * A PR that is readable and still waiting is re-released on the fallback
 * clock with its failure history cleared, for as long as it takes. Evidence
 * that cannot be read at all -- an unreadable PR, a GitHub outage, a
 * schema change -- throws into `drainOutbox`'s ordinary retryable-failure
 * path: logged, backed off, and retired (`failed`) once it has been failing
 * for `OUTBOX_RETIRE_AFTER_MS`, exactly like every other outbox kind, rather
 * than polling an unreadable PR forever. Every mutation rechecks Task+Run
 * fencing. */
async function handleMonitorDelivery(
  deps: DispatchDeps,
  entry: LeasedOutboxEntry,
): Promise<void> {
  const run = await deps.store.readRun(entry.runId);
  const task =
    run === undefined ? undefined : (await deps.store.readTask(run.task))?.task;
  if (
    run === undefined ||
    task?.closedAt !== undefined ||
    task?.delivery?.runId !== run.runId ||
    task.delivery.state !== 'waiting' ||
    task.delivery.hold !== undefined
  ) {
    await settleClaim(deps, entry, 'done');
    return;
  }
  if (task.activeRunId !== undefined) {
    await settleClaim(deps, entry, 'pending', {
      nextAttemptAt: new Date(Date.parse(now(deps)) + 60_000).toISOString(),
      recovered: true,
    });
    return;
  }
  const observed = await observeGithubDelivery(deps, task.delivery);
  const permission =
    observed.kind === 'correction' && !deliveryCorrectionAuthorized(task, run)
      ? await readGithubIntakePermission(deps, task, run)
      : undefined;
  const decision = await deps.orchestrator.observeDelivery(
    run.runId,
    observed,
    (currentTask, currentRun) =>
      deliveryCorrectionAuthorized(currentTask, currentRun, permission),
  );
  if (
    ('refused' in decision && decision.reason === 'task-closed') ||
    (!('refused' in decision) && decision.task.delivery?.state !== 'waiting')
  ) {
    await settleClaim(deps, entry, 'done');
    return;
  }
  await settleClaim(deps, entry, 'pending', {
    nextAttemptAt: new Date(
      Date.parse(now(deps)) + DELIVERY_MONITOR_FALLBACK_MS,
    ).toISOString(),
    recovered: true,
  });
}

/**
 * Tells sessions subscribed to `lcars:work:<workId>` that the item changed
 * state (#3568). The store wrote this entry in the transaction that made the
 * change, so the transition itself never waits on routing. Routing reads the
 * key's subscriptions (one Firestore query) and publishes one message per
 * match. A failure throws into the ordinary retryable-failure path; the
 * retry reuses the entry's event id, and the router skips subscriptions it
 * already published that id for, so only the failed deliveries go out again.
 */
async function handleAgentEvent(
  deps: DispatchDeps,
  entry: LeasedOutboxEntry,
): Promise<void> {
  if (!isWorkAnchor(entry.task) || entry.itemState === undefined) {
    // Not something a retry can fix: retire it where the outbox gauge and
    // this log show it, rather than retrying it for three days.
    logger.error(
      'agent-lcars: agent-event outbox entry %s has no Work anchor or state',
      entry.entryId,
    );
    await settleClaim(deps, entry, 'failed');
    return;
  }
  if (
    entry.itemState === 'done' ||
    entry.itemState === 'failed' ||
    entry.itemState === 'canceled'
  ) {
    const child = (await deps.store.readTask(entry.task))?.task;
    const principal = storedWorkPayloadSchema.safeParse(child?.work).data
      ?.origin.principal;
    if (
      storedClawWorkSpec(child?.work) !== undefined &&
      principal?.startsWith('run:')
    ) {
      await deps.store.wakeOutbox({
        entryId: agentDependencyEntryId(principal.slice(4)),
        now: now(deps),
      });
    }
  }
  if (entry.itemState !== 'running')
    await deps.reconcileWorkflows?.(entry.task.workId);
  const event = workAgentEvent({
    workId: entry.task.workId,
    eventId: agentEventIdOf(entry),
    state: entry.itemState,
    occurredAt: entry.createdAt,
    consoleUrl: consoleUrl(),
  });
  await (deps.routeAgentEvent ?? defaultRouteAgentEvent(deps))(event);
  await settleClaim(deps, entry, 'done');
}

/** Child terminal transitions wake this entry. The fallback read covers a
 * child that finished before the parent yielded, or during this entry's lease. */
async function handleAgentDependency(
  deps: DispatchDeps,
  entry: LeasedOutboxEntry,
): Promise<void> {
  const parent = await deps.store.readRun(entry.runId);
  const workId = parent?.result?.dependencyWorkId;
  const task = (await deps.store.readTask(entry.task))?.task;
  if (
    parent === undefined ||
    workId === undefined ||
    task === undefined ||
    task.closedAt !== undefined ||
    task.runCount !== parseRunGeneration(parent.runId)
  ) {
    await settleClaim(deps, entry, 'done');
    return;
  }

  const childAnchor = { workId };
  const child = (await deps.store.readTask(childAnchor))?.task;
  const owned =
    storedClawWorkSpec(child?.work) !== undefined &&
    storedWorkPayloadSchema.safeParse(child?.work).data?.origin.principal ===
      `run:${parent.runId}`;
  const childRuns =
    child !== undefined && owned ? await deps.store.listRuns(childAnchor) : [];
  const childState =
    child !== undefined && owned
      ? deriveItemState(child, childRuns)
      : 'unavailable';

  const defer = () =>
    settleClaim(deps, entry, 'pending', {
      nextAttemptAt: new Date(Date.parse(now(deps)) + 60_000).toISOString(),
      recovered: true,
    });
  if (childState === 'running') {
    await defer();
    return;
  }

  if (!isWorkAnchor(parent.task)) {
    const open = await isAnchorOpen(deps, anchorTarget(parent));
    if (open === undefined)
      throw new Error(
        'Could not read GitHub anchor for investigator dependency',
      );
    if (!open) {
      await settleClaim(deps, entry, 'done');
      return;
    }
  }

  const childRun = latestRun(childRuns);
  const sessions = await deps
    .sessionDocsForRuns?.([parent.runId])
    .catch((error: unknown) => {
      logger.warn(
        'agent-lcars: investigator dependency %s will resume without a session: %s',
        workId,
        error,
      );
      return undefined;
    });
  const selection = sessionSelection(
    sessions,
    new Set([parent.runId]),
    parent.pipeline,
  );
  const issue = issueReferenceForTask(task) && !parent.params?.runbook;
  const native = issue ? undefined : workSession(selection);
  const outcome = await deps.orchestrator.request({
    taskId: parent.task,
    requestId: agentDependencyEntryId(parent.runId),
    requestSource: 'event',
    sessionDecision: native?.sessionDecision,
    continuation: issue
      ? {
          afterRunId: parent.runId,
          pipeline: parent.pipeline,
          crossRepo: parent.params?.crossRepo === 'true',
          ...selection,
        }
      : undefined,
    expectedDependency: { runId: parent.runId, workId },
    pipeline: parent.pipeline,
    ...(parent.priority === undefined ? {} : { priority: parent.priority }),
    params: {
      mode: 'implement',
      ...native?.params,
      ...(parent.params?.context === undefined
        ? {}
        : { context: parent.params.context }),
      ...(parent.params?.runbook === undefined
        ? {}
        : { runbook: parent.params.runbook }),
      ...(parent.params?.timeoutMinutes === undefined
        ? {}
        : { timeoutMinutes: parent.params.timeoutMinutes }),
      ...(parent.params?.[PULL_REQUEST_WORK_PARAM] === undefined
        ? {}
        : {
            [PULL_REQUEST_WORK_PARAM]: parent.params[PULL_REQUEST_WORK_PARAM],
          }),
      dependencyParentRunId: parent.runId,
      dependencyState: childState,
      ...(childRun === undefined
        ? {}
        : { dependencyChildRunId: childRun.runId }),
    },
  });
  if (isRefusal(outcome) && outcome.reason === 'task-busy') {
    await defer();
    return;
  }
  if (
    isRefusal(outcome) &&
    !['duplicate-request', 'stale-lease', 'task-closed'].includes(
      outcome.reason,
    )
  )
    throw new Error(`Dependency resume refused: ${outcome.reason}`);
  logger.info(
    'agent-lcars: investigator dependency %s for %s settled as %s',
    workId,
    parent.runId,
    childState,
  );
  await settleClaim(deps, entry, 'done');
}

/** The production router, recording Work-target events through this
 * drain's own orchestrator. */
export function defaultRouteAgentEvent(
  deps: Pick<DispatchDeps, 'orchestrator'>,
): (event: AgentEvent) => Promise<unknown> {
  return (event) =>
    routeAgentEventDefault(event, {
      store: agentEventSubscriptionStore,
      publisher: defaultAgentEventPublisher,
      resumeWork: queueWorkEventResume(deps.orchestrator),
    });
}

/**
 * Events wait on a native Work for a run to take them (#3570). The entry is
 * written when an event arrives for an idle Work, or when a run settles with
 * events waiting. Admission is one transaction that rechecks the Work: a run
 * that took it in the meantime will hand the events on when it settles, and
 * a concurrent drain that already admitted them leaves nothing to do, so
 * every outcome but a thrown error settles the entry.
 */
async function handleEventResume(
  deps: DispatchDeps,
  entry: LeasedOutboxEntry,
): Promise<void> {
  if (!isWorkAnchor(entry.task)) {
    logger.error(
      'agent-lcars: event-resume outbox entry %s has no Work anchor',
      entry.entryId,
    );
    await settleClaim(deps, entry, 'failed');
    return;
  }
  const outcome = await admitWorkEventResume(
    {
      store: deps.store,
      orchestrator: deps.orchestrator,
      ...(deps.sessionDocsForRuns === undefined
        ? {}
        : { sessionDocsForRuns: deps.sessionDocsForRuns }),
    },
    entry.task,
  );
  logger.info(
    'agent-lcars: event-resume for work %s: %s',
    entry.task.workId,
    outcome,
  );
  await settleClaim(deps, entry, 'done');
}

/** A PR webhook makes every waiting monitor bound to that PR (or repository on
 * a base-branch merge) due now. Returns the entries woken; the caller drains so
 * the observation follows at once. */
export async function wakeDeliveryMonitor(
  deps: Pick<DispatchDeps, 'store' | 'now'>,
  binding: { repo: string; number?: number },
): Promise<string[]> {
  const woken: string[] = [];
  const at = deps.now?.() ?? new Date().toISOString();
  for (const { task } of await deps.store.readWaitingDeliveryTasks(binding)) {
    if (task.delivery === undefined) continue;
    const entryId = `delivery/${task.delivery.runId}`;
    if (await deps.store.wakeOutbox({ entryId, now: at })) woken.push(entryId);
  }
  return woken;
}

/**
 * Makes the run claimable by QueueExecutor. A run whose outbox entry outlived
 * it (already settled elsewhere, or never made it past `pending`) is stale:
 * there is nothing left to enqueue, so the entry is marked done.
 */
async function handleDispatchRun(
  deps: DispatchDeps,
  entry: LeasedOutboxEntry,
  result: DrainOutboxResult,
): Promise<void> {
  const { store, orchestrator } = deps;

  const run = await store.readRun(entry.runId);
  if (run === undefined || run.state !== 'pending') {
    await settleClaim(deps, entry, 'done');
    return;
  }

  await store.enqueueRun({ runId: run.runId, now: now(deps) });
  await orchestrator.confirmDispatch(run.runId);
  if (!isWorkAnchor(run.task)) {
    await claimGithubAnchor(deps, anchorTarget(run));
  }
  await settleClaim(deps, entry, 'done');
  result.dispatched.push(run.runId);
}

/** Additive, idempotent, best-effort -- projects the two claim effects for
 *  a GitHub anchor that the fleet lane's own claim step used to perform
 *  (`.github/actions/claim-issue`, deleted in #1544/#1557 once every
 *  dispatch became console-owned): the assignee call posts the same shape
 *  GitHub's assignees endpoint expects (`POST .../assignees` with
 *  `{assignees: [<fleet login>]}`); the eyes reaction's endpoint/body
 *  (`POST .../reactions` with `{content: 'eyes'}`) matches agent-
 *  protocol.md §2, which unconditionally tells the dispatched agent to
 *  skip posting the reaction itself -- the console always does it here, at
 *  dispatch-confirm time, before the agent's turn starts. Here it is
 *  posted once, on the issue body only (not per-comment -- the console has
 *  not read any comments at this point), as the single visible
 *  acknowledgement a human watching the issue looks for right when the
 *  dispatch is confirmed. A failure here must not cost the dispatch, which
 *  has already succeeded by the time this runs. See the design spec's
 *  "Projections" note.
 *
 *  The two POSTs are independent, deliberately not sharing one `try`: both
 *  are idempotent (a repeated reaction returns the existing one; assigning
 *  an already-assigned login is a no-op), so a network-level failure on the
 *  reactions call must not skip the assignees call. Only the token fetch,
 *  which both calls need, is allowed to skip both.
 *
 *  The two calls are NOT symmetric in what a 2xx means, though (#1548):
 *  the assignees endpoint filters the requested login against repository
 *  eligibility (collaborator/push access) and silently omits an
 *  ineligible one from the returned `assignees` array rather than
 *  erroring, so a 2xx status alone does not prove the claim landed --
 *  `assigneeWasAttached` checks the body itself. The reactions endpoint
 *  has no equivalent eligibility filter to silently fail: reacting only
 *  requires read access (which the token calling this function already
 *  has, or the whole run would not exist), and its 2xx response is always
 *  the actual reaction record (created, or the caller's pre-existing one)
 *  -- there is no "not applied" reaction to keep out of a listed
 *  collection the way an ineligible assignee is kept out of the assignee
 *  collection. So its `response.ok` check is left as the sufficient
 *  success signal it always was; only the assignee path gained body
 *  verification, and both still report failure with the same
 *  `'...failed for %s#%s: %s %s'` shape. */
async function claimGithubAnchor(
  deps: DispatchDeps,
  target: AnchorTarget,
): Promise<void> {
  if (target.issue === undefined) return;
  const { repo, issue } = target;
  const [owner, name] = repo.split('/');

  let token: string;
  try {
    token = await deps.tokens.tokenFor(repo);
  } catch (error) {
    logger.error(
      'agent-lcars: claim projection failed for %s#%s:',
      repo,
      issue,
      error,
    );
    return;
  }

  const client = createGithubClient(token, {
    baseUrl: deps.githubApiBaseUrl,
    fetch: deps.fetchImpl,
  });

  try {
    await client.rest.reactions.createForIssue({
      owner,
      repo: name,
      issue_number: issue,
      content: 'eyes',
    });
  } catch (error) {
    if (isGithubHttpError(error)) {
      logger.error(
        'agent-lcars: claim projection (reaction) failed for %s#%s: %s %s',
        repo,
        issue,
        error.response.status,
        githubErrorBodyText(error.response.data),
      );
    } else {
      logger.error(
        'agent-lcars: claim projection (reaction) failed for %s#%s:',
        repo,
        issue,
        error,
      );
    }
  }

  try {
    const login = agentFleetLogin();
    const { data } = await client.rest.issues.addAssignees({
      owner,
      repo: name,
      issue_number: issue,
      assignees: [login],
    });
    if (!assigneeWasAttached(data, login)) {
      // GitHub returns 2xx here even when the login lacks push access to
      // the repository (not a collaborator, not assignable) -- it just
      // silently omits it from the response's `assignees` array instead of
      // erroring. `response.ok` alone cannot tell a real claim from a
      // silent no-op; see `assigneeWasAttached`'s doc comment.
      logger.error(
        'agent-lcars: claim projection (assignee) silently dropped for ' +
          '%s#%s: %s was not added to the assignees list -- likely not ' +
          'assignable on this repository (missing push access)',
        repo,
        issue,
        login,
      );
    }
  } catch (error) {
    if (isGithubHttpError(error)) {
      logger.error(
        'agent-lcars: claim projection (assignee) failed for %s#%s: %s %s',
        repo,
        issue,
        error.response.status,
        githubErrorBodyText(error.response.data),
      );
    } else {
      logger.error(
        'agent-lcars: claim projection (assignee) failed for %s#%s:',
        repo,
        issue,
        error,
      );
    }
  }
}

/** GitHub's `POST .../issues/{n}/assignees` returns 2xx even when the
 *  requested login lacks push access to the repository -- rather than
 *  erroring, it silently drops the login from the returned issue's
 *  `assignees` array. A bare `response.ok` check therefore cannot
 *  distinguish a real claim from a silent no-op; the response body is the
 *  only signal. Confirmed in production: canary run on
 *  jlapenna/sync-padd#89 (2026-08-27) -- the reaction landed, the assignee
 *  never attached, `agent-lcars-bot` had `permission: none` on that repo,
 *  and the 2xx status meant nothing was logged (issue #1548). Returns
 *  `false` (never throws) for a body that isn't the expected shape, so a
 *  malformed or empty response is treated the same as "not confirmed"
 *  rather than crashing this best-effort projection. */
function assigneeWasAttached(body: unknown, login: string): boolean {
  const assignees =
    typeof body === 'object' && body !== null && 'assignees' in body
      ? (body as { assignees: unknown }).assignees
      : undefined;
  if (!Array.isArray(assignees)) return false;
  return assignees.some(
    (a: unknown) =>
      typeof a === 'object' &&
      a !== null &&
      'login' in a &&
      (a as { login: unknown }).login === login,
  );
}

/** Posts the run's outcome onward as an issue comment. */
async function handleReportOutcome(
  deps: DispatchDeps,
  entry: LeasedOutboxEntry,
  result: DrainOutboxResult,
): Promise<void> {
  const { store, tokens } = deps;

  const run = await store.readRun(entry.runId);
  if (run === undefined) {
    // The report-outcome entry is always applied atomically alongside the
    // run's own settlement (see decide.ts's reportResult/cancelRun/
    // expireLease), so this should not happen. Guard it anyway rather than
    // throw: leave the entry for a later drain in case of a transient
    // read issue.
    await settleRetryableFailure(
      deps,
      entry,
      result,
      `no such run: ${entry.runId}`,
    );
    return;
  }

  // Failure guidance is selected at delivery time: a later request may
  // already have progressed or finished while this report waited in outbox.
  const history =
    run.providerFallback !== undefined ||
    (run.state === 'finished' && run.result?.ok === false)
      ? await store.listRuns(run.task)
      : [];
  const fallbackSuccessor = history.find(
    (candidate) =>
      candidate.requestSource === 'provider-fallback' &&
      candidate.providerFallback?.fromRunId === run.runId,
  );
  const latestSubsequentRun = history
    .filter((candidate) => isLaterRun(candidate, run))
    .sort(
      (a, b) =>
        (parseRunGeneration(b.runId) ?? 0) - (parseRunGeneration(a.runId) ?? 0),
    )[0];

  // Native delivery needs the task payload. GitHub delivery only reads the
  // task for lost-run guidance.
  const task =
    isWorkAnchor(run.task) || run.state === 'lost'
      ? (await store.readTask(run.task))?.task
      : undefined;
  if (task !== undefined && isSourceManagedWork(task.work)) {
    await settleClaim(deps, entry, 'done');
    result.reported.push(run.runId);
    return;
  }
  if (isWorkAnchor(run.task)) {
    let native;
    try {
      native = resolveNativeTarget(run.task, task);
    } catch (error) {
      await settleClaim(deps, entry, 'done');
      recordPermanentFailure(entry, result, error);
      return;
    }
    await deliverNativeOutcome(
      deps,
      entry,
      run,
      native,
      result,
      fallbackSuccessor,
      latestSubsequentRun,
    );
    return;
  }
  const target = run.task;

  // #1548's fix (fairness + the attempt cap above) means deploying it
  // releases a backlog of report-outcome entries up to six days old across
  // several repos. Delivering all of them regardless would post outcome
  // comments onto issues/PRs a human has since closed -- noise on
  // something already resolved. Maintainer decision: only pay for the
  // anchor lookup once an entry is old enough that it could plausibly be
  // part of that backlog (see `OUTBOX_STALE_REPORT_AGE_MS`), and only
  // retire it if the anchor is confirmed closed.
  if (isStaleReport(entry, deps)) {
    const anchorOpen = await isAnchorOpen(deps, target);
    if (anchorOpen === false) {
      await settleClaim(deps, entry, 'failed');
      const message = `anchor ${target.repo}#${target.issue} is closed; retiring stale outcome report`;
      result.failed.push({ entryId: entry.entryId, error: message });
      logOutboxFailure(entry, message, 'anchor-closed');
      return;
    }
    // `anchorOpen === true` (still open) or `undefined` (the lookup
    // itself failed -- see `isAnchorOpen`'s doc comment) both fall through
    // to normal delivery below.
  }

  const outcome =
    run.state === 'lost'
      ? await describeLostOutcome(store, run, task)
      : {
          body: outcomeCommentBody(run, fallbackSuccessor, latestSubsequentRun),
          needsHumanLabel: run.state === 'finished' && runNeedsHumanLabel(run),
        };
  if (outcome.body !== undefined) {
    const [owner, name] = target.repo.split('/');
    let status: number;
    try {
      const token = await tokens.tokenFor(target.repo);
      const client = createGithubClient(token, {
        baseUrl: deps.githubApiBaseUrl,
        fetch: deps.fetchImpl,
      });
      ({ status } = await client.rest.issues.createComment({
        owner,
        repo: name,
        issue_number: target.issue,
        body: outcome.body,
      }));
    } catch (error) {
      if (isGithubHttpError(error)) {
        const failure = `issue comment returned ${error.response.status}`;
        if (isPermanentGithubRejection(error)) {
          // Retrying cannot succeed: the anchor is gone, locked, or outside
          // this installation's reach. Retire it now rather than spend the
          // 72-hour retry window on it (#3699).
          await settleClaim(deps, entry, 'failed');
          result.failed.push({ entryId: entry.entryId, error: failure });
          logOutboxFailure(entry, failure, 'permanent');
          return;
        }
        await settleRetryableFailure(deps, entry, result, failure);
        return;
      }
      await settleRetryableFailure(deps, entry, result, error);
      return;
    }

    if (status !== 201) {
      await settleRetryableFailure(
        deps,
        entry,
        result,
        `issue comment returned ${status}`,
      );
      return;
    }
  }

  if (outcome.needsHumanLabel) {
    // An older parked/failed outcome can be delayed behind a later run's
    // successful report (for example while its comment delivery retries).
    // Do not reintroduce the stale projection after that later run has
    // already resolved the human need.
    if (!(await hasLaterSuccessfulNonParkRun(store, run))) {
      await addNeedsHumanLabelBestEffort(
        deps.fetchImpl,
        tokens,
        target,
        deps.githubApiBaseUrl,
      );
    }
  } else if (runResolvesNeedsHumanLabel(run)) {
    // The symmetric out-of-order case: an older success can be delivered
    // after a newer park/failure, and a `mode=review` run does not resolve an
    // unresolved non-review park on the same pull request.
    if (!(await shouldPreserveNeedsHumanLabel(store, run))) {
      await removeNeedsHumanLabelBestEffort(
        deps.fetchImpl,
        tokens,
        target,
        deps.githubApiBaseUrl,
      );
    }
  }

  await settleClaim(deps, entry, 'done');
  result.reported.push(run.runId);
}

/**
 * A native item's own outbound surface (design spec's "Slack threads",
 * decision 4): resolves the origin's registered webhook target and
 * delivers the run's outcome to it. No thread on the origin, or no webhook
 * configured for the origin's channel, both mean there is nothing to
 * deliver -- the item's outcome remains derivable from the run/task
 * documents themselves, exactly as before this delivery case existed. A
 * delivery failure is treated exactly like a GitHub outcome-comment
 * failure (`settleRetryableFailure`): released with backoff, retired after
 * the same window, never settled `done` and never a lost run.
 */
async function deliverNativeOutcome(
  deps: DispatchDeps,
  entry: LeasedOutboxEntry,
  run: Run,
  { workId, task }: { workId: string; task: Task },
  result: DrainOutboxResult,
  fallbackSuccessor?: Run,
  latestSubsequentRun?: Run,
): Promise<void> {
  const finalDelivery = entry.entryId === `delivery-outcome/${run.runId}`;
  const completedBinding = finalDelivery
    ? deliveryBindingSchema.safeParse(run.delivery)
    : undefined;
  if (
    finalDelivery &&
    (task.closedAt !== undefined ||
      completedBinding === undefined ||
      !completedBinding.success ||
      completedBinding.data.runId !== run.runId ||
      completedBinding.data.state !== 'complete' ||
      completedBinding.data.mergeCommit === undefined ||
      run.state !== 'finished' ||
      run.result?.ok !== true)
  ) {
    await settleClaim(deps, entry, 'done');
    return;
  }

  // Any stored Work shape (coding, summary, repository-owned recipe) can
  // reach here; only the origin is read.
  const origin = storedWorkPayloadSchema.parse(task.work).origin;
  if (origin.thread === undefined) {
    await settleClaim(deps, entry, 'done');
    return;
  }
  if (origin.channel === 'slack' && origin.principal === SLACK_PRINCIPAL) {
    try {
      await notifySlack(origin.thread);
    } catch (error) {
      await settleRetryableFailure(deps, entry, result, error);
      return;
    }
    await settleClaim(deps, entry, 'done');
    return;
  }
  const webhookTarget = outcomeWebhookFor(origin.channel);
  if (origin.channel !== 'linear' && webhookTarget === undefined) {
    await settleClaim(deps, entry, 'done');
    return;
  }

  if (
    run.state !== 'finished' &&
    run.state !== 'canceled' &&
    run.state !== 'lost'
  ) {
    // A report-outcome entry only ever accompanies a run settling into one
    // of these states (see decide.ts) -- unreachable in practice, mirrors
    // `outcomeCommentBody`'s own guard.
    throw new Error(
      `report-outcome for run ${run.runId} in non-terminal state ${run.state}`,
    );
  }

  const payload: OutcomeWebhookPayload = {
    ...(finalDelivery
      ? { eventId: entry.entryId, deliveryStage: 'complete' as const }
      : {}),
    itemId: workId,
    runId: run.runId,
    state: run.state,
    ok: run.result?.ok ?? false,
    parked:
      run.state === 'finished' && run.result?.summary === PARK_OUTCOME_SUMMARY,
    ...(finalDelivery
      ? {
          message: `Delivery complete: protected merge ${run.delivery?.mergeCommit}.`,
        }
      : run.result?.message === undefined
        ? {}
        : {
            message: run.result.message,
            ...(run.result.messageOverflow === undefined
              ? {}
              : { messageTruncated: true as const }),
          }),
    ...(run.result?.ref === undefined ? {} : { ref: run.result.ref }),
    thread: origin.thread,
    consoleUrl: `${consoleUrl()}/work/${workId}`,
    ...(run.providerFallback?.trigger === undefined ||
    run.providerFallback.fromRunId === undefined
      ? {}
      : {
          providerFallback: {
            originalRunId: run.providerFallback.originalRunId,
            fromRunId: run.providerFallback.fromRunId,
            ...run.providerFallback.trigger,
          },
        }),
    ...(fallbackSuccessor === undefined
      ? {}
      : {
          reroutedTo: {
            runId: fallbackSuccessor.runId,
            pipeline: fallbackSuccessor.pipeline,
          },
        }),
  };

  const autoRetrySuccessor =
    latestSubsequentRun?.requestSource === 'auto-retry' &&
    latestSubsequentRun.requestId === `retry:${run.runId}`
      ? latestSubsequentRun
      : undefined;
  const deliver = deps.deliverOutcomeWebhook ?? deliverOutcomeWebhookDefault;
  try {
    if (origin.channel === 'linear') {
      await deliverLinearOutcome(payload, deps.fetchImpl);
      if (!fallbackSuccessor && !autoRetrySuccessor) {
        const status = finalDelivery
          ? 'completed'
          : payload.parked
            ? 'parked'
            : payload.state === 'canceled'
              ? 'canceled'
              : !payload.ok
                ? 'failed'
                : undefined;
        if (status)
          await publishLinearState(
            deps.store,
            run.runId,
            status,
            deps.fetchImpl,
          );
      }
    } else if (webhookTarget !== undefined) {
      await deliver(webhookTarget, payload);
    }
  } catch (error) {
    await settleRetryableFailure(deps, entry, result, error);
    return;
  }

  await settleClaim(deps, entry, 'done');
  result.reported.push(run.runId);
}

/** Whether a `report-outcome` entry is old enough to warrant the extra
 *  `isAnchorOpen` lookup before delivery -- see
 *  `OUTBOX_STALE_REPORT_AGE_MS`'s doc comment for why 24 hours. */
function isStaleReport(entry: LeasedOutboxEntry, deps: DispatchDeps): boolean {
  return (
    Date.parse(now(deps)) - Date.parse(entry.createdAt) >=
    OUTBOX_STALE_REPORT_AGE_MS
  );
}

/**
 * Whether a stale `report-outcome` entry's anchor issue or PR is still
 * open -- `undefined` if that could not be determined. GitHub serves pull
 * requests through the same issues endpoint (a PR *is* an issue for this
 * purpose, including its `state`), so one lookup covers both anchor kinds
 * without a separate PR-aware client.
 *
 * Never throws. A network failure or a response this call can't interpret
 * must not delete the entry (this is advisory, not the delivery attempt
 * itself) and must not abort the drain -- so this defers rather than
 * retries: it reports "unknown" back to `handleReportOutcome`, which falls
 * through to attempting normal delivery exactly as it would for a
 * confirmed-open anchor, rather than releasing the entry back to `pending`
 * without ever trying to deliver it. A transient failure here is
 * indistinguishable from a transient failure on the delivery call itself
 * immediately below it, which already tolerates retrying -- there is no
 * reason to treat the lookup more conservatively than the delivery it is
 * gating.
 */
async function isAnchorOpen(
  deps: DispatchDeps,
  target: AnchorTarget,
): Promise<boolean | undefined> {
  if (target.issue === undefined) return undefined;
  const lifecycle = await loadGithubAnchorLifecycle(deps, {
    repo: target.repo,
    issue: target.issue,
  });
  return lifecycle === undefined ? undefined : lifecycle.state === 'open';
}

/**
 * Describes a `lost` run's outcome comment, which depends on what happened
 * after the loss -- something `outcomeCommentBody` alone can't know, since
 * it only looks at the run itself. Uses the task's current active run (if
 * any), read by the caller alongside its own `anchorTarget` lookup so this
 * never re-reads the same document:
 *
 * - it's the source-tagged deterministic auto-retry
 *   (`requestSource === 'auto-retry'` and
 *   `requestId === 'retry:<lostRunId>'`)
 *   -> name it and report the attempt count;
 * - it's some other live run (an operator's manual request raced the
 *   auto-retry and won, or landed after the budget was already exhausted)
 *   -> name that run instead, matching decide.ts's "refusal is fine"
 *   contract: no auto-retry to report, but the task isn't actually parked;
 * - no active run at all -> the auto-retry budget is exhausted; the task is
 *   failed without evidence of a human-only blocker.
 *
 * This is a best-effort read of state as of drain time, not a fact
 * captured durably alongside the lost run itself; in the common case the
 * drain runs moments after the sweep that settled the loss (and any
 * retry), so it reliably reflects that sweep's outcome.
 */
export async function describeLostOutcome(
  store: OrchestratorStore,
  run: Run,
  task: Task | undefined,
): Promise<{ body: string | undefined; needsHumanLabel: boolean }> {
  // A Job that never placed is capacity contention, not a worker failure:
  // say so, and that its requeue kept its place and its retry budget.
  const unplaced = run.events.at(-1)?.note === PLACEMENT_WAIT_EXCEEDED_NOTE;
  const lostPrefix = unplaced
    ? `⏳ Run ${run.runId} could not start: no cluster node had room for its job. `
    : `⚠️ Run ${run.runId} was lost (no report before its lease expired). `;
  const activeRunId = task?.activeRunId;
  const activeRun =
    activeRunId === undefined ? undefined : await store.readRun(activeRunId);

  if (
    unplaced &&
    activeRun?.requestSource === 'auto-retry' &&
    activeRun.requestId === `retry:${run.runId}`
  ) {
    // One comment per capacity-wait streak: later waits in the same streak
    // add nothing the first did not already say.
    if ((run.placementWaits ?? 0) > 0)
      return { body: undefined, needsHumanLabel: false };
    return {
      body:
        lostPrefix +
        `Requeued as run ${activeRun.runId} at its original place in line; ` +
        `waiting for capacity does not count as a failed attempt.`,
      needsHumanLabel: false,
    };
  }
  if (
    activeRun?.requestSource === 'auto-retry' &&
    activeRun.requestId === `retry:${run.runId}`
  ) {
    const attempt = (task?.consecutiveLost ?? 0) + 1;
    return {
      body:
        lostPrefix +
        `Retrying automatically as run ${activeRun.runId} ` +
        `(attempt ${attempt} of ${MAX_AUTO_RETRIES + 1}).`,
      needsHumanLabel: false,
    };
  }
  if (activeRun !== undefined) {
    return {
      body: lostPrefix + `Run ${activeRun.runId} is already in progress.`,
      needsHumanLabel: false,
    };
  }
  return {
    body:
      lostPrefix +
      `Auto-retry budget exhausted -- re-request manually (re-add the ` +
      `agent label) when ready.`,
    needsHumanLabel: false,
  };
}

/** Projects an explicit agent park to GitHub. Best-effort: the durable
 * run outcome remains authoritative if this label request fails. */
async function addNeedsHumanLabelBestEffort(
  fetchImpl: typeof fetch | undefined,
  tokens: DispatchTokenProvider,
  target: AnchorTarget,
  apiBaseUrl: string | undefined,
): Promise<void> {
  if (target.issue === undefined) {
    // A native anchor has no GitHub issue to label.
    return;
  }
  try {
    const token = await tokens.tokenFor(target.repo);
    const [owner, repo] = target.repo.split('/');
    const client = createGithubClient(token, {
      baseUrl: apiBaseUrl,
      fetch: fetchImpl,
    });
    await client.rest.issues.addLabels({
      owner,
      repo,
      issue_number: target.issue,
      labels: ['status:needs-human'],
    });
  } catch {
    // Swallowed deliberately -- see the doc comment above.
  }
}

/**
 * Clears a prior park indicator after the same anchor later reaches a
 * successful, non-park terminal outcome. This is deliberately separate from
 * outcome delivery: the outcome comment is the durable operator record, so a
 * transient label API failure must not retry or hide that completed result.
 * GitHub treats an already-removed label as a 404; that is also a successful
 * end state, so all cleanup failures remain best-effort like adding the label.
 */
async function removeNeedsHumanLabelBestEffort(
  fetchImpl: typeof fetch | undefined,
  tokens: DispatchTokenProvider,
  target: AnchorTarget,
  apiBaseUrl: string | undefined,
): Promise<void> {
  if (target.issue === undefined) {
    // A native anchor has no GitHub issue to label.
    return;
  }
  try {
    const token = await tokens.tokenFor(target.repo);
    const [owner, repo] = target.repo.split('/');
    const client = createGithubClient(token, {
      baseUrl: apiBaseUrl,
      fetch: fetchImpl,
    });
    await client.rest.issues.removeLabel({
      owner,
      repo,
      issue_number: target.issue,
      name: 'status:needs-human',
    });
  } catch {
    // Swallowed deliberately -- the completed outcome is more important than
    // this advisory projection; the next successful run can try again.
  }
}

function githubErrorBodyText(data: unknown): string {
  if (typeof data === 'string') return data;
  if (data === undefined || data === null) return '';
  try {
    return JSON.stringify(data);
  } catch {
    return String(data);
  }
}

/** `run.result.summary` value the executor sends for a run that parked
 *  with real evidence (agent-protocol.md #4's issue-anchor path: a comment
 *  carrying both the attempt-claim and `agent-result:v1:park` markers).
 *  Shared between `outcomeCommentBody` (which swaps in human-facing
 *  wording instead of echoing this raw token) and `runNeedsHumanLabel`
 *  (which flags the issue despite `ok: true`). */
const PARK_OUTCOME_SUMMARY = 'park';

/**
 * Successful outcomes whose verified deliverable is already a pull-request
 * review or issue/PR comment on the same GitHub anchor (`verify-outcome.sh`,
 * `run-result.ts`). Posting an extra `✅ Run ... finished.` comment from
 * `agent-lcars[bot]` immediately beneath that artifact duplicates it on the
 * timeline.
 */
const SAME_ANCHOR_OUTCOME_SUMMARIES: ReadonlySet<string> = new Set([
  'review',
  'comment',
  'no-op',
]);

/**
 * True when a succeeded run's verified deliverable is already on the same
 * GitHub anchor: either a review/comment/no-op on the anchor itself, or a
 * pull-request/merged-deliverable whose ref points to that exact PR anchor
 * (for example a qualification or remediation run that updated the PR body
 * and commits on the same PR).
 */
function isSameAnchorDeliverable(run: Run): boolean {
  if (
    run.result?.ok !== true ||
    run.delivery !== undefined ||
    run.result.summary === undefined ||
    (run.result.relatedRefs?.length ?? 0) > 0
  ) {
    return false;
  }
  if (SAME_ANCHOR_OUTCOME_SUMMARIES.has(run.result.summary)) {
    return true;
  }
  return (
    (run.result.summary === 'pull-request' ||
      run.result.summary === 'merged-deliverable') &&
    !isWorkAnchor(run.task) &&
    run.result.ref ===
      `https://github.com/${run.task.repo}/pull/${run.task.issue}`
  );
}

/** Only an explicit agent park establishes a human-only blocker. */
function runNeedsHumanLabel(run: Run): boolean {
  return run.result?.summary === PARK_OUTCOME_SUMMARY;
}

function isReviewRun(run: Run): boolean {
  return run.params?.['mode'] === 'review';
}

/**
 * A subsequent successful result resolves the earlier request for human
 * attention unless the result is itself an explicit park. Failed, canceled,
 * and lost runs must leave the signal alone: none proves the human need was
 * resolved.
 */
function runResolvesNeedsHumanLabel(run: Run): boolean {
  return (
    run.state === 'finished' &&
    run.result?.ok === true &&
    run.result.summary !== PARK_OUTCOME_SUMMARY
  );
}

/** True when the highest-generation non-review run that either parked or
 * resolved a human blocker settled as `park` (ignoring later failed, lost, or
 * canceled non-review attempts that did not resolve it). */
function hasUnresolvedNonReviewPark(runs: readonly Run[]): boolean {
  let newestRelevant: Run | undefined;
  for (const candidate of runs) {
    if (isReviewRun(candidate)) continue;
    if (
      !runNeedsHumanLabel(candidate) &&
      !runResolvesNeedsHumanLabel(candidate)
    ) {
      continue;
    }
    if (
      newestRelevant === undefined ||
      (parseRunGeneration(candidate.runId) ?? 0) >
        (parseRunGeneration(newestRelevant.runId) ?? 0)
    ) {
      newestRelevant = candidate;
    }
  }
  return newestRelevant !== undefined && runNeedsHumanLabel(newestRelevant);
}

/**
 * Reads the task's durable run history only while considering an add, the
 * rare path where the human-attention projection is changing. Outbox entries
 * are intentionally fair rather than strictly FIFO, so an older report can
 * otherwise land after a newer successful result and recreate a stale label.
 * A `mode=review` run never resolves a non-review `park`.
 * A read failure remains best-effort: preserving the current park/failure
 * signal is safer than turning the outcome comment into a retry.
 */
async function hasLaterSuccessfulNonParkRun(
  store: OrchestratorStore,
  run: Run,
): Promise<boolean> {
  return hasLaterRunMatching(
    store,
    run,
    (candidate) =>
      runResolvesNeedsHumanLabel(candidate) &&
      (isReviewRun(run) || !isReviewRun(candidate)),
    'before labeling',
  );
}

/** Preserves `status:needs-human` when a newer run parked, when a `mode=review`
 * run settles while the non-review lane still holds an unresolved `park`, or
 * when durable run history cannot be read safely. */
async function shouldPreserveNeedsHumanLabel(
  store: OrchestratorStore,
  run: Run,
): Promise<boolean> {
  try {
    const runs = await store.listRuns(run.task);
    if (
      runs.some(
        (candidate) =>
          isLaterRun(candidate, run) && runNeedsHumanLabel(candidate),
      )
    ) {
      return true;
    }
    return isReviewRun(run) && hasUnresolvedNonReviewPark(runs);
  } catch (error) {
    logger.error(
      'agent-lcars: could not check runs before clearing a label for %s:',
      run.runId,
      error,
    );
    return true;
  }
}

async function hasLaterRunMatching(
  store: OrchestratorStore,
  run: Run,
  matches: (candidate: Run) => boolean,
  operation: string,
): Promise<boolean> {
  try {
    return (await store.listRuns(run.task)).some(
      (candidate) => isLaterRun(candidate, run) && matches(candidate),
    );
  } catch (error) {
    logger.error(
      'agent-lcars: could not check later runs %s for %s:',
      operation,
      run.runId,
      error,
    );
    return false;
  }
}

function isLaterRun(candidate: Run, run: Run): boolean {
  const candidateGeneration = parseRunGeneration(candidate.runId);
  const generation = parseRunGeneration(run.runId);
  return (
    candidateGeneration !== undefined &&
    generation !== undefined &&
    candidateGeneration > generation
  );
}

export function outcomeCommentBody(
  run: Run,
  fallbackSuccessor?: Run,
  latestSubsequentRun?: Run,
): string | undefined {
  switch (run.state) {
    case 'finished': {
      const wait = fallbackSuccessor?.providerFallback?.providerWait;
      const waiting =
        fallbackSuccessor !== undefined && wait?.afterRunId === run.runId;
      if (!waiting && isSameAnchorDeliverable(run)) {
        return undefined;
      }
      // The Console refused this review because the pull request moved on;
      // head-review recovery reviews the new head, so nothing needs saying,
      // whatever then stopped the run (a provider stop keeps its own summary
      // for the cooldown but mints no fallback).
      if (
        run.result?.summary === REVIEW_SUPERSEDED_SUMMARY ||
        (run.reviewSuperseded !== undefined && run.result?.ok === false)
      )
        return undefined;
      const lines = waiting
        ? [`⏳ Run ${run.runId} stopped on a provider limit.`]
        : run.result?.ok
          ? [
              run.delivery === undefined
                ? `✅ Run ${run.runId} finished.`
                : `⏳ Run ${run.runId} released implementation execution; delivery ownership remains ${run.delivery.state}.`,
            ]
          : [`❌ Run ${run.runId} failed.`];
      if (run.result?.ok && run.result.ref !== undefined) {
        lines.push(run.result.ref, ...(run.result.relatedRefs ?? []));
      }
      if (run.result?.summary === PARK_OUTCOME_SUMMARY) {
        // Prefer the agent's own final message: on a parked anchor it is
        // the question the maintainer is about to answer, and a *tagged*
        // reply on this thread now resumes the session (see
        // `tagged-reply-resume.ts`). Fall back to pointing at the agent's
        // own comment when no message was reported -- the legacy
        // protocol's park comment already carries the question there
        // either way.
        lines.push(
          run.result.message === undefined
            ? "Parked -- see this run's own comment above for the blocker " +
                'and how to resume it.'
            : `Parked. ${run.result.message}\n\nReply on this thread to continue.`,
        );
      } else if (run.result?.summary !== undefined) {
        lines.push(run.result.summary);
      }
      if (waiting && wait !== undefined) {
        lines.push(
          `Every authorized provider is out of quota or capacity. This review is waiting for provider quota and retries automatically as run ${fallbackSuccessor.runId} on ${fallbackSuccessor.pipeline} no earlier than ${wait.retryAt} (wait ${wait.attempt} of ${MAX_PROVIDER_WAITS}); no re-request is needed. Original intent: ${fallbackSuccessor.providerFallback?.originalRunId}.`,
        );
      } else if (fallbackSuccessor !== undefined) {
        lines.push(
          `A fresh fallback attempt ${fallbackSuccessor.runId} on ${fallbackSuccessor.pipeline} was created after this ${FALLBACK_TRIGGER_TEXT[fallbackSuccessor.providerFallback?.trigger?.reason ?? 'provider-limit']}. Original intent: ${fallbackSuccessor.providerFallback?.originalRunId}.`,
        );
      } else if (
        run.result?.ok === false &&
        latestSubsequentRun?.requestSource === 'auto-retry' &&
        latestSubsequentRun.requestId === `retry:${run.runId}`
      ) {
        lines.push(
          `Retrying automatically as run ${latestSubsequentRun.runId} on ${latestSubsequentRun.pipeline}; no re-request is needed.`,
        );
      } else if (
        run.result?.ok === false &&
        latestSubsequentRun !== undefined
      ) {
        lines.push(
          `A newer request already exists as run ${latestSubsequentRun.runId} on ${latestSubsequentRun.pipeline} (state: ${latestSubsequentRun.state}). This report records the earlier failure.`,
        );
      } else if (run.result?.ok === false) {
        // Mirrors `describeLostOutcome`'s exhausted-budget clause: the run
        // itself never called this a retryable loss, so (unlike `lost`)
        // no auto-retry will follow it -- the task failed,
        // and only a manual re-request moves it forward.
        lines.push(
          run.params?.['mode'] === 'review'
            ? // An `agent:*` label on a pull request starts an implementation,
              // not a review. Recovery re-requests a failed head's review a
              // bounded number of times before labelling it for a human.
              'Review run failed. Unless the current head already carries ' +
                "an LCARS verdict, LCARS re-requests this head's review " +
                'automatically a limited number of times, ' +
                'then labels the pull request status:needs-human. To ask ' +
                'again now, comment /review.'
            : 'Execution failed; no human decision has been established. ' +
                'No auto-retry will follow -- re-request manually (re-add the ' +
                'agent label) when ready.',
        );
      }
      if (run.providerFallback?.trigger !== undefined) {
        const { trigger, originalRunId, fromRunId } = run.providerFallback;
        lines.push(
          `Fresh fallback from ${fromRunId} on ${trigger.limitedPipeline} (${trigger.reason}); triggering failure: ${trigger.failureRunId}; original intent: ${originalRunId}.`,
        );
      }
      return lines.join('\n');
    }
    case 'canceled':
      return `⏹️ Run ${run.runId} was canceled.`;
    case 'lost':
      // `handleReportOutcome` routes `lost` runs to `describeLostOutcome`
      // instead, which needs to consult the store for auto-retry state;
      // this function only covers the synchronous, run-only cases.
      throw new Error(`outcomeCommentBody called for a lost run: ${run.runId}`);
    case 'pending':
    case 'running':
      // A report-outcome entry only ever accompanies a run settling into
      // one of the states above (see decide.ts); this should be
      // unreachable in practice.
      throw new Error(
        `report-outcome for run ${run.runId} in non-terminal state ${run.state}`,
      );
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * The one place every per-entry drain failure is logged (#1548: previously
 * none of them were -- six days of a stuck outbox produced no log line
 * anywhere, only a raw Firestore query eventually surfaced it). `outcome`
 * says what happened to the entry as a result, so a reader doesn't have to
 * cross-reference the outbox document itself to know whether this was
 * retried, retired for failing longer than `OUTBOX_RETIRE_AFTER_MS`,
 * retired because its anchor closed, or was never retryable to begin with.
 * `'anchor-closed'` is deliberately distinct from `'retired'` even though
 * both settle the entry `failed` -- one is "GitHub kept rejecting this,"
 * the other is "the anchor resolved before we got to it," and a reader
 * scanning logs should be able to tell which happened without
 * cross-referencing the entry's attempt count.
 */
function logOutboxFailure(
  entry: LeasedOutboxEntry,
  error: string,
  outcome: 'retrying' | 'retired' | 'permanent' | 'anchor-closed',
): void {
  logger.error(
    'agent-lcars: outbox drain failed for %s (kind %s, attempt %d, %s): %s',
    entry.entryId,
    entry.kind,
    entry.attempts,
    outcome,
    error,
  );
}

/**
 * A GitHub refusal that no retry can change: the issue or repository is gone
 * (404, 410), the request is unacceptable as sent (422, for example a locked
 * conversation), or the installation lacks access (403). A 403 is a rate
 * limit, and so retryable, when GitHub says so: a `retry-after` header, an
 * exhausted `x-ratelimit-remaining`, or a body naming a rate limit or GitHub's
 * older "abuse detection" throttle.
 */
function isPermanentGithubRejection(error: GithubHttpError): boolean {
  const { status, headers, data } = error.response;
  if ([404, 410, 422].includes(status)) return true;
  if (status !== 403) return false;
  if (
    headers['retry-after'] !== undefined ||
    String(headers['x-ratelimit-remaining'] ?? '') === '0'
  )
    return false;
  const body = githubErrorBodyText(data);
  return !/rate limit|abuse detection/iu.test(body);
}

/** Records and logs a failure that can never succeed on retry (an
 *  unparseable payload, an anchor that can't be resolved) -- the caller has
 *  already settled the entry `done` rather than releasing it, exactly as a
 *  successful delivery would, so there's nothing left for a later drain to
 *  do. Logging it as `permanent` distinguishes that from an entry that
 *  actually delivered. */
function recordPermanentFailure(
  entry: LeasedOutboxEntry,
  result: DrainOutboxResult,
  error: unknown,
): void {
  const message = errorMessage(error);
  result.failed.push({ entryId: entry.entryId, error: message });
  logOutboxFailure(entry, message, 'permanent');
}

/**
 * Records, logs, and settles a retryable delivery failure (#1548, and its
 * follow-up: see `OUTBOX_RETIRE_AFTER_MS`'s doc comment for why this is
 * gated on elapsed failure time rather than claim count). This only runs
 * for an *actual* delivery attempt that failed -- unlike `attempts` (which
 * the store also bumps on lease recovery, before any delivery is even
 * attempted), `entry.firstFailedAt`/`deliveryFailures` therefore only ever
 * advance here, so a crashed drain that keeps losing its lease without
 * ever reaching GitHub can never by itself push an entry toward
 * retirement or backoff.
 *
 * Below `OUTBOX_RETIRE_AFTER_MS` (measured from the first such failure),
 * the entry is released back to `pending` for a later attempt, with
 * `nextAttemptAt` set so `claimPendingOutbox` skips it until backoff
 * elapses (`OUTBOX_BACKOFF_BASE_MS`/`_CAP_MS`) -- exactly as before this
 * follow-up, except that a fast-firing drain can no longer reclaim it
 * immediately. Once the window is exceeded, it is retired (`failed`)
 * instead, so a genuinely undeliverable entry stops consuming a claim slot
 * forever rather than retrying indefinitely.
 */
async function settleRetryableFailure(
  deps: DispatchDeps,
  entry: LeasedOutboxEntry,
  result: DrainOutboxResult,
  error: unknown,
): Promise<void> {
  const message = errorMessage(error);
  result.failed.push({ entryId: entry.entryId, error: message });

  const nowStr = now(deps);
  // Absent means this entry has never failed an actual delivery attempt
  // before -- treated as failing for the first time right now, never
  // backdated (see `OutboxEntry.firstFailedAt`'s doc comment in model.ts).
  const firstFailedAt = entry.firstFailedAt ?? nowStr;
  const retired =
    Date.parse(nowStr) - Date.parse(firstFailedAt) >= OUTBOX_RETIRE_AFTER_MS;

  if (retired) {
    if (entry.kind === 'publish-triage')
      await recordTriagePublication(deps.store, entry.runId, {
        state: 'failed',
        error: message.slice(0, 400),
      });
    logOutboxFailure(entry, message, 'retired');
    await settleClaim(deps, entry, 'failed', { now: nowStr, firstFailedAt });
    return;
  }

  const deliveryFailures = (entry.deliveryFailures ?? 0) + 1;
  const backoffMs = Math.min(
    OUTBOX_BACKOFF_CAP_MS,
    OUTBOX_BACKOFF_BASE_MS * 2 ** (deliveryFailures - 1),
  );
  const nextAttemptAt = new Date(Date.parse(nowStr) + backoffMs).toISOString();

  logOutboxFailure(entry, message, 'retrying');
  await settleClaim(deps, entry, 'pending', {
    now: nowStr,
    firstFailedAt,
    nextAttemptAt,
    deliveryFailures,
  });
}

/** Same as {@link settleRetryableFailure}, but never throws: for the
 *  top-level per-entry catch in `drainOutbox`, where the entry may already
 *  be settled by the failed handler and a settle failure here just means
 *  the next drain reclaims it, which is always safe. */
async function settleRetryableFailureQuietly(
  deps: DispatchDeps,
  entry: LeasedOutboxEntry,
  result: DrainOutboxResult,
  error: unknown,
): Promise<void> {
  try {
    await settleRetryableFailure(deps, entry, result, error);
  } catch {
    // Already recorded as a failure above; a settle failure here just
    // means the next drain reclaims it, which is fine.
  }
}

function now(deps: DispatchDeps): string {
  return deps.now?.() ?? new Date().toISOString();
}

async function settleClaim(
  deps: DispatchDeps,
  entry: LeasedOutboxEntry,
  state: 'pending' | 'done' | 'failed',
  /** #1548 follow-up: the elapsed-time/backoff bookkeeping to persist
   *  alongside the settle, when the caller is `settleRetryableFailure`.
   *  `now` lets that caller pin the exact instant its own retirement/
   *  backoff math was computed against, rather than this function calling
   *  `now(deps)` a second time and risking a (harmless but confusing)
   *  mismatch against it. */
  failureState?: {
    now?: string;
    firstFailedAt?: string;
    nextAttemptAt?: string;
    deliveryFailures?: number;
    /** The attempt succeeded: forget the entry's failure history. */
    recovered?: boolean;
  },
): Promise<boolean> {
  return deps.store.settleOutbox({
    entryId: entry.entryId,
    claimId: entry.claimId,
    state,
    now: failureState?.now ?? now(deps),
    firstFailedAt: failureState?.firstFailedAt,
    nextAttemptAt: failureState?.nextAttemptAt,
    deliveryFailures: failureState?.deliveryFailures,
    recovered: failureState?.recovered,
  });
}
