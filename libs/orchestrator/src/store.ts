import {
  isDispatchPipeline,
  type IssueReference,
  type RunEvidence,
  type TrackerIssueProjection,
} from '@agent-lcars/dispatch-contracts';
import { z } from 'zod';

import type { Decision, Refusal } from './decide';
import type { IssueSnapshotReader } from './issue-snapshot';
import type {
  LifecycleMetricRead,
  LifecycleMetricRecords,
} from './lifecycle-metrics';
import type {
  GithubAnchorMergeEvidence,
  GithubAnchorProjection,
  LeasedOutboxEntry,
  OutboxSettlement,
  QueuePriority,
  RequestSource,
  Run,
  RunMessageOverflow,
  Task,
  TaskDerived,
  TaskId,
  WorkRevision,
} from './model';
import {
  isScheduledDream,
  PULL_REQUEST_WORK_PARAM,
  queueOrderAt,
  taskKey,
} from './model';
import {
  type ProviderCooldown,
  providerIsCoolingDown,
} from './provider-cooldown';
import {
  claimPeers,
  isQueueAdmissionCandidate,
  pipelineLiveClaimCeiling,
  type ProviderCredentialWindow,
  type QueueAdmissionStatus,
  reviewLimitReached,
} from './queue-admission-status';
import type { ReviewBudgetWindow } from './review-budget';

/** Server-owned direct-runner admission ceilings. OpenCode and
 * Pi share two claims to protect the shared local inference backend from
 * measured contention. Codex
 * is serialized because its global subscription credential lease rejects a
 * second concurrent session. Claude remains bounded by fleet host capacity.
 * This policy is deliberately absent from the claim request contract. */
export { QUEUE_PIPELINE_MAX_LIVE_CLAIMS } from './queue-admission-status';

/** Successful claim turns, not elapsed time or worker completion: 4:2:1.
 * Empty classes are skipped; FIFO remains intact inside each class. */
export const QUEUE_PRIORITY_TURNS: readonly QueuePriority[] = Object.freeze([
  'urgent',
  'urgent',
  'normal',
  'urgent',
  'urgent',
  'normal',
  'background',
]);
export const queuePriorityCursorSchema = z.strictObject({
  position: z
    .number()
    .int()
    .min(0)
    .max(QUEUE_PRIORITY_TURNS.length - 1),
});

/** Advance over skipped empty classes and the exact selected class. The
 * store commits this cursor with the claim, never on an empty/cooling poll. */
export function queuePriorityTurnAfter(
  position: number,
  priority: QueuePriority,
): number {
  for (let step = 0; step < QUEUE_PRIORITY_TURNS.length; step++) {
    const index = (position + step) % QUEUE_PRIORITY_TURNS.length;
    if (QUEUE_PRIORITY_TURNS[index] === priority) {
      return (index + 1) % QUEUE_PRIORITY_TURNS.length;
    }
  }
  throw new Error('Invalid queue priority turn');
}

/** The same provider cooldowns and admission ceilings used by queue claims. */
export function availableQueuePipelines(input: {
  pipelines: readonly string[];
  cooldowns: Readonly<Record<string, unknown>>;
  credentialWindows?: Readonly<Record<string, unknown>>;
  liveRuns: readonly Run[];
  now: string;
  reviewBudgetExhausted?: boolean;
}): string[] {
  if (input.reviewBudgetExhausted) return [];
  return [...new Set(input.pipelines)].filter((pipeline) => {
    if (providerIsCoolingDown(input.cooldowns[pipeline], input.now))
      return false;
    const ceiling = pipelineLiveClaimCeiling(
      pipeline,
      input.now,
      input.credentialWindows?.[pipeline],
    );
    return (
      ceiling === undefined ||
      input.liveRuns.filter(
        (run) =>
          claimPeers(pipeline).includes(run.pipeline) &&
          run.queue?.state === 'claimed' &&
          (run.state === 'pending' || run.state === 'running'),
      ).length < ceiling
    );
  });
}

/** Pipelines whose provider is not cooling down, whatever their occupancy:
 * a queued run there is claimed once a lane frees. */
export function uncooledQueuePipelines(input: {
  pipelines: readonly string[];
  cooldowns: Readonly<Record<string, unknown>>;
  now: string;
}): string[] {
  return [...new Set(input.pipelines)].filter(
    (pipeline) => !providerIsCoolingDown(input.cooldowns[pipeline], input.now),
  );
}

