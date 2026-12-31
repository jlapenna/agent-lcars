import { describe, expect, it } from 'vitest';

import { decidedRun, isRefusal } from './decide';
import { MemoryStore } from './memory-store';
import { Orchestrator } from './orchestrator';

const start = '2026-12-31T10:00:00.000Z';
const exit = '2026-12-31T10:05:00.000Z';
const claimant = {
  subject: 'executor',
  runner: 'worker',
  claimFingerprint: 'a'.repeat(64),
};
async function fixture(pipeline = 'claude') {
  let now = start;
  const store = new MemoryStore();
  const orchestrator = new Orchestrator(store, { now: () => now });
  const requested = await orchestrator.request({
    taskId: { repo: 'owner/project', issue: 1 },
    requestId: 'first',
    pipeline,
    work: { spec: { title: 'Exit observation' } },
  });
  if (isRefusal(requested)) throw Error(requested.reason);
  const run = decidedRun(requested);
  await store.enqueueRun({ runId: run.runId, now });
  await orchestrator.confirmDispatch(run.runId);
  await store.claimQueuedRun({
    pipelines: [pipeline],
    now,
    claimedBy: claimant.runner,
    claimedBySubject: claimant.subject,
    tokenHash: claimant.claimFingerprint,
  });
  return {
    store,
    orchestrator,
    run,
    setTime: (value: string) => {
      now = value;
    },
  };
}

describe('executor exit observation', () => {
  it.each(['claude', 'codex'])(
    'records settled %s exit without changing settlement, delivery or cleanup ownership',
    async (pipeline) => {
      const f = await fixture(pipeline);
      await f.orchestrator.report(f.run.runId, { ok: true });
      const before = (await f.store.readRun(f.run.runId))!;
      expect(before.executorExitObservedAt).toBeUndefined();
      f.setTime(exit);
      const result = await f.orchestrator.executorExited(f.run.runId, claimant);
      expect(isRefusal(result)).toBe(false);
      const after = (await f.store.readRun(f.run.runId))!;
      expect(after).toEqual({
        ...before,
        executorExitObservedAt: exit,
        queue: {
          ...before.queue,
          state: pipeline === 'codex' ? 'claimed' : 'retired',
        },
      });
      f.setTime('2026-12-31T10:10:00.000Z');
      await f.orchestrator.executorExited(f.run.runId, claimant);
      expect(await f.store.readRun(f.run.runId)).toEqual(after);
      expect(await f.store.listRuns(f.run.task)).toHaveLength(1);
    },
  );

  it.each([
    { ...claimant, subject: 'other' },
    { ...claimant, runner: 'other' },
    { ...claimant, claimFingerprint: 'b'.repeat(64) },
  ])(
    'refuses another claim identity without writing an observation',
    async (wrong) => {
      const f = await fixture();
      expect(
        await f.orchestrator.executorExited(f.run.runId, wrong),
      ).toMatchObject({ refused: true, reason: 'not-claimant' });
      expect(
        (await f.store.readRun(f.run.runId))?.executorExitObservedAt,
      ).toBeUndefined();
    },
  );

  it('records a live loss on its own run without giving the retry an exit observation', async () => {
    const f = await fixture();
    f.setTime(exit);
    const result = await f.orchestrator.executorExited(f.run.runId, claimant);
    if (isRefusal(result)) throw Error(result.reason);
    expect(result.run).toMatchObject({
      state: 'lost',
      executorExitObservedAt: exit,
    });
    expect(result.additionalRuns?.[0]).not.toHaveProperty(
      'executorExitObservedAt',
    );
  });

  it('does not infer an exit from expiry; a later authenticated report preserves loss and its successor', async () => {
    const f = await fixture();
    f.setTime('2026-12-31T10:20:00.000Z');
    await f.orchestrator.sweepExpired();
    const lost = (await f.store.readRun(f.run.runId))!;
    expect(lost.state).toBe('lost');
    expect(lost.executorExitObservedAt).toBeUndefined();
    const active = await f.store.readActiveRun(f.run.task);
    f.setTime('2026-12-31T10:21:00.000Z');
    await f.orchestrator.executorExited(f.run.runId, claimant);
    expect(await f.store.readRun(f.run.runId)).toMatchObject({
      state: 'lost',
      updatedAt: lost.updatedAt,
      executorExitObservedAt: '2026-12-31T10:21:00.000Z',
    });
    expect(await f.store.readActiveRun(f.run.task)).toEqual(active);
  });
});
