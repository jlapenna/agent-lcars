import { describe, expect, it, vi } from 'vitest';

import { decidedRun, isRefusal } from './decide';
import { MemoryStore } from './memory-store';
import type { TaskId } from './model';
import { Orchestrator } from './orchestrator';
import { type ReviewBudgetWindow, reviewBudgetWindowAt } from './review-budget';
import { OUTBOX_LEASE_MS } from './store';

const TASK: TaskId = { repo: 'octo/example', issue: 7 };
const WORK: TaskId = { workId: '01J5Z3K9QX8F0N2B4V6C8D1E3G' };
const T0 = '2026-08-15T12:00:00.000Z';
const TASK_WORK = { spec: { title: 'orchestrator test work' } };

class Clock {
  constructor(private value: string) {}
  now(): string {
    return this.value;
  }
  set(value: string): void {
    this.value = value;
  }
  advanceMinutes(minutes: number): void {
    this.value = new Date(
      Date.parse(this.value) + minutes * 60_000,
    ).toISOString();
  }
}

function fixture() {
  const clock = new Clock(T0);
  const store = new MemoryStore();
  const orchestrator = new Orchestrator(store, clock);
  return { clock, store, orchestrator };
}

class InterruptingStore extends MemoryStore {
  #interrupt = true;

  override async transactRun(input: Parameters<MemoryStore['transactRun']>[0]) {
    return super.transactRun({
      ...input,
      decide: (state) => {
        const outcome = input.decide(state);
        if (
          this.#interrupt &&
          !isRefusal(outcome) &&
          outcome.additionalRuns !== undefined
        ) {
          this.#interrupt = false;
          throw new Error('simulated process interruption before commit');
        }
        return outcome;
      },
    });
  }
}

function claimOutbox(store: MemoryStore, now = T0, limit = 10) {
  return store.claimPendingOutbox({
    limit,
    now,
    leaseExpiresAt: new Date(Date.parse(now) + OUTBOX_LEASE_MS).toISOString(),
  });
}

/** Test double for exercising `sweepExpired`'s refusal-handling branch: on
 *  its first retry request (`requestId` starting with `retry:`), runs an
 *  injected side effect *before* delegating to the real `request()` -- used
 *  to simulate an operator's manual request landing in the narrow window
 *  between the expire commit and the auto-retry's own request, so that
 *  request observably loses the race. */
/** `request()` always mints a run, so callers can rely on `.run` directly
 *  instead of narrowing it at every call site. */
async function started(
  orchestrator: Orchestrator,
  requestId = 'req-1',
  params?: Record<string, string>,
) {
  const outcome = await orchestrator.request({
    taskId: TASK,
    requestId,
    pipeline: 'claude',
    work: TASK_WORK,
    ...(params === undefined ? {} : { params }),
  });
  if (isRefusal(outcome))
    throw new Error(`unexpected refusal: ${outcome.reason}`);
  return { ...outcome, run: decidedRun(outcome) };
}

describe('the per-task mutex', () => {
  it('starts a run and enqueues its dispatch when the task is free', async () => {
    const { store, orchestrator } = fixture();
    const outcome = await started(orchestrator);
    expect(outcome.run.state).toBe('pending');
    expect(outcome.task.activeRunId).toBe(outcome.run.runId);
    expect(outcome.outbox).toEqual([
      expect.objectContaining({ kind: 'dispatch-run', state: 'pending' }),
    ]);
    expect(await store.readActiveRun(TASK)).toMatchObject({
      runId: outcome.run.runId,
    });
  });

  it('refuses a second request while a run is live', async () => {
    const { orchestrator } = fixture();
    await started(orchestrator, 'req-1');
    const second = await orchestrator.request({
      taskId: TASK,
      requestId: 'req-2',
      pipeline: 'claude',
    });
    expect(second).toMatchObject({ refused: true, reason: 'task-busy' });
  });

  it('maps a retried request to the existing run instead of a new one', async () => {
    const { orchestrator } = fixture();
    const first = await started(orchestrator, 'req-1');
    const retry = await orchestrator.request({
      taskId: TASK,
      requestId: 'req-1',
      pipeline: 'claude',
    });
    expect(retry).toMatchObject({
      refused: true,
      reason: 'duplicate-request',
      existingRun: expect.objectContaining({ runId: first.run.runId }),
    });
  });

  it('atomically maps overlapping same-id requests to one run', async () => {
    const { store, orchestrator } = fixture();
    const input = {
      taskId: TASK,
      requestId: 'same-request',
      pipeline: 'claude',
      work: TASK_WORK,
    };
    const [left, right] = await Promise.all([
      orchestrator.request(input),
      orchestrator.request(input),
    ]);

    const outcomes = [left, right];
    const accepted = outcomes.find((outcome) => !isRefusal(outcome));
    const duplicate = outcomes.find(
      (outcome) => isRefusal(outcome) && outcome.reason === 'duplicate-request',
    );
    if (accepted === undefined || isRefusal(accepted)) {
      throw new Error('expected one accepted request');
    }
    expect(duplicate).toMatchObject({
      refused: true,
      reason: 'duplicate-request',
      existingRun: expect.objectContaining({
        runId: decidedRun(accepted).runId,
      }),
    });
    expect(await store.listRuns(TASK)).toHaveLength(1);
  });

  it('returns a terminal request-id match even when a newer run holds the lock', async () => {
    const { store, orchestrator } = fixture();
    const first = await started(orchestrator, 'retry-after-settlement');
    await orchestrator.report(first.run.runId, { ok: true });
    await started(orchestrator, 'newer-request');

    const replay = await orchestrator.request({
      taskId: TASK,
      requestId: 'retry-after-settlement',
      pipeline: 'claude',
    });
    expect(replay).toMatchObject({
      refused: true,
      reason: 'duplicate-request',
      existingRun: expect.objectContaining({ runId: first.run.runId }),
    });
    expect(await store.listRuns(TASK)).toHaveLength(2);
  });

  it('allows the same task to be worked again after each terminal state', async () => {
    const { clock, orchestrator } = fixture();
    // finished → free
    const first = await started(orchestrator, 'req-1');
    await orchestrator.confirmDispatch(first.run.runId);
    await orchestrator.report(first.run.runId, { ok: true });
    const second = await started(orchestrator, 'req-2');
    expect(second.run.runId).not.toBe(first.run.runId);
    // canceled → free
    await orchestrator.cancel(second.run.runId, 'operator said stop');
    const third = await started(orchestrator, 'req-3');
    // lost → each loss auto-retries until the budget (MAX_AUTO_RETRIES = 2)
    // is exhausted, which is when the task is actually free again.
    for (let i = 0; i < 3; i++) {
      clock.advanceMinutes(121);
      await orchestrator.sweepExpired();
    }
    const fourth = await started(orchestrator, 'req-4');
    expect(fourth.run.runId).not.toBe(third.run.runId);
  });

  it('mints sequential, task-scoped run ids', async () => {
    const { orchestrator } = fixture();
    const first = await started(orchestrator, 'req-1');
    await orchestrator.report(first.run.runId, { ok: true });
    const second = await started(orchestrator, 'req-2');
    expect(first.run.runId).toBe('octo/example#7/r1');
    expect(second.run.runId).toBe('octo/example#7/r2');
  });
});

describe('run params byte budget', () => {
  it('refuses oversized params for any admission path and keeps the task readable', async () => {
    const { store, orchestrator } = fixture();
    const first = await orchestrator.request({
      taskId: TASK,
      requestId: 'first',
      pipeline: 'claude',
      work: TASK_WORK,
    });
    if (isRefusal(first)) throw new Error('unexpected refusal');
    await orchestrator.report(decidedRun(first).runId, {
      ok: true,
      summary: 'park',
    });

    // 50,000 CJK characters: within GitHub's 65,536-character comment
    // limit, past the per-parameter byte budget.
    const oversized = await orchestrator.request({
      taskId: TASK,
      requestId: 'reply:oversized',
      pipeline: 'claude',
      params: { mode: 'reply', reply: '漢'.repeat(50_000) },
    });

    expect(oversized).toEqual({ refused: true, reason: 'params-too-large' });
    expect(await store.listRuns(TASK)).toHaveLength(1);
    expect((await store.readTask(TASK))?.task.activeRunId).toBeUndefined();
  });
});

