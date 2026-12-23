import 'server-only';

import { isDeepStrictEqual } from 'node:util';

import { logger } from '@agent-lcars/logging';
import {
  cancelRun,
  closeTask,
  type Decision,
  deriveItemState,
  isLive,
  isRefusal,
  type OrchestratorStore,
  requestRun,
  type WorkflowChild,
  type WorkflowDocument,
} from '@agent-lcars/orchestrator';
import {
  ulid,
  type WorkflowPlan,
  type WorkflowResult,
  type WorkflowView,
  workflowViewSchema,
  workPayloadSchema,
} from '@agent-lcars/work';
import { ORPCError } from '@orpc/server';

import { workForbiddenReason } from './work-authorization';
import {
  grantForPrincipal,
  jobAutomationPrincipalForGrants,
  type WorkGrant,
} from './work-grants';
import { authorizeProviderFallback } from './work-provider-fallback';

type Step = WorkflowPlan['steps'][number];
interface Command {
  id: string;
  owner?: string;
  session?: boolean;
  expireItemSessions?: ((workId: string) => Promise<void>) | undefined;
  plan?: WorkflowPlan;
  cancel?: boolean;
  manageScheduled?: boolean;
  now: Date;
  grants: WorkGrant[];
}

function pending(result: WorkflowResult) {
  return (
    result.state === 'waiting' ||
    result.state === 'running' ||
    result.state === 'parked'
  );
}

function startStep(
  view: WorkflowView,
  step: Step,
  inputs: WorkflowResult[],
  grant: WorkGrant,
  now: string,
) {
  const spec = step.spec;
  if (!spec) throw new Error('Missing workflow step spec');
  const workId = ulid(Date.parse(now));
  const work = workPayloadSchema.parse({
    spec,
    origin: { principal: grant.principal, channel: grant.channel ?? 'api' },
  });
  const decision = requestRun({
    task: undefined,
    activeRun: undefined,
    now,
    taskId: { workId },
    requestId: workId,
    pipeline: spec.pipeline,
    priority: spec.priority,
    work,
    providerFallback: authorizeProviderFallback(
      grant,
      spec.pipeline,
      spec.fallbackPipelines,
    ),
    params: {
      mode: 'implement',
      maxAttempts: String(step.maxAttempts),
      context: JSON.stringify({
        workflow: view.id,
        step: step.key,
        dependencies: inputs.map(
          ({ key, state, workId, runId, mergeCommit }) => ({
            key,
            state,
            workId,
            runId,
            mergeCommit,
          }),
        ),
      }),
    },
  });
  if (isRefusal(decision) || !decision.run)
    throw new Error('Workflow step admission refused');
  return {
    decision,
    result: {
      key: step.key,
      workId,
      state: 'running' as const,
      runId: decision.run.runId,
      attempts: 1,
    },
  };
}

function observe(child: WorkflowChild, result: WorkflowResult): WorkflowResult {
  const { task, latest } = child;
  const state = deriveItemState(task, [latest]);
  const delivery = task.delivery;
  return {
    key: result.key,
    workId: result.workId,
    state,
    runId: latest.runId,
    attempts: task.runCount,
    ...(state === 'done' &&
    delivery?.state === 'complete' &&
    delivery.runId === latest.runId &&
    delivery.mergeCommit
      ? { mergeCommit: delivery.mergeCommit }
      : {}),
    ...(state === 'failed' || state === 'parked'
      ? { reason: latest.result?.summary ?? latest.state }
      : {}),
  };
}

function condition(
  step: Step,
  inputs: WorkflowResult[],
): WorkflowResult | undefined {
  const key = step.key;
  if (step.when === 'settled') return;
  if (step.when === 'failure') {
    if (
      inputs.some(
        (r) =>
          r.state === 'failed' ||
          r.state === 'canceled' ||
          r.state === 'blocked',
      )
    )
      return;
    return { key, state: 'skipped', reason: 'No prerequisite failed' };
  }
  const bad = inputs.find((r) => r.state !== 'done');
  if (bad)
    return { key, state: 'skipped', reason: bad.key + ' is ' + bad.state };
  if (step.when === 'merged') {
    const missing = inputs.find((r) => !r.mergeCommit);
    if (missing)
      return {
        key,
        state: 'blocked',
        reason: 'No verified merge for ' + missing.key,
      };
  }
  return;
}

