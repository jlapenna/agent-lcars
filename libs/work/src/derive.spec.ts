import {
  MAX_WAITING_MESSAGES,
  type Run,
  type Task,
} from '@agent-lcars/orchestrator';
import { describe, expect, it } from 'vitest';

import { itemRunViewSchema } from './contract';
import {
  deriveItemState,
  latestRun,
  toItemView,
  toWorkSummary,
} from './derive';

const T = '2026-08-26T10:00:00.000Z';
const WORK_ID = '01J5Z3K9QX8F0N2B4V6C8D1E3G';
const payload = {
  origin: { principal: 'user:jlapenna', channel: 'api' as const },
  spec: {
    title: 't',
    description: 'd',
    pipeline: 'claude' as const,
    target: { repo: 'octo/example' },
  },
};

function run(n: number, state: Run['state'], extra: Partial<Run> = {}): Run {
  return {
    runId: `work:${WORK_ID}/r${n}`,
    task: { workId: WORK_ID },
    state,
    pipeline: 'claude',
    requestId: `r${n}`,
    requestSource: 'caller',
    leaseExpiresAt: T,
    events: [],
    createdAt: `2026-08-26T10:0${n}:00.000Z`,
    updatedAt: T,
    ...extra,
  };
}
function task(extra: Partial<Task> = {}): Task {
  return {
    task: { workId: WORK_ID },
    runCount: 1,
    consecutiveLost: 0,
    updatedAt: T,
    work: payload,
    ...extra,
  };
}

describe('deriveItemState', () => {
  it.each([
    [
      'closedAt set',
      task({ closedAt: T }),
      [run(1, 'finished', { result: { ok: true } })],
      'canceled',
    ],
    ['latest run canceled', task(), [run(1, 'canceled')], 'canceled'],
    [
      'live run',
      task(),
      [run(1, 'finished', { result: { ok: false } }), run(2, 'pending')],
      'running',
    ],
    [
      'finished ok',
      task(),
      [run(1, 'finished', { result: { ok: true } })],
      'done',
    ],
    [
      'finished not ok',
      task(),
      [run(1, 'finished', { result: { ok: false } })],
      'failed',
    ],
    [
      // #1608 put `park` in OK_OUTCOMES, so a parked run now settles with
      // `ok: true`; item state must key off the summary, not just `ok`.
      'finished ok, park summary',
      task(),
      [run(1, 'finished', { result: { ok: true, summary: 'park' } })],
      'parked',
    ],
    [
      'finished ok, pull-request summary',
      task(),
      [
        run(1, 'finished', {
          result: { ok: true, summary: 'pull-request' },
        }),
      ],
      'done',
    ],
    [
      'lost, budget spent',
      task({ consecutiveLost: 3 }),
      [run(1, 'lost')],
      'failed',
    ],
    [
      'lost, budget left',
      task({ consecutiveLost: 1 }),
      [run(1, 'lost')],
      'running',
    ],
    ['no runs yet', task(), [], 'running'],
  ] as const)('%s → %s', (_name, t, runs, expected) => {
    expect(deriveItemState(t, runs)).toBe(expected);
  });
});

describe('loss policy by pipeline', () => {
  const revision = {
    key: 'k',
    input: { agent: 'jlapenna/homelab/investigator', message: 'why?' },
  };
  it('a lost read-only claw round stays running while its budget remains', () => {
    const current = task({ consecutiveLost: 1, desiredRevision: revision });
    const lost = run(1, 'lost', {
      pipeline: 'claw-investigator',
      sourceRevision: revision,
      revisionAttempt: 1,
    });
    expect(deriveItemState(current, [lost])).toBe('running');
    expect(deriveItemState(current, [{ ...lost, revisionAttempt: 3 }])).toBe(
      'failed',
    );
  });
  it('a lost effectful recipe is terminal at once', () => {
    expect(
      deriveItemState(task({ consecutiveLost: 1 }), [
        run(1, 'lost', { pipeline: 'goose' }),
      ]),
    ).toBe('failed');
  });
});

