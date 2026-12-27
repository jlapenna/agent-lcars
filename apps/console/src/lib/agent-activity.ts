import {
  awaitsStartTime,
  isWorkAnchor,
  type OrchestratorStore,
  type Run as OrchestratorRun,
  type RunListCursor,
  runRecoveryDeadline,
  type Task,
  taskKey,
} from '@agent-lcars/orchestrator';
import { readStoredWorkSpec, type StoredPipeline } from '@agent-lcars/work';

import {
  type AutoscalerStatusResult,
  getAutoscalerStatuses,
} from './autoscaler-status';
import { controlPlaneRepository } from './deployment';
import { repoItemKey, type WatchedRepo } from './github-client';
import { itemHref } from './item-href';
import { createOrchestratorRuntime } from './orchestrator-runtime';
import {
  RUN_HISTORY_MINUTES,
  type RunTimeline,
  runTimeline,
} from './run-history';
import {
  arcRunnerCount,
  fleetCapacity,
  RUNNER_STATUS_STALENESS_MS,
} from './runner-status-contract';

// Re-exported from github-client.ts, which owns the server-side watched-repo
// boundary; the pure integration shape itself lives in watched-repo.ts.
export type { AgentPipeline } from './github-client';
import { logger } from '@agent-lcars/logging';

// Direct provider invocations share a two-hour runtime allowance.
// The renewable run lease is separate from this wall-clock budget.
export const RUN_TIMEOUT_MINUTES = 120;

// Claude direct workers have a 200-turn budget. OpenCode has no equivalent
// turn cap, so the turn-budget gauge only renders for `pipeline === 'claude'`
// runs - see LiveRunRow in agent-activity-panel.tsx.
export const MAX_TURNS_BUDGET = 200;

/** Terminal outcome count projected onto AgentActivity.recentRuns. */
const RECENT_RUN_LIMIT = 8;
/** Small bounded overfetch allows the global feed to contain live runs while
 * the console still renders up to RECENT_RUN_LIMIT terminal outcomes. */
const RECENT_RUN_FETCH_LIMIT = RECENT_RUN_LIMIT * 3;
/** One updatedAt-ordered read serves both: its first RECENT_RUN_FETCH_LIMIT
 * runs are the outcome feed, and it is paged back this many runs at a time
 * until it reaches RUN_HISTORY_MINUTES for the readouts' sparklines. The
 * first page is only the outcome feed's size: a 30-minute window held a
 * median of 4 runs (p90 15) on 2026-11-25, so a 100-run first page read
 * about 800 KB of runs every render that nothing displayed. */
const RUN_HISTORY_PAGE_SIZE = 100;
/** The warning a failed recent-run read leaves, so a count drawn from
 * `recentRuns` can say unavailable instead of zero. */
export const RECENT_RUNS_UNAVAILABLE =
  'Authoritative recent run activity unavailable.';

/** The warning a failed live-run read leaves: anything judged idle for want
 * of a live run may be busy. */
export const LIVE_RUNS_UNAVAILABLE =
  'Authoritative live run activity unavailable.';

/** The warning a failed outcome-history page read leaves. */
export const OLDER_OUTCOMES_UNAVAILABLE = 'Older run outcomes unavailable.';
/** A run whose task metadata did not parse: the live list or outcome feed
 * left it out. */
export const INVALID_TASK_METADATA =
  'Authoritative run activity contains invalid task metadata.';

/** Runs read per page of the finished-run (outcome) history. */
export const OUTCOME_PAGE_SIZE = 25;

/** Newest-first runs back to `since` (ISO), paged until the feed passes it. */
async function readRecentRunsSince(
  store: Pick<OrchestratorStore, 'listRecentRuns'>,
  since: number,
): Promise<{ runs: OrchestratorRun[]; reachedSince: boolean }> {
  const runs: OrchestratorRun[] = [];
  let before: RunListCursor | undefined;
  for (;;) {
    const size =
      before === undefined ? RECENT_RUN_FETCH_LIMIT : RUN_HISTORY_PAGE_SIZE;
    const page = await store.listRecentRuns(size, before);
    runs.push(...page);
    const last = page.at(-1);
    if (page.length < size || last === undefined)
      return { runs, reachedSince: true };
    if (Date.parse(last.updatedAt) < since) return { runs, reachedSince: true };
    // A feed that does not advance cannot reach `since`; withhold history.
    if (before?.runId === last.runId) return { runs, reachedSince: false };
    before = { updatedAt: last.updatedAt, runId: last.runId };
  }
}