export interface QueueEligibilitySnapshot {
  readonly cooldowns: Readonly<Record<string, unknown>>;
  /** Shared-login refresh windows (pipelineLiveClaimCeiling). */
  readonly credentialWindows?: Readonly<Record<string, unknown>>;
  readonly liveRuns: readonly Run[];
  readonly reviewBudgetExhausted?: boolean;
  /** Read with the budget for a queued review when a budget is configured. */
  readonly reviewBudgetWindow?: ReviewBudgetWindow;
}

export interface RunTransactionState {
  readonly task: VersionedTask | undefined;
  readonly run: Run | undefined;
  /** Absent unless requested; observed before any writes in this transaction. */
  readonly queueEligibility?: QueueEligibilitySnapshot;
}

export function fitsReviewSlot(pipeline: string, mode: unknown): boolean {
  return mode === 'review' && isDispatchPipeline(pipeline);
}

/** Which work finishes open pull requests, lowest first: a review, then other
 * work on an open pull request, then everything else
 * (docs/lifecycle/dispatch.md#claim-order). */
function claimGroup(run: Run): number {
  if (run.params?.['mode'] === 'review') return 0;
  return run.params?.[PULL_REQUEST_WORK_PARAM] === 'true' ? 1 : 2;
}

/** Takes the first claim group with an eligible run, then selects the provider
 * using least live occupancy, then its oldest FIFO age.
 * Priority influences only the chosen provider's durable 4:2:1 class turn.
 * Callers must pass only server-authorized pipelines. */
export function selectFairQueuedRun(
  queuedRuns: readonly Run[],
  liveRuns: readonly Run[],
  pipelines: readonly string[],
  now?: string,
  priorityPositions: ReadonlyMap<string, number> = new Map(),
  credentialWindows: Readonly<Record<string, unknown>> = {},
  reviewOnly = false,
  deferScheduledDreams = false,
): Run | undefined {
  const granted = new Set(pipelines);
  const pipelineOrder = new Map(
    [...granted].map((pipeline, index) => [pipeline, index]),
  );
  const occupancy = new Map([...granted].map((pipeline) => [pipeline, 0]));
  const atReviewLimit = reviewLimitReached(liveRuns);
  for (const run of liveRuns) {
    if (
      claimPeers(run.pipeline).some((pipeline) => granted.has(pipeline)) &&
      run.queue?.state === 'claimed' &&
      (run.state === 'pending' || run.state === 'running')
    ) {
      for (const peer of claimPeers(run.pipeline))
        occupancy.set(peer, (occupancy.get(peer) ?? 0) + 1);
    }
  }

  const heads = new Map<string, Run>();
  const candidates = new Map<string, Run[]>();
  const claimable = queuedRuns.filter((run) => {
    if (deferScheduledDreams && isScheduledDream(run)) return false;
    if (!isQueueAdmissionCandidate(run, now) || !granted.has(run.pipeline))
      return false;
    const mode = run.params?.['mode'];
    if (mode === 'review' && atReviewLimit(run.pipeline)) return false;
    if (reviewOnly && !fitsReviewSlot(run.pipeline, mode)) return false;
    const ceiling = pipelineLiveClaimCeiling(
      run.pipeline,
      now,
      credentialWindows[run.pipeline],
    );
    return (
      ceiling === undefined || (occupancy.get(run.pipeline) ?? 0) < ceiling
    );
  });
  const group = Math.min(...claimable.map(claimGroup));
  for (const run of claimable) {
    if (claimGroup(run) !== group) continue;
    const providerRuns = candidates.get(run.pipeline) ?? [];
    providerRuns.push(run);
    candidates.set(run.pipeline, providerRuns);
    const current = heads.get(run.pipeline);
    if (
      current === undefined ||
      queueOrderAt(run) < queueOrderAt(current) ||
      (queueOrderAt(run) === queueOrderAt(current) && run.runId < current.runId)
    ) {
      heads.set(run.pipeline, run);
    }
  }

  const provider = [...heads.values()].sort((left, right) => {
    const occupied =
      (occupancy.get(left.pipeline) ?? 0) -
      (occupancy.get(right.pipeline) ?? 0);
    return (
      occupied ||
      queueOrderAt(left).localeCompare(queueOrderAt(right)) ||
      (pipelineOrder.get(left.pipeline) ?? 0) -
        (pipelineOrder.get(right.pipeline) ?? 0) ||
      left.runId.localeCompare(right.runId)
    );
  })[0];
  if (provider === undefined) return undefined;
  const providerRuns = candidates.get(provider.pipeline) ?? [];
  return selectPriorityQueuedRun(
    providerRuns.sort(
      (left, right) =>
        queueOrderAt(left).localeCompare(queueOrderAt(right)) ||
        (left.runId < right.runId ? -1 : left.runId > right.runId ? 1 : 0),
    ),
    priorityPositions.get(provider.pipeline) ?? 0,
  );
}