describe('the run lifecycle', () => {
  it('records the full transition history on the run', async () => {
    const { orchestrator } = fixture();
    const { run } = await started(orchestrator);
    await orchestrator.confirmDispatch(run.runId);
    const outcome = await orchestrator.report(run.runId, {
      ok: true,
      ref: 'https://github.com/octo/example/pull/9',
    });
    if (isRefusal(outcome)) throw new Error('unexpected refusal');
    const settledRun = decidedRun(outcome);
    expect(settledRun.events.map((event) => `${event.to}:${event.by}`)).toEqual(
      ['pending:request', 'running:dispatch', 'finished:report'],
    );
    expect(settledRun.result).toEqual({
      ok: true,
      ref: 'https://github.com/octo/example/pull/9',
    });
  });

  it('treats a repeated dispatch confirmation as idempotent', async () => {
    const { orchestrator } = fixture();
    const { run } = await started(orchestrator);
    await orchestrator.confirmDispatch(run.runId);
    const again = await orchestrator.confirmDispatch(run.runId);
    if (isRefusal(again)) throw new Error('unexpected refusal');
    expect(
      decidedRun(again).events.filter((e) => e.to === 'running'),
    ).toHaveLength(1);
  });

  it('records the result verbatim and releases the lock on report', async () => {
    const { store, orchestrator } = fixture();
    const { run } = await started(orchestrator);
    const outcome = await orchestrator.report(run.runId, {
      ok: false,
      summary: 'agent exited nonzero',
    });
    if (isRefusal(outcome)) throw new Error('unexpected refusal');
    expect(outcome.task.activeRunId).toBeUndefined();
    expect(outcome.outbox).toEqual([
      expect.objectContaining({ kind: 'report-outcome' }),
    ]);
    expect(await store.readActiveRun(TASK)).toBeUndefined();
  });

  it('refuses a report against a settled run without changing it', async () => {
    const { store, orchestrator } = fixture();
    const { run } = await started(orchestrator);
    await orchestrator.report(run.runId, { ok: true });
    const again = await orchestrator.report(run.runId, { ok: false });
    expect(again).toMatchObject({ refused: true, reason: 'run-not-live' });
    expect((await store.readRun(run.runId))?.result).toEqual({ ok: true });
  });

  it('refuses operations on an unknown run', async () => {
    const { orchestrator } = fixture();
    for (const outcome of [
      await orchestrator.confirmDispatch('nope'),
      await orchestrator.renew('nope'),
      await orchestrator.report('nope', { ok: true }),
      await orchestrator.cancel('nope'),
    ]) {
      expect(outcome).toMatchObject({ refused: true, reason: 'unknown-run' });
    }
  });
});

describe('leases and loss', () => {
  it('a renewed run survives the sweep; an unrenewed one is lost', async () => {
    const { clock, orchestrator } = fixture();
    const kept = await started(orchestrator, 'req-1');
    await orchestrator.confirmDispatch(kept.run.runId);
    clock.advanceMinutes(80);
    await orchestrator.renew(kept.run.runId);
    clock.advanceMinutes(80); // 160m total; renewal at 80m covers to 200m
    const settled = await orchestrator.sweepExpired();
    expect(settled).toEqual({ lost: [], retried: [] });
  });

  it('marks an expired run lost, reports onward, and hands the freed lock to its auto-retry', async () => {
    const { clock, store, orchestrator } = fixture();
    const { run } = await started(orchestrator);
    clock.advanceMinutes(121);
    const settled = await orchestrator.sweepExpired();
    expect(settled.lost.map((r) => r.state)).toEqual(['lost']);
    const events = (await store.readRun(run.runId))?.events ?? [];
    expect(events.at(-1)).toMatchObject({ to: 'lost', by: 'expiry' });
    // The lock is released and immediately re-acquired by the auto-retry,
    // not left free -- see the 'auto-retry on loss' tests below for the
    // budget-exhausted case where it actually stays free.
    const activeRun = await store.readActiveRun(TASK);
    expect(activeRun?.runId).toBe(settled.retried[0]?.newRunId);
  });

  it('starts exactly one replacement run for a lost one, within budget', async () => {
    const { clock, store, orchestrator } = fixture();
    await started(orchestrator);
    clock.advanceMinutes(121);
    const swept = await orchestrator.sweepExpired();
    expect(swept.retried).toHaveLength(1);
    expect(await store.listRuns(TASK)).toHaveLength(2); // the lost run + its retry
  });

  it('refuses a late report from a run that already lost the lock', async () => {
    const { clock, orchestrator } = fixture();
    const stale = await started(orchestrator, 'req-1');
    clock.advanceMinutes(121);
    await orchestrator.sweepExpired();
    const late = await orchestrator.report(stale.run.runId, { ok: true });
    expect(late).toMatchObject({ refused: true, reason: 'run-not-live' });
  });

  it('never lets a stale run overwrite its successor', async () => {
    const { clock, store, orchestrator } = fixture();
    const stale = await started(orchestrator, 'req-1');
    clock.advanceMinutes(121);
    // The task's lock is immediately handed to the auto-retry -- that's
    // the "successor" here, not a manual re-request (which would now be
    // refused as task-busy while the retry is live).
    const swept = await orchestrator.sweepExpired();
    const freshRunId = swept.retried[0]?.newRunId;
    if (freshRunId === undefined) throw new Error('expected an auto-retry');
    const late = await orchestrator.renew(stale.run.runId);
    expect(isRefusal(late)).toBe(true);
    expect((await store.readActiveRun(TASK))?.runId).toBe(freshRunId);
  });

  it('sweeping twice settles a run (and its auto-retry) only once', async () => {
    const { clock, orchestrator } = fixture();
    await started(orchestrator);
    clock.advanceMinutes(121);
    const first = await orchestrator.sweepExpired();
    const second = await orchestrator.sweepExpired();
    expect(first.lost).toHaveLength(1);
    expect(first.retried).toHaveLength(1);
    expect(second.lost).toHaveLength(0);
    expect(second.retried).toHaveLength(0);
  });
});