export type AgentRunStatus = 'queued' | 'running' | 'completed';
export type AgentRunConclusion = 'success' | 'failure' | 'cancelled' | 'other';

export interface AgentRun {
  /** The exact authoritative orchestrator run id, suitable for telemetry
   * joins. */
  id: string;
  /** The anchor's repository (a GitHub anchor itself, or a native Work
   * item's declared target). It is presentation metadata, never runner
   * capacity or execution-state truth. */
  repo: WatchedRepo;
  /** The pipeline selected at admission and persisted on the run: a coding
   * pipeline, or internal recipe/summary work. */
  pipeline: StoredPipeline;
  status: AgentRunStatus;
  conclusion?: AgentRunConclusion;
  /** Settled outcome summary (e.g. `provider-limit` or `provider-capacity`)
   * projected from `OrchestratorRun.result.summary` when present. */
  outcomeSummary?: string;
  url: string;
  /** Operator-facing task title projected from the owning Task record. */
  displayTitle: string;
  /** Present for GitHub anchors; absent for native Work. */
  issueNumber?: number;
  /** Present for native Work anchors; this is the stable logical-task key
   * when no GitHub issue number exists. */
  workId?: string;
  createdAt: string;
  updatedAt: string;
  /**
   * Queued: seconds spent waiting for a runner. Running: seconds since the
   * run started. Completed: total run duration.
   */
  elapsedSeconds: number;
  queue?: import('@agent-lcars/work/derive').ItemRunView['queue'];
}

/** The server-owned autoscaler telemetry aggregate. Runners are ephemeral,
 * can scale to zero when idle, and have no useful repository affiliation. */
export interface FleetSummary {
  /** Fresh ARC GitHub Actions runners online; absent is not scaled-to-zero.
   * Counted from the host inventory's runner pods when it carries them, else
   * the lanes' registered runners. */
  online?: number;
  busy?: number;
  /** The lanes' registered runners: the per-minute runner history's own
   * measure, which `online` replaces once pods are listed. */
  registered?: number;
  /** The denominator of `online`: every ARC runner pod in the inventory, or
   * without one the lanes' configured maximum; absent when neither is known
   * (a lane with no maximum). */
  capacity?: number;
  /** Earliest ARC producer expiry; one stale lane invalidates the total. */
  githubExpiresAt?: string;
  directExecutor?: {
    ready: boolean;
    maxConcurrent: number;
    /** Original producer deadline, never the dashboard fetch/heartbeat time. */
    expiresAt: string;
  };
}

export interface AgentActivity {
  /** Every live (queued or running) authoritative broker run, with no
   * representative-attempt collapsing: #306 removed the
   * old "pick one representative attempt per (issue, pipeline) key and
   * silently drop the rest" behavior, since a duplicate dispatch (or a
   * genuine retry-in-flight) is exactly the kind of anomaly an operator
   * needs to see, not a rendering inconvenience to smooth over. Two attempts
   * racing the same repo/issue/pipeline both appear here; `logical-work.ts`'s
   * `deriveLogicalWork` is what groups them
   * into one `LogicalWork` card with a visible "N attempts" disclosure -
   * this field itself is the raw, ungrouped truth. A run the orchestrator no
   * longer treats as recoverable (see {@link isRecoverableRun}) is excluded
   * here: the reconciler settles it as lost, so counting it as an active
   * dispatch would be a promise the console cannot keep. */
  liveRuns: AgentRun[];
  recentRuns: AgentRun[];
  /** Where the outcome history continues after `recentRuns`: the last run
   * the outcome feed considered. Absent when the feed holds no older run. */
  olderOutcomes?: RunListCursor;
  /** Missing subfields indicate unavailable capacity, never a real zero. */
  fleet?: FleetSummary;
  /** Lifecycle counts from authoritative Run records, never scale-set
   * telemetry. `claimed` remains pending until its executor starts it. Unlike
   * `liveRuns` this is the full store-side live set: past its deadline a run
   * still holds its admission slot until the sweep releases it. */
  queue?: QueueRunSummary;
  /** The live runs `liveRuns` draws, counted per pipeline from the broker
   * runs themselves, before task projection: a run whose task cannot be read
   * drops out of `liveRuns` but still counts here. Absent when the live read
   * failed. Agents' running and queued figures read this. */
  liveByPipeline?: Readonly<Record<string, LivePipelineCount>>;
  /** Every run live at any point in the last RUN_HISTORY_MINUTES, for the
   * Queue depth and Agents running sparklines. Absent when a read failed,
   * a run's repository is unknown, or the bounded read did not reach back
   * that far: a partial history would draw a quieter past than the real one. */
  runHistory?: RunTimeline[];
  /** Human-readable notes when a section above degraded instead of crashing. */
  warnings: string[];
}