function initialize(
  cmd: Command,
  children: ReadonlyMap<string, WorkflowChild>,
  grant: WorkGrant,
): WorkflowView {
  const { plan, now } = cmd;
  if (!plan) throw new ORPCError('NOT_FOUND');
  const steps = plan.steps.map((step) => {
    const child = step.workId ? children.get(step.workId) : undefined;
    const linked = workPayloadSchema.safeParse(child?.task.work).data;
    if (
      step.workId &&
      (!linked ||
        linked.origin.principal !== grant.principal ||
        child?.task.desiredRevision ||
        child?.latest.params?.jobOccurrence)
    )
      throw new ORPCError('NOT_FOUND');
    const spec = step.spec ?? linked?.spec;
    if (!spec || workForbiddenReason(grant, spec))
      throw new ORPCError('FORBIDDEN');
    return {
      key: step.key,
      state: 'waiting' as const,
      ...(step.workId ? { workId: step.workId } : {}),
    };
  });
  return {
    id: cmd.id,
    plan,
    createdAt: now.toISOString(),
    updatedAt: now.toISOString(),
    deadline: new Date(
      now.getTime() + plan.timeoutMinutes * 60000,
    ).toISOString(),
    state: 'running',
    steps,
  };
}

function advance(
  view: WorkflowView,
  children: ReadonlyMap<string, WorkflowChild>,
  grant: WorkGrant | undefined,
  cmd: Command,
) {
  const now = cmd.now.toISOString();
  const decisions: Decision[] = [];
  const stop =
    view.state === 'expiring' || now >= view.deadline
      ? 'expired'
      : cmd.cancel || view.state === 'canceling'
        ? 'canceled'
        : undefined;
  const steps = view.steps.map((result, i): WorkflowResult => {
    if (!pending(result)) return result;
    if (!result.workId)
      return stop
        ? { key: result.key, state: 'canceled', reason: stop }
        : result;
    const child = children.get(result.workId);
    if (!child) throw new Error('Missing workflow child ' + result.workId);
    const observed = observe(child, result);
    if (!pending(observed) || !stop) return observed;
    const canceled: WorkflowResult = {
      ...observed,
      state: 'canceled',
      reason: stop,
    };
    if (view.plan.steps[i]?.workId)
      return { ...canceled, reason: 'Stopped observing' };
    const { task, latest } = child;
    if (stop === 'canceled') {
      const pipeline = isLive(latest.state)
        ? latest.pipeline
        : workPayloadSchema.parse(task.work).spec.pipeline;
      if (!grant?.pipelines.includes(pipeline)) {
        if (cmd.cancel) throw new ORPCError('FORBIDDEN');
        return { ...observed, reason: 'Awaiting cancellation authority' };
      }
    }
    const action = isLive(latest.state)
      ? cancelRun({
          now,
          task,
          run: latest,
          nativeTask: { workId: result.workId },
          note: 'Workflow ' + stop,
        })
      : closeTask({ now, task, activeRun: undefined });
    if (isRefusal(action)) return { ...observed, reason: action.reason };
    decisions.push(action);
    return canceled;
  });
  const byKey = new Map(steps.map((r, i) => [r.key, i]));
  let slots =
    view.plan.parallelism -
    steps.filter(
      (r, i) => pending(r) && r.workId && !view.plan.steps[i]?.workId,
    ).length;
  let reason: string | undefined;
  // The plan can be in any order. Propagate skipped prerequisites in this
  // same transaction, including paths which will never emit a child event.
  let changed = true;
  while (changed && !stop) {
    changed = false;
    for (const [i, step] of view.plan.steps.entries()) {
      if (steps[i]?.state !== 'waiting') continue;
      const inputs = step.needs.map((k) => {
        const index = byKey.get(k);
        const result = index === undefined ? undefined : steps[index];
        if (!result) throw new Error('Missing prerequisite ' + k);
        return result;
      });
      if (inputs.some(pending)) continue;
      const skip = condition(step, inputs);
      if (skip) {
        steps[i] = skip;
        changed = true;
        continue;
      }
      if (!grant || !step.spec || workForbiddenReason(grant, step.spec)) {
        reason = 'Creator grant or repository admission unavailable';
        continue;
      }
      if (slots <= 0) continue;
      const start = startStep(view, step, inputs, grant, now);
      decisions.push(start.decision);
      steps[i] = start.result;
      slots--;
    }
  }
  const unfinished = steps.some(pending);
  const failed = steps.some((s) =>
    ['blocked', 'failed', 'canceled'].includes(s.state),
  );
  const state: WorkflowView['state'] = stop
    ? unfinished
      ? stop === 'expired'
        ? 'expiring'
        : 'canceling'
      : stop
    : !unfinished
      ? failed
        ? 'failed'
        : 'done'
      : reason
        ? 'blocked'
        : steps.some((r) => r.state === 'parked')
          ? 'waiting'
          : 'running';
  const next = workflowViewSchema.parse({ ...view, steps, state, reason });
  if (!reason) delete next.reason;
  if (!isDeepStrictEqual(view, next)) next.updatedAt = now;
  return { next, decisions };
}

