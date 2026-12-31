import { describe, expect, it } from 'vitest';

import {
  decidedRun,
  eventResumeRequestId,
  isRefusal,
  observeAutomaticReviewHead,
} from './decide';
import { MemoryStore } from './memory-store';
import type { TaskId, WorkAnchor } from './model';
import {
  MAX_ACCEPTED_STEERS,
  MAX_WAITING_MESSAGES,
  runSchema,
  STEER_REPLY_MAX_BYTES,
  taskSchema,
} from './model';
import { Orchestrator } from './orchestrator';
import { runControl, takesReply } from './run-control';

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
  const reply = (id: string, text = `text ${id}`, pipeline = 'claude') =>
    orchestrator.queueReply(taskId, {
      requestId: id,
      pipeline,
      params: {
        mode: 'reply',
        reply: text,
        replyChannel: 'github',
        replyPrincipal: 'github:someone',
      },
    });
  const waiting = async () =>
    (await store.readTask(taskId))?.task.waitingReplies?.map(
      (item) => item.requestId,
    );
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
  const canReply = async () =>
    takesReply(
      (await store.readTask(taskId))!.task,
      (await store.readRun(runId))!,
    );
  return {
    store,
    orchestrator,
    takesReply: canReply,
    runId,
    event,
    reply,
    waiting,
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

  it('takes a reply only while the run would be offered it', async () => {
    const full = await working();
    for (let i = 0; i < MAX_WAITING_MESSAGES; i++) {
      expect(await full.takesReply()).toBe(true);
      await full.reply(`r${i}`);
    }
    expect(await full.takesReply()).toBe(false);

    const spent = await working();
    await spent.reply('r0');
    await spent.orchestrator.acceptSteers(spent.runId, TOKEN, ['r0']);
    // One accepted, so one fewer may wait for this run.
    for (let i = 1; i < MAX_ACCEPTED_STEERS; i++) {
      expect(await spent.takesReply()).toBe(true);
      await spent.reply(`r${i}`);
    }
    expect(await spent.takesReply()).toBe(false);
    // It is still kept, for the run that follows.
    expect(isRefusal(await spent.reply('next-run'))).toBe(false);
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

describe('automatic newer-head observation', () => {
  const params = {
    mode: 'review',
    reviewHead: 'a'.repeat(40),
    reviewIntent: 'automatic-current-head',
  };
  const anchor = { repo: 'o/r', issue: 1 };
  it('interrupts immediately without releasing the live claim or refusing its heartbeat', async () => {
    const f = await working({ taskId: anchor, params });
    f.advance(60_000);
    await f.orchestrator.observeAutomaticReviewHead(
      f.runId,
      'b'.repeat(40),
      T0,
    );
    expect(await f.control()).toEqual({ interrupt: 'superseded' });
    expect((await f.store.readTask(anchor))?.task.activeRunId).toBe(f.runId);
    expect(isRefusal(await f.orchestrator.renew(f.runId, TOKEN))).toBe(false);
    await f.orchestrator.observeAutomaticReviewHead(
      f.runId,
      'c'.repeat(40),
      T0,
    );
    expect((await f.store.readRun(f.runId))?.reviewSuperseded?.head).toBe(
      'b'.repeat(40),
    );
  });

  it('preserves explicit/manual, unknown, native, queued, stale and invalid observations', async () => {
    const f = await working({ taskId: anchor, params });
    f.advance(60_000);
    const run = (await f.store.readRun(f.runId))!;
    const task = (await f.store.readTask(anchor))!.task;
    const base = {
      now: new Date(Date.parse(T0) + 60_000).toISOString(),
      task,
      run,
      head: 'b'.repeat(40),
      eventAt: T0,
    };
    const cases = [
      {
        ...base,
        run: {
          ...run,
          operatorReviewRequest: {
            actor: 'jlapenna',
            label: 'review',
            deliveryId: 'manual',
            head: params.reviewHead,
          },
        },
      },
      {
        ...base,
        run: { ...run, params: { ...params, reviewIntent: 'historical' } },
      },
      {
        ...base,
        run: {
          ...run,
          params: { mode: 'review', reviewHead: params.reviewHead },
        },
      },
      { ...base, run: { ...run, task: WORK } },
      { ...base, run: { ...run, params: { ...params, mode: 'implement' } } },
      {
        ...base,
        run: { ...run, queue: { ...run.queue!, state: 'queued' as const } },
      },
      { ...base, run: { ...run, params: { ...params, reviewHead: 'short' } } },
      { ...base, eventAt: 'invalid' },
      { ...base, eventAt: new Date(Date.parse(T0) - 1).toISOString() },
      { ...base, eventAt: new Date(Date.parse(base.now) + 1).toISOString() },
      { ...base, head: params.reviewHead },
      { ...base, head: 'short' },
    ];
    for (const input of cases) {
      const result = observeAutomaticReviewHead(input);
      expect(
        isRefusal(result) ? result : result.run?.reviewSuperseded,
      ).toBeUndefined();
    }
    expect(
      observeAutomaticReviewHead({
        ...base,
        task: { ...task, activeRunId: 'other' },
      }),
    ).toMatchObject({ refused: true, reason: 'stale-lease' });
    expect(
      observeAutomaticReviewHead({ ...base, run: { ...run, state: 'lost' } }),
    ).toMatchObject({ refused: true, reason: 'run-not-live' });
  });

  it.each(['executor', 'expiry'] as const)(
    'does not retry an obsolete head after %s loss',
    async (by) => {
      const f = await working({ taskId: anchor, params });
      await f.orchestrator.observeAutomaticReviewHead(
        f.runId,
        'b'.repeat(40),
        T0,
      );
      if (by === 'executor') {
        await f.orchestrator.executorExited(f.runId, {
          runner: 'runner-1',
          subject: 'google:executor',
          claimFingerprint: TOKEN,
        });
      } else {
        f.advance(3 * 60 * 60_000);
        await f.orchestrator.sweepExpired();
      }
      expect((await f.store.readRun(f.runId))?.state).toBe('lost');
      expect(
        (await f.store.readTask(anchor))?.task.activeRunId,
      ).toBeUndefined();
      expect(await f.store.listRuns(anchor)).toHaveLength(1);
    },
  );
});

describe('replies to a working run', () => {
  const kinds = (outcome: { outbox: readonly { kind: string }[] }) =>
    outcome.outbox.map((entry) => entry.kind);

  it('offers a reply with its author, in arrival order with events', async () => {
    const f = await working();
    await f.event('e1');
    f.advance(1_000);
    await f.reply('r1', 'use the other API');
    f.advance(1_000);
    await f.event('e2');
    const control = await f.control();
    if (!('steers' in control)) throw new Error('interrupted');
    expect(control.steers.map(({ id, kind }) => [id, kind])).toEqual([
      ['e1', 'event'],
      ['r1', 'reply'],
      ['e2', 'event'],
    ]);
    expect(control.steers[1]?.text).toMatch(
      /^A human replied on github \(github:someone\).*\n\nuse the other API\n/u,
    );
  });

  it('steers a GitHub-anchored run too', async () => {
    const f = await working({ taskId: { repo: 'octo/example', issue: 7 } });
    await f.reply('r1');
    expect(await f.control()).toMatchObject({ steers: [{ id: 'r1' }] });
  });

  it('starts a run after settlement only for a reply nobody accepted', async () => {
    const f = await working();
    await f.reply('r1');
    await f.reply('r2');
    await f.orchestrator.acceptSteers(f.runId, TOKEN, ['r1']);
    expect(await f.waiting()).toEqual(['r2']);
    // The same reply again is neither queued nor offered twice.
    expect(await f.reply('r1')).toMatchObject({ reason: 'duplicate-request' });
    expect(await f.reply('r2')).toMatchObject({ reason: 'duplicate-request' });
    const settled = await f.orchestrator.report(f.runId, {
      ok: true,
      summary: 'park',
    });
    if (isRefusal(settled)) throw new Error(settled.reason);
    expect(kinds(settled)).toContain('reply-resume');

    // The run that reply starts takes it off the task.
    const next = await f.orchestrator.request({
      taskId: WORK,
      requestId: 'r2',
      pipeline: 'claude',
      params: {
        mode: 'reply',
        reply: 'text r2',
        replyChannel: 'github',
        replyPrincipal: 'github:someone',
      },
    });
    if (isRefusal(next)) throw new Error(next.reason);
    expect(await f.waiting()).toBeUndefined();
  });

  it('keeps a reply ahead of events and its id bound between runs', async () => {
    const f = await working();
    await f.event('e1');
    await f.reply('r1');
    await f.orchestrator.report(f.runId, { ok: true, summary: 'park' });
    const task = (await f.store.readTask(WORK))?.task;
    expect(task?.waitingReplies).toMatchObject([{ runId: f.runId }]);
    const oldest = task?.eventResumes?.pending[0];
    if (oldest === undefined) throw new Error('no waiting event');
    expect(
      await f.orchestrator.admitEventResume({
        taskId: WORK,
        requestId: eventResumeRequestId(oldest.seq),
        pipeline: 'claude',
      }),
    ).toMatchObject({ reason: 'task-busy' });
    expect(
      await f.orchestrator.request({
        taskId: WORK,
        requestId: 'r1',
        pipeline: 'claude',
        params: { mode: 'reply', reply: 'other', replyPrincipal: 'p' },
      }),
    ).toMatchObject({ reason: 'duplicate-request' });
    expect(await f.waiting()).toEqual(['r1']);
  });

  it('starts nothing when every reply was accepted', async () => {
    const f = await working();
    await f.reply('r1');
    await f.orchestrator.acceptSteers(f.runId, TOKEN, ['r1']);
    const settled = await f.orchestrator.report(f.runId, {
      ok: true,
      summary: 'park',
    });
    if (isRefusal(settled)) throw new Error(settled.reason);
    expect(kinds(settled)).not.toContain('reply-resume');
  });

  it('returns an accepted reply to the task when the run is lost', async () => {
    const f = await working();
    await f.reply('r1');
    await f.reply('r2');
    await f.orchestrator.acceptSteers(f.runId, TOKEN, ['r1']);
    f.advance(24 * 60 * 60_000);
    await f.orchestrator.sweepExpired();
    expect(await f.waiting()).toEqual(['r1', 'r2']);
    runSchema.parse(await f.store.readRun(f.runId));
    taskSchema.parse((await f.store.readTask(WORK))?.task);
  });

  it('keeps a reply from a run on another provider', async () => {
    const f = await working();
    await f.reply('r1');
    const settled = await f.orchestrator.report(f.runId, {
      ok: false,
      summary: 'provider-limit',
    });
    if (isRefusal(settled)) throw new Error(settled.reason);
    const successor = settled.additionalRuns?.[0];
    expect(successor?.pipeline).toBe('codex');
    expect(await f.waiting()).toEqual(['r1']);
    expect(await f.reply('r3', 'text', 'claude')).toMatchObject({
      reason: 'task-busy',
    });
  });

  it('drops waiting replies when an operator cancels the run', async () => {
    const f = await working();
    await f.reply('r1');
    const canceled = await f.orchestrator.cancel(f.runId);
    if (isRefusal(canceled)) throw new Error(canceled.reason);
    expect(kinds(canceled)).not.toContain('reply-resume');
    expect(await f.waiting()).toBeUndefined();
    expect(await f.reply('r2')).toMatchObject({ reason: 'run-not-live' });
  });

  it('is busy past the waiting limit and for a reply too long to store', async () => {
    const f = await working();
    expect(
      await f.reply('long', 'é'.repeat(STEER_REPLY_MAX_BYTES / 2 + 1)),
    ).toMatchObject({ reason: 'task-busy' });
    await f.event('e1');
    for (let i = 1; i < MAX_WAITING_MESSAGES; i++) await f.reply(`r${i}`);
    expect(await f.reply('one-more')).toMatchObject({ reason: 'task-busy' });
    expect(await f.waiting()).toHaveLength(MAX_WAITING_MESSAGES - 1);
  });

  it.each([
    ['a run on the CLI', { drive: 'cli' as const }],
    ['a review', { params: { mode: 'review' } }],
    [
      'a repository job',
      { params: { mode: 'implement', jobOccurrence: 'job/1' } },
    ],
  ])('is busy for %s', async (_name, options) => {
    const f = await working(options);
    expect(await f.reply('r1')).toMatchObject({ reason: 'task-busy' });
    expect(await f.waiting()).toBeUndefined();
  });
});