/** ARC runners and direct-executor health are separate measures. Never add
 * Kubernetes agent Jobs to the GitHub Actions runner count. */
export function fleetFromAutoscalerStatuses(
  status: AutoscalerStatusResult,
): FleetSummary {
  const lanes = status.lanes ?? [];
  const executor = status.queueExecutor;
  const inventory = status.hostInventory;
  // One snapshot for both halves of "online/total": the inventory's pods when
  // it lists them, so the fraction never mixes two producers' counts.
  const pods = arcRunnerCount(inventory?.runners, lanes);
  const capacity = pods?.total ?? fleetCapacity(lanes);
  const registered = lanes.reduce(
    (count, lane) => count + lane.registeredRunners,
    0,
  );
  return {
    ...(lanes.length === 0 || status.lanesIncomplete
      ? {}
      : {
          online: pods?.online ?? registered,
          registered,
          busy: lanes.reduce((count, lane) => count + lane.runningJobs, 0),
          ...(capacity === undefined ? {} : { capacity }),
          // The earliest producer behind the figures sets their expiry.
          githubExpiresAt: new Date(
            Math.min(
              ...lanes.map((lane) => Date.parse(lane.updatedAt)),
              ...(pods && inventory ? [Date.parse(inventory.updatedAt)] : []),
            ) + RUNNER_STATUS_STALENESS_MS,
          ).toISOString(),
        }),
    ...(executor === undefined
      ? {}
      : {
          directExecutor: {
            ready: executor.ready,
            maxConcurrent: executor.maxConcurrent,
            expiresAt: new Date(
              Date.parse(executor.updatedAt) + RUNNER_STATUS_STALENESS_MS,
            ).toISOString(),
          },
        }),
  };
}

export interface LivePipelineCount {
  running: number;
  queued: number;
}

export interface QueueRunSummary {
  queued: number;
  claimed: number;
  running: number;
}

/**
 * Counts direct-executor lifecycle state from broker Runs. Scale-set status
 * measures hosted-runner capacity and must not be used as queue occupancy.
 */
export function queueFromLiveRuns(
  runs: readonly OrchestratorRun[],
): QueueRunSummary {
  const summary: QueueRunSummary = { queued: 0, claimed: 0, running: 0 };
  for (const run of runs) {
    if (run.state === 'running') {
      summary.running += 1;
    } else if (run.state === 'pending' && run.queue?.state === 'claimed') {
      summary.claimed += 1;
    } else if (run.state === 'pending') {
      summary.queued += 1;
    }
  }
  return summary;
}

/** Recoverable live runs per pipeline, by the status `liveRuns` gives them. */
export function liveByPipeline(
  runs: readonly OrchestratorRun[],
): Record<string, LivePipelineCount> {
  const counts: Record<string, LivePipelineCount> = {};
  for (const run of runs) {
    const count = (counts[run.pipeline] ??= { running: 0, queued: 0 });
    if (statusFor(run) === 'running') count.running += 1;
    else count.queued += 1;
  }
  return counts;
}

/**
 * Direct link to the GitHub anchor of an authoritative run. Native Work runs
 * have no issue anchor and therefore no GitHub URL.
 */
export function issueUrlForRun(run: AgentRun): string | undefined {
  return run.issueNumber === undefined
    ? undefined
    : `https://github.com/${run.repo.owner}/${run.repo.name}/issues/${run.issueNumber}`;
}

/**
 * A live run queued longer than this almost certainly means the autoscaler
 * isn't supplying it a runner - distinct from "zero runners registered",
 * which is a normal scaled-to-zero idle state on its own.
 */
const QUEUE_STALL_THRESHOLD_SECONDS = 300;

/** The longest-stalled queued live run, if any - used to drive the queue
 * health warning (and its "queued for Xm" message). */
