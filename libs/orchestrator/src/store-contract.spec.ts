import { Firestore } from '@google-cloud/firestore';
import { describe, expect, it } from 'vitest';

import { decidedRun, isRefusal, refused } from './decide';
import { FirestoreScheduleStore } from './firestore-schedule-store';
import { FirestoreStore } from './firestore-store';
import { MemoryScheduleStore } from './memory-schedule-store';
import { MemoryStore } from './memory-store';
import {
  outboxEntrySchema,
  type QueuePriority,
  taskKey,
  taskSchema,
} from './model';
import { Orchestrator } from './orchestrator';
import {
  runOrchestratorStoreContract,
  runScheduleStoreContract,
} from './store-contract';

runOrchestratorStoreContract('MemoryStore', () => new MemoryStore());
runScheduleStoreContract(
  'MemoryScheduleStore',
  () => new MemoryScheduleStore(),
);

describe('strict persisted Task/Run/Outbox schemas', () => {
  const now = '2026-08-15T12:00:00.000Z';

  it('rejects Task records that lack cutover-required Work fields', () => {
    const base = {
      task: { repo: 'octo/example', issue: 7 },
      runCount: 1,
      updatedAt: now,
    };
    expect(taskSchema.safeParse(base).success).toBe(false);
    expect(taskSchema.safeParse({ ...base, consecutiveLost: 0 }).success).toBe(
      false,
    );
    expect(
      taskSchema.safeParse({ ...base, work: { migrated: true } }).success,
    ).toBe(false);
  });

  it('keeps absent outbox failure bookkeeping as current no-failure state', () => {
    expect(
      outboxEntrySchema.parse({
        entryId: 'dispatch/octo/example#7/r1',
        kind: 'dispatch-run',
        task: { repo: 'octo/example', issue: 7 },
        runId: 'octo/example#7/r1',
        state: 'pending',
        attempts: 0,
        createdAt: now,
        updatedAt: now,
      }),
    ).toMatchObject({ state: 'pending' });
  });
});

describe('MemoryStore exhaustive reads', () => {
  it('computes lifecycle metrics and queue admission from more than 1,000 runs', async () => {
    const now = '2026-08-15T12:00:00.000Z';
    const store = new MemoryStore();
    const orchestrator = new Orchestrator(store, { now: () => now });
    for (let issue = 1; issue <= 1001; issue++) {
      const result = await orchestrator.request({
        taskId: { repo: 'octo/example', issue },
        requestId: `many-${issue}`,
        pipeline: 'claude',
        work: { spec: { title: 'exhaustive read regression' } },
      });
      if (isRefusal(result)) throw new Error('unexpected refusal');
      await store.enqueueRun({ runId: decidedRun(result).runId, now });
    }
    const records = await store.readLifecycleMetricRecords({
      since: now,
      until: now,
    });
    expect(records.complete).toBe(true);
    expect(records.recentRuns).toHaveLength(1001);
    expect(records.liveRuns).toHaveLength(1001);
    expect(records.outstandingOutbox).toHaveLength(1001);
    expect(
      (await store.readQueueAdmissionStatus({ pipelines: ['claude'], now }))
        .providers[0],
    ).toMatchObject({ queued: 1001 });
  });
});

const emulatorHost = process.env.FIRESTORE_EMULATOR_HOST;

if (
  process.env['REQUIRE_FIRESTORE_EMULATOR'] === '1' &&
  emulatorHost === undefined
) {
  throw new Error(
    'REQUIRE_FIRESTORE_EMULATOR=1 but FIRESTORE_EMULATOR_HOST is unset',
  );
}