/** Select a class within an admitted provider's FIFO-ordered candidates.
 * Each claim owner retains its existing FIFO tie-break, physical/domain
 * eligibility and provider-fairness decisions. */
export function selectPriorityQueuedRun(
  providerRuns: readonly Run[],
  position: number,
): Run | undefined {
  for (let step = 0; step < QUEUE_PRIORITY_TURNS.length; step++) {
    const priority =
      QUEUE_PRIORITY_TURNS[(position + step) % QUEUE_PRIORITY_TURNS.length];
    const head = providerRuns.find(
      (run) => (run.priority ?? 'normal') === priority,
    );
    if (head !== undefined) return head;
  }
  return undefined;
}

/** GitHub delivery normally takes seconds; five minutes tolerates a slow call
 *  while still making a crashed drain retryable promptly. */
export const OUTBOX_LEASE_MS = 5 * 60_000;

/** An opaque continuation point for the durable open-anchor feed.  Keeping
 * the source timestamp and anchor together makes the ordering total without
 * asking a console reader to know how a storage implementation keys docs. */
export interface OpenGithubAnchorProjectionCursor {
  readonly sourceUpdatedAt: string;
  readonly anchor: GithubAnchorProjection['anchor'];
}

/** One bounded page from the control plane's open GitHub-anchor projection
 * feed.  A queue reader must follow `nextCursor` rather than assuming a
 * single page contains every actionable anchor. */
export interface OpenGithubAnchorProjectionPage {
  readonly projections: GithubAnchorProjection[];
  readonly nextCursor?: OpenGithubAnchorProjectionCursor;
}

/**
 * Durability boundary. One method per question the decision layer asks, one
 * method to apply a decision atomically. Implementations must guarantee:
 *
 * - `apply` commits the task, the run, and the outbox entries together or
 *   not at all;
 * - `apply` fails if the task changed since it was read (`expectedRevision`),
 *   so two racing writers cannot both take the lock.
 *
 * `apply`'s compare-and-set and `transactRequest`'s atomic history lookup
 * are the concurrency boundary. There are no leases on the storage layer
 * itself — the task document's revision is the lock's ground truth, and
 * Firestore transactions provide both guarantees natively.
 */
/** A run's task and last update, without the rest of the run document. */
export interface RunRef {
  task: TaskId;
  updatedAt: string;
}

/** Console owns the proposal JSON. A draft reserves one workflow id, but
 * only the workflow transaction can mark it approved and release children. */
export const proposalDocumentSchema = z.strictObject({
  id: z.string(),
  owner: z.string(),
  workflowId: z.string(),
  version: z.int().positive(),
  repo: z.string(),
  title: z.string(),
  report: z.string().max(131072),
  updatedAt: z.string(),
  source: z
    .strictObject({
      workId: z.string(),
      runId: z.string(),
      repo: z.string(),
      issue: z.int().positive().optional(),
    })
    .optional(),
  approved: z.boolean(),
});
export type ProposalDocument = z.infer<typeof proposalDocumentSchema>;
export type ProposalSummary = Pick<
  ProposalDocument,
  'id' | 'repo' | 'title' | 'updatedAt'
>;

export interface ProposalEdit {
  id: string;
  decide: (current?: ProposalDocument) => ProposalDocument;
}

/** The Work layer owns the plan and projection. Only live dependencies
 * participate in the next transaction or receive event wakeups. */
export const workflowDocumentSchema = z.strictObject({
  proposalId: z.string().optional(),
  sourceJobWorkId: z.string().optional(),
  agentPins: z
    .array(
      z.strictObject({
        key: z.string(),
        revision: z.string(),
        digest: z.string(),
        pipeline: z.string(),
      }),
    )
    .max(24)
    .optional(),
  id: z.string(),
  owner: z.string(),
  session: z.boolean(),
  active: z.boolean(),
  workIds: z.array(z.string()).max(24),
  view: z.record(z.string(), z.unknown()),
});
export type WorkflowDocument = z.infer<typeof workflowDocumentSchema>;
export interface WorkflowChild extends VersionedTask {
  latest: Run;
}
export interface WorkflowTransaction {
  proposalId?: string;
  id: string;
  linkedIds: readonly string[];
  decide: (
    current: WorkflowDocument | undefined,
    children: ReadonlyMap<string, WorkflowChild>,
    draft?: ProposalDocument,
  ) => { document: WorkflowDocument; decisions: Decision[] } | undefined;
}