export function findStalledQueuedRun(
  liveRuns: AgentRun[],
): AgentRun | undefined {
  return liveRuns
    .filter(
      (run) =>
        run.status === 'queued' &&
        run.elapsedSeconds > QUEUE_STALL_THRESHOLD_SECONDS,
    )
    .sort((a, b) => b.elapsedSeconds - a.elapsedSeconds)[0];
}

/** One or more live runs clustered onto the same issue/PR - e.g. two
 * pipelines racing the same item, or a stray duplicate dispatch. */
export interface LiveRunGroup {
  /** `repoItemKey(repo, issueNumber)` for a run whose issue number parsed;
   * a synthetic `run-<id>` key for native Work runs, so they never collide
   * with issue-anchored activity. */
  key: string;
  issueNumber?: number;
  runs: AgentRun[];
}

/**
 * Clusters live runs by the issue/PR they're working, preserving each
 * group's and each run's first-seen order - the In Flight panel renders
 * runs racing the same item together instead of scattered across the flat
 * list (#239).
 */
export function groupLiveRunsByIssue(liveRuns: AgentRun[]): LiveRunGroup[] {
  const groups = new Map<string, LiveRunGroup>();
  for (const run of liveRuns) {
    const key =
      run.issueNumber === undefined
        ? `run-${run.id}`
        : repoItemKey(run.repo, run.issueNumber);
    const existing = groups.get(key);
    if (existing) {
      existing.runs.push(run);
    } else {
      groups.set(key, { key, issueNumber: run.issueNumber, runs: [run] });
    }
  }
  return Array.from(groups.values());
}

/**
 * The shared "is this a duplicate dispatch" rule, generic over any run
 * shape: group the caller's own notion of "live" runs by the caller's own
 * notion of "pipeline", and keep only the groups with more than one member.
 * Two run types disagree on both notions - `AgentRun.status` is
 * `queued|running` (this module), `OrchestratorRun.state` is
 * `pending|running` (`task-detail.ts`) - so both live/pipeline selection is
 * left to the caller rather than baked in once. `duplicateLivePipelineGroups`
 * below and `task-detail.ts`'s `nativeRunAnomalies` are the two thin
 * adapters over this one rule; a future change to the rule itself only has
 * to happen here.
 */
export function duplicateLiveGroups<T, K extends string = string>(
  runs: readonly T[],
  options: { isLive: (run: T) => boolean; pipeline: (run: T) => K },
): Map<K, T[]> {
  const live = runs.filter(options.isLive);
  const byPipeline = new Map<K, T[]>();
  for (const run of live) {
    const key = options.pipeline(run);
    const group = byPipeline.get(key);
    if (group) group.push(run);
    else byPipeline.set(key, [run]);
  }
  for (const [key, group] of byPipeline) {
    if (group.length <= 1) byPipeline.delete(key);
  }
  return byPipeline;
}

/**
 * The `AgentRun` adapter over `duplicateLiveGroups`: live means
 * `queued|running`, pipeline is `AgentRun.pipeline`. Two independent
 * renderers build their own formatting on top of this one counting rule
 * rather than each re-deriving it - the task/logical-work anomaly list
 * (`logical-work.ts`'s `duplicateRunAnomalies`, one anomaly line per
 * duplicated pipeline with the run IDs named) and the Bridge's "Active
 * dispatches" duplicate badge (`agent-activity-panel.tsx`'s
 * `duplicatePipelineSummary`, a short `"2 claude"`-style summary).
 *
 * Generic over `T extends AgentRun` so a caller passing `ExecutionAttempt[]`
 * (logical-work.ts) gets groups of `ExecutionAttempt` back, not a narrowed
 * `AgentRun[]` that would drop the extra fields its own formatting needs.
 */
export function duplicateLivePipelineGroups<T extends AgentRun>(
  runs: T[],
): Map<StoredPipeline, T[]> {
  return duplicateLiveGroups<T, StoredPipeline>(runs, {
    isLive: (run) => run.status === 'queued' || run.status === 'running',
    pipeline: (run) => run.pipeline,
  });
}

function repositoryFromTarget(targetRepo: string): WatchedRepo | undefined {
  const [owner, name, ...rest] = targetRepo.split('/');
  return owner && name && rest.length === 0 ? { owner, name } : undefined;
}

function taskSpec(task: Task | undefined): unknown {
  return (task?.work as Record<string, unknown> | undefined)?.['spec'];
}