describe('delivery correction loss projection', () => {
  const delivery = {
    runId: `work:${WORK_ID}/r1`,
    repo: 'octo/example',
    number: 9,
    baseRef: 'main',
    head: 'a'.repeat(40),
    state: 'waiting' as const,
    observedAt: T,
    correctionRunId: `work:${WORK_ID}/r2`,
  };
  it.each([
    [1, 'running'],
    [3, 'failed'],
  ] as const)(
    'uses the existing loss budget %s for terminal correction loss',
    (consecutiveLost, expected) => {
      const current = task({ delivery, consecutiveLost, runCount: 2 });
      const runs = [
        run(1, 'finished', { result: { ok: true, summary: 'pull-request' } }),
        run(2, 'lost'),
      ];
      expect(deriveItemState(current, runs)).toBe(expected);
      expect(toItemView({ workId: WORK_ID, task: current, runs }).state).toBe(
        expected,
      );
      expect(current.delivery).toEqual(delivery);
      expect(runs[0]?.result).toEqual({ ok: true, summary: 'pull-request' });
    },
  );
  it('retains running delivery after successful execution and for an active recovery even with prior loss debt', () => {
    const current = task({ delivery, consecutiveLost: 3, runCount: 3 });
    expect(
      deriveItemState(current, [run(1, 'finished', { result: { ok: true } })]),
    ).toBe('running');
    expect(deriveItemState(current, [run(2, 'lost'), run(3, 'pending')])).toBe(
      'running',
    );
  });
});

describe('latestRun', () => {
  it('keeps conversation views and latest-round selection consistent when generations share a timestamp', () => {
    const runs = [
      run(10, 'pending', { createdAt: T }),
      run(9, 'finished', {
        createdAt: T,
        result: { ok: true, summary: 'park' },
      }),
    ];
    const item = toItemView({ workId: WORK_ID, task: task(), runs });
    expect(item.state).toBe('running');
    expect(item.runs.map((entry) => entry.runId)).toEqual([
      `work:${WORK_ID}/r9`,
      `work:${WORK_ID}/r10`,
    ]);
    expect(latestRun(item.runs)?.runId).toBe(`work:${WORK_ID}/r10`);
  });

  it('uses numeric generation when timestamps tie across r9 and r10', () => {
    const older = run(9, 'finished');
    const newer = run(10, 'finished', { createdAt: older.createdAt });
    expect(latestRun([newer, older])?.runId).toBe(`work:${WORK_ID}/r10`);
  });

  it('picks the newest by createdAt', () => {
    expect(
      latestRun([run(1, 'finished'), run(3, 'lost'), run(2, 'canceled')])
        ?.runId,
    ).toBe(`work:${WORK_ID}/r3`);
  });
});

