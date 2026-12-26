import 'server-only';

import { logger } from '@agent-lcars/logging';
import {
  isLive,
  isRefusal,
  isWorkAnchor,
  type Orchestrator,
  type OrchestratorStore,
  type Run,
  type Task,
  type TaskId,
  taskKey,
} from '@agent-lcars/orchestrator';
import { interactionId } from '@agent-lcars/work';
import { deriveItemState, latestRun } from '@agent-lcars/work/derive';

import { issueReferenceForTask } from './issue-trackers';
import { isClosedItemState } from './session-expiry';
import type { AdmitOutcome, WorkEventResumeDeps } from './work-event-resume';
import {
  issueContinuation,
  sessionSelection,
  workSession,
} from './work-resume-session';

/** The session a reply run continues: the issue's for tracker-backed work,
 * otherwise the newest one of the task's own runs. */
export async function replySession(input: {
  task: Task;
  runs: readonly Run[];
  pipeline: string;
  sessionDocsForRuns: WorkEventResumeDeps['sessionDocsForRuns'];
  fresh?: boolean;
  githubKind?: 'pr' | 'issue';
}) {
  const { runs, pipeline } = input;
  const latest = latestRun(runs);
  // Cross-CLI resume is meaningless: a Codex thread cannot continue a
  // Claude session. Switching pipeline is allowed, it just starts fresh.
  const skip = input.fresh
    ? 'explicit-fresh'
    : latest && pipeline !== latest.pipeline
      ? 'provider-changed'
      : undefined;
  if (issueReferenceForTask(input.task))
    return {
      continuation: await issueContinuation(
        runs,
        input.sessionDocsForRuns,
        skip,
        input.githubKind,
      ),
      native: undefined,
    };
  const runIds = new Set(runs.map((run) => run.runId));
  return {
    continuation: undefined,
    native: workSession(
      skip
        ? { freshReason: skip }
        : sessionSelection(
            await input.sessionDocsForRuns?.([...runIds]),
            runIds,
            pipeline,
          ),
    ),
  };
}

export interface ReplyResumeDeps {
  readonly store: Pick<OrchestratorStore, 'readTask' | 'listRuns'>;
  readonly orchestrator: Pick<Orchestrator, 'request'>;
  readonly sessionDocsForRuns?: WorkEventResumeDeps['sessionDocsForRuns'];
  readonly expireItemSessions?: WorkEventResumeDeps['expireItemSessions'];
  readonly awaitingForm?: (id: string, runId: string) => Promise<boolean>;
}

/** Starts the run for the oldest reply that a settled run never accepted. The
 * reply was authorized when it arrived; only its session is chosen now. */
export async function admitWaitingReply(
  deps: ReplyResumeDeps,
  taskId: TaskId,
): Promise<AdmitOutcome | 'awaiting-form'> {
  const task = (await deps.store.readTask(taskId))?.task;
  const reply = task?.waitingReplies?.[0];
  if (task === undefined || reply === undefined) return 'nothing';
  const runs = await deps.store.listRuns(taskId);
  if (runs.some((run) => run.runId === task.activeRunId && isLive(run.state)))
    return 'busy';
  const before = deriveItemState(task, runs);
  const latest = latestRun(runs);
  // The answer to an open form starts a run, and that run takes this reply.
  if (
    before === 'parked' &&
    latest !== undefined &&
    (await deps.awaitingForm?.(interactionId(taskId), latest.runId))
  )
    return 'awaiting-form';
  const { continuation, native } = await replySession({
    task,
    runs,
    pipeline: reply.pipeline,
    sessionDocsForRuns: deps.sessionDocsForRuns,
    githubKind: reply.githubKind,
  });
  const outcome = await deps.orchestrator.request({
    taskId,
    requestId: reply.requestId,
    // Choosing the session took time: a run may have started, or a cancel
    // dropped the reply, since the task was read.
    startsWaitingReply: true,
    expectedWorkRunId: `${taskKey(taskId)}/r${task.runCount}`,
    pipeline: reply.pipeline,
    ...(reply.priority === undefined ? {} : { priority: reply.priority }),
    ...(reply.providerFallback === undefined
      ? {}
      : { providerFallback: reply.providerFallback }),
    continuation,
    sessionDecision: native?.sessionDecision,
    params: { ...reply.params, ...native?.params },
  });
  if (!isRefusal(outcome)) {
    if (isWorkAnchor(taskId) && isClosedItemState(before))
      await deps.expireItemSessions?.(taskId.workId);
    return 'admitted';
  }
  // Another run took the task first; it may take the reply, or its settlement
  // hands it on.
  if (outcome.reason === 'task-busy') return 'busy';
  if (
    outcome.reason === 'duplicate-request' ||
    outcome.reason === 'stale-lease'
  )
    return 'nothing';
  logger.warn(
    'agent-lcars: waiting reply for %s refused: %s',
    taskKey(taskId),
    outcome.reason,
  );
  return 'refused';
}