// Each case owns a unique collection prefix. Overlap the emulator's lock
// waits across cases while keeping the real contenders within each case.
const emulator = { skip: emulatorHost === undefined, concurrent: true };
describe('FirestoreStore (emulator)', emulator, () => {
  let prefixCounter = 0;

  it('serializes review reservations across providers without consuming implementation', async () => {
    const options = {
      projectId: 'demo-orchestrator',
      databaseId: '(default)',
      collectionPrefix: `review-budget-${crypto.randomUUID()}-`,
      emulatorHost: emulatorHost ?? 'localhost:8080',
      reviewRoundsPerHour: 2,
    };
    const store = new FirestoreStore(options);
    const restarted = new FirestoreStore(options);
    const now = '2026-12-12T20:00:00.000Z';
    const reviewerPipelines = ['claude', 'codex'];
    const orchestrator = new Orchestrator(
      store,
      { now: () => now },
      {
        pipelines: reviewerPipelines,
        allowedPipelines: () => reviewerPipelines,
      },
    );
    for (const [issue, pipeline, mode] of [
      [1, 'claude', 'review'],
      [2, 'codex', 'review'],
      [3, 'opencode', 'implement'],
    ] as const) {
      const outcome = await orchestrator.request({
        taskId: { repo: 'octo/example', issue },
        requestId: `budget-${issue}`,
        pipeline,
        params: { mode },
        ...(mode === 'review' && {
          providerFallback: {
            principal: 'user:operator',
            allowedPipelines: reviewerPipelines.filter(
              (candidate) => candidate !== pipeline,
            ),
          },
        }),
        work: { spec: { title: 'Review budget fixture' } },
      });
      if (isRefusal(outcome)) throw new Error('unexpected request refusal');
      await store.enqueueRun({ runId: decidedRun(outcome).runId, now });
    }
    const claim = {
      now,
      claimedBy: 'executor',
      claimedBySubject: 'test',
      tokenHash: 'a'.repeat(64),
    };
    const reviews = await Promise.all([
      store.claimQueuedRun({
        ...claim,
        pipelines: ['claude'],
        reviewOnly: true,
      }),
      restarted.claimQueuedRun({
        ...claim,
        pipelines: ['codex'],
        reviewOnly: true,
      }),
    ]);
    expect(reviews.filter(Boolean)).toHaveLength(1);
    const winner = reviews.find((claim) => claim !== undefined);
    if (!winner) throw new Error('expected one review claim');
    const result = await orchestrator.report(
      winner.runId,
      {
        ok: false,
        summary: 'agent-failed',
      },
      claim.tokenHash,
    );
    if (isRefusal(result)) throw new Error(result.reason);
    expect(result.additionalRuns).toHaveLength(1);
    const fallback = result.additionalRuns?.[0];
    if (!fallback) throw new Error('expected a preserved fallback');
    expect(fallback.pipeline).toBe(
      winner.pipeline === 'claude' ? 'codex' : 'claude',
    );
    await store.enqueueRun({ runId: fallback.runId, now });
    expect(
      await store.claimQueuedRun({
        ...claim,
        pipelines: reviewerPipelines,
        reviewOnly: true,
      }),
    ).toBeUndefined();
    expect(await restarted.readReviewBudget(now)).toMatchObject({
      limit: 2,
      remaining: 0,
      window: { exhausted: true, claimedPipelines: [winner.pipeline] },
    });
    await expect(
      store.claimQueuedRun({ ...claim, pipelines: ['opencode'] }),
    ).resolves.toMatchObject({ params: { mode: 'implement' } });
    expect(await store.readReviewBudget('2026-12-12T21:00:00.000Z')).toEqual({
      limit: 2,
      remaining: 2,
      window: {
        startedAt: '2026-12-12T21:00:00.000Z',
        claimedPipelines: [],
        exhausted: false,
      },
    });
  });

  it('records claiming providers beside the strict hourly allowance and reads the window into reroute snapshots', async () => {
    const collectionPrefix = `review-claims-${crypto.randomUUID()}-`;
    const host = emulatorHost ?? 'localhost:8080';
    const options = {
      projectId: 'demo-orchestrator',
      databaseId: '(default)',
      collectionPrefix,
      emulatorHost: host,
      reviewRoundsPerHour: 20,
    };
    const store = new FirestoreStore(options);
    const firestore = new Firestore({
      projectId: options.projectId,
      host,
      ssl: false,
    });
    const now = '2026-12-12T20:05:00.000Z';
    const hour = Date.parse('2026-12-12T20:00:00.000Z') / 3_600_000;
    const pipelines = ['claude', 'codex'];
    const orchestrator = new Orchestrator(
      store,
      { now: () => now },
      { pipelines, allowedPipelines: () => pipelines },
    );
    const runIds: string[] = [];
    for (const [issue, pipeline] of [
      [1, 'claude'],
      [2, 'codex'],
      [3, 'codex'],
    ] as const) {
      const outcome = await orchestrator.request({
        taskId: { repo: 'octo/example', issue },
        requestId: `claims-${issue}`,
        pipeline,
        params: { mode: 'review' },
        providerFallback: {
          principal: 'user:operator',
          allowedPipelines: pipelines.filter(
            (candidate) => candidate !== pipeline,
          ),
        },
        work: { spec: { title: 'Review claim record fixture' } },
      });
      if (isRefusal(outcome)) throw new Error('unexpected request refusal');
      runIds.push(decidedRun(outcome).runId);
      await store.enqueueRun({ runId: decidedRun(outcome).runId, now });
    }
    const claim = {
      now,
      claimedBy: 'executor',
      claimedBySubject: 'test',
      tokenHash: 'a'.repeat(64),
      reviewOnly: true,
    };
    for (const pipeline of pipelines)
      expect(
        await store.claimQueuedRun({ ...claim, pipelines: [pipeline] }),
      ).toMatchObject({ pipeline });
    const budget = firestore.collection(`${collectionPrefix}review-budget`);
    expect((await budget.doc('hourly').get()).data()).toEqual({
      hour,
      rounds: 4,
    });
    expect((await budget.doc('claims').get()).data()).toEqual({
      hour,
      pipelines: ['claude', 'codex'],
    });
    const window = {
      startedAt: '2026-12-12T20:00:00.000Z',
      claimedPipelines: ['claude', 'codex'],
      exhausted: false,
    };
    expect(await store.readReviewBudget(now)).toEqual({
      limit: 20,
      remaining: 16,
      window,
    });
    const unclaimed = runIds[2];
    if (unclaimed === undefined) throw new Error('missing unclaimed review');
    let snapshot: unknown;
    await store.transactRun({
      runId: unclaimed,
      queueEligibilityPipelines: pipelines,
      queueEligibilityAt: now,
      decide: ({ queueEligibility }) => {
        snapshot = queueEligibility;
        return refused('work-spec-mismatch');
      },
    });
    expect(snapshot).toMatchObject({
      reviewBudgetExhausted: false,
      reviewBudgetWindow: window,
    });
  });

  describe('refunds a review claim canceled before its provider started', () => {
    const hour = Date.parse('2026-12-12T20:00:00.000Z') / 3_600_000;
    const PIPELINES = ['claude', 'codex'];
    async function charged(reviews: number) {
      const collectionPrefix = `review-refund-${crypto.randomUUID()}-`;
      const host = emulatorHost ?? 'localhost:8080';
      const store = new FirestoreStore({
        projectId: 'demo-orchestrator',
        databaseId: '(default)',
        collectionPrefix,
        emulatorHost: host,
        reviewRoundsPerHour: 20,
      });
      const budget = new Firestore({
        projectId: 'demo-orchestrator',
        host,
        ssl: false,
      }).collection(`${collectionPrefix}review-budget`);
      let now = '2026-12-12T20:05:00.000Z';
      const orchestrator = new Orchestrator(
        store,
        { now: () => now },
        { pipelines: PIPELINES, allowedPipelines: () => PIPELINES },
      );
      const runIds: string[] = [];
      // One live review per provider, so each claim takes its own lane.
      for (let issue = 1; issue <= reviews; issue++) {
        const pipeline = PIPELINES[issue - 1]!;
        const outcome = await orchestrator.request({
          taskId: { repo: 'octo/example', issue },
          requestId: `refund-${issue}`,
          pipeline,
          params: { mode: 'review' },
          work: { spec: { title: 'Review refund fixture' } },
        });
        if (isRefusal(outcome)) throw new Error('unexpected request refusal');
        const runId = decidedRun(outcome).runId;
        await store.enqueueRun({ runId, now });
        expect(
          await store.claimQueuedRun({
            now,
            pipelines: [pipeline],
            claimedBy: 'executor',
            claimedBySubject: 'test',
            tokenHash: 'a'.repeat(64),
            reviewOnly: true,
          }),
        ).toMatchObject({ runId });
        runIds.push(runId);
      }
      return {
        store,
        orchestrator,
        runIds,
        setNow(next: string) {
          now = next;
        },
        hourly: async () => (await budget.doc('hourly').get()).data(),
        charges: async () => (await budget.doc('charges').get()).data(),
        setHourly: (data: object) => budget.doc('hourly').set(data),
      };
    }

    it('records each charged claim and refunds a canceled-before-start claim exactly once', async () => {
      const f = await charged(2);
      const [first, second] = f.runIds;
      expect(await f.hourly()).toEqual({ hour, rounds: 4 });
      expect(await f.charges()).toEqual({ hour, runIds: [first, second] });

      expect(
        isRefusal(await f.orchestrator.cancel(first!, 'pull request closed')),
      ).toBe(false);
      expect(await f.hourly()).toEqual({ hour, rounds: 2 });
      expect(await f.charges()).toEqual({ hour, runIds: [second] });

      // A retried cancel is refused and refunds nothing.
      expect(await f.orchestrator.cancel(first!, 'retry')).toMatchObject({
        refused: true,
      });
      expect(await f.hourly()).toEqual({ hour, rounds: 2 });
      expect(
        await f.store.readReviewBudget('2026-12-12T20:06:00.000Z'),
      ).toMatchObject({ remaining: 18 });
    });

    it('keeps the charge of a review whose provider started before it was canceled', async () => {
      const f = await charged(1);
      const [runId] = f.runIds;
      await f.store.transactRun({
        runId: runId!,
        decide: ({ task, run }) =>
          task === undefined || run?.queue === undefined
            ? refused('unknown-run')
            : {
                task: task.task,
                run: {
                  ...run,
                  queue: {
                    ...run.queue,
                    providerProcessStartedAt: '2026-12-12T20:06:00.000Z',
                  },
                },
                outbox: [],
              },
      });
      expect(isRefusal(await f.orchestrator.cancel(runId!))).toBe(false);
      expect(await f.hourly()).toEqual({ hour, rounds: 2 });
      expect(await f.charges()).toEqual({ hour, runIds: [runId] });
    });

    it('does not refund into a window that has already ended', async () => {
      const f = await charged(1);
      f.setNow('2026-12-12T21:01:00.000Z');
      expect(isRefusal(await f.orchestrator.cancel(f.runIds[0]!))).toBe(false);
      expect(await f.hourly()).toEqual({ hour, rounds: 2 });
      expect(
        await f.store.readReviewBudget('2026-12-12T21:01:00.000Z'),
      ).toMatchObject({ remaining: 20 });
    });

    it('never refunds below zero', async () => {
      const f = await charged(1);
      await f.setHourly({ hour, rounds: 1 });
      expect(isRefusal(await f.orchestrator.cancel(f.runIds[0]!))).toBe(false);
      expect(await f.hourly()).toEqual({ hour, rounds: 0 });
    });
  });

  it('rewrites stored work a page at a time, only on apply, and retires stale decisions', async () => {
    const store = new FirestoreStore({
      projectId: 'demo-orchestrator',
      databaseId: '(default)',
      collectionPrefix: `rewrite-work-${crypto.randomUUID()}-`,
      emulatorHost: emulatorHost ?? 'localhost:8080',
      readPageSize: 2,
    });
    const orchestrator = new Orchestrator(store, {
      now: () => '2026-12-25T20:00:00.000Z',
    });
    const ids = ['01', '02', '03'].map((n) => ({
      workId: `0000000000000000000000RW${n}`,
    }));
    for (const [index, taskId] of ids.entries()) {
      const outcome = await orchestrator.request({
        taskId,
        requestId: taskId.workId,
        pipeline: 'codex',
        work: {
          origin: { principal: 'svc:job-scheduler', channel: 'cron' },
          spec: { title: index === 1 ? 'Keep' : 'Mark' },
        },
      });
      if (isRefusal(outcome)) throw new Error('unexpected request refusal');
    }
    const rewrite = (work: Record<string, unknown>) => {
      const origin = work['origin'] as Record<string, unknown>;
      const spec = work['spec'] as { title: string };
      return spec.title === 'Mark' && origin['internal'] === undefined
        ? { ...work, origin: { ...origin, internal: 'triage' } }
        : undefined;
    };
    async function scan(apply: boolean) {
      const total = { scanned: 0, candidates: 0, rewritten: 0 };
      let cursor: string | undefined;
      do {
        const page = await store.rewriteWork({ apply, cursor, rewrite });
        total.scanned += page.scanned;
        total.candidates += page.candidates;
        total.rewritten += page.rewritten;
        cursor = page.nextCursor;
      } while (cursor !== undefined);
      return total;
    }
    const origins = async () =>
      Promise.all(
        ids.map(
          async (id) => (await store.readTask(id))?.task.work?.['origin'],
        ),
      );
    const unmarked = { principal: 'svc:job-scheduler', channel: 'cron' };

    expect(await scan(false)).toEqual({
      scanned: 3,
      candidates: 2,
      rewritten: 0,
    });
    expect(await origins()).toEqual([unmarked, unmarked, unmarked]);

    const before = await store.readTask(ids[0]);
    expect(await scan(true)).toEqual({
      scanned: 3,
      candidates: 2,
      rewritten: 2,
    });
    expect(await origins()).toEqual([
      { ...unmarked, internal: 'triage' },
      unmarked,
      { ...unmarked, internal: 'triage' },
    ]);
    const after = await store.readTask(ids[0]);
    expect(after?.revision).toBe((before?.revision ?? 0) + 1);
    expect(after?.task.work?.['spec']).toEqual(before?.task.work?.['spec']);
    // A second pass finds nothing left, which is how completion is verified.
    expect(await scan(true)).toEqual({
      scanned: 3,
      candidates: 0,
      rewritten: 0,
    });
  });

  it('falls back to raw native pages after an older writer replaces a task projection', async () => {
    const collectionPrefix = `native-state-rollback-${crypto.randomUUID()}-`;
    const projectId = 'demo-orchestrator';
    const host = emulatorHost ?? 'localhost:8080';
    const firestore = new Firestore({ projectId, host, ssl: false });
    const store = new FirestoreStore({
      projectId,
      databaseId: '(default)',
      collectionPrefix,
      emulatorHost: host,
    });
    const older = { workId: '01J5Z3K9QX8F0N2B4V6C8D1E3A' };
    const newer = { workId: '01J5Z3K9QX8F0N2B4V6C8D1E3B' };
    try {
      const orchestrator = new Orchestrator(store, {
        now: () => '2026-08-15T12:00:00.000Z',
      });
      for (const taskId of [older, newer]) {
        const requested = await orchestrator.request({
          taskId,
          requestId: taskId.workId,
          pipeline: 'claude',
          work: { origin: { principal: 'user:jlapenna' } },
        });
        if (isRefusal(requested)) throw new Error(requested.reason);
        if (taskId === older)
          await orchestrator.report(decidedRun(requested).runId, { ok: true });
      }

      const [indexed] = await store.listNativeTasks(1, undefined, 'done');
      expect(indexed.task.task).toEqual(older);
      const { task, revision } = indexed;
      await firestore
        .collection(`${collectionPrefix}tasks`)
        .doc(encodeURIComponent(taskKey(older)))
        .set({ task, revision });

      const [first] = await store.listNativeTasks(1, undefined, 'done');
      expect(first.task.task).toEqual(newer);
      const [second] = await store.listNativeTasks(1, newer.workId, 'done');
      expect(second.task.task).toEqual(older);
      expect(second.derived).toBeUndefined();

      expect(await store.refreshTaskDerived(older)).toBe(true);
      expect(await store.listNativeTasks(1, undefined, 'done')).toEqual([
        indexed,
      ]);
    } finally {
      await firestore.terminate();
    }
  });

  it('persists priority turns across store restart and refuses a corrupt cursor without claiming', async () => {
    const now = '2026-08-15T12:00:00.000Z';
    const collectionPrefix = `orchestrator-test-priority-${crypto.randomUUID()}-`;
    const options = {
      projectId: 'demo-orchestrator',
      databaseId: '(default)',
      collectionPrefix,
      emulatorHost: emulatorHost ?? 'localhost:8080',
    };
    const firestore = new Firestore({
      projectId: options.projectId,
      databaseId: options.databaseId,
      host: options.emulatorHost,
      ssl: false,
    });
    try {
      const store = new FirestoreStore(options);
      const orchestrator = new Orchestrator(store, { now: () => now });
      for (const [index, priority] of (
        [
          'urgent',
          'urgent',
          'urgent',
          'normal',
          'background',
        ] satisfies QueuePriority[]
      ).entries()) {
        const result = await orchestrator.request({
          taskId: { repo: 'octo/example', issue: index + 1001 },
          requestId: `priority-${index}`,
          pipeline: 'claude',
          priority,
          work: { spec: { title: 'priority restart regression' } },
        });
        if (isRefusal(result)) throw new Error('unexpected refusal');
        await store.enqueueRun({ runId: decidedRun(result).runId, now });
      }
      const claim = {
        pipelines: ['claude'],
        now,
        claimedBy: 'priority-test',
        claimedBySubject: 'executor@example.com',
        tokenHash: 'a'.repeat(64),
      };
      expect((await store.claimQueuedRun(claim))?.priority).toBe('urgent');
      expect((await store.claimQueuedRun(claim))?.priority).toBe('urgent');
      const restarted = new FirestoreStore(options);
      expect((await restarted.claimQueuedRun(claim))?.priority).toBe('normal');
      const cursor = firestore
        .collection(`${collectionPrefix}priority-positions`)
        .doc('claude');
      expect((await cursor.get()).data()).toEqual({ position: 3 });
      const before = await restarted.listQueuedRuns();
      await cursor.set({ position: 7 });
      await expect(restarted.claimQueuedRun(claim)).rejects.toThrow();
      expect(await restarted.listQueuedRuns()).toEqual(before);
    } finally {
      await firestore.terminate();
    }
  });

  // The 1,001-document paging fixture needs the emulator to itself within
  // this worker. Avoid competing with the transaction retry scenarios.
  it('validates cooldowns and paged runs', { concurrent: false }, async () => {
    const prefix = `admission-bounds-${Date.now()}-`;
    const firestore = new Firestore({
      projectId: 'demo-orchestrator',
      databaseId: '(default)',
      host: emulatorHost ?? 'localhost:8080',
      ssl: false,
    });
    const store = new FirestoreStore({
      projectId: 'demo-orchestrator',
      databaseId: '(default)',
      collectionPrefix: prefix,
      emulatorHost: emulatorHost ?? 'localhost:8080',
    });
    const now = '2026-10-09T23:00:00.000Z';
    const outcome = await new Orchestrator(store, { now: () => now }).request({
      taskId: { repo: 'octo/example', issue: 999 },
      requestId: 'bounded-read',
      pipeline: 'claude',
      work: { spec: { title: 'Admission read regression' } },
    });
    if (isRefusal(outcome)) throw new Error('unexpected refusal');
    const run = decidedRun(outcome);
    const input = { pipelines: ['claude'], now };
    expect(
      (await store.readQueueAdmissionStatus(input)).providers[0],
    ).toMatchObject({ queued: 0, liveClaims: 0 });
    const cooldown = firestore
      .collection(`${prefix}provider-cooldowns`)
      .doc('claude');
    await cooldown.set({
      pipeline: 'claude',
      runId: run.runId,
      observedAt: now,
      expiresAt: 'not-a-time',
    });
    await expect(store.readQueueAdmissionStatus(input)).rejects.toThrow(
      'Invalid provider cooldown',
    );
    await cooldown.delete();
    // 1,000 queued copies plus the original: more than one default read page.
    for (let batchIndex = 0; batchIndex < 2; batchIndex++) {
      const batch = firestore.batch();
      for (let index = 0; index < 500; index++) {
        const id = `bounded-${batchIndex}-${index}`;
        batch.set(firestore.collection(`${prefix}runs`).doc(id), {
          ...run,
          runId: id,
          queue: { state: 'queued' },
        });
      }
      await batch.commit();
    }
    expect(
      (await store.readQueueAdmissionStatus(input)).providers[0],
    ).toMatchObject({ queued: 1000 });
    const records = await store.readLifecycleMetricRecords({
      since: now,
      until: now,
    });
    expect(records).toMatchObject({ complete: true });
    expect(records.recentRuns).toHaveLength(1001);
    expect(records.liveRuns).toHaveLength(1001);
    // A small page size walks the same reads across many cursor pages.
    const paged = new FirestoreStore({
      projectId: 'demo-orchestrator',
      databaseId: '(default)',
      collectionPrefix: prefix,
      emulatorHost: emulatorHost ?? 'localhost:8080',
      readPageSize: 7,
    });
    expect(
      (await paged.readQueueAdmissionStatus(input)).providers[0],
    ).toMatchObject({ queued: 1000 });
    const pagedRecords = await paged.readLifecycleMetricRecords({
      since: now,
      until: now,
    });
    expect(pagedRecords.recentRuns).toHaveLength(1001);
    expect(pagedRecords.liveRuns).toHaveLength(1001);
    expect(
      new Set(pagedRecords.recentRuns.map((record) => record.runId)).size,
    ).toBe(1001);
    await firestore.terminate();
  });

  it('reads only candidates for the requested idempotency key', async () => {
    prefixCounter += 1;
    const collectionPrefix = `orchestrator-test-${Date.now()}-${prefixCounter}-`;
    const firestore = new Firestore({
      projectId: 'demo-orchestrator',
      databaseId: '(default)',
      host: emulatorHost ?? 'localhost:8080',
      ssl: false,
    });
    const taskId = { repo: 'octo/example', issue: 901 } as const;

    await firestore.collection(`${collectionPrefix}runs`).doc('unrelated').set({
      task: taskId,
      requestId: 'some-other-request',
    });

    const orchestrator = new Orchestrator(
      new FirestoreStore({
        projectId: 'demo-orchestrator',
        databaseId: '(default)',
        collectionPrefix,
        emulatorHost: emulatorHost ?? 'localhost:8080',
      }),
      { now: () => '2026-08-31T12:00:00.000Z' },
    );
    await expect(
      orchestrator.request({
        taskId,
        requestId: 'requested-key',
        pipeline: 'codex',
        work: { spec: { title: 'strict Task work' } },
      }),
    ).resolves.toMatchObject({
      run: { requestId: 'requested-key', requestSource: 'caller' },
    });

    await firestore.terminate();
  });

  runOrchestratorStoreContract('FirestoreStore', () => {
    prefixCounter += 1;
    return new FirestoreStore({
      projectId: 'demo-orchestrator',
      databaseId: '(default)',
      collectionPrefix: `orchestrator-test-${Date.now()}-${prefixCounter}-`,
      emulatorHost: emulatorHost ?? 'localhost:8080',
    });
  });

  runScheduleStoreContract('FirestoreScheduleStore', () => {
    prefixCounter += 1;
    return new FirestoreScheduleStore({
      projectId: 'demo-orchestrator',
      databaseId: '(default)',
      collectionPrefix: `orchestrator-test-${Date.now()}-${prefixCounter}-`,
      emulatorHost: emulatorHost ?? 'localhost:8080',
    });
  });
});