export interface OrchestratorStore extends IssueSnapshotReader {
  readProposal(id: string): Promise<ProposalDocument | undefined>;
  openProposals(owner: string): Promise<ProposalSummary[]>;
  editProposal(input: ProposalEdit): Promise<ProposalDocument>;
  readWorkflow(id: string): Promise<WorkflowDocument | undefined>;
  recentWorkflows(
    owner: string | { scheduled: true },
  ): Promise<WorkflowDocument[]>;
  activeWorkflowIds(workId?: string): Promise<string[]>;
  transactWorkflow(
    input: WorkflowTransaction,
  ): Promise<WorkflowDocument | undefined>;

  readTrackerIssue(
    reference: IssueReference,
  ): Promise<TrackerIssueProjection | undefined>;
  writeTrackerIssue(projection: TrackerIssueProjection): Promise<void>;
  listTrackerIssues(input: {
    limit: number;
    cursor?: string;
  }): Promise<{ issues: TrackerIssueProjection[]; nextCursor?: string }>;
  /** Read-only durable feeds, each read to exhaustion (paged at the
   *  datastore), so the snapshot is complete. */
  readLifecycleMetricRecords(
    input: LifecycleMetricRead,
  ): Promise<LifecycleMetricRecords>;
  readTask(id: TaskId): Promise<VersionedTask | undefined>;
  /**
   * The task document of each given task in one datastore pass, keyed by
   * {@link taskKey}: a batched document read rather than one round trip per
   * task. A task with no document is absent from the map, matching
   * {@link readTask} returning undefined.
   */
  readTasks(ids: readonly TaskId[]): Promise<Map<string, VersionedTask>>;
  readRun(runId: string): Promise<Run | undefined>;
  /** A run and its task as of one moment, for a decision that compares them. */
  readRunWithTask(
    runId: string,
  ): Promise<{ run: Run; task: Task | undefined } | undefined>;
  /** Reserve the exact head against duplicate publication and live manual requests. */
  claimPausedApproval(id: TaskId, head: string): Promise<boolean>;
  pendingPausedApproval(id: TaskId, head: string): Promise<boolean>;
  /** Release an unsent claim, or retain the published head as a dedupe fence. */
  finishPausedApproval(
    id: TaskId,
    head: string,
    reviewId?: number,
  ): Promise<void>;
  readActiveRun(id: TaskId): Promise<Run | undefined>;
  listRuns(id: TaskId): Promise<Run[]>;
  /**
   * Every run of each of the given tasks in one datastore pass, keyed by
   * {@link taskKey}. Equivalent to calling {@link listRuns} per id, but the
   * Firestore implementation issues one equality-only query per bounded chunk
   * of tasks instead of one per task, so a console
   * surface listing hundreds of tasks stops paying hundreds of round trips.
   *
   * Contract: every requested id is present in the map, mapped to `[]` when
   * the task has no runs; a task absent from the input is absent from the
   * map. Ordering within a task is unspecified, exactly as for
   * {@link listRuns}.
   */
  listRunsForTasks(ids: readonly TaskId[]): Promise<Map<string, Run[]>>;
  /**
   * The task and last update of every run last updated at or after `since`
   * whose reported `result.summary` is exactly `summary` (for example
   * `report`), across all tasks and states, in no particular order. Lets a reader find the few tasks a
   * result can matter to without scanning every task and run. Only these two
   * fields are read: a run document carries its whole event history.
   */
  listRunRefsWithSummary(summary: string, since: string): Promise<RunRef[]>;
  /**
   * Recompute a task's stored item state (`derived`, #3566) from its current
   * runs, in one transaction, without changing its revision. For tasks last
   * written before the state was stored. False when the task does not exist
   * or one of its runs cannot be read.
   */
  refreshTaskDerived(id: TaskId): Promise<boolean>;
  /** Store a run's whole final message out of line, as the chunks
   * `splitRunMessage` produced. Content-addressed by `overflow.sha256` and
   * idempotent; never changes the run document. */
  writeRunMessage(input: {
    runId: string;
    overflow: RunMessageOverflow;
    chunks: readonly string[];
  }): Promise<void>;
  /** The whole message `overflow` names, or undefined when any chunk is
   * missing or the joined text does not match its digest. */
  readRunMessage(input: {
    runId: string;
    overflow: RunMessageOverflow;
  }): Promise<string | undefined>;
  /** Store what a run's worker saw its agent do, beside the run and never
   * in its document: a Console from before evidence existed reads the run
   * as it always did.
   *
   * The record belongs to the claim that reported it: it is stored under
   * that claim's fingerprint and read back only through the claim the run
   * holds or settled under. So a claim the run was taken from can never
   * replace the record of the claim that has it now, however late its write
   * lands. The first record under a claim stands; resolves false, writing
   * nothing, when one is already there.
   *
   * One unconditional write to a document nothing else reads in a
   * transaction: it takes no lock on the run, so a slow or abandoned
   * evidence write can never hold up the run's completion. */
  writeRunEvidence(input: {
    runId: string;
    /** The authenticated queue token hash. */
    claimFingerprint: string;
    evidence: RunEvidence;
  }): Promise<boolean>;
  /** The evidence recorded under each run's own claim, by run id. A run
   * that was never claimed, has none, or whose stored evidence no longer
   * parses is absent. */
  readRunEvidence(
    runs: readonly Pick<Run, 'runId' | 'queue'>[],
  ): Promise<Map<string, RunEvidence>>;

