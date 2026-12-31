import { describe, expect, it } from 'vitest';

import { isRefusal, reportResult } from './decide';
import { advanceDelivery, releaseDraftDelivery } from './delivery';
import { deriveItemState } from './item-state';
import {
  type DeliveryBinding,
  deliveryBindingSchema,
  type Run,
  type Task,
} from './model';

const NOW = '2026-12-26T07:33:00.000Z';
const HEAD = 'a'.repeat(40);
const WORK_ID = '01MARDZX8A0RAWT8HPPZ4GW7ED';

function delivered(runId: string, params: Run['params']): [Task, Run] {
  const delivery: DeliveryBinding = {
    runId,
    repo: 'octo/example',
    number: 12,
    baseRef: 'main',
    head: HEAD,
    state: 'waiting',
    observedAt: NOW,
  };
  const task: Task = {
    task: { workId: WORK_ID },
    runCount: Number(runId.split('/r')[1]),
    consecutiveLost: 0,
    updatedAt: NOW,
    work: {
      origin: { principal: 'user:operator', channel: 'api' },
      spec: {
        title: 'ship',
        description: 'ship',
        pipeline: 'pi',
        target: { repo: 'octo/example' },
      },
    },
    delivery,
  };
  const run: Run = {
    runId,
    task: task.task,
    state: 'finished',
    pipeline: 'pi',
    priority: 'normal',
    requestId: 'request',
    requestSource: 'caller',
    params,
    result: { ok: true },
    delivery,
    leaseExpiresAt: NOW,
    events: [],
    createdAt: NOW,
    updatedAt: NOW,
  };
  return [task, run];
}

function correct([task, run]: [Task, Run]): Run {
  const decision = advanceDelivery({
    now: NOW,
    task,
    run,
    observation: {
      kind: 'correction',
      head: HEAD,
      reason: 'Review feedback requires correction',
    },
    correctionAuthorized: true,
  });
  if (isRefusal(decision)) throw new Error(decision.reason);
  const [correction] = decision.additionalRuns ?? [];
  if (correction === undefined) throw new Error('no correction');
  return correction;
}

const added = (predecessor: string) => ({
  mode: 'implement',
  context: `Correct delivery https://github.com/octo/example/pull/12 at ${HEAD}. Review feedback requires correction`,
  deliveryPredecessor: predecessor,
});