/** Internal summary work names no target: it reads a source on the
 * console's behalf, so it belongs to the console's own repository. */
function nativeRepository(spec: { repo?: string }): WatchedRepo | undefined {
  return repositoryFromTarget(spec.repo ?? controlPlaneRepository());
}

function publicExecutionQueue(run: OrchestratorRun): AgentRun['queue'] {
  if (!run.queue) return undefined;
  const {
    state,
    claimedAt,
    startDeadlineAt,
    firstHeartbeatAt,
    providerProcessStartedAt,
    placement,
  } = run.queue;
  return {
    state,
    claimedAt,
    startDeadlineAt,
    firstHeartbeatAt,
    providerProcessStartedAt,
    placement,
  };
}

function statusFor(run: OrchestratorRun): AgentRunStatus {
  return run.state === 'pending'
    ? 'queued'
    : run.state === 'running'
      ? 'running'
      : 'completed';
}

function conclusionFor(run: OrchestratorRun): AgentRunConclusion | undefined {
  if (run.state === 'finished') return run.result?.ok ? 'success' : 'failure';
  if (run.state === 'canceled') return 'cancelled';
  return run.state === 'lost' ? 'failure' : undefined;
}

/** Projects one durable run with its owning task's metadata. Invalid native
 * payloads are not guessed at: callers surface a single authoritative-data
 * warning and retain the rest of the fleet feed. */
export function agentRunFromOrchestrator(
  run: OrchestratorRun,
  task: Task,
  now = Date.now(),
): AgentRun | undefined {
  const status = statusFor(run);
  const elapsedSeconds = Math.max(
    0,
    Math.round(
      ((status === 'completed' ? Date.parse(run.updatedAt) : now) -
        Date.parse(run.startAt ?? run.createdAt)) /
        1000,
    ),
  );
  if (!isWorkAnchor(run.task)) {
    const repo = repositoryFromTarget(run.task.repo);
    if (!repo) return undefined;
    const title =
      readStoredWorkSpec(taskSpec(task))?.title ?? `${run.pipeline} agent`;
    return {
      id: run.runId,
      repo,
      pipeline: run.pipeline as StoredPipeline,
      status,
      conclusion: conclusionFor(run),
      ...(run.result?.summary === undefined
        ? {}
        : { outcomeSummary: run.result.summary }),
      url: `https://github.com/${run.task.repo}/issues/${run.task.issue}`,
      displayTitle: `#${run.task.issue}: ${title}`,
      issueNumber: run.task.issue,
      createdAt: run.createdAt,
      updatedAt: run.updatedAt,
      elapsedSeconds,
      queue: publicExecutionQueue(run),
    };
  }

  const spec = readStoredWorkSpec(taskSpec(task));
  const repo = spec && nativeRepository(spec);
  if (!spec || !repo) return undefined;
  return {
    id: run.runId,
    repo,
    pipeline: spec.pipeline,
    status,
    conclusion: conclusionFor(run),
    ...(run.result?.summary === undefined
      ? {}
      : { outcomeSummary: run.result.summary }),
    url: itemHref(run.task),
    workId: run.task.workId,
    displayTitle: spec.title,
    createdAt: run.createdAt,
    updatedAt: run.updatedAt,
    elapsedSeconds,
    queue: publicExecutionQueue(run),
  };
}

/** Each history run's timeline under the same repository its projection
 * reports; one unknown repository withholds the whole history. */
function historyTimelines(
  runs: readonly OrchestratorRun[],
  taskByKey: ReadonlyMap<string, Task>,
): RunTimeline[] | undefined {
  const timelines: RunTimeline[] = [];
  const seen = new Set<string>();
  for (const run of runs) {
    if (seen.has(run.runId)) continue;
    seen.add(run.runId);
    let repo: WatchedRepo | undefined;
    if (isWorkAnchor(run.task)) {
      const spec = readStoredWorkSpec(
        taskSpec(taskByKey.get(taskKey(run.task))),
      );
      repo = spec && nativeRepository(spec);
    } else {
      repo = repositoryFromTarget(run.task.repo);
    }
    if (!repo) return undefined;
    timelines.push(runTimeline(run, repo));
  }
  return timelines;
}

