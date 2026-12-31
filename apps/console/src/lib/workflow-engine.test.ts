import {
  FirestoreStore,
  MemoryStore,
  type OrchestratorStore,
} from '@agent-lcars/orchestrator';
import {
  expandWorkflow,
  ulid,
  workflowPlanSchema,
  type WorkflowResult,
} from '@agent-lcars/work';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { WorkGrant } from './work-grants';
import { runWorkflow } from './workflow-engine';

const owner = 'user:operator';
const grants: WorkGrant[] = [
  {
    principal: owner,
    subjects: ['github:operator'],
    scopes: ['work.operator'],
    pipelines: ['codex'],
  },
];
const now = new Date('2026-10-01T00:00:00.000Z');
const repo = 'a/api';
const spec = {
  title: 'Check',
  description: 'Check delivery',
  pipeline: 'codex',
  target: { repo },
};
const a = { key: 'a', spec };
const b = { key: 'b', spec: { ...spec, target: { repo: 'a/ui' } } };
const join = { key: 'join', spec, needs: ['a', 'b'] };
const start = (steps: unknown[], parallelism = 2) => ({
  id: ulid(),
  owner,
  grants,
  now,
  plan: workflowPlanSchema.parse({
    title: 'Split work',
    steps,
    parallelism,
    timeoutMinutes: 1,
  }),
});

async function finish(
  store: OrchestratorStore,
  result: WorkflowResult,
  outcome:
    'report' | 'failure' | 'park' | 'waiting' | 'merged' | 'no-op' = 'report',
  message?: string,
) {
  const { task, revision } = (await store.readTask({
    workId: result.workId!,
  }))!;
  const run = (await store.readRun(result.runId!))!;
  delete task.activeRunId;
  if (outcome === 'waiting' || outcome === 'merged') {
    task.delivery = {
      state: outcome === 'waiting' ? 'waiting' : 'complete',
      repo,
      number: 1,
      baseRef: 'main',
      head: 'a'.repeat(40),
      runId: run.runId,
      observedAt: now.toISOString(),
      ...(outcome === 'merged' ? { mergeCommit: 'b'.repeat(40) } : {}),
    };
  }
  await store.apply({
    expectedRevision: revision,
    decision: {
      task,
      run: {
        ...run,
        state: 'finished',
        result: {
          ok: outcome !== 'failure',
          summary: outcome,
          ...(message ? { message } : {}),
        },
      },
      outbox: [],
    },
  });
}
beforeEach(() => {
  vi.stubEnv(
    'AGENT_LCARS_WATCHED_REPOS',
    JSON.stringify([
      { owner: 'a', name: 'api' },
      { owner: 'a', name: 'ui' },
    ]),
  );
  vi.stubEnv('AGENT_LCARS_CONTROL_PLANE_REPOSITORIES', 'a/api,a/ui');
});
afterEach(() => vi.unstubAllEnvs());