describe('auto-retry on loss', () => {
  it.each(['urgent', 'background'] as const)(
    'preserves %s priority on automatic retry',
    async (priority) => {
      const { clock, store, orchestrator } = fixture();
      const outcome = await orchestrator.request({
        taskId: TASK,
        requestId: 'priority',
        pipeline: 'claude',
        priority,
        work: TASK_WORK,
      });
      if (isRefusal(outcome)) throw new Error(outcome.reason);
      clock.advanceMinutes(121);
      const swept = await orchestrator.sweepExpired();
      expect(swept.retried).toHaveLength(1);
      expect(await store.readRun(swept.retried[0]!.newRunId)).toMatchObject({
        priority,
        runId: 'octo/example#7/r2',
      });
    },
  );
  it('starts a fresh run for the same task, copying pipeline and params verbatim, and increments consecutiveLost', async () => {
    const { clock, store, orchestrator } = fixture();
    const { run } = await started(orchestrator, 'req-1', {
      mode: 'reply',
      reply: 'hi',
    });
    clock.advanceMinutes(121);
    const swept = await orchestrator.sweepExpired();

    expect(swept.lost.map((r) => r.state)).toEqual(['lost']);
    expect(swept.retried).toHaveLength(1);
    expect(swept.retried[0]?.lostRunId).toBe(run.runId);
    const newRunId = swept.retried[0]?.newRunId as string;

    const newRun = await store.readRun(newRunId);
    expect(newRun?.requestId).toBe(`retry:${run.runId}`);
    expect(newRun?.pipeline).toBe(run.pipeline);
    expect(newRun?.params).toEqual(run.params);
    expect(newRun?.state).toBe('pending');

    const task = await store.readTask(TASK);
    expect(task?.task.activeRunId).toBe(newRunId);
    expect(task?.task.consecutiveLost).toBe(1);
  });

  it('cannot be double-retried by a re-sweep or crash-retry: the deterministic requestId maps back to the same run', async () => {
    const { clock, orchestrator } = fixture();
    const { run } = await started(orchestrator);
    clock.advanceMinutes(121);
    const swept = await orchestrator.sweepExpired();
    const newRunId = swept.retried[0]?.newRunId as string;
    await orchestrator.confirmDispatch(newRunId);
    await orchestrator.report(newRunId, { ok: true });

    // Even after the successor is terminal, re-driving the exact retry key
    // maps to it instead of starting a third run.
    const again = await orchestrator.request({
      taskId: TASK,
      requestId: `retry:${run.runId}`,
      requestSource: 'auto-retry',
      pipeline: run.pipeline,
      ...(run.params === undefined ? {} : { params: run.params }),
    });
    expect(again).toMatchObject({
      refused: true,
      reason: 'duplicate-request',
      existingRun: expect.objectContaining({ runId: newRunId }),
    });

    // A second sweepExpired call (nothing newly expired) retries nothing
    // further either.
    const secondSweep = await orchestrator.sweepExpired();
    expect(secondSweep.lost).toEqual([]);
    expect(secondSweep.retried).toEqual([]);
  });

  it('keeps automatic retry history separate from a caller key that looks internal', async () => {
    const { clock, store, orchestrator } = fixture();
    // Caller input is intentionally arbitrary. This is exactly the key the
    // first run's lease-expiry retry will later use, but in the caller
    // namespace rather than the orchestrator's internal retry namespace.
    const { run } = await started(orchestrator, 'retry:octo/example#7/r1');
    clock.advanceMinutes(121);

    const swept = await orchestrator.sweepExpired();
    expect(swept.retried).toHaveLength(1);
    const retry = await store.readRun(swept.retried[0]?.newRunId as string);
    expect(retry).toMatchObject({
      requestId: `retry:${run.runId}`,
      requestSource: 'auto-retry',
    });

    // Replaying the caller's original key remains idempotent against its
    // original run; it cannot be confused with the automatic retry.
    const replay = await orchestrator.request({
      taskId: TASK,
      requestId: `retry:${run.runId}`,
      pipeline: run.pipeline,
    });
    expect(replay).toMatchObject({
      refused: true,
      reason: 'duplicate-request',
      existingRun: expect.objectContaining({ runId: run.runId }),
    });
  });

  it('does not classify a first caller request as a live automatic retry duplicate', async () => {
    const { clock, store, orchestrator } = fixture();
    const original = await started(orchestrator, 'ordinary-request');
    clock.advanceMinutes(121);
    const swept = await orchestrator.sweepExpired();
    const automaticRunId = swept.retried[0]?.newRunId as string;
    const callerKey = `retry:${original.run.runId}`;

    const whileAutomaticIsLive = await orchestrator.request({
      taskId: TASK,
      requestId: callerKey,
      pipeline: original.run.pipeline,
    });
    expect(whileAutomaticIsLive).toMatchObject({
      refused: true,
      reason: 'task-busy',
      existingRun: expect.objectContaining({ runId: automaticRunId }),
    });

    await orchestrator.report(automaticRunId, { ok: true });
    const callerRun = await orchestrator.request({
      taskId: TASK,
      requestId: callerKey,
      pipeline: original.run.pipeline,
    });
    if (isRefusal(callerRun)) throw new Error('caller request was refused');
    const callerRunId = decidedRun(callerRun).runId;
    expect((await store.readRun(callerRunId))?.requestSource).toBe('caller');

    const replay = await orchestrator.request({
      taskId: TASK,
      requestId: callerKey,
      pipeline: original.run.pipeline,
    });
    expect(replay).toMatchObject({
      refused: true,
      reason: 'duplicate-request',
      existingRun: expect.objectContaining({ runId: callerRunId }),
    });
  });

  it('stops retrying once a task has lost 3 runs in a row (budget exhausted)', async () => {
    const { clock, store, orchestrator } = fixture();
    await started(orchestrator, 'req-1');
    for (let i = 0; i < 2; i++) {
      clock.advanceMinutes(121);
      const swept = await orchestrator.sweepExpired();
      expect(swept.retried).toHaveLength(1);
    }
    // Third consecutive loss: budget (MAX_AUTO_RETRIES = 2) exhausted.
    clock.advanceMinutes(121);
    const finalSweep = await orchestrator.sweepExpired();
    expect(finalSweep.lost).toHaveLength(1);
    expect(finalSweep.retried).toEqual([]);

    const task = await store.readTask(TASK);
    expect(task?.task.consecutiveLost).toBe(3);
    expect(task?.task.activeRunId).toBeUndefined();
    expect(await store.listRuns(TASK)).toHaveLength(3);
  });

  it('automatically retries a claimed pre-provider runner-failed run up to maxAutoRetries and keeps item state running until exhausted', async () => {
    const { clock, store, orchestrator } = fixture();
    const workTask = { workId: '01MB3CAKE8FJ0YMRWG4AQECKXQ' };
    const admitted = await orchestrator.request({
      taskId: workTask,
      requestId: 'regression-8026',
      pipeline: 'codex',
      priority: 'background',
      params: { mode: 'implement' },
      work: {
        origin: {
          principal: 'svc:job-scheduler',
          channel: 'cron',
          internal: 'regression',
        },
        spec: {
          title: 'Capture regression case for PR #8026',
          description: 'Verify regression coverage',
          pipeline: 'codex',
          priority: 'background',
          target: { repo: 'supersprinklesracing/sprinkles' },
        },
      },
    });
    if (isRefusal(admitted)) throw new Error(admitted.reason);
    const r1 = decidedRun(admitted);

    const claimAndFailBootstrap = async (runId: string, idx: number) => {
      await orchestrator.confirmDispatch(runId);
      await store.enqueueRun({ runId, now: clock.now() });
      const tokenHash = `hash-${idx}`;
      const claimed = await store.claimQueuedRun({
        pipelines: ['codex'],
        now: clock.now(),
        claimedBy: `runner-${idx}`,
        claimedBySubject: 'google:executor@example.iam.gserviceaccount.com',
        tokenHash,
      });
      expect(claimed?.runId).toBe(runId);
      await orchestrator.renew(runId, tokenHash);
      const outcome = await orchestrator.report(
        runId,
        {
          ok: false,
          summary: 'runner-failed',
          message:
            'Runner setup or finalization failed (exit 128). Inspect the retained runner diagnostics.',
        },
        tokenHash,
      );
      if (isRefusal(outcome)) throw new Error(outcome.reason);
      return outcome;
    };

    // r1 fails during git clone before providerProcessStartedAt: auto-retries as r2.
    const out1 = await claimAndFailBootstrap(r1.runId, 1);
    const r2 = out1.additionalRuns?.[0];
    if (r2 === undefined) throw new Error('expected r2 auto-retry');
    expect(r2).toMatchObject({
      runId: 'work:01MB3CAKE8FJ0YMRWG4AQECKXQ/r2',
      requestId: `retry:${r1.runId}`,
      requestSource: 'auto-retry',
      pipeline: 'codex',
      priority: 'background',
      params: { mode: 'implement' },
    });
    expect((await store.readTask(workTask))?.derived?.state).toBe('running');
    expect((await store.readTask(workTask))?.task.consecutiveLost).toBe(1);

    // r2 also fails before provider startup: auto-retries as r3.
    clock.advanceMinutes(1);
    const out2 = await claimAndFailBootstrap(r2.runId, 2);
    const r3 = out2.additionalRuns?.[0];
    if (r3 === undefined) throw new Error('expected r3 auto-retry');
    expect(r3.runId).toBe('work:01MB3CAKE8FJ0YMRWG4AQECKXQ/r3');
    expect((await store.readTask(workTask))?.derived?.state).toBe('running');
    expect((await store.readTask(workTask))?.task.consecutiveLost).toBe(2);

    // r3 exhausts MAX_AUTO_RETRIES (2): no r4 is minted and item settles failed.
    clock.advanceMinutes(1);
    const out3 = await claimAndFailBootstrap(r3.runId, 3);
    expect(out3.additionalRuns ?? []).toEqual([]);
    const finalTask = await store.readTask(workTask);
    expect(finalTask?.task.activeRunId).toBeUndefined();
    expect(finalTask?.task.consecutiveLost).toBe(3);
    expect(finalTask?.derived?.state).toBe('failed');
  });

  it('does not auto-retry runner-failed after providerProcessStartedAt, on session-restore failure, on missing review head, or when maxAttempts is 1', async () => {
    const cases: readonly {
      name: string;
      startProvider?: boolean;
      failRestore?: boolean;
      missingReviewHead?: boolean;
      maxAttempts?: string;
    }[] = [
      { name: 'post-provider', startProvider: true },
      { name: 'session-restore-failed', failRestore: true },
      { name: 'missing-review-head', missingReviewHead: true },
      { name: 'max-attempts-1', maxAttempts: '1' },
    ];

    for (const [index, c] of cases.entries()) {
      const { clock, store, orchestrator } = fixture();
      const taskId = c.missingReviewHead
        ? { repo: 'octo/example', issue: 90 + index }
        : { workId: `01MB3CAKE8FJ0YMRWG4AQECK0${index}` };
      const params: Record<string, string> = {
        mode: c.missingReviewHead ? 'review' : 'implement',
        ...(c.failRestore
          ? {
              resumeSessionId: 'sess_1',
              resumeTranscriptGcsUri: 'gs://bucket/1',
            }
          : {}),
        ...(c.missingReviewHead ? { reviewHead: 'a'.repeat(40) } : {}),
        ...(c.maxAttempts ? { maxAttempts: c.maxAttempts } : {}),
      };
      const admitted = await orchestrator.request({
        taskId,
        requestId: `case-${c.name}`,
        pipeline: 'claude',
        params,
        work: { title: c.name },
      });
      if (isRefusal(admitted)) throw new Error(admitted.reason);
      const r1 = decidedRun(admitted);
      await orchestrator.confirmDispatch(r1.runId);
      await store.enqueueRun({ runId: r1.runId, now: clock.now() });
      const tokenHash = `hash-${c.name}`;
      await store.claimQueuedRun({
        pipelines: ['claude'],
        now: clock.now(),
        claimedBy: 'runner-1',
        claimedBySubject: 'google:executor@example.iam.gserviceaccount.com',
        tokenHash,
      });
      await orchestrator.renew(
        r1.runId,
        tokenHash,
        c.startProvider === true ? true : undefined,
        undefined,
        c.failRestore === true ? 'failed' : undefined,
      );
      const reported = await orchestrator.report(
        r1.runId,
        {
          ok: false,
          summary: 'runner-failed',
          message: c.missingReviewHead
            ? `Could not fetch the review head ${'a'.repeat(40)} (force-pushed away?); LCARS recovers the current head's review.`
            : 'Runner setup or finalization failed (exit 1).',
        },
        tokenHash,
      );
      if (isRefusal(reported)) throw new Error(reported.reason);
      expect(reported.additionalRuns ?? []).toEqual([]);
      expect((await store.readTask(taskId))?.task.activeRunId).toBeUndefined();
    }
  });

  it('shares a maxAttempts=2 budget between pre-provider runner-failed and later worker loss', async () => {
    const { clock, store, orchestrator } = fixture();
    const taskId = { workId: '01MB3CAKE8FJ0YMRWG4AQECK99' };
    const admitted = await orchestrator.request({
      taskId,
      requestId: 'job-max-2',
      pipeline: 'goose',
      params: { mode: 'recipe', maxAttempts: '2' },
      work: { title: 'verify-deployment' },
    });
    if (isRefusal(admitted)) throw new Error(admitted.reason);
    const r1 = decidedRun(admitted);
    await orchestrator.confirmDispatch(r1.runId);
    await store.enqueueRun({ runId: r1.runId, now: clock.now() });
    await store.claimQueuedRun({
      pipelines: ['goose'],
      now: clock.now(),
      claimedBy: 'runner-1',
      claimedBySubject: 'google:executor@example.iam.gserviceaccount.com',
      tokenHash: 'hash-job-1',
    });
    await orchestrator.renew(r1.runId, 'hash-job-1');
    const first = await orchestrator.report(
      r1.runId,
      {
        ok: false,
        summary: 'runner-failed',
        message: 'Job credential delivery failed or was refused.',
      },
      'hash-job-1',
    );
    if (isRefusal(first)) throw new Error(first.reason);
    const r2 = first.additionalRuns?.[0];
    if (r2 === undefined)
      throw new Error('expected single maxAttempts=2 retry');
    expect(r2.runId).toBe('work:01MB3CAKE8FJ0YMRWG4AQECK99/r2');

    // The single retry spent the maxAttempts=2 budget, so a later worker loss is terminal.
    clock.advanceMinutes(121);
    const swept = await orchestrator.sweepExpired();
    expect(swept.lost.map((run) => run.runId)).toEqual([r2.runId]);
    expect(swept.retried).toEqual([]);
    expect((await store.readTask(taskId))?.derived?.state).toBe('failed');
  });

  it('resets the budget once a retried run finishes, so a later loss retries again', async () => {
    const { clock, orchestrator } = fixture();
    await started(orchestrator);
    clock.advanceMinutes(121);
    const swept = await orchestrator.sweepExpired();
    const retriedRunId = swept.retried[0]?.newRunId as string;

    await orchestrator.confirmDispatch(retriedRunId);
    const reportOutcome = await orchestrator.report(retriedRunId, {
      ok: true,
    });
    if (isRefusal(reportOutcome)) throw new Error('unexpected refusal');

    // A brand-new request, then loss, retries again -- proving the earlier
    // loss no longer counts against the budget.
    const fresh = await started(orchestrator, 'req-2');
    clock.advanceMinutes(121);
    const secondSweep = await orchestrator.sweepExpired();
    expect(secondSweep.retried).toHaveLength(1);
    expect(secondSweep.retried[0]?.lostRunId).toBe(fresh.run.runId);
  });

  it('serializes concurrent sweeps into one lost settlement and one retry', async () => {
    const { clock, store, orchestrator } = fixture();
    const { run } = await started(orchestrator, 'req-1');
    clock.advanceMinutes(121);
    const sweeps = await Promise.all([
      orchestrator.sweepExpired(),
      orchestrator.sweepExpired(),
    ]);
    expect(sweeps.flatMap((result) => result.lost).map((r) => r.runId)).toEqual(
      [run.runId],
    );
    expect(sweeps.flatMap((result) => result.retried)).toHaveLength(1);
    expect(await store.listRuns(TASK)).toHaveLength(2);
  });

  it('recovers an interrupted atomic expiry on the next sweep', async () => {
    const clock = new Clock(T0);
    const store = new InterruptingStore();
    const orchestrator = new Orchestrator(store, clock);
    const { run } = await started(orchestrator);
    clock.advanceMinutes(121);

    await expect(orchestrator.sweepExpired()).rejects.toThrow(
      'simulated process interruption',
    );
    expect((await store.readRun(run.runId))?.state).toBe('pending');
    expect(await store.listRuns(TASK)).toHaveLength(1);

    const recovered = await orchestrator.sweepExpired();
    expect(recovered.lost.map((item) => item.runId)).toEqual([run.runId]);
    expect(recovered.retried).toHaveLength(1);
    expect(await store.listRuns(TASK)).toHaveLength(2);
  });

  it('a lost run auto-retries', async () => {
    const { store, orchestrator, clock } = fixture();
    const requested = await orchestrator.request({
      taskId: WORK,
      requestId: 'req-1',
      pipeline: 'claude',
      work: TASK_WORK,
    });
    if (isRefusal(requested)) throw new Error('unexpected refusal');
    const runId = decidedRun(requested).runId;
    await orchestrator.confirmDispatch(runId);
    // Past LEASE_MS (2h) so sweepExpired treats it as lost.
    clock.advanceMinutes(121);
    const swept = await orchestrator.sweepExpired();
    expect(swept.retried).toHaveLength(1);
    expect(await store.readRun(swept.retried[0]!.newRunId)).toMatchObject({
      state: 'pending',
    });
  });
});