  /**
   * Atomically reads a task's current lock and the one matching durable
   * request identity, decides a new request, and (when accepted) commits it.
   * The historical match is checked before the live mutex so a retried
   * request maps to its original terminal run even if another request has
   * since taken the lock.
   *
   * Implementations must run `decide` (including an optional immutable Work
   * compatibility check from `Orchestrator.request`) and the accepted
   * decision's writes in one transaction. This is deliberately a store
   * primitive rather than a route concern: every `Orchestrator.request()`
   * caller gets the same durable idempotency contract.
   */
  transactRequest(input: {
    taskId: TaskId;
    requestId: string;
    requestSource: RequestSource;
    /** Optional opaque first-request binding. The first source request binds
     * to its canonical identity; later distinct source requests retain their
     * own identities. The store resolves it inside this same transaction as
     * history lookup and any new Run. */
    requestBinding?: RequestBinding;
    readProviderRouting?: boolean;
    readGithubProjection?: boolean;
    sourceRevision?: WorkRevision;
    decide(state: RequestTransactionState): Decision | Refusal;
  }): Promise<Decision | Refusal>;

  /**
   * Atomically reads one run and its task, decides a transition, and commits
   * it. Unlike `apply`, this transaction observes the run document too, so a
   * concurrent queue claim cannot be overwritten by a decision made from an
   * older `queue.state` snapshot.
   */
  transactRun(input: {
    runId: string;
    queueEligibilityPipelines?: readonly string[];
    /** The decision clock the review budget is read at; defaults to now. */
    queueEligibilityAt?: string;
    /** Evaluated from the consistent local snapshot before global reads. */
    shouldReadQueueEligibility?: (
      state: Pick<RunTransactionState, 'task' | 'run'>,
    ) => boolean;
    decide(state: RunTransactionState): Decision | Refusal;
  }): Promise<Decision | Refusal>;
  apply(input: {
    decision: Decision;
    /** Revision the decision was computed against; undefined = task is new. */
    expectedRevision: number | undefined;
  }): Promise<void>;

  /**
   * Starts one bounded exact-GitHub refresh for an anchor. The returned
   * generation is a fence: only its matching apply may replace the stored
   * snapshot. A later webhook/backfill refresh therefore makes any older
   * in-flight GitHub read harmless without interpreting partial deliveries.
   */
  beginGithubAnchorProjectionRefresh(
    anchor: GithubAnchorProjection['anchor'],
  ): Promise<number>;

  /** Replaces the projection only if this refresh generation is still live. */
  applyGithubAnchorProjectionRefresh(input: {
    anchor: GithubAnchorProjection['anchor'];
    generation: number;
    /** Omitted only for an explicit GitHub deletion tombstone. */
    projection?: GithubAnchorProjection;
  }): Promise<boolean>;

  /** Reads one stored GitHub-anchor projection for webhook signal updates.
   * This is a point lookup, never a queue-discovery primitive. */
  readGithubAnchorProjection(
    anchor: GithubAnchorProjection['anchor'],
  ): Promise<GithubAnchorProjection | undefined>;

  /** Point lookups for many anchors in batched reads; the result is aligned
   * with `anchors`, undefined where an anchor has no stored projection. */
  readGithubAnchorProjections(
    anchors: readonly GithubAnchorProjection['anchor'][],
  ): Promise<(GithubAnchorProjection | undefined)[]>;

  /** The anchors of pull requests merged at or after `since` (ISO), read
   * from the webhook-maintained projections rather than from GitHub. */
  listGithubAnchorsMergedSince(
    since: string,
  ): Promise<GithubAnchorProjection['anchor'][]>;

