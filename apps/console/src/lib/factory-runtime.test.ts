import { REVIEWER_BOT_LOGIN } from '@agent-lcars/dispatch-contracts';
import { MemoryStore, Orchestrator } from '@agent-lcars/orchestrator';
import { slotItemId } from '@agent-lcars/work';
import { afterEach, expect, it, vi } from 'vitest';

import { acceptanceHistory, assessAcceptance } from './acceptance';
import type { Delivery, FailureGroup, Outcome } from './factory';
import { maintainFactory } from './factory-runtime';
import { jobDigest } from './repository-job-definition';

const data = vi.hoisted(() => ({
  queue: [] as Outcome[],
  jobs: vi.fn(),
  review: vi.fn(),
  budget: vi.fn(),
}));
vi.mock('./factory-store', () => ({
  day: 86400000,
  reserve: data.budget,
  processDue: async (
    _deadline: number,
    run: (row: Outcome) => Promise<void>,
  ) => {
    for (const row of data.queue) {
      delete row.due;
      await run(row);
    }
  },
}));
vi.mock('./factory-github', () => ({ reviewSnapshot: data.review }));
vi.mock('./repository-jobs-runtime', () => ({
  repositoryJobs: data.jobs,
  jobAutomationPrincipal: () => 'svc:scheduler',
}));
vi.mock('./deployment', () => ({ isControlPlaneRepository: () => true }));
afterEach(() => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

function setup(check?: string) {
  vi.stubEnv(
    'AGENT_LCARS_WORK_GRANTS',
    JSON.stringify([
      {
        principal: 'svc:scheduler',
        pipelines: ['goose', 'codex'],
        scopes: ['work.cron'],
        subjects: ['scheduler@example.org'],
      },
    ]),
  );
  const repo = 'example/project';
  const head = 'a'.repeat(40);
  const at = new Date().toISOString();
  const row: Delivery = {
    kind: 'delivery',
    at,
    repo,
    number: 7,
    head,
    state: 'queued',
  };
  data.queue = [row];
  data.budget.mockResolvedValue(true);
  data.review.mockResolvedValue({
    pr: {
      merged: true,
      merged_at: at,
      head: { repo: { full_name: repo }, ref: 'topic' },
    },
    head,
    approved: true,
    first: false,
    interventions: 0,
    corrected: !check,
    fingerprint: 'review',
    history: [{ id: 123, stale: false, rows: [{ status: 'unknown', check }] }],
  });
  const store = new MemoryStore();
  const orchestrator = new Orchestrator(store, {
    now: () => new Date().toISOString(),
  });
  const tick = () =>
    maintainFactory(
      {
        store,
        orchestrator,
        drain: async () => ({ dispatched: [], reported: [], failed: [] }),
      },
      Date.now() + 30000,
    );
  return { tick, row, store };
}

it('captures a regression once and starts nothing for an unproven criterion', async () => {
  const { tick, row, store } = setup();
  await tick();
  await tick();
  expect(row.state).toBe('incomplete');
  expect(row.regression).toBe(
    await slotItemId(
      'regression:' + row.repo + '#7@' + row.head,
      new Date(row.at),
    ),
  );
  expect(await store.listRecentRuns(10)).toHaveLength(1);
});

it('waits for named checks without minting paid reports', async () => {
  const { row, tick, store } = setup('E2E');
  await tick();
  expect(row.state).toBe('awaiting checks');
  expect(await store.listRecentRuns(10)).toEqual([]);
});

it('records verified existing regression coverage without a Work admission or budget reservation', async () => {
  const { row, tick, store } = setup();
  const snapshot = await data.review();
  snapshot.history[0].rows = [{ status: 'passed' }];
  snapshot.regressionCoverage = {
    requiresRegression: true,
    reason: 'all-findings-proven',
    receipt: {
      head: row.head,
      review: 123,
      findings: ['finding:1'],
      checks: [33],
      assertions: 1,
    },
  };
  await tick();
  await tick();
  expect(row.regressionCoverage).toMatchObject({
    head: row.head,
    review: 123,
    findings: ['finding:1'],
    checks: [33],
  });
  expect(row.regressionCoverage?.checkedAt).toEqual(expect.any(String));
  expect(row.regression).toBeUndefined();
  expect(data.budget).not.toHaveBeenCalled();
  expect(await store.listRecentRuns(10)).toEqual([]);
});

it('invalidates stale coverage and falls back to one ordinary regression admission', async () => {
  const { row, tick, store } = setup();
  const snapshot = await data.review();
  snapshot.regressionCoverage = {
    requiresRegression: true,
    reason: 'all-findings-proven',
    receipt: {
      head: row.head,
      review: 123,
      findings: ['finding:1'],
      checks: [33],
      assertions: 1,
    },
  };
  await tick();
  expect(row.regressionCoverage).toBeDefined();
  snapshot.regressionCoverage = { corrected: true, reason: 'unproven-check' };
  await tick();
  await tick();
  expect(row.regressionCoverage).toBeUndefined();
  expect(row.regression).toEqual(expect.any(String));
  expect(await store.listRecentRuns(10)).toHaveLength(1);
});

it('leaves an existing regression run in place when coverage becomes available', async () => {
  const { row, tick, store } = setup();
  await tick();
  const existing = row.regression;
  const snapshot = await data.review();
  snapshot.regressionCoverage = {
    requiresRegression: true,
    reason: 'all-findings-proven',
    receipt: {
      head: row.head,
      review: 123,
      findings: ['finding:1'],
      checks: [33],
      assertions: 1,
    },
  };
  await tick();
  expect(row.regression).toBe(existing);
  expect(row.regressionCoverage).toBeUndefined();
  expect(await store.listRecentRuns(10)).toHaveLength(1);
});

function omittedRequirement(head: string, body: string) {
  const block = (rows: unknown) =>
    '```lcars-acceptance\n' + JSON.stringify(rows) + '\n```';
  const review = {
    id: 1,
    commit_id: 'b'.repeat(40),
    state: 'CHANGES_REQUESTED',
    user: { login: REVIEWER_BOT_LOGIN },
  };
  const marker = '\n<!-- attempt-claim:g1:review -->';
  return assessAcceptance(
    acceptanceHistory([
      {
        ...review,
        body:
          block([
            {
              id: 'report.opens',
              scope: 'ci',
              criterion: 'Report opens',
              status: 'failed',
              evidence: 'Blank page',
              check: 'E2E',
            },
          ]) + marker,
      },
      {
        ...review,
        id: 2,
        commit_id: head,
        state: 'APPROVED',
        body: body + marker,
      },
    ]),
    head,
    [],
  );
}

it.each(['Approved', '```lcars-acceptance\n[]\n```'])(
  'does not admit regression Work from synthetic rows after %s',
  async (body) => {
    const { tick, row, store } = setup();
    const snapshot = await data.review();
    snapshot.history = omittedRequirement(row.head, body);
    data.review.mockResolvedValue(snapshot);
    await tick();
    expect(row.state).toBe('no matching approval');
    expect(row.total).toBeUndefined();
    expect(row.regression).toBeUndefined();
    expect(data.budget).not.toHaveBeenCalled();
    expect(await store.listRecentRuns(10)).toEqual([]);
  },
);

it('keeps gaps in the denominator without scheduling retries of their inherited checks', async () => {
  const { tick, row, store } = setup();
  const snapshot = await data.review();
  snapshot.history = omittedRequirement(
    row.head,
    '```lcars-acceptance\n[{"criterion":"Source inspected","status":"passed","evidence":"Checked assertions"}]\n```',
  );
  data.review.mockResolvedValue(snapshot);
  await tick();
  await tick();
  expect(row.state).toBe('incomplete');
  expect(row.total).toBe(2);
  expect(row.passed).toBe(1);
  expect(row.due).toBeUndefined();
  expect(await store.listRecentRuns(10)).toHaveLength(1);
});

it('withholds admissions on exhausted budget or revoked grant', async () => {
  const { tick, row, store } = setup();
  data.budget.mockResolvedValue(false);
  await tick();
  expect(row.state).toBe('daily limit');
  vi.stubEnv('AGENT_LCARS_WORK_GRANTS', '[]');
  data.budget.mockResolvedValue(true);
  await tick();
  expect(await store.listRecentRuns(10)).toEqual([]);
});

it('releases exactly one canary, then requires validated settlement for each remaining member', async () => {
  const { tick, row } = setup();
  const group: FailureGroup = {
    at: row.at,
    kind: 'group',
    state: 'queued',
    members: ['a', 'b'],
    signature: 'same',
    family: 'skill-evals',
    summary: 'provider-limit',
    diagnosis: { cause: 'provider', transient: true, recommendation: 'canary' },
    retries: [],
    succeeded: 0,
  };
  data.queue = [group];
  const old = new Date(Date.now() - 3600000).toISOString();
  const saved = new Map<string, object>();
  for (const id of group.members)
    saved.set(id, {
      id,
      jobId: id,
      trigger: 'schedule',
      successful: false,
      reconciledAt: old,
      definition: { name: 'skill-evals', digest: id },
      profile: { name: 'skill-evals-agy' },
    });
  const admit = vi.fn(
    async (jobId: string, key: string, principal: string, trigger: string) => {
      const id = jobDigest([jobId, principal, trigger, key]);
      const retry = { id, jobId, workId: id, trigger };
      saved.set(id, retry);
      return retry;
    },
  );
  data.jobs.mockReturnValue({
    deps: { store: { readOccurrence: async (id: string) => saved.get(id) } },
    admit,
  });
  await tick();
  await tick();
  expect(admit).toHaveBeenCalledTimes(1);
  for (const [i, expected] of ['retrying', 'recovered'].entries()) {
    const retry = group.retries[i];
    if (!retry) throw new Error('Missing retry');
    saved.set(retry.id, {
      ...saved.get(retry.id),
      successful: true,
      artifact: { successful: true },
      reconciledAt: old,
    });
    await tick();
    expect(group.state).toBe(expected);
  }
  expect(admit).toHaveBeenCalledTimes(2);
  expect(group.succeeded).toBe(2);
});