describe('executor-reported exit', () => {
  const CLAIMANT = {
    subject: 'executor@example.iam.gserviceaccount.com',
    runner: 'executor',
    claimFingerprint: 'a'.repeat(64),
  };

  async function claimed(f = fixture(), placementAware = false) {
    const { run } = await started(f.orchestrator);
    await f.store.enqueueRun({ runId: run.runId, now: T0 });
    await f.orchestrator.confirmDispatch(run.runId);
    const claim = await f.store.claimQueuedRun({
      pipelines: ['claude'],
      now: T0,
      claimedBy: CLAIMANT.runner,
      claimedBySubject: CLAIMANT.subject,
      ...(placementAware ? { placementAware: true } : {}),
      tokenHash: 'a'.repeat(64),
    });
    expect(claim?.runId).toBe(run.runId);
    return { ...f, run };
  }

  /** A claim document persisted before `claimedBySubject` was recorded: no
   * claim path writes one any more, so strip the subject from a stored run. */
  async function legacyClaimed() {
    const f = await claimed();
    const versioned = (await f.store.readTask(TASK))!;
    const run = (await f.store.readRun(f.run.runId))!;
    const { claimedBySubject: _subject, ...queue } = run.queue!;
    await f.store.apply({
      expectedRevision: versioned.revision,
      decision: { task: versioned.task, run: { ...run, queue }, outbox: [] },
    });
    return f;
  }

  it('settles a claimed live run lost immediately and mints its bounded retry', async () => {
    const { clock, store, orchestrator, run } = await claimed();
    clock.advanceMinutes(3); // far inside the two-hour lease

    const outcome = await orchestrator.executorExited(run.runId, CLAIMANT);

    if (isRefusal(outcome)) throw new Error(outcome.reason);
    const lost = decidedRun(outcome);
    expect(lost).toMatchObject({ runId: run.runId, state: 'lost' });
    // The executor observed the worker exit, so the claim is retired.
    expect(lost.queue?.state).toBe('retired');
    expect(lost.events.at(-1)).toMatchObject({ to: 'lost', by: 'executor' });
    const retry = outcome.additionalRuns?.[0];
    expect(retry).toMatchObject({
      requestId: `retry:${run.runId}`,
      pipeline: run.pipeline,
      state: 'pending',
    });
    expect(await store.readTask(TASK)).toMatchObject({
      task: { activeRunId: retry?.runId, consecutiveLost: 1 },
    });
    expect(outcome.outbox.map((entry) => entry.kind)).toEqual([
      'report-outcome',
      'dispatch-run',
    ]);
    // The later lease sweep has nothing left to settle for this run.
    clock.advanceMinutes(121);
    const swept = await orchestrator.sweepExpired();
    expect(swept.lost.map((r) => r.runId)).not.toContain(run.runId);
  });

  it('retires the claim of a run that already reported its outcome, once', async () => {
    const { store, orchestrator, run } = await claimed();
    await orchestrator.report(run.runId, { ok: true });

    const retired = await orchestrator.executorExited(run.runId, CLAIMANT);
    if (isRefusal(retired)) throw new Error(retired.reason);
    expect(decidedRun(retired)).toMatchObject({
      state: 'finished',
      queue: { state: 'retired' },
    });
    expect(retired.outbox).toEqual([]);
    expect(
      await orchestrator.executorExited(run.runId, CLAIMANT),
    ).toMatchObject({
      refused: true,
      reason: 'run-not-live',
    });
    expect(await store.readRun(run.runId)).toMatchObject({
      state: 'finished',
      queue: { state: 'retired' },
    });
    expect(await store.listRuns(TASK)).toHaveLength(1);
  });

  it('retires a settled claim without moving its settlement time or cooldown', async () => {
    const { clock, store, orchestrator, run } = await claimed();
    await orchestrator.report(run.runId, {
      ok: false,
      summary: 'provider-limit',
      message: "You've hit your limit · resets 3pm (UTC)",
    });
    const settled = await store.readRun(run.runId);
    const cooldowns = await store.readProviderCooldowns(['claude']);
    clock.advanceMinutes(90);

    const retired = await orchestrator.executorExited(run.runId, CLAIMANT);
    if (isRefusal(retired)) throw new Error(retired.reason);
    expect(await store.readRun(run.runId)).toEqual({
      ...settled,
      executorExitObservedAt: clock.now(),
      queue: { ...settled!.queue, state: 'retired' },
    });
    expect(await store.readProviderCooldowns(['claude'])).toEqual(cooldowns);
  });

  it('retires the claim of a run already lost by expiry', async () => {
    const { clock, store, orchestrator, run } = await claimed();
    clock.advanceMinutes(16); // past the first-heartbeat deadline
    await orchestrator.sweepExpired();
    expect(await store.readRun(run.runId)).toMatchObject({
      state: 'lost',
      queue: { state: 'claimed' },
    });

    const retired = await orchestrator.executorExited(run.runId, CLAIMANT);
    if (isRefusal(retired)) throw new Error(retired.reason);
    expect(retired.outbox).toEqual([]);
    expect(await store.readRun(run.runId)).toMatchObject({
      state: 'lost',
      queue: { state: 'retired' },
    });
  });

  it('refuses to retire a settled claim another principal reports', async () => {
    const { store, orchestrator, run } = await claimed();
    await orchestrator.report(run.runId, { ok: true });

    expect(
      await orchestrator.executorExited(run.runId, {
        ...CLAIMANT,
        subject: 'other@example.com',
      }),
    ).toMatchObject({ refused: true, reason: 'not-claimant' });
    expect((await store.readRun(run.runId))?.queue?.state).toBe('claimed');
  });

  it('is idempotent: a repeated report neither re-settles nor double-retries', async () => {
    const { store, orchestrator, run } = await claimed();
    await orchestrator.executorExited(run.runId, CLAIMANT);

    expect(
      await orchestrator.executorExited(run.runId, CLAIMANT),
    ).toMatchObject({
      refused: true,
      reason: 'run-not-live',
    });
    expect(await store.listRuns(TASK)).toHaveLength(2);
  });

  it.each([
    ['another principal', { ...CLAIMANT, subject: 'other@example.com' }],
    ['another runner name', { ...CLAIMANT, runner: 'other-runner' }],
  ])('refuses %s and leaves the healthy run running', async (_, claimant) => {
    const { store, orchestrator, run } = await claimed();

    expect(
      await orchestrator.executorExited(run.runId, claimant),
    ).toMatchObject({ refused: true, reason: 'not-claimant' });
    expect(await store.readRun(run.runId)).toMatchObject({
      state: 'running',
    });
    expect(await store.listRuns(TASK)).toHaveLength(1);
  });

  it('refuses a settled claim recorded without a principal to any reporter', async () => {
    // Claims written before claimedBySubject existed have no provable owner.
    // `not-claimant` is final for the executor, so the report stops without
    // a separate idempotent branch.
    const { orchestrator, run } = await legacyClaimed();
    await orchestrator.report(run.runId, { ok: true });

    expect(
      await orchestrator.executorExited(run.runId, CLAIMANT),
    ).toMatchObject({ refused: true, reason: 'not-claimant' });
  });

  it('answers a settled run only to its claimant', async () => {
    const { orchestrator, run } = await claimed();
    await orchestrator.report(run.runId, { ok: true });

    expect(
      await orchestrator.executorExited(run.runId, {
        ...CLAIMANT,
        subject: 'other@example.com',
      }),
    ).toMatchObject({ refused: true, reason: 'not-claimant' });
  });

  it('refuses a run the executor never claimed', async () => {
    const { store, orchestrator } = fixture();
    const { run } = await started(orchestrator);
    await store.enqueueRun({ runId: run.runId, now: T0 });
    await orchestrator.confirmDispatch(run.runId);

    expect(
      await orchestrator.executorExited(run.runId, CLAIMANT),
    ).toMatchObject({
      refused: true,
      reason: 'not-claimant',
    });
    expect(await store.readRun(run.runId)).toMatchObject({
      queue: { state: 'queued' },
    });
  });

  it('refuses an unknown run', async () => {
    const { orchestrator } = fixture();
    expect(
      await orchestrator.executorExited('no-such-run', CLAIMANT),
    ).toMatchObject({
      refused: true,
      reason: 'unknown-run',
    });
  });
});

