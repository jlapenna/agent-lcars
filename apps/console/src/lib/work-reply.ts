import 'server-only';

import { createHash } from 'node:crypto';

import {
  fitsWorkParamText,
  WORK_PARAM_TEXT_TOO_LARGE,
} from '@agent-lcars/dispatch-contracts';
import {
  decidedRun,
  type GithubAnchorProjection,
  isRefusal,
  isWorkAnchor,
  type OperationalIntervention,
  type Run,
  type TaskId,
  taskKey,
} from '@agent-lcars/orchestrator';
import {
  isSourceManagedWork,
  recipeWorkSpecSchema,
  type WorkOrigin,
  workPayloadSchema,
  type WorkSpec,
} from '@agent-lcars/work';
import { deriveItemState, latestRun } from '@agent-lcars/work/derive';

import { issueReferenceForTask } from './issue-trackers';
import { isClosedItemState } from './session-expiry';
import { hasCrossRepoOption } from './watched-repo';
import { forbiddenReason, type WorkContext } from './work-mint';
import { authorizeProviderFallback } from './work-provider-fallback';
import {
  issueContinuation,
  sessionSelection,
  workSession,
} from './work-resume-session';
import { refreshSlackWork } from './work-slack';

export interface ReplyRequest {
  /** The orchestrator's own anchor union: `{ workId }` for a native item,
   *  `{ repo, issue }` for a GitHub-anchored task. A GitHub-anchored reply
   *  routes through exactly the machinery a native item already does --
   *  see `tagged-reply-resume.ts`. */
  task: TaskId;
  githubKind?: 'pr' | 'issue';
  text: string;
  channel: WorkOrigin['channel'];
  principal: string;
  /** Channel address of the human turn: a comment URL, a Slack ts. Used
   *  only to derive an idempotent request id (`reply:<ref>`, on
   *  `Run.requestId`) so a redelivered webhook or a double-clicked button
   *  maps back to the run it already minted. */
  ref?: string;
  /** Optional native API retry key; scoped to task and verified principal. */
  requestId?: string;
  expectedParkedRunId?: string;
  /** Internal only. Never accepted by the public plain-reply contract. */
  validatedAnswer?: boolean;
  pipeline?: string;
  resume?: boolean;
  fallbackPipelines?: readonly string[];
}

export type ReplyOutcome =
  | { ok: true; runId: string; resumed: boolean }
  | {
      ok: false;
      code: 'NOT_FOUND' | 'CONFLICT' | 'FORBIDDEN' | 'PAYLOAD_TOO_LARGE';
      message: string;
    };

function sameReply(run: Run, request: ReplyRequest): boolean {
  return (
    run.params?.['mode'] === 'reply' &&
    run.params['reply'] === request.text &&
    run.params['replyRequestId'] === request.requestId &&
    run.params['replyExpectedParkedRunId'] === request.expectedParkedRunId &&
    run.params['replyResumeRequested'] === String(request.resume ?? true) &&
    // Bind the caller's selection, including inheritance, rather than
    // resolving an old retry against mutable later run history.
    run.params['replyPipelineRequested'] === (request.pipeline ?? 'inherit') &&
    // Omission inherits the task policy; [] explicitly disables fallback.
    run.params['replyFallbackPipelinesRequested'] ===
      JSON.stringify(request.fallbackPipelines ?? null)
  );
}

function replyReceipt(run: Run, request: ReplyRequest): ReplyOutcome {
  if (request.requestId !== undefined && !sameReply(run, request)) {
    return {
      ok: false,
      code: 'CONFLICT',
      message: 'request-id already used for a different reply',
    };
  }
  return {
    ok: true,
    runId: run.runId,
    resumed: run.params?.['resumeSessionId'] !== undefined,
  };
}

/**
 * The one channel-neutral primitive every reply ingress calls: the console
 * route (Task 3) and, in plan 2, the GitHub ingest directly. Mints the next
 * run with the human's text on `Run.params` and, when a resumable session
 * exists, the resume request on the same params -- resolving the
 * resumable session itself rather than making the caller pick one.
 *
 * Mirrors `redispatch`'s existing checks (`work-router.ts`) rather than
 * inventing new ones.
 */