/** The store's own liveness test, read at the console: a run whose recovery
 * deadline has passed is a loss the reconciler's `sweepExpired` settles as
 * `lost`, not work in flight. `listLiveRuns` keeps reporting such a run live
 * until that sweep reaches it, so drawing the console's live set straight from
 * it lists runs that provably stopped being recoverable — as the Bridge's
 * "Active dispatches" count and the fleet readout, which are the same number.
 * An unclaimed queue wait has no deadline (see `runRecoveryDeadline`) and so
 * stays, correctly, as work waiting for a runner rather than work lost. */
export function isRecoverableRun(
  run: OrchestratorRun,
  now: number = Date.now(),
): boolean {
  const deadline = runRecoveryDeadline(run);
  return deadline === undefined || Date.parse(deadline) > now;
}

export async function getAgentActivity(): Promise<AgentActivity> {
  const { store } = createOrchestratorRuntime();

  const warnings: string[] = [];
  const [liveRead, recentRead, autoscalerRead] = await Promise.allSettled([
    store.listLiveRuns(),
    readRecentRunsSince(store, Date.now() - RUN_HISTORY_MINUTES * 60_000),
    getAutoscalerStatuses(),
  ]);
  const autoscaler =
    autoscalerRead.status === 'fulfilled'
      ? autoscalerRead.value
      : { warnings: ['Runner autoscaler status unavailable.'] };

  if (liveRead.status === 'rejected') {
    logger.error(
      'agent-lcars: failed to list authoritative live runs:',
      liveRead.reason,
    );
    warnings.push(LIVE_RUNS_UNAVAILABLE);
  }
  if (recentRead.status === 'rejected') {
    logger.error(
      'agent-lcars: failed to list authoritative recent runs:',
      recentRead.reason,
    );
    warnings.push(RECENT_RUNS_UNAVAILABLE);
  }

  const invalidMetadata = { value: false };
  const project = (run: OrchestratorRun, task: Task | undefined) => {
    if (task === undefined) {
      invalidMetadata.value = true;
      return undefined;
    }
    const projected = agentRunFromOrchestrator(run, task);
    if (projected === undefined) invalidMetadata.value = true;
    return projected;
  };

  // Work shows a run that waits for its start time. It is not dispatch
  // activity until then, so no live list, count or stall warning has it.
  const readAt = Date.now();
  const authoritativeLiveRuns =
    liveRead.status === 'fulfilled'
      ? liveRead.value.filter((run) => !awaitsStartTime(run, readAt))
      : [];
  // The live set the console draws, minus runs the orchestrator itself no
  // longer treats as recoverable (see `isRecoverableRun`). Queue occupancy
  // still reads the full authoritative set: past its deadline a run holds its
  // admission slot until the sweep frees it, which is what the queue view and
  // the store's own admission read report.
  const liveRunsRead = authoritativeLiveRuns.filter((run) =>
    isRecoverableRun(run),
  );
  const unrecoverable = authoritativeLiveRuns.length - liveRunsRead.length;
  if (unrecoverable > 0) {
    // Keep the discrepancy visible rather than silently quieter: a run that
    // outlived its own deadline is one the reconciler has not swept yet.
    warnings.push(
      unrecoverable === 1
        ? 'A live run is past its recovery deadline, so it is not counted as an active dispatch.'
        : `${unrecoverable} live runs are past their recovery deadline, so they are not counted as active dispatches.`,
    );
  }
  const recentWindow =
    recentRead.status === 'fulfilled' ? recentRead.value.runs : [];
  const terminalRecentRuns = recentWindow
    .slice(0, RECENT_RUN_FETCH_LIMIT)
    .filter((run) => run.state !== 'pending' && run.state !== 'running');
  const historyStart = Date.now() - RUN_HISTORY_MINUTES * 60_000;
  const historyReached =
    liveRead.status === 'fulfilled' &&
    recentRead.status === 'fulfilled' &&
    recentRead.value.reachedSince;
  // A run that ended inside the window was last written inside it.
  // The two reads are not one snapshot. A run the recent read saw live
  // and the live read did not ended between them, at an unknown instant:
  // dropping it would undercount the past and keeping its stale state would
  // overcount now, so the history waits for the next, consistent read.
  const liveRunIds = new Set(
    liveRead.status === 'fulfilled'
      ? liveRead.value.map((run) => run.runId)
      : [],
  );
  const readsAgree = !recentWindow.some(
    (run) =>
      (run.state === 'pending' || run.state === 'running') &&
      !liveRunIds.has(run.runId),
  );
  const historyRuns =
    historyReached && readsAgree
      ? [
          ...authoritativeLiveRuns,
          ...recentWindow.filter(
            (run) =>
              run.state !== 'pending' &&
              run.state !== 'running' &&
              Date.parse(run.updatedAt) >= historyStart,
          ),
        ]
      : [];
  // Only the live list and outcome feed report invalid task metadata; a
  // history-only run with an unreadable task just withholds the history.
  const feedTaskKeys = new Set(
    [...liveRunsRead, ...terminalRecentRuns].map((run) => taskKey(run.task)),
  );
  const runsByTask = new Map<string, OrchestratorRun[]>();
  for (const run of [
    ...liveRunsRead,
    ...terminalRecentRuns,
    ...historyRuns.filter((run) => isWorkAnchor(run.task)),
  ]) {
    const key = taskKey(run.task);
    const runs = runsByTask.get(key);
    if (runs) runs.push(run);
    else runsByTask.set(key, [run]);
  }
  const taskByKey = new Map<string, Task>();
  await Promise.all(
    [...runsByTask.entries()].map(async ([key, runs]) => {
      const run = runs[0];
      if (run === undefined) return;
      try {
        const task = await store.readTask(run.task);
        if (task === undefined) {
          if (feedTaskKeys.has(key)) invalidMetadata.value = true;
        } else {
          taskByKey.set(key, task.task);
        }
      } catch (error) {
        logger.error(
          'agent-lcars: failed to read authoritative run task:',
          error,
        );
        if (feedTaskKeys.has(key)) invalidMetadata.value = true;
      }
    }),
  );
  const projectRuns = (runs: readonly OrchestratorRun[]) =>
    runs
      .map((run) => project(run, taskByKey.get(taskKey(run.task))))
      .filter((run): run is AgentRun => run !== undefined);
  const runHistory =
    historyReached && readsAgree
      ? historyTimelines(historyRuns, taskByKey)
      : undefined;
  const liveRuns = projectRuns(liveRunsRead);
  const recentRuns = projectRuns(terminalRecentRuns).slice(0, RECENT_RUN_LIMIT);
  // Resume the history after the last outcome shown, or after the whole
  // outcome window when it held fewer terminal runs than the feed shows.
  const lastShown = recentRuns.at(-1);
  // A full first page may have older runs behind it (it is exactly the feed's
  // size); a shorter one is the whole feed.
  const windowEnd =
    recentWindow.length >= RECENT_RUN_FETCH_LIMIT
      ? recentWindow[RECENT_RUN_FETCH_LIMIT - 1]
      : undefined;
  const olderOutcomes: RunListCursor | undefined =
    recentRuns.length === RECENT_RUN_LIMIT && lastShown !== undefined
      ? { updatedAt: lastShown.updatedAt, runId: lastShown.id }
      : windowEnd && { updatedAt: windowEnd.updatedAt, runId: windowEnd.runId };
  if (invalidMetadata.value) {
    warnings.push(INVALID_TASK_METADATA);
  }

  // Preserve fresh independent producers even if another is stale or absent;
  // unknown subfields must not become misleading zero capacity.
  const fleet = fleetFromAutoscalerStatuses(autoscaler);
  warnings.push(...autoscaler.warnings);

  return {
    liveRuns,
    recentRuns,
    ...(olderOutcomes ? { olderOutcomes } : {}),
    fleet,
    ...(liveRead.status === 'fulfilled'
      ? {
          queue: queueFromLiveRuns(authoritativeLiveRuns),
          liveByPipeline: liveByPipeline(liveRunsRead),
        }
      : {}),
    ...(runHistory === undefined ? {} : { runHistory }),
    warnings: Array.from(new Set(warnings)),
  };
}

