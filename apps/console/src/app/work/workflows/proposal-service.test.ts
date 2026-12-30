import { MemoryStore } from '@agent-lcars/orchestrator';
import { afterEach, expect, it, vi } from 'vitest';

import { proposalDirectory, reviewProposal } from './proposal-service';

const repo = 'a/api';
const report = JSON.stringify({
  version: 1,
  title: 'a/api#123',
  assumptions: [],
  questions: [],
  tasks: [
    {
      key: 'check',
      title: 'Check the build',
      description: 'Inspect the output',
      acceptance: ['Summarize the build'],
      agent: 'codex',
      needs: [],
    },
  ],
});
function setup() {
  vi.stubEnv('AGENT_LCARS_CONTROL_PLANE_REPOSITORIES', repo);
  vi.stubEnv(
    'AGENT_LCARS_WATCHED_REPOS',
    JSON.stringify([{ owner: 'a', name: 'api' }]),
  );
  const store = new MemoryStore();
  const owner = 'user:operator';
  const drain = vi.fn(async () => ({
    dispatched: [],
    reported: [],
    failed: [],
  }));
  const ctx: Parameters<typeof reviewProposal>[0] = {
    principal: {
      principal: owner,
      via: 'session',
      subject: 'github:operator',
      pipelines: ['codex'],
      scopes: new Set(['work.operator']),
    },
    runtime: { store, drain },
    grants: () => [
      {
        principal: owner,
        subjects: ['github:operator'],
        pipelines: ['codex'],
        scopes: ['work.operator'],
      },
    ],
    now: () => new Date('2026-01-01T00:00:00.000Z'),
  };
  return { ctx, store, drain };
}
afterEach(() => vi.unstubAllEnvs());

it('deduplicates normalized pastes without inferring an issue, and recovers a lost approval response', async () => {
  const { ctx, store, drain } = setup();
  const change = { action: 'save' as const, version: 0, repo, report };
  const saved = await reviewProposal(ctx, { source: { report }, change });
  expect(saved.draft?.version).toBe(1);
  expect(saved.draft?.source).toBeUndefined();
  expect(
    await reviewProposal(ctx, { source: { report: '  ' + report } }),
  ).toEqual(saved);
  expect(drain).not.toHaveBeenCalled();
  drain.mockRejectedValueOnce(new Error('connection lost'));
  const approve = {
    action: 'approve' as const,
    repo,
    report,
    version: 1,
    implement: ['check'],
  };
  expect(
    (await reviewProposal(ctx, { source: { report }, change: approve })).error,
  ).toBeTruthy();
  const recovered = await reviewProposal(ctx, {
    source: { report },
    change: approve,
  });
  expect(recovered.workflowId).toBeTruthy();
  const workflow = await store.readWorkflow(recovered.workflowId!);
  expect(workflow?.view).toMatchObject({
    plan: { steps: [{ spec: { pipeline: 'codex' } }] },
  });
  expect(await store.listLiveRuns()).toHaveLength(1);
  expect((await proposalDirectory(ctx)).drafts).toEqual([]);
  expect(
    await reviewProposal(ctx, { source: { id: saved.draft!.id }, change }),
  ).toEqual(recovered);
});

it('rejects forged origin and approval fields and non-controller access without writing', async () => {
  const { ctx, store, drain } = setup();
  const change = { action: 'save' as const, version: 0, repo, report };
  const source = { report, issue: 123 };
  expect((await reviewProposal(ctx, { source, change })).error).toBeTruthy();
  const extra = { ...change, implement: ['check'] };
  expect(
    (await reviewProposal(ctx, { source: { report }, change: extra })).error,
  ).toBeTruthy();
  for (const principal of [
    undefined,
    { ...ctx.principal!, sourceRepository: repo },
    { ...ctx.principal!, via: 'job' as const },
    { ...ctx.principal!, scopes: new Set<never>() },
  ]) {
    expect(
      (
        await reviewProposal(
          { ...ctx, principal },
          { source: { report }, change },
        )
      ).error,
    ).toBeTruthy();
    await expect(proposalDirectory({ ...ctx, principal })).rejects.toThrow(
      'Workflow operator required',
    );
  }
  expect((await proposalDirectory(ctx)).drafts).toEqual([]);
  expect(await store.listLiveRuns()).toEqual([]);
  expect(drain).not.toHaveBeenCalled();
});

it('allows another edit at the saved revision after admission refuses an approval', async () => {
  const { ctx, store } = setup();
  const response = await reviewProposal(
    { ...ctx, grants: () => [] },
    {
      source: { report },
      change: { action: 'approve', version: 0, repo, report, implement: [] },
    },
  );
  expect(response.error).toMatch(/Draft saved/);
  expect(response.draft?.version).toBe(1);
  const edited = await reviewProposal(ctx, {
    source: { id: response.draft!.id },
    change: {
      action: 'save',
      repo,
      version: response.draft!.version,
      report: report.replace('Inspect', 'Review'),
    },
  });
  expect(edited.draft?.version).toBe(2);
  expect(edited.draft?.report).toContain('Review the output');
  expect(await store.listLiveRuns()).toEqual([]);
});