describe('toItemView', () => {
  it('says when the working agent reads replies', () => {
    const view = (over: Partial<Run>) =>
      toItemView({
        workId: WORK_ID,
        task: task({ activeRunId: `work:${WORK_ID}/r1` }),
        runs: [run(1, 'running', { params: { mode: 'implement' }, ...over })],
      }).takesReplies;
    const queue = { drive: 'driver' } as Run['queue'];
    expect(view({ queue })).toBe(true);
    expect(view({})).toBeUndefined();
    expect(view({ queue, params: { mode: 'review' } })).toBeUndefined();
    expect(view({ queue, state: 'finished' })).toBeUndefined();
  });

  it('stops advertising replies when a pending event fills the last slot', () => {
    const active = run(1, 'running', {
      params: { mode: 'implement' },
      queue: { drive: 'driver' } as Run['queue'],
    });
    const waitingReplies = Array.from(
      { length: MAX_WAITING_MESSAGES - 1 },
      (_, i) => ({
        runId: active.runId,
        requestId: `reply-${i}`,
        pipeline: active.pipeline,
        params: { mode: 'reply', reply: `message ${i}` },
        receivedAt: T,
      }),
    );
    const view = (eventResumes?: Task['eventResumes']) =>
      toItemView({
        workId: WORK_ID,
        task: task({ activeRunId: active.runId, waitingReplies, eventResumes }),
        runs: [active],
      });

    expect(view().takesReplies).toBe(true);
    expect(
      view({
        received: 1,
        admitted: 0,
        recent: ['sub:event'],
        pending: [
          { seq: 1, deliveryId: 'sub:event', notice: 'Ready', receivedAt: T },
        ],
      }).takesReplies,
    ).toBeUndefined();
  });

  it('names why a retry would be refused', () => {
    const blocked = (runs: Run[], over?: Partial<Task>) =>
      toItemView({ workId: WORK_ID, task: task(over), runs }).retryBlocked;
    expect(blocked([run(1, 'finished')])).toBeUndefined();
    expect(
      blocked([run(1, 'finished', { params: { jobOccurrence: 'a' } })]),
    ).toBe('job');
    expect(
      blocked([run(1, 'finished')], {
        delivery: { state: 'waiting' } as Task['delivery'],
      }),
    ).toBe('delivery');
  });

  it('projects task, runs, and sessions', () => {
    const view = toItemView({
      workId: WORK_ID,
      task: task(),
      runs: [
        run(1, 'finished', {
          result: { ok: true, ref: 'https://github.com/octo/example/pull/9' },
        }),
      ],
      sessions: [
        {
          sessionId: 's1',
          runId: `work:${WORK_ID}/r1`,
          startedAt: T,
          lastActivityAt: T,
        },
      ],
    });
    expect(view.state).toBe('done');
    expect(view.spec.title).toBe('t');
    expect(view.runs[0]?.result?.ref).toContain('/pull/9');
    expect(view.sessions).toHaveLength(1);
    expect(view.runs[0]).not.toHaveProperty('queue');
  });

  it('projects a claimed-by queue state onto each run view', () => {
    const view = toItemView({
      workId: WORK_ID,
      task: task(),
      runs: [
        run(1, 'running', {
          queue: { state: 'claimed', claimedBy: 'runner-pike-1' },
        }),
      ],
    });
    expect(view.runs[0]).toMatchObject({
      queue: { state: 'claimed', claimedBy: 'runner-pike-1' },
    });
  });

  it('throws when the task carries no valid work payload', () => {
    expect(() =>
      toItemView({
        workId: WORK_ID,
        task: task({ work: undefined }),
        runs: [],
      }),
    ).toThrow();
  });

  it('carries a reply round human turn onto the run view', () => {
    const view = toItemView({
      workId: WORK_ID,
      task: task(),
      runs: [
        run(1, 'finished', { result: { ok: true, summary: 'park' } }),
        run(2, 'finished', {
          params: {
            mode: 'reply',
            reply: 'Use Firestore.',
            replyChannel: 'console',
            replyPrincipal: 'user:jlapenna',
          },
          result: { ok: true, summary: 'park', message: 'Which region?' },
        }),
      ],
    });
    expect(view.runs[1]).toMatchObject({
      reply: 'Use Firestore.',
      replyChannel: 'console',
      replyPrincipal: 'user:jlapenna',
      result: { message: 'Which region?' },
    });
    expect(view.runs[0]?.reply).toBeUndefined();
  });
});

describe('toWorkSummary', () => {
  const githubTask: Task = {
    task: { repo: 'octo/example', issue: 7 },
    runCount: 1,
    consecutiveLost: 0,
    updatedAt: T,
    work: payload,
  };
  const githubRun: Run = {
    ...run(1, 'finished', { result: { ok: false, summary: 'parked' } }),
    runId: 'octo/example#7/r1',
    task: githubTask.task,
  };

  it('uses a collision-free anchor key and authoritative run state for a GitHub task', () => {
    const summary = toWorkSummary({ task: githubTask, runs: [githubRun] });
    expect(summary).toMatchObject({
      id: 'octo/example#7',
      anchor: { repo: 'octo/example', issue: 7 },
      state: 'failed',
      spec: payload.spec,
    });
  });
});

it('projects known queue clocks without claim credentials or invented historical clocks', () => {
  const observed = '2026-08-26T10:02:00.000Z';
  const current = run(1, 'running', {
    queue: {
      state: 'claimed',
      claimedAt: T,
      firstHeartbeatAt: T,
      providerProcessStartedAt: observed,
      drive: 'driver',
      tokenHash: 'a'.repeat(64),
    },
  });
  for (const makeView of [toItemView, toWorkSummary]) {
    const view = makeView({
      workId: WORK_ID,
      task: task(),
      runs: [current],
      sessions: [],
    });
    expect(view.runs[0]?.queue).toEqual({
      state: 'claimed',
      claimedAt: T,
      firstHeartbeatAt: T,
      providerProcessStartedAt: observed,
      drive: 'driver',
    });
    const legacy = makeView({
      workId: WORK_ID,
      task: task(),
      runs: [run(1, 'running', { queue: { state: 'claimed' } })],
      sessions: [],
    });
    expect(legacy.runs[0]?.queue).toEqual({ state: 'claimed' });
  }
});

