import 'server-only';

import { DISPATCH_PIPELINES } from '@agent-lcars/dispatch-contracts';
import { logger } from '@agent-lcars/logging';
import {
  decidedRun,
  isLive,
  isRefusal,
  isWorkAnchor,
  LIFECYCLE_METRICS_WINDOW_SECONDS,
  lifecycleMetricSnapshot,
  taskKey,
} from '@agent-lcars/orchestrator';
import { isClaudeSubagentSessionId } from '@agent-lcars/telemetry';
import { workRepository } from '@agent-lcars/work';
import {
  type HandoffAnchor,
  isSourceManagedWork,
  itemsContract,
  type MaintenanceTickOutput,
  readStoredWorkSpec,
  recipeWorkSpecSchema,
  storedClawWorkSpec,
  storedWorkPayloadSchema,
  workPayloadSchema,
} from '@agent-lcars/work';
import { deriveItemState, toItemView } from '@agent-lcars/work/derive';
import { OpenAPIHandler } from '@orpc/openapi/fetch';
import { implement, ORPCError } from '@orpc/server';

import { readAnchorOwner, readTrackerIssueOwner } from './anchor-owner';
import { readCodexReviewUsageMetrics } from './codex-review-usage-metrics';
import { controlPlaneRepositories } from './deployment';
import { githubDispatchRouter } from './github-dispatch-router';
import {
  type HandoffContext,
  handoffScope,
  readHandoffView,
  recordHandoff,
  releaseHandoff,
} from './handoffs';
import {
  dispatchIssueSource,
  listIssueSources,
  lookupIssueSource,
  refreshIssueSources,
} from './issue-sources';
import { issueReferenceForTask } from './issue-trackers';
import { readLifecycleCostMetrics } from './lifecycle-cost-metrics';
import { linearConfig } from './linear-config';
import { handleReconcile } from './orchestrator-routes';
import { DeliveryReadUnavailable } from './ready-delivery';
import {
  admitAgentRun,
  AgentAdmissionError,
  agentProfiles,
  mayAdmitClaw,
} from './repository-agent-runs';
import { repositoryAgentStore } from './repository-agents-runtime';
import { scheduleRouter } from './schedule-router';
import { recordLinearWebhookHealth } from './webhook-observability';
import type { WorkPrincipal } from './work-auth';
import {
  mayAccessStoredWork,
  repositoryForbiddenReason,
} from './work-authorization';
import {
  forbiddenReason,
  isWorkOperatorPrincipal,
  mintItem,
  readWorkTask,
  view,
  viewWithEvidence,
  type WorkContext,
} from './work-mint';
import {
  authorizeProviderFallback,
  readReviewQueueHolds,
} from './work-provider-fallback';
import { requestReply } from './work-reply';
import {
  freshSessionParams,
  issueContinuation,
  resumeUriFor,
} from './work-resume-session';
import { refreshSlackWork } from './work-slack';
import { workflowRouter } from './workflow-router';

export type { WorkContext } from './work-mint';

const os = implement(itemsContract).$context<WorkContext>();

/**
 * Router-level gate: every procedure below is built from `operator`, so
 * authorization is structural rather than something each handler has to
 * remember. Applied through the implementer's `.use`, which records the
 * middleware with no input schemas seen yet -- so it runs BEFORE input
 * validation, and a caller with no principal gets 401 rather than a 400
 * describing a body it was never entitled to have validated.
 *
 * `UNAUTHORIZED` is deliberately not in any procedure's `.errors` map: it
 * is not a per-procedure outcome a client can branch on, it is the gate.
 * oRPC still maps the bare `ORPCError` code to 401 through
 * `COMMON_ERROR_STATUSES`.
 */
const operator = os.use(async ({ context, next }) => {
  const { principal } = context;
  if (!isWorkOperatorPrincipal(principal)) {
    throw new ORPCError('UNAUTHORIZED', {
      message: 'work.operator scope required',
    });
  }
  return next({ context: { principal } });
});

const cron = os.use(async ({ context, next }) => {
  if (!context.principal?.scopes.has('work.cron')) {
    throw new ORPCError('UNAUTHORIZED', {
      message: 'work.cron scope required',
    });
  }
  return next({ context });
});

/** An operator acts on an outbox entry only through its run: the run's
 *  pipeline must be in the principal's grant, and its stored Work within the
 *  principal's repository binding, as cancel and redispatch require. */
async function mayOperateOutboxRun(
  context: Pick<WorkContext, 'runtime'> & { principal: WorkPrincipal },
  runId: string,
): Promise<boolean> {
  const run = await context.runtime.store.readRun(runId);
  if (run === undefined || !context.principal.pipelines.includes(run.pipeline))
    return false;
  const task = await context.runtime.store.readTask(run.task);
  return (
    task === undefined || mayAccessStoredWork(context.principal, task.task.work)
  );
}

const metricsReader = os.use(async ({ context, next }) => {
  if (
    !context.principal?.scopes.has('work.operator') &&
    !context.principal?.scopes.has('work.cron') &&
    !context.principal?.scopes.has('review-metrics.reader')
  ) {
    throw new ORPCError('UNAUTHORIZED', {
      message: 'lifecycle metrics scope required',
    });
  }
  return next({ context });
});

