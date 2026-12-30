import { describe, expect, it } from 'vitest';

import { decidedRun, isRefusal } from './decide';
import { FirestoreStore } from './firestore-store';
import { MemoryStore } from './memory-store';
import {
  type AgentDispatchHolds,
  providerFallbackSchema,
  type QueuePriority,
  type ReviewClaimPolicy,
  type Run,
  RUN_ID_MAX_LENGTH,
  runSchema,
  type TaskId,
} from './model';
import { Orchestrator } from './orchestrator';
import { providerCooldownForRun } from './provider-cooldown';
import {
  rerouteQueuedRun,
  rerouteStalledReview,
  settleProviderFallback,
} from './provider-fallback';
import {
  type OrchestratorStore,
  QUEUE_PIPELINE_MAX_LIVE_CLAIMS,
} from './store';

const NOW = '2026-10-10T02:00:00.000Z';
const PIPELINES = ['claude', 'codex', 'opencode'];
const TASK = { repo: 'octo/example', issue: 2198 } satisfies TaskId;
const WORK = { spec: { title: 'Explicit fallback contract' } };

function runFallbackContract(
  name: string,
  createStore: () => OrchestratorStore,
) {
  function fixture() {
    const store = createStore();
    let grants = [...PIPELINES];
    let currentTime = NOW;
    let reviewPolicy: ReviewClaimPolicy | undefined = {};
    let agentDispatch: AgentDispatchHolds | undefined = {
      off: [],
      onSince: {},
    };
    const orchestrator = new Orchestrator(
      store,
      { now: () => currentTime },
      {
        pipelines: PIPELINES,
        allowedPipelines: (_task, run) =>
          run.providerFallback?.principal === 'user:operator' ? grants : [],
        reviewClaimPolicy: async () => reviewPolicy,
        agentDispatch: async () => agentDispatch,
      },
    );
    return {
      store,
      orchestrator,
      now: () => currentTime,
      setReviewPolicy(policy: ReviewClaimPolicy | undefined) {
        reviewPolicy = policy;
      },
      setAgentDispatch(holds: AgentDispatchHolds | undefined) {
        agentDispatch = holds;
      },
      advanceMinutes(minutes: number) {
        currentTime = new Date(
          Date.parse(currentTime) + minutes * 60_000,
        ).toISOString();
      },
      revoke(pipelines: string[]) {
        grants = pipelines;
      },
      async request(
        input: {
          task?: TaskId;
          pipeline?: string;
          priority?: QueuePriority;
          alternatives?: string[];
          params?: Record<string, string>;
          operatorReviewRequest?: Run['operatorReviewRequest'];
        } = {},
      ) {
        const task = input.task ?? TASK;
        const result = await orchestrator.request({
          taskId: task,
          requestId: 'caller-request',
          pipeline: input.pipeline ?? 'claude',
          priority: input.priority,
          work: WORK,
          ...(input.params === undefined ? {} : { params: input.params }),
          ...(input.operatorReviewRequest === undefined
            ? {}
            : { operatorReviewRequest: input.operatorReviewRequest }),
          ...(input.alternatives === undefined
            ? {}
            : {
                providerFallback: {
                  principal: 'user:operator',
                  allowedPipelines: input.alternatives,
                },
              }),
        });
        if (isRefusal(result)) throw new Error(result.reason);
        return decidedRun(result);
      },
      async limit(run: Run) {
        return orchestrator.report(run.runId, {
          ok: false,
          summary: 'provider-limit',
        });
      },
    };
  }

  describe(`superseded review settlement: ${name}`, () => {
    it.each(['agent-failed', 'agent-timeout', 'provider-limit'])(
      'mints no successor for a superseded review that ends %s',
      async (summary) => {
        const f = fixture();
        const original = await f.request({
          params: { mode: 'review', reviewHead: 'a'.repeat(40) },
          alternatives: ['codex', 'opencode'],
        });
        const task = await f.store.readTask(TASK);
        if (task === undefined) throw new Error('missing task');
        const run: Run = {
          ...original,
          state: 'finished',
          result: { ok: false, summary },
          reviewSuperseded: { head: 'b'.repeat(40), observedAt: NOW },
          updatedAt: NOW,
        };
        const settled = {
          task: { ...task.task, activeRunId: undefined },
          run,
          outbox: [],
        };
        const fallback = {
          now: NOW,
          authorizedPipelines: PIPELINES,
          availablePipelines: PIPELINES,
          uncooledPipelines: PIPELINES,
        };
        expect(settleProviderFallback({ ...fallback, settled })).toBe(settled);
        // Unmarked, the same settlement hands the round to another provider.
        const { reviewSuperseded: _marker, ...unmarked } = run;
        const handedOff = settleProviderFallback({
          ...fallback,
          settled: { ...settled, run: unmarked },
        });
        if (isRefusal(handedOff)) throw new Error(handedOff.reason);
        expect(handedOff.task.activeRunId).toBeDefined();
        expect(handedOff.task.activeRunId).not.toBe(run.runId);
        // A provider stop keeps its summary, so its cooldown still opens.
        expect(providerCooldownForRun(run) !== undefined).toBe(
          summary === 'provider-limit',
        );
      },
    );
  });

  describe(`stalled review reroute: ${name}`, () => {
    it('leaves a review alone while the hourly review budget explains its wait', async () => {
      const f = fixture();
      // Admitted at 02:07; by 03:02 it is 55 minutes old.
      f.advanceMinutes(7);
      const queued = await f.request({
        params: { mode: 'review' },
        alternatives: ['codex', 'opencode'],
      });
      await f.store.enqueueRun({ runId: queued.runId, now: f.now() });
      const task = (await f.store.readTask(TASK))?.task;
      const run = await f.store.readRun(queued.runId);
      if (task === undefined || run === undefined)
        throw new Error('missing queued review');
      const startedAt = '2026-10-10T03:00:00.000Z';
      const reroute = (
        now: string,
        window?: {
          claimedPipelines: string[];
          exhausted: boolean;
          unreadable?: true;
        },
      ) =>
        rerouteStalledReview({
          now,
          task,
          run,
          authorizedPipelines: PIPELINES,
          // A spent budget leaves no provider free to claim now.
          availablePipelines: window?.exhausted === true ? [] : PIPELINES,
          uncooledPipelines: PIPELINES,
          ...(window === undefined
            ? {}
            : { reviewBudgetWindow: { startedAt, ...window } }),
        });
      const MINUTE_02 = '2026-10-10T03:02:00.000Z';
      const MINUTE_31 = '2026-10-10T03:31:00.000Z';
      const deliberate = { refused: true, reason: 'work-spec-mismatch' };
      // The window just refilled: the wait was the budget, not the provider.
      expect(
        reroute(MINUTE_02, { claimedPipelines: [], exhausted: false }),
      ).toEqual(deliberate);
      // Spent again, and its provider has claimed in this window.
      expect(
        reroute(MINUTE_31, { claimedPipelines: ['claude'], exhausted: true }),
      ).toEqual(deliberate);
      // An unreadable allowance lets no provider claim, so the empty claim
      // record proves nothing about this lane: hold, as before.
      expect(
        reroute(MINUTE_31, {
          claimedPipelines: [],
          exhausted: true,
          unreadable: true,
        }),
      ).toEqual(deliberate);
      // A provider that has claimed nothing in the window is rescued, and
      // remaining budget still balances a backlog onto another provider.
      for (const window of [
        { claimedPipelines: ['opencode'], exhausted: true },
        { claimedPipelines: ['claude'], exhausted: false },
      ]) {
        const moved = reroute(MINUTE_31, window);
        if (isRefusal(moved)) throw new Error(moved.reason);
        expect(moved.additionalRuns?.[0]).toMatchObject({
          pipeline: 'codex',
          providerFallback: { trigger: { reason: 'queue-stall' } },
        });
      }
      // Without a configured budget the stall window alone decides.
      expect(isRefusal(reroute(MINUTE_02))).toBe(false);
    });
    it('keeps the review of an agent that is off, then gives that agent a full window', async () => {
      const f = fixture();
      const queued = await f.request({
        params: { mode: 'review' },
        alternatives: ['codex', 'opencode'],
      });
      await f.store.enqueueRun({ runId: queued.runId, now: NOW });
      f.advanceMinutes(120);
      for (const holds of [undefined, { off: ['claude'], onSince: {} }]) {
        f.setAgentDispatch(holds);
        expect(await f.orchestrator.rerouteQueued()).toEqual([]);
        expect(await f.store.readActiveRun(TASK)).toMatchObject({
          runId: queued.runId,
          queue: { state: 'queued' },
        });
      }
      f.setAgentDispatch({ off: ['codex'], onSince: { claude: f.now() } });
      f.advanceMinutes(29);
      expect(await f.orchestrator.rerouteQueued()).toEqual([]);
      f.advanceMinutes(1);
      expect(await f.orchestrator.rerouteQueued()).toHaveLength(1);
      // Codex comes first in the policy but is off.
      expect(await f.store.readActiveRun(TASK)).toMatchObject({
        pipeline: 'opencode',
      });
    });

    it('restarts an exhausted review round on an agent that is on', async () => {
      const f = fixture();
      let run = await f.request({
        params: { mode: 'review' },
        alternatives: ['codex', 'opencode'],
      });
      // Claude and Codex end without a cooldown, then OpenCode hits its limit.
      for (const next of ['codex', 'opencode']) {
        await f.orchestrator.report(run.runId, {
          ok: false,
          summary: 'agent-failed',
        });
        const active = await f.store.readActiveRun(TASK);
        if (active === undefined) throw new Error('missing successor');
        expect(active.pipeline).toBe(next);
        run = active;
      }
      f.setAgentDispatch({ off: ['claude'], onSince: {} });
      await f.limit(run);
      expect(await f.store.readActiveRun(TASK)).toMatchObject({
        pipeline: 'codex',
        providerFallback: { providerWait: { attempt: 1 } },
      });
    });

    it('hands a limited run to an agent that is on', async () => {
      const f = fixture();
      const run = await f.request({ alternatives: ['codex', 'opencode'] });
      f.setAgentDispatch({ off: ['codex'], onSince: {} });
      await f.limit(run);
      expect(await f.store.readActiveRun(TASK)).toMatchObject({
        pipeline: 'opencode',
      });
    });

    it('moves a review left unclaimed for the stall window to a free provider, once per provider', async () => {
      const f = fixture();
      const original = await f.request({
        params: { mode: 'review' },
        alternatives: ['codex', 'opencode'],
      });
      await f.store.enqueueRun({ runId: original.runId, now: NOW });

      // Inside the window nothing moves.
      f.advanceMinutes(29);
      expect(await f.orchestrator.rerouteQueued()).toEqual([]);

      f.advanceMinutes(1);
      expect(await f.orchestrator.rerouteQueued()).toEqual([
        { fromRunId: original.runId, newRunId: expect.any(String) },
      ]);
      const second = await f.store.readActiveRun(TASK);
      expect(second).toMatchObject({
        pipeline: 'codex',
        params: { mode: 'review' },
        providerFallback: {
          trigger: { reason: 'queue-stall', failureRunId: original.runId },
        },
      });
      expect((await f.store.readRun(original.runId))?.state).toBe('canceled');
      if (second === undefined) throw new Error('missing successor');
      await f.store.enqueueRun({ runId: second.runId, now: f.now() });

      // The successor gets its own full window.
      expect(await f.orchestrator.rerouteQueued()).toEqual([]);
      f.advanceMinutes(30);
      await f.orchestrator.rerouteQueued();
      const third = await f.store.readActiveRun(TASK);
      expect(third?.pipeline).toBe('opencode');
      if (third === undefined) throw new Error('missing third attempt');
      await f.store.enqueueRun({ runId: third.runId, now: f.now() });

      // Exhaustion starts a bounded new round with a deliberate provider wait.
      f.advanceMinutes(30);
      expect(await f.orchestrator.rerouteQueued()).toEqual([
        { fromRunId: third.runId, newRunId: expect.any(String) },
      ]);
      const wait = await f.store.readActiveRun(TASK);
      expect(wait).toMatchObject({
        pipeline: 'claude',
        queue: { state: 'queued', deferredUntil: '2026-10-10T03:45:00.000Z' },
        providerFallback: {
          providerWait: { attempt: 1 },
          trigger: { reason: 'queue-stall' },
        },
      });
      f.advanceMinutes(44);
      expect(await f.orchestrator.rerouteQueued()).toEqual([]);
      f.advanceMinutes(1);
      expect(await f.orchestrator.rerouteQueued()).toHaveLength(1);
      expect((await f.store.readActiveRun(TASK))?.pipeline).toBe('codex');
    });

    it('moves a review off a full provider early, only to one that could start it', async () => {
      const f = fixture();
      const hold = async (runId: string) => {
        await f.store.enqueueRun({ runId, now: f.now() });
        const held = await f.store.transactRun({
          runId,
          decide: ({ task, run }) => {
            if (!task || !run) throw new Error('missing run');
            return {
              task: task.task,
              run: { ...run, queue: { state: 'claimed' } },
              outbox: [],
            };
          },
        });
        expect(isRefusal(held)).toBe(false);
      };
      const review = await f.request({
        params: { mode: 'review' },
        alternatives: ['codex', 'opencode'],
      });
      await f.store.enqueueRun({ runId: review.runId, now: f.now() });
      // Its provider has room, so the wait is not the provider's.
      f.advanceMinutes(6);
      expect(await f.orchestrator.rerouteQueued()).toEqual([]);

      // Two other reviews fill Claude, and coding work holds Codex's one claim.
      for (const issue of [21, 22]) {
        const other = await f.request({
          task: { repo: 'octo/example', issue },
          params: { mode: 'review' },
          alternatives: [],
        });
        await hold(other.runId);
      }
      const coding = await f.request({
        task: { repo: 'octo/example', issue: 23 },
        pipeline: 'codex',
        alternatives: [],
      });
      await hold(coding.runId);
      expect(await f.orchestrator.rerouteQueued()).toHaveLength(1);
      // Codex comes first in the policy but is full too.
      const moved = await f.store.readActiveRun(TASK);
      expect(moved).toMatchObject({
        pipeline: 'opencode',
        providerFallback: { trigger: { reason: 'queue-stall' } },
      });
    });

    // Live 2026-12-14: with automatic reviews paused, ten merged PRs' reviews
    // cycled 25-29 times through every provider, then sat queued for days.
    it('settles an automatic review the code-review policy holds instead of rerouting it (#4070)', async () => {
      const f = fixture();
      f.setReviewPolicy({ excludeReviews: true });
      const held = await f.request({
        params: { mode: 'review' },
        alternatives: ['codex', 'opencode'],
      });
      await f.store.enqueueRun({ runId: held.runId, now: NOW });
      const other = await f.request({
        task: { repo: 'octo/example', issue: 7 },
        alternatives: ['codex'],
      });
      await f.store.enqueueRun({ runId: other.runId, now: NOW });

      // No stall window: a held review can never be claimed on any provider.
      expect(await f.orchestrator.rerouteQueued()).toEqual([]);
      expect(await f.store.readRun(held.runId)).toMatchObject({
        state: 'canceled',
        events: expect.arrayContaining([
          expect.objectContaining({
            to: 'canceled',
            note: expect.stringContaining('code-review policy'),
          }),
        ]),
      });
      expect(await f.store.readActiveRun(TASK)).toBeUndefined();
      // Ordinary work is untouched.
      expect((await f.store.readRun(other.runId))?.state).not.toBe('canceled');
    });

    it('settles a review queued before the resume cutoff and reroutes one admitted after it', async () => {
      const f = fixture();
      const since = '2026-10-10T01:00:00.000Z';
      f.setReviewPolicy({ automaticReviewsEnabledSince: since });
      const stale = await f.request({
        params: { mode: 'review' },
        alternatives: ['codex'],
      });
      await f.store.enqueueRun({ runId: stale.runId, now: NOW });
      const current = await f.request({
        task: { repo: 'octo/example', issue: 8 },
        params: { mode: 'review', reviewPolicyEpoch: since },
        alternatives: ['codex'],
      });
      await f.store.enqueueRun({ runId: current.runId, now: NOW });
      f.advanceMinutes(30);
      expect(await f.orchestrator.rerouteQueued()).toEqual([
        { fromRunId: current.runId, newRunId: expect.any(String) },
      ]);
      expect((await f.store.readRun(stale.runId))?.state).toBe('canceled');
      expect(await f.store.readActiveRun(TASK)).toBeUndefined();
    });

    it('neither reroutes nor settles reviews while the policy cannot be read', async () => {
      const f = fixture();
      f.setReviewPolicy(undefined);
      const review = await f.request({
        params: { mode: 'review' },
        alternatives: ['codex', 'opencode'],
      });
      await f.store.enqueueRun({ runId: review.runId, now: NOW });
      f.advanceMinutes(30);
      expect(await f.orchestrator.rerouteQueued()).toEqual([]);
      expect(await f.store.readActiveRun(TASK)).toMatchObject({
        runId: review.runId,
        queue: { state: 'queued' },
      });
    });

    it('never settles an operator label request held by the policy', async () => {
      const f = fixture();
      f.setReviewPolicy({ excludeReviews: true });
      const head = 'a'.repeat(40);
      const labelled = await f.request({
        params: { mode: 'review', reviewHead: head },
        operatorReviewRequest: {
          actor: 'operator',
          label: 'review',
          deliveryId: 'caller-request',
          head,
        },
      });
      await f.store.enqueueRun({ runId: labelled.runId, now: NOW });
      f.advanceMinutes(30);
      expect(await f.orchestrator.rerouteQueued()).toEqual([]);
      expect(await f.store.readActiveRun(TASK)).toMatchObject({
        runId: labelled.runId,
        queue: { state: 'queued' },
      });
    });

    // Live 2026-12-05: claude, codex and agy were all cooling down for days
    // while OpenCode's lanes were busy. Every 30 minutes each stalled
    // review left OpenCode for a cooling provider, then bounced back to the
    // end of OpenCode's queue whenever its lane was momentarily free.
    async function coolClaude(f: ReturnType<typeof fixture>) {
      const limited = await f.request({
        task: { repo: 'octo/example', issue: 9001 },
        pipeline: 'claude',
      });
      await f.orchestrator.report(limited.runId, {
        ok: false,
        summary: 'provider-limit',
        message: "You've hit your weekly limit · resets Oct 14, 12am (UTC)",
      });
    }
    async function occupy(
      f: ReturnType<typeof fixture>,
      pipeline: string,
      issue = 9002,
    ) {
      const lanes = QUEUE_PIPELINE_MAX_LIVE_CLAIMS[pipeline] ?? 1;
      for (let lane = 0; lane < lanes; lane++) {
        const busy = await f.request({
          task: { repo: 'octo/example', issue: issue + lane * 100 },
          pipeline,
        });
        await f.store.enqueueRun({ runId: busy.runId, now: f.now() });
        const claimed = await f.store.claimQueuedRun({
          pipelines: [pipeline],
          now: f.now(),
          claimedBy: 'busy-executor',
          claimedBySubject: 'executor@example.com',
          tokenHash: 'a'.repeat(64),
        });
        expect(claimed?.runId).toBe(busy.runId);
      }
    }

    it('queues a stalled review behind a busy provider rather than a cooling one', async () => {
      const f = fixture();
      await coolClaude(f);
      await occupy(f, 'opencode');
      const original = await f.request({
        pipeline: 'codex',
        params: { mode: 'review' },
        alternatives: ['claude', 'opencode'],
      });
      await f.store.enqueueRun({ runId: original.runId, now: f.now() });
      f.advanceMinutes(30);
      expect(await f.orchestrator.rerouteQueued()).toHaveLength(1);
      expect(await f.store.readActiveRun(TASK)).toMatchObject({
        pipeline: 'opencode',
        providerFallback: { attemptedPipelines: ['codex', 'opencode'] },
      });
    });

    it('keeps a stalled review in place when every other provider of its round is cooling down', async () => {
      const f = fixture();
      await coolClaude(f);
      await occupy(f, 'opencode');
      const original = await f.request({
        pipeline: 'opencode',
        params: { mode: 'review' },
        alternatives: ['claude'],
      });
      await f.store.enqueueRun({ runId: original.runId, now: f.now() });
      for (const minutes of [30, 30, 60]) {
        f.advanceMinutes(minutes);
        expect(await f.orchestrator.rerouteQueued()).toEqual([]);
      }
      expect(await f.store.readActiveRun(TASK)).toMatchObject({
        runId: original.runId,
        pipeline: 'opencode',
        queue: { state: 'queued' },
      });
    });

    it('keeps the same queued run until one of its cooling lanes recovers', async () => {
      const f = fixture();
      await coolClaude(f);
      const original = await f.request({
        params: { mode: 'review' },
        alternatives: ['codex'],
      });
      await f.store.enqueueRun({ runId: original.runId, now: NOW });
      f.advanceMinutes(25);
      const limited = await f.request({
        task: { repo: 'octo/example', issue: 9004 },
        pipeline: 'codex',
      });
      await f.limit(limited);
      const queued = await f.store.readActiveRun(TASK);

      f.advanceMinutes(5);
      expect(await f.orchestrator.rerouteQueued()).toEqual([]);
      expect(await f.store.readActiveRun(TASK)).toEqual(queued);

      f.advanceMinutes(10);
      expect(await f.orchestrator.rerouteQueued()).toEqual([
        { fromRunId: original.runId, newRunId: expect.any(String) },
      ]);
      const successor = await f.store.readActiveRun(TASK);
      expect(successor?.pipeline).toBe('codex');
      expect(successor?.providerFallback?.providerWait).toBeUndefined();
    });

    it('restarts an exhausted round on a provider that can claim, not its cooling first provider', async () => {
      const f = fixture();
      await coolClaude(f);
      await occupy(f, 'opencode');
      await occupy(f, 'codex', 9003);
      // Round claude -> opencode -> codex with both lanes busy; claude (the
      // round's first) is still cooling down when the round is exhausted.
      const original = await f.request({
        pipeline: 'claude',
        params: { mode: 'review' },
        alternatives: ['opencode', 'codex'],
      });
      await f.store.enqueueRun({ runId: original.runId, now: f.now() });
      f.advanceMinutes(30);
      await f.orchestrator.rerouteQueued();
      const second = (await f.store.readActiveRun(TASK))!;
      expect(second.pipeline).toBe('opencode');
      await f.store.enqueueRun({ runId: second.runId, now: f.now() });
      f.advanceMinutes(30);
      await f.orchestrator.rerouteQueued();
      const third = (await f.store.readActiveRun(TASK))!;
      expect(third.pipeline).toBe('codex');
      await f.store.enqueueRun({ runId: third.runId, now: f.now() });
      f.advanceMinutes(30);
      expect(await f.orchestrator.rerouteQueued()).toHaveLength(1);
      expect(await f.store.readActiveRun(TASK)).toMatchObject({
        pipeline: 'opencode',
        providerFallback: {
          allowedPipelines: ['claude', 'opencode', 'codex'],
          attemptedPipelines: ['opencode'],
          providerWait: { attempt: 1 },
          trigger: { reason: 'queue-stall' },
        },
      });
      // Claude's cooldown has expired by the next maintenance pass.
      f.advanceMinutes(4 * 24 * 60);
      expect(await f.orchestrator.rerouteQueued()).toHaveLength(1);
      expect(await f.store.readActiveRun(TASK)).toMatchObject({
        pipeline: 'claude',
        providerFallback: {
          attemptedPipelines: ['opencode', 'claude'],
          providerWait: { attempt: 1 },
        },
      });
    });

    it('starts later rounds on the admission provider once it recovers', async () => {
      const f = fixture();
      await coolClaude(f);
      await occupy(f, 'opencode');
      await occupy(f, 'codex', 9003);
      const original = await f.request({
        pipeline: 'claude',
        params: { mode: 'review' },
        alternatives: ['opencode', 'codex'],
      });
      await f.store.enqueueRun({ runId: original.runId, now: f.now() });
      // Exhaust claude -> opencode -> codex while Claude cools: the new round
      // starts on OpenCode and still carries Claude in its policy.
      const stall = async () => {
        f.advanceMinutes(30);
        expect(await f.orchestrator.rerouteQueued()).toHaveLength(1);
        const next = (await f.store.readActiveRun(TASK))!;
        if (next.queue?.state !== 'queued')
          await f.store.enqueueRun({ runId: next.runId, now: f.now() });
        return next;
      };
      await stall();
      await stall();
      await stall();
      const restarted = (await f.store.readActiveRun(TASK))!;
      expect(restarted.pipeline).toBe('opencode');
      expect(restarted.providerFallback?.attemptedPipelines).toEqual([
        'opencode',
      ]);
      // Claude recovers but is busy; the round moves through Claude and Codex.
      f.advanceMinutes(4 * 24 * 60);
      await occupy(f, 'claude', 9005);
      expect((await stall()).pipeline).toBe('claude');
      expect((await stall()).pipeline).toBe('codex');
      // The exhausted round restarts on Claude, the admission provider, not
      // on OpenCode, the previous round's first provider.
      await stall();
      expect(await f.store.readActiveRun(TASK)).toMatchObject({
        pipeline: 'claude',
        providerFallback: {
          allowedPipelines: ['claude', 'opencode', 'codex'],
          attemptedPipelines: ['claude'],
          providerWait: { attempt: 2 },
        },
      });
    });

    it('queues a crashed review behind a busy provider rather than a cooling one', async () => {
      const f = fixture();
      await coolClaude(f);
      await occupy(f, 'opencode');
      const original = await f.request({
        pipeline: 'codex',
        params: { mode: 'review' },
        alternatives: ['claude', 'opencode'],
      });
      await f.orchestrator.report(original.runId, {
        ok: false,
        summary: 'agent-failed',
      });
      expect(await f.store.readActiveRun(TASK)).toMatchObject({
        pipeline: 'opencode',
        providerFallback: { trigger: { reason: 'agent-failed' } },
      });
    });

    it('keeps the original place in line across unclaimed reroutes, not after a provider limit', async () => {
      const f = fixture();
      const review = { mode: 'review' };
      // Another task's limit puts claude in a cooldown.
      await f.limit(
        await f.request({ task: { repo: 'octo/example', issue: 1 } }),
      );
      const original = await f.request({
        params: review,
        alternatives: ['codex', 'opencode'],
      });
      await f.store.enqueueRun({ runId: original.runId, now: f.now() });
      const next = async (reason: string) => {
        const run = await f.store.readActiveRun(TASK);
        if (run === undefined) throw new Error('missing successor');
        expect(run).toMatchObject({
          createdAt: f.now(),
          queuedSince: original.createdAt,
          providerFallback: { trigger: { reason } },
        });
        await f.store.enqueueRun({ runId: run.runId, now: f.now() });
        return run;
      };
      // Cooldown hop, then two stall hops; the last restarts the round.
      f.advanceMinutes(1);
      expect(await f.orchestrator.rerouteQueued()).toHaveLength(1);
      expect((await next('provider-cooldown')).pipeline).toBe('codex');
      // The stall window runs from the successor's own creation.
      f.advanceMinutes(29);
      expect(await f.orchestrator.rerouteQueued()).toEqual([]);
      f.advanceMinutes(1);
      expect(await f.orchestrator.rerouteQueued()).toHaveLength(1);
      expect((await next('queue-stall')).pipeline).toBe('opencode');
      f.advanceMinutes(30);
      expect(await f.orchestrator.rerouteQueued()).toHaveLength(1);
      expect(await next('queue-stall')).toMatchObject({
        queue: { state: 'queued', deferredUntil: expect.any(String) },
        providerFallback: { providerWait: { attempt: 1 } },
      });
      // A successor of a provider stop queues from its own creation.
      const limited = await f.request({
        task: { repo: 'octo/example', issue: 3 },
        pipeline: 'codex',
        params: review,
        alternatives: ['opencode'],
      });
      await f.limit(limited);
      const successor = await f.store.readActiveRun({
        repo: 'octo/example',
        issue: 3,
      });
      expect(successor?.pipeline).toBe('opencode');
      expect(successor).not.toHaveProperty('queuedSince');
    });
    it('leaves non-review work queued however long it waits', async () => {
      const f = fixture();
      const original = await f.request({
        params: { mode: 'implement' },
        alternatives: ['codex'],
      });
      await f.store.enqueueRun({ runId: original.runId, now: NOW });
      f.advanceMinutes(120);
      expect(await f.orchestrator.rerouteQueued()).toEqual([]);
      expect((await f.store.readActiveRun(TASK))?.runId).toBe(original.runId);
    });

    it('keeps the last attempt queued when the first provider is no longer authorized', async () => {
      const f = fixture();
      const first = await f.request({
        params: { mode: 'review' },
        alternatives: ['codex'],
      });
      await f.store.enqueueRun({ runId: first.runId, now: NOW });
      f.advanceMinutes(30);
      await f.orchestrator.rerouteQueued();
      const second = (await f.store.readActiveRun(TASK))!;
      expect(second.pipeline).toBe('codex');
      await f.store.enqueueRun({ runId: second.runId, now: f.now() });
      f.revoke(['codex']);
      f.advanceMinutes(30);
      expect(await f.orchestrator.rerouteQueued()).toEqual([]);
      expect((await f.store.readActiveRun(TASK))?.runId).toBe(second.runId);
    });
  });

  describe(`explicit authorized provider fallback: ${name}`, () => {
    it.each(['urgent', 'normal', 'background'] as const)(
      'preserves %s priority across provider-limit and queued-cooldown successors',
      async (priority) => {
        const f = fixture();
        const original = await f.request({ priority, alternatives: ['codex'] });
        await f.limit(original);
        expect(await f.store.readActiveRun(TASK)).toMatchObject({
          pipeline: 'codex',
          priority,
        });
        const otherTask = { repo: 'octo/example', issue: 2199 };
        const queued = await f.request({
          task: otherTask,
          priority,
          alternatives: ['opencode'],
        });
        await f.store.enqueueRun({ runId: queued.runId, now: NOW });
        expect(await f.orchestrator.rerouteQueued()).toHaveLength(1);
        expect(await f.store.readActiveRun(otherTask)).toMatchObject({
          pipeline: 'opencode',
          priority,
        });
      },
    );
    it.each([
      { alternatives: undefined, summary: 'provider-limit' },
      { alternatives: ['codex'], summary: 'ordinary-failure' },
      { alternatives: undefined, summary: 'ordinary-failure' },
    ])(
      'does not load global queue eligibility for non-fallback failure $summary/$alternatives',
      async ({ alternatives, summary }) => {
        const f = fixture();
        const original = await f.request({ alternatives });
        let snapshots = 0;
        const transact = f.store.transactRun.bind(f.store);
        f.store.transactRun = async (input) =>
          transact({
            ...input,
            decide: (state) => {
              if (state.queueEligibility !== undefined) snapshots++;
              return input.decide(state);
            },
          });
        await f.orchestrator.report(original.runId, { ok: false, summary });
        expect(snapshots).toBe(0);
        expect((await f.store.readRun(original.runId))?.state).toBe('finished');
      },
    );
    it.each(['warm', 'cold'] as const)(
      'advances bounded %s batches past permanently unavailable oldest alternatives',
      async (mode) => {
        const f = fixture();
        const limited = await f.request({
          task: { repo: 'octo/example', issue: 1 },
        });
        await f.limit(limited);
        for (const issue of [2, 3]) {
          const older = await f.request({
            task: { repo: 'octo/example', issue },
            alternatives: ['codex'],
          });
          await f.store.enqueueRun({ runId: older.runId, now: NOW });
        }
        f.advanceMinutes(1);
        const later = await f.request({
          task: { repo: 'octo/example', issue: 4 },
          alternatives: ['opencode'],
        });
        await f.store.enqueueRun({ runId: later.runId, now: NOW });
        f.revoke(['claude', 'opencode']);
        const rerouted = [];
        let transactions = 0;
        const transact = f.store.transactRun.bind(f.store);
        f.store.transactRun = async (input) => {
          transactions++;
          return transact(input);
        };
        for (let tick = 0; tick < 3; tick++) {
          const executor =
            mode === 'warm'
              ? f.orchestrator
              : new Orchestrator(
                  f.store,
                  {
                    now: () =>
                      new Date(
                        Date.parse(NOW) + (tick + 1) * 60_000,
                      ).toISOString(),
                  },
                  {
                    pipelines: PIPELINES,
                    allowedPipelines: () => ['claude', 'opencode'],
                  },
                );
          rerouted.push(...(await executor.rerouteQueued(1)));
          expect(transactions).toBe(tick + 1);
        }
        expect(rerouted).toContainEqual({
          fromRunId: later.runId,
          newRunId: later.runId.replace('/r1', '/r2'),
        });
      },
    );

    it('hands a timed-out GitHub review to the next unattempted provider, once each', async () => {
      const f = fixture();
      const original = await f.request({
        params: { mode: 'review' },
        alternatives: ['codex', 'opencode'],
      });
      await f.orchestrator.report(original.runId, {
        ok: false,
        summary: 'agent-timeout',
      });
      const second = await f.store.readActiveRun(TASK);
      expect(second).toMatchObject({
        pipeline: 'codex',
        params: { mode: 'review' },
        providerFallback: {
          trigger: {
            reason: 'agent-timeout',
            failureRunId: original.runId,
            limitedPipeline: 'claude',
          },
        },
      });
      await f.orchestrator.report(second!.runId, {
        ok: false,
        summary: 'agent-timeout',
      });
      const third = await f.store.readActiveRun(TASK);
      expect(third?.pipeline).toBe('opencode');
      await f.orchestrator.report(third!.runId, {
        ok: false,
        summary: 'agent-timeout',
      });
      // Every allowed provider timed out: the review settles failed, no wait.
      expect(await f.store.readActiveRun(TASK)).toBeUndefined();
      expect((await f.store.readRun(third!.runId))?.state).toBe('finished');
    });

    it('hands a crashed GitHub review to the next unattempted provider instead of retrying the failed one', async () => {
      // sync-padd#251: OpenCode's model gateway returned 502 three rounds in
      // a row while claude and agy were never tried.
      const f = fixture();
      const original = await f.request({
        params: { mode: 'review' },
        alternatives: ['codex', 'opencode'],
      });
      await f.orchestrator.report(original.runId, {
        ok: false,
        summary: 'agent-failed',
      });
      const second = await f.store.readActiveRun(TASK);
      expect(second).toMatchObject({
        pipeline: 'codex',
        params: { mode: 'review' },
        providerFallback: {
          attemptedPipelines: ['claude', 'codex'],
          trigger: {
            reason: 'agent-failed',
            failureRunId: original.runId,
            limitedPipeline: 'claude',
          },
        },
      });
      // A timeout and a crash share one round: no provider is tried twice.
      await f.orchestrator.report(second!.runId, {
        ok: false,
        summary: 'agent-timeout',
      });
      const third = await f.store.readActiveRun(TASK);
      expect(third?.pipeline).toBe('opencode');
      await f.orchestrator.report(third!.runId, {
        ok: false,
        summary: 'agent-failed',
      });
      expect(await f.store.readActiveRun(TASK)).toBeUndefined();
      expect((await f.store.readRun(third!.runId))?.state).toBe('finished');
    });

    it.each(['no-deliverable', 'review-head-mismatch'])(
      'settles a review that ended %s without handing it to another provider',
      async (summary) => {
        const f = fixture();
        const original = await f.request({
          params: { mode: 'review' },
          alternatives: ['codex'],
        });
        await f.orchestrator.report(original.runId, { ok: false, summary });
        expect(await f.store.readActiveRun(TASK)).toBeUndefined();
      },
    );

    it('queues a timed-out GitHub review behind a busy provider rather than failing it', async () => {
      const f = fixture();
      // Another task holds codex's only review lane.
      const busy = await f.request({
        task: { repo: 'octo/example', issue: 1 },
        pipeline: 'codex',
      });
      await f.store.enqueueRun({ runId: busy.runId, now: NOW });
      await f.store.claimQueuedRun({
        pipelines: ['codex'],
        now: NOW,
        claimedBy: 'busy-executor',
        claimedBySubject: 'executor@example.com',
        tokenHash: 'a'.repeat(64),
      });
      const original = await f.request({
        params: { mode: 'review' },
        alternatives: ['codex'],
      });
      await f.orchestrator.report(original.runId, {
        ok: false,
        summary: 'agent-timeout',
      });
      expect(await f.store.readActiveRun(TASK)).toMatchObject({
        pipeline: 'codex',
        params: { mode: 'review' },
        providerFallback: { trigger: { reason: 'agent-timeout' } },
      });
    });

    it.each([
      ['an implement run', { mode: 'implement' }],
      ['a run without a mode', undefined],
    ])(
      'does not fall back when %s times out or crashes',
      async (_case, params) => {
        for (const summary of ['agent-timeout', 'agent-failed']) {
          const f = fixture();
          const original = await f.request({
            ...(params === undefined ? {} : { params }),
            alternatives: ['codex'],
          });
          await f.orchestrator.report(original.runId, { ok: false, summary });
          expect(await f.store.readActiveRun(TASK)).toBeUndefined();
        }
      },
    );

    it('serializes concurrent duplicate limit reports into one successor', async () => {
      const f = fixture();
      const original = await f.request({ alternatives: ['codex'] });
      await Promise.all([f.limit(original), f.limit(original)]);
      expect(await f.store.listRuns(TASK)).toHaveLength(2);
      expect(await f.store.readActiveRun(TASK)).toMatchObject({
        pipeline: 'codex',
        providerFallback: { fromRunId: original.runId },
      });
    });
    it('bounds provenance and refuses ambiguous policy histories', () => {
      const policy = {
        principal: 'user:operator',
        allowedPipelines: ['codex'],
        attemptedPipelines: ['claude'],
        originalRunId: 'r'.repeat(RUN_ID_MAX_LENGTH),
      };
      expect(providerFallbackSchema.safeParse(policy).success).toBe(true);
      for (const invalid of [
        { ...policy, allowedPipelines: ['codex', 'codex'] },
        { ...policy, attemptedPipelines: ['claude', 'claude'] },
        { ...policy, fromRunId: 'previous/r1' },
        { ...policy, originalRunId: 'r'.repeat(RUN_ID_MAX_LENGTH + 1) },
      ])
        expect(providerFallbackSchema.safeParse(invalid).success).toBe(false);
    });
    it('does not mint an attempt from malformed or mismatched cooldown provenance', async () => {
      const f = fixture();
      const queued = await f.request({ alternatives: ['codex'] });
      await f.store.enqueueRun({ runId: queued.runId, now: NOW });
      const task = (await f.store.readTask(TASK))!.task;
      const run = (await f.store.readRun(queued.runId))!;
      for (const cooldown of [
        {
          pipeline: 'codex',
          runId: 'other/r1',
          expiresAt: '2026-10-10T03:00:00.000Z',
        },
        {
          pipeline: 'claude',
          runId: '',
          expiresAt: '2026-10-10T03:00:00.000Z',
        },
        {
          pipeline: 'claude',
          runId: 'r'.repeat(RUN_ID_MAX_LENGTH + 1),
          expiresAt: '2026-10-10T03:00:00.000Z',
        },
      ])
        expect(
          rerouteQueuedRun({
            now: NOW,
            task,
            run,
            cooldown,
            authorizedPipelines: PIPELINES,
            availablePipelines: PIPELINES,
            uncooledPipelines: PIPELINES,
          }),
        ).toEqual({ refused: true, reason: 'stale-lease' });
      expect(await f.store.listRuns(TASK)).toHaveLength(1);
    });
    it('settles and preserves cooldown without opt-in', async () => {
      const f = fixture();
      const run = await f.request();
      expect(await f.limit(run)).toMatchObject({ run: { state: 'finished' } });
      expect(await f.store.listRuns(TASK)).toHaveLength(1);
      const queued = await f.request({
        task: { repo: 'octo/example', issue: 1 },
      });
      await f.store.enqueueRun({ runId: queued.runId, now: NOW });
      expect(
        await f.store.claimQueuedRun({
          pipelines: ['claude'],
          now: NOW,
          claimedBy: 'executor',
          claimedBySubject: 'executor@example.com',
          tokenHash: 'a'.repeat(64),
        }),
      ).toBeUndefined();
    });
    it('atomically links a fresh deterministic attempt and strips resume artifacts', async () => {
      const f = fixture();
      const run = await f.request({
        alternatives: ['codex', 'opencode'],
        params: {
          mode: 'reply',
          reply: 'Finish this exact request',
          resumeSessionId: 'old-provider-session',
          resumeTranscriptGcsUri: 'gs://example/old-provider',
        },
      });
      await f.orchestrator.refreshIssue(TASK, {
        reference: { tracker: 'github', ...TASK },
        identifier: 'octo/example#2198',
        title: 'First observed after admission',
        description: 'Current issue body.',
        url: 'https://github.com/octo/example/issues/2198',
        state: 'open',
        updatedAt: NOW,
        labels: [],
        assignees: [],
      });
      expect((await f.store.readTask(TASK))?.task.issue?.title).toBe(
        'First observed after admission',
      );
      const outcome = await f.limit(run);
      expect(outcome).toMatchObject({
        run: {
          runId: run.runId,
          state: 'finished',
          result: { summary: 'provider-limit' },
        },
        additionalRuns: [
          {
            pipeline: 'codex',
            requestSource: 'provider-fallback',
            requestId: `fallback:${run.runId}`,
            params: { mode: 'reply', reply: 'Finish this exact request' },
            providerFallback: {
              originalRunId: run.runId,
              fromRunId: run.runId,
              attemptedPipelines: ['claude', 'codex'],
              trigger: {
                reason: 'provider-limit',
                failureRunId: run.runId,
                limitedPipeline: 'claude',
              },
            },
          },
        ],
        outbox: [{ kind: 'report-outcome' }, { kind: 'dispatch-run' }],
      });
      const runs = await f.store.listRuns(TASK);
      const next = runs.find((candidate) => candidate.runId !== run.runId);
      expect(next?.issueSnapshot).toBeUndefined();
      expect(next?.params).not.toHaveProperty('resumeSessionId');
      expect(next?.params).not.toHaveProperty('resumeTranscriptGcsUri');
      expect(runSchema.parse(next)).toEqual(next);
      expect((await f.store.readTask(TASK))?.task.activeRunId).toBe(
        next?.runId,
      );
      expect(await f.limit(run)).toMatchObject({
        refused: true,
        reason: 'run-not-live',
      });
      expect(await f.store.listRuns(TASK)).toHaveLength(2);
    });
    it('rechecks current authority rather than trusting its admission-time list', async () => {
      const f = fixture();
      const run = await f.request({ alternatives: ['codex', 'opencode'] });
      f.revoke(['claude']);
      await f.limit(run);
      expect(await f.store.listRuns(TASK)).toHaveLength(1);
    });
    it('selects the first available authorized alternative and preserves all cooldowns', async () => {
      const f = fixture();
      await f.limit(
        await f.request({
          task: { repo: 'octo/example', issue: 1 },
          pipeline: 'codex',
        }),
      );
      const run = await f.request({ alternatives: ['codex', 'opencode'] });
      await f.limit(run);
      expect(await f.store.readActiveRun(TASK)).toMatchObject({
        pipeline: 'opencode',
      });
      expect(
        await f.store.claimQueuedRun({
          pipelines: ['claude', 'codex'],
          now: NOW,
          claimedBy: 'executor',
          claimedBySubject: 'executor@example.com',
          tokenHash: 'a'.repeat(64),
        }),
      ).toBeUndefined();
    });
    it('skips an occupied serialized provider without weakening its claim ceiling', async () => {
      const f = fixture();
      const busy = await f.request({
        task: { repo: 'octo/example', issue: 1 },
        pipeline: 'codex',
      });
      await f.store.enqueueRun({ runId: busy.runId, now: NOW });
      expect(
        await f.store.claimQueuedRun({
          pipelines: ['codex'],
          now: NOW,
          claimedBy: 'executor',
          claimedBySubject: 'executor@example.com',
          tokenHash: 'a'.repeat(64),
        }),
      ).toMatchObject({ runId: busy.runId });
      const run = await f.request({ alternatives: ['codex', 'opencode'] });
      await f.limit(run);
      expect(await f.store.readActiveRun(TASK)).toMatchObject({
        pipeline: 'opencode',
      });
    });
    it('retains one fresh authorized intent when every alternative is occupied, then claims after capacity frees', async () => {
      const f = fixture();
      const busy = [];
      for (const [index, pipeline] of [
        'codex',
        'opencode',
        'opencode',
      ].entries()) {
        const run = await f.request({
          task: { repo: 'octo/example', issue: index + 1 },
          pipeline,
        });
        await f.store.enqueueRun({ runId: run.runId, now: NOW });
        expect(
          await f.store.claimQueuedRun({
            pipelines: [pipeline],
            now: NOW,
            claimedBy: 'busy-executor',
            claimedBySubject: 'executor@example.com',
            tokenHash: 'a'.repeat(64),
          }),
        ).toMatchObject({ runId: run.runId });
        busy.push(run);
      }
      const original = await f.request({
        alternatives: ['codex', 'opencode'],
        params: {
          mode: 'reply',
          reply: 'Preserve this intent',
          resumeSessionId: 'old-session',
          resumeTranscriptGcsUri: 'gs://example/old',
        },
      });
      await Promise.all([f.limit(original), f.limit(original)]);
      const waiting = await f.store.readActiveRun(TASK);
      expect(waiting).toMatchObject({
        runId: original.runId.replace('/r1', '/r2'),
        pipeline: 'codex',
        requestId: `fallback:${original.runId}`,
        requestSource: 'provider-fallback',
        providerFallback: {
          originalRunId: original.runId,
          fromRunId: original.runId,
          attemptedPipelines: ['claude', 'codex'],
          trigger: {
            reason: 'provider-limit',
            failureRunId: original.runId,
            limitedPipeline: 'claude',
          },
        },
        params: { mode: 'reply', reply: 'Preserve this intent' },
      });
      if (waiting === undefined)
        throw new Error('missing waiting fallback intent');
      expect(waiting.params).not.toHaveProperty('resumeSessionId');
      expect(waiting.params).not.toHaveProperty('resumeTranscriptGcsUri');
      expect(runSchema.parse(waiting)).toEqual(waiting);
      await f.store.enqueueRun({ runId: waiting.runId, now: NOW });
      expect(
        await f.store.claimQueuedRun({
          pipelines: ['codex', 'opencode'],
          now: NOW,
          claimedBy: 'successor-executor',
          claimedBySubject: 'executor@example.com',
          tokenHash: 'b'.repeat(64),
        }),
      ).toBeUndefined();
      expect(await f.orchestrator.rerouteQueued()).toEqual([]);
      expect(
        await f.orchestrator.request({
          taskId: TASK,
          requestId: 'other-intent',
          pipeline: 'claude',
          work: WORK,
        }),
      ).toMatchObject({ refused: true, reason: 'task-busy' });
      expect(await f.store.listRuns(TASK)).toHaveLength(2);
      await f.orchestrator.report(busy[0].runId, {
        ok: true,
        summary: 'released capacity',
      });
      expect(
        await f.store.claimQueuedRun({
          pipelines: ['codex'],
          now: NOW,
          claimedBy: 'successor-executor',
          claimedBySubject: 'executor@example.com',
          tokenHash: 'b'.repeat(64),
        }),
      ).toMatchObject({
        runId: waiting.runId,
        pipeline: 'codex',
        queue: { state: 'claimed' },
      });
      expect(await f.store.listRuns(TASK)).toHaveLength(2);
      const entries = await f.store.claimPendingOutbox({
        limit: 30,
        now: NOW,
        leaseExpiresAt: '2026-10-10T02:05:00.000Z',
      });
      expect(
        entries.filter(
          (entry) =>
            entry.kind === 'dispatch-run' && entry.runId === waiting.runId,
        ),
      ).toHaveLength(1);
      expect(
        entries.filter(
          (entry) =>
            entry.kind === 'report-outcome' && entry.runId === original.runId,
        ),
      ).toHaveLength(1);
    });

    it('retains a fresh intent across all alternative cooldowns and executes it when its cooldown expires', async () => {
      const f = fixture();
      for (const [index, pipeline] of ['codex', 'opencode'].entries())
        await f.limit(
          await f.request({
            task: { repo: 'octo/example', issue: index + 1 },
            pipeline,
          }),
        );
      const original = await f.request({ alternatives: ['codex', 'opencode'] });
      await f.limit(original);
      const waiting = await f.store.readActiveRun(TASK);
      expect(waiting).toMatchObject({
        pipeline: 'codex',
        providerFallback: { fromRunId: original.runId },
      });
      if (waiting === undefined)
        throw new Error('missing cooldown-waiting intent');
      await f.store.enqueueRun({ runId: waiting.runId, now: NOW });
      expect(await f.orchestrator.rerouteQueued()).toEqual([]);
      expect(
        await f.store.claimQueuedRun({
          pipelines: ['codex'],
          now: NOW,
          claimedBy: 'executor',
          claimedBySubject: 'executor@example.com',
          tokenHash: 'b'.repeat(64),
        }),
      ).toBeUndefined();
      f.advanceMinutes(16);
      expect(
        await f.store.claimQueuedRun({
          pipelines: ['codex'],
          now: '2026-10-10T02:16:00.000Z',
          claimedBy: 'executor',
          claimedBySubject: 'executor@example.com',
          tokenHash: 'b'.repeat(64),
        }),
      ).toMatchObject({ runId: waiting.runId });
      await f.limit(waiting);
      const final = await f.store.readActiveRun(TASK);
      expect(final).toMatchObject({
        pipeline: 'opencode',
        providerFallback: {
          originalRunId: original.runId,
          fromRunId: waiting.runId,
          attemptedPipelines: ['claude', 'codex', 'opencode'],
        },
      });
      if (final === undefined) throw new Error('missing last allowed attempt');
      f.advanceMinutes(16);
      await f.limit(final);
      expect(await f.store.readActiveRun(TASK)).toBeUndefined();
      expect(await f.store.listRuns(TASK)).toHaveLength(3);
    });

    it('keeps fallback and admission consistent across quota holds, occupied alternatives and reset', async () => {
      const f = fixture();
      const busy = await f.request({
        task: { repo: 'octo/example', issue: 1 },
        pipeline: 'codex',
      });
      await f.store.enqueueRun({ runId: busy.runId, now: NOW });
      await f.store.claimQueuedRun({
        pipelines: ['codex'],
        now: NOW,
        claimedBy: 'busy-executor',
        claimedBySubject: 'executor@example.com',
        tokenHash: 'a'.repeat(64),
      });
      const waiting = await f.request({
        task: { repo: 'octo/example', issue: 2 },
        pipeline: 'codex',
      });
      await f.store.enqueueRun({ runId: waiting.runId, now: NOW });
      const original = await f.request({
        alternatives: ['codex', 'opencode'],
      });
      await f.limit(original);
      const next = await f.store.readActiveRun(TASK);
      expect(next?.pipeline).toBe('opencode');
      if (next === undefined) throw new Error('missing fallback successor');
      await f.store.enqueueRun({ runId: next.runId, now: NOW });
      const held = await f.request({
        task: { repo: 'octo/example', issue: 3 },
      });
      await f.store.enqueueRun({ runId: held.runId, now: NOW });
      const snapshot = await f.store.readQueueAdmissionStatus({
        pipelines: PIPELINES,
        now: NOW,
      });
      expect(snapshot.providers).toMatchObject([
        {
          pipeline: 'claude',
          queued: 1,
          eligible: 0,
          cooldown: { runId: original.runId },
        },
        { pipeline: 'codex', queued: 1, eligible: 0, liveClaims: 1 },
        { pipeline: 'opencode', queued: 1, eligible: 1, liveClaims: 0 },
      ]);
      expect(
        await f.store.claimQueuedRun({
          pipelines: PIPELINES,
          now: NOW,
          claimedBy: 'fallback-executor',
          claimedBySubject: 'executor@example.com',
          tokenHash: 'b'.repeat(64),
        }),
      ).toMatchObject({ runId: next.runId, pipeline: 'opencode' });
      f.advanceMinutes(15);
      expect(
        (
          await f.store.readQueueAdmissionStatus({
            pipelines: PIPELINES,
            now: '2026-10-10T02:15:00.000Z',
          })
        ).providers,
      ).toMatchObject([
        { pipeline: 'claude', queued: 1, eligible: 1 },
        { pipeline: 'codex', queued: 1, eligible: 0, liveClaims: 1 },
        { pipeline: 'opencode', queued: 0, eligible: 0, liveClaims: 1 },
      ]);
    });
    it('never cycles back to an attempted provider, even after that provider recovers', async () => {
      const f = fixture();
      const first = await f.request({ alternatives: ['codex', 'opencode'] });
      await f.limit(first);
      const second = await f.store.readActiveRun(TASK);
      expect(second?.pipeline).toBe('codex');
      await f.limit(second!);
      const third = await f.store.readActiveRun(TASK);
      expect(third?.pipeline).toBe('opencode');
      f.advanceMinutes(16);
      await f.limit(third!);
      expect(await f.store.listRuns(TASK)).toHaveLength(3);
      expect(await f.store.readActiveRun(TASK)).toBeUndefined();
    });
    it('parks an exhausted review as waiting for quota, then runs a fresh round when it is due (#3300)', async () => {
      const f = fixture();
      const review = { mode: 'review' };
      const first = await f.request({
        alternatives: ['codex'],
        params: review,
      });
      await f.limit(first);
      const second = await f.store.readActiveRun(TASK);
      expect(second?.pipeline).toBe('codex');
      await f.limit(second!);
      const waiting = await f.store.readActiveRun(TASK);
      // Policy order: the original provider, deferred past the bounded wait.
      expect(waiting).toMatchObject({
        pipeline: 'claude',
        state: 'pending',
        params: review,
        queue: { state: 'queued', deferredUntil: '2026-10-10T02:15:00.000Z' },
        providerFallback: {
          attemptedPipelines: ['claude'],
          originalRunId: first.runId,
          fromRunId: second!.runId,
          providerWait: {
            attempt: 1,
            afterRunId: second!.runId,
            retryAt: '2026-10-10T02:15:00.000Z',
          },
        },
      });
      expect((await f.store.readRun(second!.runId))?.result?.summary).toBe(
        'provider-limit',
      );
      // Not claimable before its retry time; claimable once due.
      const claim = (now: string) =>
        f.store.claimQueuedRun({
          pipelines: PIPELINES,
          now,
          claimedBy: 'runner',
          claimedBySubject: 'runner',
          tokenHash: 'a'.repeat(64),
        });
      expect(await claim('2026-10-10T02:14:00.000Z')).toBeUndefined();
      expect((await claim('2026-10-10T02:16:00.000Z'))?.runId).toBe(
        waiting!.runId,
      );
    });
    it('holds the retried provider through its reported reset after the wait is due', async () => {
      const f = fixture();
      const first = await f.request({
        alternatives: ['codex'],
        params: { mode: 'review' },
      });
      await f.orchestrator.report(first.runId, {
        ok: false,
        summary: 'provider-limit',
        message: "You've hit your limit · resets 9pm (UTC)",
      });
      await f.limit((await f.store.readActiveRun(TASK))!);
      const waiting = await f.store.readActiveRun(TASK);
      expect(waiting).toMatchObject({
        pipeline: 'claude',
        providerFallback: {
          providerWait: { attempt: 1, retryAt: '2026-10-10T02:15:00.000Z' },
        },
      });
      const claim = (now: string) =>
        f.store.claimQueuedRun({
          pipelines: ['claude'],
          now,
          claimedBy: 'runner',
          claimedBySubject: 'runner',
          tokenHash: 'b'.repeat(64),
        });
      // Due, but claude is still cooling until its reported reset.
      expect(await claim('2026-10-10T02:20:00.000Z')).toBeUndefined();
      expect((await claim('2026-10-10T21:01:00.000Z'))?.runId).toBe(
        waiting!.runId,
      );
    });
    it('doubles the quota wait and settles a review as failed after the bounded waits', async () => {
      const f = fixture();
      let run = await f.request({
        alternatives: [],
        params: { mode: 'review' },
      });
      // No alternatives: the fallback policy is absent, so it fails at once.
      await f.limit(run);
      expect(await f.store.readActiveRun(TASK)).toBeUndefined();
      const reviewTask = { repo: 'octo/example', issue: 3300 };
      run = await f.request({
        task: reviewTask,
        alternatives: ['codex'],
        params: { mode: 'review' },
      });
      const waits: number[] = [];
      const attempts: number[] = [];
      for (let step = 0; step < 40; step++) {
        await f.limit(run);
        const next = await f.store.readActiveRun(reviewTask);
        if (next === undefined) break;
        const wait = next.providerFallback?.providerWait;
        if (wait?.afterRunId === run.runId) {
          const failedAt = (await f.store.readRun(run.runId))!.updatedAt;
          waits.push(
            (Date.parse(wait.retryAt) - Date.parse(failedAt)) / 60_000,
          );
          attempts.push(wait.attempt);
        }
        f.advanceMinutes(7 * 60);
        run = next;
      }
      // Minutes: doubling from 15, capped at six hours, seven waits.
      expect(waits).toEqual([15, 30, 60, 120, 240, 360, 360]);
      expect(attempts).toEqual([1, 2, 3, 4, 5, 6, 7]);
      expect(await f.store.readActiveRun(reviewTask)).toBeUndefined();
    });
    it('fails an exhausted review whose fallback authority was withdrawn', async () => {
      const f = fixture();
      const first = await f.request({
        alternatives: ['codex'],
        params: { mode: 'review' },
      });
      await f.limit(first);
      f.revoke([]);
      await f.limit((await f.store.readActiveRun(TASK))!);
      expect(await f.store.readActiveRun(TASK)).toBeUndefined();
    });
    it('keeps failing non-review work when every alternative is exhausted', async () => {
      const f = fixture();
      const first = await f.request({ alternatives: ['codex'] });
      await f.limit(first);
      await f.limit((await f.store.readActiveRun(TASK))!);
      expect(await f.store.readActiveRun(TASK)).toBeUndefined();
    });
    it.each([
      { ok: false, summary: 'verification-failed' },
      { ok: true, summary: 'done' },
    ])('does not fallback for an ordinary report: $summary', async (result) => {
      const f = fixture();
      const run = await f.request({ alternatives: ['codex'] });
      await f.orchestrator.report(run.runId, result);
      expect(await f.store.listRuns(TASK)).toHaveLength(1);
    });
    it('reroutes an exact queued intent with the external cooldown failure linked', async () => {
      const f = fixture();
      const limited = await f.request({
        task: { repo: 'octo/example', issue: 1 },
      });
      await f.limit(limited);
      const queued = await f.request({ alternatives: ['codex', 'opencode'] });
      await f.store.enqueueRun({ runId: queued.runId, now: NOW });
      const rerouted = await f.orchestrator.rerouteQueued();
      expect(rerouted).toHaveLength(1);
      expect(await f.store.readRun(queued.runId)).toMatchObject({
        state: 'canceled',
        queue: { state: 'retired' },
        events: [
          expect.any(Object),
          {
            at: NOW,
            to: 'canceled',
            by: 'provider-fallback',
            note: expect.any(String),
          },
        ],
      });
      expect(await f.store.readActiveRun(TASK)).toMatchObject({
        pipeline: 'codex',
        providerFallback: {
          originalRunId: queued.runId,
          fromRunId: queued.runId,
          trigger: {
            reason: 'provider-cooldown',
            failureRunId: limited.runId,
            limitedPipeline: 'claude',
          },
        },
      });
      expect(await f.orchestrator.rerouteQueued()).toEqual([]);
      expect(await f.store.listRuns(TASK)).toHaveLength(2);
    });
    it('leaves queued work untouched when every alternative is cooling down', async () => {
      const f = fixture();
      for (const [index, pipeline] of PIPELINES.entries())
        await f.limit(
          await f.request({
            task: { repo: 'octo/example', issue: index + 1 },
            pipeline,
          }),
        );
      const queued = await f.request({ alternatives: ['codex', 'opencode'] });
      await f.store.enqueueRun({ runId: queued.runId, now: NOW });
      expect(await f.orchestrator.rerouteQueued()).toEqual([]);
      expect(await f.store.readActiveRun(TASK)).toMatchObject({
        runId: queued.runId,
        queue: { state: 'queued' },
      });
      expect(await f.store.listRuns(TASK)).toHaveLength(1);
    });
    describe('a queued run whose provider is cooling down', () => {
      async function occupy(f: ReturnType<typeof fixture>, pipeline: string) {
        const busy = await f.request({
          task: { repo: 'octo/example', issue: 50 },
          pipeline,
        });
        await f.store.enqueueRun({ runId: busy.runId, now: NOW });
        expect(
          await f.store.claimQueuedRun({
            pipelines: [pipeline],
            now: NOW,
            claimedBy: 'busy-executor',
            claimedBySubject: 'executor@example.com',
            tokenHash: 'a'.repeat(64),
          }),
        ).toMatchObject({ runId: busy.runId });
      }
      async function cool(
        f: ReturnType<typeof fixture>,
        pipeline: string,
        issue: number,
      ) {
        await f.limit(
          await f.request({ task: { repo: 'octo/example', issue }, pipeline }),
        );
      }

      it('queues behind a busy alternative instead of sleeping out the cooldown', async () => {
        const f = fixture();
        await cool(f, 'claude', 1);
        await cool(f, 'opencode', 2);
        await occupy(f, 'codex');
        const queued = await f.request({
          alternatives: ['codex', 'opencode'],
          params: { mode: 'review' },
        });
        await f.store.enqueueRun({ runId: queued.runId, now: NOW });
        expect(await f.orchestrator.rerouteQueued()).toEqual([
          {
            fromRunId: queued.runId,
            newRunId: queued.runId.replace('/r1', '/r2'),
          },
        ]);
        expect(await f.store.readActiveRun(TASK)).toMatchObject({
          pipeline: 'codex',
          providerFallback: {
            attemptedPipelines: ['claude', 'codex'],
            trigger: { reason: 'provider-cooldown', limitedPipeline: 'claude' },
          },
        });
        // Now on a provider that is not cooling down, it stays in its line.
        expect(await f.orchestrator.rerouteQueued()).toEqual([]);
      });

      it('prefers an alternative that can claim now over a busy one', async () => {
        const f = fixture();
        await cool(f, 'claude', 1);
        await occupy(f, 'codex');
        const queued = await f.request({ alternatives: ['codex', 'opencode'] });
        await f.store.enqueueRun({ runId: queued.runId, now: NOW });
        expect(await f.orchestrator.rerouteQueued()).toHaveLength(1);
        expect(await f.store.readActiveRun(TASK)).toMatchObject({
          pipeline: 'opencode',
        });
      });

      it('keeps the authoring model last: it is chosen only when every opposite model is cooling', async () => {
        // A Claude-authored review: codex first, opencode next, claude last.
        const f = fixture();
        await cool(f, 'codex', 1);
        const queued = await f.request({
          pipeline: 'codex',
          alternatives: ['opencode', 'claude'],
          params: { mode: 'review' },
        });
        await f.store.enqueueRun({ runId: queued.runId, now: NOW });
        expect(await f.orchestrator.rerouteQueued()).toHaveLength(1);
        expect(await f.store.readActiveRun(TASK)).toMatchObject({
          pipeline: 'opencode',
        });

        const g = fixture();
        await cool(g, 'codex', 1);
        await cool(g, 'opencode', 2);
        const last = await g.request({
          pipeline: 'codex',
          alternatives: ['opencode', 'claude'],
          params: { mode: 'review' },
        });
        await g.store.enqueueRun({ runId: last.runId, now: NOW });
        expect(await g.orchestrator.rerouteQueued()).toHaveLength(1);
        expect(await g.store.readActiveRun(TASK)).toMatchObject({
          pipeline: 'claude',
        });
      });

      it('honours an explicitly empty fallback list', async () => {
        const f = fixture();
        await cool(f, 'claude', 1);
        const queued = await f.request({ alternatives: [] });
        await f.store.enqueueRun({ runId: queued.runId, now: NOW });
        expect(await f.orchestrator.rerouteQueued()).toEqual([]);
        expect(await f.store.readActiveRun(TASK)).toMatchObject({
          runId: queued.runId,
          pipeline: 'claude',
          queue: { state: 'queued' },
        });
      });
    });
    describe('an exhausted review parked on a cooling provider', () => {
      // The live shape: claude stopped, the round's last fallback (codex) is
      // queued while codex is held far longer than claude.
      async function parkedReview(
        f: ReturnType<typeof fixture>,
        params: Record<string, string> = { mode: 'review' },
      ) {
        await f.limit(
          await f.request({
            task: { repo: 'octo/example', issue: 1 },
            pipeline: 'codex',
          }),
        );
        const first = await f.request({ alternatives: ['codex'], params });
        await f.limit(first);
        const parked = await f.store.readActiveRun(TASK);
        expect(parked).toMatchObject({
          pipeline: 'codex',
          providerFallback: { attemptedPipelines: ['claude', 'codex'] },
        });
        await f.store.enqueueRun({ runId: parked!.runId, now: NOW });
        // Extend codex's hold past claude's.
        f.advanceMinutes(10);
        await f.limit(
          await f.request({
            task: { repo: 'octo/example', issue: 3 },
            pipeline: 'codex',
          }),
        );
        return { first, parked: parked! };
      }

      it('waits while the round has no recovered provider', async () => {
        const f = fixture();
        const { parked } = await parkedReview(f);
        expect(await f.orchestrator.rerouteQueued()).toEqual([]);
        expect((await f.store.readActiveRun(TASK))?.runId).toBe(parked.runId);
      });

      it('restarts the round on its recovered first provider, due at once', async () => {
        const f = fixture();
        const { first, parked } = await parkedReview(f);
        f.advanceMinutes(6);
        const now = '2026-10-10T02:16:00.000Z';
        expect(await f.orchestrator.rerouteQueued()).toEqual([
          { fromRunId: parked.runId, newRunId: expect.any(String) },
        ]);
        expect(await f.store.readRun(parked.runId)).toMatchObject({
          state: 'canceled',
          queue: { state: 'retired' },
        });
        const restarted = await f.store.readActiveRun(TASK);
        expect(restarted).toMatchObject({
          pipeline: 'claude',
          params: { mode: 'review' },
          queue: { state: 'queued', deferredUntil: now },
          providerFallback: {
            attemptedPipelines: ['claude'],
            originalRunId: first.runId,
            fromRunId: parked.runId,
            providerWait: {
              attempt: 1,
              retryAt: now,
              afterRunId: parked.runId,
            },
            trigger: { reason: 'provider-cooldown', limitedPipeline: 'codex' },
          },
        });
        expect(
          await f.store.claimQueuedRun({
            pipelines: PIPELINES,
            now,
            claimedBy: 'runner',
            claimedBySubject: 'runner',
            tokenHash: 'a'.repeat(64),
          }),
        ).toMatchObject({ runId: restarted!.runId, pipeline: 'claude' });
      });

      it('leaves non-review work parked', async () => {
        const plain = fixture();
        const { parked } = await parkedReview(plain, {});
        plain.advanceMinutes(6);
        expect(await plain.orchestrator.rerouteQueued()).toEqual([]);
        expect((await plain.store.readActiveRun(TASK))?.runId).toBe(
          parked.runId,
        );
      });

      it('stops restarting after the bounded number of waits', async () => {
        const f = fixture();
        const { parked } = await parkedReview(f);
        const stored = (await f.store.readRun(parked.runId))!;
        const task = (await f.store.readTask(TASK))!.task;
        const exhausted = {
          ...stored,
          providerFallback: {
            ...stored.providerFallback!,
            providerWait: {
              attempt: 7,
              retryAt: NOW,
              afterRunId: 'octo/example#2198/r0',
            },
          },
        };
        f.advanceMinutes(6);
        expect(
          rerouteQueuedRun({
            now: '2026-10-10T02:16:00.000Z',
            task,
            run: exhausted,
            cooldown: {
              pipeline: 'codex',
              runId: 'octo/example#3/r1',
              observedAt: '2026-10-10T02:10:00.000Z',
              expiresAt: '2026-10-10T02:25:00.000Z',
            },
            authorizedPipelines: ['codex'],
            availablePipelines: ['claude', 'opencode'],
            uncooledPipelines: ['claude', 'opencode'],
          }),
        ).toEqual({ refused: true, reason: 'work-spec-mismatch' });
      });
    });

    it('does not let older healthy provider requests starve the bounded reroute pass', async () => {
      const f = fixture();
      for (let issue = 1; issue <= 31; issue++) {
        const healthy = await f.request({
          task: { repo: 'octo/example', issue },
          pipeline: 'codex',
          alternatives: ['opencode'],
        });
        await f.store.enqueueRun({ runId: healthy.runId, now: NOW });
      }
      await f.limit(
        await f.request({ task: { repo: 'octo/example', issue: 99 } }),
      );
      const blocked = await f.request({ alternatives: ['opencode'] });
      await f.store.enqueueRun({ runId: blocked.runId, now: NOW });
      expect(await f.orchestrator.rerouteQueued(1)).toHaveLength(1);
      expect(await f.store.readActiveRun(TASK)).toMatchObject({
        pipeline: 'opencode',
      });
    });
    it('cannot reroute a claimed conversation', async () => {
      const f = fixture();
      const run = await f.request({ alternatives: ['codex'] });
      await f.store.enqueueRun({ runId: run.runId, now: NOW });
      await f.store.claimQueuedRun({
        pipelines: ['claude'],
        now: NOW,
        claimedBy: 'executor',
        claimedBySubject: 'executor@example.com',
        tokenHash: 'a'.repeat(64),
      });
      await f.limit(
        await f.request({ task: { repo: 'octo/example', issue: 1 } }),
      );
      expect(await f.orchestrator.rerouteQueued()).toEqual([]);
      expect(await f.store.readActiveRun(TASK)).toMatchObject({
        runId: run.runId,
        queue: { state: 'claimed' },
      });
    });
  });
}
runFallbackContract('MemoryStore', () => new MemoryStore());
const fallbackEmulatorHost = process.env['FIRESTORE_EMULATOR_HOST'];
if (
  process.env['REQUIRE_FIRESTORE_EMULATOR'] === '1' &&
  fallbackEmulatorHost === undefined
)
  throw new Error('Provider fallback Firestore contract requires the emulator');
if (fallbackEmulatorHost !== undefined) {
  let collectionCounter = 0;
  runFallbackContract(
    'FirestoreStore (emulator)',
    () =>
      new FirestoreStore({
        projectId: 'demo-orchestrator',
        databaseId: '(default)',
        emulatorHost: fallbackEmulatorHost,
        collectionPrefix: `fallback2198-${Date.now()}-${++collectionCounter}-`,
      }),
  );
}
