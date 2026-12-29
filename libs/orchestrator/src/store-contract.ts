import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';

import {
  RUN_MESSAGE_MAX_BYTES,
  RUN_MESSAGE_PREVIEW_MAX,
  runEvidenceSchema,
  runMessageBytes,
  type TrackerIssue,
} from '@agent-lcars/dispatch-contracts';
import { afterEach, aroundEach, describe, expect, it, vi } from 'vitest';

import {
  changeCredentialOperation,
  reserveCredentialOperation,
} from './credential-operation';
import {
  cancelRun,
  confirmDispatch,
  decidedRun,
  eventResumeRequestId,
  isRefusal,
  MAX_PLACEMENT_WAITS,
  PLACEMENT_WAIT_BUDGET_EXHAUSTED_NOTE,
  PLACEMENT_WAIT_EXCEEDED_NOTE,
  requestRun,
  runStartDeadlineAt,
} from './decide';
import { readRunIssue, readRunIssues } from './issue-snapshot';
import { taskDerivedFrom } from './item-state';
import { lifecycleMetricSnapshot } from './lifecycle-metrics';
import {
  type LeasedOutboxEntry,
  type QueuePriority,
  runSchema,
  type TaskId,
  taskKey,
  WORK_PAYLOAD_MAX_BYTES,
} from './model';
import { type Clock, Orchestrator } from './orchestrator';
import {
  externalizeRunMessage,
  readFullRunMessage,
  withFullRunMessages,
} from './run-message';
import type { Schedule, ScheduleStore } from './schedule-store';
import {
  type OrchestratorStore,
  OUTBOX_LEASE_MS,
  StoreConflict,
} from './store';

const TASK = { repo: 'octo/example', issue: 7 } satisfies TaskId;
const T0 = '2026-08-15T12:00:00.000Z';
const TASK_WORK = { spec: { title: 'contract work' } };

class TestClock implements Clock {
  constructor(private value: string) {}
  now(): string {
    return this.value;
  }
  advanceMinutes(minutes: number): void {
    this.value = new Date(
      Date.parse(this.value) + minutes * 60_000,
    ).toISOString();
  }
}

/** `request()` always mints a run, so callers can rely on `.run` directly
 *  instead of narrowing it at every call site. */
async function started(orchestrator: Orchestrator, requestId = 'req-1') {
  const outcome = await orchestrator.request({
    taskId: TASK,
    requestId,
    pipeline: 'claude',
    work: TASK_WORK,
  });
  if (isRefusal(outcome)) {
    throw new Error(`unexpected refusal: ${outcome.reason}`);
  }
  return { ...outcome, run: decidedRun(outcome) };
}

function claimOutbox(store: OrchestratorStore, now: string, limit = 10) {
  return store.claimPendingOutbox({
    limit,
    now,
    leaseExpiresAt: new Date(Date.parse(now) + OUTBOX_LEASE_MS).toISOString(),
  });
}

function onlyClaim(entries: readonly LeasedOutboxEntry[]): LeasedOutboxEntry {
  expect(entries).toHaveLength(1);
  const entry = entries[0];
  if (entry === undefined) throw new Error('expected one outbox claim');
  return entry;
}

/**
 * Behavioural contract every `OrchestratorStore` implementation must
 * satisfy. Run this against `MemoryStore` (the reference implementation)
 * and against any other implementation (e.g. `FirestoreStore`) to prove
 * they agree on observable behaviour, independent of the decision layer
 * tests in `orchestrator.spec.ts` which only ever exercise `MemoryStore`.
 */