describe('the outbox', () => {
  it('hands out pending entries once and settles them', async () => {
    const { clock, store, orchestrator } = fixture();
    const { run } = await started(orchestrator);
    await orchestrator.report(run.runId, { ok: true });
    const claimed = await claimOutbox(store, clock.now());
    expect(claimed.map((entry) => entry.kind).sort()).toEqual([
      'dispatch-run',
      'report-outcome',
    ]);
    for (const entry of claimed) {
      await store.settleOutbox({
        entryId: entry.entryId,
        claimId: entry.claimId,
        state: 'done',
        now: clock.now(),
      });
    }
    expect(await claimOutbox(store, clock.now())).toEqual([]);
  });
});

describe('native anchors', () => {
  it('creates the task with its work payload on first request', async () => {
    const { orchestrator, store } = fixture();
    const work = {
      origin: { principal: 'user:jlapenna' },
      spec: { title: 'x' },
    };
    const outcome = await orchestrator.request({
      taskId: WORK,
      requestId: WORK.workId,
      pipeline: 'claude',
      work,
    });
    expect(isRefusal(outcome)).toBe(false);
    const stored = await store.readTask(WORK);
    expect(stored?.task.work).toEqual(work);
    expect(stored?.task.activeRunId).toBe(`work:${WORK.workId}/r1`);
  });

  it('does not overwrite work on a later request for the same task', async () => {
    const { orchestrator, store } = fixture();
    await orchestrator.request({
      taskId: WORK,
      requestId: 'r1',
      pipeline: 'claude',
      work: { spec: { title: 'first' } },
    });
    const replay = await orchestrator.request({
      taskId: WORK,
      requestId: 'r1',
      pipeline: 'claude',
    });
    expect(replay).toMatchObject({
      refused: true,
      reason: 'duplicate-request',
    });
    await orchestrator.report(`work:${WORK.workId}/r1`, { ok: false });
    await orchestrator.request({
      taskId: WORK,
      requestId: 'r2',
      pipeline: 'claude',
      work: { spec: { title: 'second' } },
    });
    const stored = await store.readTask(WORK);
    expect(stored?.task.work).toEqual({ spec: { title: 'first' } });
    expect(stored?.task.activeRunId).toBe(`work:${WORK.workId}/r2`);
  });

  it('fences operator actions after a new round starts and settles', async () => {
    const { orchestrator } = fixture();
    const first = 'work:' + WORK.workId + '/r1';
    const next = 'work:' + WORK.workId + '/r2';
    const request = {
      taskId: WORK,
      pipeline: 'claude',
      requestId: 'start',
      work: {},
    };
    await orchestrator.request(request);
    const stale = { refused: true, reason: 'stale-lease' };
    expect(await orchestrator.close(WORK, first)).toMatchObject(stale);
    await orchestrator.report(first, { ok: false });
    const retry = { ...request, requestId: 'retry', expectedWorkRunId: first };
    expect(isRefusal(await orchestrator.request(retry))).toBe(false);
    await orchestrator.report(next, { ok: false });
    expect(
      await orchestrator.request({ ...retry, requestId: 'late' }),
    ).toMatchObject(stale);
    expect(await orchestrator.close(WORK, first)).toMatchObject(stale);
    expect(isRefusal(await orchestrator.close(WORK, next))).toBe(false);
  });

  it('refuses a request on a closed task', async () => {
    const { orchestrator } = fixture();
    await orchestrator.request({
      taskId: WORK,
      requestId: 'r1',
      pipeline: 'claude',
      work: {},
    });
    await orchestrator.report(`work:${WORK.workId}/r1`, { ok: false });
    const closed = await orchestrator.close(WORK);
    expect(isRefusal(closed)).toBe(false);
    const again = await orchestrator.request({
      taskId: WORK,
      requestId: 'r2',
      pipeline: 'claude',
    });
    expect(again).toMatchObject({ refused: true, reason: 'task-closed' });
  });
});