export async function requestReply(
  context: WorkContext,
  request: ReplyRequest,
  intervention?: OperationalIntervention,
): Promise<ReplyOutcome> {
  // A reply always carries an authenticated identity: the router's
  // `operator` middleware guarantees `context.principal` for the console
  // route, and plan 2's GitHub ingest resolves its own service principal
  // before calling this. `WorkContext.principal` stays optional on the
  // shared type because other callers (e.g. `mintItem`'s webhook caller)
  // legitimately have none.
  if (context.principal === undefined) {
    return { ok: false, code: 'FORBIDDEN', message: 'no principal' };
  }
  const { principal } = context;
  // Every ingress shares this check: a reply is never cut to fit. Text the
  // runner cannot deliver whole is refused with the reason instead.
  if (!fitsWorkParamText(request.text))
    return {
      ok: false,
      code: 'PAYLOAD_TOO_LARGE',
      message: `Reply ${WORK_PARAM_TEXT_TOO_LARGE}`,
    };

  const task = await context.runtime.store.readTask(request.task);
  if (task === undefined)
    return { ok: false, code: 'NOT_FOUND', message: 'no such item' };
  const runs = await context.runtime.store.listRuns(request.task);
  if (
    recipeWorkSpecSchema.safeParse(task.task.work['spec']).success ||
    runs.some((run) => Boolean(run.params?.['jobOccurrence']))
  )
    return {
      ok: false,
      code: 'FORBIDDEN',
      message: 'Invoke a new recipe occurrence from Jobs.',
    };

  if (isSourceManagedWork(task.task.work))
    return {
      ok: false,
      code: 'FORBIDDEN',
      message: 'Internal summary work does not accept coding replies',
    };
  const state = deriveItemState(task.task, runs);

  const payload = workPayloadSchema.safeParse(task.task.work);
  if (!payload.success)
    return {
      ok: false,
      code: 'FORBIDDEN',
      message: 'Only coding work accepts replies',
    };
  const { spec } = payload.data;
  const authorizedReceipt = (run: Run): ReplyOutcome => {
    const denied = forbiddenReason(principal, {
      ...spec,
      pipeline: run.pipeline as WorkSpec['pipeline'],
    });
    return denied === undefined
      ? replyReceipt(run, request)
      : { ok: false, code: 'FORBIDDEN', message: denied };
  };
  const requestId =
    request.requestId === undefined
      ? request.ref === undefined
        ? `${taskKey(request.task)}:${task.task.runCount + 1}`
        : `reply:${request.ref}`
      : `reply:api:${createHash('sha256')
          .update(
            JSON.stringify([
              taskKey(request.task),
              principal.principal,
              request.requestId,
            ]),
          )
          .digest('hex')}`;
  const replay =
    request.requestId === undefined && request.ref === undefined
      ? undefined
      : runs.find(
          (run) =>
            run.requestSource === 'caller' && run.requestId === requestId,
        );
  if (replay !== undefined) {
    // A retry can arrive during execution or after later rounds. Check the
    // caller's current grants before returning the original receipt.
    return authorizedReceipt(replay);
  }
  // Historical receipt recovery is read-only. Cancellation only forbids
  // new admission; it must not erase a previously admitted caller receipt.
  if (
    state === 'canceled' &&
    (task.task.closedAt !== undefined || task.task.issue === undefined)
  )
    return { ok: false, code: 'CONFLICT', message: 'task-closed' };
  const latest = latestRun(runs);
  const staleDecision = {
    ok: false,
    code: 'CONFLICT',
    message: 'This decision changed. Refresh to see the current handoff.',
  } as const;
  // Widened to `string` by `Run.pipeline`/`ReplyRequest.pipeline` (both
  // opaque routing data, not the enum `WorkSpec.pipeline` is) -- always one
  // of the same three values in practice, since each was itself validated
  // against that enum where it originated (the route input, or an earlier
  // `spec.pipeline`).
  const pipeline = (request.pipeline ??
    latest?.pipeline ??
    spec.pipeline) as WorkSpec['pipeline'];
  const forbidden = forbiddenReason(principal, { ...spec, pipeline });
  if (forbidden !== undefined)
    return { ok: false, code: 'FORBIDDEN', message: forbidden };
  if (
    request.expectedParkedRunId !== undefined &&
    (state !== 'parked' || latest?.runId !== request.expectedParkedRunId)
  ) {
    return staleDecision;
  }

  if (
    state === 'parked' &&
    latest &&
    isWorkAnchor(request.task) &&
    !request.validatedAnswer &&
    (await context.awaitingForm?.(request.task.workId, latest.runId))
  )
    return {
      ok: false,
      code: 'CONFLICT',
      message: 'Submit the open form before continuing this item.',
    };
  const activeRun = runs.find((run) => run.runId === task.task.activeRunId);
  // An explicit provider switch may replace queued work, but never an
  // executing conversation. Admission itself -- a live run holds the lock,
  // or an unmerged delivery still owns the task -- is decided once, inside
  // `requestRun`'s transaction (`task-busy`), which rechecks this exact run
  // and its claim state so a concurrent executor or newer request wins
  // safely; this route only selects the replacement candidate.
  const replaceQueuedRunId =
    request.pipeline !== undefined &&
    activeRun?.queue?.state === 'queued' &&
    activeRun.pipeline !== pipeline
      ? activeRun.runId
      : undefined;

  // Cross-CLI resume is meaningless: a Codex thread cannot continue a
  // Claude session. Switching pipeline is allowed, it just starts fresh.
  const skip =
    request.resume === false
      ? 'explicit-fresh'
      : latest && pipeline !== latest.pipeline
        ? 'provider-changed'
        : undefined;
  const issue = issueReferenceForTask(task.task);
  const continuation = issue
    ? await issueContinuation(
        runs,
        context.sessionDocsForRuns,
        skip,
        request.githubKind,
      )
    : undefined;
  const runIds = new Set(runs.map((r) => r.runId));
  const native = issue
    ? undefined
    : workSession(
        skip
          ? { freshReason: skip }
          : sessionSelection(
              await context.sessionDocsForRuns([...runIds]),
              runIds,
              pipeline,
            ),
      );

  const outcome = await context.runtime.orchestrator.request({
    taskId: request.task,
    ...(context.expectedWork && {
      expectedWorkRunId: context.expectedWork.runId,
    }),
    requestId,
    continuation,
    sessionDecision: native?.sessionDecision,
    pipeline,
    priority: latest?.priority ?? spec.priority ?? 'normal',
    ...(intervention === undefined ? {} : { intervention }),
    providerFallback: authorizeProviderFallback(
      principal,
      pipeline,
      request.fallbackPipelines ?? spec.fallbackPipelines,
    ),
    ...(replaceQueuedRunId === undefined ? {} : { replaceQueuedRunId }),
    ...(request.expectedParkedRunId === undefined
      ? {}
      : { expectedParkedRunId: request.expectedParkedRunId }),
    ...(!isWorkAnchor(request.task) && request.expectedParkedRunId !== undefined
      ? {
          githubDecisionParams: (
            projection: GithubAnchorProjection,
          ): Record<string, string> | undefined =>
            projection.state === 'open' &&
            projection.labels.includes('status:needs-human')
              ? hasCrossRepoOption(projection.labels)
                ? { crossRepo: 'true' }
                : {}
              : undefined,
        }
      : {}),
    params: {
      mode: 'reply',
      reply: request.text,
      replyChannel: request.channel,
      replyPrincipal: request.principal,
      ...(request.expectedParkedRunId === undefined
        ? {}
        : { replyExpectedParkedRunId: request.expectedParkedRunId }),
      ...(request.requestId !== undefined || request.resume === false
        ? { replyResumeRequested: String(request.resume ?? true) }
        : {}),
      ...(request.requestId === undefined
        ? {}
        : {
            replyRequestId: request.requestId,
            replyPipelineRequested: request.pipeline ?? 'inherit',
            replyFallbackPipelinesRequested: JSON.stringify(
              request.fallbackPipelines ?? null,
            ),
          }),
      ...native?.params,
    },
  });
  if (isRefusal(outcome)) {
    if (
      (request.requestId !== undefined || request.ref !== undefined) &&
      outcome.reason === 'duplicate-request' &&
      outcome.existingRun !== undefined
    ) {
      return authorizedReceipt(outcome.existingRun);
    }
    if (
      request.expectedParkedRunId !== undefined &&
      outcome.reason === 'stale-lease'
    ) {
      return staleDecision;
    }
    return { ok: false, code: 'CONFLICT', message: outcome.reason };
  }
  // A concurrent request with the same key may have won admission. Use its
  // immutable params, and reject changed input even across that race.
  const receipt = authorizedReceipt(decidedRun(outcome));
  if (!receipt.ok) return receipt;
  if (isWorkAnchor(request.task) && isClosedItemState(state)) {
    // Reopening a closed item: its close stamped every session's expiry,
    // and the sidecar never clears a stamp. The workflow re-reads the item
    // (now running) and clears them.
    await context.runtime.expireItemSessions?.(request.task.workId);
  }
  if (!context.expectedWork && isWorkAnchor(request.task))
    await refreshSlackWork(task.task.work);
  await context.runtime.drain();
  return receipt;
}
