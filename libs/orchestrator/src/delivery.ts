import {
  decidedRun,
  type Decision,
  deliveryHandoffOutbox,
  finalDeliveryOutbox,
  isRefusal,
  type Refusal,
  refused,
  requestRun,
} from './decide';
import {
  type DeliveryBinding,
  isWorkAnchor,
  type Run,
  type Task,
} from './model';

/** Exact server observation; partial GitHub/projection data has no authority. */
export type DeliveryObservation =
  /** `held`: a draft or not armed to land, so its reviews and checks were not
   * read. */
  | { kind: 'waiting'; head: string; held?: true }
  | { kind: 'merged'; head: string; mergeCommit: string }
  /** Closed without merging, or merged into another branch: nothing landed. */
  | { kind: 'withdrawn'; head: string }
  | { kind: 'revision'; head: string; newHead: string }
  | { kind: 'correction'; head: string; reason: string };

/** A binding is `waiting` until its PR merges (`complete`) or is withdrawn
 * (binding dropped). Only a waiting binding moves. */
export function advanceDelivery(input: {
  now: string;
  task: Task;
  run: Run;
  observation: DeliveryObservation;
  /** Re-resolved original intake grant, never the monitoring caller's grant. */
  correctionAuthorized: boolean;
}): Decision | Refusal {
  const { now, task, run, observation } = input;
  if (task.closedAt !== undefined) return refused('task-closed');
  const binding = task.delivery;
  if (
    binding === undefined ||
    binding.runId !== run.runId ||
    run.delivery?.head !== binding.head ||
    binding.head !== observation.head ||
    task.activeRunId !== undefined ||
    run.state !== 'finished' ||
    !run.result?.ok
  )
    return refused('stale-lease');
  if (
    binding.hold ||
    binding.state !== 'waiting' ||
    observation.kind === 'waiting'
  )
    return { task, run, outbox: [] };
  if (observation.kind === 'revision') {
    const delivery = { ...binding, head: observation.newHead, observedAt: now };
    return {
      task: { ...task, delivery, updatedAt: now },
      run: { ...run, delivery, updatedAt: now },
      outbox: [],
    };
  }
  if (observation.kind === 'merged') {
    const delivery: DeliveryBinding = {
      ...binding,
      state: 'complete',
      mergeCommit: observation.mergeCommit,
      observedAt: now,
    };
    return {
      task: { ...task, delivery, updatedAt: now },
      run: { ...run, delivery, updatedAt: now },
      outbox: finalDeliveryOutbox(task, run, delivery, now),
    };
  }
  if (observation.kind === 'withdrawn') {
    const { delivery: _task, ...released } = task;
    const { delivery: _run, ...releasedRun } = run;
    return {
      task: { ...released, updatedAt: now },
      run: { ...releasedRun, updatedAt: now },
      outbox: [],
    };
  }
  if (!input.correctionAuthorized) return refused('not-claimant');
  if (binding.correctionRunId !== undefined) return refused('run-not-live');
  // Credential debt and physical retirement remain on the original Run. The
  // existing queue/capacity owner refuses successor activation until resolved.
  const { delivery: _delivery, ...withoutDelivery } = task;
  // A reply's text and the archive it resumed both predate the work that
  // needs correcting, so the correction starts a new session.
  const {
    reply: _reply,
    resumeSessionId: _resumeSessionId,
    resumeTranscriptGcsUri: _resumeTranscriptGcsUri,
    ...params
  } = run.params ?? {};
  const successor = requestRun({
    now,
    taskId: task.task,
    task: withoutDelivery,
    activeRun: undefined,
    requestId: `delivery:${run.runId}`,
    requestSource: 'delivery-correction',
    pipeline: run.pipeline,
    priority: run.priority,
    ...(run.providerFallback === undefined
      ? {}
      : { providerFallback: run.providerFallback }),
    params: {
      ...params,
      mode: 'implement',
      context: `Correct delivery https://github.com/${binding.repo}/pull/${binding.number} at ${binding.head}. ${observation.reason}`,
      deliveryPredecessor: run.runId,
    },
  });
  if (isRefusal(successor)) return successor;
  const correction = decidedRun(successor);
  return {
    ...successor,
    task: {
      ...successor.task,
      delivery: { ...binding, correctionRunId: correction.runId },
    },
    run,
    additionalRuns: [correction],
  };
}

/** Only explicit authenticated release transfers an initial draft hold. */
export function releaseDraftDelivery(input: {
  now: string;
  task: Task;
  run: Run;
  delivery: DeliveryBinding;
  heldHead: string;
  principal: string;
  administrator: boolean;
}): Decision | Refusal {
  const { now, task, run, delivery } = input;
  if (task.closedAt) return refused('task-closed');
  const held = task.delivery;
  if (
    !isWorkAnchor(task.task) ||
    !held ||
    held.runId !== run.runId ||
    task.activeRunId ||
    run.state !== 'finished' ||
    !run.result?.ok ||
    run.delivery?.head !== held.head ||
    delivery.runId !== run.runId ||
    delivery.repo !== held.repo ||
    delivery.number !== held.number ||
    delivery.baseRef !== held.baseRef ||
    delivery.hold
  )
    return refused('stale-lease');
  if (!held.hold)
    return held.head === delivery.head
      ? { task, run, outbox: [] }
      : refused('stale-lease');
  if (held.head !== input.heldHead) return refused('stale-lease');
  if (held.hold.releasePrincipal !== input.principal && !input.administrator)
    return refused('not-claimant');
  return {
    task: {
      ...task,
      delivery,
      draftRelease: {
        runId: run.runId,
        head: delivery.head,
        principal: input.principal,
        observedAt: now,
      },
      updatedAt: now,
    },
    run: { ...run, delivery, updatedAt: now },
    outbox: deliveryHandoffOutbox(task, run, delivery, now),
  };
}