describe('typed draft ownership', () => {
  const owner = 'user:operator';
  function held() {
    const [task, run] = delivered(`work:${WORK_ID}/r1`, { mode: 'implement' });
    task.delivery = {
      ...task.delivery!,
      hold: { kind: 'draft', releasePrincipal: owner },
    };
    run.delivery = task.delivery;
    return { task, run };
  }
  it('settles execution once with a held binding and no monitor or correction', () => {
    const { task, run } = held();
    task.activeRunId = run.runId;
    const decision = reportResult({
      now: NOW,
      task,
      run: { ...run, state: 'running' },
      result: { ok: true, summary: 'pull-request' },
    });
    if (isRefusal(decision)) throw Error(decision.reason);
    expect(decision.run?.state).toBe('finished');
    expect(decision.task.activeRunId).toBeUndefined();
    expect(decision.task.delivery?.hold).toEqual({
      kind: 'draft',
      releasePrincipal: owner,
    });
    expect(decision.outbox.map((entry) => entry.kind)).toEqual([
      'report-outcome',
    ]);
    expect(deriveItemState(decision.task, [decision.run!])).toBe('parked');
    expect(
      deliveryBindingSchema.safeParse({ ...task.delivery, state: 'complete' })
        .success,
    ).toBe(false);
  });
  it('ignores automatic observations until explicit owner release', () => {
    const { task, run } = held();
    for (const observation of [
      { kind: 'merged' as const, head: HEAD, mergeCommit: 'b'.repeat(40) },
      { kind: 'withdrawn' as const, head: HEAD },
      { kind: 'revision' as const, head: HEAD, newHead: 'b'.repeat(40) },
      { kind: 'correction' as const, head: HEAD, reason: 'CI failed' },
    ]) {
      expect(
        advanceDelivery({
          now: NOW,
          task,
          run,
          observation,
          correctionAuthorized: true,
        }),
      ).toEqual({ task, run, outbox: [] });
    }
  });
  it('releases once, preserves original execution, and completes only from verified merge', () => {
    const { task, run } = held();
    const { hold: _hold, ...ready } = task.delivery!;
    const input = {
      now: NOW,
      task,
      run,
      delivery: ready,
      heldHead: HEAD,
      principal: owner,
      administrator: false,
    };
    const decision = releaseDraftDelivery(input);
    if (isRefusal(decision)) throw Error(decision.reason);
    expect(decision.task.delivery?.hold).toBeUndefined();
    expect(decision.task.draftRelease).toEqual({
      runId: run.runId,
      head: HEAD,
      principal: owner,
      observedAt: NOW,
    });
    expect(decision.run?.result).toEqual(run.result);
    expect(decision.run?.events).toEqual(run.events);
    expect(deriveItemState(decision.task, [decision.run!])).toBe('running');
    expect(decision.outbox.map((entry) => entry.kind)).toEqual([
      'monitor-delivery',
    ]);
    expect(
      releaseDraftDelivery({
        ...input,
        now: '2027-01-01T00:00:00.000Z',
        task: decision.task,
        run: decision.run!,
      }),
    ).toMatchObject({
      outbox: [],
      task: { draftRelease: decision.task.draftRelease },
    });
    const withdrawn = advanceDelivery({
      now: NOW,
      task: decision.task,
      run: decision.run!,
      observation: { kind: 'withdrawn', head: HEAD },
      correctionAuthorized: false,
    });
    if (isRefusal(withdrawn)) throw Error(withdrawn.reason);
    expect(withdrawn.task.delivery).toBeUndefined();
    expect(withdrawn.task.draftRelease).toEqual(decision.task.draftRelease);
    const merged = releaseDraftDelivery({
      ...input,
      delivery: { ...ready, state: 'complete', mergeCommit: 'b'.repeat(40) },
    });
    if (isRefusal(merged)) throw Error(merged.reason);
    expect(deriveItemState(merged.task, [merged.run!])).toBe('done');
    expect(merged.outbox.map((entry) => entry.entryId)).toEqual([
      `delivery-outcome/${run.runId}`,
    ]);
  });
  it('refuses wrong owner, changed bindings, cancellation or concurrent work', () => {
    const { task, run } = held();
    const { hold: _hold, ...ready } = task.delivery!;
    const input = {
      now: NOW,
      task,
      run,
      delivery: ready,
      heldHead: HEAD,
      principal: owner,
      administrator: false,
    };
    expect(
      releaseDraftDelivery({ ...input, principal: 'other' }),
    ).toMatchObject({ reason: 'not-claimant' });
    expect(
      isRefusal(
        releaseDraftDelivery({
          ...input,
          principal: 'other',
          administrator: true,
        }),
      ),
    ).toBe(false);
    for (const change of [
      { heldHead: 'b'.repeat(40) },
      { task: { ...task, closedAt: NOW } },
      { task: { ...task, activeRunId: 'other' } },
      { delivery: { ...ready, number: 13 } },
      { delivery: { ...ready, repo: 'foreign/repo' } },
      { delivery: { ...ready, baseRef: 'other' } },
    ])
      expect(isRefusal(releaseDraftDelivery({ ...input, ...change }))).toBe(
        true,
      );
  });
});

describe('delivery correction parameters', () => {
  const kept = { model: 'chosen-model', crossRepo: 'true' };
  const reply = {
    ...kept,
    mode: 'reply',
    replyRequestId: 'request-1',
    reply: 'Continue from where you stopped.',
    resumeSessionId: 'session',
    resumeTranscriptGcsUri: 'gs://bucket/runs/r1/pi/session.jsonl',
  };

  it('starts a correction of a reply in a new session, without the reply', () => {
    const run = correct(delivered(`work:${WORK_ID}/r2`, reply));
    expect(run).toMatchObject({
      runId: `work:${WORK_ID}/r3`,
      pipeline: 'pi',
      requestSource: 'delivery-correction',
    });
    expect(run.params).toEqual({
      ...kept,
      replyRequestId: 'request-1',
      ...added(`work:${WORK_ID}/r2`),
    });
  });

  it('keeps every parameter of an ordinary run', () => {
    const run = correct(
      delivered(`work:${WORK_ID}/r1`, { ...kept, mode: 'implement' }),
    );
    expect(run.params).toEqual({ ...kept, ...added(`work:${WORK_ID}/r1`) });
  });

  it('corrects a correction the same way', () => {
    const first = correct(delivered(`work:${WORK_ID}/r2`, reply));
    const second = correct(delivered(first.runId, first.params));
    expect(second.runId).toBe(`work:${WORK_ID}/r4`);
    expect(second.params).toEqual({
      ...kept,
      replyRequestId: 'request-1',
      ...added(first.runId),
    });
  });
});
