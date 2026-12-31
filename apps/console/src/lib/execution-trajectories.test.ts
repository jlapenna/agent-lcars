import {
  cancelRun,
  decidedRun,
  isRefusal,
  releaseQueuedClaim,
  type Run,
  type Task,
  taskKey,
} from '@agent-lcars/orchestrator';
import { expect, it } from 'vitest';

import { executionTrajectories } from './execution-trajectories';
import type { SessionArchiveResult, SessionRow } from './session-archive';

const from = '2026-12-30T10:00:00.000Z',
  until = '2026-12-31T10:00:00.000Z';
const at = '2026-12-31T09:00:00.000Z',
  head = 'a'.repeat(40);
function run(over: Partial<Run> = {}): Run {
  return {
    runId: 'owner/project#1/r1',
    task: { repo: 'owner/project', issue: 1 },
    pipeline: 'claude',
    state: 'finished',
    requestId: 'first',
    requestSource: 'caller',
    createdAt: at,
    updatedAt: at,
    leaseExpiresAt: until,
    events: [{ at, to: 'finished', by: 'report' }],
    params: { mode: 'review', reviewHead: head },
    result: { ok: true },
    ...over,
  };
}
function session(id: string, over: Partial<SessionRow> = {}): SessionRow {
  return {
    sessionId: id,
    source: 'issue-agent',
    runId: run().runId,
    agent: 'claude-code',
    title: 'Untrusted PR #999',
    prUrls: [{ number: 999, url: 'https://github.com/other/repo/pull/999' }],
    turns: 1,
    totalTokens: 1,
    startedAt: at,
    lastActivityAt: at,
    liveness: 'ended',
    ...over,
  };
}
const archive = (rows: SessionRow[]) =>
  ({ rows, warnings: [] }) as unknown as SessionArchiveResult;
function project(
  over: Partial<Parameters<typeof executionTrajectories>[0]> = {},
) {
  return executionTrajectories({
    runs: [run()],
    tasks: new Map(),
    receipts: [],
    from,
    until,
    ...over,
  });
}

it.each(['pull-request', 'park'] as const)(
  'distinguishes a requested-draft %s from an ordinary release hold',
  (summary) => {
    const r = run({
      params: { mode: 'implement' },
      result: { ok: true, summary },
      delivery: {
        runId: run().runId,
        repo: 'owner/project',
        number: 1,
        baseRef: 'main',
        head,
        state: 'waiting',
        observedAt: at,
        hold: { kind: 'draft', releasePrincipal: 'user:operator' },
      },
    });
    const outcome = summary === 'park' ? 'parked' : 'draft-held';
    expect(project({ runs: [r] })).toMatchObject({
      outcomes: { [outcome]: 1 },
      rows: [{ outcome, pr: { number: 1, head } }],
    });
  },
);

it('joins provider children to one run and binds only an exact-head server receipt', () => {
  const result = project({
    archive: archive([
      session('root'),
      session('child', { parentSessionId: 'root' }),
    ]),
    receipts: [
      {
        kind: 'delivery',
        repo: 'owner/project',
        number: 1,
        head,
        at,
        state: 'verified',
        review: 7,
        total: 1,
        passed: 1,
      },
    ],
  });
  expect(result).toMatchObject({
    attempts: 1,
    roles: { review: 1 },
    exactHeadAttempts: 1,
    sessions: { complete: true, joined: 2, children: 1, missingParents: 0 },
  });
  expect(result.rows[0]).toMatchObject({
    pr: { repo: 'owner/project', number: 1, head },
    headReceipt: { review: 7 },
    sessions: [
      { id: 'root' },
      { id: 'child', parentId: 'root', parentInRun: true },
    ],
  });
  expect(
    project({
      receipts: [
        {
          kind: 'delivery',
          repo: 'owner/project',
          number: 1,
          head: 'b'.repeat(40),
          at,
          state: 'verified',
          review: 8,
        },
      ],
    }).rows[0],
  ).not.toHaveProperty('headReceipt');
});

it('counts all attempts before clipping details and keeps unknown session evidence explicit', () => {
  const runs = Array.from({ length: 501 }, (_, i) =>
    run({ runId: `owner/project#1/r${i}` }),
  );
  const result = project({ runs });
  expect(result).toMatchObject({
    complete: true,
    attempts: 501,
    listed: 100,
    roles: { review: 501 },
    sessions: { available: false, complete: false },
  });
  expect(result.rows).toHaveLength(100);
});

it('keeps only the admitted cohort and the newest duplicate run revision', () => {
  const result = project({
    runs: [
      run({ updatedAt: '2026-12-31T09:10:00.000Z', state: 'lost' }),
      run(),
      run({ runId: 'old', createdAt: from }),
    ],
  });
  expect(result.attempts).toBe(1);
  expect(result.rows[0]?.state).toBe('lost');
});

it('does not infer PR identity or roles from transcript/title/session PR references', () => {
  const result = project({
    runs: [run({ params: undefined })],
    archive: archive([session('root')]),
  });
  expect(result.rows[0]).toMatchObject({ role: 'unknown', taskKnown: false });
  expect(result.rows[0]).not.toHaveProperty('pr');
});

