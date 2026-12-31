import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  deployEvent,
  deployRuns,
  deploySummaries,
  recordDeployEvent,
} from './deploy-status';
import { queueGithubAgentEvents } from './github-agent-event-intake';

const { jobs, rows } = vi.hoisted(() => ({
  jobs: vi.fn(),
  rows: new Map<string, unknown>(),
}));

vi.mock('./github-client', () => ({
  getGithubClient: () => ({
    rest: { actions: { listJobsForWorkflowRunAttempt: jobs } },
  }),
}));
vi.mock('@google-cloud/firestore', async (importOriginal) => {
  const snapshot = (key: string) => ({ get: () => rows.get(key) });
  const tx = {
    get: snapshot,
    set: (key: string, data: { runs: unknown }) => rows.set(key, data.runs),
  };
  return {
    ...(await importOriginal<typeof import('@google-cloud/firestore')>()),
    Firestore: class {
      collection() {
        return { doc: (key: string) => key };
      }
      runTransaction(fn: (transaction: typeof tx) => Promise<void>) {
        return fn(tx);
      }
      getAll(...keys: string[]) {
        return keys.map(snapshot);
      }
    },
  };
});

const repo = 'jlapenna/agent-lcars';
const source = 'c'.repeat(40);
const head = 'a'.repeat(40);
const event = 'workflow_run';
function payload(action: string, overrides: Record<string, unknown> = {}) {
  return {
    action,
    repository: { full_name: repo, default_branch: 'main' },
    workflow_run: {
      id: 72,
      run_attempt: 1,
      path: '.github/workflows/deploy-console.yml',
      head_repository: { full_name: repo },
      head_branch: 'main',
      head_sha: head,
      event,
      display_title: 'Deploy console [source:' + source + ']',
      updated_at: '2026-12-12T00:00:00Z',
      conclusion: action === 'completed' ? 'success' : null,
      ...overrides,
    },
  };
}
const read = (mergeCommit = source) =>
  deployRuns([{ repo, mergeCommit }]).then(([runs]) => runs);

describe('Work deploy evidence', () => {
  beforeEach(() => {
    rows.clear();
    jobs.mockReset();
    vi.stubEnv('PROJECT_ID', 'demo-test');
    vi.stubEnv('DISPATCH_FIRESTORE_DATABASE_ID', 'test');
  });

  it('queues and records a deploy before completion without creating an agent event', async () => {
    const data = payload('requested');
    const enqueue = vi.fn(async () => ({ outcome: 'enqueued' as const }));
    await expect(
      queueGithubAgentEvents(
        {
          eventName: event,
          deliveryId: 'x',
          signature: 'sha256=x',
          rawBody: Buffer.from(JSON.stringify(data)),
        },
        data,
        enqueue,
      ),
    ).resolves.toBe('enqueued');
    await recordDeployEvent(event, data);
    expect(await read()).toMatchObject([{ status: 'queued' }]);
    expect(await read(head)).toEqual([]);
  });

  it.each([
    { path: '.github/workflows/ci.yml' },
    { event: 'pull_request' },
    { head_branch: 'topic' },
    { head_repository: { full_name: 'fork/repo' } },
    { display_title: 'Deploy console' },
    { display_title: '[source:' + source + '] [source:' + head + ']' },
  ])('ignores unrelated or ambiguous runs %o', (overrides) => {
    expect(deployEvent(event, payload('completed', overrides))).toBeUndefined();
  });

  it('keeps separate workflows and ignores redeliveries and older runs or attempts', async () => {
    const run = (action: string, fields = {}) =>
      recordDeployEvent(event, payload(action, fields));
    await run('completed', { conclusion: 'failure' });
    await run('requested');
    await run('completed', { id: 71, conclusion: 'cancelled' });
    expect(await read()).toMatchObject([{ status: 'failure' }]);
    await run('in_progress', { run_attempt: 2 });
    await run('completed', { conclusion: 'failure' });
    await run('completed', {
      path: '.github/workflows/deploy.yaml',
      event: 'push',
      head_sha: source,
    });
    expect(await read()).toMatchObject([
      { attempt: 2, status: 'in_progress' },
      { workflow: 'deploy.yaml', status: 'success' },
    ]);
    expect(jobs).not.toHaveBeenCalled();
  });

  it.each([
    ['skipped', undefined, 'skipped'],
    ['success', 'skipped', 'skipped'],
    ['success', undefined, 'unverified'],
    ['success', 'success', 'verified'],
  ])(
    'interprets a green Console workflow with job %s and serving check %s',
    async (conclusion, check, expected) => {
      jobs.mockResolvedValue({
        data: {
          jobs: [
            {
              name: 'deploy',
              conclusion,
              steps: check
                ? [
                    {
                      name: 'Verify the deployed console is serving',
                      conclusion: check,
                    },
                  ]
                : [],
            },
          ],
        },
      });
      const failure = payload('completed', { conclusion: 'failure' });
      await recordDeployEvent(event, failure);
      await recordDeployEvent(event, payload('completed', { run_attempt: 2 }));
      await recordDeployEvent(event, failure);
      expect(jobs).toHaveBeenCalledWith(
        expect.objectContaining({ run_id: 72, attempt_number: 2 }),
      );
      expect(await read()).toMatchObject([{ attempt: 2, status: expected }]);
    },
  );
});

it('joins Work rows by the delivered merge, excluding PR heads and previous rounds', async () => {
  vi.stubEnv('PROJECT_ID', 'demo-test');
  vi.stubEnv('DISPATCH_FIRESTORE_DATABASE_ID', 'test');
  rows.clear();
  await recordDeployEvent(
    event,
    payload('completed', { conclusion: 'failure' }),
  );
  const at = '2026-12-12T00:00:00Z';
  const run = {
    runId: 'r1',
    pipeline: 'codex',
    state: 'finished' as const,
    createdAt: at,
    updatedAt: at,
    delivery: {
      repo,
      number: 42,
      baseRef: 'main',
      head,
      runId: 'r1',
      observedAt: at,
      state: 'complete' as const,
      mergeCommit: source,
    },
  };
  const item = {
    id: 'matched',
    state: 'done' as const,
    spec: {
      title: 'Update',
      description: 'Change',
      pipeline: 'codex' as const,
      target: { repo },
    },
    origin: { principal: 'user:owner', channel: 'api' as const },
    createdAt: at,
    updatedAt: at,
    runs: [run],
    sessions: [],
  };
  const results = await deploySummaries([
    item,
    {
      ...item,
      id: 'different',
      runs: [{ ...run, delivery: { ...run.delivery, mergeCommit: head } }],
    },
    {
      ...item,
      id: 'later',
      delivery: run.delivery,
      runs: [run, { ...run, runId: 'r2', delivery: undefined }],
    },
    {
      ...item,
      id: 'corrected',
      delivery: { ...run.delivery, correctionRunId: 'r2' },
      runs: [run, { ...run, runId: 'r2', delivery: undefined }],
    },
  ]);
  expect([...results]).toEqual([
    ['matched', 'Deploy workflow failed'],
    ['corrected', 'Deploy workflow failed'],
  ]);
});
