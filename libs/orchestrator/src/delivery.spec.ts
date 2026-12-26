import { describe, expect, it } from 'vitest';

import { isRefusal } from './decide';
import { advanceDelivery } from './delivery';
import { type DeliveryBinding, type Run, type Task } from './model';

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