it('uses internal origin and Factory Work identity for regression, retaining correction predecessors separately', () => {
  const native = run({
    runId: 'work:ABC/r1',
    task: { workId: 'ABC' },
    params: { mode: 'implement' },
  });
  const task = {
    work: {
      origin: {
        principal: 'svc:scheduler',
        channel: 'cron',
        internal: 'regression',
      },
      spec: {
        title: 'Capture',
        description: 'Inspect',
        pipeline: 'codex',
        target: { repo: 'owner/project' },
      },
    },
  } as unknown as Task;
  const result = project({
    runs: [native],
    tasks: new Map([[taskKey(native.task), task]]),
    receipts: [
      {
        kind: 'delivery',
        repo: 'owner/project',
        number: 1,
        head,
        at,
        state: 'verified',
        regression: 'ABC',
      },
    ],
  });
  expect(result.rows[0]).toMatchObject({
    role: 'regression',
    pr: { repo: 'owner/project', number: 1, head },
  });
  const correction = project({
    runs: [
      run({ params: { mode: 'implement', deliveryPredecessor: 'original' } }),
    ],
  });
  expect(correction.rows[0]).toMatchObject({
    role: 'correction',
    correctionPredecessor: 'original',
  });
  expect(correction.rows[0]).not.toHaveProperty('pr');
});

it('keeps absent startup evidence unknown and preserves superseded loss state', () => {
  const outcomes = project({
    runs: [
      run({ runId: 'a', state: 'canceled', queue: { state: 'retired' } }),
      run({
        runId: 'b',
        state: 'canceled',
        queue: { state: 'retired', claimedAt: at },
      }),
      run({
        runId: 'c',
        state: 'lost',
        reviewSuperseded: { head: 'b'.repeat(40), observedAt: at },
      }),
    ],
  }).rows;
  expect(outcomes.find((r) => r.runId === 'a')?.outcome).toBe(
    'canceled-start-unknown',
  );
  expect(outcomes.find((r) => r.runId === 'b')?.outcome).toBe(
    'canceled-start-unknown',
  );
  expect(outcomes.find((r) => r.runId === 'c')).toMatchObject({
    outcome: 'superseded',
    state: 'lost',
  });
});

it('separates missing run identities, outside-cohort sessions, and missing parents', () => {
  const result = project({
    archive: archive([
      session('root', { runId: undefined }),
      session('outside', { runId: 'old' }),
      session('orphan', { parentSessionId: 'missing' }),
    ]),
  });
  expect(result.sessions).toMatchObject({
    observed: 3,
    joined: 1,
    missingRunId: 1,
    outsideCohort: 1,
    missingParents: 1,
  });
});

it('omits misleading zero pricing when the archive feed failed', () => {
  const failed = {
    ...archive([]),
    available: false,
    warnings: ['unavailable'],
    spend: {
      totals: { sessions: 0, unpricedSessions: 0 },
      withoutPR: { sessions: 0 },
    },
  } as unknown as SessionArchiveResult;
  const result = project({ archive: failed });
  expect(result).toMatchObject({ attempts: 1, sessions: { complete: false } });
  expect(result).not.toHaveProperty('archivePricing');
});

it('does not infer no prior execution after release erases claim/start bookkeeping', () => {
  const claimed = run({
    state: 'running',
    result: undefined,
    queue: {
      state: 'claimed',
      claimedAt: at,
      providerProcessStartedAt: at,
      claimedBy: 'runner',
      tokenHash: 'a'.repeat(64),
    },
  });
  const task: Task = {
    task: claimed.task,
    activeRunId: claimed.runId,
    runCount: 1,
    consecutiveLost: 0,
    work: {},
    updatedAt: at,
  };
  const released = releaseQueuedClaim({
    now: at,
    task,
    run: claimed,
    claimedBy: 'runner',
    tokenHash: 'a'.repeat(64),
  });
  if (isRefusal(released)) throw Error(released.reason);
  const canceled = cancelRun({
    now: at,
    task: released.task,
    run: decidedRun(released),
  });
  if (isRefusal(canceled)) throw Error(canceled.reason);
  expect(decidedRun(canceled).queue?.claimedAt).toBeUndefined();
  expect(project({ runs: [decidedRun(canceled)] }).rows[0]?.outcome).toBe(
    'canceled-start-unknown',
  );
});

it.each([
  undefined,
  { ...archive([]), available: false, warnings: ['failed'] },
])(
  'omits aggregate and per-attempt session counts when unavailable',
  (archive) => {
    const result = project({ archive });
    expect(result.sessions).toEqual({ available: false, complete: false });
    expect(result.rows[0]).not.toHaveProperty('sessions');
    expect(result.attempts).toBe(1);
  },
);

it('keeps observed counts for a partial archive distinct from an unavailable read', () => {
  const result = project({
    archive: { ...archive([session('root')]), warnings: ['partial'] },
  });
  expect(result.sessions).toMatchObject({
    available: true,
    complete: false,
    joined: 1,
  });
  expect(result.rows[0]?.sessions).toHaveLength(1);
});