/** Runs one agent finished in the last 24 hours (Agents' "Last 24h"). */
export interface AgentDaySummary {
  finished: number;
  failed: number;
  /** The latest of them; absent when the agent finished none today. */
  last?: { conclusion: AgentRunConclusion; updatedAt: string };
}

/** The warning when Agents' day of runs could not be read in full. */
export const AGENT_DAY_UNAVAILABLE =
  'Agent run totals for the last 24 hours unavailable.';

/** The most runs Agents reads to total a day. A busier day says unavailable
 * rather than undercount (docs/console-information-architecture.md,
 * "Agents"). */
export const AGENT_DAY_RUN_LIMIT = 600;

/**
 * Every run that finished in the last 24 hours, totalled per pipeline it ran
 * on, for Agents. The global outcome feed holds eight runs, which a busy
 * agent would push the others out of; this pages the same `updatedAt`-ordered
 * read back to the start of the day. No task is read: a total needs only the
 * run's pipeline, state and result. Undefined when the read fails or the day
 * holds more than {@link AGENT_DAY_RUN_LIMIT} runs.
 */
export async function getAgentRunDay(
  now = Date.now(),
): Promise<ReadonlyMap<string, AgentDaySummary> | undefined> {
  const { store } = createOrchestratorRuntime();
  const since = now - 86_400_000;
  const runs: OrchestratorRun[] = [];
  let before: RunListCursor | undefined;
  try {
    for (;;) {
      const page = await store.listRecentRuns(RUN_HISTORY_PAGE_SIZE, before);
      runs.push(...page);
      // Only runs inside the day count against the limit: a day of exactly
      // the limit is complete once the next page reaches past its start.
      const inDay = runs.filter(
        (run) => Date.parse(run.updatedAt) >= since,
      ).length;
      if (inDay > AGENT_DAY_RUN_LIMIT) return undefined;
      const last = page.at(-1);
      if (page.length < RUN_HISTORY_PAGE_SIZE || last === undefined) break;
      if (Date.parse(last.updatedAt) < since) break;
      if (before?.runId === last.runId) return undefined;
      before = { updatedAt: last.updatedAt, runId: last.runId };
    }
  } catch (error) {
    logger.error('agent-lcars: failed to read the agents run day:', error);
    return undefined;
  }
  const byPipeline = new Map<string, AgentDaySummary>();
  for (const run of runs) {
    const conclusion = conclusionFor(run);
    if (conclusion === undefined || Date.parse(run.updatedAt) < since) continue;
    const summary = byPipeline.get(run.pipeline) ?? { finished: 0, failed: 0 };
    // Newest first: the first terminal run seen is the day's latest.
    summary.last ??= { conclusion, updatedAt: run.updatedAt };
    summary.finished += 1;
    if (conclusion === 'failure') summary.failed += 1;
    byPipeline.set(run.pipeline, summary);
  }
  return byPipeline;
}