it('projects bounded issue fields only for runs with a snapshot reference', () => {
  const issue = {
    reference: { tracker: 'github' as const, repo: 'octo/example', issue: 7 },
    identifier: 'octo/example#7',
    url: 'https://github.com/octo/example/issues/7',
    title: 'Original title',
    state: 'open' as const,
  };
  const current = run(2, 'running', {
    issueSnapshot: { id: 'a'.repeat(64), ...issue },
  });
  const issueLess = run(1, 'finished');
  for (const makeView of [toItemView, toWorkSummary]) {
    const view = makeView({
      task: task(),
      workId: WORK_ID,
      runs: [issueLess, current],
    });
    expect(view.runs.map((projected) => projected.issue)).toEqual([
      undefined,
      issue,
    ]);
  }
});

it('projects fallback lineage together with queue clocks without private run authority', () => {
  const clocks = {
    state: 'claimed' as const,
    claimedAt: T,
    firstHeartbeatAt: T,
    providerProcessStartedAt: '2026-08-26T10:02:00.000Z',
  };
  const lineage = {
    allowedPipelines: ['codex', 'claude'],
    attemptedPipelines: ['codex', 'claude'],
    originalRunId: `work:${WORK_ID}/r1`,
    fromRunId: `work:${WORK_ID}/r1`,
    trigger: {
      reason: 'provider-limit' as const,
      failureRunId: `work:${WORK_ID}/r1`,
      limitedPipeline: 'codex',
    },
  };
  const current = run(2, 'running', {
    queue: {
      ...clocks,
      tokenHash: 'a'.repeat(64),
      claimedBySubject: 'private-executor',
    },
    providerFallback: {
      ...lineage,
      principal: 'private-admission',
      sourceRepository: 'private/source',
    },
    credentialRestoredClaimFingerprint: 'b'.repeat(64),
  });
  for (const makeView of [toItemView, toWorkSummary]) {
    const view = makeView({
      task: task(),
      workId: WORK_ID,
      runs: [current],
      sessions: [],
    });
    const projected = view.runs[0]!;
    expect(projected.queue).toEqual(clocks);
    expect(projected.providerFallback).toEqual(lineage);
    expect(itemRunViewSchema.parse(projected)).toEqual(projected);
    for (const privateValue of [
      'private-executor',
      'private-admission',
      'private/source',
      'a'.repeat(64),
      'b'.repeat(64),
    ]) {
      expect(JSON.stringify(projected)).not.toContain(privateValue);
    }
    const legacy = makeView({
      task: task(),
      workId: WORK_ID,
      runs: [run(1, 'finished')],
      sessions: [],
    }).runs[0]!;
    expect(legacy).not.toHaveProperty('queue');
    expect(legacy).not.toHaveProperty('providerFallback');
    expect(itemRunViewSchema.parse(legacy)).toEqual(legacy);
  }
});