const emulatorHost = process.env['FIRESTORE_EMULATOR_HOST'];
describe.each(['memory', 'firestore'])(
  'workflow transactions in %s',
  (kind) => {
    function setup(): OrchestratorStore {
      if (kind === 'memory') return new MemoryStore();
      if (!emulatorHost) throw new Error('Requires local emulator');
      return new FirestoreStore({
        projectId: 'demo-workflows',
        databaseId: '(default)',
        emulatorHost,
        collectionPrefix: 'test-' + ulid() + '-',
      });
    }
    it.skipIf(kind === 'firestore' && !emulatorHost)(
      'guards draft revision and approves exactly one workflow across competing controllers',
      async () => {
        const store = setup();
        const cmd = start([a]);
        const id = 'a'.repeat(64);
        const draft = {
          id,
          owner,
          workflowId: cmd.id,
          repo,
          title: 'Release',
          updatedAt: now.toISOString(),
          approved: false,
          report: '{}',
          version: 2,
        };
        await store.editProposal({ id, decide: () => draft });
        expect(await store.openProposals(owner)).toEqual([
          { id, repo, title: draft.title, updatedAt: draft.updatedAt },
        ]);
        expect(await store.openProposals('unrelated')).toEqual([]);
        const approve = { ...cmd, proposal: { id, version: 2 } };
        await expect(
          runWorkflow(store, { ...approve, proposal: { id, version: 1 } }),
        ).rejects.toMatchObject({ code: 'CONFLICT' });
        await expect(
          runWorkflow(store, { ...approve, owner: 'user:someone-else' }),
        ).rejects.toMatchObject({ code: 'CONFLICT' });
        await expect(
          runWorkflow(store, { ...approve, id: ulid() }),
        ).rejects.toMatchObject({ code: 'CONFLICT' });
        expect(await store.listLiveRuns()).toHaveLength(0);
        expect(await store.readProposal(id)).toEqual(draft);
        const [left, right] = await Promise.all([
          runWorkflow(store, approve),
          runWorkflow(store, approve),
        ]);
        expect(left).toEqual(right);
        await expect(
          runWorkflow(store, { ...approve, plan: start([b]).plan }),
        ).rejects.toMatchObject({ code: 'CONFLICT' });
        expect(await store.readProposal(id)).toEqual({
          ...draft,
          approved: true,
        });
        expect(await store.openProposals(owner)).toEqual([]);
        expect(await store.listLiveRuns()).toHaveLength(1);
        expect((await store.readWorkflow(cmd.id))?.proposalId).toBe(id);
      },
      60000,
    );
    it.skipIf(kind === 'firestore' && !emulatorHost)(
      'releases a cross-repo join once on racing completions and replays',
      async () => {
        const store = setup();
        const cmd = start([join, { ...a, maxAttempts: 1 }, b]);
        const first = await runWorkflow(store, cmd);
        expect(first.steps.map((r) => r.state)).toEqual([
          'waiting',
          'running',
          'running',
        ]);
        expect(
          (await store.readRun(first.steps[1]!.runId!))?.params?.[
            'maxAttempts'
          ],
        ).toBe('1');
        expect(await store.activeWorkflowIds(first.steps[1]!.workId)).toEqual([
          cmd.id,
        ]);
        await finish(store, first.steps[1]!);
        expect((await runWorkflow(store, cmd)).steps[0]!.state).toBe('waiting');
        await finish(store, first.steps[2]!);
        const [left, right] = await Promise.all([
          runWorkflow(store, cmd),
          runWorkflow(store, cmd),
        ]);
        expect(left).toEqual(right);
        expect(await store.listLiveRuns()).toHaveLength(1);
        const child = left.steps[0]!;
        expect(
          (await store.readRun(child.runId!))?.params?.['context'],
        ).toContain(first.steps[2]!.workId);
        await finish(store, child);
        expect((await runWorkflow(store, cmd)).state).toBe('done');
        expect(await store.activeWorkflowIds()).toEqual([]);
        expect((await store.recentWorkflows(owner))[0]?.id).toBe(cmd.id);
        await expect(
          runWorkflow(store, {
            ...cmd,
            plan: { ...cmd.plan, title: 'changed' },
          }),
        ).rejects.toMatchObject({ code: 'CONFLICT' });
      },
      45000,
    );

    it.skipIf(kind === 'firestore' && !emulatorHost)(
      'keeps linked work independent on cancellation and expiry',
      async () => {
        const store = setup();
        const parent = await runWorkflow(store, start([a]));
        const workId = parent.steps[0]!.workId!;
        const cmd = start([{ key: 'linked', workId }, a, b], 1);
        const view = await runWorkflow(store, cmd);
        const canceled = await runWorkflow(store, { ...cmd, cancel: true });
        expect(canceled.state).toBe('canceled');
        expect((await store.readRun(view.steps[1]!.runId!))?.state).toBe(
          'canceled',
        );
        expect(await store.listLiveRuns()).toHaveLength(1);
        expect(
          (
            await runWorkflow(store, {
              id: parent.id,
              grants,
              now: new Date(+now + 60000),
            })
          ).state,
        ).toBe('expired');
        expect(await store.listLiveRuns()).toHaveLength(0);
      },
      45000,
    );
  },
);

it('waits for protected delivery and fails closed without merge evidence', async () => {
  const store = new MemoryStore();
  const cmd = start([a, { ...b, needs: ['a'], when: 'merged' }]);
  const first = await runWorkflow(store, cmd);
  await finish(store, first.steps[0]!, 'waiting');
  expect((await runWorkflow(store, cmd)).steps[1]!.state).toBe('waiting');
  await finish(store, first.steps[0]!, 'merged');
  const ready = await runWorkflow(store, cmd);
  expect(ready.steps[0]?.mergeCommit).toBe('b'.repeat(40));
  expect(ready.steps[1]?.state).toBe('running');
  const other = { ...cmd, id: ulid() };
  const root = await runWorkflow(store, other);
  await finish(store, root.steps[0]!);
  expect(await runWorkflow(store, other)).toMatchObject({
    state: 'failed',
    steps: [{ state: 'done' }, { state: 'blocked' }],
  });
});

