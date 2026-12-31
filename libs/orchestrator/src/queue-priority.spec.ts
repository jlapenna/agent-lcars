import { describe, expect, it } from 'vitest';

import { decidedRun, isRefusal, requestRun } from './decide';
import { projectQueuedBacklog } from './lifecycle-metrics';
import { type QueuePriority, type Run, runSchema } from './model';
import {
  queuePriorityCursorSchema,
  queuePriorityTurnAfter,
  selectFairQueuedRun,
} from './store';

const NOW = '2026-10-10T00:00:00.000Z';
function queued(
  issue: number,
  priority: QueuePriority = 'normal',
  pipeline = 'claude',
): Run {
  const decision = requestRun({
    now: new Date(Date.parse(NOW) + issue * 1000).toISOString(),
    taskId: { repo: 'octo/example', issue },
    task: undefined,
    activeRun: undefined,
    requestId: `priority-${issue}`,
    pipeline,
    priority,
    work: { spec: { title: 'priority contract' } },
  });
  if (isRefusal(decision)) throw new Error('unexpected refusal');
  return { ...decidedRun(decision), queue: { state: 'queued' } };
}

describe('priority inside provider-fair selection', () => {
  it('holds only scheduled dreams before selecting other implementations and reviews', () => {
    const dream = {
      ...queued(1, 'background', 'opencode'),
      params: { scheduledDream: 'true', mode: 'implement' },
    };
    const review = {
      ...queued(2, 'normal', 'opencode'),
      params: { mode: 'review' },
    };
    const manual = queued(3, 'background', 'opencode');
    const select = (runs: Run[], hold = true) =>
      selectFairQueuedRun(
        runs,
        [],
        ['opencode'],
        NOW,
        new Map(),
        {},
        false,
        hold,
      );
    expect(select([dream])).toBeUndefined();
    expect(
      projectQueuedBacklog(
        [dream, manual],
        '2026-10-10T01:00:00.000Z',
        {},
        { deferScheduledDreams: true },
      ).find((row) => row.pipeline === 'opencode'),
    ).toMatchObject({
      providerWaitRuns: 1,
      oldestQueuedSeconds: 0,
      oldestQueuedBackgroundSeconds: 3597,
    });
    expect(
      projectQueuedBacklog(
        [manual],
        '2026-10-10T01:00:00.000Z',
        {},
        { agentDispatch: { off: ['opencode'], onSince: {} } },
      ).find((row) => row.pipeline === 'opencode'),
    ).toMatchObject({ providerWaitRuns: 1, oldestQueuedBackgroundSeconds: 0 });
    // Turned on again, its runs age from that moment, not from admission.
    expect(
      projectQueuedBacklog(
        [manual],
        '2026-10-10T01:00:00.000Z',
        {},
        {
          agentDispatch: {
            off: [],
            onSince: { opencode: '2026-10-10T00:55:00.000Z' },
          },
        },
      ).find((row) => row.pipeline === 'opencode'),
    ).toMatchObject({
      providerWaitRuns: 0,
      oldestQueuedBackgroundSeconds: 300,
    });
    expect(select([dream, review])).toBe(review);
    expect(select([dream, manual])).toBe(manual);
    expect(select([dream], false)).toBe(dream);
  });
  it('decodes pre-priority run history as normal and rejects unknown priorities', () => {
    const old = queued(1);
    delete old.priority;
    expect(runSchema.parse(old).priority).toBe('normal');
    expect(() =>
      runSchema.parse({ ...old, priority: 'superurgent' }),
    ).toThrow();
    expect(() => queuePriorityCursorSchema.parse({ position: 7 })).toThrow();
  });

  it('preserves FIFO for absent and explicit normal history', () => {
    const old = queued(1);
    delete old.priority;
    expect(selectFairQueuedRun([queued(2), old], [], ['claude'])?.runId).toBe(
      old.runId,
    );
  });

  it('admits urgent work ahead of older normal/background work on its turn', () => {
    const urgent = queued(3, 'urgent');
    expect(
      selectFairQueuedRun(
        [queued(1, 'background'), queued(2), urgent],
        [],
        ['claude'],
      )?.runId,
    ).toBe(urgent.runId);
  });

  it('preserves historical lexical run-ID ties within normal FIFO', () => {
    const dash = { ...queued(1), runId: 'octo/a-a#1/r1' };
    delete dash.priority;
    const underscore = { ...queued(1), runId: 'octo/a_a#1/r1' };
    expect(selectFairQueuedRun([underscore, dash], [], ['claude'])?.runId).toBe(
      dash.runId,
    );
  });

  it('provides 4:2:1 service, class FIFO, and a seven-claim background-head bound under persistent urgent demand', () => {
    const pending = Array.from({ length: 10 }, (_, index) => [
      queued(index + 1, 'background'),
      queued(index + 101, 'normal'),
      queued(index + 201, 'urgent'),
    ]).flat();
    const positions = new Map<string, number>();
    const served: Run[] = [];
    for (let index = 0; index < 14; index++) {
      const run = selectFairQueuedRun(
        pending,
        [],
        ['claude'],
        undefined,
        positions,
      );
      if (!run) throw new Error('expected a claim candidate');
      served.push(run);
      positions.set(
        'claude',
        queuePriorityTurnAfter(
          positions.get('claude') ?? 0,
          run.priority ?? 'normal',
        ),
      );
      pending.splice(
        pending.findIndex((candidate) => candidate.runId === run.runId),
        1,
      );
    }
    expect(served.map((run) => run.priority)).toEqual([
      'urgent',
      'urgent',
      'normal',
      'urgent',
      'urgent',
      'normal',
      'background',
      'urgent',
      'urgent',
      'normal',
      'urgent',
      'urgent',
      'normal',
      'background',
    ]);
    expect(
      served
        .filter((run) => run.priority === 'background')
        .map((run) => run.task),
    ).toEqual([
      { repo: 'octo/example', issue: 1 },
      { repo: 'octo/example', issue: 2 },
    ]);
  });

  it('keeps provider fairness independent of urgent class and honors ceilings', () => {
    const olderProvider = queued(1, 'background');
    const urgentCodex = queued(2, 'urgent', 'codex');
    expect(
      selectFairQueuedRun([urgentCodex, olderProvider], [], ['codex', 'claude'])
        ?.runId,
    ).toBe(olderProvider.runId);
    const occupied = {
      ...queued(3, 'normal', 'codex'),
      queue: { state: 'claimed' as const },
    };
    expect(
      selectFairQueuedRun([urgentCodex], [occupied], ['codex']),
    ).toBeUndefined();
  });

  it('claims reviews first and runs two at once on a provider', () => {
    const review = { ...queued(1, 'urgent'), params: { mode: 'review' } };
    const implementation = { ...queued(2), params: { mode: 'implement' } };
    expect(
      selectFairQueuedRun([implementation, review], [], ['claude'])?.runId,
    ).toBe(review.runId);
    const active = { ...review, queue: { state: 'claimed' as const } };
    const second = {
      ...queued(3),
      params: { mode: 'review' },
      queue: { state: 'claimed' as const },
    };
    expect(selectFairQueuedRun([review], [second], ['claude'])?.runId).toBe(
      review.runId,
    );
    expect(
      selectFairQueuedRun([review], [active, second], ['claude']),
    ).toBeUndefined();
    expect(
      selectFairQueuedRun(
        [review, implementation],
        [active, second],
        ['claude'],
      )?.runId,
    ).toBe(implementation.runId);
  });

  it('finishes open pull requests before new work, whichever provider has it', () => {
    const run = (
      issue: number,
      pipeline: string,
      params: Record<string, string>,
      priority: QueuePriority = 'normal',
    ): Run => ({ ...queued(issue, priority, pipeline), params });
    const urgent = run(1, 'claude', { mode: 'implement' }, 'urgent');
    const repair = run(2, 'agy', {
      mode: 'implement',
      pullRequestWork: 'true',
    });
    const review = run(3, 'codex', { mode: 'review' });
    const providers = ['claude', 'codex', 'agy'];
    const pick = (runs: Run[], live: Run[] = []) =>
      selectFairQueuedRun(runs, live, providers)?.runId;
    expect(pick([urgent, repair, review])).toBe(review.runId);
    expect(pick([urgent, repair])).toBe(repair.runId);
    // A review whose provider is full holds nothing back.
    const coding = {
      ...run(4, 'codex', { mode: 'implement' }),
      queue: { state: 'claimed' as const },
    };
    expect(pick([urgent, review], [coding])).toBe(urgent.runId);
  });

  it('keeps one slot free of reviews across all providers', () => {
    const review = (issue: number, pipeline: string): Run => ({
      ...queued(issue, 'normal', pipeline),
      params: { mode: 'review' },
    });
    const active = [
      review(1, 'claude'),
      review(2, 'claude'),
      review(3, 'agy'),
      review(4, 'codex'),
    ].map((run) => ({ ...run, queue: { state: 'claimed' as const } }));
    const waiting = review(5, 'agy');
    const providers = ['claude', 'codex', 'agy'];
    expect(
      selectFairQueuedRun([waiting], active.slice(1), providers)?.runId,
    ).toBe(waiting.runId);
    expect(selectFairQueuedRun([waiting], active, providers)).toBeUndefined();
    expect(
      projectQueuedBacklog(
        [...active, waiting],
        '2026-10-10T00:10:00.000Z',
      ).find(({ pipeline }) => pipeline === 'agy'),
    ).toMatchObject({ reviewTurnWaitRuns: 1 });
    // An older coding run does not count as a review's wait.
    expect(
      projectQueuedBacklog(
        [queued(1, 'normal', 'agy'), waiting],
        '2026-10-10T00:10:00.000Z',
      ).find(({ pipeline }) => pipeline === 'agy'),
    ).toMatchObject({
      oldestQueuedSeconds: 599,
      oldestQueuedReviewSeconds: 595,
    });
    const implementation = {
      ...queued(6, 'normal', 'agy'),
      params: { mode: 'implement' },
    };
    expect(
      selectFairQueuedRun([waiting, implementation], active, providers)?.runId,
    ).toBe(implementation.runId);
  });

  it('keeps one review at a time on a provider that runs one task at a time', () => {
    const review = (issue: number, pipeline: string): Run => ({
      ...queued(issue, 'normal', pipeline),
      params: { mode: 'review' },
    });
    const active = {
      ...review(1, 'codex'),
      queue: { state: 'claimed' as const },
    };
    expect(
      selectFairQueuedRun([review(2, 'codex')], [active], ['codex'], NOW),
    ).toBeUndefined();
    // Codex shares its login while renewal is far off, so a second one fits.
    expect(
      selectFairQueuedRun(
        [review(2, 'codex')],
        [active],
        ['codex'],
        NOW,
        new Map(),
        {
          codex: {
            pipeline: 'codex',
            refreshDueAt: '2026-10-11T00:00:00.000Z',
            observedAt: NOW,
          },
        },
      )?.pipeline,
    ).toBe('codex');
  });

  it('counts a review that only waits for its provider’s active reviews (#4443)', () => {
    const review = (issue: number, pipeline = 'claude'): Run => ({
      ...queued(issue, 'normal', pipeline),
      params: { mode: 'review' },
    });
    const active = [1, 5].map((issue) => ({
      ...review(issue),
      queue: { state: 'claimed' as const },
    }));
    const waiting = review(2);
    const at = '2026-10-10T00:10:00.000Z';
    const window = {
      startedAt: '2026-10-10T00:00:00.000Z',
      claimedPipelines: ['claude'],
      exhausted: false,
    };
    const row = (
      runs: Run[],
      holds: Parameters<typeof projectQueuedBacklog>[3] = {},
      cooldowns = {},
      now = at,
    ) =>
      projectQueuedBacklog(runs, now, cooldowns, holds).find(
        ({ pipeline }) => pipeline === 'claude',
      );

    // The claim rule and the metric agree: nothing is claimable, one waits.
    expect(
      selectFairQueuedRun([waiting], active, ['claude'], at),
    ).toBeUndefined();
    // Early in a budget window this is not reported as a budget wait.
    expect(
      row([...active, waiting], { reviewBudgetWindow: window }),
    ).toMatchObject({
      reviewTurnWaitRuns: 1,
      providerWaitRuns: 0,
      oldestQueuedSeconds: 0,
    });
    // Later in the window it still counts, and it ages.
    expect(
      row(
        [...active, waiting],
        { reviewBudgetWindow: window },
        {},
        '2026-10-10T00:40:00.000Z',
      ),
    ).toMatchObject({
      reviewTurnWaitRuns: 1,
      providerWaitRuns: 0,
      oldestQueuedSeconds: 2398,
    });

    // Another provider's review, or an active implementation, holds nothing.
    const implementation = {
      ...queued(3),
      params: { mode: 'implement' },
      queue: { state: 'claimed' as const },
    };
    for (const other of [
      { ...review(4, 'codex'), queue: { state: 'claimed' as const } },
      implementation,
    ])
      expect(row([other, waiting])).toMatchObject({ reviewTurnWaitRuns: 0 });

    // Any other hold is the reason instead. A label request that the policy
    // stopped allowing is paused, not waiting for its turn.
    const requested: Run = {
      ...waiting,
      requestSource: 'caller',
      params: { mode: 'review', reviewHead: 'a'.repeat(40) },
      operatorReviewRequest: {
        actor: 'operator',
        label: 'review',
        deliveryId: waiting.requestId,
        head: 'a'.repeat(40),
      },
    };
    for (const [allowOperatorReviewRequests, turns] of [
      [true, 1],
      [false, 0],
    ] as const)
      expect(
        row([...active, requested], {
          reviewBudgetWindow: window,
          reviewPolicy: { allowOperatorReviewRequests },
        }),
      ).toMatchObject({
        reviewTurnWaitRuns: turns,
        providerWaitRuns: 1 - turns,
      });
    expect(
      row([...active, waiting], {
        reviewBudgetWindow: { ...window, exhausted: true },
      }),
    ).toMatchObject({ reviewTurnWaitRuns: 0, providerWaitRuns: 1 });
    expect(
      row([...active, waiting], {
        agentDispatch: { off: ['claude'], onSince: {} },
      }),
    ).toMatchObject({ reviewTurnWaitRuns: 0, providerWaitRuns: 1 });
    expect(
      row(
        [...active, waiting],
        {},
        {
          claude: {
            pipeline: 'claude',
            runId: 'octo/example#1/r1',
            observedAt: at,
            expiresAt: '2026-10-10T01:00:00.000Z',
          },
        },
      ),
    ).toMatchObject({ reviewTurnWaitRuns: 0, providerWaitRuns: 1 });
  });

  it('selects only direct reviews for a small slot and preserves provider occupancy', () => {
    const implement = queued(1, 'urgent', 'codex');
    const review = {
      ...queued(2, 'normal', 'codex'),
      params: { mode: 'review' },
    };
    const recipe = {
      ...queued(3, 'normal', 'goose'),
      params: { mode: 'review' },
    };
    const runtime = {
      ...queued(4, 'normal', 'claw-investigator'),
      params: { mode: 'review' },
    };
    const candidates = [implement, recipe, runtime, review];
    const select = (live: Run[]) =>
      selectFairQueuedRun(
        candidates,
        live,
        ['codex', 'goose', 'claw-investigator'],
        NOW,
        new Map(),
        {},
        true,
      );
    expect(select([])?.runId).toBe(review.runId);
    expect(
      select([{ ...implement, queue: { state: 'claimed' } }]),
    ).toBeUndefined();
  });

  it('skips deferred work and unavailable classes without advancing on empty polls', () => {
    const urgent = {
      ...queued(1, 'urgent'),
      queue: {
        state: 'queued' as const,
        deferredUntil: '2026-10-11T00:00:00.000Z',
      },
    };
    const normal = queued(2);
    const positions = new Map([['claude', 0]]);
    expect(
      selectFairQueuedRun([urgent, normal], [], ['claude'], NOW, positions)
        ?.runId,
    ).toBe(normal.runId);
    expect(
      selectFairQueuedRun([urgent], [], ['claude'], NOW, positions),
    ).toBeUndefined();
    expect(positions.get('claude')).toBe(0);
  });
});