describe('completed delivery is bound to its run', () => {
  const original = run(1, 'finished', {
    result: { ok: true, summary: 'pull-request' },
  });
  const delivery = {
    runId: original.runId,
    repo: 'octo/example',
    number: 9,
    baseRef: 'main',
    head: 'a'.repeat(40),
    mergeCommit: 'b'.repeat(40),
    state: 'complete' as const,
    observedAt: T,
  };
  it('completes its bound run and preserves a later successful reply', () => {
    const bound = task({ delivery });
    expect(deriveItemState(bound, [original])).toBe('done');
    expect(
      deriveItemState(bound, [
        original,
        run(2, 'finished', {
          params: { mode: 'reply' },
          result: { ok: true, summary: 'comment' },
        }),
      ]),
    ).toBe('done');
    expect(bound.delivery).toEqual(delivery);
  });
  it.each([
    [
      'failed',
      run(2, 'finished', { result: { ok: false, summary: 'failed' } }),
      0,
      'failed',
    ],
    [
      'parked',
      run(2, 'finished', { result: { ok: true, summary: 'park' } }),
      0,
      'parked',
    ],
    ['lost-spent', run(2, 'lost'), 3, 'failed'],
    ['lost-left', run(2, 'lost'), 1, 'running'],
    ['live', run(2, 'running'), 0, 'running'],
    ['canceled', run(2, 'canceled'), 0, 'canceled'],
  ] as const)(
    'completed delivery follows later %s outcome',
    (_name, later, consecutiveLost, expected) => {
      const bound = task({ delivery, runCount: 2, consecutiveLost });
      expect(deriveItemState(bound, [original, later])).toBe(expected);
      expect(bound.delivery).toEqual(delivery);
      expect(original.result).toEqual({ ok: true, summary: 'pull-request' });
    },
  );

  it('completes the item when its bound PR lands after a failed or exhausted delivery-correction lineage', () => {
    const correctedDelivery = {
      ...delivery,
      correctionRunId: `work:${WORK_ID}/r2`,
    };
    const failedCorrection = run(2, 'finished', {
      requestSource: 'delivery-correction',
      params: { mode: 'implement', deliveryPredecessor: original.runId },
      result: {
        ok: false,
        summary: 'completion-callback-failed',
        message: 'Completion rejected (HTTP 409).',
      },
    });
    const fallbackCorrection = run(3, 'finished', {
      requestSource: 'provider-fallback',
      params: { mode: 'implement', deliveryPredecessor: original.runId },
      result: { ok: false, summary: 'agent-timeout' },
    });
    const lostCorrection = run(2, 'lost', {
      requestSource: 'delivery-correction',
      params: { mode: 'implement', deliveryPredecessor: original.runId },
    });

    const completed = task({ delivery: correctedDelivery, runCount: 2 });
    expect(deriveItemState(completed, [original, failedCorrection])).toBe(
      'done',
    );
    expect(
      toItemView({
        workId: WORK_ID,
        task: completed,
        runs: [original, failedCorrection],
      }).state,
    ).toBe('done');
    expect(
      deriveItemState(task({ delivery: correctedDelivery, runCount: 3 }), [
        original,
        failedCorrection,
        fallbackCorrection,
      ]),
    ).toBe('done');
    expect(
      deriveItemState(
        task({ delivery: correctedDelivery, runCount: 2, consecutiveLost: 3 }),
        [original, lostCorrection],
      ),
    ).toBe('done');

    // Before landing (or if withdrawn unmerged), the failed correction stays failed.
    expect(
      deriveItemState(
        task({
          delivery: {
            runId: original.runId,
            repo: delivery.repo,
            number: delivery.number,
            baseRef: delivery.baseRef,
            head: delivery.head,
            state: 'waiting',
            observedAt: T,
            correctionRunId: failedCorrection.runId,
          },
          runCount: 2,
        }),
        [original, failedCorrection],
      ),
    ).toBe('failed');
    expect(
      deriveItemState(task({ runCount: 2 }), [original, failedCorrection]),
    ).toBe('failed');
  });

  it('shows an exhausted claw agent round as failed even if a worker sent park', () => {
    // toClawRunResult normalizes every unsupported claw outcome to
    // runner-failed; three failed attempts exhaust the finite retries.
    const failed = {
      ok: false,
      summary: 'runner-failed',
      message: 'park: needs a human',
    };
    expect(
      deriveItemState(task(), [
        run(1, 'finished', { result: failed }),
        run(2, 'finished', { result: failed }),
        run(3, 'finished', { result: failed }),
      ]),
    ).not.toBe('parked');
  });
});

it('projects the durable settlement clock independently of delivery updates', () => {
  const settledAt = '2026-08-26T10:05:00.000Z';
  const finished = run(1, 'finished', {
    events: [{ at: settledAt, to: 'finished', by: 'report' }],
    updatedAt: '2026-08-27T10:00:00.000Z',
    executorExitObservedAt: '2026-08-26T10:06:00.000Z',
  });
  const item = toItemView({ workId: WORK_ID, task: task(), runs: [finished] });
  expect(item.runs[0]).toMatchObject({
    settledAt,
    executorExitObservedAt: finished.executorExitObservedAt,
    updatedAt: finished.updatedAt,
  });
  expect(itemRunViewSchema.parse(item.runs[0]).settledAt).toBe(settledAt);
  expect(
    toWorkSummary({ task: task(), runs: [finished] }).runs[0]?.settledAt,
  ).toBe(settledAt);
  expect(
    toItemView({ workId: WORK_ID, task: task(), runs: [run(1, 'finished')] })
      .runs[0],
  ).not.toHaveProperty('settledAt');
});