it('propagates failure and skips without losing diagnostics or releasing during grant loss', async () => {
  const store = new MemoryStore();
  const cmd = start([
    join,
    a,
    { ...b, needs: ['a'] },
    { key: 'diagnose', when: 'failure', needs: ['a'], spec },
    { key: 'audit', when: 'settled', needs: ['join'], spec },
  ]);
  const first = await runWorkflow(store, cmd);
  await finish(store, first.steps[1]!, 'failure');
  expect((await runWorkflow(store, { ...cmd, grants: [] })).state).toBe(
    'blocked',
  );
  expect(await store.listLiveRuns()).toHaveLength(0);
  const resumed = await runWorkflow(store, cmd);
  expect(resumed.steps.map((s) => s.state)).toEqual([
    'skipped',
    'failed',
    'skipped',
    'running',
    'running',
  ]);
  expect(
    (await store.readRun(resumed.steps[3]!.runId!))?.params?.['context'],
  ).not.toContain('reason');
  for (const result of resumed.steps.slice(3)) await finish(store, result);
  expect((await runWorkflow(store, cmd)).state).toBe('failed');
});

it('parks without freeing a slot and rejects unauthorized plans atomically', async () => {
  const store = new MemoryStore();
  const cmd = start([a, b], 1);
  await expect(
    runWorkflow(store, { ...cmd, grants: [{ ...grants[0]!, pipelines: [] }] }),
  ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  expect(await store.readWorkflow(cmd.id)).toBeUndefined();
  const first = await runWorkflow(store, cmd);
  await finish(store, first.steps[0]!, 'park');
  expect((await runWorkflow(store, cmd)).state).toBe('waiting');
  expect(await store.listLiveRuns()).toHaveLength(0);
  await expect(
    runWorkflow(store, { ...cmd, owner: 'other', cancel: true }),
  ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  await expect(
    runWorkflow(store, { ...cmd, cancel: true, grants: [] }),
  ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  expect((await runWorkflow(store, { ...cmd, cancel: true })).state).toBe(
    'canceled',
  );
});

it('rejects malformed plans before admission', () => {
  for (const steps of [
    [a, a],
    [join],
    [
      { ...a, needs: ['b'] },
      { ...b, needs: ['a'] },
    ],
    [{ ...a, workId: ulid() }],
    [{ ...a, when: 'failure' }],
    [a, { ...b, needs: ['a', 'a'] }],
    [{ ...a, maxAttempts: 4 }],
    [{ ...a, hidden: true }],
  ]) {
    expect(
      workflowPlanSchema.safeParse({ title: 'invalid', steps }).success,
    ).toBe(false);
  }
});

const audit = {
  template: 'audit-v1',
  repo,
  title: 'Docs',
  checks: [
    { key: 'core', description: 'Check the API' },
    { key: 'ui', description: 'Check routes' },
  ],
  consolidate: 'Fix the docs',
  verify: 'Recheck',
  report: 'Summarize',
};
it('expands deterministic templates and rejects ambiguous or unsafe handoffs', () => {
  const plan = expandWorkflow(audit);
  expect(expandWorkflow(plan)).toEqual(plan);
  expect(plan.steps.map((s) => s.key)).toEqual([
    'check-core',
    'check-ui',
    'consolidate',
    'verify',
    'report',
  ]);
  expect(() =>
    expandWorkflow({ ...audit, checks: [...audit.checks, ...audit.checks] }),
  ).toThrow();
  expect(() => expandWorkflow({ ...audit, pipeline: 'claude' })).toThrow();
  expect(() =>
    start([a, { ...b, includeReports: true, needs: ['a'] }]),
  ).toThrow();
  expect(() =>
    start([
      { key: 'link', workId: ulid() },
      { ...a, includeReports: true, needs: ['link'] },
    ]),
  ).toThrow();
});
it('blocks a delivered dependent once an accepted correction is withdrawn', async () => {
  const store = new MemoryStore();
  const cmd = start([a, { ...b, needs: ['a'], when: 'delivered' }]);
  const first = await runWorkflow(store, cmd);
  // The correction took over an open PR, so its run settles as a PR.
  await finish(store, first.steps[0]!, 'waiting');
  const { task, revision } = (await store.readTask({
    workId: first.steps[0]!.workId!,
  }))!;
  const run = (await store.readRun(first.steps[0]!.runId!))!;
  delete task.delivery;
  await store.apply({
    expectedRevision: revision,
    decision: {
      task,
      run: { ...run, result: { ok: true, summary: 'pull-request' } },
      outbox: [],
    },
  });
  const result = await runWorkflow(store, cmd);
  expect(result.steps[1]).toMatchObject({
    state: 'blocked',
    reason: 'No verified merge for a',
  });
});
it('releases a merged dependent when the bound PR lands after a failed delivery correction', async () => {
  const store = new MemoryStore();
  const cmd = start([a, { ...b, needs: ['a'], when: 'merged' }]);
  const first = await runWorkflow(store, cmd);
  await finish(store, first.steps[0]!, 'waiting');
  const { task, revision } = (await store.readTask({
    workId: first.steps[0]!.workId!,
  }))!;
  const handoff = (await store.readRun(first.steps[0]!.runId!))!;
  const correctionRunId = `work:${first.steps[0]!.workId!}/r2`;
  const mergeCommit = 'b'.repeat(40);
  await store.apply({
    expectedRevision: revision,
    decision: {
      task: {
        ...task,
        runCount: 2,
        delivery: {
          ...task.delivery!,
          state: 'complete',
          mergeCommit,
          correctionRunId,
        },
      },
      run: handoff,
      additionalRuns: [
        {
          ...handoff,
          runId: correctionRunId,
          requestId: `delivery:${handoff.runId}`,
          requestSource: 'delivery-correction',
          createdAt: '2026-10-01T00:01:00.000Z',
          updatedAt: '2026-10-01T00:01:00.000Z',
          params: {
            mode: 'implement',
            deliveryPredecessor: handoff.runId,
          },
          delivery: undefined,
          result: {
            ok: false,
            summary: 'completion-callback-failed',
            message: 'Completion rejected (HTTP 409).',
          },
        },
      ],
      outbox: [],
    },
  });
  const result = await runWorkflow(store, cmd);
  expect(result.steps[0]).toMatchObject({
    state: 'done',
    pullRequest: { repo, number: 1 },
    mergeCommit,
  });
  expect(result.steps[1]).toMatchObject({ state: 'running' });
});
it.each(['no-op', 'merged'] as const)(
  'combines frozen evidence and verifies a %s',
  async (outcome) => {
    const store = new MemoryStore();
    const cmd = { ...start([a]), plan: expandWorkflow(audit) };
    const first = await runWorkflow(store, cmd);
    await finish(
      store,
      first.steps[0]!,
      'report',
      'Findings: 1\nIncorrect route at README.md',
    );
    const waiting = await runWorkflow(store, cmd);
    expect(waiting.steps[2]?.workId).toBeUndefined();
    await finish(store, first.steps[1]!, 'report', 'Findings: 0');
    const join = await runWorkflow(store, cmd);
    const child = await store.readTask({ workId: join.steps[2]!.workId! });
    expect(JSON.stringify(child?.task.work)).toContain(
      'Incorrect route at README.md',
    );
    await finish(store, join.steps[2]!, outcome);
    const check = await runWorkflow(store, cmd);
    expect(check.steps[3]?.state).toBe('running');
    const verifier = await store.readTask({ workId: check.steps[3]!.workId! });
    expect(JSON.stringify(verifier?.task.work)).toContain('Check the API');
    expect(JSON.stringify(verifier?.task.work)).toContain(
      'Incorrect route at README.md',
    );
    await finish(
      store,
      check.steps[3]!,
      'report',
      'Verified: 1\nChecked using source.',
    );
    const summary = await runWorkflow(store, cmd);
    expect(summary.steps[4]?.state).toBe('running');
    expect(summary.steps[2]?.pullRequest?.number).toBe(
      outcome === 'merged' ? 1 : undefined,
    );
  },
);
it.each([
  'x'.repeat(4001),
  'Bearer example-test-token',
  '-----BEGIN PRIVATE KEY-----',
  'ghp_exampletoken',
])(
  'withholds incomplete or sensitive evidence but releases a settled report %#',
  async (message) => {
    const store = new MemoryStore();
    const cmd = { ...start([a]), plan: expandWorkflow(audit) };
    const first = await runWorkflow(store, cmd);
    for (const result of first.steps.slice(0, 2))
      await finish(store, result, 'report', message);
    const view = await runWorkflow(store, cmd);
    expect(JSON.stringify(view)).not.toContain(message);
    const summary = await store.readTask({ workId: view.steps[4]!.workId! });
    expect(JSON.stringify(summary?.task.work)).not.toContain(message);
    expect(view.steps.map((s) => s.state)).toEqual([
      'done',
      'done',
      'blocked',
      'skipped',
      'running',
    ]);
  },
);

describe('workflow agent steps', () => {
  const prompt = {
    repo,
    title: 'Break down work',
    description: 'Review the inventory.',
  };
  const step = { key: 'plan', agent: 'planner', prompt };
  const authorized: WorkGrant[] = [
    {
      ...grants[0]!,
      scopes: ['work.operator', 'work.claw.admit'],
      pipelines: ['codex', 'claw-default'],
    },
  ];
  function catalog() {
    const definition = {
      name: 'planner',
      repository: repo,
      manifest: { description: 'Plan' },
      revision: 'f'.repeat(40),
      digest: 'd'.repeat(64),
      fileCount: 4,
    };
    const entry = {
      repository: repo,
      name: 'planner',
      id: 'a'.repeat(64),
      definition,
      refreshedAt: now.toISOString(),
      enabled: true,
    };
    return { entry, agents: { read: async () => entry } };
  }
  it('blocks custom agents for repositories that disabled agents', async () => {
    vi.stubEnv(
      'AGENT_LCARS_WATCHED_REPOS',
      JSON.stringify([
        { owner: 'a', name: 'api', agents: false },
        { owner: 'a', name: 'ui' },
      ]),
    );
    const { agents } = catalog();
    await expect(
      runWorkflow(new MemoryStore(), {
        ...start([step]),
        agents,
        grants: authorized,
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });
  it('observes and expires active children independently of catalog availability', async () => {
    const store = new MemoryStore();
    const { agents } = catalog();
    const view = await runWorkflow(store, {
      ...start([step, { ...step, key: 'later', needs: ['plan'] }]),
      agents,
      grants: authorized,
    });
    const broken = {
      read: vi.fn(async () => {
        throw new Error('catalog offline');
      }),
    };
    await finish(store, view.steps[0]!, 'report', 'done');
    const cmd = { id: view.id, agents: broken, grants: authorized, now };
    expect((await runWorkflow(store, cmd)).steps.map((s) => s.state)).toEqual([
      'done',
      'waiting',
    ]);
    expect(broken.read).toHaveBeenCalledTimes(1);
    expect(
      (await runWorkflow(store, { ...cmd, now: new Date(view.deadline) }))
        .state,
    ).toBe('expired');
    expect(broken.read).toHaveBeenCalledTimes(1);
  });
  it('keeps default report steps on their requested pipeline', async () => {
    const store = new MemoryStore();
    const result = await runWorkflow(
      store,
      start([{ ...step, agent: 'codex' }]),
    );
    expect(await store.readRun(result.steps[0]!.runId!)).toMatchObject({
      pipeline: 'codex',
      params: { mode: 'implement' },
    });
  });
  it('refuses agent cancellation after losing the claw grant', async () => {
    const store = new MemoryStore();
    const { agents } = catalog();
    const cmd = { ...start([step]), agents, grants: authorized };
    const view = await runWorkflow(store, cmd);
    const cancel = { id: view.id, owner, cancel: true, now };
    await expect(
      runWorkflow(store, {
        ...cancel,
        grants: [{ ...authorized[0]!, scopes: ['work.operator'] }],
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(
      (await runWorkflow(store, { ...cancel, grants: authorized })).state,
    ).toBe('canceled');
  });
  it('requires the agent grant and rechecks the approved digest before release', async () => {
    const store = new MemoryStore();
    const { agents, entry } = catalog();
    const cmd = { ...start([a, { ...step, needs: ['a'] }]), agents };
    await expect(runWorkflow(store, cmd)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    const view = await runWorkflow(store, { ...cmd, grants: authorized });
    await finish(store, view.steps[0]!);
    const tick = () =>
      runWorkflow(store, { id: cmd.id, grants: authorized, agents, now });
    const digest = entry.definition.digest;
    entry.definition.digest = 'a'.repeat(64);
    expect((await tick()).state).toBe('blocked');
    entry.definition.digest = digest;
    entry.enabled = false;
    expect((await tick()).state).toBe('blocked');
    entry.enabled = true;
    entry.definition.revision = 'c'.repeat(40);
    const result = await tick();
    expect(await store.readRun(result.steps[1]!.runId!)).toMatchObject({
      pipeline: 'claw-default',
      params: { mode: 'claw' },
      sourceRevision: {
        input: { agent: repo + '/planner', digest, revision: 'f'.repeat(40) },
      },
    });
    await finish(store, result.steps[1]!, 'report', 'Reviewed');
    expect((await tick()).state).toBe('done');
  });
});