describe('GitHub anchors', () => {
  it('fences a parked answer against the current tracker projection', async () => {
    const { store, orchestrator } = fixture();
    const { run } = await started(orchestrator);
    await orchestrator.report(run.runId, { ok: true, summary: 'park' });
    const projection = {
      anchor: TASK,
      kind: 'issue' as const,
      state: 'open' as const,
      title: 'Choose a release window',
      body: '',
      url: 'https://github.com/octo/example/issues/7',
      labels: ['status:needs-human', 'agent-option:cross-repo'],
      assigneeLogins: [],
      sourceUpdatedAt: T0,
      observedAt: T0,
    };
    const publish = async (labels: string[]) => {
      const generation = await store.beginGithubAnchorProjectionRefresh(TASK);
      await store.applyGithubAnchorProjectionRefresh({
        anchor: TASK,
        generation,
        projection: { ...projection, labels },
      });
    };
    const answer = () =>
      orchestrator.request({
        taskId: TASK,
        requestId: 'clicked-decision',
        pipeline: 'claude',
        expectedParkedRunId: run.runId,
        params: { mode: 'reply', replyPrincipal: 'user:operator' },
        githubDecisionParams: (current) =>
          current.labels.includes('status:needs-human')
            ? {
                crossRepo: String(
                  current.labels.includes('agent-option:cross-repo'),
                ),
              }
            : undefined,
      });
    await publish([]);
    expect(await answer()).toMatchObject({
      refused: true,
      reason: 'stale-lease',
    });
    await publish(projection.labels);
    const admitted = await answer();
    if (isRefusal(admitted)) throw new Error(admitted.reason);
    expect(decidedRun(admitted).params).toMatchObject({ crossRepo: 'true' });
    expect(await store.listRuns(TASK)).toHaveLength(2);
  });

  // `requestRun` (decide.ts) stores `work` for any anchor, not only native
  // ones -- console-side derivation (sub-project 5) populates it for a
  // GitHub-anchored task the same way it always has for a native one.
  it('stores a work payload on first request, same as a native anchor', async () => {
    const { orchestrator, store } = fixture();
    const work = {
      origin: { principal: 'github:jlapenna', channel: 'github' },
      spec: {
        title: 'Fix the thing',
        description: 'Please fix it.',
        pipeline: 'claude',
        target: { repo: 'octo/example' },
      },
    };
    const outcome = await orchestrator.request({
      taskId: TASK,
      requestId: 'req-1',
      pipeline: 'claude',
      work,
    });
    expect(isRefusal(outcome)).toBe(false);
    const stored = await store.readTask(TASK);
    expect(stored?.task.work).toEqual(work);
  });
});

describe('updateWork', () => {
  it('replaces the payload only while no run is live', async () => {
    const { orchestrator, store } = fixture();
    await orchestrator.request({
      taskId: WORK,
      requestId: 'r1',
      pipeline: 'claude',
      work: { spec: { title: 'first' } },
    });
    expect(
      await orchestrator.updateWork(WORK, { spec: { title: 'second' } }),
    ).toMatchObject({ refused: true, reason: 'task-busy' });
    await orchestrator.report(`work:${WORK.workId}/r1`, { ok: false });
    const before = await store.readTask(WORK);
    const outcome = await orchestrator.updateWork(WORK, {
      spec: { title: 'second' },
    });
    expect(isRefusal(outcome)).toBe(false);
    expect(
      await orchestrator.updateWork(
        WORK,
        { spec: { title: 'stale' } },
        before!.revision,
      ),
    ).toMatchObject({ refused: true, reason: 'work-spec-mismatch' });
    expect((await store.readTask(WORK))?.task.work).toEqual({
      spec: { title: 'second' },
    });
  });

  it('refuses an unknown task', async () => {
    const { orchestrator } = fixture();
    expect(await orchestrator.updateWork(WORK, {})).toMatchObject({
      refused: true,
      reason: 'unknown-task',
    });
  });
});

describe('close', () => {
  it('refuses while a run is live', async () => {
    const { orchestrator } = fixture();
    await orchestrator.request({
      taskId: WORK,
      requestId: 'r1',
      pipeline: 'claude',
      work: {},
    });
    expect(await orchestrator.close(WORK)).toMatchObject({
      refused: true,
      reason: 'task-busy',
    });
  });

  it('sets closedAt once no run is live and is idempotent', async () => {
    const { orchestrator, store } = fixture();
    await orchestrator.request({
      taskId: WORK,
      requestId: 'r1',
      pipeline: 'claude',
      work: {},
    });
    await orchestrator.report(`work:${WORK.workId}/r1`, { ok: false });
    const first = await orchestrator.close(WORK);
    expect(isRefusal(first)).toBe(false);
    expect((await store.readTask(WORK))?.task.closedAt).toBe(T0);
    expect(await orchestrator.close(WORK)).toMatchObject({
      refused: true,
      reason: 'task-closed',
    });
  });

  it('refuses a task that was never created', async () => {
    const { orchestrator } = fixture();
    expect(await orchestrator.close(WORK)).toMatchObject({
      refused: true,
      reason: 'unknown-task',
    });
  });

  it('refuses a GitHub-anchored task: closedAt is native anchors only', async () => {
    const { orchestrator } = fixture();
    await started(orchestrator);
    expect(await orchestrator.close(TASK)).toMatchObject({
      refused: true,
      reason: 'not-native',
    });
  });
});

describe('concurrency', () => {
  it('exactly one of two racing requests wins the lock', async () => {
    const { orchestrator } = fixture();
    const [a, b] = await Promise.all([
      orchestrator.request({
        taskId: TASK,
        requestId: 'req-a',
        pipeline: 'claude',
        work: TASK_WORK,
      }),
      orchestrator.request({
        taskId: TASK,
        requestId: 'req-b',
        pipeline: 'claude',
        work: TASK_WORK,
      }),
    ]);
    const refusals = [a, b].filter(isRefusal);
    const wins = [a, b].filter((o) => !isRefusal(o));
    expect(wins).toHaveLength(1);
    expect(refusals).toHaveLength(1);
    expect(refusals[0]).toMatchObject({ reason: 'task-busy' });
  });
});

describe('queued provider replacement', () => {
  async function queued() {
    const f = fixture();
    const { run } = await started(f.orchestrator);
    await f.store.enqueueRun({ runId: run.runId, now: T0 });
    await f.orchestrator.confirmDispatch(run.runId);
    return { ...f, run };
  }

  it('settles the old run and admits one replacement without changing Work', async () => {
    const { store, orchestrator, run } = await queued();
    const input = {
      taskId: TASK,
      requestId: 'switch-1',
      pipeline: 'opencode',
      replaceQueuedRunId: run.runId,
    };
    const result = await orchestrator.request(input);
    if (isRefusal(result)) throw new Error(result.reason);
    const replacement = decidedRun(result);
    expect(replacement).toMatchObject({
      pipeline: 'opencode',
      state: 'pending',
    });
    expect(await store.readRun(run.runId)).toMatchObject({ state: 'canceled' });
    expect(await store.readTask(TASK)).toMatchObject({
      task: { activeRunId: replacement.runId, runCount: 2, work: TASK_WORK },
    });
    expect(result.outbox.map((entry) => entry.kind)).toEqual([
      'report-outcome',
      'dispatch-run',
    ]);
    expect(await orchestrator.request(input)).toMatchObject({
      refused: true,
      reason: 'duplicate-request',
      existingRun: { runId: replacement.runId },
    });
    expect(await store.listRuns(TASK)).toHaveLength(2);
  });

  it('refuses replacement after an executor claims the same run', async () => {
    const { store, orchestrator, run } = await queued();
    const [claimed, replacement] = await Promise.all([
      store.claimQueuedRun({
        pipelines: ['claude'],
        now: T0,
        claimedBy: 'executor',
        claimedBySubject: 'executor@example.com',
        tokenHash: 'a'.repeat(64),
      }),
      orchestrator.request({
        taskId: TASK,
        requestId: 'switch-1',
        pipeline: 'opencode',
        replaceQueuedRunId: run.runId,
      }),
    ]);
    expect(claimed?.runId).toBe(run.runId);
    expect(replacement).toMatchObject({
      refused: true,
      reason: 'run-already-claimed',
    });
    expect(await store.listRuns(TASK)).toHaveLength(1);
    expect(await store.readRun(run.runId)).toMatchObject({
      state: 'running',
      queue: { state: 'claimed' },
    });
  });

  it('fences a stale replacement request from a newer queued generation', async () => {
    const { store, orchestrator, run } = await queued();
    await orchestrator.cancel(run.runId);
    const next = await started(orchestrator, 'newer');
    await store.enqueueRun({ runId: next.run.runId, now: T0 });
    await orchestrator.confirmDispatch(next.run.runId);
    expect(
      await orchestrator.request({
        taskId: TASK,
        requestId: 'stale-switch',
        pipeline: 'opencode',
        replaceQueuedRunId: run.runId,
      }),
    ).toMatchObject({ refused: true, reason: 'stale-lease' });
    expect(await store.readActiveRun(TASK)).toMatchObject({
      runId: next.run.runId,
    });
    expect(await store.listRuns(TASK)).toHaveLength(2);
  });

  it('keeps same-provider queued work protected', async () => {
    const { store, orchestrator, run } = await queued();
    expect(
      await orchestrator.request({
        taskId: TASK,
        requestId: 'same-provider',
        pipeline: 'claude',
        replaceQueuedRunId: run.runId,
      }),
    ).toMatchObject({ refused: true, reason: 'task-busy' });
    expect(await store.listRuns(TASK)).toHaveLength(1);
  });
});