/** Reads what the Work pages show. `console.admin` alone changes nothing. */
function readsAllWork(principal: WorkPrincipal): boolean {
  return (
    principal.scopes.has('work.operator') ||
    principal.scopes.has('console.admin')
  );
}

const workViewer = os.use(async ({ context, next }) => {
  const { principal } = context;
  if (principal === undefined || !readsAllWork(principal)) {
    throw new ORPCError('UNAUTHORIZED', {
      message: 'work.operator or console.admin scope required',
    });
  }
  return next({ context: { principal } });
});

/** Issue reads additionally accept `work.reaper` (a
 *  read-only caller) -- mutations stay `operator`-only; a
 *  reaper-scoped principal must never mint or settle a run. */
const reader = os.use(async ({ context, next }) => {
  const { principal } = context;
  if (
    principal === undefined ||
    (!readsAllWork(principal) && !principal.scopes.has('work.reaper'))
  ) {
    throw new ORPCError('UNAUTHORIZED', {
      message: 'work.operator, console.admin or work.reaper scope required',
    });
  }
  return next({ context: { principal } });
});

/** The anchor in the spelling its task uses, or nothing when the principal
 *  may not act on it: a GitHub anchor outside the control-plane repositories
 *  or the principal's repository binding, or stored Work outside its grant.
 *  The handoff routes are not among `repositoryBoundOperations`, so a
 *  repository-bound identity is refused before it reaches this; the binding
 *  is checked here all the same, in case that list ever admits them. */
async function authorizedHandoffAnchor(
  context: WorkContext & { principal: WorkPrincipal },
  anchor: HandoffAnchor,
): Promise<HandoffAnchor | undefined> {
  if (anchor.kind === 'work') {
    const task = await context.runtime.store.readTask({ workId: anchor.id });
    return task === undefined ||
      mayAccessStoredWork(context.principal, task.task.work)
      ? anchor
      : undefined;
  }
  const repo = controlPlaneRepositories().find(
    (candidate) => candidate.toLowerCase() === anchor.repo.toLowerCase(),
  );
  return repo === undefined ||
    repositoryForbiddenReason(context.principal, repo) !== undefined
    ? undefined
    : { ...anchor, repo };
}

function handoffContext(context: WorkContext): HandoffContext {
  const { handoffs, cliSession } = context;
  if (handoffs === undefined || cliSession === undefined)
    throw new ORPCError('INTERNAL_SERVER_ERROR', {
      message: 'handoff records are not configured',
    });
  return { handoffs, cliSession, runtime: context.runtime, now: context.now };
}

/** The issue-owner query alone also accepts `work.reader` (#2502): the
 *  an ownership-only scope that grants no other Work operation.
 *  Deliberately not `work.reaper` -- it reads items, never CLI session
 *  telemetry. */
const ownerReader = os.use(async ({ context, next }) => {
  const { principal } = context;
  if (
    principal === undefined ||
    (!principal.scopes.has('work.operator') &&
      !principal.scopes.has('work.reader'))
  ) {
    throw new ORPCError('UNAUTHORIZED', {
      message: 'work.operator or work.reader scope required',
    });
  }
  return next({ context: { principal } });
});

/** Internal claw admission: `work.claw.admit` alone. The grant must also
 *  list the claw pipeline (checked per handler, as `create` checks its
 *  pipeline), so the scope never confers another agent. */
const clawAdmitter = os.use(async ({ context, next }) => {
  const { principal } = context;
  if (principal === undefined || !principal.scopes.has('work.claw.admit')) {
    throw new ORPCError('UNAUTHORIZED', {
      message: 'work.claw.admit scope required',
    });
  }
  return next({ context: { principal } });
});

/** Cancellation is the one mutation a claw admitter shares with operators:
 *  3a requires claw cancellation to settle through LCARS. Which of the two
 *  authorities applies is decided per item in the handler. */
const canceller = os.use(async ({ context, next }) => {
  const { principal } = context;
  if (
    principal === undefined ||
    (!principal.scopes.has('work.operator') &&
      !principal.scopes.has('work.claw.admit'))
  ) {
    throw new ORPCError('UNAUTHORIZED', {
      message: 'work.operator or work.claw.admit scope required',
    });
  }
  return next({ context: { principal } });
});

/** `get` serves `reader` principals and, for its own claw work alone, a
 *  claw admitter: the report is the agent run's only output, so the
 *  principal that asked must be able to read it. Which authority applies is
 *  decided per item in the handler. */
const getter = os.use(async ({ context, next }) => {
  const { principal } = context;
  if (
    principal === undefined ||
    (!readsAllWork(principal) &&
      !principal.scopes.has('work.reaper') &&
      !principal.scopes.has('work.claw.admit'))
  ) {
    throw new ORPCError('UNAUTHORIZED', {
      message:
        'work.operator, console.admin, work.reaper or work.claw.admit scope required',
    });
  }
  return next({ context: { principal } });
});

/** Claw cancellation authority: the stored Work's admitting principal,
 *  still holding the claw grant for its pipeline. */
