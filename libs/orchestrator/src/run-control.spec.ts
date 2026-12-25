import { describe, expect, it } from 'vitest';

import { decidedRun, isRefusal } from './decide';
import { MemoryStore } from './memory-store';
import type { TaskId, WorkAnchor } from './model';
import { MAX_ACCEPTED_STEERS, runSchema, taskSchema } from './model';
import { Orchestrator } from './orchestrator';
import { runControl } from './run-control';

const WORK: WorkAnchor = { workId: '01J5Z3K9QX8F0N2B4V6C8D1E3G' };
const T0 = '2026-11-25T12:00:00.000Z';
const TOKEN = 'a'.repeat(64);

async function working(
  options: {
    drive?: 'driver' | 'cli';
    params?: Record<string, string>;
    taskId?: TaskId;
  } = {},
) {
  let now = T0;
  const store = new MemoryStore();
  const orchestrator = new Orchestrator(
    store,
    { now: () => now },
    {
      pipelines: ['claude', 'codex'],
      allowedPipelines: () => ['claude', 'codex'],
    },
  );
  const taskId = options.taskId ?? WORK;
  const requested = await orchestrator.request({
    taskId,
    requestId: 'req-1',
    pipeline: 'claude',
    work: { spec: { title: 'run control test work' } },
    params: options.params ?? { mode: 'implement' },
    providerFallback: {
      principal: 'user:operator',
      allowedPipelines: ['claude', 'codex'],
    },
  });
  if (isRefusal(requested)) throw new Error(requested.reason);
  const { runId } = decidedRun(requested);
  await store.enqueueRun({ runId, now });
  await orchestrator.confirmDispatch(runId);
  await store.claimQueuedRun({
    pipelines: ['claude'],
    now,
    claimedBy: 'runner-1',
    claimedBySubject: 'google:executor',
    tokenHash: TOKEN,
  });
  await orchestrator.renew(
    runId,
    TOKEN,
    true,
    undefined,
    undefined,
    options.drive ?? 'driver',
  );
  const event = (id: string) =>
    orchestrator.queueEventResume(WORK, {
      deliveryId: id,
      notice: `notice ${id}`,
    });
  const control = async (token = TOKEN) =>
    runControl(
      (await store.readTask(taskId))?.task,
      (await store.readRun(runId))!,
      token,
    );
  const pending = async () =>
    (await store.readTask(taskId))?.task.eventResumes?.pending.map(
      (item) => item.deliveryId,
    );
  return {
    store,
    orchestrator,
    runId,
    event,
    control,
    pending,
    advance: (ms: number) => {
      now = new Date(Date.parse(now) + ms).toISOString();
    },
  };
}

describe('run control', () => {
  it('offers waiting events until the harness accepts them', async () => {
    const f = await working();
    await f.event('e1');
    await f.event('e2');
    expect(await f.control()).toEqual({
      steers: [
        { id: 'e1', kind: 'event', text: 'notice e1' },
        { id: 'e2', kind: 'event', text: 'notice e2' },
      ],
    });

    await f.orchestrator.acceptSteers(f.runId, TOKEN, ['e1', 'unknown']);
    await f.orchestrator.acceptSteers(f.runId, TOKEN, ['e1']);

    expect(await f.control()).toEqual({
      steers: [{ id: 'e2', kind: 'event', text: 'notice e2' }],
    });
    expect((await f.store.readRun(f.runId))?.acceptedSteers).toMatchObject([
      { kind: 'event', event: { deliveryId: 'e1' }, acceptedAt: T0 },
    ]);
    // The router may deliver it again; the harness already has it.
    expect(await f.event('e1')).toMatchObject({ reason: 'duplicate-request' });
  });

  it('starts another run after settlement only for events not accepted', async () => {
    const f = await working();
    await f.event('e1');
    await f.orchestrator.acceptSteers(f.runId, TOKEN, ['e1']);
    const settled = await f.orchestrator.report(f.runId, {
      ok: true,
      summary: 'park',
    });
    if (isRefusal(settled)) throw new Error(settled.reason);
    expect(settled.outbox.map((entry) => entry.kind)).not.toContain(
      'event-resume',
    );
  });

  it('returns accepted events to the task when the run is lost', async () => {
    const f = await working();
    await f.event('e1');
    await f.event('e2');
    await f.orchestrator.acceptSteers(f.runId, TOKEN, ['e2']);
    expect(await f.pending()).toEqual(['e1']);

    f.advance(24 * 60 * 60_000);
    await f.orchestrator.sweepExpired();

    expect((await f.store.readRun(f.runId))?.state).toBe('lost');
    expect(await f.pending()).toEqual(['e1', 'e2']);
    // The Firestore store reads both documents through these strict schemas.
    runSchema.parse(await f.store.readRun(f.runId));
    taskSchema.parse((await f.store.readTask(WORK))?.task);
  });

  it('returns accepted events when another provider starts over', async () => {
    const f = await working();
    await f.event('e1');
    await f.orchestrator.acceptSteers(f.runId, TOKEN, ['e1']);
    const settled = await f.orchestrator.report(f.runId, {
      ok: false,
      summary: 'provider-limit',
    });
    if (isRefusal(settled)) throw new Error(settled.reason);
    expect(settled.additionalRuns?.[0]?.pipeline).toBe('codex');
    expect(await f.pending()).toEqual(['e1']);
  });

  it.each([
    ['a run on the CLI', { drive: 'cli' as const }],
    ['a review', { params: { mode: 'review' } }],
    [
      'a repository job',
      { params: { mode: 'implement', jobOccurrence: 'job/1' } },
    ],
  ])('offers nothing to %s', async (_name, options) => {
    const f = await working(options);
    await f.event('e1');
    expect(await f.control()).toEqual({ steers: [] });
    await f.orchestrator.acceptSteers(f.runId, TOKEN, ['e1']);
    expect(await f.pending()).toEqual(['e1']);
  });

  it('stops offering at the per-run limit', async () => {
    const f = await working();
    for (let i = 0; i < MAX_ACCEPTED_STEERS; i++) {
      await f.event(`e${i}`);
      await f.orchestrator.acceptSteers(f.runId, TOKEN, [`e${i}`]);
    }
    await f.event('one-more');
    expect(await f.control()).toEqual({ steers: [] });
    expect(await f.pending()).toEqual(['one-more']);
  });

  it('interrupts a run that was canceled, settled or lost its claim', async () => {
    const canceled = await working();
    await canceled.orchestrator.cancel(canceled.runId);
    expect(await canceled.control()).toEqual({ interrupt: 'canceled' });

    const settled = await working();
    await settled.orchestrator.report(settled.runId, {
      ok: true,
      summary: 'park',
    });
    expect(await settled.control()).toEqual({ interrupt: 'settled' });

    const reclaimed = await working();
    expect(await reclaimed.control('b'.repeat(64))).toEqual({
      interrupt: 'superseded',
    });
    expect(
      await reclaimed.orchestrator.acceptSteers(
        reclaimed.runId,
        'b'.repeat(64),
        ['e1'],
      ),
    ).toMatchObject({ reason: 'not-claimant' });
  });
});