describe('guarded pre-claim cancellation', () => {
  it('cancels a queued run at or before the lifecycle cutoff', async () => {
    const { store, orchestrator } = fixture();
    const { run } = await started(orchestrator);
    await store.enqueueRun({ runId: run.runId, now: T0 });
    await orchestrator.confirmDispatch(run.runId);

    const outcome = await orchestrator.cancelUnclaimedBefore({
      runId: run.runId,
      notAfter: T0,
      note: 'anchor closed',
    });
    expect(outcome).not.toHaveProperty('refused');
    expect(await store.readRun(run.runId)).toMatchObject({
      state: 'canceled',
      queue: { state: 'retired' },
    });
  });

  it('fences a stale cutoff from a newer run', async () => {
    const { clock, store, orchestrator } = fixture();
    clock.advanceMinutes(1);
    const { run } = await started(orchestrator);
    await store.enqueueRun({ runId: run.runId, now: clock.now() });
    await orchestrator.confirmDispatch(run.runId);

    await expect(
      orchestrator.cancelUnclaimedBefore({
        runId: run.runId,
        notAfter: T0,
      }),
    ).resolves.toMatchObject({
      refused: true,
      reason: 'run-newer-than-cutoff',
    });
    expect(await store.readRun(run.runId)).toMatchObject({ state: 'running' });
  });

  it('cannot overwrite a queue claim that wins the transaction race', async () => {
    const { store, orchestrator } = fixture();
    const { run } = await started(orchestrator);
    await store.enqueueRun({ runId: run.runId, now: T0 });
    await orchestrator.confirmDispatch(run.runId);

    const [claimed, canceled] = await Promise.all([
      store.claimQueuedRun({
        pipelines: ['claude'],
        now: T0,
        claimedBy: 'executor-that-won',
        claimedBySubject: 'executor@example.com',
        tokenHash: 'a'.repeat(64),
      }),
      orchestrator.cancelUnclaimedBefore({
        runId: run.runId,
        notAfter: T0,
      }),
    ]);
    expect(claimed?.runId).toBe(run.runId);
    expect(canceled).toMatchObject({
      refused: true,
      reason: 'run-already-claimed',
    });
    expect(await store.readRun(run.runId)).toMatchObject({
      state: 'running',
      queue: { state: 'claimed', claimedBy: 'executor-that-won' },
    });
  });
});

describe('operator cancel of an unclaimed anchored attempt (#3710)', () => {
  it('cancels the active queued attempt and leaves the anchor open for a fresh run', async () => {
    const { store, orchestrator } = fixture();
    const { run } = await started(orchestrator);
    await store.enqueueRun({ runId: run.runId, now: T0 });
    await orchestrator.confirmDispatch(run.runId);

    const outcome = await orchestrator.cancelUnclaimedAttempt({
      taskId: TASK,
      runId: run.runId,
      note: 'stranded on an exhausted provider',
      intervention: { kind: 'work-api-cancel', principal: 'operator' },
    });
    expect(outcome).not.toHaveProperty('refused');
    const canceled = await store.readRun(run.runId);
    expect(canceled).toMatchObject({
      state: 'canceled',
      queue: { state: 'retired' },
    });
    expect(canceled?.events.at(-1)).toMatchObject({
      to: 'canceled',
      by: 'operator',
      note: 'stranded on an exhausted provider',
      intervention: { kind: 'work-api-cancel', principal: 'operator' },
    });
    const task = await store.readTask(TASK);
    expect(task?.task.activeRunId).toBeUndefined();
    expect(task?.task).not.toHaveProperty('closedAt');

    const next = await orchestrator.request({
      taskId: TASK,
      requestId: 'after-cancel',
      pipeline: 'opencode',
      work: TASK_WORK,
    });
    expect(next).not.toHaveProperty('refused');
  });

  it('refuses a run an executor has claimed', async () => {
    const { store, orchestrator } = fixture();
    const { run } = await started(orchestrator);
    await store.enqueueRun({ runId: run.runId, now: T0 });
    await orchestrator.confirmDispatch(run.runId);
    await store.claimQueuedRun({
      pipelines: ['claude'],
      now: T0,
      claimedBy: 'executor',
      claimedBySubject: 'executor@example.com',
      tokenHash: 'a'.repeat(64),
    });

    await expect(
      orchestrator.cancelUnclaimedAttempt({ taskId: TASK, runId: run.runId }),
    ).resolves.toMatchObject({ refused: true, reason: 'run-already-claimed' });
    expect(await store.readRun(run.runId)).toMatchObject({
      state: 'running',
      queue: { state: 'claimed' },
    });
  });

  it("refuses when the caller's authority does not cover the run", async () => {
    const { store, orchestrator } = fixture();
    const { run } = await started(orchestrator);
    await expect(
      orchestrator.cancelUnclaimedAttempt({
        taskId: TASK,
        runId: run.runId,
        mayCancel: (candidate) => candidate.pipeline === 'codex',
      }),
    ).resolves.toMatchObject({ refused: true, reason: 'pipeline-forbidden' });
    expect(await store.readRun(run.runId)).toMatchObject({ state: 'pending' });
  });

  it('refuses a run of another anchor and a settled attempt', async () => {
    const { store, orchestrator } = fixture();
    const { run } = await started(orchestrator);

    await expect(
      orchestrator.cancelUnclaimedAttempt({
        taskId: { repo: 'octo/example', issue: 8 },
        runId: run.runId,
      }),
    ).resolves.toMatchObject({ refused: true, reason: 'unknown-run' });

    await orchestrator.report(run.runId, { ok: true });
    await expect(
      orchestrator.cancelUnclaimedAttempt({ taskId: TASK, runId: run.runId }),
    ).resolves.toMatchObject({ refused: true });
    expect(await store.readRun(run.runId)).toMatchObject({
      state: 'finished',
    });
  });
});

describe('capacity-wait lease recovery', () => {
  it('rechecks queue state after an expired snapshot and still permits cancellation', async () => {
    const { clock, store, orchestrator } = fixture();
    const { run } = await started(orchestrator);
    clock.advanceMinutes(181);
    const listExpired = store.listExpiredRuns.bind(store);
    vi.spyOn(store, 'listExpiredRuns').mockImplementationOnce(async (now) => {
      const snapshot = await listExpired(now);
      await store.enqueueRun({ runId: run.runId, now });
      return snapshot;
    });
    expect(await orchestrator.sweepExpired()).toEqual({
      lost: [],
      retried: [],
    });
    expect(await store.readTask(TASK)).toMatchObject({
      task: { activeRunId: run.runId, consecutiveLost: 0 },
    });
    expect(
      await orchestrator.cancel(run.runId, 'cancel queued work'),
    ).not.toHaveProperty('refused');
    expect(await store.readRun(run.runId)).toMatchObject({ state: 'canceled' });
  });
});