  /** `readGithubAnchorProjections` limited to the merge-evidence fields,
   * aligned with `anchors`, undefined where an anchor has no projection. */
  readGithubAnchorMergeEvidence(
    anchors: readonly GithubAnchorProjection['anchor'][],
  ): Promise<(GithubAnchorMergeEvidence | undefined)[]>;

  /** Every currently-open GitHub anchor known to the control plane, newest
   * source update first. Phase 2 will use this bounded server-owned feed for
   * Bridge, Inbox, and Agents after the explicit projection backfill. */
  listOpenGithubAnchorProjections(
    limit?: number,
  ): Promise<GithubAnchorProjection[]>;

  /** A bounded, cursor-paginated form of the open-anchor feed.  This is the
   * console queue's discovery primitive: selection happens after every page
   * has been read from the persisted control plane, never after a truncated
   * prefix and never by falling back to GitHub. */
  listOpenGithubAnchorProjectionPage(input: {
    limit: number;
    cursor?: OpenGithubAnchorProjectionCursor;
  }): Promise<OpenGithubAnchorProjectionPage>;

  /**
   * Atomically leases up to `limit` pending or expired outbox entries. Every
   * returned entry is exclusively owned by its `claimId` until
   * `leaseExpiresAt`; attempts increments only for claims actually acquired
   * -- including expired-lease recovery, which is a claim but not itself a
   * delivery attempt (see `OutboxEntry.attempts`'s doc comment in
   * `model.ts`).
   *
   * `excludeEntryIds` (#1548), when given, skips those entryIds when
   * choosing which *pending* entries to claim -- it does not affect expired-
   * lease recovery. A caller draining entries one at a time uses this to
   * keep a persistently-failing entry it already tried this invocation from
   * being reclaimed ahead of every other pending entry: an implementation's
   * claim order (see `byOutboxClaimFairness` in `model.ts`) favors an
   * entry's `attempts` count over anything else, but two due entries tied
   * on `attempts` -- e.g. a batch that just failed together -- would
   * otherwise still let the same one win the tie every time, indefinitely,
   * without this exclusion.
   *
   * A *pending* entry whose `nextAttemptAt` is still in the future (#1548
   * follow-up: backoff after a delivery failure) is likewise skipped --
   * silently, the same as `excludeEntryIds` -- until that instant passes;
   * this never affects expired-lease recovery either, since a lease can
   * only be outstanding on an entry that was itself already eligible to be
   * claimed. Skipping it this way, rather than returning it and having the
   * caller decline to act on it, keeps a backing-off entry from being
   * mistaken for a claim this invocation attempted and failed.
   */
  claimPendingOutbox(input: {
    limit: number;
    now: string;
    leaseExpiresAt: string;
    excludeEntryIds?: ReadonlySet<string>;
  }): Promise<LeasedOutboxEntry[]>;
  /**
   * Completes or releases a lease only while `claimId` still owns it. Returns
   * false for missing entries and stale claims without changing stored state.
   * `'failed'` (#1548) retires an entry permanently -- see `OutboxEntry`'s
   * `failed` state in `model.ts`.
   *
   * `firstFailedAt`/`nextAttemptAt`/`deliveryFailures` (#1548 follow-up),
   * when given, are written onto the entry atomically with the state
   * transition -- the caller uses this when releasing a real delivery
   * failure back to `pending` (or retiring it to `failed`) to record the
   * elapsed-time/backoff bookkeeping in the same transaction, rather than
   * as a separate write a crash could tear apart from the settle itself.
   * Omitted (`undefined`) leaves the corresponding field on the stored
   * entry unchanged -- every other settle path (a successful delivery, a
   * permanent failure) omits all three and so never touches them.
   */
  settleOutbox(input: OutboxSettlement): Promise<boolean>;
  /** Makes a pending entry that is waiting out `nextAttemptAt` claimable now.
   * Returns false when the entry is missing, not pending, or already due, so
   * a webhook wake never touches a leased or settled entry. */
  wakeOutbox(input: { entryId: string; now: string }): Promise<boolean>;
  /** Operator retirement of one pending entry (#3699). Returns false when the
   *  entry is missing, leased by a live drain, or already settled. */
  retireOutbox(input: { entryId: string; now: string }): Promise<boolean>;
  /** Tasks whose waiting delivery binding matches this pull request or repository. */
  readWaitingDeliveryTasks(binding: {
    repo: string;
    number?: number;
  }): Promise<VersionedTask[]>;

  /** Live runs whose startup or execution deadline expired at `now`; excludes queued waits. */
  listExpiredRuns(now: string): Promise<Run[]>;