export function runOrchestratorStoreContract(
  name: string,
  makeStoreUnchecked: () => OrchestratorStore | Promise<OrchestratorStore>,
): void {
  // Every store a test creates is checked after it for stored item-state
  // drift (#3566): whatever the test did, each task's stored `derived` must
  // equal the state derived from the task and its current runs.
  // Concurrent emulator cases must never inspect a sibling's in-flight writes.
  const stores = new AsyncLocalStorage<OrchestratorStore[]>();
  aroundEach((runTest) => stores.run([], runTest));
  const created = () => {
    const current = stores.getStore();
    if (!current) throw new Error('Missing store contract test context');
    return current;
  };
  const makeStore = async () => {
    const store = await makeStoreUnchecked();
    created().push(store);
    return store;
  };
  afterEach(async () => {
    for (const store of created()) {
      for (const versioned of await store.listTasks(1_000)) {
        const runs = await store.listRuns(versioned.task.task);
        expect(
          versioned.derived,
          `stored item state of ${JSON.stringify(versioned.task.task)}`,
        ).toEqual(taskDerivedFrom(versioned.task, runs));
      }
    }
  });
  describe(`OrchestratorStore contract: ${name}`, () => {
    it('writes an immutable issue snapshot at admission and reuses it across retries', async () => {
      const store = await makeStore();
      const clock = new TestClock(T0);
      const orchestrator = new Orchestrator(store, clock);
      const issue = {
        reference: { tracker: 'github', ...TASK },
        identifier: 'octo/example#7',
        title: 'Original issue',
        description: 'Original admitted body',
        url: 'https://github.com/octo/example/issues/7',
        state: 'open',
        updatedAt: T0,
        labels: [{ id: 'label-1', name: 'bug' }],
        assignees: [],
      } satisfies TrackerIssue;
      const input = { taskId: TASK, pipeline: 'claude', work: TASK_WORK };
      const admission = await orchestrator.request({
        ...input,
        requestId: 'initial',
        issue,
      });
      if (isRefusal(admission)) throw new Error(admission.reason);
      const first = await store.readRun(decidedRun(admission).runId);
      assert(first?.issueSnapshot);
      expect(await store.readRunWithTask(first.runId)).toEqual({
        run: first,
        task: (await store.readTask(TASK))?.task,
      });
      expect(await store.readRunWithTask('missing')).toBeUndefined();
      expect(first).not.toHaveProperty('issue');
      expect(first.issueSnapshot).toEqual({
        id: expect.stringMatching(/^[a-f0-9]{64}$/u),
        reference: issue.reference,
        identifier: issue.identifier,
        title: issue.title,
        url: issue.url,
        state: issue.state,
      });
      const id = first.issueSnapshot.id;
      expect(await store.readIssueSnapshot(id)).toEqual(issue);
      const missing = id === 'a'.repeat(64) ? 'b'.repeat(64) : 'a'.repeat(64);
      expect(await store.readIssueSnapshot(missing)).toBeUndefined();
      expect(await store.readIssueSnapshots([id, missing, id])).toEqual(
        new Map([[id, issue]]),
      );

      // A property-order change does not change the snapshot ID.
      const reordered = {
        ...issue,
        reference: {
          issue: TASK.issue,
          repo: TASK.repo,
          tracker: 'github' as const,
        },
        labels: [{ name: 'bug', id: 'label-1' }],
      };
      const other = await orchestrator.request({
        ...input,
        taskId: { repo: TASK.repo, issue: 8 },
        requestId: 'same-content',
        issue: reordered,
      });
      if (isRefusal(other)) throw new Error(other.reason);
      expect(decidedRun(other).issueSnapshot?.id).toBe(id);

      await orchestrator.confirmDispatch(first.runId);
      clock.advanceMinutes(1);
      const edited = {
        ...issue,
        description: 'Edited body',
        updatedAt: clock.now(),
      };
      await orchestrator.refreshIssue(TASK, edited);
      const running = await store.readRun(first.runId);
      assert(running);
      expect(await readRunIssue(store, running)).toEqual(issue);

      clock.advanceMinutes(180);
      const { retried } = await orchestrator.sweepExpired();
      const retryInfo = retried.find(
        ({ lostRunId }) => lostRunId === first.runId,
      );
      assert(retryInfo);
      const retry = await store.readRun(retryInfo.newRunId);
      assert(retry);
      expect(retry.issueSnapshot?.id).toBe(id);
      expect(retry).not.toHaveProperty('issue');
      expect(await readRunIssues(store, [first, retry])).toEqual(
        new Map([
          [first.runId, issue],
          [retry.runId, issue],
        ]),
      );

      const settled = await orchestrator.report(retry.runId, {
        ok: true,
        summary: 'done',
      });
      if (isRefusal(settled)) throw new Error(settled.reason);
      const next = await orchestrator.request({
        ...input,
        requestId: 'new-turn',
      });
      if (isRefusal(next)) throw new Error(next.reason);
      expect(decidedRun(next).issueSnapshot?.id).not.toBe(id);
      expect(await readRunIssue(store, decidedRun(next))).toEqual(edited);
      expect((await store.readTask(TASK))?.task.issue).toEqual(edited);
    });

    it('supports issue-less runs and rejects embedded issue snapshots', async () => {
      const store = await makeStore();
      const clock = new TestClock(T0);
      const orchestrator = new Orchestrator(store, clock);
      const { run } = await started(orchestrator);
      const issue = {
        reference: { tracker: 'github', ...TASK },
        identifier: 'octo/example#7',
        url: 'https://github.com/octo/example/issues/7',
        title: 'Legacy',
        description: 'Embedded body',
        state: 'open',
        updatedAt: T0,
        labels: [],
        assignees: [],
      } satisfies TrackerIssue;
      expect(runSchema.safeParse({ ...run, issue }).success).toBe(false);
      const stored = await store.readRun(run.runId);
      assert(stored);
      expect(stored.issueSnapshot).toBeUndefined();
      expect(await readRunIssue(store, stored)).toBeUndefined();
      expect(await readRunIssues(store, [stored])).toEqual(new Map());

      await orchestrator.confirmDispatch(run.runId);
      await orchestrator.refreshIssue(TASK, issue);
      expect((await store.readTask(TASK))?.task.issue).toEqual(issue);
      clock.advanceMinutes(180);
      const { retried } = await orchestrator.sweepExpired();
      const retry = retried.find(({ lostRunId }) => lostRunId === run.runId);
      assert(retry);
      const successor = await store.readRun(retry.newRunId);
      assert(successor);
      expect(successor.issueSnapshot).toBeUndefined();
    });

    it('binds a source to one time-ordered Work identity under concurrent admission', async () => {
      const store = await makeStore();
      expect(
        await store.readSourceWorkId('inbox-summary:owner/repo#1'),
      ).toBeUndefined();
      const ids = await Promise.all([
        store.resolveSourceWorkId(
          'inbox-summary:owner/repo#1',
          '01J5Z3K9QX8F0N2B4V6C8D1E3G',
        ),
        store.resolveSourceWorkId(
          'inbox-summary:owner/repo#1',
          '01J5Z3K9QX8F0N2B4V6C8D1E3H',
        ),
      ]);
      expect(ids[0]).toBe(ids[1]);
      expect(await store.readSourceWorkId('inbox-summary:owner/repo#1')).toBe(
        ids[0],
      );
      expect(
        await store.resolveSourceWorkId(
          'inbox-summary:owner/repo#1',
          '01J5Z3K9QX8F0N2B4V6C8D1E3J',
        ),
      ).toBe(ids[0]);
    });

    it('shares the finite revision budget between provider failures and expired claims', async () => {
      const store = await makeStore();
      const clock = new TestClock(T0);
      const orchestrator = new Orchestrator(store, clock);
      const taskId = { workId: '01J5Z3K9QX8F0N2B4V6C8D1E3J' };
      const admitted = await orchestrator.request({
        taskId,
        requestId: 'input',
        pipeline: 'inbox-summary',
        work: TASK_WORK,
        sourceRevision: { key: 'input', input: { context: 'input' } },
      });
      if (isRefusal(admitted)) throw new Error(admitted.reason);
      const failure = await orchestrator.report(decidedRun(admitted).runId, {
        ok: false,
      });
      if (isRefusal(failure)) throw new Error(failure.reason);
      clock.advanceMinutes(121);
      expect((await orchestrator.sweepExpired()).retried).toHaveLength(1);
      clock.advanceMinutes(121);
      expect((await orchestrator.sweepExpired()).retried).toHaveLength(0);
      expect((await store.readTask(taskId))?.task.activeRunId).toBeUndefined();
      expect(await store.listRuns(taskId)).toHaveLength(3);
    });

    // Codex runs share one subscription login; outside its refresh window
    // they read a refresh-token-free copy and need no exclusive lease.
    it.each([
      ['with no recorded window', undefined, 1],
      ['inside the refresh window', 60, 1],
      // A run claimed now could still be executing 3 h later, too close.
      ['within the claim-to-restore margin', 3 * 60, 1],
      ['outside the refresh window', 8 * 24 * 60, 2],
    ])(
      'admits concurrent Codex claims only outside the shared-login refresh window (%s)',
      async (_case, dueInMinutes, expectedClaims) => {
        const store = await makeStore();
        const clock = new TestClock(T0);
        const orchestrator = new Orchestrator(store, clock);
        if (dueInMinutes !== undefined)
          await store.recordCredentialWindow({
            pipeline: 'codex',
            refreshDueAt: new Date(
              Date.parse(T0) + dueInMinutes * 60_000,
            ).toISOString(),
            observedAt: T0,
          });
        for (const workId of [
          '01J5Z3K9QX8F0N2B4V6C8D1E4A',
          '01J5Z3K9QX8F0N2B4V6C8D1E4B',
        ]) {
          const requested = await orchestrator.request({
            taskId: { workId },
            requestId: workId,
            pipeline: 'codex',
            work: TASK_WORK,
          });
          if (isRefusal(requested)) throw new Error(requested.reason);
          const run = decidedRun(requested);
          await store.enqueueRun({ runId: run.runId, now: T0 });
          await orchestrator.confirmDispatch(run.runId);
        }
        const claims = [];
        for (const hash of ['a', 'b']) {
          const claimed = await store.claimQueuedRun({
            pipelines: ['codex'],
            now: T0,
            claimedBy: `runner-${hash}`,
            claimedBySubject: 'executor@example.com',
            tokenHash: hash.repeat(64),
          });
          if (claimed !== undefined) claims.push(claimed.runId);
        }
        expect(claims).toHaveLength(expectedClaims);
        const status = await store.readQueueAdmissionStatus({
          pipelines: ['codex'],
          now: T0,
        });
        expect(status.providers[0]?.maxLiveClaims).toBe(
          expectedClaims === 1 ? 1 : undefined,
        );
      },
    );

    it('preserves a longer active provider cooldown across concurrent Codex completions', async () => {
      const store = await makeStore();
      const clock = new TestClock(T0);
      const orchestrator = new Orchestrator(store, clock);
      await store.recordCredentialWindow({
        pipeline: 'codex',
        refreshDueAt: new Date(
          Date.parse(T0) + 8 * 24 * 60 * 60_000,
        ).toISOString(),
        observedAt: T0,
      });
      const enqueueCodex = async (workId: string) => {
        const requested = await orchestrator.request({
          taskId: { workId },
          requestId: workId,
          pipeline: 'codex',
          work: TASK_WORK,
        });
        if (isRefusal(requested)) throw new Error(requested.reason);
        const run = decidedRun(requested);
        await store.enqueueRun({ runId: run.runId, now: clock.now() });
        await orchestrator.confirmDispatch(run.runId);
        return run;
      };
      const first = await enqueueCodex('01J5Z3K9QX8F0N2B4V6C8D1E5A');
      const second = await enqueueCodex('01J5Z3K9QX8F0N2B4V6C8D1E5B');
      const third = await enqueueCodex('01J5Z3K9QX8F0N2B4V6C8D1E5C');
      for (const [expected, hash] of [
        [first.runId, 'a'],
        [second.runId, 'b'],
      ] as const) {
        const claimed = await store.claimQueuedRun({
          pipelines: ['codex'],
          now: clock.now(),
          claimedBy: `runner-${hash}`,
          claimedBySubject: 'executor@example.com',
          tokenHash: hash.repeat(64),
        });
        expect(claimed?.runId).toBe(expected);
      }

      // First in-flight run completes with a 3-day Codex CLI UTC reset.
      const doneFirst = await orchestrator.report(
        first.runId,
        {
          ok: false,
          summary: 'provider-limit',
          message:
            'Provider quota or usage limit reached. The provider stopped this round before its final message; retained provider failure events: ' +
            "You've hit your usage limit. Try again at Aug 18th, 2026 12:00 PM (UTC).",
        },
        'a'.repeat(64),
      );
      if (isRefusal(doneFirst)) throw new Error(doneFirst.reason);

      // Second in-flight run completes 1 minute later with a capacity stop
      // (15-minute probe); it must not shorten the active 3-day hold.
      clock.advanceMinutes(1);
      const claimThird = (now: string) =>
        store.claimQueuedRun({
          pipelines: ['codex'],
          now,
          claimedBy: 'runner-c',
          claimedBySubject: 'executor@example.com',
          tokenHash: 'c'.repeat(64),
        });
      expect(
        await orchestrator.endProviderHoldWhenQuotaReturns(
          'codex',
          async () => {
            const result = await orchestrator.report(
              second.runId,
              {
                ok: false,
                summary: 'provider-capacity',
                message: 'Selected model is at capacity.',
              },
              'b'.repeat(64),
            );
            if (isRefusal(result)) throw new Error(result.reason);
            expect(
              await claimThird('2026-08-18T11:59:59.000Z'),
            ).toBeUndefined();
            return true;
          },
        ),
      ).toBe(true);
      expect(await claimThird('2026-08-15T12:15:59.000Z')).toBeUndefined();
      const capacity = await store.readQueueAdmissionStatus({
        pipelines: ['codex'],
        now: clock.now(),
      });
      expect(capacity.providers[0]?.cooldown).toEqual({
        pipeline: 'codex',
        runId: second.runId,
        cause: 'provider-capacity',
        observedAt: '2026-08-15T12:01:00.000Z',
        expiresAt: '2026-08-15T12:16:00.000Z',
      });

      // At the capacity boundary, admission reopens even though the original
      // quota hold's reset is still days away.
      clock.advanceMinutes(15);
      const fourth = await enqueueCodex('01J5Z3K9QX8F0N2B4V6C8D1E5D');
      const claimedThird = await store.claimQueuedRun({
        pipelines: ['codex'],
        now: clock.now(),
        claimedBy: 'runner-c',
        claimedBySubject: 'executor@example.com',
        tokenHash: 'c'.repeat(64),
      });
      expect(claimedThird?.runId).toBe(third.runId);
      const claimedFourth = await store.claimQueuedRun({
        pipelines: ['codex'],
        now: clock.now(),
        claimedBy: 'runner-d',
        claimedBySubject: 'executor@example.com',
        tokenHash: 'd'.repeat(64),
      });
      expect(claimedFourth?.runId).toBe(fourth.runId);

      await orchestrator.report(
        third.runId,
        { ok: false, summary: 'provider-capacity' },
        'c'.repeat(64),
      );
      // The probe stopped on capacity again as the 15-minute hold expired,
      // so this hold doubles to 30 minutes.
      const statusProbe = await store.readQueueAdmissionStatus({
        pipelines: ['codex'],
        now: clock.now(),
      });
      expect(statusProbe.providers[0]?.cooldown?.expiresAt).toBe(
        '2026-08-15T12:46:00.000Z',
      );

      const hasQuota = vi.fn(async () => true);
      expect(
        await orchestrator.endProviderHoldWhenQuotaReturns('codex', hasQuota),
      ).toBe(false);
      expect(hasQuota).not.toHaveBeenCalled();

      clock.advanceMinutes(1);
      await orchestrator.report(
        fourth.runId,
        {
          ok: false,
          summary: 'provider-limit',
          message:
            'Provider quota or usage limit reached. The provider stopped this round before its final message; retained provider failure events: ' +
            "You've hit your usage limit. Try again at Aug 19th, 2026 6:30 AM (UTC).",
        },
        'd'.repeat(64),
      );
      const statusExtended = await store.readQueueAdmissionStatus({
        pipelines: ['codex'],
        now: clock.now(),
      });
      expect(statusExtended.providers[0]?.cooldown?.expiresAt).toBe(
        '2026-08-19T06:30:00.000Z',
      );
      expect(
        await orchestrator.endProviderHoldWhenQuotaReturns('codex', hasQuota),
      ).toBe(true);
      const remaining = await store.readQueueAdmissionStatus({
        pipelines: ['codex'],
        now: clock.now(),
      });
      expect(remaining.providers[0]?.cooldown?.expiresAt).toBe(
        '2026-08-15T12:46:00.000Z',
      );
    });

    it('doubles a repeated capacity hold until a successful run ends the streak', async () => {
      const store = await makeStore();
      const clock = new TestClock(T0);
      const orchestrator = new Orchestrator(store, clock);
      await store.recordCredentialWindow({
        pipeline: 'codex',
        refreshDueAt: new Date(
          Date.parse(T0) + 8 * 24 * 60 * 60_000,
        ).toISOString(),
        observedAt: T0,
      });
      const runOnce = async (
        workId: string,
        hash: string,
        result: { ok: boolean; summary: string },
      ) => {
        const requested = await orchestrator.request({
          taskId: { workId },
          requestId: workId,
          pipeline: 'codex',
          work: TASK_WORK,
        });
        if (isRefusal(requested)) throw new Error(requested.reason);
        const run = decidedRun(requested);
        await store.enqueueRun({ runId: run.runId, now: clock.now() });
        await orchestrator.confirmDispatch(run.runId);
        const claimed = await store.claimQueuedRun({
          pipelines: ['codex'],
          now: clock.now(),
          claimedBy: `runner-${hash}`,
          claimedBySubject: 'executor@example.com',
          tokenHash: hash.repeat(64),
        });
        expect(claimed?.runId).toBe(run.runId);
        const reported = await orchestrator.report(
          run.runId,
          result,
          hash.repeat(64),
        );
        if (isRefusal(reported)) throw new Error(reported.reason);
      };
      const cooldown = async () =>
        (
          await store.readQueueAdmissionStatus({
            pipelines: ['codex'],
            now: clock.now(),
          })
        ).providers[0]?.cooldown;
      const capacity = { ok: false, summary: 'provider-capacity' };

      await runOnce('01J5Z3K9QX8F0N2B4V6C8D1E7A', 'a', capacity);
      expect((await cooldown())?.expiresAt).toBe('2026-08-15T12:15:00.000Z');
      clock.advanceMinutes(20);
      await runOnce('01J5Z3K9QX8F0N2B4V6C8D1E7B', 'b', capacity);
      expect((await cooldown())?.expiresAt).toBe('2026-08-15T12:50:00.000Z');

      // A success after the hold expired ends the streak: the next capacity
      // stop is held for one probe again.
      clock.advanceMinutes(31);
      await runOnce('01J5Z3K9QX8F0N2B4V6C8D1E7C', 'c', {
        ok: true,
        summary: 'report',
      });
      expect(await cooldown()).toBeUndefined();
      clock.advanceMinutes(1);
      await runOnce('01J5Z3K9QX8F0N2B4V6C8D1E7D', 'd', capacity);
      expect((await cooldown())?.expiresAt).toBe('2026-08-15T13:07:00.000Z');
    });

    it('ends a capacity streak nested under an expired quota hold on success', async () => {
      const store = await makeStore();
      const clock = new TestClock(T0);
      const orchestrator = new Orchestrator(store, clock);
      await store.recordCredentialWindow({
        pipeline: 'codex',
        refreshDueAt: new Date(
          Date.parse(T0) + 8 * 24 * 60 * 60_000,
        ).toISOString(),
        observedAt: T0,
      });
      const claim = async (workId: string, hash: string) => {
        const requested = await orchestrator.request({
          taskId: { workId },
          requestId: workId,
          pipeline: 'codex',
          work: TASK_WORK,
        });
        if (isRefusal(requested)) throw new Error(requested.reason);
        const run = decidedRun(requested);
        await store.enqueueRun({ runId: run.runId, now: clock.now() });
        await orchestrator.confirmDispatch(run.runId);
        const claimed = await store.claimQueuedRun({
          pipelines: ['codex'],
          now: clock.now(),
          claimedBy: `runner-${hash}`,
          claimedBySubject: 'executor@example.com',
          tokenHash: hash.repeat(64),
        });
        expect(claimed?.runId).toBe(run.runId);
        return run.runId;
      };
      const report = async (
        runId: string,
        hash: string,
        result: { ok: boolean; summary: string; message?: string },
      ) => {
        const reported = await orchestrator.report(
          runId,
          result,
          hash.repeat(64),
        );
        if (isRefusal(reported)) throw new Error(reported.reason);
      };
      const cooldown = async () =>
        (
          await store.readQueueAdmissionStatus({
            pipelines: ['codex'],
            now: clock.now(),
          })
        ).providers[0]?.cooldown;
      const capacity = { ok: false, summary: 'provider-capacity' };

      // Two runs claimed before any hold: a capacity stop holds Codex until
      // 12:15, then a probeable quota stop holds it until 12:16 and keeps the
      // capacity hold nested under it.
      const first = await claim('01J5Z3K9QX8F0N2B4V6C8D1E8A', 'a');
      const second = await claim('01J5Z3K9QX8F0N2B4V6C8D1E8B', 'b');
      await report(first, 'a', capacity);
      clock.advanceMinutes(1);
      await report(second, 'b', {
        ok: false,
        summary: 'provider-limit',
        message:
          "Provider quota or usage limit reached. The provider stopped this round before its final message; retained provider failure events: You've hit your usage limit.",
      });
      expect((await cooldown())?.expiresAt).toBe('2026-08-15T12:16:00.000Z');

      // Both holds expire on their own; a success then ends the streak, so
      // the next capacity stop is held for one probe, not doubled.
      clock.advanceMinutes(16);
      await report(await claim('01J5Z3K9QX8F0N2B4V6C8D1E8C', 'c'), 'c', {
        ok: true,
        summary: 'report',
      });
      expect(await cooldown()).toBeUndefined();
      clock.advanceMinutes(1);
      await report(
        await claim('01J5Z3K9QX8F0N2B4V6C8D1E8D', 'd'),
        'd',
        capacity,
      );
      expect((await cooldown())?.expiresAt).toBe('2026-08-15T12:33:00.000Z');
    });

    it('ends a provider hold early only when the provider reports quota again', async () => {
      const store = await makeStore();
      const clock = new TestClock(T0);
      const orchestrator = new Orchestrator(store, clock);
      await store.recordCredentialWindow({
        pipeline: 'codex',
        refreshDueAt: new Date(
          Date.parse(T0) + 8 * 24 * 60 * 60_000,
        ).toISOString(),
        observedAt: T0,
      });
      const enqueueCodex = async (workId: string) => {
        const requested = await orchestrator.request({
          taskId: { workId },
          requestId: workId,
          pipeline: 'codex',
          work: TASK_WORK,
        });
        if (isRefusal(requested)) throw new Error(requested.reason);
        const run = decidedRun(requested);
        await store.enqueueRun({ runId: run.runId, now: clock.now() });
        await orchestrator.confirmDispatch(run.runId);
        return run;
      };
      const claim = (hash: string) =>
        store.claimQueuedRun({
          pipelines: ['codex'],
          now: clock.now(),
          claimedBy: `runner-${hash}`,
          claimedBySubject: 'executor@example.com',
          tokenHash: hash.repeat(64),
        });
      const limited = await enqueueCodex('01J5Z3K9QX8F0N2B4V6C8D1E6A');
      const replacement = await enqueueCodex('01J5Z3K9QX8F0N2B4V6C8D1E6B');
      const waiting = await enqueueCodex('01J5Z3K9QX8F0N2B4V6C8D1E6C');
      expect((await claim('a'))?.runId).toBe(limited.runId);
      expect((await claim('b'))?.runId).toBe(replacement.runId);
      const reported = await orchestrator.report(
        limited.runId,
        {
          ok: false,
          summary: 'provider-limit',
          message:
            'Provider quota or usage limit reached. The provider stopped this round before its final message; retained provider failure events: ' +
            "You've hit your usage limit. Try again at Aug 18th, 2026 12:00 PM (UTC).",
        },
        'a'.repeat(64),
      );
      if (isRefusal(reported)) throw new Error(reported.reason);

      expect(
        await orchestrator.endProviderHoldWhenQuotaReturns(
          'codex',
          async () => false,
        ),
      ).toBe(false);
      expect(await claim('c')).toBeUndefined();

      // A shorter reset reported during the probe must invalidate it even
      // when both reports share the same timestamp.
      expect(
        await orchestrator.endProviderHoldWhenQuotaReturns(
          'codex',
          async () => {
            const result = await orchestrator.report(
              replacement.runId,
              {
                ok: false,
                summary: 'provider-limit',
                message:
                  'Provider quota or usage limit reached. The provider stopped this round before its final message; retained provider failure events: ' +
                  "You've hit your usage limit. Try again at Aug 17th, 2026 12:00 PM (UTC).",
              },
              'b'.repeat(64),
            );
            if (isRefusal(result)) throw new Error(result.reason);
            return true;
          },
        ),
      ).toBe(false);
      expect(await claim('c')).toBeUndefined();

      const status = await store.readQueueAdmissionStatus({
        pipelines: ['codex'],
        now: clock.now(),
      });
      expect(status.providers[0]?.cooldown?.expiresAt).toBe(
        '2026-08-18T12:00:00.000Z',
      );

      // A new probe can clear the replacement hold before it expires.
      expect(
        await orchestrator.endProviderHoldWhenQuotaReturns(
          'codex',
          async () => true,
        ),
      ).toBe(true);
      expect((await claim('c'))?.runId).toBe(waiting.runId);

      const named = await orchestrator.report(
        waiting.runId,
        {
          ok: false,
          summary: 'provider-limit',
          message:
            'Provider quota or usage limit reached. The provider stopped this round before its final message; retained provider failure events: ' +
            'You’ve hit your usage limit for codex_other. Switch to another model now, or try again at Aug 19th, 2026 12:00 PM (UTC).',
        },
        'c'.repeat(64),
      );
      if (isRefusal(named)) throw new Error(named.reason);
      const hasQuota = vi.fn(async () => true);
      expect(
        await orchestrator.endProviderHoldWhenQuotaReturns('codex', hasQuota),
      ).toBe(false);
      expect(hasQuota).not.toHaveBeenCalled();
      const next = await enqueueCodex('01J5Z3K9QX8F0N2B4V6C8D1E6D');
      expect(await claim('d')).toBeUndefined();
      clock.advanceMinutes(4 * 24 * 60);
      expect((await claim('d'))?.runId).toBe(next.runId);
    });

    it('keeps the newest credential window observation', async () => {
      const store = await makeStore();
      const window = (observedAt: string, refreshDueAt: string) => ({
        pipeline: 'codex',
        refreshDueAt,
        observedAt,
      });
      await store.recordCredentialWindow(
        window('2026-08-15T12:05:00.000Z', '2026-08-25T00:00:00.000Z'),
      );
      await store.recordCredentialWindow(
        window('2026-08-15T12:00:00.000Z', '2026-08-16T00:00:00.000Z'),
      );
      expect(await store.readCredentialWindow('codex')).toEqual(
        window('2026-08-15T12:05:00.000Z', '2026-08-25T00:00:00.000Z'),
      );
    });

    it('coalesces source revisions durably and fences stale publication across clients', async () => {
      const store = await makeStore();
      const clock = new TestClock(T0);
      const first = new Orchestrator(store, clock);
      const second = new Orchestrator(store, clock);
      const taskId = { workId: '01J5Z3K9QX8F0N2B4V6C8D1E3G' };
      const request = (owner: Orchestrator, key: string) =>
        owner.request({
          taskId,
          requestId: key,
          pipeline: 'opencode',
          params: { mode: 'implement' },
          work: TASK_WORK,
          sourceRevision: { key, input: { context: key } },
        });
      const a = await request(first, 'a');
      if (isRefusal(a)) throw new Error(a.reason);
      const runA = decidedRun(a);
      await store.enqueueRun({ runId: runA.runId, now: T0 });
      await first.confirmDispatch(runA.runId);
      const claimed = await store.claimQueuedRun({
        pipelines: ['opencode'],
        now: T0,
        claimedBy: 'summary',
        claimedBySubject: 'executor@example.com',
        tokenHash: 'a'.repeat(64),
      });
      expect(claimed?.runId).toBe(runA.runId);
      await request(second, 'b');
      await request(first, 'c');
      expect(await request(second, 'b')).toMatchObject({
        refused: true,
        reason: 'duplicate-request',
      });
      const done = await first.report(
        runA.runId,
        { ok: true, message: 'obsolete' },
        'a'.repeat(64),
      );
      if (isRefusal(done)) throw new Error(done.reason);
      expect(done.run?.result).toEqual({
        ok: true,
        summary: 'superseded',
        message: 'obsolete',
      });
      expect(done.additionalRuns).toHaveLength(1);
      expect(done.additionalRuns?.[0]?.sourceRevision).toEqual({
        key: 'c',
        input: { context: 'c' },
      });
      expect(done.additionalRuns?.[0]?.params).toEqual({ mode: 'implement' });
      const history = await store.listRuns(taskId);
      expect(history.map((run) => run.sourceRevision?.key)).toEqual(['a', 'c']);
      expect((await store.readTask(taskId))?.task.activeRunId).toBe(
        done.additionalRuns?.[0]?.runId,
      );
      expect(await request(second, 'a')).toMatchObject({
        refused: true,
        reason: 'duplicate-request',
      });
    });

    it('releases a superseded claim by admitting the desired revision in the same transaction', async () => {
      const store = await makeStore();
      const clock = new TestClock(T0);
      const orchestrator = new Orchestrator(store, clock);
      const taskId = { workId: '01J5Z3K9QX8F0N2B4V6C8D1E3H' };
      const request = (key: string) =>
        orchestrator.request({
          taskId,
          requestId: key,
          pipeline: 'opencode',
          work: TASK_WORK,
          sourceRevision: { key, input: { context: key } },
        });
      const a = await request('a');
      if (isRefusal(a)) throw new Error(a.reason);
      const runA = decidedRun(a);
      await store.enqueueRun({ runId: runA.runId, now: T0 });
      const claim = {
        pipelines: ['opencode'],
        now: T0,
        claimedBy: 'summary',
        claimedBySubject: 'executor@example.com',
        tokenHash: 'a'.repeat(64),
      };
      expect((await store.claimQueuedRun(claim))?.runId).toBe(runA.runId);
      // Admission while A is claimed only records B as desired.
      await request('b');
      expect((await store.readTask(taskId))?.task.activeRunId).toBe(runA.runId);
      expect(
        await store.releaseQueuedRunClaim({
          runId: runA.runId,
          claimedBy: claim.claimedBy,
          tokenHash: claim.tokenHash,
          now: T0,
          deferredUntil: '2026-08-15T12:10:00.000Z',
        }),
      ).toBe(true);
      expect(await store.readRun(runA.runId)).toMatchObject({
        state: 'canceled',
      });
      const history = await store.listRuns(taskId);
      expect(history.map((run) => run.sourceRevision?.key)).toEqual(['a', 'b']);
      const successor = history[1];
      expect(successor).toMatchObject({ state: 'pending', revisionAttempt: 1 });
      expect(successor?.queue?.deferredUntil).toBeUndefined();
      expect((await store.readTask(taskId))?.task.activeRunId).toBe(
        successor?.runId,
      );
      // The released claim no longer owns anything.
      expect(
        await store.releaseQueuedRunClaim({
          runId: runA.runId,
          claimedBy: claim.claimedBy,
          tokenHash: claim.tokenHash,
          now: T0,
        }),
      ).toBe(false);
    });

    it('retries a lost read-only claw round under the finite budget, but never an effectful recipe', async () => {
      for (const [pipeline, retried] of [
        ['claw-investigator', 1],
        ['goose', 0],
      ] as const) {
        const store = await makeStore();
        const clock = new TestClock(T0);
        const orchestrator = new Orchestrator(store, clock);
        const taskId = {
          workId:
            pipeline === 'goose'
              ? '01J5Z3K9QX8F0N2B4V6C8D1E4A'
              : '01J5Z3K9QX8F0N2B4V6C8D1E4B',
        };
        const admitted = await orchestrator.request({
          taskId,
          requestId: 'question',
          pipeline,
          work: TASK_WORK,
          sourceRevision: {
            key: 'question',
            input: { agent: 'jlapenna/homelab/investigator', message: 'why?' },
          },
        });
        if (isRefusal(admitted)) throw new Error(admitted.reason);
        clock.advanceMinutes(121);
        const swept = await orchestrator.sweepExpired();
        expect(swept.lost).toHaveLength(1);
        expect(swept.retried).toHaveLength(retried);
        const failure =
          retried === 0
            ? undefined
            : await orchestrator.report(swept.retried[0]!.newRunId, {
                ok: false,
                summary: 'runner-failed',
              });
        if (failure !== undefined) {
          if (isRefusal(failure)) throw new Error(failure.reason);
          // A failed read-only attempt also retries, within the same budget.
          expect(failure.additionalRuns).toHaveLength(1);
          expect(failure.additionalRuns?.[0]?.revisionAttempt).toBe(3);
        }
      }
    });

    it('settles a setup-failed or claw capacity round once and replays any other failed attempt within the budget', async () => {
      const claw = 'claw-investigator';
      const cases = [
        {
          summary: 'setup-failed',
          retry: undefined,
          attempts: 1,
          pipeline: claw,
        },
        {
          summary: 'runner-failed',
          retry: undefined,
          attempts: 3,
          pipeline: claw,
        },
        {
          summary: 'runner-failed',
          retry: 'terminal',
          attempts: 1,
          pipeline: claw,
        },
        // A claw round's unreachable model backend: the capacity hold, not a
        // replay. Any other pipeline's capacity stop keeps its replays.
        {
          summary: 'provider-capacity',
          retry: undefined,
          attempts: 1,
          pipeline: claw,
        },
        {
          summary: 'provider-capacity',
          retry: undefined,
          attempts: 3,
          pipeline: 'opencode',
        },
      ] as const;
      for (const [
        index,
        { summary, retry, attempts, pipeline },
      ] of cases.entries()) {
        const store = await makeStore();
        const orchestrator = new Orchestrator(store, new TestClock(T0));
        const taskId = { workId: `01J5Z3K9QX8F0N2B4V6C8D1E5${index}` };
        const admitted = await orchestrator.request({
          taskId,
          requestId: 'question',
          pipeline,
          work: TASK_WORK,
          sourceRevision: {
            key: 'question',
            input: {
              agent: 'jlapenna/homelab/investigator',
              message: 'why?',
              ...(retry === undefined ? {} : { retry }),
            },
          },
        });
        if (isRefusal(admitted)) throw new Error(admitted.reason);
        let runId: string | undefined = decidedRun(admitted).runId;
        const seen: number[] = [];
        while (runId !== undefined) {
          const failed = await orchestrator.report(runId, {
            ok: false,
            summary,
          });
          if (isRefusal(failed)) throw new Error(failed.reason);
          seen.push(failed.run?.revisionAttempt ?? 1);
          runId = failed.additionalRuns?.[0]?.runId;
        }
        expect(seen).toEqual(
          Array.from({ length: attempts }, (_, at) => at + 1),
        );
        const history = await store.listRuns(taskId);
        expect(history).toHaveLength(attempts);
        expect(history.every((run) => run.result?.summary === summary)).toBe(
          true,
        );
        expect((await store.readTask(taskId))?.task.activeRunId).toBe(
          undefined,
        );
      }
    });

    it('charges failures and losses to the same agent job attempt budget', async () => {
      const store = await makeStore();
      const clock = new TestClock(T0);
      const orchestrator = new Orchestrator(store, clock);
      const taskId = { workId: '01J5Z3K9QX8F0N2B4V6C8D1E4B' };
      const admitted = await orchestrator.request({
        taskId,
        requestId: 'plan',
        pipeline: 'claw-default',
        work: TASK_WORK,
        params: { mode: 'claw', maxAttempts: '2' },
        sourceRevision: { key: 'plan', input: { message: 'Plan' } },
      });
      if (isRefusal(admitted)) throw new Error(admitted.reason);
      const failed = await orchestrator.report(decidedRun(admitted).runId, {
        ok: false,
        summary: 'runner-failed',
      });
      if (isRefusal(failed)) throw new Error(failed.reason);
      expect(failed.additionalRuns?.[0]?.revisionAttempt).toBe(2);
      clock.advanceMinutes(121);
      expect((await orchestrator.sweepExpired()).retried).toHaveLength(0);
      expect((await store.readTask(taskId))?.derived?.state).toBe('failed');
    });

    it('never reruns a lost round its admission marked retry: terminal', async () => {
      const store = await makeStore();
      const clock = new TestClock(T0);
      const orchestrator = new Orchestrator(store, clock);
      const admitted = await orchestrator.request({
        taskId: { workId: '01J5Z3K9QX8F0N2B4V6C8D1E4C' },
        requestId: 'round',
        pipeline: 'claw-homelab-ops',
        params: { mode: 'claw' },
        work: TASK_WORK,
        sourceRevision: {
          key: 'round',
          input: { message: 'fix it', retry: 'terminal' },
        },
      });
      if (isRefusal(admitted)) throw new Error(admitted.reason);
      clock.advanceMinutes(121);
      const swept = await orchestrator.sweepExpired();
      expect(swept.lost).toHaveLength(1);
      expect(swept.retried).toHaveLength(0);
    });

    it('still advances a newer round admitted behind a lost terminal round', async () => {
      const store = await makeStore();
      const clock = new TestClock(T0);
      const orchestrator = new Orchestrator(store, clock);
      const taskId = { workId: '01J5Z3K9QX8F0N2B4V6C8D1E4D' };
      const round = (key: string) => ({
        taskId,
        requestId: key,
        pipeline: 'claw-homelab-ops',
        params: { mode: 'claw' },
        work: TASK_WORK,
        sourceRevision: {
          key,
          input: { message: key, retry: 'terminal' },
        },
      });
      const first = await orchestrator.request(round('round-a'));
      if (isRefusal(first)) throw new Error(first.reason);
      // Round A is claimed, so round B is admitted behind it as the desired
      // revision rather than replacing a queued run.
      const runA = decidedRun(first);
      await store.enqueueRun({ runId: runA.runId, now: T0 });
      await orchestrator.confirmDispatch(runA.runId);
      expect(
        (
          await store.claimQueuedRun({
            pipelines: ['claw-homelab-ops'],
            now: T0,
            claimedBy: 'zone',
            claimedBySubject: 'zone@example.com',
            tokenHash: 'b'.repeat(64),
          })
        )?.runId,
      ).toBe(runA.runId);
      const second = await orchestrator.request(round('round-b'));
      if (isRefusal(second)) throw new Error(second.reason);
      clock.advanceMinutes(121);
      const swept = await orchestrator.sweepExpired();
      expect(swept.lost).toHaveLength(1);
      const active = await store.readActiveRun(taskId);
      expect(active?.sourceRevision?.key).toBe('round-b');
    });

    it('finishes a source revision after its finite failed model attempts', async () => {
      const store = await makeStore();
      const orchestrator = new Orchestrator(store, new TestClock(T0));
      const taskId = { workId: '01J5Z3K9QX8F0N2B4V6C8D1E3H' };
      const admitted = await orchestrator.request({
        taskId,
        requestId: 'input',
        pipeline: 'inbox-summary',
        work: TASK_WORK,
        sourceRevision: { key: 'input', input: { context: 'input' } },
      });
      if (isRefusal(admitted)) throw new Error(admitted.reason);
      let run = decidedRun(admitted);
      for (let attempt = 1; attempt <= 3; attempt++) {
        const result = await orchestrator.report(run.runId, {
          ok: false,
          summary: 'summary-unavailable',
        });
        if (isRefusal(result)) throw new Error(result.reason);
        expect(result.run?.result?.ok).toBe(false);
        if (attempt < 3) {
          expect(result.additionalRuns).toHaveLength(1);
          const successor = result.additionalRuns?.[0];
          if (successor === undefined) throw new Error('Missing retry');
          run = successor;
          expect(run.sourceRevision?.key).toBe('input');
        } else expect(result.task.activeRunId).toBeUndefined();
      }
      expect(await store.listRuns(taskId)).toHaveLength(3);
    });

    it('atomically admits publication and fences a finished report with ordered source invalidation', async () => {
      const store = await makeStore();
      const clock = new TestClock(T0);
      const orchestrator = new Orchestrator(store, clock);
      const taskId = { workId: '01J5Z3K9QX8F0N2B4V6C8D1E3G' };
      const admitted = await orchestrator.request({
        taskId,
        requestId: 'triage',
        pipeline: 'opencode',
        params: { mode: 'implement' },
        work: TASK_WORK,
        sourceRevision: {
          key: 'triage',
          input: { issue: 1 },
          observedAt: { github: T0 },
        },
      });
      if (isRefusal(admitted)) throw new Error(admitted.reason);
      const runId = decidedRun(admitted).runId;
      await orchestrator.report(
        runId,
        { ok: true, summary: 'report', message: '{}' },
        undefined,
        undefined,
        undefined,
        true,
      );
      expect((await store.readRun(runId))?.triagePublication?.state).toBe(
        'pending',
      );
      const publication = (await claimOutbox(store, T0)).filter(
        (entry) => entry.kind === 'publish-triage',
      );
      expect(publication).toHaveLength(1);
      expect(publication[0]?.runId).toBe(runId);
      await orchestrator.report(
        runId,
        { ok: true, summary: 'report' },
        undefined,
        undefined,
        undefined,
        true,
      );
      expect(await claimOutbox(store, T0)).toHaveLength(0);
      await orchestrator.invalidateSource(runId, { github: T0 });
      expect((await store.readRun(runId))?.triagePublication?.state).toBe(
        'pending',
      );
      clock.advanceMinutes(1);
      await orchestrator.invalidateSource(runId, { github: clock.now() });
      expect((await store.readRun(runId))?.triagePublication?.state).toBe(
        'superseded',
      );
      expect(
        (await store.readTask(taskId))?.task.desiredRevision,
      ).toBeUndefined();
      expect((await store.readTask(taskId))?.task.closedAt).toBeUndefined();
      clock.advanceMinutes(1);
      const resumed = await orchestrator.request({
        taskId,
        requestId: 'eligible-again',
        pipeline: 'opencode',
        params: { mode: 'implement' },
        sourceRevision: {
          key: 'eligible-again',
          input: { issue: 1 },
          observedAt: { github: clock.now() },
        },
      });
      expect(isRefusal(resumed)).toBe(false);
      expect((await store.listRuns(taskId)).length).toBe(2);
    });

    it('retains a claimed invalidated source until loss settlement without admitting a retry', async () => {
      const store = await makeStore();
      const clock = new TestClock(T0);
      const orchestrator = new Orchestrator(store, clock);
      const taskId = { workId: '01J5Z3K9QX8F0N2B4V6C8D1E3G' };
      const admitted = await orchestrator.request({
        taskId,
        requestId: 'triage',
        pipeline: 'opencode',
        work: TASK_WORK,
        sourceRevision: {
          key: 'triage',
          input: { issue: 1 },
          observedAt: { github: T0 },
        },
      });
      if (isRefusal(admitted)) throw new Error(admitted.reason);
      const runId = decidedRun(admitted).runId;
      await store.enqueueRun({ runId, now: T0 });
      await orchestrator.confirmDispatch(runId);
      await store.claimQueuedRun({
        pipelines: ['opencode'],
        now: T0,
        claimedBy: 'triage',
        claimedBySubject: 'executor@example.com',
        tokenHash: 'a'.repeat(64),
      });
      clock.advanceMinutes(1);
      await orchestrator.invalidateSource(runId, { github: clock.now() });
      expect((await store.readTask(taskId))?.task.activeRunId).toBe(runId);
      expect((await store.readRun(runId))?.queue?.state).toBe('claimed');
      clock.advanceMinutes(121);
      expect((await orchestrator.sweepExpired()).retried).toHaveLength(0);
      expect(await store.listRuns(taskId)).toHaveLength(1);
      expect((await store.readTask(taskId))?.task.activeRunId).toBeUndefined();
    });

    async function fixture() {
      const clock = new TestClock(T0);
      const store = await makeStore();
      const orchestrator = new Orchestrator(store, clock);
      return { clock, store, orchestrator };
    }

    describe('bounded lifecycle observations', () => {
      it('reads durable identities once across replay, claims and outbox settlement without changing them', async () => {
        const { store, orchestrator, clock } = await fixture();
        const first = await started(orchestrator);
        await orchestrator.request({
          taskId: TASK,
          requestId: 'req-1',
          pipeline: 'claude',
        });
        await store.enqueueRun({ runId: first.run.runId, now: T0 });
        clock.advanceMinutes(1);
        const claimed = await store.claimQueuedRun({
          pipelines: ['claude'],
          now: clock.now(),
          claimedBy: 'fixture',
          claimedBySubject: 'executor@example.com',
          tokenHash: 'a'.repeat(64),
        });
        expect(claimed?.runId).toBe(first.run.runId);
        const leased = onlyClaim(await claimOutbox(store, clock.now()));
        await store.settleOutbox({
          entryId: leased.entryId,
          claimId: leased.claimId,
          state: 'failed',
          now: clock.now(),
          deliveryFailures: 3,
        });
        const read = { since: T0, until: clock.now() };
        const before = await store.readRun(first.run.runId);
        const records = await store.readLifecycleMetricRecords(read);
        expect(records.complete).toBe(true);
        expect(records.recentRuns).toHaveLength(1);
        expect(records.liveRuns).toHaveLength(1);
        expect(records.outstandingOutbox).toMatchObject([
          { state: 'failed', deliveryFailures: 3, attempts: 1 },
        ]);
        const text = (await lifecycleMetricSnapshot(records, clock.now()))
          .prometheus;
        expect(text).toContain(
          'lcars_product_admitted_window{pipeline="claude"} 1\n',
        );
        expect(text).toContain(
          'lcars_product_claims_window{pipeline="claude"} 1\n',
        );
        expect(text).toContain(
          'lcars_product_outbox_entries{kind="dispatch-run",state="failed"} 1\n',
        );
        expect(await store.readLifecycleMetricRecords(read)).toEqual(records);
        expect(await store.readRun(first.run.runId)).toEqual(before);
      });
      it('reads every record of each feed and rejects inverted windows', async () => {
        const { store, orchestrator } = await fixture();
        await started(orchestrator);
        await orchestrator.request({
          taskId: { repo: 'octo/example', issue: 8 },
          requestId: 'another',
          pipeline: 'codex',
          work: TASK_WORK,
        });
        const records = await store.readLifecycleMetricRecords({
          since: T0,
          until: T0,
        });
        expect(records.complete).toBe(true);
        expect(records.recentRuns).toHaveLength(2);
        expect(records.liveRuns).toHaveLength(2);
        expect(records.outstandingOutbox).toHaveLength(2);
        await expect(
          store.readLifecycleMetricRecords({
            since: '2026-08-15T12:00:00.001Z',
            until: '2026-08-15T12:00:00.000Z',
          }),
        ).rejects.toThrow('Invalid lifecycle metric read bounds');
      });

      it('keeps old live/dead-letter inventory but excludes old completions and done outbox entries', async () => {
        const { store, orchestrator, clock } = await fixture();
        const first = await started(orchestrator);
        const leased = onlyClaim(await claimOutbox(store, T0));
        await store.settleOutbox({
          entryId: leased.entryId,
          claimId: leased.claimId,
          state: 'done',
          now: T0,
        });
        clock.advanceMinutes(120);
        const records = await store.readLifecycleMetricRecords({
          since: clock.now(),
          until: clock.now(),
        });
        expect(records.complete).toBe(true);
        expect(records.recentRuns).toEqual([]);
        expect(records.liveRuns.map((run) => run.runId)).toEqual([
          first.run.runId,
        ]);
        expect(records.outstandingOutbox).toEqual([]);
      });
    });

    it('keeps an event that arrives during a run and resumes the Work once after it settles (#3570)', async () => {
      const { store, orchestrator } = await fixture();
      const work = { workId: '01J5Z3K9QX8F0N2B4V6C8D1E3G' };
      const first = await orchestrator.request({
        taskId: work,
        requestId: 'req-1',
        pipeline: 'claude',
        work: TASK_WORK,
        params: { mode: 'implement' },
      });
      if (isRefusal(first)) throw new Error(first.reason);
      const event = { deliveryId: 'sub:ev-1', notice: '[lcars-event] done' };
      expect(isRefusal(await orchestrator.queueEventResume(work, event))).toBe(
        false,
      );
      expect(await orchestrator.queueEventResume(work, event)).toMatchObject({
        refused: true,
        reason: 'duplicate-request',
      });
      const waiting = (await store.readTask(work))?.task.eventResumes;
      expect(waiting).toMatchObject({
        received: 1,
        admitted: 0,
        pending: [{ seq: 1, deliveryId: 'sub:ev-1' }],
        recent: ['sub:ev-1'],
      });

      const settled = await orchestrator.report(decidedRun(first).runId, {
        ok: true,
        summary: 'park',
      });
      if (isRefusal(settled)) throw new Error(settled.reason);
      const entries = await claimOutbox(store, T0, 20);
      expect(entries.filter((entry) => entry.kind === 'event-resume')).toEqual([
        expect.objectContaining({
          entryId: `event-resume/${decidedRun(first).runId}`,
        }),
      ]);

      const admit = () =>
        orchestrator.admitEventResume({
          taskId: work,
          requestId: eventResumeRequestId(1),
          pipeline: 'claude',
        });
      const resumed = await admit();
      if (isRefusal(resumed)) throw new Error(resumed.reason);
      expect(decidedRun(resumed)).toMatchObject({
        requestSource: 'event',
        params: { mode: 'event', eventNotice: '[lcars-event] done' },
      });
      expect(await admit()).toMatchObject({
        refused: true,
        reason: 'duplicate-request',
        existingRun: expect.objectContaining({
          runId: decidedRun(resumed).runId,
        }),
      });
      expect((await store.readTask(work))?.task.eventResumes).toMatchObject({
        admitted: 1,
        pending: [],
      });
    });

    describe('the per-task mutex', () => {
      it('serializes paused approval publication with signed manual review admission on the same head', async () => {
        const { store, orchestrator } = await fixture();
        const head = 'a'.repeat(40);
        const request = (deliveryId: string) =>
          orchestrator.request({
            taskId: TASK,
            requestId: deliveryId,
            pipeline: 'claude',
            work: TASK_WORK,
            params: { mode: 'review', reviewHead: head },
            operatorReviewRequest: {
              head,
              label: 'review',
              actor: 'octo',
              deliveryId,
            },
          });
        const [claimed, manual] = await Promise.all([
          store.claimPausedApproval(TASK, head),
          request('first'),
        ]);
        expect(claimed).toBe(isRefusal(manual));
        if (!isRefusal(manual)) {
          expect(await store.claimPausedApproval(TASK, head)).toBe(false);
          await orchestrator.report(decidedRun(manual).runId, { ok: true });
          expect(await store.claimPausedApproval(TASK, head)).toBe(true);
        }
        await expect(request('while-publishing')).resolves.toMatchObject({
          refused: true,
          reason: 'task-busy',
        });
        expect(await store.pendingPausedApproval(TASK, head)).toBe(true);
        await store.finishPausedApproval(TASK, head, 42);
        expect(await store.claimPausedApproval(TASK, head)).toBe(false);
        expect(await store.pendingPausedApproval(TASK, head)).toBe(false);
        await expect(request('while-publishing')).resolves.toMatchObject({
          refused: true,
          reason: 'task-busy',
        });
        expect(isRefusal(await request('fresh-add'))).toBe(false);
      });

      it('starts a run, takes the lock, and enqueues its dispatch', async () => {
        const { store, orchestrator } = await fixture();
        const outcome = await started(orchestrator);
        expect(outcome.run.state).toBe('pending');
        expect(outcome.task.activeRunId).toBe(outcome.run.runId);
        expect(await store.readActiveRun(TASK)).toMatchObject({
          runId: outcome.run.runId,
        });
      });

      it('refuses a second request while a run is live', async () => {
        const { orchestrator } = await fixture();
        await started(orchestrator, 'req-1');
        const second = await orchestrator.request({
          taskId: TASK,
          requestId: 'req-2',
          pipeline: 'claude',
        });
        expect(second).toMatchObject({ refused: true, reason: 'task-busy' });
      });

      it('maps a retried request to the existing run instead of a new one', async () => {
        const { orchestrator } = await fixture();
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

      it('durably binds only the first source request to a canonical identity', async () => {
        const { store, orchestrator } = await fixture();
        const canonical = await started(orchestrator, 'canonical-request');
        await orchestrator.report(canonical.run.runId, { ok: true });
        const requestBinding = {
          bindingKey: 'shared-intake-binding',
          canonicalRequestId: 'canonical-request',
        } as const;
        const firstDelivery = await orchestrator.request({
          taskId: TASK,
          requestId: 'first-source-delivery',
          pipeline: 'claude',
          requestBinding,
        });
        expect(firstDelivery).toMatchObject({
          refused: true,
          reason: 'duplicate-request',
          existingRun: expect.objectContaining({ runId: canonical.run.runId }),
        });

        const retry = await orchestrator.request({
          taskId: TASK,
          requestId: 'first-source-delivery',
          pipeline: 'claude',
          requestBinding,
        });
        expect(retry).toMatchObject({
          refused: true,
          reason: 'duplicate-request',
          existingRun: expect.objectContaining({ runId: canonical.run.runId }),
        });

        const laterDelivery = await orchestrator.request({
          taskId: TASK,
          requestId: 'later-source-delivery',
          pipeline: 'claude',
          requestBinding,
        });
        expect(laterDelivery).toMatchObject({
          run: expect.objectContaining({
            requestId: 'later-source-delivery',
          }),
        });
        expect(await store.listRuns(TASK)).toHaveLength(2);
      });

      it('atomically converges a canonical writer and first bound source', async () => {
        const { store, orchestrator } = await fixture();
        const requestBinding = {
          bindingKey: 'concurrent-shared-intake-binding',
          canonicalRequestId: 'canonical-request',
        } as const;
        const [canonical, firstSource] = await Promise.all([
          orchestrator.request({
            taskId: TASK,
            requestId: 'canonical-request',
            pipeline: 'claude',
            work: TASK_WORK,
          }),
          orchestrator.request({
            taskId: TASK,
            requestId: 'first-source-delivery',
            pipeline: 'claude',
            work: TASK_WORK,
            requestBinding,
          }),
        ]);
        const outcomes = [canonical, firstSource];
        expect(outcomes.filter((outcome) => !isRefusal(outcome))).toHaveLength(
          1,
        );
        expect(
          outcomes.filter(
            (outcome) =>
              isRefusal(outcome) && outcome.reason === 'duplicate-request',
          ),
        ).toHaveLength(1);
        expect(await store.listRuns(TASK)).toHaveLength(1);
      });

      it('atomically maps overlapping same-id requests to the sole run', async () => {
        const { store, orchestrator } = await fixture();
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
          (outcome) =>
            isRefusal(outcome) && outcome.reason === 'duplicate-request',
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

      it('atomically replaces one queued generation under overlapping provider switches', async () => {
        const { store, orchestrator } = await fixture();
        const { run } = await started(orchestrator);
        await store.enqueueRun({ runId: run.runId, now: T0 });
        await orchestrator.confirmDispatch(run.runId);
        const request = (requestId: string) =>
          orchestrator.request({
            taskId: TASK,
            requestId,
            pipeline: 'opencode',
            replaceQueuedRunId: run.runId,
          });
        const outcomes = await Promise.all([
          request('switch-a'),
          request('switch-b'),
        ]);
        const accepted = outcomes.find((outcome) => !isRefusal(outcome));
        if (accepted === undefined || isRefusal(accepted))
          throw new Error('expected a replacement');
        expect(outcomes.filter(isRefusal)).toEqual([
          expect.objectContaining({ reason: 'stale-lease' }),
        ]);
        expect(await store.readRun(run.runId)).toMatchObject({
          state: 'canceled',
          queue: { state: 'retired' },
        });
        expect(await store.readTask(TASK)).toMatchObject({
          task: {
            activeRunId: decidedRun(accepted).runId,
            runCount: 2,
            work: TASK_WORK,
          },
        });
        expect(await store.listRuns(TASK)).toHaveLength(2);
        expect(await request(decidedRun(accepted).requestId)).toMatchObject({
          refused: true,
          reason: 'duplicate-request',
          existingRun: { runId: decidedRun(accepted).runId },
        });
      });

      it('atomically orders label handoffs, preserves Work and prevents the old provider claim', async () => {
        const { store, orchestrator, clock } = await fixture();
        const { run } = await started(orchestrator);
        await store.enqueueRun({ runId: run.runId, now: T0 });
        await orchestrator.confirmDispatch(run.runId);
        clock.advanceMinutes(1);
        // This store fixture owns opaque Work admitted on Claude, just as the
        // GitHub adapter decodes its immutable Work inside the transaction.
        const switchProvider = () =>
          orchestrator.request({
            taskId: TASK,
            requestId: 'label-switch',
            pipeline: 'opencode',
            pipelineForStoredTask: () => 'claude',
            labelProviderRequest: {
              requestedAt: clock.now(),
              actor: 'maintainer',
              allowProviderChange: true,
            },
          });
        const outcomes = await Promise.all([
          switchProvider(),
          switchProvider(),
        ]);
        expect(outcomes.filter(isRefusal)).toEqual([
          expect.objectContaining({ reason: 'duplicate-request' }),
        ]);
        expect(await store.readTask(TASK)).toMatchObject({
          task: {
            work: TASK_WORK,
            runCount: 2,
            providerRouting: {
              effectivePipeline: 'opencode',
              status: 'accepted',
              fromRunId: run.runId,
            },
          },
        });
        expect(await store.readRun(run.runId)).toMatchObject({
          pipeline: 'claude',
          state: 'canceled',
          queue: { state: 'retired' },
        });
        expect(
          await store.claimQueuedRun({
            pipelines: ['claude'],
            now: clock.now(),
            claimedBy: 'executor',
            claimedBySubject: 'executor@example.com',
            tokenHash: 'a'.repeat(64),
          }),
        ).toBeUndefined();
        expect(
          await orchestrator.request({
            taskId: TASK,
            requestId: 'older-label',
            pipeline: 'claude',
            pipelineForStoredTask: () => 'claude',
            labelProviderRequest: {
              requestedAt: T0,
              actor: 'maintainer',
              allowProviderChange: true,
            },
          }),
        ).toMatchObject({ reason: 'stale-provider-request' });
        expect(await store.listRuns(TASK)).toHaveLength(2);
      });

      it('retains an equal-clock label refusal across settlement and replay', async () => {
        const { store, orchestrator, clock } = await fixture();
        const { run } = await started(orchestrator);
        clock.advanceMinutes(1);
        const request = (requestId: string) =>
          orchestrator.request({
            taskId: TASK,
            requestId,
            pipeline: 'claude',
            pipelineForStoredTask: () => 'claude',
            labelProviderRequest: {
              requestedAt: clock.now(),
              actor: 'maintainer',
              allowProviderChange: true,
            },
          });
        expect(await request('busy-a')).toMatchObject({
          task: { providerRouting: { requestId: 'busy-a', status: 'refused' } },
        });
        expect(await request('busy-b')).toMatchObject({
          reason: 'stale-provider-request',
        });
        await orchestrator.report(run.runId, { ok: true });
        expect(await request('busy-a')).toMatchObject({
          task: { providerRouting: { requestId: 'busy-a', status: 'refused' } },
          outbox: [],
        });
        expect(await store.listRuns(TASK)).toHaveLength(1);
      });

      it('refuses a running claimed attempt before a label successor', async () => {
        const { store, orchestrator, clock } = await fixture();
        const { run } = await started(orchestrator);
        await store.enqueueRun({ runId: run.runId, now: clock.now() });
        await orchestrator.confirmDispatch(run.runId);
        await store.claimQueuedRun({
          pipelines: ['claude'],
          now: clock.now(),
          claimedBy: 'executor',
          claimedBySubject: 'executor@example.com',
          tokenHash: 'a'.repeat(64),
        });
        clock.advanceMinutes(1);
        expect(
          await orchestrator.request({
            taskId: TASK,
            requestId: 'running-label',
            pipeline: 'opencode',
            pipelineForStoredTask: () => 'claude',
            labelProviderRequest: {
              requestedAt: clock.now(),
              actor: 'maintainer',
              allowProviderChange: true,
            },
          }),
        ).toMatchObject({
          task: {
            activeRunId: run.runId,
            providerRouting: {
              status: 'refused',
              reason: 'run-already-claimed',
            },
          },
          outbox: [],
        });
        expect(await store.listRuns(TASK)).toHaveLength(1);
        expect(await store.readRun(run.runId)).toMatchObject({
          state: 'running',
        });
      });

      it.each(['none', 'credential-operation', 'restored-credential'] as const)(
        'gates terminal claimed label successors on durable ownership evidence: %s',
        async (debt) => {
          const { store, orchestrator, clock } = await fixture();
          // Multiple legacy remnants exercise the Firestore query boundary:
          // its first claimed entry cannot mask a later retained owner.
          for (const requestId of ['legacy-first', 'legacy-second']) {
            const { run } = await started(orchestrator, requestId);
            await store.enqueueRun({ runId: run.runId, now: clock.now() });
            await store.claimQueuedRun({
              pipelines: ['claude'],
              now: clock.now(),
              claimedBy: 'executor',
              claimedBySubject: 'executor@example.com',
              tokenHash: 'a'.repeat(64),
            });
            await orchestrator.report(run.runId, { ok: true, summary: 'park' });
            clock.advanceMinutes(1);
          }
          const runs = await store.listRuns(TASK);
          const owner = runs.find((run) => run.requestId === 'legacy-second');
          if (owner === undefined) throw new Error('missing terminal owner');
          expect(owner).toMatchObject({
            state: 'finished',
            queue: { state: 'claimed' },
          });
          const writeOwner = async (run: typeof owner) => {
            const versioned = await store.readTask(TASK);
            if (versioned === undefined) throw new Error('missing task');
            await store.apply({
              expectedRevision: versioned.revision,
              decision: { task: versioned.task, run, outbox: [] },
            });
          };
          await writeOwner({
            ...owner,
            ...(debt === 'credential-operation'
              ? {
                  credentialOperation: {
                    id: 'cleanup',
                    kind: 'cleanup',
                    claimFingerprint: 'a'.repeat(64),
                    startedAt: clock.now(),
                    recoverAfter: clock.now(),
                    mutationSequence: 0,
                  },
                }
              : {}),
            ...(debt === 'restored-credential'
              ? { credentialRestoredClaimFingerprint: 'a'.repeat(64) }
              : {}),
          });
          // A newer unclaimed terminal attempt must not hide older debt either.
          const latest = await started(orchestrator, 'latest-unclaimed');
          await orchestrator.report(latest.run.runId, { ok: true });
          clock.advanceMinutes(1);
          const request = (requestId: string) =>
            orchestrator.request({
              taskId: TASK,
              requestId,
              pipeline: 'opencode',
              pipelineForStoredTask: () => 'claude',
              labelProviderRequest: {
                requestedAt: clock.now(),
                actor: 'maintainer',
                allowProviderChange: true,
              },
            });
          const result = await request('label-successor');
          // A restore receipt proves restore succeeded; it is not debt.
          if (debt !== 'credential-operation') {
            expect(result).toMatchObject({
              run: { pipeline: 'opencode' },
              task: {
                work: TASK_WORK,
                providerRouting: { status: 'accepted' },
              },
            });
          } else {
            expect(result).toMatchObject({
              task: {
                providerRouting: {
                  status: 'refused',
                  reason: 'physical-retirement-required',
                },
              },
              outbox: [],
            });
            expect(await store.listRuns(TASK)).toHaveLength(3);
            // Positive debt cleanup, followed by a fresh source clock, unlocks
            // the request without rewriting the legacy queue history.
            await writeOwner(owner);
            clock.advanceMinutes(1);
            expect(await request('label-after-cleanup')).toMatchObject({
              run: { pipeline: 'opencode' },
              task: { providerRouting: { status: 'accepted' } },
            });
          }
          expect(await store.readRun(owner.runId)).toMatchObject({
            state: 'finished',
            pipeline: 'claude',
            queue: { state: 'claimed' },
          });
        },
      );

      it('reads a claimed history longer than one datastore page before routing a label', async () => {
        const { store, orchestrator, clock } = await fixture();
        const first = await started(orchestrator);
        await store.enqueueRun({ runId: first.run.runId, now: clock.now() });
        await store.claimQueuedRun({
          pipelines: ['claude'],
          now: clock.now(),
          claimedBy: 'executor',
          claimedBySubject: 'executor@example.com',
          tokenHash: 'a'.repeat(64),
        });
        await orchestrator.report(first.run.runId, { ok: true });
        const legacy = await store.readRun(first.run.runId);
        if (legacy === undefined) throw new Error('missing legacy Run');
        // Four bounded storage transactions model a genuine long-lived Task's
        // terminal claimed history, without dispatching or retiring any worker.
        for (let start = 2; start <= 1001; start += 250) {
          const task = await store.readTask(TASK);
          if (task === undefined) throw new Error('missing Task');
          const additionalRuns = Array.from(
            { length: Math.min(250, 1002 - start) },
            (_, index) => ({
              ...legacy,
              runId: `${taskKey(TASK)}/r${start + index}`,
              requestId: `legacy-${start + index}`,
            }),
          );
          await store.apply({
            expectedRevision: task.revision,
            decision: {
              task: {
                ...task.task,
                runCount: start + additionalRuns.length - 1,
              },
              additionalRuns,
              outbox: [],
            },
          });
        }
        clock.advanceMinutes(1);
        const request = {
          taskId: TASK,
          requestId: 'long-history-label',
          pipeline: 'opencode',
          pipelineForStoredTask: () => 'claude',
          labelProviderRequest: {
            requestedAt: clock.now(),
            actor: 'maintainer',
            allowProviderChange: true,
          },
        };
        // 1,001 terminal claimed runs span more than one read page; every
        // one is inspected, none retains a physical claim, so the handoff
        // is admitted rather than refused for an incomplete inventory.
        expect(await orchestrator.request(request)).toMatchObject({
          run: { pipeline: 'opencode' },
          task: { providerRouting: { status: 'accepted' } },
        });
        expect(await store.listRuns(TASK)).toHaveLength(1002);
        expect(await store.readRun(legacy.runId)).toEqual(legacy);
      });

      it('serializes a label handoff against claim and admits a later settled legacy successor', async () => {
        const { store, orchestrator, clock } = await fixture();
        const { run } = await started(orchestrator);
        await store.enqueueRun({ runId: run.runId, now: T0 });
        await orchestrator.confirmDispatch(run.runId);
        clock.advanceMinutes(1);
        const [claim, handoff] = await Promise.all([
          store.claimQueuedRun({
            pipelines: ['claude'],
            now: clock.now(),
            claimedBy: 'executor',
            claimedBySubject: 'executor@example.com',
            tokenHash: 'a'.repeat(64),
          }),
          orchestrator.request({
            taskId: TASK,
            requestId: 'racing-label',
            pipeline: 'opencode',
            pipelineForStoredTask: () => 'claude',
            labelProviderRequest: {
              requestedAt: clock.now(),
              actor: 'maintainer',
              allowProviderChange: true,
            },
          }),
        ]);
        if (isRefusal(handoff)) throw new Error(handoff.reason);
        if (handoff.run === undefined) {
          expect(claim?.runId).toBe(run.runId);
          expect(handoff.task.providerRouting).toMatchObject({
            status: 'refused',
            reason: 'run-already-claimed',
          });
          await orchestrator.report(run.runId, { ok: true, summary: 'park' });
          clock.advanceMinutes(1);
          expect(
            await orchestrator.request({
              taskId: TASK,
              requestId: 'retained-label',
              pipeline: 'opencode',
              pipelineForStoredTask: () => 'claude',
              labelProviderRequest: {
                requestedAt: clock.now(),
                actor: 'maintainer',
                allowProviderChange: true,
              },
            }),
          ).toMatchObject({
            task: {
              providerRouting: {
                status: 'accepted',
                effectivePipeline: 'opencode',
              },
            },
            run: { pipeline: 'opencode' },
          });
          expect(await store.listRuns(TASK)).toHaveLength(2);
        } else {
          expect(claim).toBeUndefined();
          expect(handoff.run.pipeline).toBe('opencode');
          expect(await store.readRun(run.runId)).toMatchObject({
            state: 'canceled',
          });
          expect(await store.listRuns(TASK)).toHaveLength(2);
        }
      });

      it('serializes provider replacement against an executor claim', async () => {
        const { store, orchestrator } = await fixture();
        const { run } = await started(orchestrator);
        await store.enqueueRun({ runId: run.runId, now: T0 });
        await orchestrator.confirmDispatch(run.runId);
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
            requestId: 'switch',
            pipeline: 'opencode',
            replaceQueuedRunId: run.runId,
          }),
        ]);
        if (claimed !== undefined) {
          expect(claimed.runId).toBe(run.runId);
          expect(replacement).toMatchObject({
            refused: true,
            reason: 'run-already-claimed',
          });
          expect(await store.listRuns(TASK)).toHaveLength(1);
          expect(await store.readRun(run.runId)).toMatchObject({
            state: 'running',
            queue: { state: 'claimed' },
          });
        } else {
          expect(replacement).not.toHaveProperty('refused');
          expect(await store.readRun(run.runId)).toMatchObject({
            state: 'canceled',
          });
          expect(await store.listRuns(TASK)).toHaveLength(2);
        }
      });

      it('checks immutable Work within the overlapping first-request transaction', async () => {
        const { store, orchestrator } = await fixture();
        const workFor = (pipeline: 'claude' | 'codex') => ({
          spec: { title: 'immutable work', pipeline },
        });
        const request = (requestId: string, pipeline: 'claude' | 'codex') => {
          const work = workFor(pipeline);
          return orchestrator.request({
            taskId: TASK,
            requestId,
            pipeline,
            work,
            isStoredWorkCompatible: (stored) =>
              JSON.stringify(stored) === JSON.stringify(work),
          });
        };

        const [left, right] = await Promise.all([
          request('claude-first', 'claude'),
          request('codex-first', 'codex'),
        ]);
        const outcomes = [left, right];
        const accepted = outcomes.find((outcome) => !isRefusal(outcome));
        const mismatch = outcomes.find(
          (outcome) =>
            isRefusal(outcome) && outcome.reason === 'work-spec-mismatch',
        );
        if (accepted === undefined || isRefusal(accepted)) {
          throw new Error('expected one accepted request');
        }

        expect(mismatch).toMatchObject({
          refused: true,
          reason: 'work-spec-mismatch',
        });
        expect(await store.listRuns(TASK)).toHaveLength(1);
        expect(decidedRun(accepted).pipeline).toBe(
          (accepted.task.work as { spec: { pipeline: string } }).spec.pipeline,
        );
      });

      it('returns the terminal request-id match before a newer live run', async () => {
        const { store, orchestrator } = await fixture();
        const first = await started(orchestrator, 'terminal-retry');
        await orchestrator.report(first.run.runId, { ok: true });
        await started(orchestrator, 'newer-request');

        const replay = await orchestrator.request({
          taskId: TASK,
          requestId: 'terminal-retry',
          pipeline: 'claude',
        });
        expect(replay).toMatchObject({
          refused: true,
          reason: 'duplicate-request',
          existingRun: expect.objectContaining({ runId: first.run.runId }),
        });
        expect(await store.listRuns(TASK)).toHaveLength(2);
      });

      it('frees the task after each terminal state so it can be worked again', async () => {
        const { clock, orchestrator } = await fixture();
        // finished -> free
        const first = await started(orchestrator, 'req-1');
        await orchestrator.confirmDispatch(first.run.runId);
        await orchestrator.report(first.run.runId, { ok: true });
        const second = await started(orchestrator, 'req-2');
        expect(second.run.runId).not.toBe(first.run.runId);
        // canceled -> free
        await orchestrator.cancel(second.run.runId, 'operator said stop');
        const third = await started(orchestrator, 'req-3');
        // lost -> each loss auto-retries until the budget
        // (MAX_AUTO_RETRIES = 2) is exhausted, which is when the task is
        // actually free again.
        for (let i = 0; i < 3; i++) {
          clock.advanceMinutes(121);
          await orchestrator.sweepExpired();
        }
        const fourth = await started(orchestrator, 'req-4');
        expect(fourth.run.runId).not.toBe(third.run.runId);
      });
    });

    describe('the auto-retry budget (consecutiveLost)', () => {
      it('keeps auto-retry history separate from arbitrary caller request IDs', async () => {
        const { clock, store, orchestrator } = await fixture();
        const { run } = await started(orchestrator, 'retry:octo/example#7/r1');
        clock.advanceMinutes(121);

        const swept = await orchestrator.sweepExpired();
        expect(swept.retried).toHaveLength(1);
        const retry = await store.readRun(swept.retried[0]?.newRunId as string);
        expect(retry).toMatchObject({
          requestId: `retry:${run.runId}`,
          requestSource: 'auto-retry',
        });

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

      it('increments consecutiveLost on loss and resets it on a later finish', async () => {
        const { clock, store, orchestrator } = await fixture();
        await started(orchestrator, 'req-1');
        clock.advanceMinutes(121);
        const swept = await orchestrator.sweepExpired();
        expect(swept.retried).toHaveLength(1);

        const afterLoss = await store.readTask(TASK);
        expect(afterLoss?.task.consecutiveLost).toBe(1);

        const retriedRunId = swept.retried[0]?.newRunId;
        if (retriedRunId === undefined) throw new Error('expected a retry');
        await orchestrator.confirmDispatch(retriedRunId);
        await orchestrator.report(retriedRunId, { ok: true });

        const afterFinish = await store.readTask(TASK);
        expect(afterFinish?.task.consecutiveLost).toBe(0);
      });
    });

    describe('apply is a compare-and-set on the task revision', () => {
      it('rejects a second apply computed from the same (absent) revision', async () => {
        const { store } = await fixture();
        const winner = requestRun({
          now: T0,
          task: undefined,
          taskId: TASK,
          activeRun: undefined,
          requestId: 'req-a',
          pipeline: 'claude',
          work: TASK_WORK,
        });
        const loser = requestRun({
          now: T0,
          task: undefined,
          taskId: TASK,
          activeRun: undefined,
          requestId: 'req-b',
          pipeline: 'claude',
          work: TASK_WORK,
        });
        if (isRefusal(winner) || isRefusal(loser)) {
          throw new Error('unexpected refusal');
        }
        await store.apply({ decision: winner, expectedRevision: undefined });
        await expect(
          store.apply({ decision: loser, expectedRevision: undefined }),
        ).rejects.toThrow(StoreConflict);
        // The loser never landed: the winner's run still holds the lock.
        expect((await store.readActiveRun(TASK))?.runId).toBe(
          decidedRun(winner).runId,
        );
      });

      it('rejects a second apply computed from the same non-zero revision', async () => {
        const { store, orchestrator } = await fixture();
        const first = await started(orchestrator, 'req-1');
        const versioned = await store.readTask(TASK);
        if (versioned === undefined) throw new Error('expected task to exist');
        expect(versioned.revision).toBe(1);

        // Two independent decisions, both computed against the same
        // (task, run, revision) snapshot -- exactly what two racing
        // callers would each produce from one shared read.
        const confirmed = confirmDispatch({
          now: T0,
          task: versioned.task,
          run: first.run,
        });
        const canceled = cancelRun({
          now: T0,
          task: versioned.task,
          run: first.run,
        });
        if (isRefusal(confirmed) || isRefusal(canceled)) {
          throw new Error('unexpected refusal');
        }

        await store.apply({
          decision: confirmed,
          expectedRevision: versioned.revision,
        });
        await expect(
          store.apply({
            decision: canceled,
            expectedRevision: versioned.revision,
          }),
        ).rejects.toThrow(StoreConflict);
        // The loser never landed: the winner's transition stuck.
        expect((await store.readRun(first.run.runId))?.state).toBe('running');
      });
    });

    it('applies a decision that carries no run (closeTask)', async () => {
      const store = await makeStore();
      const id: TaskId = { workId: '01J5Z3K9QX8F0N2B4V6C8D1E3G' };
      const now = '2026-08-15T12:00:00.000Z';
      await store.apply({
        decision: {
          task: {
            task: id,
            runCount: 0,
            consecutiveLost: 0,
            work: {},
            closedAt: now,
            updatedAt: now,
          },
          outbox: [],
        },
        expectedRevision: undefined,
      });
      const read = await store.readTask(id);
      expect(read?.task.closedAt).toBe(now);
      expect(await store.listRuns(id)).toEqual([]);
    });

    it('lists runs for a native anchor and keeps anchors apart', async () => {
      const { store, orchestrator } = await fixture();
      const work: TaskId = { workId: '01J5Z3K9QX8F0N2B4V6C8D1E3G' };
      const issue: TaskId = { repo: 'octo/example', issue: 7 };
      await orchestrator.request({
        taskId: work,
        requestId: 'w1',
        pipeline: 'claude',
        work: {},
      });
      await orchestrator.request({
        taskId: issue,
        requestId: 'i1',
        pipeline: 'claude',
        work: TASK_WORK,
      });
      expect((await store.listRuns(work)).map((r) => r.runId)).toEqual([
        'work:01J5Z3K9QX8F0N2B4V6C8D1E3G/r1',
      ]);
      expect((await store.listRuns(issue)).map((r) => r.runId)).toEqual([
        'octo/example#7/r1',
      ]);
    });

    it('lists a bounded newest-first global run feed across anchor kinds', async () => {
      const { clock, store, orchestrator } = await fixture();
      const issue: TaskId = { repo: 'octo/example', issue: 8 };
      const work: TaskId = { workId: '01J5Z3K9QX8F0N2B4V6C8D1E3G' };
      await orchestrator.request({
        taskId: issue,
        requestId: 'issue-recent',
        pipeline: 'claude',
        work: TASK_WORK,
      });
      clock.advanceMinutes(1);
      await orchestrator.request({
        taskId: work,
        requestId: 'work-recent',
        pipeline: 'opencode',
        work: {},
      });

      expect(
        (await store.listRecentRuns(10, undefined, clock.now())).map(
          (r) => r.runId,
        ),
      ).toEqual(['work:01J5Z3K9QX8F0N2B4V6C8D1E3G/r1']);
      expect((await store.listRecentRuns(1)).map((run) => run.runId)).toEqual([
        'work:01J5Z3K9QX8F0N2B4V6C8D1E3G/r1',
      ]);
      expect((await store.listRecentRuns(2)).map((run) => run.runId)).toEqual([
        'work:01J5Z3K9QX8F0N2B4V6C8D1E3G/r1',
        'octo/example#8/r1',
      ]);
    });

    it('pages back through the global run feed from a cursor, ties by run id', async () => {
      const { clock, store, orchestrator } = await fixture();
      // Two runs share each clock instant, so the run-id tiebreak decides.
      for (let minute = 0; minute < 3; minute++) {
        for (const issue of [20 + minute * 2, 21 + minute * 2])
          await orchestrator.request({
            taskId: { repo: 'octo/example', issue },
            requestId: `page-${issue}`,
            pipeline: 'claude',
            work: TASK_WORK,
          });
        clock.advanceMinutes(1);
      }
      const all = (await store.listRecentRuns(10)).map((run) => run.runId);
      expect(all).toHaveLength(6);
      const paged: string[] = [];
      let before: { updatedAt: string; runId: string } | undefined;
      for (;;) {
        const page = await store.listRecentRuns(4, before);
        paged.push(...page.map((run) => run.runId));
        const last = page.at(-1);
        if (page.length < 4 || last === undefined) break;
        before = { updatedAt: last.updatedAt, runId: last.runId };
      }
      expect(paged).toEqual(all);
      const third = (await store.listRecentRuns(3)).at(-1);
      if (third === undefined) throw new Error('missing third run');
      expect(
        (
          await store.listRecentRuns(10, {
            updatedAt: third.updatedAt,
            runId: third.runId,
          })
        ).map((run) => run.runId),
      ).toEqual(all.slice(3));
    });

    it('round-trips work and closedAt on a native task', async () => {
      const { store, orchestrator } = await fixture();
      const work: TaskId = { workId: '01J5Z3K9QX8F0N2B4V6C8D1E3H' };
      await orchestrator.request({
        taskId: work,
        requestId: 'w1',
        pipeline: 'claude',
        work: { origin: { principal: 'user:jlapenna' } },
      });
      await orchestrator.report('work:01J5Z3K9QX8F0N2B4V6C8D1E3H/r1', {
        ok: false,
      });
      await orchestrator.close(work);
      const read = await store.readTask(work);
      expect(read?.task.work).toEqual({
        origin: { principal: 'user:jlapenna' },
      });
      expect(read?.task.closedAt).toBe('2026-08-15T12:00:00.000Z');
    });

    // Missing fixture (final-review item 3/8): every other `work` fixture
    // in this file is a native (work-anchored) task with a trivial
    // payload. Nothing round-tripped a GITHUB-anchored task carrying a
    // real `WorkPayload`-shaped `work` -- the exact document shape
    // `work-from-github.ts`'s `workPayloadFromGithub` produces once a
    // GitHub-anchored task has one (sub-project 5) -- through a real
    // store (`MemoryStore` always; `FirestoreStore` too, when this
    // contract runs against the emulator). Sized at the real byte bound
    // `truncatedDescription`'s byte-aware clamp (item 3) exists to keep
    // out of storage -- see model.spec.ts's matching fixture for the
    // derivation of the exact character count.
    it('round-trips a GitHub-anchored work payload sized at the real byte bound', async () => {
      const { store, orchestrator } = await fixture();
      const work = {
        origin: { principal: 'github:jlapenna', channel: 'github' },
        spec: {
          title: 'Fix the thing',
          description: '',
          pipeline: 'claude',
          target: { repo: 'octo/example' },
        },
      };
      // '漢' is 3 UTF-8 bytes: fill the rest of the budget exactly.
      const room =
        WORK_PAYLOAD_MAX_BYTES -
        new TextEncoder().encode(JSON.stringify(work)).length;
      work.spec.description =
        '漢'.repeat(Math.floor(room / 3)) + 'x'.repeat(room % 3);
      expect(new TextEncoder().encode(JSON.stringify(work)).length).toBe(
        WORK_PAYLOAD_MAX_BYTES,
      );

      await orchestrator.request({
        taskId: TASK,
        requestId: 'req-work-byte-bound',
        pipeline: 'claude',
        work,
      });

      const read = await store.readTask(TASK);
      expect(read?.task.work).toEqual(work);
    });

    it('stores a whole final message out of line and settles only its preview inline', async () => {
      const { store, orchestrator } = await fixture();
      const { run } = await started(orchestrator);
      // Multi-byte content lands chunk cuts inside code points, and the size
      // needs several chunk documents.
      const message = 'report 漢字 😀 line\n'.repeat(60_000);
      expect(runMessageBytes(message)).toBeLessThanOrEqual(
        RUN_MESSAGE_MAX_BYTES,
      );
      const result = await externalizeRunMessage(store, run.runId, {
        ok: true,
        summary: 'report',
        message,
      });
      expect(result.message?.length).toBeLessThanOrEqual(
        RUN_MESSAGE_PREVIEW_MAX,
      );
      expect(result.messageOverflow?.chunks).toBeGreaterThan(1);
      await orchestrator.report(run.runId, result);

      const settled = await store.readRun(run.runId);
      expect(settled?.result?.message).toBe(result.message);
      expect(settled?.result?.messageOverflow).toEqual(result.messageOverflow);
      expect(await readFullRunMessage(store, settled!)).toBe(message);
      const [restored] = await withFullRunMessages(store, [settled!]);
      expect(restored?.result?.message).toBe(message);
      expect(restored?.result?.messageOverflow).toBeUndefined();
      // A mismatched digest never returns another message's text.
      expect(
        await store.readRunMessage({
          runId: run.runId,
          overflow: { ...result.messageOverflow!, sha256: 'f'.repeat(64) },
        }),
      ).toBeUndefined();
    });

    describe('the outbox', () => {
      it('retires only a pending entry for an operator (#3699)', async () => {
        const { clock, store, orchestrator } = await fixture();
        await started(orchestrator);
        const entry = onlyClaim(await claimOutbox(store, clock.now()));
        // A leased entry belongs to a live drain.
        expect(
          await store.retireOutbox({
            entryId: entry.entryId,
            now: clock.now(),
          }),
        ).toBe(false);
        await store.settleOutbox({
          entryId: entry.entryId,
          claimId: entry.claimId,
          state: 'pending',
          now: clock.now(),
          nextAttemptAt: new Date(
            Date.parse(clock.now()) + 60 * 60_000,
          ).toISOString(),
        });
        expect(
          await store.retireOutbox({
            entryId: entry.entryId,
            now: clock.now(),
          }),
        ).toBe(true);
        // Settled: never claimed again, and a second retirement is a no-op.
        expect(
          await store.retireOutbox({
            entryId: entry.entryId,
            now: clock.now(),
          }),
        ).toBe(false);
        expect(
          await store.retireOutbox({ entryId: 'missing', now: clock.now() }),
        ).toBe(false);
        expect(
          await claimOutbox(
            store,
            new Date(Date.parse(clock.now()) + 2 * 60 * 60_000).toISOString(),
          ),
        ).toEqual([]);
        const records = await store.readLifecycleMetricRecords({
          since: clock.now(),
          until: clock.now(),
        });
        expect(
          records.outstandingOutbox.filter(
            (outbox) => outbox.entryId === entry.entryId,
          ),
        ).toEqual([expect.objectContaining({ state: 'failed' })]);
      });

      it('wakes only a pending entry that is still waiting out its backoff', async () => {
        const { clock, store, orchestrator } = await fixture();
        await started(orchestrator);
        const entry = onlyClaim(await claimOutbox(store, clock.now()));
        const later = new Date(Date.parse(clock.now()) + 60 * 60_000);
        // A leased entry is never woken.
        expect(
          await store.wakeOutbox({ entryId: entry.entryId, now: clock.now() }),
        ).toBe(false);
        await store.settleOutbox({
          entryId: entry.entryId,
          claimId: entry.claimId,
          state: 'pending',
          now: clock.now(),
          nextAttemptAt: later.toISOString(),
        });
        expect(await claimOutbox(store, clock.now())).toEqual([]);
        expect(
          await store.wakeOutbox({ entryId: entry.entryId, now: clock.now() }),
        ).toBe(true);
        // Already due: a second wake is a no-op, and the entry is claimable.
        expect(
          await store.wakeOutbox({ entryId: entry.entryId, now: clock.now() }),
        ).toBe(false);
        expect(
          await store.wakeOutbox({ entryId: 'missing', now: clock.now() }),
        ).toBe(false);
        expect(await claimOutbox(store, clock.now())).toHaveLength(1);
      });

      it('writes one agent-event entry per native Work state change, in the transition', async () => {
        const { clock, store, orchestrator } = await fixture();
        const workId = '01J5Z3K9QX8F0N2B4V6C8D1E3K';
        const taskId = { workId };
        const events = async () =>
          (await claimOutbox(store, clock.now(), 100))
            .filter((entry) => entry.kind === 'agent-event')
            .map(({ entryId, runId, itemState, createdAt }) => ({
              entryId,
              runId,
              itemState,
              createdAt,
            }));
        const revision = async () =>
          (await store.readTask(taskId))?.revision ?? 0;
        const request = async (requestId: string) => {
          const outcome = await orchestrator.request({
            taskId,
            requestId,
            pipeline: 'claude',
            work: TASK_WORK,
          });
          if (isRefusal(outcome)) throw new Error(outcome.reason);
          return decidedRun(outcome).runId;
        };

        // Creating the item and confirming its dispatch leave it running.
        const first = await request('create');
        expect(await orchestrator.confirmDispatch(first)).not.toHaveProperty(
          'refused',
        );
        expect(await events()).toEqual([]);

        clock.advanceMinutes(1);
        await orchestrator.report(first, { ok: true, summary: 'park' });
        expect(await events()).toEqual([
          {
            entryId: `agent-event/work.${workId}.r${await revision()}`,
            runId: first,
            itemState: 'parked',
            createdAt: clock.now(),
          },
        ]);

        clock.advanceMinutes(1);
        const reply = await request('reply');
        expect(await events()).toEqual([
          {
            entryId: `agent-event/work.${workId}.r${await revision()}`,
            runId: reply,
            itemState: 'running',
            createdAt: clock.now(),
          },
        ]);

        clock.advanceMinutes(1);
        await orchestrator.report(reply, { ok: true });
        clock.advanceMinutes(1);
        await orchestrator.close(taskId);
        expect(await events()).toEqual([
          {
            entryId: `agent-event/work.${workId}.r${(await revision()) - 1}`,
            runId: reply,
            itemState: 'done',
            createdAt: '2026-08-15T12:03:00.000Z',
          },
          {
            entryId: `agent-event/work.${workId}.r${await revision()}`,
            runId: reply,
            itemState: 'canceled',
            createdAt: clock.now(),
          },
        ]);

        // A GitHub-anchored task has its own event sources.
        const github = await started(orchestrator, 'req-github');
        await orchestrator.report(github.run.runId, { ok: false });
        expect(await events()).toEqual([]);
      });

      it('finds the tasks whose waiting delivery is bound to an exact pull request', async () => {
        const { clock, store, orchestrator } = await fixture();
        const { run } = await started(orchestrator);
        const versioned = (await store.readTask(run.task))!;
        const binding = {
          runId: run.runId,
          repo: 'octo/example',
          number: 12,
          baseRef: 'main',
          head: 'a'.repeat(40),
          state: 'waiting' as const,
          observedAt: clock.now(),
        };
        await store.apply({
          decision: {
            task: { ...versioned.task, delivery: binding },
            outbox: [],
          },
          expectedRevision: versioned.revision,
        });
        expect(
          (
            await store.readWaitingDeliveryTasks({
              repo: 'octo/example',
              number: 12,
            })
          ).map((entry) => entry.task.task),
        ).toEqual([run.task]);
        expect(
          (
            await store.readWaitingDeliveryTasks({
              repo: 'octo/example',
            })
          ).map((entry) => entry.task.task),
        ).toEqual([run.task]);
        expect(
          await store.readWaitingDeliveryTasks({
            repo: 'octo/example',
            number: 13,
          }),
        ).toEqual([]);
        expect(
          await store.readWaitingDeliveryTasks({
            repo: 'octo/other',
            number: 12,
          }),
        ).toEqual([]);
        const current = (await store.readTask(run.task))!;
        await store.apply({
          decision: {
            task: {
              ...current.task,
              delivery: {
                ...binding,
                state: 'complete',
                mergeCommit: 'b'.repeat(40),
              },
            },
            outbox: [],
          },
          expectedRevision: current.revision,
        });
        expect(
          await store.readWaitingDeliveryTasks({
            repo: 'octo/example',
            number: 12,
          }),
        ).toEqual([]);
        expect(
          await store.readWaitingDeliveryTasks({
            repo: 'octo/example',
          }),
        ).toEqual([]);
      });

      it('gives exactly one of two concurrent claimants each entry', async () => {
        const { clock, store, orchestrator } = await fixture();
        await started(orchestrator);

        const [first, second] = await Promise.all([
          claimOutbox(store, clock.now()),
          claimOutbox(store, clock.now()),
        ]);
        const claimed = [...first, ...second];
        expect(claimed).toHaveLength(1);
        expect(claimed[0]).toMatchObject({
          kind: 'dispatch-run',
          state: 'leased',
          attempts: 1,
        });
        expect(await claimOutbox(store, clock.now())).toEqual([]);

        const entry = onlyClaim(claimed);
        expect(
          await store.settleOutbox({
            entryId: entry.entryId,
            claimId: entry.claimId,
            state: 'done',
            now: clock.now(),
          }),
        ).toBe(true);
        expect(await claimOutbox(store, clock.now())).toEqual([]);
      });

      it('recovers an expired lease and fences the stale claimant', async () => {
        const { clock, store, orchestrator } = await fixture();
        await started(orchestrator);
        const first = onlyClaim(await claimOutbox(store, clock.now()));

        clock.advanceMinutes(6);
        const recovered = onlyClaim(await claimOutbox(store, clock.now()));
        expect(recovered.entryId).toBe(first.entryId);
        expect(recovered.claimId).not.toBe(first.claimId);
        expect(recovered.attempts).toBe(2);

        expect(
          await store.settleOutbox({
            entryId: first.entryId,
            claimId: first.claimId,
            state: 'done',
            now: clock.now(),
          }),
        ).toBe(false);
        expect(await claimOutbox(store, clock.now())).toEqual([]);
        expect(
          await store.settleOutbox({
            entryId: recovered.entryId,
            claimId: recovered.claimId,
            state: 'done',
            now: clock.now(),
          }),
        ).toBe(true);
      });

      it('releases an explicit failure for immediate retry', async () => {
        const { clock, store, orchestrator } = await fixture();
        await started(orchestrator);
        const first = onlyClaim(await claimOutbox(store, clock.now()));
        expect(
          await store.settleOutbox({
            entryId: first.entryId,
            claimId: first.claimId,
            state: 'pending',
            now: clock.now(),
          }),
        ).toBe(true);

        const retry = onlyClaim(await claimOutbox(store, clock.now()));
        expect(retry.entryId).toBe(first.entryId);
        expect(retry.claimId).not.toBe(first.claimId);
        expect(retry.attempts).toBe(2);
      });

      it('preserves retry history across omitted settlement fields and rejects stale owners', async () => {
        const { clock, store, orchestrator } = await fixture();
        await started(orchestrator);
        const first = onlyClaim(await claimOutbox(store, clock.now()));
        const history = {
          firstFailedAt: clock.now(),
          nextAttemptAt: clock.now(),
          deliveryFailures: 2,
        };
        expect(
          await store.settleOutbox({
            entryId: first.entryId,
            claimId: first.claimId,
            state: 'pending',
            now: clock.now(),
            ...history,
          }),
        ).toBe(true);

        const retry = onlyClaim(await claimOutbox(store, clock.now()));
        expect(retry).toMatchObject(history);
        expect(
          await store.settleOutbox({
            entryId: first.entryId,
            claimId: first.claimId,
            state: 'failed',
            now: clock.now(),
            deliveryFailures: 99,
          }),
        ).toBe(false);
        expect(
          await store.settleOutbox({
            entryId: retry.entryId,
            claimId: retry.claimId,
            state: 'pending',
            now: clock.now(),
          }),
        ).toBe(true);

        const retained = onlyClaim(await claimOutbox(store, clock.now()));
        expect(retained).toMatchObject({ ...history, attempts: 3 });
        expect(
          await store.settleOutbox({
            entryId: retained.entryId,
            claimId: retained.claimId,
            state: 'pending',
            now: clock.now(),
            deliveryFailures: 0,
          }),
        ).toBe(true);
        expect(onlyClaim(await claimOutbox(store, clock.now()))).toMatchObject({
          ...history,
          deliveryFailures: 0,
          attempts: 4,
        });
      });

      it('forgets failure history on a recovered settlement but keeps the new release clock', async () => {
        const { clock, store, orchestrator } = await fixture();
        await started(orchestrator);
        const first = onlyClaim(await claimOutbox(store, clock.now()));
        expect(
          await store.settleOutbox({
            entryId: first.entryId,
            claimId: first.claimId,
            state: 'pending',
            now: clock.now(),
            firstFailedAt: clock.now(),
            nextAttemptAt: clock.now(),
            deliveryFailures: 2,
          }),
        ).toBe(true);
        const failing = onlyClaim(await claimOutbox(store, clock.now()));
        const later = new Date(Date.parse(clock.now()) + 60_000).toISOString();
        expect(
          await store.settleOutbox({
            entryId: failing.entryId,
            claimId: failing.claimId,
            state: 'pending',
            now: clock.now(),
            nextAttemptAt: later,
            recovered: true,
          }),
        ).toBe(true);
        expect(await claimOutbox(store, clock.now())).toHaveLength(0);
        const recovered = onlyClaim(await claimOutbox(store, later));
        expect(recovered).toMatchObject({
          entryId: first.entryId,
          nextAttemptAt: later,
          attempts: 3,
        });
        expect(recovered).not.toHaveProperty('firstFailedAt');
        expect(recovered).not.toHaveProperty('deliveryFailures');
      });

      it('claims a never-attempted entry over a larger set of already-attempted, due entries (starvation)', async () => {
        const { clock, store, orchestrator } = await fixture();

        // Three already-attempted entries -- claimed once, then released
        // back to `pending` (immediately due again, no backoff at the
        // store layer) -- created first, so a claim order blind to
        // `attempts` (creation order, or any other order incidental to
        // storage) keeps re-selecting them ahead of anything created
        // later. This is the production shape: a recurring set of
        // already-failing entries crowding out ones that have never been
        // claimed even once.
        for (let issue = 101; issue <= 103; issue += 1) {
          const outcome = await orchestrator.request({
            taskId: { repo: 'octo/example', issue },
            requestId: `req-${issue}`,
            pipeline: 'claude',
            work: TASK_WORK,
          });
          if (isRefusal(outcome)) throw new Error('unexpected refusal');
          const claim = onlyClaim(await claimOutbox(store, clock.now(), 1));
          expect(
            await store.settleOutbox({
              entryId: claim.entryId,
              claimId: claim.claimId,
              state: 'pending',
              now: clock.now(),
            }),
          ).toBe(true);
        }

        // A fourth task's dispatch entry, created only now -- after all
        // three already-attempted ones -- and never yet claimed.
        const freshOutcome = await orchestrator.request({
          taskId: { repo: 'octo/example', issue: 104 },
          requestId: 'req-104',
          pipeline: 'claude',
          work: TASK_WORK,
        });
        if (isRefusal(freshOutcome)) throw new Error('unexpected refusal');

        // All four entries are due; the never-attempted one must win a
        // single claim, not lose to creation order.
        const claimed = onlyClaim(await claimOutbox(store, clock.now(), 1));
        expect(claimed.runId).toBe(decidedRun(freshOutcome).runId);
        expect(claimed.attempts).toBe(1);
      });
    });

    describe('expired-run listing', () => {
      it('atomically persists loss, its successor, both effects, and terminal retry idempotency', async () => {
        const { clock, store, orchestrator } = await fixture();
        const original = await started(orchestrator, 'atomic-expiry');
        await orchestrator.confirmDispatch(original.run.runId);
        const initialDispatch = onlyClaim(
          await claimOutbox(store, clock.now(), 1),
        );
        await store.settleOutbox({
          entryId: initialDispatch.entryId,
          claimId: initialDispatch.claimId,
          state: 'done',
          now: clock.now(),
        });

        clock.advanceMinutes(121);
        const swept = await orchestrator.sweepExpired();
        const successorId = swept.retried[0]?.newRunId;
        expect(successorId).toBe(`${taskKey(TASK)}/r2`);
        expect(await store.readRun(original.run.runId)).toMatchObject({
          state: 'lost',
        });
        expect(await store.readRun(successorId as string)).toMatchObject({
          state: 'pending',
          requestId: `retry:${original.run.runId}`,
          requestSource: 'auto-retry',
        });
        expect(await store.readTask(TASK)).toMatchObject({
          task: { activeRunId: successorId, runCount: 2, consecutiveLost: 1 },
        });

        const effects = await claimOutbox(store, clock.now(), 10);
        expect(effects.map((entry) => entry.entryId).sort()).toEqual(
          [`dispatch/${successorId}`, `outcome/${original.run.runId}`].sort(),
        );

        await orchestrator.confirmDispatch(successorId as string);
        await orchestrator.report(successorId as string, { ok: true });
        const replay = await orchestrator.request({
          taskId: TASK,
          requestId: `retry:${original.run.runId}`,
          requestSource: 'auto-retry',
          pipeline: original.run.pipeline,
        });
        expect(replay).toMatchObject({
          refused: true,
          reason: 'duplicate-request',
          existingRun: expect.objectContaining({ runId: successorId }),
        });
        expect(await store.listRuns(TASK)).toHaveLength(2);
      });

      it('lists a live run only once its lease has passed, and excludes a renewed one', async () => {
        const { clock, store, orchestrator } = await fixture();
        const kept = await started(orchestrator, 'req-1');
        await orchestrator.confirmDispatch(kept.run.runId);
        clock.advanceMinutes(80);
        await orchestrator.renew(kept.run.runId);
        clock.advanceMinutes(80); // 160m total; renewal at 80m covers to 200m
        expect(await store.listExpiredRuns(clock.now())).toEqual([]);

        clock.advanceMinutes(44); // 204m total; renewed lease covered only to 200m
        const expired = await store.listExpiredRuns(clock.now());
        expect(expired.map((run) => run.runId)).toEqual([kept.run.runId]);
      });

      it('keeps an unclaimed queued run live past its request lease and starts a fresh lease when claimed', async () => {
        const { clock, store, orchestrator } = await fixture();
        const queued = await started(orchestrator, 'queued-capacity-wait');
        await store.enqueueRun({ runId: queued.run.runId, now: clock.now() });
        await orchestrator.confirmDispatch(queued.run.runId);

        clock.advanceMinutes(181);
        expect(await store.listExpiredRuns(clock.now())).toEqual([]);
        expect((await orchestrator.sweepExpired()).lost).toEqual([]);

        const claimed = await store.claimQueuedRun({
          pipelines: ['claude'],
          now: clock.now(),
          claimedBy: 'runner-after-capacity',
          claimedBySubject: 'executor@example.com',
          tokenHash: 'a'.repeat(64),
        });
        expect(claimed?.runId).toBe(queued.run.runId);
        expect(claimed?.leaseExpiresAt).toBe(
          new Date(Date.parse(clock.now()) + 120 * 60_000).toISOString(),
        );
        expect(await store.readTask(TASK)).toMatchObject({
          task: { activeRunId: queued.run.runId, consecutiveLost: 0 },
        });
        expect(await store.listExpiredRuns(clock.now())).toEqual([]);

        await orchestrator.renew(queued.run.runId);
        clock.advanceMinutes(119);
        expect(await orchestrator.sweepExpired()).toEqual({
          lost: [],
          retried: [],
        });
        clock.advanceMinutes(2);
        const swept = await orchestrator.sweepExpired();
        expect(swept.lost.map((run) => run.runId)).toEqual([queued.run.runId]);
        expect(swept.retried).toHaveLength(1);
        expect(await store.readTask(TASK)).toMatchObject({
          task: { consecutiveLost: 1 },
        });
      });
    });

    describe('original-claim external credential reservation', () => {
      async function reservedFixture() {
        const f = await fixture();
        const outcome = await f.orchestrator.request({
          taskId: TASK,
          requestId: 'codex-operation',
          pipeline: 'codex',
          work: TASK_WORK,
        });
        if (isRefusal(outcome)) throw new Error('request refused');
        const run = decidedRun(outcome);
        await f.orchestrator.confirmDispatch(run.runId);
        await f.store.enqueueRun({ runId: run.runId, now: f.clock.now() });
        await f.store.claimQueuedRun({
          pipelines: ['codex'],
          now: f.clock.now(),
          claimedBy: 'executor',
          claimedBySubject: 'executor@example.com',
          tokenHash: 'a'.repeat(64),
        });
        const reserve = await f.store.transactRun({
          runId: run.runId,
          decide: ({ task, run }) => {
            if (task === undefined || run === undefined)
              throw new Error('missing');
            return reserveCredentialOperation({
              now: f.clock.now(),
              task: task.task,
              run,
              id: 'operation',
              kind: 'persist',
              claimFingerprint: 'a'.repeat(64),
            });
          },
        });
        expect(reserve).not.toHaveProperty('refused');
        const change = (
          change: Parameters<typeof changeCredentialOperation>[0]['change'],
          fingerprint = 'a'.repeat(64),
        ) =>
          f.store.transactRun({
            runId: run.runId,
            decide: ({ task, run }) => {
              if (task === undefined || run === undefined)
                throw new Error('missing');
              return changeCredentialOperation({
                now: f.clock.now(),
                task: task.task,
                run,
                id: 'operation',
                claimFingerprint: fingerprint,
                change,
              });
            },
          });
        return { ...f, run, change };
      }

      it('blocks release, reclaim, cancellation, expiry and exit until its external CAS is resolved', async () => {
        const f = await reservedFixture();
        const mutation = {
          kind: 'auth-write' as const,
          id: 'operation:1',
          expectedGeneration: '7',
          sha256: 'b'.repeat(64),
        };
        await f.change({ kind: 'prepare', mutation });
        const before = await f.store.readRun(f.run.runId);
        expect(
          await f.store.releaseQueuedRunClaim({
            runId: f.run.runId,
            claimedBy: 'executor',
            tokenHash: 'a'.repeat(64),
            now: f.clock.now(),
          }),
        ).toBe(false);
        expect(
          await f.store.claimQueuedRun({
            pipelines: ['codex'],
            now: f.clock.now(),
            claimedBy: 'executor',
            claimedBySubject: 'executor@example.com',
            tokenHash: 'b'.repeat(64),
          }),
        ).toBeUndefined();
        expect(await f.orchestrator.cancel(f.run.runId)).toMatchObject({
          reason: 'credential-operation-pending',
        });
        expect(
          await f.orchestrator.executorExited(f.run.runId, {
            subject: 'executor@example.com',
            runner: 'executor',
            claimFingerprint: 'a'.repeat(64),
          }),
        ).toMatchObject({ reason: 'credential-operation-pending' });
        f.clock.advanceMinutes(121);
        expect(await f.orchestrator.sweepExpired()).toEqual({
          lost: [],
          retried: [],
        });
        expect(await f.store.readRun(f.run.runId)).toEqual(before);
        expect(await f.change({ kind: 'finish' })).toMatchObject({
          reason: 'credential-operation-pending',
        });
        expect(
          await f.change(
            { kind: 'acknowledge', mutationId: mutation.id },
            'c'.repeat(64),
          ),
        ).toMatchObject({ reason: 'not-claimant' });
        await f.change({ kind: 'acknowledge', mutationId: mutation.id });
        await f.change({ kind: 'finish' });
        expect(
          (await f.orchestrator.sweepExpired()).lost.map((r) => r.runId),
        ).toEqual([f.run.runId]);
      });

      it('never reuses an acknowledged mutation identity and refuses a stale recovery acknowledgement', async () => {
        const f = await reservedFixture();
        const first = {
          kind: 'auth-write' as const,
          id: 'operation:1',
          expectedGeneration: '7',
          sha256: 'b'.repeat(64),
        };
        await f.change({ kind: 'prepare', mutation: first });
        await f.change({ kind: 'acknowledge', mutationId: first.id });
        expect(
          await f.change({ kind: 'prepare', mutation: first }),
        ).toMatchObject({ reason: 'not-claimant' });
        const next = { ...first, id: 'operation:2' };
        await f.change({ kind: 'prepare', mutation: next });
        const before = await f.store.readRun(f.run.runId);
        expect(
          await f.change({ kind: 'acknowledge', mutationId: first.id }),
        ).toMatchObject({ reason: 'not-claimant' });
        expect(await f.store.readRun(f.run.runId)).toEqual(before);
      });

      it('invalidates an earlier lease-resolution proof when a later action prepares and acknowledges', async () => {
        const f = await reservedFixture();
        await f.orchestrator.report(
          f.run.runId,
          { ok: true, summary: 'completion before finish' },
          'a'.repeat(64),
        );
        await f.change({
          kind: 'prepare',
          mutation: {
            kind: 'lease-write',
            id: 'operation:1',
            expectedGeneration: '7',
            repository: 'octo/example',
            expiresAt: '2026-08-26T12:00:00.000Z',
          },
        });
        await f.change({ kind: 'acknowledge', mutationId: 'operation:1' });
        const before = await f.store.readRun(f.run.runId);
        expect(
          await f.change({ kind: 'finish', leaseRetiredAtSequence: 0 }),
        ).toMatchObject({ reason: 'credential-operation-pending' });
        expect(await f.store.readRun(f.run.runId)).toEqual(before);
        expect((await f.store.readTask(TASK))?.task.activeRunId).toBe(
          f.run.runId,
        );
        expect(
          await f.change({ kind: 'finish', leaseRetiredAtSequence: 1 }),
        ).toMatchObject({ run: { state: 'finished' } });
      });

      it('durably accepts only the first exact completion then settles it atomically after deadline recovery', async () => {
        const f = await reservedFixture();
        await f.change({
          kind: 'prepare',
          mutation: {
            kind: 'auth-write',
            id: 'operation:1',
            expectedGeneration: '7',
            sha256: 'b'.repeat(64),
          },
        });
        const result = {
          ok: true,
          summary: 'pull-request',
          ref: 'https://github.com/octo/example/pull/8',
          relatedRefs: [
            'https://github.com/octo/example/issues/7#issuecomment-123',
          ],
          message: 'Exact pending deliverable',
        };
        const accepted = await f.orchestrator.report(
          f.run.runId,
          result,
          'a'.repeat(64),
        );
        expect(accepted).toMatchObject({
          run: {
            state: 'running',
            credentialPendingResult: { result, requestedAt: T0 },
          },
          outbox: [],
        });
        expect(
          await f.orchestrator.report(
            f.run.runId,
            { ok: false },
            'a'.repeat(64),
          ),
        ).toMatchObject({ reason: 'credential-operation-pending' });
        f.clock.advanceMinutes(121);
        expect(await f.orchestrator.sweepExpired()).toEqual({
          lost: [],
          retried: [],
        });
        await f.change({ kind: 'acknowledge', mutationId: 'operation:1' });
        const retained = await f.store.readRun(f.run.runId);
        expect(await f.change({ kind: 'finish' })).toMatchObject({
          reason: 'credential-operation-pending',
        });
        expect(await f.store.readRun(f.run.runId)).toEqual(retained);
        expect(
          await f.change({ kind: 'finish', leaseRetiredAtSequence: 0 }),
        ).toMatchObject({ reason: 'credential-operation-pending' });
        const settled = await f.change({
          kind: 'finish',
          leaseRetiredAtSequence: 1,
        });
        expect(settled).toMatchObject({
          run: { state: 'finished', result },
          task: { consecutiveLost: 0 },
        });
        expect(
          (await f.store.readTask(TASK))?.task.activeRunId,
        ).toBeUndefined();
        expect(
          (await f.store.readRun(f.run.runId))?.credentialOperation,
        ).toBeUndefined();
        expect(
          (await f.store.readRun(f.run.runId))?.credentialPendingResult,
        ).toBeUndefined();
        expect(await f.change({ kind: 'finish' })).toMatchObject({
          reason: 'not-claimant',
        });
        const entries = await claimOutbox(f.store, f.clock.now(), 100);
        expect(entries.filter((e) => e.kind === 'report-outcome')).toHaveLength(
          1,
        );
        expect(await f.orchestrator.sweepExpired()).toEqual({
          lost: [],
          retried: [],
        });
      });
    });

    describe('first heartbeat recovery', () => {
      async function claimedFixture() {
        const f = await fixture();
        const { run } = await started(f.orchestrator);
        await f.store.enqueueRun({ runId: run.runId, now: f.clock.now() });
        await f.orchestrator.confirmDispatch(run.runId);
        const claim = await f.store.claimQueuedRun({
          pipelines: ['claude'],
          now: f.clock.now(),
          claimedBy: 'executor',
          claimedBySubject: 'executor@example.com',
          tokenHash: 'a'.repeat(64),
        });
        expect(claim?.queue?.startDeadlineAt).toBe('2026-08-15T12:15:00.000Z');
        return { ...f, run };
      }

      async function placementFixture() {
        const f = await fixture();
        const { run } = await started(f.orchestrator);
        await f.store.enqueueRun({ runId: run.runId, now: f.clock.now() });
        await f.orchestrator.confirmDispatch(run.runId);
        const claim = await f.store.claimQueuedRun({
          pipelines: ['claude'],
          now: f.clock.now(),
          claimedBy: 'executor',
          claimedBySubject: 'executor@example.com',
          tokenHash: 'a'.repeat(64),
          placementAware: true,
        });
        expect(claim?.queue?.startupPlacement).toEqual({
          state: 'waiting',
          observedAt: f.clock.now(),
        });
        const claimant = {
          runner: 'executor',
          subject: 'executor@example.com',
          claimFingerprint: 'a'.repeat(64),
        };
        return { ...f, run, claimant };
      }

      it('preserves the exact Pending claim and retry budget through the one-hour placement bound, then bounds bootstrap', async () => {
        const f = await placementFixture();
        for (let minute = 10; minute <= 50; minute += 10) {
          f.clock.advanceMinutes(10);
          const result = await f.orchestrator.observeStartupPlacement(
            f.run.runId,
            f.claimant,
            {
              jobUid: 'original-job',
              observedAt: f.clock.now(),
              placed: false,
            },
          );
          expect(isRefusal(result)).toBe(false);
          expect(await f.orchestrator.sweepExpired()).toEqual({
            lost: [],
            retried: [],
          });
        }
        expect(await f.store.readTask(TASK)).toMatchObject({
          task: { activeRunId: f.run.runId, consecutiveLost: 0, runCount: 1 },
        });
        expect((await f.store.readRun(f.run.runId))?.queue).not.toHaveProperty(
          'firstHeartbeatAt',
        );
        expect((await f.store.readRun(f.run.runId))?.queue).not.toHaveProperty(
          'providerProcessStartedAt',
        );
        f.clock.advanceMinutes(1);
        await f.orchestrator.observeStartupPlacement(f.run.runId, f.claimant, {
          jobUid: 'original-job',
          observedAt: f.clock.now(),
          placed: true,
        });
        const placedDeadline = (await f.store.readRun(f.run.runId))?.queue
          ?.startDeadlineAt;
        f.clock.advanceMinutes(14);
        await f.orchestrator.observeStartupPlacement(f.run.runId, f.claimant, {
          jobUid: 'original-job',
          observedAt: f.clock.now(),
          placed: false,
        });
        expect(
          (await f.store.readRun(f.run.runId))?.queue?.startDeadlineAt,
        ).toBe(placedDeadline);
        f.clock.advanceMinutes(1);
        const sweep = await f.orchestrator.sweepExpired();
        expect(sweep.lost.map((run) => run.runId)).toEqual([f.run.runId]);
        expect(sweep.retried).toHaveLength(1);
      });

      // #3392: a review Job that no node had room for was settled "lost",
      // charged a failed attempt and requeued at the back of the line.
      it('requeues a reported capacity wait in place, bounded by MAX_PLACEMENT_WAITS', async () => {
        const f = await placementFixture();
        const original = await f.store.readRun(f.run.runId);
        let runId = f.run.runId;
        let claimant = f.claimant;
        for (let wait = 1; wait <= MAX_PLACEMENT_WAITS + 1; wait += 1) {
          for (let minute = 10; minute <= 60; minute += 10) {
            f.clock.advanceMinutes(10);
            await f.orchestrator.observeStartupPlacement(runId, claimant, {
              jobUid: `job-${wait}`,
              observedAt: f.clock.now(),
              placed: false,
            });
          }
          f.clock.advanceMinutes(5);
          const sweep = await f.orchestrator.sweepExpired();
          expect(sweep.lost.map((run) => run.runId)).toEqual([runId]);
          expect(sweep.retried).toHaveLength(1);
          const next = sweep.retried[0]?.newRunId as string;
          const retry = await f.store.readRun(next);
          if (wait > MAX_PLACEMENT_WAITS) {
            // Past the bound the wait is charged like any loss and the
            // successor queues from now, so it cannot hold the head forever.
            expect(sweep.lost[0]?.events.at(-1)?.note).toBe(
              PLACEMENT_WAIT_BUDGET_EXHAUSTED_NOTE,
            );
            expect(await f.store.readTask(TASK)).toMatchObject({
              task: { consecutiveLost: 1 },
            });
            expect(retry).not.toHaveProperty('queuedSince');
            // The spent count carries forward: no fresh free waits.
            expect(retry?.placementWaits).toBe(MAX_PLACEMENT_WAITS);
            break;
          }
          expect(sweep.lost[0]?.events.at(-1)).toMatchObject({
            to: 'lost',
            by: 'expiry',
            note: PLACEMENT_WAIT_EXCEEDED_NOTE,
          });
          expect(retry).toMatchObject({
            requestId: `retry:${runId}`,
            requestSource: 'auto-retry',
            // Its own creation time; the original place in line.
            createdAt: f.clock.now(),
            queuedSince: original?.createdAt,
            placementWaits: wait,
          });
          expect(await f.store.readTask(TASK)).toMatchObject({
            task: { activeRunId: next, consecutiveLost: 0 },
          });
          expect(
            (await f.store.listQueuedRuns()).map((run) => run.runId),
          ).toEqual([]);
          await f.store.enqueueRun({ runId: next, now: f.clock.now() });
          expect((await f.store.listQueuedRuns())[0]?.runId).toBe(next);
          await f.orchestrator.confirmDispatch(next);
          const token = String(wait).repeat(64).slice(0, 64);
          await f.store.claimQueuedRun({
            pipelines: ['claude'],
            now: f.clock.now(),
            claimedBy: 'executor',
            claimedBySubject: 'executor@example.com',
            tokenHash: token,
            placementAware: true,
          });
          runId = next;
          claimant = { ...claimant, claimFingerprint: token };
        }
      });

      it('charges a placement wait the executor never reported, which is not evidence of capacity', async () => {
        const f = await placementFixture();
        f.clock.advanceMinutes(16);
        const sweep = await f.orchestrator.sweepExpired();
        expect(sweep.lost.map((run) => run.runId)).toEqual([f.run.runId]);
        expect(sweep.lost[0]?.events.at(-1)?.note).toBe(
          'first heartbeat deadline exceeded',
        );
        expect(await f.store.readTask(TASK)).toMatchObject({
          task: { consecutiveLost: 1 },
        });
      });

      it('still charges a placed worker that never heartbeats against the retry budget', async () => {
        const f = await placementFixture();
        f.clock.advanceMinutes(1);
        await f.orchestrator.observeStartupPlacement(f.run.runId, f.claimant, {
          jobUid: 'original-job',
          observedAt: f.clock.now(),
          placed: true,
        });
        f.clock.advanceMinutes(16);
        const sweep = await f.orchestrator.sweepExpired();
        expect(sweep.lost[0]?.events.at(-1)).toMatchObject({
          note: 'first heartbeat deadline exceeded',
        });
        expect(await f.store.readTask(TASK)).toMatchObject({
          task: { consecutiveLost: 1 },
        });
        const retry = await f.store.readRun(sweep.retried[0]?.newRunId ?? '');
        expect(retry?.createdAt).toBe(f.clock.now());
      });

      it('refuses stale, replayed, wrong-owner and replacement-Job observations without reviving expired claims', async () => {
        const f = await placementFixture();
        f.clock.advanceMinutes(1);
        const observation = {
          jobUid: 'original-job',
          observedAt: f.clock.now(),
          placed: false,
        };
        expect(
          isRefusal(
            await f.orchestrator.observeStartupPlacement(
              f.run.runId,
              f.claimant,
              observation,
            ),
          ),
        ).toBe(false);
        const before = await f.store.readRun(f.run.runId);
        expect(
          await f.orchestrator.observeStartupPlacement(
            f.run.runId,
            f.claimant,
            observation,
          ),
        ).toMatchObject({ reason: 'stale-lease' });
        f.clock.advanceMinutes(1);
        for (const claimant of [
          { ...f.claimant, runner: 'other' },
          { ...f.claimant, subject: 'other' },
          { ...f.claimant, claimFingerprint: 'b'.repeat(64) },
        ]) {
          expect(
            await f.orchestrator.observeStartupPlacement(
              f.run.runId,
              claimant,
              {
                ...observation,
                observedAt: f.clock.now(),
              },
            ),
          ).toMatchObject({ reason: 'not-claimant' });
        }
        expect(
          await f.orchestrator.observeStartupPlacement(
            f.run.runId,
            f.claimant,
            {
              ...observation,
              jobUid: 'replacement',
              observedAt: f.clock.now(),
            },
          ),
        ).toMatchObject({ reason: 'not-claimant' });
        expect(
          await f.orchestrator.observeStartupPlacement(
            f.run.runId,
            f.claimant,
            {
              ...observation,
              observedAt: '2099-01-01T00:00:00.000Z',
            },
          ),
        ).toMatchObject({ reason: 'stale-lease' });
        expect(await f.store.readRun(f.run.runId)).toEqual(before);
        f.clock.advanceMinutes(14);
        expect(
          await f.orchestrator.observeStartupPlacement(
            f.run.runId,
            f.claimant,
            {
              ...observation,
              observedAt: f.clock.now(),
            },
          ),
        ).toMatchObject({ reason: 'stale-lease' });
        await f.orchestrator.sweepExpired();
        expect(
          await f.orchestrator.observeStartupPlacement(
            f.run.runId,
            f.claimant,
            {
              ...observation,
              observedAt: f.clock.now(),
            },
          ),
        ).toMatchObject({ reason: 'run-not-live' });
      });

      it('tolerates bounded executor clock skew while deadlines remain server-owned', async () => {
        const f = await placementFixture();
        f.clock.advanceMinutes(1);
        const skewed = new Date(Date.parse(f.clock.now()) + 1000).toISOString();
        expect(
          isRefusal(
            await f.orchestrator.observeStartupPlacement(
              f.run.runId,
              f.claimant,
              {
                jobUid: 'job',
                observedAt: skewed,
                placed: false,
              },
            ),
          ),
        ).toBe(false);
        expect(
          (await f.store.readRun(f.run.runId))?.queue?.startDeadlineAt,
        ).toBe(runStartDeadlineAt(f.clock.now()));
      });

      it('never manufactures a worker heartbeat or extends a worker lease through placement reports', async () => {
        const f = await placementFixture();
        f.clock.advanceMinutes(1);
        await f.orchestrator.renew(f.run.runId, f.claimant.claimFingerprint);
        const before = await f.store.readRun(f.run.runId);
        f.clock.advanceMinutes(1);
        await f.orchestrator.observeStartupPlacement(f.run.runId, f.claimant, {
          jobUid: 'original-job',
          observedAt: f.clock.now(),
          placed: true,
        });
        expect(await f.store.readRun(f.run.runId)).toEqual(before);
      });

      it('preserves first provider spawn across duplicate reports, settlement and retry', async () => {
        const f = await claimedFixture();
        const id = f.run.runId;
        const token = 'a'.repeat(64);
        await f.orchestrator.renew(id);
        expect(
          (await f.store.readRun(id))?.queue?.providerProcessStartedAt,
        ).toBeUndefined();
        f.clock.advanceMinutes(1);
        const observed = f.clock.now();
        await Promise.all([
          f.orchestrator.renew(id, token, true),
          f.orchestrator.renew(id, token, true),
        ]);
        expect(
          (await f.store.readRun(id))?.queue?.providerProcessStartedAt,
        ).toBe(observed);
        f.clock.advanceMinutes(1);
        await f.orchestrator.renew(id, token, true);
        expect(
          (await f.store.readRun(id))?.queue?.providerProcessStartedAt,
        ).toBe(observed);
        expect(
          await f.orchestrator.renew(id, 'b'.repeat(64), true),
        ).toMatchObject({ reason: 'not-claimant' });
        f.clock.advanceMinutes(121);
        expect(await f.orchestrator.renew(id, token, true)).toMatchObject({
          reason: 'stale-lease',
        });
        const sweep = await f.orchestrator.sweepExpired();
        expect(sweep.lost).toHaveLength(1);
        expect(
          (await f.store.readRun(id))?.queue?.providerProcessStartedAt,
        ).toBe(observed);
        const retry = sweep.retried[0];
        if (retry === undefined) throw new Error('expected automatic retry');
        expect(
          (await f.store.readRun(retry.newRunId))?.queue
            ?.providerProcessStartedAt,
        ).toBeUndefined();
        expect(await f.orchestrator.renew(id, token, true)).toMatchObject({
          refused: true,
        });
      });

      it('settles a launch with no callback at the startup deadline and atomically retries only twice', async () => {
        const f = await claimedFixture();
        let runId = f.run.runId;
        f.clock.advanceMinutes(14);
        expect(await f.orchestrator.sweepExpired()).toEqual({
          lost: [],
          retried: [],
        });
        f.clock.advanceMinutes(1);
        for (let attempt = 1; attempt <= 3; attempt += 1) {
          const [a, b] = await Promise.all([
            f.orchestrator.sweepExpired(),
            f.orchestrator.sweepExpired(),
          ]);
          const lost = [...a.lost, ...b.lost];
          const retries = [...a.retried, ...b.retried];
          expect(lost.map((run) => run.runId)).toEqual([runId]);
          expect(lost[0]?.events.at(-1)).toMatchObject({
            by: 'expiry',
            note: 'first heartbeat deadline exceeded',
          });
          expect(await f.orchestrator.renew(runId)).toMatchObject({
            refused: true,
          });
          expect(
            await f.orchestrator.report(runId, { ok: true }),
          ).toMatchObject({ refused: true });
          if (attempt === 3) {
            expect(retries).toEqual([]);
            expect(await f.store.readTask(TASK)).toMatchObject({
              task: { consecutiveLost: 3, runCount: 3 },
            });
            expect(
              (await f.store.readTask(TASK))?.task.activeRunId,
            ).toBeUndefined();
            break;
          }
          expect(retries).toHaveLength(1);
          const next = retries[0]?.newRunId as string;
          expect(await f.store.readRun(next)).toMatchObject({
            requestId: `retry:${runId}`,
            requestSource: 'auto-retry',
          });
          await f.store.enqueueRun({ runId: next, now: f.clock.now() });
          await f.orchestrator.confirmDispatch(next);
          await f.store.claimQueuedRun({
            pipelines: ['claude'],
            now: f.clock.now(),
            claimedBy: 'executor',
            claimedBySubject: 'executor@example.com',
            tokenHash: 'b'.repeat(64),
          });
          runId = next;
          f.clock.advanceMinutes(15);
        }
      });

      it.each([1, 14])(
        'accepts a heartbeat after %i minutes of bootstrap and then uses the renewable lease',
        async (bootstrapMinutes) => {
          const f = await claimedFixture();
          f.clock.advanceMinutes(bootstrapMinutes);
          const firstHeartbeatAt = f.clock.now();
          expect(await f.orchestrator.renew(f.run.runId)).not.toHaveProperty(
            'refused',
          );
          expect(
            (await f.store.readRun(f.run.runId))?.queue?.firstHeartbeatAt,
          ).toBe(f.clock.now());
          f.clock.advanceMinutes(100);
          expect(await f.orchestrator.sweepExpired()).toEqual({
            lost: [],
            retried: [],
          });
          await f.orchestrator.renew(f.run.runId);
          expect(
            (await f.store.readRun(f.run.runId))?.queue?.firstHeartbeatAt,
          ).toBe(firstHeartbeatAt);
          f.clock.advanceMinutes(121);
          expect((await f.orchestrator.sweepExpired()).lost).toHaveLength(1);
        },
      );

      it('fences a first heartbeat and completion at the deadline even before the sweep runs', async () => {
        const f = await claimedFixture();
        f.clock.advanceMinutes(15);
        expect(await f.orchestrator.renew(f.run.runId)).toMatchObject({
          refused: true,
          reason: 'stale-lease',
        });
        expect(
          await f.orchestrator.report(f.run.runId, { ok: true }),
        ).toMatchObject({ refused: true, reason: 'stale-lease' });
        expect((await f.orchestrator.sweepExpired()).retried).toHaveLength(1);
      });

      it('does not let concurrent expiry sweeps overwrite a claim released and reclaimed at their commit boundary', async () => {
        const { store, orchestrator, clock } = await fixture();
        const { run } = await started(orchestrator, 'startup-reclaim-race');
        await store.enqueueRun({ runId: run.runId, now: T0 });
        await orchestrator.confirmDispatch(run.runId);
        await store.claimQueuedRun({
          pipelines: ['claude'],
          now: T0,
          claimedBy: 'old-executor',
          claimedBySubject: 'executor@example.com',
          tokenHash: 'a'.repeat(64),
        });
        clock.advanceMinutes(15);
        let interleaved = false;
        const reclaim = async () => {
          if (interleaved) return;
          interleaved = true;
          expect(
            await store.releaseQueuedRunClaim({
              runId: run.runId,
              claimedBy: 'old-executor',
              tokenHash: 'a'.repeat(64),
              now: clock.now(),
            }),
          ).toBe(true);
          expect(
            await store.claimQueuedRun({
              pipelines: ['claude'],
              now: clock.now(),
              claimedBy: 'new-executor',
              claimedBySubject: 'executor@example.com',
              tokenHash: 'b'.repeat(64),
            }),
          ).toMatchObject({
            runId: run.runId,
            queue: { startDeadlineAt: '2026-08-15T12:30:00.000Z' },
          });
        };
        // Pause at the store's commit boundary. The legacy read/decide/apply
        // path has already made a stale decision here; an atomic run decision
        // must instead observe the fresh claim inside its transaction.
        const apply = store.apply.bind(store);
        const transactRun = store.transactRun.bind(store);
        const listExpiredRuns = store.listExpiredRuns.bind(store);
        let listed = 0;
        let releaseListings!: () => void;
        const bothListed = new Promise<void>((resolve) => {
          releaseListings = resolve;
        });
        // Both sweeps must select the old claim before either reaches its
        // committing transaction. No timing sleeps or scheduler luck needed.
        store.listExpiredRuns = async (now) => {
          const expired = await listExpiredRuns(now);
          expect(expired.map((candidate) => candidate.runId)).toEqual([
            run.runId,
          ]);
          listed += 1;
          if (listed === 2) releaseListings();
          await bothListed;
          return expired;
        };
        let reclaiming: Promise<void> | undefined;
        let freshTask: Awaited<ReturnType<OrchestratorStore['readTask']>>;
        const reclaimOnce = () =>
          (reclaiming ??= reclaim().then(async () => {
            freshTask = await store.readTask(run.task);
          }));
        store.apply = async (input) => {
          if (input.decision.run?.state === 'lost') await reclaimOnce();
          return apply(input);
        };
        store.transactRun = async (input) => {
          await reclaimOnce();
          return transactRun(input);
        };
        try {
          const sweeps = await Promise.all([
            orchestrator.sweepExpired(),
            orchestrator.sweepExpired(),
          ]);
          expect(sweeps).toEqual([
            { lost: [], retried: [] },
            { lost: [], retried: [] },
          ]);
          expect(interleaved).toBe(true);
          expect(await store.readRun(run.runId)).toMatchObject({
            state: 'running',
            queue: {
              claimedBy: 'new-executor',
              tokenHash: 'b'.repeat(64),
              startDeadlineAt: '2026-08-15T12:30:00.000Z',
            },
          });
          expect(await store.readTask(run.task)).toEqual(freshTask);
          expect((await store.listRuns(run.task)).map((r) => r.runId)).toEqual([
            run.runId,
          ]);
          expect(
            (await claimOutbox(store, clock.now())).map(
              (entry) => entry.entryId,
            ),
          ).toEqual([`dispatch/${run.runId}`]);
        } finally {
          store.apply = apply;
          store.transactRun = transactRun;
          store.listExpiredRuns = listExpiredRuns;
        }
      });

      it("keeps a run's evidence beside it, under the claim that reported it", async () => {
        const { clock, store, orchestrator, run } = await claimedFixture();
        const mine = 'a'.repeat(64);
        const theirs = 'b'.repeat(64);
        const evidenceOf = async () =>
          (
            await store.readRunEvidence([(await store.readRun(run.runId))!])
          ).get(run.runId);
        const record = (stopReason: 'end_turn' | 'max_tokens') => ({
          source: 'acp' as const,
          harness: 'openclaw' as const,
          stopReason,
          toolCallCount: 1,
          toolCalls: [
            { kind: 'execute' as const, status: 'completed' as const },
          ],
          usage: { inputTokens: 12, outputTokens: 3, totalTokens: 15 },
          durationMs: 2_500,
          recordedAt: clock.now(),
        });
        expect(await evidenceOf()).toBeUndefined();
        expect(await store.readRunEvidence([])).toEqual(new Map());
        // A run that was never claimed has no claim to read a record by.
        expect(await store.readRunEvidence([{ runId: run.runId }])).toEqual(
          new Map(),
        );

        // A claim the run is not held by writes a record of its own, which
        // the run's read never returns.
        expect(
          await store.writeRunEvidence({
            runId: run.runId,
            claimFingerprint: theirs,
            evidence: record('max_tokens'),
          }),
        ).toBe(true);
        expect(await evidenceOf()).toBeUndefined();

        const before = await store.readRun(run.runId);
        expect(
          await store.writeRunEvidence({
            runId: run.runId,
            claimFingerprint: mine,
            evidence: record('end_turn'),
          }),
        ).toBe(true);
        expect(await evidenceOf()).toEqual(record('end_turn'));
        // The run reads as it did: an older Console never sees the evidence,
        // and the write touched nothing a completion waits on.
        expect(await store.readRun(run.runId)).toEqual(before);

        // The first record under a claim stands.
        expect(
          await store.writeRunEvidence({
            runId: run.runId,
            claimFingerprint: mine,
            evidence: record('max_tokens'),
          }),
        ).toBe(false);
        expect(await evidenceOf()).toEqual(record('end_turn'));

        // Settling the run keeps its claim, and so its record. A write
        // still in flight when the run settled cannot replace it.
        await orchestrator.report(run.runId, { ok: true }, mine);
        expect((await store.readRun(run.runId))?.state).toBe('finished');
        expect(
          await store.writeRunEvidence({
            runId: run.runId,
            claimFingerprint: mine,
            evidence: record('max_tokens'),
          }),
        ).toBe(false);
        expect(await evidenceOf()).toEqual(record('end_turn'));
      });

      it('reads a reclaimed run through the claim that holds it now', async () => {
        const { clock, store, run } = await claimedFixture();
        const first = 'a'.repeat(64);
        const second = 'b'.repeat(64);
        const record = (toolCallCount: number) => ({
          source: 'acp' as const,
          harness: 'openclaw' as const,
          toolCallCount,
          toolCalls: [],
          recordedAt: clock.now(),
        });
        const evidenceOf = async () =>
          (
            await store.readRunEvidence([(await store.readRun(run.runId))!])
          ).get(run.runId);
        await store.writeRunEvidence({
          runId: run.runId,
          claimFingerprint: first,
          evidence: record(1),
        });
        expect(await evidenceOf()).toEqual(record(1));
        expect(
          await store.releaseQueuedRunClaim({
            runId: run.runId,
            claimedBy: 'executor',
            tokenHash: first,
            now: clock.now(),
          }),
        ).toBeTruthy();
        const reclaimed = await store.claimQueuedRun({
          pipelines: ['claude'],
          now: clock.now(),
          claimedBy: 'executor',
          claimedBySubject: 'executor@example.com',
          tokenHash: second,
        });
        expect(reclaimed?.runId).toBe(run.runId);
        // The earlier claim's record is not this claim's.
        expect(await evidenceOf()).toBeUndefined();
        await store.writeRunEvidence({
          runId: run.runId,
          claimFingerprint: second,
          evidence: record(2),
        });
        // And the earlier claim, still writing, changes nothing it reads.
        await store.writeRunEvidence({
          runId: run.runId,
          claimFingerprint: first,
          evidence: record(3),
        });
        expect(await evidenceOf()).toEqual(record(2));
      });

      it('stores a record whose cost was left out without the key', async () => {
        const { clock, store, run } = await claimedFixture();
        // A cost the record left out is a key holding `undefined`, exactly
        // as the route's parser hands it over.
        const parsed = runEvidenceSchema.parse({
          source: 'acp',
          harness: 'openclaw',
          toolCallCount: 0,
          toolCalls: [],
          usage: { inputTokens: 42, cost: { amount: 1, currency: 'BTC' } },
          recordedAt: clock.now(),
        });
        expect(parsed.usage).toHaveProperty('cost', undefined);
        expect(
          await store.writeRunEvidence({
            runId: run.runId,
            claimFingerprint: 'a'.repeat(64),
            evidence: parsed,
          }),
        ).toBe(true);
        const stored = (
          await store.readRunEvidence([(await store.readRun(run.runId))!])
        ).get(run.runId);
        expect(stored?.usage).toStrictEqual({ inputTokens: 42 });
      });

      it.each(['heartbeat', 'complete', 'exit'] as const)(
        'refuses an authenticated %s fingerprint after release/reclaim at the transaction boundary',
        async (operation) => {
          const { store, orchestrator, clock, run } = await claimedFixture();
          const original = store.transactRun.bind(store);
          let interleaved = false;
          let freshRun: Awaited<ReturnType<OrchestratorStore['readRun']>>;
          let freshTask: Awaited<ReturnType<OrchestratorStore['readTask']>>;
          store.transactRun = async (input) => {
            if (!interleaved) {
              interleaved = true;
              const released = await store.releaseQueuedRunClaim({
                runId: run.runId,
                claimedBy: 'executor',
                tokenHash: 'a'.repeat(64),
                now: clock.now(),
              });
              if (!released)
                throw new Error('original callback claim was not released');
              const claimed = await store.claimQueuedRun({
                pipelines: ['claude'],
                now: clock.now(),
                claimedBy: 'executor',
                claimedBySubject: 'executor@example.com',
                tokenHash: 'b'.repeat(64),
              });
              if (claimed?.runId !== run.runId)
                throw new Error('callback run was not reclaimed');
              freshRun = await store.readRun(run.runId);
              freshTask = await store.readTask(run.task);
            }
            return original(input);
          };
          try {
            const result =
              operation === 'heartbeat'
                ? await orchestrator.renew(run.runId, 'a'.repeat(64))
                : operation === 'complete'
                  ? await orchestrator.report(
                      run.runId,
                      { ok: true },
                      'a'.repeat(64),
                    )
                  : await orchestrator.executorExited(run.runId, {
                      subject: 'executor@example.com',
                      runner: 'executor',
                      claimFingerprint: 'a'.repeat(64),
                    });
            expect(interleaved).toBe(true);
            expect(result).toEqual({ refused: true, reason: 'not-claimant' });
            expect(await store.readRun(run.runId)).toEqual(freshRun);
            expect(await store.readTask(run.task)).toEqual(freshTask);
            expect(freshRun?.queue?.firstHeartbeatAt).toBeUndefined();
            expect(freshRun?.result).toBeUndefined();
          } finally {
            store.transactRun = original;
          }
        },
      );

      it('accepts matching callback fingerprints on supported claims', async () => {
        const f = await claimedFixture();
        f.clock.advanceMinutes(14);
        expect(
          await f.orchestrator.renew(f.run.runId, 'a'.repeat(64)),
        ).not.toHaveProperty('refused');
        f.clock.advanceMinutes(2);
        expect(
          await f.orchestrator.report(
            f.run.runId,
            { ok: true, ref: 'https://github.com/octo/example/pull/42' },
            'a'.repeat(64),
          ),
        ).not.toHaveProperty('refused');
        expect(await f.store.readRun(f.run.runId)).toMatchObject({
          state: 'finished',
          result: {
            ok: true,
            ref: 'https://github.com/octo/example/pull/42',
          },
        });
      });

      it.each(['heartbeat', 'complete'] as const)(
        'rechecks the execution deadline inside an authenticated %s transaction',
        async (operation) => {
          const f = await claimedFixture();
          await f.orchestrator.renew(f.run.runId, 'a'.repeat(64));
          const before = await f.store.readRun(f.run.runId);
          const taskBefore = await f.store.readTask(f.run.task);
          const original = f.store.transactRun.bind(f.store);
          f.store.transactRun = async (input) => {
            f.clock.advanceMinutes(120);
            return original(input);
          };
          try {
            const result =
              operation === 'heartbeat'
                ? await f.orchestrator.renew(f.run.runId, 'a'.repeat(64))
                : await f.orchestrator.report(
                    f.run.runId,
                    { ok: true },
                    'a'.repeat(64),
                  );
            expect(result).toEqual({ refused: true, reason: 'stale-lease' });
            expect(await f.store.readRun(f.run.runId)).toEqual(before);
            expect(await f.store.readTask(f.run.task)).toEqual(taskBefore);
          } finally {
            f.store.transactRun = original;
          }
        },
      );

      it('drops startup bookkeeping when a lifecycle read releases the claim and grants a fresh deadline on reclaim', async () => {
        const f = await claimedFixture();
        expect(
          await f.store.releaseQueuedRunClaim({
            runId: f.run.runId,
            claimedBy: 'executor',
            tokenHash: 'a'.repeat(64),
            now: f.clock.now(),
            deferredUntil: '2026-08-15T16:00:00.000Z',
          }),
        ).toBe(true);
        f.clock.advanceMinutes(180);
        expect(await f.orchestrator.sweepExpired()).toEqual({
          lost: [],
          retried: [],
        });
        expect(
          await f.store.claimQueuedRun({
            pipelines: ['claude'],
            now: f.clock.now(),
            claimedBy: 'executor',
            claimedBySubject: 'executor@example.com',
            tokenHash: 'b'.repeat(64),
          }),
        ).toBeUndefined();
        f.clock.advanceMinutes(60);
        const claimed = await f.store.claimQueuedRun({
          pipelines: ['claude'],
          now: f.clock.now(),
          claimedBy: 'executor',
          claimedBySubject: 'executor@example.com',
          tokenHash: 'b'.repeat(64),
        });
        expect(claimed?.queue?.startDeadlineAt).toBe(
          '2026-08-15T16:15:00.000Z',
        );
        expect(claimed?.queue?.firstHeartbeatAt).toBeUndefined();
      });
    });

    describe('live-run listing', () => {
      it('lists a live run regardless of its lease, and drops it once settled', async () => {
        const { clock, store, orchestrator } = await fixture();
        const live = await started(orchestrator, 'req-1');
        await orchestrator.confirmDispatch(live.run.runId);

        // Nowhere near its lease, so the expiry feed is empty -- but the
        // live feed still has it. That difference is the whole reason this
        // method exists (#1361): a terminal executor is settled on the
        // evidence, not on the lease.
        clock.advanceMinutes(1);
        expect(await store.listExpiredRuns(clock.now())).toEqual([]);
        expect((await store.listLiveRuns()).map((run) => run.runId)).toEqual([
          live.run.runId,
        ]);

        await orchestrator.report(live.run.runId, { ok: true });
        expect(await store.listLiveRuns()).toEqual([]);
      });
    });

    describe('merged pull request anchors', () => {
      it('lists the anchors of pull requests merged since a cutoff', async () => {
        const { store } = await fixture();
        const write = async (issue: number, mergedAt?: string | null) => {
          const anchor = { repo: 'octo/example', issue };
          const generation =
            await store.beginGithubAnchorProjectionRefresh(anchor);
          await store.applyGithubAnchorProjectionRefresh({
            anchor,
            generation,
            projection: {
              anchor,
              kind: 'pr',
              state: mergedAt ? 'closed' : 'open',
              title: `PR ${issue}`,
              body: '',
              url: `https://github.com/octo/example/pull/${issue}`,
              labels: [],
              assigneeLogins: [],
              ...(mergedAt === undefined ? {} : { mergedAt }),
              sourceUpdatedAt: '2026-11-25T12:00:00.000Z',
              observedAt: '2026-11-25T12:00:01.000Z',
            },
          });
        };
        await write(1, '2026-11-25T11:00:00.000Z');
        await write(2, '2026-11-24T09:00:00.000Z');
        await write(3, null);
        await write(4);

        expect(
          await store.listGithubAnchorsMergedSince('2026-11-24T12:00:00.000Z'),
        ).toEqual([{ repo: 'octo/example', issue: 1 }]);
      });
    });

    describe('GitHub anchor merge evidence', () => {
      it('reads only the merge-evidence fields, aligned with the anchors', async () => {
        // Title, url, labels, assignees and the source clocks are left out.
        const { store } = await fixture();
        const anchor = { repo: 'octo/example', issue: 7 };
        const generation =
          await store.beginGithubAnchorProjectionRefresh(anchor);
        await store.applyGithubAnchorProjectionRefresh({
          anchor,
          generation,
          projection: {
            anchor,
            kind: 'pr',
            state: 'closed',
            title: 'A long-bodied pull request',
            body: 'x'.repeat(2000),
            url: 'https://github.com/octo/example/pull/7',
            author: 'octocat',
            labels: ['agent:done'],
            assigneeLogins: ['octocat'],
            mergedAt: '2026-11-25T11:00:00.000Z',
            headRefName: 'feat/seven',
            sourceUpdatedAt: '2026-11-25T11:00:00.000Z',
            observedAt: '2026-11-25T11:00:01.000Z',
          },
        });

        expect(
          await store.readGithubAnchorMergeEvidence([
            anchor,
            { repo: 'octo/example', issue: 8 },
          ]),
        ).toEqual([
          {
            anchor,
            kind: 'pr',
            state: 'closed',
            author: 'octocat',
            mergedAt: '2026-11-25T11:00:00.000Z',
            headRefName: 'feat/seven',
            body: 'x'.repeat(2000),
          },
          undefined,
        ]);
      });
    });

    describe('stored item state refresh', () => {
      it('recomputes a task’s stored item state and reports a missing task', async () => {
        const { store, orchestrator } = await fixture();
        const parked = await started(orchestrator, 'req-refresh');
        await orchestrator.report(parked.run.runId, {
          ok: true,
          summary: 'park',
        });

        expect(await store.refreshTaskDerived(parked.run.task)).toBe(true);
        const refreshed = await store.readTask(parked.run.task);
        expect(refreshed?.derived).toEqual(
          taskDerivedFrom(
            refreshed!.task,
            await store.listRuns(parked.run.task),
          ),
        );
        expect(refreshed?.derived?.state).toBe('parked');
        expect(
          await store.refreshTaskDerived({
            workId: '01J5Z3K9QX8F0N2B4V6C8D1E9Z',
          }),
        ).toBe(false);
      });
    });

    describe('tasks by stored sort key', () => {
      it('lists only stopped tasks, newest first, and pages them by cursor', async () => {
        const { clock, store, orchestrator } = await fixture();
        const begin = async (issue: number) => {
          const outcome = await orchestrator.request({
            taskId: { repo: 'octo/example', issue },
            requestId: `sort-${issue}`,
            pipeline: 'claude',
            work: TASK_WORK,
          });
          if (isRefusal(outcome)) throw new Error(outcome.reason);
          return decidedRun(outcome);
        };
        const parked = await begin(1);
        const failed = await begin(2);
        await begin(3); // stays running
        await orchestrator.report(parked.runId, { ok: true, summary: 'park' });
        clock.advanceMinutes(1);
        await orchestrator.report(failed.runId, { ok: false });

        const stopped = await store.listTasksBySortKey('stoppedAt');
        expect(stopped.map((entry) => entry.task.task)).toEqual([
          failed.task,
          parked.task,
        ]);
        expect(await store.listTasksBySortKey('eventAt')).toEqual([]);

        const [first] = await store.listTasksBySortKey('stoppedAt', 1);
        const rest = await store.listTasksBySortKey('stoppedAt', 1, {
          updatedAt: first!.derived!.stoppedAt!,
          taskKey: taskKey(first!.task.task),
        });
        expect(rest.map((entry) => entry.task.task)).toEqual([parked.task]);
      });
    });

    describe('runs by reported summary', () => {
      it('lists the task and update time of runs that reported a summary since a time', async () => {
        const { clock, store, orchestrator } = await fixture();
        const old = await started(orchestrator, 'req-old');
        await orchestrator.report(old.run.runId, { ok: true, summary: 'park' });
        clock.advanceMinutes(1);
        const since = clock.now();
        const parked = await started(orchestrator, 'req-park');
        await orchestrator.report(parked.run.runId, {
          ok: true,
          summary: 'park',
        });
        const live = await started(orchestrator, 'req-live');

        const parks = await store.listRunRefsWithSummary('park', since);
        const settled = await store.readRun(parked.run.runId);

        expect(parks).toEqual([
          { task: parked.run.task, updatedAt: settled?.updatedAt },
        ]);
        expect(await store.listRunRefsWithSummary('report', since)).toEqual([]);
        expect(live.run.task).toEqual(parked.run.task);
      });
    });

    describe('native-task listing', () => {
      it('lists native anchors only, never GitHub-anchored tasks', async () => {
        const { store, orchestrator } = await fixture();
        const workId = '01J5Z3K9QX8F0N2B4V6C8D1E3G';

        await orchestrator.request({
          taskId: { workId },
          requestId: workId,
          pipeline: 'claude',
          work: { origin: { principal: 'user:jlapenna' } },
        });
        await started(orchestrator, 'req-github');

        const native = await store.listNativeTasks();

        expect(native.map((entry) => entry.task.task)).toEqual([{ workId }]);
        expect(native[0]?.revision).toBe(1);
      });

      it('filters native state before applying the page limit and cursor', async () => {
        const { store, orchestrator } = await fixture();
        const older = { workId: '01J5Z3K9QX8F0N2B4V6C8D1E3A' };
        const newer = { workId: '01J5Z3K9QX8F0N2B4V6C8D1E3B' };
        for (const taskId of [older, newer]) {
          const requested = await orchestrator.request({
            taskId,
            requestId: taskId.workId,
            pipeline: 'claude',
            work: { origin: { principal: 'user:jlapenna' } },
          });
          if (isRefusal(requested)) throw new Error(requested.reason);
          if (taskId === older) {
            await orchestrator.report(decidedRun(requested).runId, {
              ok: true,
            });
          }
        }
        const github = await started(orchestrator, 'req-github');
        await orchestrator.report(github.run.runId, { ok: true });

        const first = await store.listNativeTasks(1, undefined, 'done');
        expect(first.map((entry) => entry.task.task)).toEqual([older]);
        expect(await store.listNativeTasks(1, older.workId, 'done')).toEqual(
          [],
        );
      });

      it('orders newest-first and honors a limit', async () => {
        const { store, orchestrator } = await fixture();
        // Ascending ULIDs, requested in ascending order -- "newest" here
        // means "sorts last", exactly what real ULIDs guarantee for tasks
        // created in order.
        const workA = '01J5Z3K9QX8F0N2B4V6C8D1E3A';
        const workB = '01J5Z3K9QX8F0N2B4V6C8D1E3B';
        const workC = '01J5Z3K9QX8F0N2B4V6C8D1E3C';
        for (const workId of [workA, workB, workC]) {
          await orchestrator.request({
            taskId: { workId },
            requestId: workId,
            pipeline: 'claude',
            work: { origin: { principal: 'user:jlapenna' } },
          });
        }

        const all = await store.listNativeTasks();
        expect(all.map((entry) => entry.task.task)).toEqual([
          { workId: workC },
          { workId: workB },
          { workId: workA },
        ]);

        const limited = await store.listNativeTasks(2);
        expect(limited.map((entry) => entry.task.task)).toEqual([
          { workId: workC },
          { workId: workB },
        ]);
      });

      it('pages past `limit` via `before`, reaching an item the first page cannot see', async () => {
        // Issue #1546: `work-router.ts`'s `list` used to call this with
        // only `limit`, so anything past the newest `limit` native tasks
        // was invisible to every caller no matter how it filtered --
        // including a caller (the session-expiry open-item sweep) looking
        // for a specific still-open item that happened to predate a busy
        // stretch of newer ones. `before` is the fix: page by the last
        // `workId` of the previous page until the store itself is
        // exhausted.
        const { store, orchestrator } = await fixture();
        const workA = '01J5Z3K9QX8F0N2B4V6C8D1E3A';
        const workB = '01J5Z3K9QX8F0N2B4V6C8D1E3B';
        const workC = '01J5Z3K9QX8F0N2B4V6C8D1E3C';
        for (const workId of [workA, workB, workC]) {
          await orchestrator.request({
            taskId: { workId },
            requestId: workId,
            pipeline: 'claude',
            work: { origin: { principal: 'user:jlapenna' } },
          });
        }

        // A `limit`-only read never reaches `workA`: it is the oldest of
        // three, and a page of 2 is entirely `workC`/`workB`.
        const firstPage = await store.listNativeTasks(2);
        expect(firstPage.map((entry) => entry.task.task)).toEqual([
          { workId: workC },
          { workId: workB },
        ]);

        // Paging with `before` set to the first page's last `workId`
        // reaches the item a single bounded read drops.
        const secondPage = await store.listNativeTasks(2, workB);
        expect(secondPage.map((entry) => entry.task.task)).toEqual([
          { workId: workA },
        ]);

        // The store is now exhausted: one more page, one more cursor,
        // comes back empty -- the signal a paginating caller uses to stop
        // rather than loop forever.
        const thirdPage = await store.listNativeTasks(2, workA);
        expect(thirdPage).toEqual([]);
      });
    });

    describe('all-anchor task listing', () => {
      it('includes GitHub and native anchors, newest-updated first, with a stable cursor', async () => {
        const { clock, store, orchestrator } = await fixture();
        const githubOld: TaskId = { repo: 'octo/example', issue: 1 };
        const native: TaskId = { workId: '01J5Z3K9QX8F0N2B4V6C8D1E3A' };
        const githubNew: TaskId = { repo: 'octo/example', issue: 2 };

        await orchestrator.request({
          taskId: githubOld,
          requestId: 'github-old',
          pipeline: 'claude',
          work: TASK_WORK,
        });
        clock.advanceMinutes(1);
        await orchestrator.request({
          taskId: native,
          requestId: 'native',
          pipeline: 'claude',
          work: TASK_WORK,
        });
        clock.advanceMinutes(1);
        await orchestrator.request({
          taskId: githubNew,
          requestId: 'github-new',
          pipeline: 'claude',
          work: TASK_WORK,
        });

        const firstPage = await store.listTasks(2);
        expect(firstPage.map((entry) => entry.task.task)).toEqual([
          githubNew,
          native,
        ]);

        const last = firstPage[1];
        if (last === undefined) throw new Error('expected a cursor task');
        const secondPage = await store.listTasks(2, {
          updatedAt: last.task.updatedAt,
          taskKey: taskKey(last.task.task),
        });
        expect(secondPage.map((entry) => entry.task.task)).toEqual([githubOld]);
      });

      it('uses the task key to page distinct same-instant decisions without dropping either', async () => {
        const { store, orchestrator } = await fixture();
        const first: TaskId = { repo: 'octo/example', issue: 1 };
        const second: TaskId = { repo: 'octo/example', issue: 2 };
        await orchestrator.request({
          taskId: first,
          requestId: 'first',
          pipeline: 'claude',
          work: TASK_WORK,
        });
        await orchestrator.request({
          taskId: second,
          requestId: 'second',
          pipeline: 'claude',
          work: TASK_WORK,
        });

        const firstPage = await store.listTasks(1);
        const cursorTask = firstPage[0];
        if (cursorTask === undefined) throw new Error('expected a cursor task');
        const secondPage = await store.listTasks(1, {
          updatedAt: cursorTask.task.updatedAt,
          taskKey: taskKey(cursorTask.task.task),
        });
        expect(
          [...firstPage, ...secondPage].map((entry) => entry.task.task),
        ).toEqual(expect.arrayContaining([first, second]));
      });
    });

    describe('the queue claim state', () => {
      // WORK_ID_RE (model.ts) requires exactly 26 Crockford base32
      // characters, excluding I, L, O, U. Deriving the id straight from
      // `requestId` (e.g. 'q1', 'q2') would fail that regex, so this pulls
      // out only the digits and pads them into a fixed, charset-safe id.
      function queueWorkId(requestId: string): string {
        const digits = requestId.replace(/\D/gu, '').padStart(16, '0');
        return `01TESTQVEV${digits}`;
      }

      async function queuedRun(
        orchestrator: Orchestrator,
        requestId: string,
        pipeline = 'claude',
        priority?: QueuePriority,
      ) {
        const outcome = await orchestrator.request({
          taskId: { workId: queueWorkId(requestId) },
          requestId,
          pipeline,
          priority,
          work: TASK_WORK,
        });
        if (isRefusal(outcome)) throw new Error('unexpected refusal');
        return decidedRun(outcome);
      }

      it('leaves background runs queued when a claim skips them', async () => {
        const clock = new TestClock(T0);
        const store = await makeStore();
        const orchestrator = new Orchestrator(store, clock);
        const background = await queuedRun(
          orchestrator,
          'skip-1',
          'claude',
          'background',
        );
        await store.enqueueRun({ runId: background.runId, now: T0 });
        const claim = (skipBackground?: true) =>
          store.claimQueuedRun({
            pipelines: ['claude'],
            now: T0,
            claimedBy: 'executor',
            claimedBySubject: 'test',
            tokenHash: 'a'.repeat(64),
            skipBackground,
          });
        expect(await claim(true)).toBeUndefined();
        const normal = await queuedRun(orchestrator, 'skip-2');
        await store.enqueueRun({ runId: normal.runId, now: T0 });
        expect((await claim(true))?.runId).toBe(normal.runId);
        expect((await claim())?.runId).toBe(background.runId);
      });

      it('claims a rerouted unclaimed review in its original place in line', async () => {
        const clock = new TestClock(T0);
        const store = await makeStore();
        const pipelines = ['claude', 'codex'];
        const orchestrator = new Orchestrator(store, clock, {
          pipelines,
          allowedPipelines: () => pipelines,
        });
        const review = async (
          issue: number,
          pipeline: string,
          alternative?: string,
        ) => {
          const outcome = await orchestrator.request({
            taskId: { repo: 'octo/example', issue },
            requestId: `place-${issue}`,
            pipeline,
            params: { mode: 'review' },
            ...(alternative === undefined
              ? {}
              : {
                  providerFallback: {
                    principal: 'user:operator',
                    allowedPipelines: [alternative],
                  },
                }),
            work: TASK_WORK,
          });
          if (isRefusal(outcome)) throw new Error(outcome.reason);
          const run = decidedRun(outcome);
          await store.enqueueRun({ runId: run.runId, now: clock.now() });
          return run;
        };
        // C waits on claude from T; A is admitted to codex ten minutes later.
        const waiting = await review(1, 'claude', 'codex');
        clock.advanceMinutes(10);
        const younger = await review(2, 'codex');
        clock.advanceMinutes(30);
        expect(await orchestrator.rerouteQueued()).toEqual([
          { fromRunId: waiting.runId, newRunId: expect.any(String) },
        ]);
        const moved = await store.readActiveRun({
          repo: 'octo/example',
          issue: 1,
        });
        assert(moved);
        expect(moved).toMatchObject({
          pipeline: 'codex',
          createdAt: clock.now(),
          queuedSince: T0,
        });
        await store.enqueueRun({ runId: moved.runId, now: clock.now() });
        const claim = await store.claimQueuedRun({
          pipelines: ['codex'],
          now: clock.now(),
          claimedBy: 'fixture',
          claimedBySubject: 'executor@example.com',
          tokenHash: 'a'.repeat(64),
        });
        expect(claim?.runId).toBe(moved.runId);
        expect(claim?.runId).not.toBe(younger.runId);
      });

      it('counts active reviews of cooling and switched-off providers toward the total (#4443)', async () => {
        const clock = new TestClock(T0);
        const store = await makeStore();
        const pipelines = ['claude', 'codex', 'agy', 'opencode'];
        const orchestrator = new Orchestrator(store, clock, {
          pipelines,
          allowedPipelines: () => pipelines,
        });
        const claim = (
          tokenHash = 'a'.repeat(64),
          requested: readonly string[] = pipelines,
        ) =>
          store.claimQueuedRun({
            pipelines: requested,
            now: clock.now(),
            claimedBy: 'fixture',
            claimedBySubject: 'executor@example.com',
            tokenHash,
          });
        const review = async (issue: number, pipeline: string) => {
          const outcome = await orchestrator.request({
            taskId: { repo: 'octo/example', issue },
            requestId: `total-${issue}`,
            pipeline,
            params: { mode: 'review' },
            work: TASK_WORK,
          });
          if (isRefusal(outcome)) throw new Error(outcome.reason);
          const { runId } = decidedRun(outcome);
          await store.enqueueRun({ runId, now: clock.now() });
          return runId;
        };
        const limited = await review(1, 'claude');
        expect((await claim('b'.repeat(64)))?.runId).toBe(limited);
        for (const [issue, pipeline] of [
          [2, 'claude'],
          [3, 'agy'],
          [4, 'codex'],
        ] as const) {
          const runId = await review(issue, pipeline);
          expect((await claim())?.runId).toBe(runId);
        }
        // Claude hits its limit: one of its reviews ends, one stays active.
        await orchestrator.report(
          limited,
          {
            ok: false,
            summary: 'provider-capacity',
            message: 'Selected model is at capacity.',
          },
          'b'.repeat(64),
        );
        const status = await store.readQueueAdmissionStatus({
          pipelines,
          now: clock.now(),
        });
        expect(status.providers[0]).toMatchObject({
          pipeline: 'claude',
          liveClaims: 1,
          cooldown: expect.anything(),
        });
        const fourth = await review(5, 'agy');
        expect((await claim())?.runId).toBe(fourth);
        await review(6, 'opencode');
        expect(await claim()).toBeUndefined();
        // Agy is switched off, so claims stop asking for it.
        expect(
          await claim(undefined, ['claude', 'codex', 'opencode']),
        ).toBeUndefined();
        // Implementation work still gets the free slot.
        const coding = await queuedRun(
          orchestrator,
          'total-coding',
          'opencode',
        );
        await store.enqueueRun({ runId: coding.runId, now: clock.now() });
        expect((await claim())?.runId).toBe(coding.runId);
      });

      it('commits priority service turns with concurrent claims, preserving the background bound', async () => {
        const { store, clock } = await fixture();
        // Keep every class eligible throughout all seven reservations without
        // spending emulator time on surplus requests: 4:2:1 service leaves
        // one queued item in each class after this 5:3:2 initial backlog.
        // This case exercises claim transactions. Seed the same valid queued
        // decisions directly, rather than serializing unrelated request-history
        // queries and enqueue transactions before the shared-cursor race.
        const backlog: Promise<void>[] = [];
        for (let index = 0; index < 5; index++) {
          for (const [offset, priority, count] of [
            [100, 'urgent', 5],
            [200, 'normal', 3],
            [300, 'background', 2],
          ] as const) {
            if (index >= count) continue;
            const requestId = `q${offset + index}`;
            const decision = requestRun({
              now: clock.now(),
              task: undefined,
              activeRun: undefined,
              taskId: { workId: queueWorkId(requestId) },
              requestId,
              pipeline: 'claude',
              priority,
              work: TASK_WORK,
            });
            if (isRefusal(decision)) throw new Error('unexpected refusal');
            backlog.push(
              store.apply({
                decision: {
                  ...decision,
                  run: { ...decidedRun(decision), queue: { state: 'queued' } },
                },
                expectedRevision: undefined,
              }),
            );
            clock.advanceMinutes(1);
          }
        }
        await Promise.all(backlog);
        // Race the normal/background boundary after five committed turns.
        // A stale concurrent cursor must not serve another normal run and
        // starve background work. One pair exercises that atomic contract
        // without paying three independent SDK conflict/backoff rounds.
        const claims = [];
        for (const count of [1, 1, 1, 1, 1, 2]) {
          claims.push(
            ...(await Promise.all(
              Array.from({ length: count }, (_, index) =>
                store.claimQueuedRun({
                  pipelines: ['claude'],
                  now: clock.now(),
                  claimedBy: `priority-runner-${claims.length + index}`,
                  claimedBySubject: 'executor@example.com',
                  tokenHash: 'a'.repeat(64),
                }),
              ),
            )),
          );
        }
        expect(claims.every((run) => run !== undefined)).toBe(true);
        expect(new Set(claims.map((run) => run?.runId)).size).toBe(7);
        expect(
          claims
            .map((run) => run?.priority)
            .filter((priority) => priority === 'urgent'),
        ).toHaveLength(4);
        expect(
          claims
            .map((run) => run?.priority)
            .filter((priority) => priority === 'normal'),
        ).toHaveLength(2);
        expect(
          claims
            .map((run) => run?.priority)
            .filter((priority) => priority === 'background'),
        ).toHaveLength(1);
        expect(
          (await store.listQueuedRuns()).map((run) => run.priority).sort(),
        ).toEqual(['background', 'normal', 'urgent']);
      });

      it('enqueueRun is idempotent and listQueuedRuns finds it', async () => {
        const { store, orchestrator } = await fixture();
        const run = await queuedRun(orchestrator, 'q1');
        await store.enqueueRun({ runId: run.runId, now: T0 });
        await store.enqueueRun({ runId: run.runId, now: T0 }); // idempotent
        const queued = await store.listQueuedRuns();
        expect(queued.map((r) => r.runId)).toEqual([run.runId]);
        expect(queued[0]?.queue).toEqual({ state: 'queued' });
      });

      it('holds a run until its start time, then queues it from that time', async () => {
        const { store, orchestrator } = await fixture();
        const startAt = '2026-08-15T14:00:00.000Z';
        const outcome = await orchestrator.request({
          taskId: { workId: queueWorkId('q-start') },
          requestId: 'q-start',
          pipeline: 'claude',
          startAt,
          work: TASK_WORK,
        });
        if (isRefusal(outcome)) throw new Error('unexpected refusal');
        const { runId, leaseExpiresAt } = decidedRun(outcome);
        // Until the outbox queues it, only the lease keeps it from a retry.
        expect(leaseExpiresAt > startAt).toBe(true);
        await store.enqueueRun({ runId, now: T0 });
        expect(await store.readRun(runId)).toMatchObject({
          startAt,
          queuedSince: startAt,
          queue: { state: 'queued', deferredUntil: startAt },
        });
        const claim = (now: string) =>
          store.claimQueuedRun({
            pipelines: ['claude'],
            now,
            claimedBy: 'runner-1',
            claimedBySubject: 'executor@example.com',
            tokenHash: 'a'.repeat(64),
          });
        expect(await claim('2026-08-15T13:59:59.999Z')).toBeUndefined();
        expect((await claim(startAt))?.runId).toBe(runId);
      });

      it('retires an unclaimed queue on cancellation', async () => {
        const { store, orchestrator } = await fixture();
        const run = await queuedRun(orchestrator, 'q30');
        await store.enqueueRun({ runId: run.runId, now: T0 });
        await orchestrator.cancel(run.runId);
        expect(await store.readRun(run.runId)).toMatchObject({
          state: 'canceled',
          queue: { state: 'retired' },
        });
      });

      it('ignores stale enqueue work after cancellation before dispatch', async () => {
        const { store, orchestrator } = await fixture();
        const run = await queuedRun(orchestrator, 'q34');
        await orchestrator.cancel(run.runId);
        const canceled = await store.readRun(run.runId);
        expect(canceled).toMatchObject({ state: 'canceled' });
        expect(canceled?.queue).toBeUndefined();
        await store.enqueueRun({ runId: run.runId, now: T0 });
        expect(await store.readRun(run.runId)).toEqual(canceled);
      });

      it('does not let terminal queue remnants consume listing or claim capacity', async () => {
        const { store, orchestrator } = await fixture();
        const terminal = await queuedRun(orchestrator, 'q31');
        await store.enqueueRun({ runId: terminal.runId, now: T0 });
        await orchestrator.cancel(terminal.runId);
        // Restore the shape written before queue retirement at settlement.
        await store.transactRun({
          runId: terminal.runId,
          decide: ({ task, run }) => {
            if (task === undefined || run === undefined)
              throw new Error('missing canceled fixture');
            return {
              task: task.task,
              run: { ...run, queue: { state: 'queued' } },
              outbox: [],
            };
          },
        });
        const live = await queuedRun(orchestrator, 'q32');
        await store.enqueueRun({ runId: live.runId, now: T0 });

        expect((await store.listQueuedRuns(1)).map((run) => run.runId)).toEqual(
          [live.runId],
        );
        const claimed = await store.claimQueuedRun({
          pipelines: ['claude'],
          now: T0,
          claimedBy: 'executor',
          claimedBySubject: 'executor@example.com',
          tokenHash: 'a'.repeat(64),
        });
        expect(claimed?.runId).toBe(live.runId);
        expect(await store.readRun(terminal.runId)).toMatchObject({
          state: 'canceled',
          queue: { state: 'queued' },
        });
      });

      it('retires the queue when an internal report settles an unclaimed run', async () => {
        const { store, orchestrator } = await fixture();
        const run = await queuedRun(orchestrator, 'q33');
        await store.enqueueRun({ runId: run.runId, now: T0 });
        await orchestrator.report(run.runId, { ok: true });
        expect(await store.readRun(run.runId)).toMatchObject({
          state: 'finished',
          queue: { state: 'retired' },
        });
      });

      it('skips a queued review retry while allowing implementation claims', async () => {
        const { store, orchestrator } = await fixture();
        const result = await orchestrator.request({
          taskId: { workId: queueWorkId('q35') },
          requestId: 'q35',
          pipeline: 'claude',
          work: TASK_WORK,
          params: { mode: 'review' },
        });
        if (isRefusal(result)) throw new Error('unexpected review refusal');
        const review = decidedRun(result);
        const implementation = await queuedRun(orchestrator, 'q36');
        for (const run of [review, implementation]) {
          await store.enqueueRun({ runId: run.runId, now: T0 });
        }
        await store.transactRun({
          runId: review.runId,
          decide: ({ task, run }) => {
            if (task === undefined || run === undefined)
              throw new Error('missing review fixture');
            return {
              task: task.task,
              run: { ...run, requestSource: 'auto-retry' },
              outbox: [],
            };
          },
        });
        const claim = {
          pipelines: ['claude'],
          now: T0,
          claimedBy: 'executor',
          claimedBySubject: 'executor@example.com',
          tokenHash: 'a'.repeat(64),
        };
        expect(
          (await store.claimQueuedRun({ ...claim, excludeReviews: true }))
            ?.runId,
        ).toBe(implementation.runId);
        expect(
          await store.claimQueuedRun({ ...claim, excludeReviews: true }),
        ).toBeUndefined();
        expect((await store.claimQueuedRun(claim))?.runId).toBe(review.runId);
      });

      it('claimQueuedRun picks the oldest queued run for a matching pipeline', async () => {
        const { store, orchestrator, clock } = await fixture();
        const first = await queuedRun(orchestrator, 'q1');
        await store.enqueueRun({ runId: first.runId, now: T0 });
        clock.advanceMinutes(1);
        const second = await queuedRun(orchestrator, 'q2');
        await store.enqueueRun({ runId: second.runId, now: clock.now() });

        const claimed = await store.claimQueuedRun({
          pipelines: ['claude'],
          now: clock.now(),
          claimedBy: 'runner-1',
          claimedBySubject: 'executor@example.com',
          tokenHash: 'b'.repeat(64),
        });
        expect(claimed?.runId).toBe(first.runId);
        expect(claimed?.queue).toMatchObject({
          state: 'claimed',
          claimedBy: 'runner-1',
          tokenHash: 'b'.repeat(64),
        });
      });

      it('records the claiming principal subject durably with the claim', async () => {
        const { store, orchestrator } = await fixture();
        const run = await queuedRun(orchestrator, 'q-subject');
        await store.enqueueRun({ runId: run.runId, now: T0 });

        await store.claimQueuedRun({
          pipelines: ['claude'],
          now: T0,
          claimedBy: 'runner-1',
          claimedBySubject: 'executor@example.iam.gserviceaccount.com',
          tokenHash: 'c'.repeat(64),
        });

        expect((await store.readRun(run.runId))?.queue).toMatchObject({
          state: 'claimed',
          claimedBy: 'runner-1',
          claimedBySubject: 'executor@example.iam.gserviceaccount.com',
        });
      });

      it('gives exactly one of two concurrent claimants the queued run', async () => {
        const { store, orchestrator } = await fixture();
        const run = await queuedRun(orchestrator, 'q1');
        await store.enqueueRun({ runId: run.runId, now: T0 });

        // Concurrent, not sequential (final-review fix): two claims fired
        // via Promise.all, the same shape as the outbox's own "gives
        // exactly one of two concurrent claimants each entry" test above.
        // A sequential await-then-await pair only proves the SECOND call
        // sees the FIRST call's already-committed write; it says nothing
        // about whether the store's own compare-and-set actually
        // serializes two in-flight claims against each other, which is
        // exactly what a real race between two runner hosts polling at
        // once needs -- and exactly what FirestoreStore's transaction
        // retry is for (this contract also runs against a live emulator;
        // see store-contract.spec.ts).
        const [first, second] = await Promise.all([
          store.claimQueuedRun({
            pipelines: ['claude'],
            now: T0,
            claimedBy: 'runner-1',
            claimedBySubject: 'executor@example.com',
            tokenHash: 'c'.repeat(64),
          }),
          store.claimQueuedRun({
            pipelines: ['claude'],
            now: T0,
            claimedBy: 'runner-2',
            claimedBySubject: 'executor@example.com',
            tokenHash: 'd'.repeat(64),
          }),
        ]);
        const winners = [first, second].filter((r) => r !== undefined);
        expect(winners).toHaveLength(1);
        const winner = winners[0];
        expect(winner?.runId).toBe(run.runId);
        // Whichever claimant won, ITS OWN tokenHash landed -- proves the
        // store committed one claimant's write atomically rather than
        // merging fields from both racing calls.
        const expectedTokenHash =
          winner?.queue?.claimedBy === 'runner-1'
            ? 'c'.repeat(64)
            : 'd'.repeat(64);
        expect(winner?.queue?.tokenHash).toBe(expectedTokenHash);
      });

      it('releases only the exact live claim identity back to the queue', async () => {
        const { store, orchestrator } = await fixture();
        const run = await queuedRun(orchestrator, 'q33');
        await store.enqueueRun({ runId: run.runId, now: T0 });
        await orchestrator.confirmDispatch(run.runId);
        await store.claimQueuedRun({
          pipelines: ['claude'],
          now: T0,
          claimedBy: 'uncertain-runner',
          claimedBySubject: 'executor@example.com',
          tokenHash: 'f'.repeat(64),
        });

        await expect(
          store.releaseQueuedRunClaim({
            runId: run.runId,
            claimedBy: 'wrong-runner',
            tokenHash: 'f'.repeat(64),
            now: T0,
          }),
        ).resolves.toBe(false);
        await expect(
          store.releaseQueuedRunClaim({
            runId: run.runId,
            claimedBy: 'uncertain-runner',
            tokenHash: 'f'.repeat(64),
            now: T0,
          }),
        ).resolves.toBe(true);
        expect(await store.readRun(run.runId)).toMatchObject({
          state: 'running',
          queue: { state: 'queued' },
        });
      });

      it('serializes a guarded cancellation against a queue claim', async () => {
        const { store, orchestrator } = await fixture();
        const run = await queuedRun(orchestrator, 'q4');
        await store.enqueueRun({ runId: run.runId, now: T0 });
        await orchestrator.confirmDispatch(run.runId);

        const [claim, cancellation] = await Promise.all([
          store.claimQueuedRun({
            pipelines: ['claude'],
            now: T0,
            claimedBy: 'racing-runner',
            claimedBySubject: 'executor@example.com',
            tokenHash: 'e'.repeat(64),
          }),
          orchestrator.cancelUnclaimedBefore({
            runId: run.runId,
            notAfter: T0,
          }),
        ]);
        const stored = await store.readRun(run.runId);
        if (stored?.state === 'canceled') {
          expect(stored.queue?.state).toBe('retired');
          expect(cancellation).not.toHaveProperty('refused');
          expect(claim).toBeUndefined();
        } else {
          expect(stored).toMatchObject({
            state: 'running',
            queue: { state: 'claimed', claimedBy: 'racing-runner' },
          });
          expect(cancellation).toMatchObject({
            refused: true,
            reason: 'run-already-claimed',
          });
        }
      });

      it('serializes concurrent fair claims and distributes them across waiting providers', async () => {
        const { store, orchestrator, clock } = await fixture();
        const claudeFirst = await queuedRun(orchestrator, 'q5', 'claude');
        await store.enqueueRun({ runId: claudeFirst.runId, now: clock.now() });
        clock.advanceMinutes(1);
        const claudeSecond = await queuedRun(orchestrator, 'q6', 'claude');
        await store.enqueueRun({ runId: claudeSecond.runId, now: clock.now() });
        clock.advanceMinutes(1);
        const opencode = await queuedRun(orchestrator, 'q7', 'opencode');
        await store.enqueueRun({ runId: opencode.runId, now: clock.now() });

        const claims = await Promise.all([
          store.claimQueuedRun({
            pipelines: ['claude', 'opencode'],
            now: clock.now(),
            claimedBy: 'runner-1',
            claimedBySubject: 'executor@example.com',
            tokenHash: '6'.repeat(64),
          }),
          store.claimQueuedRun({
            pipelines: ['claude', 'opencode'],
            now: clock.now(),
            claimedBy: 'runner-2',
            claimedBySubject: 'executor@example.com',
            tokenHash: '7'.repeat(64),
          }),
        ]);

        expect(claims.map((run) => run?.runId).sort()).toEqual(
          [claudeFirst.runId, opencode.runId].sort(),
        );
        expect((await store.readRun(claudeSecond.runId))?.queue?.state).toBe(
          'queued',
        );
      });

      it('atomically enforces exclusive provider ceilings across concurrent claims', async () => {
        for (const [pipeline, offset, ceiling] of [
          ['opencode', 40, 2],
          ['codex', 50, 1],
        ] as const) {
          const { store, orchestrator, clock } = await fixture();
          const runs = [];
          for (let index = 0; index <= ceiling; index++) {
            const run = await queuedRun(
              orchestrator,
              `q${offset + index}`,
              pipeline,
            );
            await store.enqueueRun({ runId: run.runId, now: clock.now() });
            runs.push(run);
            clock.advanceMinutes(1);
          }

          const claims = await Promise.all(
            runs.map((_, index) =>
              store.claimQueuedRun({
                pipelines: [pipeline],
                now: clock.now(),
                claimedBy: `runner-${index}`,
                claimedBySubject: 'executor@example.com',
                tokenHash: String(index + 4).repeat(64),
              }),
            ),
          );

          expect(claims.filter((run) => run !== undefined)).toHaveLength(
            ceiling,
          );
          expect(
            (await store.listQueuedRuns()).map((run) => run.runId),
          ).toEqual([runs[ceiling]?.runId]);
        }
      });

      it('admits claw runtime claims only to a grant listing it, with no store ceiling', async () => {
        const { store, orchestrator, clock } = await fixture();
        const runs = [];
        for (const value of [60, 61, 62]) {
          const run = await queuedRun(
            orchestrator,
            `q${value}`,
            'claw-investigator',
          );
          await store.enqueueRun({ runId: run.runId, now: clock.now() });
          runs.push(run);
          clock.advanceMinutes(1);
        }
        // The shared executor's grant does not list the claw pipeline.
        expect(
          await store.claimQueuedRun({
            pipelines: ['claude', 'codex', 'opencode', 'agy', 'goose'],
            now: clock.now(),
            claimedBy: 'shared-runner',
            claimedBySubject: 'shared@example.com',
            tokenHash: '6'.repeat(64),
          }),
        ).toBeUndefined();
        const claims = await Promise.all(
          ['7', '8', '9'].map((digit, index) =>
            store.claimQueuedRun({
              pipelines: ['claw-investigator'],
              now: clock.now(),
              claimedBy: `zone-runner-${index}`,
              claimedBySubject: 'zone@example.com',
              tokenHash: digit.repeat(64),
            }),
          ),
        );
        // The executor runtime bounds claw concurrency, not the store.
        expect(claims.filter((run) => run !== undefined)).toHaveLength(3);
        expect(await store.listQueuedRuns()).toEqual([]);
      });

      it.each([
        {
          summary: 'provider-limit',
          message: 'quota unavailable',
          minutes: 15,
        },
        {
          summary: 'provider-limit',
          message: "You've hit your weekly limit · resets 12am (UTC)",
          minutes: 720,
        },
      ])(
        'holds only the quota-limited provider after $summary ($message) until its deadline',
        async ({ summary, message, minutes }) => {
          const { store, orchestrator, clock } = await fixture();
          const failed = await queuedRun(orchestrator, 'q901');
          await store.enqueueRun({ runId: failed.runId, now: clock.now() });
          const claim = {
            pipelines: ['claude'],
            now: clock.now(),
            claimedBy: 'quota-test',
            claimedBySubject: 'executor@example.com',
            tokenHash: 'a'.repeat(64),
          };
          await store.claimQueuedRun(claim);
          await orchestrator.report(failed.runId, {
            ok: false,
            summary,
            message,
          });

          const held = await queuedRun(orchestrator, 'q902');
          const healthy = await queuedRun(orchestrator, 'q903', 'opencode');
          await store.enqueueRun({ runId: held.runId, now: clock.now() });
          await store.enqueueRun({ runId: healthy.runId, now: clock.now() });
          expect(
            (
              await store.claimQueuedRun({
                ...claim,
                pipelines: ['claude', 'opencode'],
              })
            )?.runId,
          ).toBe(healthy.runId);
          await orchestrator.report(healthy.runId, { ok: true });
          expect((await store.readRun(held.runId))?.queue?.state).toBe(
            'queued',
          );
          clock.advanceMinutes(minutes - 1);
          expect(
            await store.claimQueuedRun({ ...claim, now: clock.now() }),
          ).toBeUndefined();
          await orchestrator.sweepExpired();
          expect((await store.readTask(held.task))?.task.consecutiveLost).toBe(
            0,
          );
          clock.advanceMinutes(1);
          expect(
            (await store.claimQueuedRun({ ...claim, now: clock.now() }))?.runId,
          ).toBe(held.runId);
        },
      );

      it('reports priority queue eligibility without bypassing provider ceilings or deferral', async () => {
        const { store, orchestrator, clock } = await fixture();
        const runs = [];
        for (const [index, priority] of (
          ['background', 'normal', 'urgent'] as const
        ).entries()) {
          const run = await queuedRun(
            orchestrator,
            `q${970 + index}`,
            'codex',
            priority,
          );
          await store.enqueueRun({ runId: run.runId, now: clock.now() });
          runs.push(run);
          clock.advanceMinutes(1);
        }
        const claim = {
          pipelines: ['codex'],
          now: clock.now(),
          claimedBy: 'priority-status-test',
          claimedBySubject: 'executor@example.com',
          tokenHash: 'a'.repeat(64),
        };
        expect(
          (await store.readQueueAdmissionStatus(claim)).providers[0],
        ).toMatchObject({ queued: 3, deferred: 0, liveClaims: 0, eligible: 3 });
        const claimed = await store.claimQueuedRun(claim);
        expect(claimed).toMatchObject({
          runId: runs[2]?.runId,
          priority: 'urgent',
        });
        if (claimed === undefined) throw new Error('missing priority claim');
        expect(
          (await store.readQueueAdmissionStatus(claim)).providers[0],
        ).toMatchObject({ queued: 2, deferred: 0, liveClaims: 1, eligible: 0 });
        expect(await store.claimQueuedRun(claim)).toBeUndefined();
        await store.releaseQueuedRunClaim({
          runId: claimed.runId,
          claimedBy: claim.claimedBy,
          tokenHash: claim.tokenHash,
          now: clock.now(),
          deferredUntil: new Date(
            Date.parse(clock.now()) + 60_000,
          ).toISOString(),
        });
        expect(
          (await store.readQueueAdmissionStatus(claim)).providers[0],
        ).toMatchObject({ queued: 3, deferred: 1, liveClaims: 0, eligible: 2 });
        const next = await store.claimQueuedRun(claim);
        expect(next).toMatchObject({
          runId: runs[1]?.runId,
          priority: 'normal',
        });
        expect(
          (await store.readQueueAdmissionStatus(claim)).providers[0],
        ).toMatchObject({ queued: 2, deferred: 1, liveClaims: 1, eligible: 0 });
      });

      it('reports durable queue eligibility with provider ceilings, deferral and terminal claims', async () => {
        const { store, orchestrator, clock } = await fixture();
        const first = await queuedRun(orchestrator, 'q951', 'codex');
        const second = await queuedRun(orchestrator, 'q952', 'codex');
        for (const run of [first, second])
          await store.enqueueRun({ runId: run.runId, now: clock.now() });
        const claim = {
          pipelines: ['codex'],
          now: clock.now(),
          claimedBy: 'status-test',
          claimedBySubject: 'executor@example.com',
          tokenHash: 'a'.repeat(64),
        };
        expect((await store.readQueueAdmissionStatus(claim)).providers).toEqual(
          [
            {
              pipeline: 'codex',
              queued: 2,
              deferred: 0,
              eligible: 2,
              liveClaims: 0,
              maxLiveClaims: 1,
            },
          ],
        );
        const claimed = await store.claimQueuedRun(claim);
        expect(claimed).toBeDefined();
        if (claimed === undefined) throw new Error('missing claim');
        expect(
          (await store.readQueueAdmissionStatus(claim)).providers[0],
        ).toMatchObject({ queued: 1, liveClaims: 1, eligible: 0 });
        const deadline = new Date(
          Date.parse(clock.now()) + 60_000,
        ).toISOString();
        await store.releaseQueuedRunClaim({
          runId: claimed.runId,
          claimedBy: claim.claimedBy,
          tokenHash: claim.tokenHash,
          now: clock.now(),
          deferredUntil: deadline,
        });
        expect(
          (await store.readQueueAdmissionStatus(claim)).providers[0],
        ).toMatchObject({ queued: 2, deferred: 1, liveClaims: 0, eligible: 1 });
        await orchestrator.cancel(second.runId, 'operator canceled');
        expect(
          (await store.readQueueAdmissionStatus(claim)).providers[0],
        ).toMatchObject({ queued: 1, deferred: 1, liveClaims: 0, eligible: 0 });
        clock.advanceMinutes(1);
        const current = { ...claim, now: clock.now() };
        expect(
          (await store.readQueueAdmissionStatus(current)).providers[0],
        ).toMatchObject({ queued: 1, deferred: 0, eligible: 1 });
        expect((await store.claimQueuedRun(current))?.runId).toBe(
          claimed.runId,
        );
        await orchestrator.report(claimed.runId, { ok: true });
        expect(
          (await store.readQueueAdmissionStatus(current)).providers[0],
        ).toMatchObject({ queued: 0, liveClaims: 0, eligible: 0 });
      });

      it('orders a deferred release by its next eligibility, behind runs queued before then', async () => {
        const { store, orchestrator, clock } = await fixture();
        const runs = [
          await queuedRun(orchestrator, 'q981'),
          await queuedRun(orchestrator, 'q982'),
          await queuedRun(orchestrator, 'q983'),
        ];
        for (const run of runs)
          await store.enqueueRun({ runId: run.runId, now: clock.now() });
        const claim = (now: string) => ({
          pipelines: ['claude'],
          now,
          claimedBy: 'order-test',
          claimedBySubject: 'executor@example.com',
          tokenHash: 'a'.repeat(64),
        });
        const deferTick = async () => {
          const claimed = await store.claimQueuedRun(claim(clock.now()));
          if (claimed === undefined) throw new Error('missing claim');
          await store.releaseQueuedRunClaim({
            runId: claimed.runId,
            claimedBy: 'order-test',
            tokenHash: 'a'.repeat(64),
            now: clock.now(),
            deferredUntil: new Date(
              Date.parse(clock.now()) + 10 * 60_000,
            ).toISOString(),
          });
          clock.advanceMinutes(5);
          return claimed.runId;
        };
        // One claim per maintenance tick, each released with a deferral.
        expect(await deferTick()).toBe(runs[0]?.runId);
        expect(await deferTick()).toBe(runs[1]?.runId);
        // The first deferral has expired, but the third run queued before it
        // became eligible again.
        expect(await deferTick()).toBe(runs[2]?.runId);
        expect(await deferTick()).toBe(runs[0]?.runId);
        expect((await store.listQueuedRuns()).map((run) => run.runId)).toEqual([
          runs[1]?.runId,
          runs[2]?.runId,
          runs[0]?.runId,
        ]);
        // A release without a deferral keeps its place in line.
        const head = await store.claimQueuedRun(claim(clock.now()));
        expect(head?.runId).toBe(runs[1]?.runId);
        await store.releaseQueuedRunClaim({
          runId: runs[1]?.runId ?? '',
          claimedBy: 'order-test',
          tokenHash: 'a'.repeat(64),
          now: clock.now(),
        });
        expect((await store.claimQueuedRun(claim(clock.now())))?.runId).toBe(
          runs[1]?.runId,
        );
      });

      it('reports the authoritative quota hold and removes its admission effect exactly at reset', async () => {
        const { store, orchestrator, clock } = await fixture();
        const failed = await queuedRun(orchestrator, 'q961');
        const held = await queuedRun(orchestrator, 'q962');
        await orchestrator.report(failed.runId, {
          ok: false,
          summary: 'provider-limit',
          message: 'quota unavailable',
        });
        await store.enqueueRun({ runId: held.runId, now: clock.now() });
        const input = { pipelines: ['claude', 'codex'], now: clock.now() };
        const snapshot = await store.readQueueAdmissionStatus(input);
        expect(snapshot).toMatchObject({
          observedAt: clock.now(),
          provenance: 'orchestrator',
        });
        expect(snapshot.providers[0]).toMatchObject({
          queued: 1,
          eligible: 0,
          cooldown: {
            pipeline: 'claude',
            runId: failed.runId,
            observedAt: clock.now(),
            expiresAt: '2026-08-15T12:15:00.000Z',
          },
        });
        expect(snapshot.providers[1]).toMatchObject({ queued: 0, eligible: 0 });
        clock.advanceMinutes(15);
        expect(
          (await store.readQueueAdmissionStatus({ ...input, now: clock.now() }))
            .providers[0],
        ).toMatchObject({ queued: 1, eligible: 1 });
        expect(
          (
            await store.claimQueuedRun({
              ...input,
              now: clock.now(),
              claimedBy: 'reset-test',
              claimedBySubject: 'executor@example.com',
              tokenHash: 'b'.repeat(64),
            })
          )?.runId,
        ).toBe(held.runId);
      });

      it('claimQueuedRun ignores a non-matching pipeline', async () => {
        const { store, orchestrator } = await fixture();
        const run = await queuedRun(orchestrator, 'q1');
        await store.enqueueRun({ runId: run.runId, now: T0 });
        const claimed = await store.claimQueuedRun({
          pipelines: ['codex'],
          now: T0,
          claimedBy: 'runner-1',
          claimedBySubject: 'executor@example.com',
          tokenHash: 'e'.repeat(64),
        });
        expect(claimed).toBeUndefined();
      });

      it('admits a waiting alternate ahead of a saturated provider and preserves provider FIFO', async () => {
        const { store, orchestrator, clock } = await fixture();
        for (const requestId of ['q8', 'q9']) {
          const run = await queuedRun(orchestrator, requestId, 'claude');
          await store.enqueueRun({ runId: run.runId, now: clock.now() });
          await store.claimQueuedRun({
            pipelines: ['claude'],
            now: clock.now(),
            claimedBy: `saturated-${requestId}`,
            claimedBySubject: 'executor@example.com',
            tokenHash: '8'.repeat(64),
          });
          clock.advanceMinutes(1);
        }
        const claudeFirst = await queuedRun(orchestrator, 'q10', 'claude');
        await store.enqueueRun({
          runId: claudeFirst.runId,
          now: clock.now(),
        });
        clock.advanceMinutes(1);
        const claudeSecond = await queuedRun(orchestrator, 'q11', 'claude');
        await store.enqueueRun({
          runId: claudeSecond.runId,
          now: clock.now(),
        });
        clock.advanceMinutes(1);
        const opencodeFirst = await queuedRun(orchestrator, 'q12', 'opencode');
        await store.enqueueRun({
          runId: opencodeFirst.runId,
          now: clock.now(),
        });
        clock.advanceMinutes(1);
        const opencodeSecond = await queuedRun(orchestrator, 'q13', 'opencode');
        await store.enqueueRun({
          runId: opencodeSecond.runId,
          now: clock.now(),
        });
        clock.advanceMinutes(1);
        const opencodeThird = await queuedRun(orchestrator, 'q14', 'opencode');
        await store.enqueueRun({
          runId: opencodeThird.runId,
          now: clock.now(),
        });

        const claimed: string[] = [];
        for (let index = 0; index < 3; index++) {
          const run = await store.claimQueuedRun({
            pipelines: ['opencode', 'claude'],
            now: clock.now(),
            claimedBy: `runner-${index}`,
            claimedBySubject: 'executor@example.com',
            tokenHash: String(index).repeat(64),
          });
          if (run !== undefined) claimed.push(run.runId);
        }

        expect(claimed).toEqual([
          opencodeFirst.runId,
          opencodeSecond.runId,
          claudeFirst.runId,
        ]);
        expect((await store.readRun(opencodeThird.runId))?.queue?.state).toBe(
          'queued',
        );
        expect((await store.readRun(claudeSecond.runId))?.queue?.state).toBe(
          'queued',
        );
      });

      it.each([
        ['pi', 'opencode'],
        ['opencode', 'pi'],
      ])(
        'holds %s behind two claimed %s even with separate executor grants',
        async (waiting, active) => {
          const { store, orchestrator, clock } = await fixture();
          const claim = async (pipeline: string, id: string) => {
            const run = await queuedRun(orchestrator, id, pipeline);
            await store.enqueueRun({ runId: run.runId, now: clock.now() });
            return store.claimQueuedRun({
              pipelines: [pipeline],
              now: clock.now(),
              claimedBy: 'runner-' + id,
              claimedBySubject: 'executor@example.com',
              tokenHash: '8'.repeat(64),
            });
          };
          expect((await claim(active, 'q20'))?.pipeline).toBe(active);
          expect((await claim(active, 'q21'))?.pipeline).toBe(active);
          expect(await claim(waiting, 'q22')).toBeUndefined();
        },
      );

      it('admits two OpenCode runs and then its FIFO head after capacity releases', async () => {
        const { store, orchestrator, clock } = await fixture();
        const runs = [];
        for (const requestId of ['q20', 'q21', 'q22']) {
          const run = await queuedRun(orchestrator, requestId, 'opencode');
          await store.enqueueRun({ runId: run.runId, now: clock.now() });
          runs.push(run);
          clock.advanceMinutes(1);
        }
        const claim = (runner: string, tokenDigit: string) =>
          store.claimQueuedRun({
            pipelines: ['opencode'],
            now: clock.now(),
            claimedBy: runner,
            claimedBySubject: 'executor@example.com',
            tokenHash: tokenDigit.repeat(64),
          });

        expect((await claim('runner-1', 'a'))?.runId).toBe(runs[0]?.runId);
        expect((await claim('runner-2', 'b'))?.runId).toBe(runs[1]?.runId);
        expect(await claim('runner-3', 'c')).toBeUndefined();

        const first = runs[0];
        if (first === undefined) throw new Error('expected first run');
        await orchestrator.report(first.runId, { ok: true });
        expect((await claim('runner-3', 'c'))?.runId).toBe(runs[2]?.runId);
      });

      it('does not admit a second live Codex claim against its exclusive credential lease', async () => {
        const { store, orchestrator, clock } = await fixture();
        for (const requestId of ['q30', 'q31']) {
          const run = await queuedRun(orchestrator, requestId, 'codex');
          await store.enqueueRun({ runId: run.runId, now: clock.now() });
          clock.advanceMinutes(1);
        }
        const claim = (runner: string, tokenDigit: string) =>
          store.claimQueuedRun({
            pipelines: ['codex'],
            now: clock.now(),
            claimedBy: runner,
            claimedBySubject: 'executor@example.com',
            tokenHash: tokenDigit.repeat(64),
          });

        expect(await claim('runner-1', 'a')).toBeDefined();
        expect(await claim('runner-2', 'b')).toBeUndefined();
      });
    });

    describe('a stale run can never overwrite its successor', () => {
      it('refuses a renew from a run that already lost the lock, after a fresh run took it', async () => {
        const { clock, store, orchestrator } = await fixture();
        const stale = await started(orchestrator, 'req-1');
        clock.advanceMinutes(121);
        // The task's lock is immediately handed to the auto-retry -- that's
        // the "fresh run" here, not a manual re-request (which would now be
        // refused as task-busy while the retry is live).
        const swept = await orchestrator.sweepExpired();
        const freshRunId = swept.retried[0]?.newRunId;
        if (freshRunId === undefined) throw new Error('expected an auto-retry');
        const late = await orchestrator.renew(stale.run.runId);
        expect(isRefusal(late)).toBe(true);
        expect((await store.readActiveRun(TASK))?.runId).toBe(freshRunId);
      });
    });
  });
}

const SCHEDULE_T0 = '2026-08-15T12:00:00.000Z';

/**
 * Behavioural contract every `ScheduleStore` implementation must satisfy,
 * parallel to {@link runOrchestratorStoreContract}. Configuration changes,
 * occurrence admission and settlement share one atomic schedule owner;
 * writeSchedule remains a low-level fixture/import writer.
 */
export function runScheduleStoreContract(
  name: string,
  makeStore: () => ScheduleStore | Promise<ScheduleStore>,
): void {
  describe(`ScheduleStore contract: ${name}`, () => {
    function schedule(over: Partial<Schedule> = {}): Schedule {
      return {
        scheduleId: '01J5Z3K9QX8F0N2B4V6C8D1E3G',
        cron: '*/15 * * * *',
        spec: { title: 't' },
        enabled: true,
        createdBy: 'user:jlapenna',
        createdAt: SCHEDULE_T0,
        updatedAt: SCHEDULE_T0,
        ...over,
      };
    }

    it('admits only one configuration update at the same revision', async () => {
      const store = await makeStore();
      const initial = schedule({ revision: 1 });
      await store.writeSchedule(initial);
      const results = await Promise.all(
        ['first', 'second'].map((title) =>
          store.mutateSchedule(initial.scheduleId, (current) => {
            if (current?.revision !== 1) return undefined;
            return { ...current, revision: 2, spec: { title } };
          }),
        ),
      );
      expect(results.filter((result) => result !== undefined)).toHaveLength(1);
      expect((await store.readSchedule(initial.scheduleId))?.revision).toBe(2);
    });

    it('keeps an admitted pending occurrence after deletion, without listing the schedule', async () => {
      const store = await makeStore();
      const initial = schedule({ revision: 1 });
      await store.writeSchedule(initial);
      const pendingTick = {
        slotAt: SCHEDULE_T0,
        itemId: '01J5Z3K9QX8F0N2B4V6C8D1E3H',
        revision: 1,
        spec: initial.spec,
        createdBy: initial.createdBy,
      };
      await store.mutateSchedule(initial.scheduleId, (current) => {
        if (current === undefined) throw new Error('Missing schedule fixture');
        return { ...current, pendingTick };
      });
      await store.mutateSchedule(initial.scheduleId, (current) => {
        if (current === undefined) throw new Error('Missing schedule fixture');
        return {
          ...current,
          revision: 2,
          enabled: false,
          deletedAt: SCHEDULE_T0,
        };
      });
      expect(await store.listSchedules()).toEqual([]);
      expect(await store.listEnabledSchedules()).toEqual([]);
      expect((await store.listTickSchedules())[0]?.pendingTick).toEqual(
        pendingTick,
      );
      await store.mutateSchedule(initial.scheduleId, (current) => {
        if (current === undefined) throw new Error('Missing schedule fixture');
        const { pendingTick: _pending, ...rest } = current;
        return rest;
      });
      expect(await store.listTickSchedules()).toEqual([]);
      expect((await store.readSchedule(initial.scheduleId))?.deletedAt).toBe(
        SCHEDULE_T0,
      );
    });

    it('fills a visible page after newer deletion tombstones', async () => {
      const store = await makeStore();
      const ids = [
        '01J5Z3K9QX8F0N2B4V6C8D1E3A',
        '01J5Z3K9QX8F0N2B4V6C8D1E3B',
        '01J5Z3K9QX8F0N2B4V6C8D1E3C',
      ];
      for (const scheduleId of ids)
        await store.writeSchedule(
          schedule({
            scheduleId,
            ...(scheduleId === ids[2]
              ? { deletedAt: SCHEDULE_T0, enabled: false }
              : {}),
          }),
        );
      expect((await store.listSchedules(2)).map((s) => s.scheduleId)).toEqual([
        ids[1],
        ids[0],
      ]);
    });

    it('round-trips a written schedule', async () => {
      const store = await makeStore();
      await store.writeSchedule(schedule());
      expect(await store.readSchedule('01J5Z3K9QX8F0N2B4V6C8D1E3G')).toEqual(
        schedule(),
      );
    });

    it('round-trips successful and closed occurrence metadata', async () => {
      const store = await makeStore();
      const withOptionals = schedule({
        lastSlotAt: SCHEDULE_T0,
        lastItemId: '01J5Z3K9QX8F0N2B4V6C8D1E3H',
        disabledReason: 'grant-revoked',
        lastClosedSlotAt: SCHEDULE_T0,
        revision: 2,
      });
      await store.writeSchedule(withOptionals);
      expect(await store.readSchedule('01J5Z3K9QX8F0N2B4V6C8D1E3G')).toEqual(
        withOptionals,
      );
    });

    it('reads undefined for an unknown schedule', async () => {
      const store = await makeStore();
      expect(await store.readSchedule('missing')).toBeUndefined();
    });

    it('overwrites on a second write (last write wins)', async () => {
      const store = await makeStore();
      await store.writeSchedule(schedule());
      await store.writeSchedule(schedule({ enabled: false }));
      expect(
        (await store.readSchedule('01J5Z3K9QX8F0N2B4V6C8D1E3G'))?.enabled,
      ).toBe(false);
    });

    it('lists newest first and honors a limit', async () => {
      const store = await makeStore();
      const ids = [
        '01J5Z3K9QX8F0N2B4V6C8D1E3A',
        '01J5Z3K9QX8F0N2B4V6C8D1E3B',
        '01J5Z3K9QX8F0N2B4V6C8D1E3C',
      ];
      for (const scheduleId of ids) {
        await store.writeSchedule(schedule({ scheduleId }));
      }
      expect((await store.listSchedules()).map((s) => s.scheduleId)).toEqual(
        [...ids].reverse(),
      );
      expect((await store.listSchedules(2)).map((s) => s.scheduleId)).toEqual([
        '01J5Z3K9QX8F0N2B4V6C8D1E3C',
        '01J5Z3K9QX8F0N2B4V6C8D1E3B',
      ]);
    });

    it('lists only enabled schedules', async () => {
      const store = await makeStore();
      await store.writeSchedule(
        schedule({ scheduleId: '01J5Z3K9QX8F0N2B4V6C8D1E3D', enabled: true }),
      );
      await store.writeSchedule(
        schedule({
          scheduleId: '01J5Z3K9QX8F0N2B4V6C8D1E3E',
          enabled: false,
        }),
      );
      expect(
        (await store.listEnabledSchedules()).map((s) => s.scheduleId),
      ).toEqual(['01J5Z3K9QX8F0N2B4V6C8D1E3D']);
    });
  });
}