/** One page of the outcome history Sessions lists, older than `before`: the
 * terminal runs among the next {@link OUTCOME_PAGE_SIZE} runs of the global
 * feed, projected like the recent outcomes. `nextCursor` continues the feed
 * and is absent once it is exhausted: the read takes one run past the page to
 * know. */
export async function getRecentOutcomesPage(
  before: RunListCursor,
  limit = OUTCOME_PAGE_SIZE,
): Promise<{
  runs: AgentRun[];
  nextCursor?: RunListCursor;
  warnings: string[];
}> {
  const { store } = createOrchestratorRuntime();
  let read: OrchestratorRun[];
  try {
    // One run past the page says whether the feed continues, so an "older"
    // link never opens an empty page.
    read = await store.listRecentRuns(limit + 1, before);
  } catch (error) {
    logger.error('agent-lcars: failed to list older run outcomes:', error);
    return { runs: [], warnings: [OLDER_OUTCOMES_UNAVAILABLE] };
  }
  const page = read.slice(0, limit);
  const terminal = page.filter(
    (run) => run.state !== 'pending' && run.state !== 'running',
  );
  const tasks = new Map<string, Task | undefined>();
  await Promise.all(
    [...new Set(terminal.map((run) => taskKey(run.task)))].map(async (key) => {
      const run = terminal.find((candidate) => taskKey(candidate.task) === key);
      if (run === undefined) return;
      try {
        tasks.set(key, (await store.readTask(run.task))?.task);
      } catch (error) {
        logger.error(
          'agent-lcars: failed to read authoritative run task:',
          error,
        );
      }
    }),
  );
  let invalid = false;
  const runs = terminal.flatMap((run) => {
    const task = tasks.get(taskKey(run.task));
    const projected =
      task === undefined ? undefined : agentRunFromOrchestrator(run, task);
    if (projected === undefined) invalid = true;
    return projected === undefined ? [] : [projected];
  });
  const last = page.at(-1);
  return {
    runs,
    ...(read.length > limit && last !== undefined
      ? { nextCursor: { updatedAt: last.updatedAt, runId: last.runId } }
      : {}),
    warnings: invalid ? [INVALID_TASK_METADATA] : [],
  };
}