  /**
   * Every native (work-anchored) task; GitHub-anchored tasks are excluded.
   * Newest first (workId is a ULID, so lexicographic order on it is
   * creation order) -- the caller may still re-sort what it renders, but
   * a caller that doesn't gets the most useful order for free. This is a
   * read: the console's items API needs "what native work exists", a
   * question the per-task accessors above cannot answer, and nothing in
   * the decision layer uses it.
   *
   * `limit` bounds the read at the store, not just what the caller renders
   * -- default 200, so an unbounded caller still can't force a full table
   * scan. `before`, when given, is a `workId` from a previous page's last
   * entry: the read starts strictly after it in the same newest-first
   * order, so repeatedly calling with the previous page's last `workId`
   * walks every native task exactly once, oldest page last -- the cursor
   * `work-router.ts`'s `list` exposes as `nextCursor` (issue #1546: the
   * single `limit`-bounded read this replaced silently dropped any native
   * task past the newest `limit`, however that page's items were later
   * filtered).
   */
  /** Stable source identity mapped once to a time-ordered native Work ID.
   * This reservation can exist before its Task is committed. Read-only callers
   * must verify the Task exists before reporting an existing Work binding. */
  readSourceWorkId(sourceKey: string): Promise<string | undefined>;

  resolveSourceWorkId(
    sourceKey: string,
    candidateWorkId: string,
  ): Promise<string>;

  /** List newest native tasks in work-ID order. A state filter uses the
   * backfilled projection. When coverage is incomplete, the store may return
   * an unfiltered page. Callers still apply the state filter and page by the
   * last row. */
  listNativeTasks(
    limit?: number,
    before?: string,
    state?: TaskDerived['state'],
  ): Promise<VersionedTask[]>;

  /**
   * Every task anchor, newest-updated first. This is the console's
   * authoritative work-projection feed: unlike {@link listNativeTasks}, it
   * includes GitHub anchors once they carry a `work` payload as well as
   * native work items.
   *
   * The cursor names the final task in a prior page. `updatedAt` alone is
   * not enough -- two decisions can legitimately share one clock instant --
   * so the stable task key is the required tiebreaker. The store returns a
   * bounded raw page; callers that filter derived state must keep following
   * `before` until it is exhausted rather than treating an empty filtered
   * page as the end of the feed.
   */
  listTasks(limit?: number, before?: TaskListCursor): Promise<VersionedTask[]>;

  /**
   * The newest tasks carrying a stored sort key (#3566), newest first: parked
   * or failed tasks for `stoppedAt`, event work for `eventAt`. Tasks without
   * the key are skipped, so a page holds only matching tasks. The cursor is
   * `listTasks`'s shape with `updatedAt` holding the key's value.
   */
  listTasksBySortKey(
    key: TaskSortKey,
    limit?: number,
    before?: TaskListCursor,
  ): Promise<VersionedTask[]>;

  /** Every live (`pending`/`running`) run, lease or no lease. */
  listLiveRuns(): Promise<Run[]>;
  /** One bounded recovery page; retry scheduling rotates unresolved actions.
   * The time filter is eligibility to fence IO, never permission to unlock. */
  listCredentialOperations(input: {
    now: string;
    limit: number;
  }): Promise<Run[]>;

  /** Read-only consistent snapshot of durable provider admission. Every live
   * run is read (paged at the datastore); invalid data rejects instead of
   * implying an empty or partial queue. */
  readQueueAdmissionStatus(input: {
    pipelines: readonly string[];
    now: string;
  }): Promise<QueueAdmissionStatus>;

  /**
   * The most recently updated runs across every anchor, newest first and
   * bounded at the datastore. This is the console activity feed: unlike
   * `listRuns`, it never requires scanning tasks or repositories first.
   * `since` optionally bounds updatedAt inclusively for rolling metrics.
   * `before` names the final run of a prior page (newest-first by
   * `updatedAt`, ties by run id), so a reader can page back through history.
   */
  listRecentRuns(
    limit: number,
    before?: RunListCursor,
    since?: string,
  ): Promise<Run[]>;

  /** Writes `run.queue = { state: 'queued' }` on a QueueExecutor run the
   *  drain is handling. Idempotent: a run already `queued`
   *  or `claimed` is left untouched. */
  enqueueRun(input: { runId: string; now: string }): Promise<void>;