describe('startup deadline sweep race', () => {
  it('rechecks a valid first heartbeat committed after the expiry query snapshot', async () => {
    const { clock, store, orchestrator } = fixture();
    const { run } = await started(orchestrator);
    await store.enqueueRun({ runId: run.runId, now: T0 });
    await orchestrator.confirmDispatch(run.runId);
    await store.claimQueuedRun({
      pipelines: ['claude'],
      now: T0,
      claimedBy: 'executor',
      claimedBySubject: 'executor@example.com',
      tokenHash: 'a'.repeat(64),
    });
    clock.advanceMinutes(15);
    const listExpired = store.listExpiredRuns.bind(store);
    vi.spyOn(store, 'listExpiredRuns').mockImplementationOnce(async (now) => {
      const snapshot = await listExpired(now);
      // A heartbeat request admitted just before the cutoff commits while
      // maintenance is reading its candidates. The transaction must use
      // the updated run rather than the expired snapshot.
      clock.set('2026-08-15T12:14:59.999Z');
      await orchestrator.renew(run.runId);
      clock.set(now);
      return snapshot;
    });
    expect(await orchestrator.sweepExpired()).toEqual({
      lost: [],
      retried: [],
    });
    expect(await store.readTask(TASK)).toMatchObject({
      task: { activeRunId: run.runId, consecutiveLost: 0 },
    });
  });
  it('does not settle a Pending claim from an expiry snapshot taken before a timely placement observation', async () => {
    const { store, orchestrator, clock } = fixture();
    const { run } = await started(orchestrator);
    await store.enqueueRun({ runId: run.runId, now: T0 });
    await orchestrator.confirmDispatch(run.runId);
    await store.claimQueuedRun({
      pipelines: ['claude'],
      now: T0,
      claimedBy: 'executor',
      claimedBySubject: 'executor@example.com',
      tokenHash: 'a'.repeat(64),
      placementAware: true,
    });
    clock.advanceMinutes(15);
    const listExpired = store.listExpiredRuns.bind(store);
    vi.spyOn(store, 'listExpiredRuns').mockImplementationOnce(async (now) => {
      const snapshot = await listExpired(now);
      expect(snapshot.map((run) => run.runId)).toContain(run.runId);
      clock.set('2026-08-15T12:14:59.000Z');
      expect(
        isRefusal(
          await orchestrator.observeStartupPlacement(
            run.runId,
            {
              runner: 'executor',
              subject: 'executor@example.com',
              claimFingerprint: 'a'.repeat(64),
            },
            { jobUid: 'original-job', observedAt: clock.now(), placed: false },
          ),
        ),
      ).toBe(false);
      clock.set(now);
      return snapshot;
    });
    expect(await orchestrator.sweepExpired()).toEqual({
      lost: [],
      retried: [],
    });
    expect(await store.readTask(TASK)).toMatchObject({
      task: { activeRunId: run.runId, consecutiveLost: 0, runCount: 1 },
    });
  });
});

describe('markReviewSuperseded', () => {
  const REVIEWED = 'a'.repeat(40);
  async function claimedReview(f = fixture()) {
    const { run } = await started(f.orchestrator, 'review', {
      mode: 'review',
      reviewHead: REVIEWED,
    });
    await f.store.enqueueRun({ runId: run.runId, now: T0 });
    await f.orchestrator.confirmDispatch(run.runId);
    await f.store.claimQueuedRun({
      pipelines: ['claude'],
      now: T0,
      claimedBy: 'executor',
      claimedBySubject: 'executor@example.iam.gserviceaccount.com',
      tokenHash: 'c'.repeat(64),
    });
    return { ...f, run };
  }

  it('records the first head the Console refused for the claimant only', async () => {
    const f = await claimedReview();
    expect(
      await f.orchestrator.markReviewSuperseded(
        f.run.runId,
        'd'.repeat(64),
        'b'.repeat(40),
      ),
    ).toEqual({ refused: true, reason: 'not-claimant' });
    await f.orchestrator.markReviewSuperseded(
      f.run.runId,
      'c'.repeat(64),
      'b'.repeat(40),
    );
    f.clock.advanceMinutes(1);
    await f.orchestrator.markReviewSuperseded(
      f.run.runId,
      'c'.repeat(64),
      'e'.repeat(40),
    );
    expect((await f.store.readRun(f.run.runId))?.reviewSuperseded).toEqual({
      head: 'b'.repeat(40),
      observedAt: T0,
    });
  });

  it('ignores the reviewed head itself', async () => {
    const f = await claimedReview();
    await f.orchestrator.markReviewSuperseded(
      f.run.runId,
      'c'.repeat(64),
      REVIEWED,
    );
    expect(
      (await f.store.readRun(f.run.runId))?.reviewSuperseded,
    ).toBeUndefined();
  });
});

class BudgetedMemoryStore extends MemoryStore {
  window: ReviewBudgetWindow | undefined;

  override async transactRun(input: Parameters<MemoryStore['transactRun']>[0]) {
    return super.transactRun({
      ...input,
      decide: (state) => {
        const window = this.window;
        return input.decide(
          state.queueEligibility === undefined ||
            window === undefined ||
            state.run?.params?.['mode'] !== 'review'
            ? state
            : {
                ...state,
                queueEligibility: {
                  ...state.queueEligibility,
                  reviewBudgetExhausted: window.exhausted,
                  reviewBudgetWindow: window,
                },
              },
        );
      },
    });
  }

  async readReviewBudget(_now: string) {
    const window = this.window;
    return window === undefined
      ? undefined
      : { limit: 20, remaining: window.exhausted ? 0 : 20, window };
  }
}

describe('stalled review reroute under the hourly review budget', () => {
  const pipelines = ['claude', 'codex', 'opencode'];
  async function admitTenCodexReviews() {
    const clock = new Clock(T0);
    const store = new BudgetedMemoryStore();
    const orchestrator = new Orchestrator(store, clock, {
      pipelines,
      allowedPipelines: () => pipelines,
    });
    for (let issue = 1; issue <= 10; issue++) {
      const outcome = await orchestrator.request({
        taskId: { repo: 'octo/example', issue },
        requestId: `review-${issue}`,
        pipeline: 'codex',
        params: { mode: 'review' },
        providerFallback: {
          principal: 'user:operator',
          allowedPipelines: ['claude', 'opencode'],
        },
        work: TASK_WORK,
      });
      if (isRefusal(outcome)) throw new Error(outcome.reason);
      await store.enqueueRun({
        runId: decidedRun(outcome).runId,
        now: clock.now(),
      });
      clock.advanceMinutes(1);
    }
    const queuedIds = async () =>
      (await store.listQueuedRuns()).map((run) => run.runId).sort();
    return { clock, store, orchestrator, queuedIds };
  }

  it('replays the refill burst: reviews that aged on a spent budget keep their runs', async () => {
    const f = await admitTenCodexReviews();
    const admitted = await f.queuedIds();
    expect(admitted).toHaveLength(10);
    // Codex claimed in this window and spent the allowance at minute 10.
    f.clock.set('2026-08-15T12:45:00.000Z');
    f.store.window = {
      startedAt: T0,
      claimedPipelines: ['codex'],
      exhausted: true,
    };
    expect(await f.orchestrator.rerouteQueued()).toEqual([]);
    // Minute 03 of the next window: the allowance refilled, nothing claimed yet.
    f.clock.set('2026-08-15T13:03:00.000Z');
    f.store.window = {
      startedAt: '2026-08-15T13:00:00.000Z',
      claimedPipelines: [],
      exhausted: false,
    };
    expect(await f.orchestrator.rerouteQueued()).toEqual([]);
    expect(await f.queuedIds()).toEqual(admitted);
  });

  it('holds every review while the hourly allowance cannot be read', async () => {
    const f = await admitTenCodexReviews();
    const admitted = await f.queuedIds();
    f.clock.set('2026-08-15T13:31:00.000Z');
    // A malformed, future-hour or newer-schema hourly document: claims fail
    // closed, so nothing has claimed, and nothing may be rerouted either.
    f.store.window = reviewBudgetWindowAt({
      budget: { hour: 'x', rounds: 0 },
      claims: undefined,
      now: '2026-08-15T13:31:00.000Z',
      limit: 20,
    });
    expect(f.store.window?.unreadable).toBe(true);
    expect(await f.orchestrator.rerouteQueued()).toEqual([]);
    expect(await f.queuedIds()).toEqual(admitted);
  });

  it('still rescues a provider that has claimed nothing in a spent window', async () => {
    const f = await admitTenCodexReviews();
    f.clock.set('2026-08-15T13:31:00.000Z');
    f.store.window = {
      startedAt: '2026-08-15T13:00:00.000Z',
      claimedPipelines: ['claude'],
      exhausted: true,
    };
    const moved = await f.orchestrator.rerouteQueued();
    expect(moved).toHaveLength(10);
    for (let issue = 1; issue <= 10; issue++)
      expect(
        await f.store.readActiveRun({ repo: 'octo/example', issue }),
      ).toMatchObject({
        pipeline: 'claude',
        providerFallback: { trigger: { reason: 'queue-stall' } },
      });
  });
});