export async function runWorkflow(store: OrchestratorStore, cmd: Command) {
  // Firestore can re-run decide. Only expire sessions from the committed pass.
  let closed: string[] = [];
  const document = await store.transactWorkflow({
    id: cmd.id,
    linkedIds:
      cmd.plan?.steps.flatMap((s) => (s.workId ? [s.workId] : [])) ?? [],
    decide(current, children) {
      closed = [];
      if (
        cmd.owner &&
        current &&
        current.owner !== cmd.owner &&
        !(cmd.cancel && current.sourceJobWorkId && cmd.manageScheduled)
      )
        throw new ORPCError('NOT_FOUND');
      const owner = current?.owner ?? cmd.owner;
      if (!owner) throw new ORPCError('NOT_FOUND');
      const session = current?.session ?? cmd.session ?? false;
      const scheduled = Boolean(current?.sourceJobWorkId);
      // Cancellation only stops work. Let the operator stop a frozen parent
      // even when the scheduler has been replaced or lost its grant.
      const stopping =
        scheduled && cmd.cancel && cmd.manageScheduled && cmd.owner;
      const creator = grantForPrincipal(stopping || owner, cmd.grants);
      const authorized =
        scheduled && !stopping
          ? owner === jobAutomationPrincipalForGrants(cmd.grants)
          : creator?.scopes.includes('work.operator');
      const grant =
        creator && authorized
          ? {
              ...creator,
              channel: scheduled
                ? ('cron' as const)
                : (creator.channel ??
                  (session ? ('console' as const) : ('api' as const))),
            }
          : undefined;
      let view: WorkflowView;
      if (current) view = workflowViewSchema.parse(current.view);
      else {
        if (!grant) throw new ORPCError('FORBIDDEN');
        view = initialize(cmd, children, grant);
      }
      if (cmd.plan && !isDeepStrictEqual(cmd.plan, view.plan))
        throw new ORPCError('CONFLICT');
      if (current && !current.active) return;
      const { next, decisions } = advance(view, children, grant, cmd);
      if (current && isDeepStrictEqual(next, view)) return;
      const active = next.steps.some(pending);
      for (const action of decisions) {
        if (!action.run && action.task.closedAt && 'workId' in action.task.task)
          closed.push(action.task.task.workId);
      }
      const doc: WorkflowDocument = {
        id: cmd.id,
        owner,
        session,
        ...(current?.sourceJobWorkId
          ? { sourceJobWorkId: current.sourceJobWorkId }
          : {}),
        active,
        view: next,
        workIds: next.steps.flatMap((r) =>
          pending(r) && r.workId ? [r.workId] : [],
        ),
      };
      return { document: doc, decisions };
    },
  });
  if (!document) throw new ORPCError('NOT_FOUND');
  await Promise.all(closed.map((id) => cmd.expireItemSessions?.(id)));
  return workflowViewSchema.parse(document.view);
}

export async function reconcileWorkflows(
  store: OrchestratorStore,
  grants: WorkGrant[],
  workId?: string,
  deadline = Date.now() + 3000,
  expireItemSessions?: Command['expireItemSessions'],
) {
  try {
    const ids = await store.activeWorkflowIds(workId);
    // Rotate the first candidate on periodic sweeps so a slow parent cannot
    // permanently crowd out later work. Events have the same recovery path.
    const offset = ids.length ? Math.floor(Math.random() * ids.length) : 0;
    for (let n = 0; n < ids.length; n++) {
      if (Date.now() >= deadline) {
        logger.warn('Workflow sweep reached its time budget');
        break;
      }
      const id = ids[(offset + n) % ids.length];
      if (!id) continue;
      try {
        await runWorkflow(store, {
          id,
          grants,
          now: new Date(),
          expireItemSessions,
        });
      } catch (error) {
        logger.error(
          'agent-lcars: workflow %s reconciliation failed: %s',
          id,
          String(error),
        );
      }
    }
  } catch (error) {
    logger.error('agent-lcars: workflow lookup failed', error);
  }
}