  /** Transactionally claims a provider-fair `queued` run whose `pipeline` is
   *  one of `pipelines`: least live claimed occupancy across providers, then
   *  the oldest provider head, then durable 4:2:1 urgent/normal/background
   *  turns with FIFO within each class (historical absence means normal)
   *  and enforcing server-owned provider ceilings. Sets `queue.state = 'claimed'`
   *  plus `claimedAt`/`startDeadlineAt`/`claimedBy`/`tokenHash` and refreshing the execution
   *  lease in the same transaction. `undefined` when nothing is queued for
   *  those pipelines. */
  claimQueuedRun(input: {
    pipelines: readonly string[];
    now: string;
    claimedBy: string;
    /** The claiming principal's authenticated subject, recorded as
     *  `queue.claimedBySubject`; only that principal may report the run's
     *  worker exit. */
    claimedBySubject: string;
    tokenHash: string;
    placementAware?: boolean;
    reviewOnly?: boolean;
    /** Leaves `background` runs queued. */
    skipBackground?: boolean;
    deferScheduledDreams?: boolean;
    excludeReviews?: boolean;
    allowOperatorReviewRequests?: boolean;
    automaticReviewsEnabledSince?: string | null;
  }): Promise<Run | undefined>;

  /** Returns a still-live claim to the queue only when the exact claimant
   * and token hash still own it. Used when admission cannot verify an
   * external precondition before exposing the token to a worker, and when a
   * summary defers an unavailable endpoint. One transaction applies
   * `releaseQueuedClaim`: a deferral queues the run from `deferredUntil`, and
   * an attempt whose source revision was superseded while claimed is canceled
   * and its desired revision admitted instead. */
  releaseQueuedRunClaim(input: {
    runId: string;
    claimedBy: string;
    tokenHash: string;
    now: string;
    deferredUntil?: string;
  }): Promise<boolean>;

  /** Every live run with `queue.state === 'queued'`, oldest first. An
   * optional `limit` bounds the result after terminal entries are removed. */
  listQueuedRuns(limit?: number): Promise<Run[]>;
  /** Read-only prefilter; decisions must recheck these records transactionally. */
  /** Undefined when this store has no configured budget. */
  readReviewBudget?(now: string): Promise<
    | {
        limit: number;
        remaining: number | null;
        /** Absent when the budget or claim record cannot be read. */
        window?: ReviewBudgetWindow;
      }
    | undefined
  >;

  readProviderCooldowns(
    pipelines: readonly string[],
  ): Promise<Readonly<Record<string, unknown>>>;
  /** Clears the observed quota hold while preserving an overlapping expiry-only hold. */
  clearProviderCooldown(
    pipeline: string,
    observed: Pick<ProviderCooldown, 'runId' | 'observedAt'>,
    now: string,
  ): Promise<boolean>;
  /** Record when a provider's shared login next refreshes. Newer
   * observations replace older ones; an older one is ignored. */
  recordCredentialWindow(window: ProviderCredentialWindow): Promise<void>;
  readCredentialWindow(
    pipeline: string,
  ): Promise<ProviderCredentialWindow | undefined>;
}

/** Generic durable request-binding metadata. Callers own the binding key and
 * canonical request identity; the orchestrator atomically records the first
 * source request that presents this binding. */
export interface RequestBinding {
  readonly bindingKey: string;
  readonly canonicalRequestId: string;
}

/** Cursor for the global recent-run feed: the final run of a prior page. */
export interface RunListCursor {
  readonly updatedAt: string;
  readonly runId: string;
}

/** Opaque-at-the-API-boundary cursor for the all-anchor task feed. */
/** A stored item-state sort key a task listing can be ordered by. */
export type TaskSortKey = 'stoppedAt' | 'eventAt';

export interface TaskListCursor {
  readonly updatedAt: string;
  readonly taskKey: string;
}

export interface VersionedTask {
  readonly task: Task;
  readonly revision: number;
  /** Stored item state (#3566); absent until a write or the backfill sets it. */
  readonly derived?: TaskDerived;
}

/** The single consistent snapshot supplied to a request transaction. */
export interface RequestTransactionState {
  readonly githubProjection?: GithubAnchorProjection;
  /** Read only for source-ordered label handoffs, inside the claim transaction. */
  readonly latestRun?: Run;
  readonly retainedClaims?: readonly Run[];
  readonly task: VersionedTask | undefined;
  readonly activeRun: Run | undefined;
  /** The request identity resolved by the store's optional binding. */
  readonly requestId: string;
  /** A previous run for this task with the resolved request id. */
  readonly previousRun: Run | undefined;
  readonly previousSourceRevision?: WorkRevision;
}

/** Thrown by `apply` when the compare-and-set loses. Callers retry by
 *  re-reading and re-deciding; they never force the write. */
export class StoreConflict extends Error {
  override readonly name = 'StoreConflict';
  constructor(id: TaskId) {
    super(`Concurrent update to task ${taskKey(id)}`);
  }
}