function ownsClawWork(
  principal: {
    principal: string;
    scopes: ReadonlySet<string>;
    pipelines: readonly string[];
  },
  work: unknown,
): boolean {
  const spec = storedClawWorkSpec(work);
  const origin = storedWorkPayloadSchema.safeParse(work).data?.origin;
  return (
    spec !== undefined &&
    origin?.principal === principal.principal &&
    mayAdmitClaw(principal, spec.pipeline)
  );
}

export const workRouter = os.router({
  issueOwner: ownerReader.issueOwner.handler(async ({ input, context }) => {
    const source = await lookupIssueSource(context, input);
    if (!source.repo)
      return {
        anchor: source.issue.reference,
        identifier: source.issue.identifier,
        observedAt: context.now().toISOString(),
        verdict: 'none' as const,
        complete: false,
        warnings: ['Issue has no repository route; ownership is unknown'],
        cliSessions: [],
      };
    return readTrackerIssueOwner(context, source.issue, source.repo);
  }),
  issueGet: reader.issueGet.handler(({ input, context }) =>
    lookupIssueSource(context, input),
  ),
  issueList: reader.issueList.handler(({ input, context }) =>
    listIssueSources(context, input),
  ),
  issueRefresh: operator.issueRefresh.handler(({ input, context }) =>
    refreshIssueSources(context, input),
  ),
  issueDispatch: operator.issueDispatch.handler(({ input, context }) =>
    dispatchIssueSource(context, input),
  ),
  lifecycleMetrics: metricsReader.lifecycleMetrics.handler(
    async ({ context }) => {
      const observedAt = context.now().toISOString();
      const since = new Date(
        Date.parse(observedAt) - LIFECYCLE_METRICS_WINDOW_SECONDS * 1_000,
      ).toISOString();
      if (
        !context.principal?.scopes.has('work.operator') &&
        !context.principal?.scopes.has('work.cron')
      ) {
        // Newest first. The last row is evidence that the hour fits the bound.
        const limit = 1_001;
        const runs = await context.runtime.store.listRecentRuns(limit);
        const last = runs.at(-1);
        const complete =
          runs.length < limit || (last !== undefined && last.updatedAt < since);
        const prometheus = await readCodexReviewUsageMetrics(
          {
            recentRuns: runs.filter(
              (run) => run.updatedAt >= since && run.updatedAt <= observedAt,
            ),
            liveRuns: [],
            outstandingOutbox: [],
            complete,
          },
          observedAt,
        );
        return {
          observedAt,
          windowSeconds: LIFECYCLE_METRICS_WINDOW_SECONDS,
          complete,
          prometheus,
        };
      }
      const records = await context.runtime.store.readLifecycleMetricRecords({
        since,
        until: observedAt,
      });
      const [cooldowns, holds] = await Promise.all([
        context.runtime.store.readProviderCooldowns(DISPATCH_PIPELINES),
        readReviewQueueHolds(context.runtime.store, observedAt),
      ]);
      const [snapshot, cost, reviewUsage] = await Promise.all([
        lifecycleMetricSnapshot(records, observedAt, cooldowns, holds),
        readLifecycleCostMetrics(observedAt),
        readCodexReviewUsageMetrics(records, observedAt),
      ]);
      return {
        ...snapshot,
        prometheus: snapshot.prometheus + cost + reviewUsage,
      };
    },
  ),
  outboxList: operator.outboxList.handler(async ({ context }) => {
    const observedAt = context.now().toISOString();
    const records = await context.runtime.store.readLifecycleMetricRecords({
      since: observedAt,
      until: observedAt,
    });
    const candidates = records.outstandingOutbox
      .filter(
        (entry): entry is typeof entry & { state: 'pending' | 'leased' } =>
          entry.state === 'pending' || entry.state === 'leased',
      )
      .sort((left, right) => left.createdAt.localeCompare(right.createdAt));
    const outstanding = [];
    for (const entry of candidates)
      if (await mayOperateOutboxRun(context, entry.runId))
        outstanding.push(entry);
    return {
      entries: outstanding.slice(0, 200).map((entry) => ({
        entryId: entry.entryId,
        kind: entry.kind,
        state: entry.state,
        runId: entry.runId,
        attempts: entry.attempts,
        deliveryFailures: entry.deliveryFailures ?? 0,
        createdAt: entry.createdAt,
        ...(entry.firstFailedAt === undefined
          ? {}
          : { firstFailedAt: entry.firstFailedAt }),
        ...(entry.nextAttemptAt === undefined
          ? {}
          : { nextAttemptAt: entry.nextAttemptAt }),
      })),
      truncated: outstanding.length > 200 || !records.complete,
    };
  }),
  outboxRetire: operator.outboxRetire.handler(
    async ({ input, context, errors }) => {
      const observedAt = context.now().toISOString();
      const entry = (
        await context.runtime.store.readLifecycleMetricRecords({
          since: observedAt,
          until: observedAt,
        })
      ).outstandingOutbox.find(
        (candidate) => candidate.entryId === input.entryId,
      );
      // An entry the caller may not operate answers exactly as a missing one.
      if (
        entry === undefined ||
        !(await mayOperateOutboxRun(context, entry.runId))
      )
        throw errors.CONFLICT({
          message: 'Entry is missing, leased by a live drain, or settled',
        });
      const retired = await context.runtime.store.retireOutbox({
        entryId: input.entryId,
        now: context.now().toISOString(),
      });
      if (!retired)
        throw errors.CONFLICT({
          message: 'Entry is missing, leased by a live drain, or settled',
        });
      logger.warn(
        'agent-lcars: operator %s retired outbox entry %s: %s',
        context.principal.principal,
        input.entryId,
        input.reason,
      );
      return { entryId: input.entryId, state: 'failed' as const };
    },
  ),
  maintenanceTick: cron.maintenanceTick.handler(async ({ context }) => {
    const result = await handleReconcile(
      context.runtime,
      context.deferScheduledDreams,
    );
    if (result.status !== 200) {
      throw new ORPCError('INTERNAL_SERVER_ERROR', {
        message: 'maintenance tick failed',
      });
    }
    recordLinearWebhookHealth(linearConfig() !== undefined);
    return result.body as MaintenanceTickOutput;
  }),
  create: operator.create.handler(async ({ input, context, errors }) => {
    const { principal } = context;
    const result = await mintItem(context, {
      id: input.id,
      spec: input.spec,
      ...(input.startAt === undefined ? {} : { startAt: input.startAt }),
      origin: {
        principal: principal.principal,
        // The grant's declared channel wins when present; otherwise fall
        // back to the pre-existing derivation, unchanged. The channel is
        // never taken from `input` -- it selects an outbound delivery
        // target, so it must come from the authenticated identity, not the
        // request body (issue #1804).
        channel:
          principal.channel ??
          (principal.via === 'session' ? 'console' : 'api'),
        ...(input.thread === undefined ? {} : { thread: input.thread }),
      },
      grantsPrincipal: principal,
    });
    if (result.kind === 'forbidden') {
      throw errors.FORBIDDEN({ message: result.message });
    }
    if (result.kind === 'conflict') {
      throw errors.CONFLICT({ message: result.message });
    }
    if (result.kind === 'start-passed') {
      throw errors.BAD_REQUEST({
        message: result.message,
        data: { reason: 'START_PASSED' },
      });
    }
    return view(context, input.id, result.task);
  }),

  /** Read-only (#2502): who Console says is working a GitHub anchor.
   *  Least privilege: `ownerReader` (`work.operator` or `work.reader`), and
   *  only for a control-plane repository -- the same repository boundary
   *  GitHub-anchor admission applies, including binding a GitHub Actions
   *  OIDC principal to the repository its token named. */
  anchorOwner: ownerReader.anchorOwner.handler(
    async ({ input, context, errors }) => {
      // GitHub names are case-insensitive, but orchestrator task ids use the
      // configured spelling: resolve to it, or refuse.
      const repo = controlPlaneRepositories().find(
        (candidate) => candidate.toLowerCase() === input.repo.toLowerCase(),
      );
      if (
        repo === undefined ||
        repositoryForbiddenReason(context.principal, repo) !== undefined
      ) {
        throw errors.FORBIDDEN();
      }
      return readAnchorOwner(context, { repo, issue: input.issue });
    },
  ),

  releaseDraft: operator.releaseDraft.handler(
    async ({ input, context, errors }) => {
      const stored = await readWorkTask(context, input.id);
      if (!stored) throw errors.NOT_FOUND();
      const payload = workPayloadSchema.safeParse(stored.task.work);
      if (
        !payload.success ||
        payload.data.spec.deliverable !== 'draft-pull-request'
      )
        throw errors.CONFLICT();
      const administrator = context.principal.scopes.has('console.admin');
      if (
        (context.principal.principal !== payload.data.origin.principal &&
          !administrator) ||
        forbiddenReason(context.principal, payload.data.spec)
      )
        throw errors.FORBIDDEN();
      const held = stored.task.delivery;
      if (!held || stored.task.closedAt || stored.task.activeRunId)
        throw errors.CONFLICT();
      const run = await context.runtime.store.readRun(held.runId);
      if (!run || run.state !== 'finished' || !run.result?.ok)
        throw errors.CONFLICT();
      let delivery;
      try {
        const observe = context.runtime.observeReadyDelivery;
        if (!observe) throw new DeliveryReadUnavailable(503);
        delivery = await observe({
          run,
          task: stored.task,
          repo: held.repo,
          number: held.number,
          now: context.now().toISOString(),
          expectedHead: input.head,
          requireSameRepositoryHead: true,
        });
      } catch (error) {
        if (error instanceof DeliveryReadUnavailable)
          throw errors.SERVICE_UNAVAILABLE();
        throw errors.CONFLICT();
      }
      const decision = await context.runtime.orchestrator.releaseDraftDelivery(
        run.runId,
        {
          delivery,
          heldHead: held.head,
          principal: context.principal.principal,
          administrator,
        },
      );
      if (isRefusal(decision)) {
        if (decision.reason === 'not-claimant') throw errors.FORBIDDEN();
        throw errors.CONFLICT();
      }
      await context.runtime.drain();
      return view(context, input.id, decision.task);
    },
  ),

  get: getter.get.handler(async ({ input, context, errors }) => {
    const { principal } = context;
    if (!readsAllWork(principal) && !principal.scopes.has('work.reaper')) {
      // A claw admitter reads only its own claw work. Every other item --
      // missing, not claw, owned by another principal, or outside its
      // repository binding -- answers the same 404, as cancel does.
      const stored = await context.runtime.store.readTask({
        workId: input.id,
      });
      if (
        stored === undefined ||
        !mayAccessStoredWork(principal, stored.task.work) ||
        !ownsClawWork(principal, stored.task.work)
      )
        throw errors.NOT_FOUND();
      return viewWithEvidence(context, input.id, stored.task, input.timeline);
    }
    const task = await readWorkTask(context, input.id);
    if (task === undefined) throw errors.NOT_FOUND();
    // The handoff names a session and who recorded it: for a reader of the
    // Console, not for the reaper's maintenance reads.
    if (!readsAllWork(principal))
      return viewWithEvidence(context, input.id, task.task, input.timeline);
    const [view, handoff] = await Promise.all([
      viewWithEvidence(context, input.id, task.task, input.timeline),
      readHandoffView(
        context,
        { kind: 'work', id: input.id },
        handoffScope({ kind: 'work', id: input.id }, task.task.work),
        (error) =>
          logger.error(
            'agent-lcars: handoff unreadable for work %s; serving the item without it: %s',
            input.id,
            String(error),
          ),
      ),
    ]);
    return { ...view, ...(handoff && { handoff }) };
  }),

  /** Records which side holds an anchor (docs/lifecycle-systems.md, "Local
   *  and fleet handoff"). It changes who counts as the interactive owner and
   *  nothing else: no run starts, stops or is refused. */
  recordHandoff: operator.recordHandoff.handler(
    async ({ input, context, errors }) => {
      const anchor = await authorizedHandoffAnchor(context, input.anchor);
      if (anchor === undefined) throw errors.FORBIDDEN();
      const result = await recordHandoff(
        handoffContext(context),
        { ...input, anchor },
        context.principal.principal,
      );
      if (result.ok) return { handoff: result.handoff };
      if (result.reason === 'not-admitted') throw errors.NOT_FOUND();
      if (result.reason === 'session') throw errors.BAD_REQUEST();
      throw errors.CONFLICT({
        data: {
          reason: result.reason,
          ...(result.reason === 'held' && { sessionId: result.sessionId }),
        },
      });
    },
  ),

  releaseHandoff: operator.releaseHandoff.handler(
    async ({ input, context, errors }) => {
      const anchor = await authorizedHandoffAnchor(context, input.anchor);
      if (anchor === undefined) throw errors.FORBIDDEN();
      const removal = await releaseHandoff(handoffContext(context), {
        ...input,
        anchor,
      });
      if (!removal.released && removal.heldBy !== undefined)
        throw errors.CONFLICT({
          data: { reason: 'held', sessionId: removal.heldBy },
        });
      return { released: removal.released };
    },
  ),

  list: workViewer.list.handler(async ({ input, context }) => {
    const tasks = await context.runtime.store.listNativeTasks(
      input.limit,
      input.cursor,
      // Keep cursor boundaries independent of inaccessible task states.
      context.principal.sourceRepository === undefined
        ? input.state
        : undefined,
    );
    const native = tasks.flatMap(({ task, derived }) =>
      isWorkAnchor(task.task) &&
      mayAccessStoredWork(context.principal, task.work) &&
      (input.state === undefined ||
        derived === undefined ||
        derived.state === input.state)
        ? [{ workId: task.task.workId, task }]
        : [],
    );
    // Cursor for the *next* raw store page, not the filtered one below:
    // walking pages by the store's own newest-first `workId` order is what
    // guarantees every native task is eventually visited exactly once,
    // regardless of how many of them survive the state/principal/repo
    // filters on any given page (issue #1546 -- the bug this replaces was
    // exactly a filter applied AFTER a single unpaginated, limit-bounded
    // read, which silently dropped anything past the newest `limit`
    // items). A full-length page (`=== input.limit`) may or may not have
    // more behind it; the boundary case where it doesn't costs one extra
    // page that comes back empty with no `nextCursor`, not an off-by-one.
    const nextCursor =
      tasks.length === input.limit
        ? tasks
            .flatMap(({ task }) =>
              isWorkAnchor(task.task) ? [task.task.workId] : [],
            )
            .at(-1)
        : undefined;

    // A raw page may include unprojected rows after a rollback. On that path,
    // stored state still avoids loading runs for known nonmatches. Derive
    // state from runs for legacy rows and recheck it for every returned view.
    // The session join only runs for items that pass all filters.
    //
    // Tasks are persisted in the current strict shape. A corrupt record is
    // a data-integrity failure, not a reason to silently omit work from a
    // control-plane response.
    // One batched read of the page's runs, not a query per task.
    const runsByTask = await context.runtime.store.listRunsForTasks(
      native.map(({ workId }) => ({ workId })),
    );
    const unjoined = native.map(({ workId, task }) =>
      toItemView({
        workId,
        task,
        runs: runsByTask.get(taskKey({ workId })) ?? [],
      }),
    );
    const page = unjoined
      .filter((item) => input.state === undefined || item.state === input.state)
      .filter(
        (item) =>
          input.principal === undefined ||
          item.origin.principal === input.principal,
      )
      .filter(
        (item) =>
          input.repo === undefined || workRepository(item.spec) === input.repo,
      )
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .slice(0, input.limit);

    return {
      items: await Promise.all(
        page.map(async (item) => ({
          ...item,
          sessions: await context.sessionsFor(
            item.runs.map((run) => run.runId),
          ),
        })),
      ),
      ...(nextCursor === undefined ? {} : { nextCursor }),
    };
  }),

  admitAgentRun: clawAdmitter.admitAgentRun.handler(
    async ({ input, context, errors }) => {
      const { principal } = context;
      let admitted: { workId: string };
      try {
        admitted = await admitAgentRun(
          {
            store: context.runtime.store,
            orchestrator: context.runtime.orchestrator,
            agents: context.agents ?? repositoryAgentStore(),
            profiles: context.agentProfiles ?? (() => agentProfiles()),
            mayAdmit: ({ pipeline }) => mayAdmitClaw(principal, pipeline),
          },
          {
            repository: `${input.owner}/${input.repo}`,
            name: input.name,
            message: input.message,
            principal: principal.principal,
            ...(input.requestId === undefined
              ? {}
              : { requestId: input.requestId }),
            ...(input.sourceKey === undefined
              ? {}
              : { sourceKey: input.sourceKey }),
          },
        );
      } catch (error) {
        if (error instanceof AgentAdmissionError) {
          if (error.code === 'NOT_FOUND')
            throw errors.NOT_FOUND({ message: error.message });
          if (error.code === 'FORBIDDEN')
            throw errors.FORBIDDEN({ message: error.message });
          throw errors.CONFLICT({ message: error.message });
        }
        throw error;
      }
      // Durable before returning; the drain makes the round claimable now.
      await context.runtime.drain();
      const task = await context.runtime.store.readTask({
        workId: admitted.workId,
      });
      if (task === undefined)
        throw new ORPCError('INTERNAL_SERVER_ERROR', {
          message: 'Admitted agent run is missing',
        });
      return view(context, admitted.workId, task.task);
    },
  ),

  cancel: canceller.cancel.handler(async ({ input, context, errors }) => {
    const { principal } = context;
    let task: Awaited<ReturnType<typeof readWorkTask>>;
    if (!isWorkOperatorPrincipal(principal)) {
      // A claw admitter without work.operator may cancel only its own claw
      // agent runs. Every other item -- missing, not claw, owned by
      // another principal, or outside its repository binding -- answers the
      // same 404, so the route is no existence oracle for it.
      const stored = await context.runtime.store.readTask({
        workId: input.id,
      });
      if (
        stored === undefined ||
        !mayAccessStoredWork(principal, stored.task.work) ||
        !ownsClawWork(principal, stored.task.work)
      )
        throw errors.NOT_FOUND();
      task = stored;
    } else {
      task = await readWorkTask(context, input.id);
      if (task === undefined) throw errors.NOT_FOUND();
      if (storedClawWorkSpec(task.task.work) !== undefined) {
        // Operators may read claw work like every other native item, but
        // only its admitting principal, holding its claw grant, cancels it.
        if (!ownsClawWork(principal, task.task.work)) throw errors.FORBIDDEN();
      } else if (isSourceManagedWork(task.task.work))
        throw errors.CONFLICT({
          message: 'Source-managed work is read-only.',
        });
    }
    const runs = await context.runtime.store.listRuns({ workId: input.id });
    const live = runs.find((run) => isLive(run.state));
    if (principal.scopes.has('work.operator')) {
      const pipeline =
        live?.pipeline ?? readStoredWorkSpec(task.task.work['spec'])?.pipeline;
      if (pipeline === undefined || !principal.pipelines.includes(pipeline))
        throw errors.FORBIDDEN();
      // Harness-backed jobs record their occurrence on the run, including
      // after it settles. Canceling them also requires Jobs authority.
      if (
        !principal.pipelines.includes('goose') &&
        runs.some((run) => Boolean(run.params?.['jobOccurrence']))
      )
        throw errors.FORBIDDEN();
    }
    const state = deriveItemState(task.task, runs);
    const expected = context.expectedWork;
    if (
      expected &&
      (state !== expected.state ||
        expected.runId !==
          (live?.runId ?? 'work:' + input.id + '/r' + task.task.runCount))
    )
      throw errors.CONFLICT({ message: 'The work has changed.' });
    if (state === 'done' || state === 'canceled') {
      throw errors.CONFLICT({
        message: `item ${input.id} is already ${state}`,
      });
    }

    // A live run holds the task's lock, so cancelling it is what settles
    // the item. With no live run there is nothing to stop -- the item is
    // parked -- and closing the task is what makes "canceled" stick.
    const outcome =
      live === undefined
        ? await context.runtime.orchestrator.close(
            { workId: input.id },
            ...(expected ? [expected.runId] : []),
          )
        : await context.runtime.orchestrator.cancel(
            live.runId,
            `canceled by ${context.principal.principal}`,
            { workId: input.id },
            { kind: 'work-api-cancel', principal: context.principal.principal },
          );
    if (isRefusal(outcome)) {
      throw errors.CONFLICT({ message: outcome.reason });
    }
    if (live === undefined) {
      if (!expected || principal.via !== 'slack')
        await refreshSlackWork(task.task.work);
    }
    await context.runtime.drain();
    return view(context, input.id, outcome.task);
  }),

  update: operator.update.handler(async ({ input, context, errors }) => {
    const task = await readWorkTask(context, input.id);
    if (task === undefined) throw errors.NOT_FOUND();
    if (issueReferenceForTask(task.task))
      throw errors.CONFLICT({
        message: 'Edit tracker-backed work in its issue tracker.',
      });
    const runs = await context.runtime.store.listRuns({ workId: input.id });
    if (
      recipeWorkSpecSchema.safeParse(task.task.work['spec']).success ||
      runs.some((run) => Boolean(run.params?.['jobOccurrence']))
    )
      throw errors.CONFLICT({
        message:
          'Recipe occurrences are immutable; update the repository definition.',
      });
    if (isSourceManagedWork(task.task.work))
      throw errors.CONFLICT({
        message: 'Source-managed work is read-only.',
      });
    const stored = workPayloadSchema.safeParse(task.task.work);
    if (!stored.success)
      throw errors.CONFLICT({ message: 'Only coding work can be edited.' });
    const expected = context.expectedProse;
    if (
      expected &&
      (stored.data.spec.title !== expected.title ||
        stored.data.spec.description !== expected.description)
    )
      throw errors.CONFLICT({
        message: 'This item changed. Review the latest text before saving.',
      });
    // Only the prose is editable: pipeline and target are granted
    // capabilities, so changing them would need the re-authorization
    // `create` performs.
    const outcome = await context.runtime.orchestrator.updateWork(
      { workId: input.id },
      {
        ...task.task.work,
        spec: {
          ...stored.data.spec,
          title: input.title,
          description: input.description,
        },
      },
      task.revision,
    );
    if (isRefusal(outcome)) {
      if (outcome.reason === 'unknown-task') throw errors.NOT_FOUND();
      throw errors.CONFLICT({ message: outcome.reason });
    }
    return view(context, input.id, outcome.task);
  }),

  redispatch: operator.redispatch.handler(
    async ({ input, context, errors }) => {
      const task = await readWorkTask(context, input.id);
      if (task === undefined) throw errors.NOT_FOUND();
      const runs = await context.runtime.store.listRuns({ workId: input.id });
      if (
        recipeWorkSpecSchema.safeParse(task.task.work['spec']).success ||
        runs.some((run) => Boolean(run.params?.['jobOccurrence']))
      )
        throw errors.CONFLICT({
          message:
            'This is a run of a repository job, so it cannot be retried. Start a new run from Work → Jobs.',
        });
      if (isSourceManagedWork(task.task.work))
        throw errors.CONFLICT({
          message: 'Source-managed work is read-only.',
        });
      const state = deriveItemState(task.task, runs);
      if (
        state === 'parked' &&
        (await context.awaitingForm?.(
          input.id,
          'work:' + input.id + '/r' + task.task.runCount,
        ))
      )
        throw errors.CONFLICT({
          message: 'Submit the open form before continuing this item.',
        });
      if (context.expectedWork && state !== context.expectedWork.state)
        throw errors.CONFLICT({ message: 'The work has changed.' });
      if (state !== 'parked' && state !== 'failed') {
        throw errors.CONFLICT({
          message: 'only a parked or failed item can be redispatched',
        });
      }

      // The item's declared pipeline and target, not the last run's: the
      // spec is what the operator asked for, and a run only ever copies it.
      // Re-checked in full because redispatch mints a fresh run, so it
      // needs everything `create` needed -- and neither the principal nor
      // the control-plane repository list need be what they were when the
      // item was created.
      const payload = workPayloadSchema.safeParse(task.task.work);
      if (!payload.success)
        throw errors.CONFLICT({
          message: 'Only coding work can be redispatched.',
        });
      const { spec } = payload.data;
      const forbidden = forbiddenReason(context.principal, spec);
      if (forbidden !== undefined) {
        throw errors.FORBIDDEN({ message: forbidden });
      }

      // Sub-project 6: `resumeSessionId` names a session to resume, not just
      // reference -- so it must be validated for OWNERSHIP, not mere
      // existence: it has to be a claude-code session whose `intentId`
      // names a run of THIS item, and it has to carry an archived
      // transcript for the new run to actually resume from.
      let resumeParams: Record<string, string> | undefined;
      if (input.resumeSessionId !== undefined) {
        if (input.resume === false)
          throw errors.BAD_REQUEST({
            message:
              'Cannot select a session and request a fresh start together',
          });
        const session = await context.getSessionDoc(input.resumeSessionId);
        const runIds = new Set(runs.map((run) => run.runId));
        if (
          session === undefined ||
          session.source !== 'issue-agent' ||
          session.intentId === undefined ||
          !runIds.has(session.intentId) ||
          session.agent !== 'claude-code' ||
          isClaudeSubagentSessionId(session.sessionId)
        ) {
          throw errors.BAD_REQUEST({
            message:
              'resumeSessionId must name a claude-code session belonging to a run of this item',
          });
        }
        const resumeTranscriptGcsUri = resumeUriFor(session);
        if (resumeTranscriptGcsUri === undefined) {
          throw errors.CONFLICT({
            message: 'session has no archived transcript to resume from',
          });
        }
        resumeParams = {
          resumeSessionId: input.resumeSessionId,
          resumeTranscriptGcsUri,
        };
      }

      const issue = issueReferenceForTask(task.task);
      const outcome = await context.runtime.orchestrator.request({
        taskId: { workId: input.id },
        ...(context.expectedWork && {
          expectedWorkRunId: context.expectedWork.runId,
        }),
        ...(resumeParams && {
          sessionDecision: {
            scope: issue ? 'issue' : 'work',
            reason: 'selected',
          },
        }),
        requestId: `${input.id}:${task.task.runCount + 1}`,
        pipeline: spec.pipeline,
        priority: spec.priority,
        intervention: {
          kind: 'work-api-redispatch',
          principal: context.principal.principal,
        },
        providerFallback: authorizeProviderFallback(
          context.principal,
          spec.pipeline,
          input.fallbackPipelines ?? spec.fallbackPipelines,
        ),
        continuation:
          resumeParams === undefined && issue
            ? await issueContinuation(
                runs,
                context.sessionDocsForRuns,
                input.resume === false ? 'explicit-fresh' : undefined,
              )
            : undefined,
        params: {
          mode: 'implement',
          ...freshSessionParams(input.resume),
          ...resumeParams,
        },
      });
      if (isRefusal(outcome)) {
        throw errors.CONFLICT({ message: outcome.reason });
      }
      // Invariant, not decoration: a granted request always mints a run.
      decidedRun(outcome);
      if (!context.expectedWork) await refreshSlackWork(task.task.work);
      await context.runtime.drain();
      return view(context, input.id, outcome.task);
    },
  ),

  reply: operator.reply.handler(async ({ input, context, errors }) => {
    const outcome = await requestReply(
      context,
      {
        task: { workId: input.id },
        text: input.text,
        // The console session and a service principal are the only two
        // callers this route has today; plan 2's GitHub ingest and plan 5's
        // Slack adapter call `requestReply` directly with their own channel.
        channel: context.principal.via === 'session' ? 'console' : 'api',
        principal: context.principal.principal,
        steer: true,
        ...(input.requestId === undefined
          ? {}
          : { requestId: input.requestId }),
        ...(input.expectedParkedRunId === undefined
          ? {}
          : { expectedParkedRunId: input.expectedParkedRunId }),
        ...(input.resume === undefined ? {} : { resume: input.resume }),
        ...(input.pipeline === undefined ? {} : { pipeline: input.pipeline }),
        ...(input.fallbackPipelines === undefined
          ? {}
          : { fallbackPipelines: input.fallbackPipelines }),
      },
      { kind: 'work-api-reply', principal: context.principal.principal },
    );
    if (!outcome.ok) {
      if (outcome.code === 'NOT_FOUND') throw errors.NOT_FOUND();
      if (outcome.code === 'FORBIDDEN')
        throw errors.FORBIDDEN({ message: outcome.message });
      throw errors.CONFLICT({ message: outcome.message });
    }
    // `requestReply`'s outcome carries only the minted run id, not a fresh
    // `Task` -- unlike `create`/`cancel`/`redispatch`, which get one back
    // from the orchestrator call they each make directly. Re-read it, the
    // same way `get` does.
    const task = await readWorkTask(context, input.id);
    if (task === undefined) throw errors.NOT_FOUND();
    if (isSourceManagedWork(task.task.work))
      throw errors.CONFLICT({
        message: 'Source-managed work is read-only.',
      });
    return {
      ...(await view(context, input.id, task.task)),
      admittedRunId: outcome.runId,
      resumed: outcome.resumed,
      ...(outcome.steered && { steered: true as const }),
    };
  }),
});

/**
 * The OpenAPI (RESTful) adapter serving items, schedules, and GitHub-anchor
 * dispatches under one handler. Their contracts already carry the full path,
 * so nesting them
 * under organizational keys here is not a URL prefix. Error codes map to
 * HTTP status through oRPC's own `COMMON_ERROR_STATUSES` (`UNAUTHORIZED`
 * 401, `FORBIDDEN` 403, `NOT_FOUND` 404, `CONFLICT` 409), so no
 * `errorStatusMap` override is needed.
 */
export function createWorkHandler(): OpenAPIHandler<WorkContext> {
  return new OpenAPIHandler({
    items: workRouter,
    schedules: scheduleRouter,
    workflows: workflowRouter,
    dispatches: githubDispatchRouter,
  });
}
