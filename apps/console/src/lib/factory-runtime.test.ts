import { MemoryStore, Orchestrator } from '@agent-lcars/orchestrator';
import { slotItemId, storedWorkPayloadSchema } from '@agent-lcars/work';
import { afterEach, expect, it, vi } from 'vitest';

import type { Delivery, FailureGroup, Outcome } from './factory';
import { maintainFactory } from './factory-runtime';
import { verificationSpec } from './factory-work';
import { jobDigest } from './repository-job-definition';

const data = vi.hoisted(() => ({
  queue: [] as Outcome[],
  jobs: vi.fn(),
  review: vi.fn(),
  budget: vi.fn(),
  setting: vi.fn(),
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
vi.mock('./merge-verification', () => ({
  verifiesMergeAt: data.setting,
}));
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
  data.setting.mockResolvedValue(true);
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
    applicable: (tests: unknown) => tests,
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
  return { tick, row, store, orchestrator };
}

it.each(['passed', 'failed'])(
  'binds a %s private report, shares the manual regression id and deduplicates next steps',
  async (status) => {
    const { tick, row, store, orchestrator } = setup();
    await tick();
    expect(row.state).toBe('verifying');
    expect(row.regression).toBe(
      await slotItemId(
        'regression:' + row.repo + '#7@' + row.head,
        new Date(row.at),
      ),
    );
    if (!row.verification) throw new Error('Missing verification');
    const [run] = await store.listRuns({ workId: row.verification });
    if (!run) throw new Error('Missing run');
    await orchestrator.report(run.runId, {
      ok: true,
      summary: 'report',
      message: JSON.stringify({
        head: row.head,
        review: 123,
        tests: [
          {
            index: 1,
            source: 'isolated',
            test: 'cart.test.ts > rejects empty cart',
            status,
          },
        ],
      }),
    });
    await tick();
    await tick();
    expect(row.state).toBe(
      status === 'passed' ? 'verified' : 'correction requested',
    );
    expect(row.passed).toBe(status === 'passed' ? 1 : 0);
    expect(await store.listRecentRuns(10)).toHaveLength(
      status === 'passed' ? 2 : 3,
    );
  },
);

it('waits for named checks without minting paid reports', async () => {
  const { row, tick, store } = setup('E2E');
  await tick();
  expect(row.state).toBe('awaiting checks');
  expect(await store.listRecentRuns(10)).toEqual([]);
});

it('starts no verification while it is off or its setting is unreadable', async () => {
  const { row, tick, store } = setup();
  data.setting.mockRejectedValueOnce(new Error('unavailable'));
  await expect(tick()).rejects.toThrow('unavailable');
  data.setting.mockResolvedValue(false);
  await tick();
  expect(row).toMatchObject({ state: 'verification off', skipped: true });
  expect(row.due).toBeUndefined();
  // Turning it on again does not revisit the decision.
  data.setting.mockResolvedValue(true);
  await tick();
  expect(row.verification).toBeUndefined();
  // Regression capture is separate and still starts.
  expect(row.regression).toBeDefined();
  expect(await store.listRecentRuns(10)).toHaveLength(1);
});

it('keeps following named checks for a skipped pull request', async () => {
  const { row, tick } = setup('E2E');
  const snapshot = await data.review();
  const rows = [{ status: 'unknown', check: 'E2E' }, { status: 'unknown' }];
  const review = (current: object[]) =>
    data.review.mockResolvedValue({
      ...snapshot,
      history: [{ id: 123, stale: false, rows: current }],
    });
  data.setting.mockResolvedValue(false);
  review(rows);
  await tick();
  expect(row).toMatchObject({ state: 'awaiting checks', passed: 0 });
  expect(row.due).toBeDefined();
  review([{ status: 'passed', check: 'E2E' }, { status: 'unknown' }]);
  await tick();
  expect(row).toMatchObject({ state: 'verification off', passed: 1 });
});

it('finishes a started verification after it is turned off, even if its receipt was lost', async () => {
  const { row, tick } = setup();
  await tick();
  const started = row.verification;
  delete row.verification;
  data.setting.mockResolvedValue(false);
  await tick();
  expect(row).toMatchObject({ state: 'verifying', verification: started });
});

it('expires an old receipt without reading the setting', async () => {
  const { row, tick } = setup('E2E');
  const at = new Date(Date.now() - 2 * 86400000).toISOString();
  const snapshot = await data.review();
  row.at = at;
  data.review.mockResolvedValue({
    ...snapshot,
    pr: { ...snapshot.pr, merged_at: at },
    history: [{ id: 123, stale: false, rows: [{ status: 'unknown' }] }],
  });
  data.setting.mockRejectedValue(new Error('unavailable'));
  await tick();
  expect(row.state).toBe('expired');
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

it('requests one observation per criterion even when multiple tests exercise it', async () => {
  const { tick, row, store } = setup();
  await tick();
  if (!row.verification) throw new Error('Missing report');
  const task = await store.readTask({ workId: row.verification });
  const stored = storedWorkPayloadSchema.parse(task?.task.work);
  // The factory marks its own follow-ups as internal work at admission.
  expect(stored.origin).toMatchObject({
    channel: 'cron',
    internal: 'verification',
  });
  const request = stored.spec.description;
  expect(request).toContain('at most one test per criterion index');
  expect(request).toContain('a reproducible failure takes precedence');
});

it.each([false, true])(
  'keeps the original request across rollout and rejects a mismatched review (changed=%s)',
  async (changed) => {
    const { tick, row, store, orchestrator } = setup();
    const workId = await slotItemId(
      'verification:' + row.repo + '#' + row.number + '@' + row.head,
      new Date(row.at),
    );
    const spec = verificationSpec(
      { ...row, review: changed ? 122 : 123 },
      'original',
    );
    await orchestrator.request({
      taskId: { workId },
      requestId: workId,
      pipeline: 'codex',
      work: { spec, origin: { principal: 'svc:scheduler', channel: 'cron' } },
    });
    await tick();
    expect(row.state).toBe(changed ? 'withheld' : 'verifying');
    expect(row.verification).toBe(changed ? undefined : workId);
    expect(await store.listRuns({ workId })).toHaveLength(1);
  },
);
